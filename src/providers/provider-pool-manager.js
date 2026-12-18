import { providerHeld } from '../runtime/provider-transition.js';
import { LunaRetryGuard, isLunaRetryModel, lunaEgressGroup, recordLunaRouting } from '../runtime/luna-retry-guard.js';
import { allowsMixedCatalogModel } from '../services/gpt-mixed-catalog.js';
import { applyObservedHealthRecovery, ensureHealthCausality, noteHealthFailure } from '../runtime/provider-health-causality.js';
import { ensureRuntimeState, restoreRuntimeCounter, rotateRuntimeState, runtimeSnapshot, runtimeBinding, runtimeStateScope, recordRuntimeChange, mergeRuntimeEvent, mergeRuntimeSnapshot, mergeProviderPolicy, credentialChanged, validateProtectedProviderPools } from '../runtime/provider-runtime-state.js';
import { assertRuntimeAdmission } from '../runtime/provider-runtime-admission.js';
import { validateRuntimePools, validateRuntimeMetadata, validateProviderRuntime, validateRuntimeEvent, safeCount, stateError } from '../runtime/provider-state-validation.js';
import { deniesOfficialDirectModel, allowsOfficialDirectModel, officialDirectAttemptOptions, isOfficialDirectBypassSelection, officialDirectSelectionFingerprint, withoutOfficialDirectSelection } from '../services/openai-official-direct.js';
import { codexGroupLimits, codexCapacityError, recordCodexGroupRejection } from './openai/codex-group-limits.js';
import { LocalProviderRpmLimiter, createProviderRpmError } from '../runtime/provider-rpm.js';
import { codex63ConfigRejection, isGpt63Model, assertGpt63Speed, GPT62_MODELS, requiresCodex62Ultrafast, isGpt62Model, resolveCodexOutboundModel } from './openai/codex-model-capabilities.js';
import { isLunaModel, isMixedTextModel } from '../services/gpt-mixed-routing.js';
import { nonLunaWeight } from './openai/non-luna-weight.js';
import * as fs from 'fs';
import path from 'path';
import { getServiceAdapter, getRegisteredProviders, invalidateServiceAdapter } from './adapter.js';
import crypto from 'crypto';
import logger from '../utils/logger.js';
import { MODEL_PROVIDER, getProtocolPrefix } from '../utils/common.js';
import { withFileLock, atomicWriteFile } from '../utils/file-lock.js';
import { applyProviderConfigEvent, createProviderConfigEvent } from '../runtime/provider-config-event.js';
import { convertData } from '../convert/convert.js';

import {
    getConfiguredSupportedModels,
    getCustomModelListProvider,
    getProviderModels,
    normalizeModelIds
} from './provider-models.js';
import { broadcastEvent } from '../ui-modules/event-broadcast.js';
import { ENDPOINT_TYPE } from '../utils/common.js';
import {
    getCachedCodexUsageInstance,
    getCodexPlanStatusForProvider,
    readFreshUsageCacheSync
} from '../utils/codex-plan.js';
import { getCodexQuotaApplicability, normalizeCodexRateLimitWindows } from '../utils/codex-rate-limit.js';
import requestContext, { accumulateRoutingWait } from '../utils/context.js';
import { adoptedPeerCredential, mergeAuthRefreshes, observeCredential } from './oauth-credential-sync.js';
import { getProviderLeaseScope, registerProviderLease, releaseProviderLease } from '../runtime/provider-lease-scope.js';
import { acquireWithProviderQueue } from '../runtime/provider-concurrency-queue.js';
import { SmoothWeightedRoundRobin } from './smooth-weighted-round-robin.js';
import { performance } from 'node:perf_hooks';
import { mergeQuotaState } from '../runtime/provider-state-event.js';
import { matchesModelFamily } from './openai/codex-model-routing.js';
import { ANTIGRAVITY_ELASTIC_MODEL_ORDER, ANTIGRAVITY_ELASTIC_SOURCE_MODEL } from './antigravity-model-order.js';
import { getNextQuotaResetTime } from '../utils/quota-reset-time.js';
import { createQuotaWait, isOpenAIQuotaRecoveryPending } from '../services/openai-quota-recovery.js';
import { isTransientProviderJitterError } from '../utils/provider-error-classification.js';
import { cooldownVersion, versionCooldown, cooldownProbeEligible, normalizeProbeModel } from './antigravity-cooldown-state.js';

const ANTIGRAVITY_ELASTIC_MODEL_FALLBACKS = Object.freeze(
    Object.fromEntries(ANTIGRAVITY_ELASTIC_MODEL_ORDER.map((model, index) => [
        model,
        ANTIGRAVITY_ELASTIC_MODEL_ORDER.slice(index + 1)
    ]))
);
// A 404 from upstream means the model does not exist at all, so the entry can
// live far longer than a quota cooldown. It is still bounded so an upstream
// rename or a newly granted tier recovers without an operator action.
const ANTIGRAVITY_AVAILABILITY_INVALIDATE_MIN_INTERVAL_MS = 200;
const ANTIGRAVITY_AVAILABILITY_SCOPE_CACHE_LIMIT = 256;
const ANTIGRAVITY_MODEL_NOT_FOUND_TTL_MS = 60 * 60 * 1000;
const ANTIGRAVITY_MODEL_NOT_FOUND_SYNC_INTERVAL_MS = 5000;
const ANTIGRAVITY_ELASTIC_DEFAULTS = Object.freeze({
    enabled: true,
    maxQueueWaitMs: 30_000,
    preferOriginalWaitMs: 5_000,
    fallbackModels: ANTIGRAVITY_ELASTIC_MODEL_ORDER,
    globalQueueLimit: 512,
    perKeyModelQueueLimit: 256,
    globalQueuedBytesLimit: 64 * 1024 * 1024,
    recoveryJitterMinMs: 50,
    recoveryJitterMaxMs: 250
});
const STUCK_NEEDS_REFRESH_SWEEP_MS = 10 * 60 * 1000;
const refreshKey = (type, uuid) => `${type}/${uuid}`;

function isCodexQuotaExhaustionMessage(value) {
    const message = String(value || '').toLowerCase();
    return message.includes('usage_limit_reached')
        || message.includes('insufficient_quota')
        || message.includes('usage limit has been reached');
}

export function getAntigravityElasticFallbackModels(requestedModel, configuredFallbacks = [], availableModels = []) {
    const canonicalRequestedModel = normalizeAntigravityQuotaModel(requestedModel);
    const allowedFallbacks = ANTIGRAVITY_ELASTIC_MODEL_FALLBACKS[canonicalRequestedModel] || [];
    const configured = Array.isArray(configuredFallbacks)
        ? configuredFallbacks.map(model => String(model || '').trim()).filter(Boolean)
        : [];
    const available = new Set(Array.isArray(availableModels) ? availableModels.map(normalizeAntigravityQuotaModel) : []);
    return allowedFallbacks
        .filter(model => configured.length === 0 || configured.includes(model))
        .filter(model => available.size === 0 || available.has(model));
}

function getConfiguredGeminiFallbackModels(globalConfig = {}) {
    const configured = globalConfig?.geminiModelFallbacks
        || globalConfig?.antigravityElasticRouting?.fallbackModels;
    return Array.isArray(configured) ? configured : ANTIGRAVITY_ELASTIC_DEFAULTS.fallbackModels;
}

function getAntigravityAvailableModels(providerStatuses = []) {
    return [...new Set(providerStatuses.flatMap(status => {
        const config = status?.config || status || {};
        return Array.isArray(config.availableModels)
            ? config.availableModels.map(normalizeAntigravityQuotaModel)
            : Array.isArray(config.supportedModels)
                ? config.supportedModels.map(normalizeAntigravityQuotaModel)
                : [];
    }).filter(Boolean))];
}

function positiveInteger(value, fallback, { allowZero = false } = {}) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < (allowZero ? 0 : 1)) return fallback;
    return parsed;
}

function createGeminiRoutingError(message, code, status = 429, extras = {}) {
    const error = new Error(message);
    error.status = status;
    error.statusCode = status;
    error.code = code;
    Object.assign(error, extras);
    return error;
}

function getCustomModelAliasesForProvider(config, providerType) {
    const customModels = Array.isArray(config?.customModels) ? config.customModels : [];
    return new Set(
        customModels
            .filter(model => {
                const listProvider = getCustomModelListProvider(model);
                return model?.alias &&
                    model.alias !== model.id &&
                    listProvider &&
                    (listProvider === providerType || providerType.startsWith(listProvider + '-'));
            })
            .map(model => model.alias)
    );
}

function getCustomModelIdsForProvider(config, providerType) {
    const customModels = Array.isArray(config?.customModels) ? config.customModels : [];
    return customModels
        .filter(model => {
            const listProvider = getCustomModelListProvider(model);
            return model?.id &&
                listProvider &&
                (listProvider === providerType || providerType.startsWith(listProvider + '-'));
        })
        .map(model => model.id);
}

function stableHashToUnitInterval(value) {
    const hash = crypto.createHash('sha256').update(String(value)).digest();
    return (hash.readUInt32BE(0) + 1) / 0x100000001;
}

function isCodexProviderType(providerType) {
    return providerType === MODEL_PROVIDER.CODEX_API || providerType?.startsWith(`${MODEL_PROVIDER.CODEX_API}-`);
}

function isAntigravityProviderType(providerType) {
    return providerType === MODEL_PROVIDER.ANTIGRAVITY;
}

function isGeminiProviderType(providerType) {
    return providerType === MODEL_PROVIDER.GEMINI_CLI || providerType === MODEL_PROVIDER.ANTIGRAVITY;
}

function normalizeAntigravityPlan(plan) {
    const value = String(plan || '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\s*\(\s*/g, '(')
        .replace(/\s*\)\s*/g, ')');
    if (!value) return { plan: 'unknown', isFree: false };
    const normalized = value.toLowerCase();
    return {
        plan: value,
        isFree: normalized === 'quota'
            || normalized === 'quota(free)'
            || normalized === 'starter quota'
            || normalized === 'starter quota(free)'
            || normalized === 'antigravity starter quota'
            || normalized === 'antigravity starter quota(free)'
    };
}

function getAntigravityPlanStatusForProvider(providerType, uuid, usageCache, providerConfig = {}) {
    const providerCache = usageCache?.providers?.[providerType];
    const instance = Array.isArray(providerCache?.instances)
        ? providerCache.instances.find(entry => (entry?.uuid || entry?.config?.uuid || entry?.providerUuid) === uuid)
        : null;
    const usageCandidates = [
        instance?.usage?.summary?.plan,
        instance?.usage?.raw?.tierId,
        instance?.usage?.tierId
    ];
    for (const candidate of usageCandidates) {
        const normalized = normalizeAntigravityPlan(candidate);
        if (normalized.plan !== 'unknown') return { ...normalized, source: 'usage' };
    }
    const lastKnown = normalizeAntigravityPlan(providerConfig.lastKnownAntigravityPlan);
    return { ...lastKnown, source: lastKnown.plan === 'unknown' ? 'unknown' : 'last_known' };
}

function normalizeAntigravityQuotaModel(modelName) {
    let model = String(modelName || '').trim();
    if (model.startsWith(`${MODEL_PROVIDER.ANTIGRAVITY}:`)) {
        model = model.slice(`${MODEL_PROVIDER.ANTIGRAVITY}:`.length);
    }
    if (model.startsWith('models/')) model = model.slice('models/'.length);
    if (model.startsWith('gemini-claude-')) model = model.replace(/^gemini-/, '');
    return model;
}

function getActiveAntigravityQuotaState(state, now = Date.now()) {
    if (state?.isHealthy !== false) return null;
    const recoveryMs = Date.parse(state.scheduledRecoveryTime || '');
    if (Number.isFinite(recoveryMs) && now >= recoveryMs) return null;
    return state;
}

function getProviderNextQuotaReset(config = {}, now = Date.now()) {
    return getNextQuotaResetTime(config.quotaResetDay, config.quotaResetTimezone, now);
}

function getProviderWeight(config = {}) {
    const weight = Number(config.providerWeight ?? config.weight ?? 1);
    return Number.isFinite(weight) && weight > 0 ? weight : 1;
}

function usesNonLunaWeight(providerType, requestedModel, options = {}) {
    return isCodexProviderType(providerType)
        && options.routingStrategy !== 'image-round-robin'
        && options.isImageRequest !== true
        && requestContext.get('gptImageRequest') !== true
        && isMixedTextModel(requestedModel)
        && !isLunaModel(requestedModel);
}

function getSelectionWeight(providerType, config, requestedModel, options = {}) {
    return usesNonLunaWeight(providerType, requestedModel, options)
        ? nonLunaWeight(config) : getProviderWeight(config);
}

function medianNumber(values = []) {
    const nums = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
    if (nums.length === 0) return 0;
    const mid = Math.floor(nums.length / 2);
    return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}

function hasCustomProviderWeights(providers, requestedModel, options = {}, providerType) {
    return providers.some(provider => getSelectionWeight(provider.type || providerType, provider.config, requestedModel, options) !== 1);
}

function getProviderStableId(provider) {
    const type = provider.type || '';
    const uuid = provider.uuid || provider.config?.uuid || '';
    return `${type}:${uuid}`;
}

function normalizeImageRoundRobinModel(model) {
    let normalized = String(model || '').trim().toLowerCase();
    if (normalized.includes(':')) {
        normalized = normalized.split(':').slice(1).join(':');
    }
    return /(?:-fast|-ultrafast)$/.test(normalized)
        ? normalized.replace(/-(?:fast|ultrafast)$/, '')
        : normalized;
}

function selectWeightedStickyProvider(providers, affinityScope, requestedModel, options = {}, providerType) {
    if (!Array.isArray(providers) || providers.length === 0) return null;

    return providers
        .map(provider => {
            const weight = getSelectionWeight(provider.type || providerType, provider.config, requestedModel, options);
            const unit = stableHashToUnitInterval(`${affinityScope}:${getProviderStableId(provider)}`);
            return {
                provider,
                score: -Math.log(unit) / weight
            };
        })
        .sort((a, b) => {
            if (a.score !== b.score) return a.score - b.score;
            return getProviderStableId(a.provider).localeCompare(getProviderStableId(b.provider));
        })[0].provider;
}

function toStringArray(value) {
    if (Array.isArray(value)) {
        return value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim());
    }
    if (typeof value === 'string' && value.trim()) {
        return [value.trim()];
    }
    return [];
}

function globPatternToRegExp(pattern) {
    const escaped = String(pattern)
        .replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
        .replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
}

function modelMatchesAnyPattern(model, patterns) {
    if (!model || patterns.length === 0) return false;
    return patterns.some(pattern => globPatternToRegExp(pattern).test(model));
}

const CODEX_QUOTA_BUCKET = {
    GENERAL: 'general'
};

const DEFAULT_CODEX_STICKY_HOT_SHARD_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_CODEX_STICKY_HOT_SHARD_MIN_REQUESTS = 100;
const DEFAULT_CODEX_STICKY_HOT_SHARD_MAX_SHARDS = 5;
const DEFAULT_PROVIDER_SELECTION_SLOW_WARN_MS = 50;
const PROVIDER_SELECTION_LOAD_BUCKET_MS = 60 * 1000;
const PROVIDER_SELECTION_LOAD_MAX_WINDOW_MS = 60 * 60 * 1000;
const CODEX_HOT_KEY_BUCKET_MS = 10 * 1000;

function getPositivePercentLimit(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return null;
    }
    return Math.min(parsed, 100);
}

function getPercentLimit(value, fallback = null) {
    return getPositivePercentLimit(value) ?? fallback;
}

function getPositiveIntegerConfig(value, fallback) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }
    return Math.floor(parsed);
}

function isFalseConfigFlag(value) {
    return value === false || value === 0 || value === '0' || value === 'false';
}

function normalizePercentValue(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return null;
    }
    return Math.min(parsed, 100);
}

function getCachedCodexUsageForProvider(providerType, uuid, usageCache) {
    return getCachedCodexUsageInstance(providerType, uuid, usageCache)?.usage || null;
}

function getUsageItemPercent(usage, itemId) {
    const items = Array.isArray(usage?.items) ? usage.items : [];
    const item = items.find(entry => entry?.id === itemId || entry?.key === itemId || entry?.name === itemId);
    if (!item) return null;
    return normalizePercentValue(item.percent ?? item.usedPercent ?? item.used);
}

function getUsageItemPercentByMatcher(usage, matcher) {
    const items = Array.isArray(usage?.items) ? usage.items : [];
    const item = items.find(entry => matcher({
        id: String(entry?.id || entry?.key || entry?.name || '').toLowerCase(),
        label: String(entry?.label || '').toLowerCase(),
        windowKind: String(entry?.windowKind || '').toLowerCase(),
        scope: String(entry?.scope || '').toLowerCase(),
        entry
    }));
    if (!item) return null;
    return normalizePercentValue(item.percent ?? item.usedPercent ?? item.used);
}

function getRawRateLimitWindowPercent(rawUsage, windowId) {
    const desiredKind = windowId === 'primary_window' ? 'short' : 'weekly';
    const normalized = normalizeCodexRateLimitWindows(rawUsage || {});
    const semantic = normalized.find(window => window.scope === 'general' && window.windowKind === desiredKind);
    if (semantic) return normalizePercentValue(semantic.usedPercent);

    const rateLimit = rawUsage?.rate_limit || rawUsage?.rateLimit;
    const windowAliases = windowId === 'primary_window'
        ? ['primary_window', 'primaryWindow']
        : ['secondary_window', 'secondaryWindow'];

    for (const alias of windowAliases) {
        const window = rateLimit?.[alias];
        const percent = normalizePercentValue(window?.used_percent ?? window?.usedPercent ?? window?.percent ?? window?.used);
        if (percent !== null) return percent;
    }

    return null;
}

function getCodexCachedUsagePercent(providerType, uuid, usageCache, windowId, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    const usage = getCachedCodexUsageForProvider(providerType, uuid, usageCache);
    if (!usage) return null;

    const desiredKind = windowId === 'primary_window' ? 'short' : 'weekly';
    const semanticPercent = getUsageItemPercentByMatcher(usage, ({ id, windowKind, scope }) =>
        windowKind === desiredKind &&
        (scope === 'general' || id === 'primary_window' || id === 'secondary_window')
    );
    if (semanticPercent !== null) return semanticPercent;
    const hasSemanticGeneralWindows = (Array.isArray(usage?.items) ? usage.items : []).some(entry =>
        entry?.windowKind &&
        (entry?.scope === 'general' || entry?.id === 'primary_window' || entry?.id === 'secondary_window')
    );
    if (hasSemanticGeneralWindows) return null;

    const itemPercent = getUsageItemPercent(usage, windowId);
    if (itemPercent !== null) return itemPercent;

    return getRawRateLimitWindowPercent(usage.raw || usage, windowId);
}

function getCodexCachedQuotaPressure(providerType, uuid, usageCache, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    const primary = getCodexCachedUsagePercent(providerType, uuid, usageCache, 'primary_window', bucket);
    const secondary = getCodexCachedUsagePercent(providerType, uuid, usageCache, 'secondary_window', bucket);
    return {
        primary: primary ?? 0,
        secondary: secondary ?? 0
    };
}

function getCodexQuotaLimits(config = {}, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    return {
        max5hPercent: getPercentLimit(config.codexGeneralMax5hPercent, 100),
        maxWeeklyPercent: getPercentLimit(config.codexGeneralMaxWeeklyPercent, 100)
    };
}

function getCodexQuotaState(config = {}, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    return config.codexQuotaHealth?.[bucket] || {};
}

// Runtime events merge buckets independently. Usage-cache observations
// for general must never supersede an unrelated sharing rejection.
function getCodexSharedQuotaRecovery(config = {}, now = Date.now()) {
    const state = config.codexQuotaHealth?.sharing;
    if (state?.isHealthy !== false) return null;
    const reset = Date.parse(state.scheduledRecoveryTime || '');
    return Number.isFinite(reset) && reset > now ? reset : null;
}

function quotaIdentity(provider) {
    return provider.config?.codexAccountKey || provider.config?.uuid || provider.uuid;
}

function codexQuotaAccountKey(provider) {
    return crypto.createHash('sha256').update(String(quotaIdentity(provider))).digest('hex');
}

// A candidate becomes eligible only after its last active restriction expires.
function codexCandidateRecovery(config, sharing, now) {
    let at = sharing?.get(config.codexAccountKey) || getCodexSharedQuotaRecovery(config, now) || 0;
    if (config.isHealthy === false) at = Math.max(at, Date.parse(config.scheduledRecoveryTime || ''));
    if (isCodexRateLimitCoolingDown(config)) {
        at = Math.max(at, Date.parse(config.codexRateLimitCooldown.general.scheduledRecoveryTime || ''));
    }
    return Math.max(at, requestContext.get('codexPoolRateLimitCooldowns')?.get(config.uuid) || 0);
}

function earliestKnownRecovery(times, now) {
    return times.length && times.every(t => Number.isFinite(t) && t > now) ? Math.min(...times) : null;
}

export function createCodexPoolUnavailableError(filterReasons = {}, candidateGroupId = null, accountFilterReasons = null, recoveryAt = null) {
    const entries = Object.entries(filterReasons).filter(([, count]) => Number(count) > 0);
    const quotaOnly = entries.length > 0 && entries.every(([reason]) => /^(?:general_quota_exceeded|shared_quota_exceeded)$/.test(reason));
    const rateOnly = entries.length > 0 && entries.every(([reason]) => reason === 'rate_limit_cooldown');
    const reason = quotaOnly ? 'CODEX_QUOTA_EXHAUSTED' : rateOnly ? 'CODEX_RATE_LIMITED' : 'CODEX_POOL_UNAVAILABLE';
    const subject = candidateGroupId ? `All Codex providers in credential group ${candidateGroupId}` : 'All Codex providers';
    const summary = entries.map(([key, count]) => `${key}=${count}`).join(', ');
    const message = `${subject} ${quotaOnly ? 'exceeded configured usage quotas' : rateOnly ? 'are waiting for rate-limit recovery' : 'are unavailable'}${summary ? ` (${summary})` : ''}`;
    const count = entries.reduce((sum, [, value]) => sum + Number(value), 0);
    const error = Object.assign(new Error(message), {
        status: 429, statusCode: 429, code: 429, filterReasons: { ...filterReasons },
        details: { reason, candidateGroupId, candidateProviderCount: count, unavailableProviderCount: count }
    });
    if (Number.isFinite(recoveryAt) && recoveryAt > Date.now() && recoveryAt <= 8.64e15) {
        error.nextRecoveryTime = new Date(recoveryAt).toISOString();
    }
    if (accountFilterReasons) Object.defineProperty(error, 'accountFilterReasons', { value: accountFilterReasons });
    return error;
}

function isCodexQuotaBucketCoolingDown(config = {}, bucket = CODEX_QUOTA_BUCKET.GENERAL, now = Date.now()) {
    const quotaState = getCodexQuotaState(config, bucket);
    if (quotaState.isHealthy !== false) return false;

    const recoveryMs = Date.parse(quotaState.scheduledRecoveryTime || '');
    return Number.isFinite(recoveryMs) && now < recoveryMs;
}

function getCodexRateLimitCooldownState(config = {}, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    return config.codexRateLimitCooldown?.[bucket] || {};
}

function isCodexRateLimitCoolingDown(config = {}, bucket = CODEX_QUOTA_BUCKET.GENERAL, now = Date.now()) {
    const state = getCodexRateLimitCooldownState(config, bucket);
    if (state.isCoolingDown !== true) return false;
    const recoveryMs = Date.parse(state.scheduledRecoveryTime || '');
    return Number.isFinite(recoveryMs) && now < recoveryMs;
}

function getCodexAutomaticHealthCheckCooldown(providerType, config = {}) {
    if (!isCodexProviderType(providerType)) return null;

    const quotaState = getCodexQuotaState(config, CODEX_QUOTA_BUCKET.GENERAL);
    if (quotaState.isHealthy !== false) return null;

    const recoveryMs = Date.parse(quotaState.scheduledRecoveryTime || '');
    return {
        recoveryTime: Number.isFinite(recoveryMs) ? new Date(recoveryMs).toISOString() : null,
        reason: quotaState.lastErrorMessage || 'Codex general quota exhausted'
    };
}

export function getCodexTokenQuotaStatus(providerType, providerStatus, usageCache = null, bucket = CODEX_QUOTA_BUCKET.GENERAL) {
    const config = providerStatus?.config || {};
    const { max5hPercent, maxWeeklyPercent } = getCodexQuotaLimits(config, bucket);
    if (!max5hPercent && !maxWeeklyPercent) {
        return { limited: false, exceeded: false, configured: false };
    }

    const uuid = config.uuid || providerStatus?.uuid;
    if (!uuid) {
        return { limited: true, exceeded: false, reason: null };
    }

    const warnings = [];
    const cachedUsage = getCachedCodexUsageForProvider(providerType, uuid, usageCache);
    const applicability = cachedUsage?.summary?.quotaApplicability
        || getCodexQuotaApplicability(cachedUsage || {});

    if (max5hPercent) {
        const usagePercent = getCodexCachedUsagePercent(providerType, uuid, usageCache, 'primary_window', bucket);
        if (usagePercent === null) {
            const status = applicability?.general?.short?.status;
            if (status !== 'not_applicable') {
                warnings.push(`official ${bucket} 5h usage percent unavailable`);
            }
        } else if (usagePercent >= max5hPercent) {
            return {
                limited: true,
                exceeded: true,
                configured: true,
                bucket,
                reason: `${bucket} 5h usage quota reached (${usagePercent.toFixed(1)}%/${max5hPercent}%)`,
                usagePercent
            };
        }
    }

    if (maxWeeklyPercent) {
        const usagePercent = getCodexCachedUsagePercent(providerType, uuid, usageCache, 'secondary_window', bucket);
        if (usagePercent === null) {
            warnings.push(`official ${bucket} weekly usage percent unavailable`);
        } else if (usagePercent >= maxWeeklyPercent) {
            return {
                limited: true,
                exceeded: true,
                configured: true,
                bucket,
                reason: `${bucket} weekly usage quota reached (${usagePercent.toFixed(1)}%/${maxWeeklyPercent}%)`,
                usagePercent
            };
        }
    }

    return { limited: true, exceeded: false, configured: true, reason: warnings.join('; ') || null };
}

function getCodexQuotaFilterTtlMs(globalConfig = {}, unavailable = false) {
    const configured = unavailable
        ? globalConfig.CODEX_UNAVAILABLE_CACHE_TTL_MS ?? globalConfig.codexUnavailableCacheTtlMs
        : globalConfig.CODEX_QUOTA_FILTER_CACHE_TTL_MS ?? globalConfig.codexQuotaFilterCacheTtlMs;
    const fallback = unavailable ? 60_000 : 30_000;
    const value = Number(configured ?? fallback);
    return Math.min(Math.max(Number.isFinite(value) ? value : fallback, 500), 300_000);
}

function getCodexUsageCacheVersion(usageCache) {
    return usageCache?.timestamp || 'none';
}

export function getCodexModelFallbackTarget(requestedModel, globalConfig = {}) {
    const model = String(requestedModel || '').trim();
    if (!model) return null;
    const configured = globalConfig?.CODEX_UNAVAILABLE_MODEL_FALLBACKS
        || globalConfig?.codexUnavailableModelFallbacks
        || {};
    const target = Object.prototype.hasOwnProperty.call(configured, model)
        ? configured[model]
        : null;
    if (!target || target === false || target === model) return null;
    return String(target);
}

/**
 * Manages a pool of API service providers, handling their health and selection.
 */
export class ProviderPoolManager {
    // 默认健康检查模型配置
    // 键名必须与 MODEL_PROVIDER 常量值一致
    static DEFAULT_HEALTH_CHECK_MODELS = {
        'gemini-cli-oauth': 'gemini-2.5-flash',
        'gemini-antigravity': 'gemini-2.5-flash-lite',
        'openai-custom': 'gpt-4o-mini',
        'atlascloud': 'gpt-4o-mini',
        'claude-custom': 'claude-3-7-sonnet-20250219',
        'claude-kiro-oauth': 'claude-haiku-4-5',
        'openai-qwen-oauth': 'qwen3-coder-flash',
        'openai-iflow': 'qwen3-coder-plus',
        'openai-codex-oauth': 'gpt-6-luna',
        'openaiResponses-custom': 'gpt-4o-mini',
        'forward-api': 'gpt-4o-mini',
        'grok-cli-oauth': 'grok-4.7',
        'grok-web': 'grok-4.1-mini',
    };

    constructor(providerPools, options = {}) {
        this.providerPools = providerPools;
        this.globalConfig = options.globalConfig || {}; // 存储全局配置
        this.providerStatus = {}; // Tracks health and usage for each provider instance
        this.roundRobinIndex = {}; // Tracks the current index for round-robin selection for each provider type
        this.imageRoundRobinIndex = new Map(); // Tracks image-only round-robin cursors by provider type and model
        // 使用 ?? 运算符确保 0 也能被正确设置，而不是被 || 替换为默认值
        this.maxErrorCount = options.maxErrorCount ?? 10; // Default to 10 errors before marking unhealthy
        this.healthCheckInterval = options.healthCheckInterval ?? 10 * 60 * 1000; // Default to 10 minutes

            // 日志级别控制
        this.logLevel = options.logLevel || 'info'; // 'debug', 'info', 'warn', 'error'
        
        // 添加防抖机制，避免频繁的文件 I/O 操作
        this.saveDebounceTime = options.saveDebounceTime ?? 10000; // 默认10秒批量落盘
        this.saveTimer = null;
        this.pendingPolicySaves = new Map();
        this.pendingSaves = new Set(); // 记录待保存的 providerType
        this.activeSaveTypes = new Set();
        this.statePersistenceFailure = null;
        this.localAcquisitionOwners = new WeakMap();
        this.coordination = options.coordination || null;
        this.persistenceEnabled = process.env.RUNTIME_WORKER_ROLE !== 'execution' && options.persistenceEnabled !== false;
        this.protectedRuntime = process.env.RUNTIME_MULTI_WORKER_ENABLED === 'true';
        validateRuntimePools(this.providerPools, { allowMissing: !this.protectedRuntime });
        if (this.protectedRuntime) assertRuntimeAdmission(this.providerPools, options.runtimeAdmission);
        this.localCodexRpm = new LocalProviderRpmLimiter();
        this.stateEventSink = options.stateEventSink || null;
        this.configEventSink = options.configEventSink || null;
        this.identityEventSink = options.identityEventSink || null;
        this.providerConfigRevision = Number(options.providerConfigRevision || 0);
        this.serviceAdapterFactory = options.serviceAdapterFactory || getServiceAdapter;
        this.pendingStateEvents = new Map();
        this.runtimeSource = crypto.randomUUID();
        this.runtimeBaselines = new Map();
        this.runtimeBaselineGenerations = new Map();
        this.runtimeBootstrapTypes = new Set();
        this.unprovenRuntimeProviders = new Set();
        this.providerStateEventTimes = new Map();
        this.stateEventTimer = null;
        this.stateAckWaiters = new Set();
        this.providerIdentityConflicts = 0;
        
        // Fallback 链配置
        this.fallbackChain = options.globalConfig?.providerFallbackChain || {};
        
        // Model Fallback 映射配置
        this.modelFallbackMapping = options.globalConfig?.modelFallbackMapping || {};

        // Mixed Provider Pool 配置：将多个 providerType 展平后统一按 providerWeight 选点
        this.mixedProviderPools = options.globalConfig?.mixedProviderPools || {};

        // 并发控制：每个 providerType 的选择锁
        // 用于确保 selectProvider 的排序 and 更新操作是原子的
        this._selectionLocks = {};
        this._isSelecting = {}; // 同步标志位锁
        this._codexStickyHotStats = new Map();
        this._codexPoolExhaustedSnapshots = new Map();
        this._codexPoolSnapshotLocks = new Map();
        this._codexQuotaFilterSnapshots = new Map();
        this._codexQuotaFilterMetrics = {
            calls: 0,
            cacheHits: 0,
            cacheMisses: 0,
            providersScanned: 0,
            unavailableProviders: 0,
            crossWorkerReuse: 0,
            fastPathHits: 0,
            fastPathMisses: 0,
            fastPathFallbackFailures: 0
        };
        this._antigravityAvailabilityLocal = new Map();
        this._antigravityAvailabilityFlights = new Map();
        this._antigravityAvailabilityRevision = 0;
        this._antigravityAvailabilityModelRevisions = new Map();
        this._antigravityAvailabilityLastInvalidateAt = new Map();
        this._antigravityCredentialHashCache = new Map();
        this._antigravityAvailabilityScopeCache = new Map();
        this._antigravityPlanFilterCache = { usageCache: null, byUuid: new Map() };
        this._antigravityAvailabilityMetrics = {
            cacheHits: 0,
            cacheMisses: 0,
            negativeCacheHits: 0,
            singleFlightHits: 0,
            providersScanned: 0,
            refreshMs: 0,
            invalidations: 0,
            allModelsUnavailable: 0
        };
        this._antigravityRoutingMetrics = {
            sourceAttempts: 0,
            fallbackAttempts: 0,
            fallbackSuccesses: 0,
            skippedByNegativeCache: 0,
            allModelsUnavailable: 0,
            queueEnqueued: 0,
            queueWaitMs: 0,
            queueTimeouts: 0,
            retrySuppressed: 0,
            modelNotFoundMarked: 0,
            modelNotFoundFastFails: 0,
            availableModelsUnknown: 0
        };
        this._antigravityModelNotFound = new Map();
        this._antigravityModelNotFoundSync = { fetchedAt: 0, promise: null };
        this._antigravityAvailableModelsWarnedAt = 0;
        this._providerSelectionLoadStats = new Map();
        this._poolKeySchedulers = new Map();
        this._geminiElasticQueue = {
            waiting: 0,
            queuedBytes: 0,
            perKeyModel: new Map(),
            waiters: new Set()
        };

        // --- V2: 读写分离 and 异步刷新队列 ---
        // 刷新并发控制配置
        this.refreshConcurrency = {
            global: options.globalConfig?.REFRESH_CONCURRENCY_GLOBAL ?? 2, // 全局最大并行提供商数
            perProvider: options.globalConfig?.REFRESH_CONCURRENCY_PER_PROVIDER ?? 1 // 每个提供商内部最大并行数
        };
        
        this.activeProviderRefreshes = 0; // 当前正在刷新的提供商类型数量
        this.globalRefreshWaiters = []; // 等待全局并发槽位的任务
        
        this.warmupTarget = options.globalConfig?.WARMUP_TARGET || 0; // 默认预热0个节点
        this.refreshingUuids = new Set(); // 正在刷新的节点 UUID 集合
        this.deferredAuthRefreshes = new Map();
        this.healthCheckPromises = new Map(); // 同一凭据只允许一个上游健康检测
        
        this.refreshQueues = {}; // 按 providerType 分组的队列
        // 缓冲队列机制：延迟5秒，去重后再执行刷新
        this.refreshBufferQueues = {}; // 按 providerType 分组的缓冲队列
        this.refreshBufferTimers = {}; // 按 providerType 分组的定时器
        this.bufferDelay = options.globalConfig?.REFRESH_BUFFER_DELAY ?? 5000; // 默认5秒缓冲延迟
        this.refreshTaskTimeoutMs = options.globalConfig?.REFRESH_TASK_TIMEOUT_MS ?? 60000; // 默认60秒刷新超时
        this.refreshShutdownRequested = false;
        this.refreshShutdownPromise = null;
        this.activeRefreshTasks = new Set();
        this.activeRefreshOperations = new Set();
        this.refreshRetryTimers = new Map();
        
        // 用于并发选点时的原子排序辅助（自增序列）
        this._selectionSequence = 0;
 
        this.initializeProviderStatus();
    }

    _getCodexStickyHotShardConfig() {
        return {
            enabled: !isFalseConfigFlag(this.globalConfig?.CODEX_STICKY_HOT_SHARD_ENABLED),
            windowMs: getPositiveIntegerConfig(
                this.globalConfig?.CODEX_STICKY_HOT_SHARD_WINDOW_MS,
                DEFAULT_CODEX_STICKY_HOT_SHARD_WINDOW_MS
            ),
            minRequests: getPositiveIntegerConfig(
                this.globalConfig?.CODEX_STICKY_HOT_SHARD_MIN_REQUESTS,
                DEFAULT_CODEX_STICKY_HOT_SHARD_MIN_REQUESTS
            ),
            maxShards: getPositiveIntegerConfig(
                this.globalConfig?.CODEX_STICKY_HOT_SHARD_MAX_SHARDS,
                DEFAULT_CODEX_STICKY_HOT_SHARD_MAX_SHARDS
            )
        };
    }

    _recordCodexStickyHotRequest(stickyProviderKey, now = Date.now()) {
        const config = this._getCodexStickyHotShardConfig();
        const existing = this._codexStickyHotStats.get(stickyProviderKey) || { buckets: new Map() };
        const cutoff = now - config.windowMs;
        const bucketMs = Math.min(CODEX_HOT_KEY_BUCKET_MS, Math.max(1000, config.windowMs));
        const bucket = Math.floor(now / bucketMs) * bucketMs;
        const buckets = existing.buckets instanceof Map ? existing.buckets : new Map();
        buckets.set(bucket, (buckets.get(bucket) || 0) + 1);

        let count = 0;
        for (const [bucketStart, bucketCount] of buckets.entries()) {
            if (bucketStart < cutoff) {
                buckets.delete(bucketStart);
                continue;
            }
            count += bucketCount;
        }

        const stats = { buckets };
        this._codexStickyHotStats.set(stickyProviderKey, stats);
        return { count, config };
    }

    _getCodexHotObservationId(stickyProviderKey, options = {}) {
        if (options.hotRequestObservationId) return String(options.hotRequestObservationId);
        const store = requestContext.getStore();
        if (store.requestId) return String(store.requestId);
        store.codexHotObservationIds = store.codexHotObservationIds || new Map();
        if (!store.codexHotObservationIds.has(stickyProviderKey)) {
            store.codexHotObservationIds.set(
                stickyProviderKey,
                `selection:${crypto.randomUUID()}`
            );
        }
        return store.codexHotObservationIds.get(stickyProviderKey);
    }

    async _getCodexStickyHotRequestCount(stickyProviderKey, options = {}, now = Date.now()) {
        const config = this._getCodexStickyHotShardConfig();
        if (!config.enabled) return { count: 0, config };
        if (this.coordination?.recordHotRequest) {
            const result = await this.coordination.recordHotRequest(stickyProviderKey, {
                observationId: this._getCodexHotObservationId(stickyProviderKey, options),
                now,
                windowMs: config.windowMs,
                bucketMs: Math.min(CODEX_HOT_KEY_BUCKET_MS, Math.max(1000, config.windowMs))
            });
            return { count: Number(result?.count || 0), config };
        }
        return this._recordCodexStickyHotRequest(stickyProviderKey, now);
    }

    _getCodexHotShardCount(requestCount, providerCount, config) {
        if (!config.enabled || providerCount < 2 || requestCount < config.minRequests) {
            return 1;
        }
        let desired = 2;
        if (requestCount >= config.minRequests * 12) {
            desired = 5;
        } else if (requestCount >= config.minRequests * 6) {
            desired = 4;
        } else if (requestCount >= config.minRequests * 3) {
            desired = 3;
        }
        return Math.max(1, Math.min(config.maxShards, providerCount, desired));
    }

    _getProviderSelectionLoadKey(providerType, provider) {
        const uuid = provider?.uuid || provider?.config?.uuid || '';
        return `${providerType}:${uuid}`;
    }

    _recordProviderSelectionLoad(providerType, provider, now = Date.now()) {
        if (!providerType || !provider) return;
        const key = this._getProviderSelectionLoadKey(providerType, provider);
        if (!key) return;

        const bucket = Math.floor(now / PROVIDER_SELECTION_LOAD_BUCKET_MS) * PROVIDER_SELECTION_LOAD_BUCKET_MS;
        const existing = this._providerSelectionLoadStats.get(key) || { buckets: new Map() };
        const buckets = existing.buckets instanceof Map ? existing.buckets : new Map();
        buckets.set(bucket, (buckets.get(bucket) || 0) + 1);
        this._providerSelectionLoadStats.set(key, { buckets });
        this._pruneProviderSelectionLoadStats(key, now);
    }

    _pruneProviderSelectionLoadStats(key, now = Date.now()) {
        const stats = this._providerSelectionLoadStats.get(key);
        if (!stats?.buckets) return;
        const cutoff = now - PROVIDER_SELECTION_LOAD_MAX_WINDOW_MS;
        for (const bucketStart of stats.buckets.keys()) {
            if (bucketStart < cutoff) {
                stats.buckets.delete(bucketStart);
            }
        }
        if (stats.buckets.size === 0) {
            this._providerSelectionLoadStats.delete(key);
        }
    }

    _getProviderSelectionLoad(providerType, provider, windowMs, now = Date.now()) {
        const key = this._getProviderSelectionLoadKey(providerType, provider);
        const stats = this._providerSelectionLoadStats.get(key);
        if (!stats?.buckets) return 0;

        const cutoff = now - windowMs;
        let count = 0;
        for (const [bucketStart, bucketCount] of stats.buckets.entries()) {
            if (bucketStart >= cutoff) {
                count += bucketCount;
            }
        }
        return count;
    }

    _getEligibleBalanceSiblings(providerType, excludeUuid) {
        return (this.providerStatus[providerType] || []).filter(provider =>
            provider.uuid !== excludeUuid &&
            provider.config.isHealthy &&
            !(provider.config.isArchived || provider.config.isDisabled) &&
            !provider.config.needsRefresh
        );
    }

    _getProviderBalanceUnits(providerType, providerStatus, now = Date.now()) {
        const recentLoad = this._getProviderSelectionLoad(
            providerType,
            providerStatus,
            PROVIDER_SELECTION_LOAD_MAX_WINDOW_MS,
            now
        );
        return recentLoad > 0 ? recentLoad : (providerStatus.config.usageCount || 0);
    }

    _getProviderWeightedBalanceScore(providerType, providerStatus, now = Date.now(), requestedModel = null, options = {}) {
        const weight = getSelectionWeight(providerType, providerStatus.config, requestedModel, options);
        return this._getProviderBalanceUnits(providerType, providerStatus, now) / weight;
    }

    _seedProviderSelectionLoad(providerType, provider, targetCount, now = Date.now()) {
        const key = this._getProviderSelectionLoadKey(providerType, provider);
        if (!key) return;

        const normalizedCount = Math.max(0, Math.round(Number(targetCount) || 0));
        if (normalizedCount <= 0) {
            this._providerSelectionLoadStats.delete(key);
            return;
        }

        const bucket = Math.floor(now / PROVIDER_SELECTION_LOAD_BUCKET_MS) * PROVIDER_SELECTION_LOAD_BUCKET_MS;
        this._providerSelectionLoadStats.set(key, { buckets: new Map([[bucket, normalizedCount]]) });
    }

    _syncProviderBalanceOnEnable(providerType, provider, now = Date.now()) {
        const siblings = this._getEligibleBalanceSiblings(providerType, provider.uuid);
        if (siblings.length === 0) return;

        const siblingScores = siblings.map(sibling =>
            this._getProviderWeightedBalanceScore(providerType, sibling, now)
        );
        const medianScore = medianNumber(siblingScores);
        const weight = getProviderWeight(provider.config);
        const previousUsageCount = provider.config.usageCount || 0;
        provider.config.usageCount = Math.max(0, Math.round(medianScore * weight));

        const medianRecentLoad = medianNumber(siblings.map(sibling =>
            this._getProviderSelectionLoad(
                providerType,
                sibling,
                PROVIDER_SELECTION_LOAD_MAX_WINDOW_MS,
                now
            )
        ));
        this._seedProviderSelectionLoad(providerType, provider, medianRecentLoad, now);
        provider.config.lastUsed = new Date(now).toISOString();
        provider.config._lastSelectionSeq = this._selectionSequence;

        this._log(
            'info',
            `Synced provider balance on enable: ${this._getDisplayName(provider.config)} ` +
            `(usageCount ${previousUsageCount} -> ${provider.config.usageCount}, ` +
            `recent60m -> ${Math.round(medianRecentLoad)})`
        );
    }

    _rankCodexShardProviders(providers, providerType, requestedModel, usageCache, now = Date.now(), options = {}) {
        const bucket = CODEX_QUOTA_BUCKET.GENERAL;

        return [...providers].sort((a, b) => {
            const rank = (provider) => {
                const config = provider.config || {};
                const uuid = config.uuid || provider.uuid;
                const weight = getSelectionWeight(providerType, config, requestedModel, options);
                const quota = getCodexCachedQuotaPressure(providerType, uuid, usageCache, bucket);
                const recent15m = this._getProviderSelectionLoad(providerType, provider, 15 * 60 * 1000, now);
                const recent60m = this._getProviderSelectionLoad(providerType, provider, 60 * 60 * 1000, now);
                return {
                    score:
                        quota.primary * 0.5 +
                        quota.secondary * 0.3 +
                        ((config.usageCount || 0) / weight) * 0.05 +
                        ((recent15m / weight) * 0.3) +
                        ((recent60m / weight) * 0.15) +
                        ((provider.state?.activeCount || 0) * 0.1),
                    lastUsed: config.lastUsed ? Date.parse(config.lastUsed) || 0 : 0
                };
            };
            const rankA = rank(a);
            const rankB = rank(b);
            if (rankA.score !== rankB.score) return rankA.score - rankB.score;
            if (rankA.lastUsed !== rankB.lastUsed) return rankA.lastUsed - rankB.lastUsed;
            return getProviderStableId(a).localeCompare(getProviderStableId(b));
        });
    }

    async _selectCodexHotShardProvider(providers, providerType, requestedModel, options, now) {
        if (!options.stickyProviderKey || !isCodexProviderType(providerType)) {
            return null;
        }

        const { count, config } = await this._getCodexStickyHotRequestCount(
            `${providerType}:${requestedModel || ''}:${options.stickyProviderKey}`,
            options,
            now
        );
        const shardCount = this._getCodexHotShardCount(count, providers.length, config);
        if (shardCount <= 1) {
            return null;
        }

        const usageCache = readFreshUsageCacheSync();
        const shardProviders = this
            ._rankCodexShardProviders(providers, providerType, requestedModel, usageCache, now, options)
            .slice(0, shardCount);
        if (shardProviders.length <= 1) {
            return null;
        }

        const discriminator = options.shardDiscriminator || count;
        const shardUnit = stableHashToUnitInterval(`${providerType}:${requestedModel || ''}:${options.stickyProviderKey}:shard:${discriminator}`);
        const shardIndex = Math.min(shardProviders.length - 1, Math.floor(shardUnit * shardProviders.length));
        const selected = shardProviders[shardIndex];
        if (options.selectionDiagnostics) {
            options.selectionDiagnostics.hotShardApplied = true;
        }
        this._log('debug', `Selected provider for ${providerType} by hot sticky shard ${shardIndex + 1}/${shardProviders.length}: ${this._getDisplayName(selected.config)}${requestedModel ? ` for model: ${requestedModel}` : ''}`);
        return selected;
    }

    _selectImageRoundRobinProvider(providers, providerType, requestedModel) {
        if (!Array.isArray(providers) || providers.length === 0) return null;

        const candidates = [...providers].sort((a, b) =>
            getProviderStableId(a).localeCompare(getProviderStableId(b))
        );
        const cursorKey = `${providerType}:${normalizeImageRoundRobinModel(requestedModel)}`;
        const cursor = this.imageRoundRobinIndex.get(cursorKey) || 0;
        const selected = candidates[cursor % candidates.length];
        this.imageRoundRobinIndex.set(cursorKey, cursor + 1);
        this._log(
            'debug',
            `Selected provider for ${providerType} by image round robin ` +
            `(${(cursor % candidates.length) + 1}/${candidates.length}): ${this._getDisplayName(selected.config)}` +
            `${requestedModel ? ` for model: ${requestedModel}` : ''}`
        );
        return selected;
    }

    /**
     * 强制刷新特定节点的令牌
     * @param {string} providerType 
     * @param {string} uuid 
     * @param {boolean} force 
     */
    async refreshNode(providerType, uuid, force = true) {
        if (!this.isSelectableRuntime(providerType, uuid)) return false;
        const provider = this._findProvider(providerType, uuid);
        if (provider?.config.isArchived) return false;
        if (provider) {
            this._log('info', `Manually triggering refresh for node ${this._getDisplayName(provider.config)} (${providerType})`);
            this._enqueueRefresh(providerType, provider, force);
            return true;
        }
        return false;
    }

    /**
     * 检查所有节点的配置文件，如果发现即将过期则触发刷新
     */
    async checkAndRefreshExpiringNodes() {
        this._log('info', 'Checking nodes for approaching expiration dates using provider adapters...');
        this._sweepStuckNeedsRefresh();
        
        for (const providerType in this.providerStatus) {
            const providers = this.providerStatus[providerType];
            for (const providerStatus of providers) {
                const config = providerStatus.config;
                
                // 根据 providerType 确定配置文件路径字段名
                let configPath = null;
                if (providerType.startsWith('claude-kiro')) {
                    configPath = config.KIRO_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('gemini-cli')) {
                    configPath = config.GEMINI_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('gemini-antigravity')) {
                    configPath = config.ANTIGRAVITY_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('openai-qwen')) {
                    configPath = config.QWEN_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('openai-iflow')) {
                    configPath = config.IFLOW_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('openai-codex')) {
                    configPath = config.CODEX_OAUTH_CREDS_FILE_PATH;
                } else if (providerType.startsWith('grok-cli')) {
                    configPath = config.GROK_CLI_OAUTH_CREDS_FILE_PATH || config.XAI_OAUTH_CREDS_FILE_PATH;
                }
                
                // logger.info(`Checking node ${this._getDisplayName(config)} (${providerType}) expiry date... configPath: ${configPath}`);
                // 排除禁用的节点（不健康节点也应允许尝试刷新以恢复健康）
                if (config.isArchived || config.isDisabled) continue;

                if (configPath && fs.existsSync(configPath)) {
                    try {
                        const fileContent = fs.readFileSync(configPath, 'utf-8');
                        const credData = JSON.parse(fileContent);
                        const rawExpiryTime = credData.expiry_date ?? credData.expiry ?? credData.expires_at ?? credData.expiresAt ?? credData.expired;
                        let expiryTime = null;
                        if (typeof rawExpiryTime === 'number') {
                            expiryTime = rawExpiryTime;
                        } else if (typeof rawExpiryTime === 'string') {
                            const parsedDate = Date.parse(rawExpiryTime);
                            expiryTime = Number.isNaN(parsedDate) ? Number(rawExpiryTime) : parsedDate;
                        }
                        const nearExpiryMs = (this.globalConfig?.CRON_NEAR_MINUTES || 10) * 60 * 1000;
                        if (!Number.isFinite(expiryTime)) {
                            // 凭据文件缺少 expiry 字段，无法判断是否快过期，作为安全措施强制刷新
                            this._log('warn', `Node ${this._getDisplayName(config)} (${providerType}) has no expiry field. Forcing refresh as safety measure...`);
                            this._enqueueRefresh(providerType, providerStatus);
                        } else if ((expiryTime - Date.now()) < nearExpiryMs) {
                            this._log('warn', `Node ${this._getDisplayName(config)} (${providerType}) is near expiration. Enqueuing refresh...`);
                            this._enqueueRefresh(providerType, providerStatus);
                        }
                    } catch (err) {
                        this._log('error', `Failed to check expiry for node ${this._getDisplayName(config)}: ${err.message}`);
                    }
                } else {
                    this._log('debug', `Node ${this._getDisplayName(config)} (${providerType}) has no valid config file path or file does not exist.`);
                }
            }
        }
    }

    _scheduleAntigravityModelProbes() {
        for (const type in this.providerStatus) {
            if (!isAntigravityProviderType(type)) continue;
            const candidate = (this.providerStatus[type] || []).find(
                provider => provider.config.isHealthy && !(provider.config.isArchived || provider.config.isDisabled)
            );
            if (candidate) {
                void this._probeAntigravityAvailableModels(type, candidate);
            }
        }
    }

    /**
     * 系统预热逻辑：按提供商分组，每组预热 warmupTarget 个节点
     * @returns {Promise<void>}
     */
    async warmupNodes() {
        this._scheduleAntigravityModelProbes();
        if (this.warmupTarget <= 0) return;
        this._log('info', `Starting system warmup (Group Target: ${this.warmupTarget} nodes per provider)...`);

        const nodesToWarmup = [];

        for (const type in this.providerStatus) {
            const pool = this.providerStatus[type];
            
            // 挑选当前提供商下需要预热的节点
            const candidates = pool
                .filter(p => p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !this.refreshingUuids.has(p.uuid))
                .sort((a, b) => {
                    // 优先级 A: 明确标记需要刷新的
                    if (a.config.needsRefresh && !b.config.needsRefresh) return -1;
                    if (!a.config.needsRefresh && b.config.needsRefresh) return 1;

                    // 优先级 B: 按照正常的选择权重排序（最久没用过的优先补）
                    const scoreA = this._calculateNodeScore(a);
                    const scoreB = this._calculateNodeScore(b);
                    return scoreA - scoreB;
                })
                .slice(0, this.warmupTarget);

            candidates.forEach(p => nodesToWarmup.push({ type, status: p }));
        }

        this._log('info', `Warmup: Selected total ${nodesToWarmup.length} nodes across all providers to refresh.`);

        for (const node of nodesToWarmup) {
            this._enqueueRefresh(node.type, node.status, true);
        }

        // 注意：warmupNodes 不等待队列结束，它是异步后台执行的
    }

    /**
     * 将节点放入缓冲队列，延迟5秒后去重并执行刷新
     * @param {string} providerType 
     * @param {object} providerStatus 
     * @param {boolean} force - 是否强制刷新（跳过缓冲队列）
     * @private
     */
    _enqueueRefresh(providerType, providerStatus, force = false) {
        if (!this.isSelectableRuntime(providerType, providerStatus.uuid)) return;
        if (this.refreshShutdownRequested) {
            this._log('debug', `Ignoring refresh enqueue for ${providerType} during shutdown.`);
            return;
        }
        const uuid = providerStatus.uuid;
        
        // 如果节点被禁用，不进行刷新
        if (providerStatus.config.isArchived || providerStatus.config.isDisabled) {
            this._log('debug', `Skipping refresh for disabled node ${this._getDisplayName(providerStatus.config)}`);
            return;
        }
        
        // 如果已经在刷新中，直接返回
        if (this.refreshingUuids.has(uuid)) {
            this._log('debug', `Node ${this._getDisplayName(providerStatus.config)} is already in refresh queue.`);
            return;
        }

        // 强制刷新或池内可调度节点不足时，跳过缓冲直接入队
        const healthyCount = this.getHealthyCount(providerType);
        if (force || healthyCount < 5) {
            if (!force) {
                this._log('info', `Provider ${providerType} has only ${healthyCount} healthy nodes. Bypassing buffer and enqueuing refresh for ${this._getDisplayName(providerStatus.config)} immediately.`);
            }
            this._enqueueRefreshImmediate(providerType, providerStatus, force);
            return;
        }

        // 初始化缓冲队列
        if (!this.refreshBufferQueues[providerType]) {
            this.refreshBufferQueues[providerType] = new Map(); // 使用 Map 自动去重
        }

        const bufferQueue = this.refreshBufferQueues[providerType];
        
        // 检查是否已在缓冲队列中
        const existing = bufferQueue.get(uuid);
        const isNewEntry = !existing;
        
        // 更新或添加节点（保留 force: true 状态）
        bufferQueue.set(uuid, {
            providerStatus: { ...providerStatus, refreshGeneration: providerStatus.refreshGeneration ?? runtimeBinding(providerStatus.config) },
            force: existing ? (existing.force || force) : force
        });
        
        if (isNewEntry) {
            this._log('debug', `Node ${this._getDisplayName(providerStatus.config)} added to buffer queue for ${providerType}. Buffer size: ${bufferQueue.size}`);
        } else {
            this._log('debug', `Node ${this._getDisplayName(providerStatus.config)} already in buffer queue, updated force flag. Buffer size: ${bufferQueue.size}`);
        }

        // 只在新增节点或缓冲队列为空时重置定时器
        // 避免频繁重置导致刷新被无限延迟
        if (isNewEntry || !this.refreshBufferTimers[providerType]) {
            // 清除之前的定时器
            if (this.refreshBufferTimers[providerType]) {
                clearTimeout(this.refreshBufferTimers[providerType]);
            }

            // 设置新的定时器，延迟5秒后处理缓冲队列
            this.refreshBufferTimers[providerType] = setTimeout(() => {
                this._flushRefreshBuffer(providerType);
            }, this.bufferDelay);
        }
    }

    /**
     * 处理缓冲队列，将去重后的节点放入实际刷新队列
     * @param {string} providerType 
     * @private
     */
    _flushRefreshBuffer(providerType) {
        if (this.refreshShutdownRequested) {
            delete this.refreshBufferQueues[providerType];
            delete this.refreshBufferTimers[providerType];
            return;
        }
        const bufferQueue = this.refreshBufferQueues[providerType];
        if (!bufferQueue || bufferQueue.size === 0) {
            return;
        }

        this._log('info', `Flushing refresh buffer for ${providerType}. Processing ${bufferQueue.size} unique nodes.`);

        // 将缓冲队列中的所有节点放入实际刷新队列
        for (const [uuid, { providerStatus, force }] of bufferQueue.entries()) {
            this._enqueueRefreshImmediate(providerType, providerStatus, force);
        }

        // 清空缓冲队列和定时器
        bufferQueue.clear();
        delete this.refreshBufferTimers[providerType];
    }

    /**
     * 立即将节点放入刷新队列（内部方法，由缓冲队列调用）
     * @param {string} providerType 
     * @param {object} providerStatus 
     * @param {boolean} force 
     * @private
     */
    _enqueueRefreshImmediate(providerType, providerStatus, force = false) {
        if (!this.isSelectableRuntime(providerType, providerStatus.uuid)) return;
        if (this.refreshShutdownRequested) {
            this._log('debug', `Ignoring immediate refresh enqueue for ${providerType} during shutdown.`);
            return;
        }
        const uuid = providerStatus.uuid;
        // The buffer and the concurrency queue may both outlive a reauthorization.
        // Freeze the generation before reserving a slot; check it again on dispatch.
        const generation = providerStatus.refreshGeneration ?? runtimeBinding(providerStatus.config);
        if (generation || this.protectedRuntime) {
            const live = this._findProvider(providerType, uuid)?.config;
            if (!generation || generation !== runtimeBinding(live) || live.isArchived || live.isDisabled) return;
            providerStatus = { ...providerStatus, refreshGeneration: generation };
        }

        // 再次检查是否已经在刷新中（防止并发问题）
        if (this.refreshingUuids.has(uuid)) {
            this._log('debug', `Node ${this._getDisplayName(providerStatus.config)} is already in refresh queue (immediate check).`);
            return;
        }

        this.refreshingUuids.add(uuid);

        // 初始化提供商队列
        if (!this.refreshQueues[providerType]) {
            this.refreshQueues[providerType] = {
                activeCount: 0,
                waitingTasks: [],
                ownsGlobalSlot: false,
                waitingForGlobalSlot: false
            };
        }

        const queue = this.refreshQueues[providerType];

        const runTask = async () => {
            let outcome;
            try {
                outcome = await this._refreshNodeToken(providerType, providerStatus, force);
            } catch (err) {
                this._log('error', `Failed to process refresh for node ${this._getDisplayName(providerStatus.config)}: ${err.message}`);
            } finally {
                this.refreshingUuids.delete(uuid);
                const pending = this.deferredAuthRefreshes.get(uuid);
                this.deferredAuthRefreshes.delete(uuid);

                // 再次获取当前队列引用
                const currentQueue = this.refreshQueues[providerType];
                if (!currentQueue) return;

                currentQueue.activeCount--;

                // 1. 尝试从当前提供商队列中取下一个任务
                if (!this.refreshShutdownRequested && currentQueue.waitingTasks.length > 0) {
                    const nextTask = currentQueue.waitingTasks.shift();
                    currentQueue.activeCount++;
                    this._startTrackedRefreshTask(nextTask, providerType);
                } else if (currentQueue.activeCount === 0) {
                    const ownsGlobalSlot = currentQueue.ownsGlobalSlot;
                    currentQueue.ownsGlobalSlot = false;

                    // 清理空队列：无论是否持有全局槽位，都应删除已无任务的队列对象
                    if (currentQueue.waitingTasks.length === 0 &&
                        this.refreshQueues[providerType] === currentQueue) {
                        delete this.refreshQueues[providerType];
                    }

                    // 只有持有全局槽位的任务才能递减计数器
                    if (ownsGlobalSlot) {
                        this.activeProviderRefreshes = Math.max(0, this.activeProviderRefreshes - 1);
                    }

                    // 3. 尝试启动下一个等待中的提供商队列
                    if (!this.refreshShutdownRequested && this.globalRefreshWaiters.length > 0) {
                        const nextProviderStart = this.globalRefreshWaiters.shift();
                        nextProviderStart();
                    }
                }
                if (pending && !this.refreshShutdownRequested) {
                    for (const request of pending.values()) {
                        const sameOwner = request.type === providerType && runtimeBinding(request.captured) === generation;
                        // A skipped operation did not consume a token. Only a real
                        // exchange for this owner can settle its deferred demand.
                        if (!sameOwner || outcome === false) {
                            this.markProviderNeedRefresh(request.type, request.captured, request.cause);
                        }
                    }
                }
            }
        };
        runTask.refreshUuid = uuid;
        runTask.providerType = providerType;

        const tryStartProviderQueue = () => {
            const currentQueue = this.refreshQueues[providerType];
            if (!currentQueue || this.refreshShutdownRequested) {
                if (runTask.refreshUuid) this.refreshingUuids.delete(runTask.refreshUuid);
                return;
            }

            if (currentQueue.activeCount < this.refreshConcurrency.perProvider) {
                currentQueue.activeCount++;
                this._startTrackedRefreshTask(runTask, providerType);
            } else {
                currentQueue.waitingTasks.push(runTask);
            }
        };

        // 检查全局并发限制（按提供商分组）
        // 情况1: 该提供商已经在运行，直接加入其队列（不占用新的全局槽位）
        if (queue.ownsGlobalSlot) {
            tryStartProviderQueue();
        }
        // 情况2: 该提供商正在等待全局槽位，后续任务只加入队列
        else if (queue.waitingForGlobalSlot) {
            queue.waitingTasks.push(runTask);
        }
        // 情况3: 该提供商未运行，需要检查全局槽位，此路径持有全局槽位
        else if (this.activeProviderRefreshes < this.refreshConcurrency.global) {
            queue.ownsGlobalSlot = true;
            this.activeProviderRefreshes++;
            tryStartProviderQueue();
        }
        // 情况4: 全局槽位已满，进入等待队列，由等待回调负责标记持槽
        else {
            queue.waitingForGlobalSlot = true;
            const startWaitingProvider = () => {
                if (this.refreshShutdownRequested) {
                    this.refreshingUuids.delete(uuid);
                    return;
                }

                // 重新获取最新的队列引用
                if (!this.refreshQueues[providerType]) {
                    this.refreshQueues[providerType] = {
                        activeCount: 0,
                        waitingTasks: [],
                        ownsGlobalSlot: false,
                        waitingForGlobalSlot: false
                    };
                }
                // 从等待队列启动时持有全局槽位
                const currentQueue = this.refreshQueues[providerType];
                currentQueue.waitingForGlobalSlot = false;
                currentQueue.ownsGlobalSlot = true;
                this.activeProviderRefreshes++;
                tryStartProviderQueue();
            };
            startWaitingProvider.refreshUuid = uuid;
            startWaitingProvider.providerType = providerType;
            this.globalRefreshWaiters.push(startWaitingProvider);
        }
    }

    _startTrackedRefreshTask(task, providerType) {
        if (this.refreshShutdownRequested) {
            if (task.refreshUuid) this.refreshingUuids.delete(task.refreshUuid);
            return null;
        }

        const taskPromise = Promise.resolve().then(task);
        this.activeRefreshTasks.add(taskPromise);
        taskPromise.then(
            () => this.activeRefreshTasks.delete(taskPromise),
            error => {
                this.activeRefreshTasks.delete(taskPromise);
                this._log('error', `Failed to execute refresh task for ${providerType}: ${error.message}`);
            }
        );
        return taskPromise;
    }

    _trackRefreshOperation(operation) {
        const operationPromise = Promise.resolve(operation);
        this.activeRefreshOperations.add(operationPromise);
        operationPromise.then(
            () => this.activeRefreshOperations.delete(operationPromise),
            () => this.activeRefreshOperations.delete(operationPromise)
        );
        return operationPromise;
    }

    shutdownRefreshQueue() {
        if (this.refreshShutdownPromise) {
            return this.refreshShutdownPromise;
        }

        this.refreshShutdownRequested = true;

        for (const { timer } of this.refreshRetryTimers.values()) {
            clearTimeout(timer);
        }
        this.refreshRetryTimers.clear();
        this.deferredAuthRefreshes.clear();

        for (const timer of Object.values(this.refreshBufferTimers)) {
            clearTimeout(timer);
        }
        this.refreshBufferTimers = {};
        this.refreshBufferQueues = {};

        for (const [providerType, queue] of Object.entries(this.refreshQueues)) {
            for (const task of queue.waitingTasks.splice(0)) {
                if (task.refreshUuid) this.refreshingUuids.delete(task.refreshUuid);
            }
            if (queue.activeCount === 0) {
                delete this.refreshQueues[providerType];
            }
        }

        for (const waiter of this.globalRefreshWaiters.splice(0)) {
            if (waiter.refreshUuid) this.refreshingUuids.delete(waiter.refreshUuid);
            const queue = this.refreshQueues[waiter.providerType];
            if (queue?.activeCount === 0 && queue.waitingTasks.length === 0) {
                delete this.refreshQueues[waiter.providerType];
            }
        }

        const drainActiveTasks = async () => {
            while (this.activeRefreshTasks.size > 0 || this.activeRefreshOperations.size > 0) {
                await Promise.allSettled([
                    ...this.activeRefreshTasks,
                    ...this.activeRefreshOperations
                ]);
            }
        };
        this.refreshShutdownPromise = drainActiveTasks();
        return this.refreshShutdownPromise;
    }

    /**
     * 实际执行节点刷新逻辑
     * @private
     */
    async _refreshNodeToken(providerType, providerStatus, force = false) {
        const current = this._findProvider(providerType, providerStatus.uuid);
        if (!current || current.config.isArchived || current.config.isDisabled
            || !this.isSelectableRuntime(providerType, providerStatus.uuid)
            || (providerStatus.refreshGeneration && providerStatus.refreshGeneration !== runtimeBinding(current.config))
            || runtimeBinding(providerStatus.config) !== runtimeBinding(current.config)) return false;
        const config = current.config;
        const refreshGeneration = runtimeBinding(config);
        const retryKey = refreshKey(providerType, config.uuid);
        const waiting = this.refreshRetryTimers.get(retryKey);
        const awaitingAuth = waiting?.type === providerType && waiting.generation === refreshGeneration
            && waiting.target.refreshCause?.reason === 'auth';
        // An expiry scan (including a previously buffered heartbeat) is weaker
        // evidence than a rejected credential. It cannot resolve that rejection.
        if (awaitingAuth && !force) return false;
        const stillCurrent = () => this.isSelectableRuntime(providerType, config.uuid)
            && refreshGeneration === runtimeBinding(this._findProvider(providerType, config.uuid)?.config);
        let refreshFence = null;
        let refreshFenceTimer = null;
        let pendingExchange = null;
        const validate = async () => {
            if ((refreshFence !== null && !await this.coordination.validateRefreshFence(providerType, config.uuid, refreshFence))
                || !stillCurrent() || config.isDisabled || config.isArchived) {
                throw Object.assign(new Error('Stale OAuth refresh'), { code: 'STALE_REFRESH_FENCE', skipErrorCount: true });
            }
        };

        const getAdapter = () => {
            const tempConfig = { ...this.globalConfig, ...config, MODEL_PROVIDER: providerType };
            delete tempConfig.providerPools;
            return this.serviceAdapterFactory(tempConfig);
        };
        if (this.coordination?.acquireRefreshFence) {
            if (providerStatus.refreshCause && await adoptedPeerCredential(getAdapter(), providerStatus.refreshCause, refreshGeneration, config)) {
                if (stillCurrent() && config.needsRefresh) {
                    config.needsRefresh = false;
                    this._debouncedSave(providerType);
                }
                return false;
            }
            if (!stillCurrent()) return false;
            refreshFence = await this.coordination.acquireRefreshFence(
                providerType,
                config.uuid,
                this.refreshTaskTimeoutMs + 30000
            );
            if (refreshFence === null) {
                if (!stillCurrent()) return false;
                this._log('info', `Token refresh already owned by another worker for ${this._getDisplayName(config)}; scheduling recheck`);
                // Waiting for a peer isn't a failed OAuth exchange. The pending
                // retry already bounds contention; preserve real cooldowns.
                if (!isCodexProviderType(providerType) && !providerType.startsWith(MODEL_PROVIDER.GROK_CLI)) {
                    config.lastRefreshAttemptTime = Date.now();
                }
                this._scheduleRefreshRetryAfterFence(providerType, providerStatus);
                return false;
            }
            const refreshFenceTtl = this.refreshTaskTimeoutMs + 30000;
            refreshFenceTimer = setInterval(() => {
                this.coordination.renewRefreshFence?.(providerType, config.uuid, refreshFence, refreshFenceTtl).catch(error => {
                    this._log('warn', `Failed to renew refresh fence for ${this._getDisplayName(config)}: ${error.message}`);
                });
            }, Math.min(20000, Math.max(1000, Math.floor(refreshFenceTtl / 3))));
            refreshFenceTimer.unref?.();
        }
        
        try {
            if (!stillCurrent() || this._findProvider(providerType, config.uuid)?.config.isArchived) return false;
            // Only after obtaining the fence may an explicit force refresh take
            // over the pending job. A failed acquisition leaves its timer alive.
            if (awaitingAuth && !providerStatus.refreshCause && this.refreshRetryTimers.get(retryKey) === waiting) {
                clearTimeout(waiting.timer);
                this.refreshRetryTimers.delete(retryKey);
            }
            const currentRefreshCount = config.refreshCount || 0;
            if (currentRefreshCount >= 5 && !force) {
                this.markProviderUnhealthyImmediately(providerType, config, 'Maximum refresh count (5) reached');
                return;
            }
            // 增加刷新计数
            config.refreshCount = currentRefreshCount + 1;

            // 使用适配器进行刷新
            const serviceAdapter = getAdapter();
            
            // 调用适配器的 refreshToken 方法（内部封装了具体的刷新逻辑）
            if (typeof serviceAdapter.refreshToken === 'function') {
                const startTime = Date.now();
                const options = { cause: providerStatus.refreshCause, validate, binding: config,
                    generation: this.protectedRuntime ? refreshGeneration : null };
                let refreshOperation;
                if (force) {
                    if (typeof serviceAdapter.forceRefreshToken === 'function') {
                        refreshOperation = serviceAdapter.forceRefreshToken(options);
                    } else {
                        this._log('warn', `forceRefreshToken not implemented for ${providerType}, falling back to refreshToken`);
                        refreshOperation = serviceAdapter.refreshToken();
                    }
                } else {
                    refreshOperation = serviceAdapter.refreshToken(options);
                }
                const trackedRefreshOperation = this._trackRefreshOperation(refreshOperation);
                pendingExchange = trackedRefreshOperation;
                const settled = () => { pendingExchange = null; };
                trackedRefreshOperation.then(settled, settled);
                const refreshResult = await this._awaitRefreshWithTimeout(trackedRefreshOperation, providerType, this._getDisplayName(config));

                if (refreshFence !== null && !await this.coordination.validateRefreshFence(providerType, config.uuid, refreshFence)) {
                    const staleError = new Error(`Stale token refresh fence for ${providerType}/${config.uuid}`);
                    staleError.code = 'STALE_REFRESH_FENCE';
                    staleError.skipErrorCount = true;
                    throw staleError;
                }

                if (!stillCurrent()) return false;
                const duration = Date.now() - startTime;
                
                // 只有在真正执行了刷新操作时，才更新 lastRefreshTime
                // 这可以防止 heartbeat 的 no-op 刷新误更新时间，导致后续真正的刷新被 markProviderNeedRefresh 拦截（30秒保护）
                if (isAntigravityProviderType(providerType)) {
                    const postcondition = this._validateAntigravityRefreshPostcondition(config, serviceAdapter);
                    if (!postcondition.ok) {
                        const postconditionError = new Error(`REFRESH_POSTCONDITION_FAILED: ${postcondition.reason}`);
                        postconditionError.code = 'REFRESH_POSTCONDITION_FAILED';
                        postconditionError.skipErrorCount = false;
                        throw postconditionError;
                    }
                }
                if (refreshResult === true) {
                    this._log('info', `Token refresh successful for node ${this._getDisplayName(config)} (Duration: ${duration}ms)`);
                    config.lastRefreshTime = Date.now(); // 记录最后实际刷新成功时间
                } else {
                    this._log('info', `Token refresh no-op for node ${this._getDisplayName(config)} (Already valid)`);
                }
                
                // 刷新流程结束（无论是否真正刷新），重置状态
                config.needsRefresh = false;
                config.refreshCount = 0;
                if (refreshResult === false && (serviceAdapter.codexApiService || serviceAdapter.grokCliApiService)) {
                    this._debouncedSave(providerType);
                    return false;
                }
                config.errorCount = 0;
                config.lastHealthStateTime = new Date().toISOString();
                if (isAntigravityProviderType(providerType)) {
                    invalidateServiceAdapter(providerType, config.uuid);
                    void this._probeAntigravityAvailableModels(providerType, providerStatus);
                }
                
                this._debouncedSave(providerType);
            } else {
                throw new Error(`refreshToken method not implemented for ${providerType}`);
            }

        } catch (error) {
            if (!stillCurrent()) return false;
            this._log('error', `Token refresh failed for node ${this._getDisplayName(config)}: ${error.message}`);
            
            // 记录错误信息
            if (error.code !== 'STALE_REFRESH_FENCE') {
                config.lastErrorTime = new Date().toISOString();
                config.lastErrorMessage = `Refresh failed: ${error.message}`;
            }
            
            // 增加错误计数（用于普通的健康检查参考，虽然刷新错误主要参考 refreshCount）
            if (error.code !== 'STALE_REFRESH_FENCE') config.errorCount = (config.errorCount || 0) + 1;
            if (error.code !== 'STALE_REFRESH_FENCE') config.lastHealthStateTime = new Date().toISOString();

            if (error.code === 'CODEX_REFRESH_OUTCOME_UNKNOWN') {
                config.needsRefresh = false;
                config.lastErrorMessage = error.message;
                this._debouncedSave(providerType);
                return;
            }
            // 只有当刷新重试次数达到上限（5次）时，才标记为不健康
            // 注意：refreshCount 在进入本方法后的 try 块前已经自增（L466）
            if (error.code === 'STALE_REFRESH_FENCE') {
                config.needsRefresh = false;
            } else if (error.code === 'REFRESH_POSTCONDITION_FAILED') {
                config.needsRefresh = true;
                config.lastRefreshAttemptTime = Date.now();
                config.lastErrorMessage = error.message;
                this._debouncedSave(providerType);
            } else if (config.refreshCount >= 5) {
                this.markProviderUnhealthyImmediately(providerType, config, `Refresh failed after maximum attempts (5): ${error.message}`);
            } else {
                // 关键修复：重置 needsRefresh 为 false，允许该节点回到池中
                // 这样它才有机会被下一次请求选中，从而再次触发刷新重试
                config.needsRefresh = false;

                // 增加冷却保护：更新 lastRefreshTime，利用 markProviderNeedRefresh 中的 30s 保护逻辑，
                // 防止因瞬时高并发请求导致 5 次重试机会在短时间内被耗尽。
                config.lastRefreshAttemptTime = Date.now();
                
                this._debouncedSave(providerType);
            }
            throw error;
        } finally {
            const release = async () => {
                if (refreshFenceTimer) clearInterval(refreshFenceTimer);
                if (refreshFence !== null) {
                    await this.coordination.releaseRefreshFence(providerType, config.uuid, refreshFence).catch(error => {
                        this._log('warn', `Failed to release refresh fence for ${providerType}/${config.uuid}: ${error.message}`);
                    });
                }
            };
            // The queue timeout only bounds the caller. Keep renewing the fence
            // until the actual exchange and its guarded persistence have settled.
            if (pendingExchange && refreshFence !== null) {
                this._trackRefreshOperation(pendingExchange.then(release, release));
            } else await release();
        }
    }

    _validateAntigravityRefreshPostcondition(providerConfig, serviceAdapter = null) {
        const filePath = providerConfig?.ANTIGRAVITY_OAUTH_CREDS_FILE_PATH;
        if (!filePath) return { ok: false, reason: 'credential_path_missing' };

        try {
            const resolvedPath = path.resolve(filePath);
            const credentials = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
            const expiryTime = Number(credentials.expiry_date);
            if (!credentials.access_token) return { ok: false, reason: 'access_token_missing' };
            if (!Number.isFinite(expiryTime)) return { ok: false, reason: 'expiry_date_invalid' };
            // 安全窗口只用于请求前的提前刷新触发，不用于判断刷新后的授权是否健康。
            // 只要凭据当前仍未过期，就不应因“距离过期不足安全窗口”进入中间异常状态。
            if (expiryTime <= Date.now()) return { ok: false, reason: 'expiry_date_expired' };
            const adapterCredentials = serviceAdapter?.antigravityApiService?.authClient?.credentials
                || serviceAdapter?.authClient?.credentials
                || serviceAdapter?.credentials;
            if (!adapterCredentials?.access_token) return { ok: false, reason: 'adapter_access_token_missing' };
            if (String(adapterCredentials.access_token) !== String(credentials.access_token)) {
                return { ok: false, reason: 'adapter_access_token_mismatch' };
            }
            const adapterExpiryTime = Number(adapterCredentials.expiry_date);
            if (!Number.isFinite(adapterExpiryTime) || adapterExpiryTime !== expiryTime) {
                return { ok: false, reason: 'adapter_expiry_date_mismatch' };
            }
            return { ok: true, expiryTime };
        } catch (error) {
            return { ok: false, reason: error?.code === 'ENOENT' ? 'credential_file_missing' : 'credential_file_invalid' };
        }
    }

    /**
     * 为刷新任务附加超时保护，避免单个适配器调用无限挂起。
     * @private
     */
    async _awaitRefreshWithTimeout(refreshOperation, providerType, displayName) {
        if (this.refreshTaskTimeoutMs <= 0) {
            return await refreshOperation;
        }

        let timeoutId = null;
        const timeoutPromise = new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error(`Refresh timeout after ${this.refreshTaskTimeoutMs}ms for node ${displayName} (${providerType})`));
            }, this.refreshTaskTimeoutMs);
        });

        try {
            return await Promise.race([Promise.resolve(refreshOperation), timeoutPromise]);
        } finally {
            if (timeoutId) {
                clearTimeout(timeoutId);
            }
        }
    }

    /**
     * 计算节点的权重/评分，用于排序
     * 分数越低，优先级越高
     * @private
     */
    _calculateNodeScore(providerStatus, now = Date.now(), minSeqInPool = -1) {
        const config = providerStatus.config;
        const state = providerStatus.state;
        
        // 1. 基础健康分：不健康的排最后
        if (!config.isHealthy || config.isArchived || config.isDisabled) return 1e18;
        
        // 检查并发限制
        const concurrencyLimit = parseInt(config.concurrencyLimit || 0);
        const queueLimit = parseInt(config.queueLimit || 0);
        
        if (concurrencyLimit > 0) {
            if (state.activeCount >= concurrencyLimit) {
                // 如果队列也满了，排在最后（但优于不健康节点）
                if (queueLimit > 0 && state.waitingCount >= queueLimit) {
                    return 1e17;
                }
                // 没满，但需要排队。排队数量越多，权重越大
                return 1e15 + (state.waitingCount || 0) * 1e10;
            }
        }
        
        // 2. 预热/新鲜度判断
        const lastHealthCheckTime = config.lastHealthCheckTime ? new Date(config.lastHealthCheckTime).getTime() : 0;
        const isFresh = lastHealthCheckTime && (now - lastHealthCheckTime < 60000);

        // 3. 计算统一评分
        // 基础分：新鲜节点使用固定负偏移 (-1e14)，普通节点使用上次使用时间 (约 1.7e12)
        const lastUsedTime = config.lastUsed ? new Date(config.lastUsed).getTime() : (now - 86400000);
        const baseScore = isFresh ? -1e14 : lastUsedTime;

        // 惩罚项 A: 近 60 分钟选路负载优先，无近期信号时回退到累计 usageCount
        const usageCount = config.usageCount || 0;
        const recentLoad = this._getProviderSelectionLoad(
            providerStatus.type,
            providerStatus,
            PROVIDER_SELECTION_LOAD_MAX_WINDOW_MS,
            now
        );
        const balanceUnits = recentLoad > 0 ? recentLoad : usageCount;
        const usageScore = balanceUnits * 10000;

        // 惩罚项 B: 相对序列号 (用于打破平局，确保轮询)
        const lastSelectionSeq = config._lastSelectionSeq || 0;
        if (minSeqInPool === -1) {
            const pool = this.providerStatus[providerStatus.type] || [];
            minSeqInPool = pool.reduce((min, p) => Math.min(min, p.config._lastSelectionSeq || 0), Infinity);
        }
        const relativeSeq = Math.max(0, lastSelectionSeq - minSeqInPool);
        const cappedRelativeSeq = Math.min(relativeSeq, 100);
        const sequenceScore = cappedRelativeSeq * 1000;

        // 惩罚项 C: 负载 (每个活跃请求增加 5 秒权重)
        const loadScore = (state.activeCount || 0) * 5000;

        // 新鲜节点的微调：配合 usageScore 和 sequenceScore 在多个新鲜节点间轮询
        const freshBonus = isFresh ? (now - lastHealthCheckTime) : 0;

        return baseScore + usageScore + sequenceScore + loadScore + freshBonus;
    }

    _getMixedProviderPoolConfig(entryProviderType, requestedModel) {
        if (!entryProviderType || !requestedModel || !this.mixedProviderPools || typeof this.mixedProviderPools !== 'object') {
            return null;
        }

        for (const [poolName, rawConfig] of Object.entries(this.mixedProviderPools)) {
            if (!rawConfig || typeof rawConfig !== 'object' || rawConfig.enabled === false) {
                continue;
            }

            const entryProviders = toStringArray(rawConfig.entryProviders || rawConfig.entryProvider);
            if (entryProviders.length > 0 && !entryProviders.includes(entryProviderType)) {
                continue;
            }

            const matchModels = toStringArray(rawConfig.matchModels || rawConfig.models || ['gpt-*']);
            if (!modelMatchesAnyPattern(requestedModel, matchModels)) {
                continue;
            }

            const candidateProviders = toStringArray(rawConfig.candidateProviders || rawConfig.providers);
            if (candidateProviders.length === 0) {
                continue;
            }

            return {
                name: poolName,
                candidateProviders
            };
        }

        return null;
    }

    async filterCodex62UltrafastProviders(providerType, providers, model, tier) {
        if (isCodexProviderType(providerType) && model) {
            assertGpt63Speed(model, tier);
            providers = providers.filter(provider => {
                const config = { ...this.globalConfig, ...provider.config, MODEL_PROVIDER: providerType };
                try {
                    if (codex63ConfigRejection(model, config)) return false;
                    const target = resolveCodexOutboundModel(model.replace(/-(?:fast|ultrafast)$/i, ''), config);
                    assertGpt63Speed(target, tier);
                    if (!isGpt63Model(target)) return true;
                    return this.serviceAdapterFactory(config)?.codexApiService?.supportsConfiguredModel?.(model) !== false;
                } catch { return false; }
            });
        }
        if (!model || (tier !== 'ultrafast' && !requiresCodex62Ultrafast(model, tier))) return providers;
        const gated = requiresCodex62Ultrafast(model, tier);
        if (!isCodexProviderType(providerType)) return providers;

        const baseModel = model.replace(/-(?:fast|ultrafast)$/i, '');
        const eligible = await Promise.all(providers.map(async provider => {
            const config = { ...this.globalConfig, ...provider.config, MODEL_PROVIDER: providerType };
            try {
                if (!gated && !isGpt62Model(resolveCodexOutboundModel(baseModel, config))) return true;
                const adapter = this.serviceAdapterFactory(config);
                return await adapter.codexApiService?.supportsCodex62Ultrafast(model);
            } catch {
                return false;
            }
        }));
        return providers.filter((_, index) => eligible[index]);
    }

    _supportsSelectionModel(providerType, p, requestedModel, options) {
        if (!requestedModel) return true;
        const original = options.originalModel || (this.globalConfig.GPT_MIXED_ROUTING_ENABLED === true
            ? requestContext.get('gptRequestPolicy')?.originalModel : null) || requestedModel;
        if (p.config.notSupportedModels?.some(model => [requestedModel, original,
            String(requestedModel).replace(/-(?:fast|ultrafast)$/i, ''), String(original).replace(/-(?:fast|ultrafast)$/i, '')].includes(model))) return false;
        if (allowsMixedCatalogModel(providerType, p.config, requestedModel, options)) return true;
        if (deniesOfficialDirectModel(providerType, p.config, requestedModel, this.globalConfig)) return false;
        if (allowsOfficialDirectModel(providerType, p.config, requestedModel, options, this.globalConfig)) return true;
        const supportedModels = getConfiguredSupportedModels(providerType, p.config);
        if (supportedModels.length > 0) {
            return supportedModels.includes(requestedModel);
        }
        if (!p.config.notSupportedModels || !Array.isArray(p.config.notSupportedModels)) {
            return true;
        }
        return !p.config.notSupportedModels.includes(requestedModel) &&
            (!isCodexProviderType(providerType) || !(isGpt62Model(requestedModel) || isGpt63Model(requestedModel)) ||
                !p.config.notSupportedModels.includes(requestedModel.replace(/-(?:fast|ultrafast)$/i, '')));
    }

    _eligibleForRecovery(providerType, provider, requestedModel, options) {
        const { config } = provider;
        if (!this.isSelectableRuntime(providerType, provider.uuid || config.uuid)) return false;
        if (this.globalConfig.GPT_MIXED_ROUTING_ENABLED === true && isMixedTextModel(requestedModel)
            && !isLunaModel(requestedModel) && config.codexAllowNonLuna === false) return false;
        return this._supportsSelectionModel(providerType, provider, requestedModel, options)
            && (!requestedModel || !codex63ConfigRejection(requestedModel, config, this.globalConfig));
    }

    _recordTemporaryRecovery(providerType, requestedModel, options, selectionDiagnostics, now) {
        const availableProviders = this.providerStatus[providerType] || [];
        selectionDiagnostics.nextTemporaryRecoveryTime = null;
        let sharing, usageCache;
        const temporaryRecoveryTimes = availableProviders
            .filter(provider => provider.config.isHealthy === false && !(provider.config.isArchived || provider.config.isDisabled))
            .map(provider => {
                const { config } = provider;
                const recovery = Date.parse(config.scheduledRecoveryTime || '');
                if (!isCodexProviderType(providerType) || !(recovery > now)) return recovery;
                const uuid = config.uuid || provider.uuid;
                if (config.needsRefresh || options.excludeProviderUuids?.includes(uuid)
                    || (options.allowedProviderUuids && !options.allowedProviderUuids.includes(uuid))) return null;
                if (!this._eligibleForRecovery(providerType, provider, requestedModel, options)) return null;
                usageCache ??= readFreshUsageCacheSync();
                if (!getCodexPlanStatusForProvider(providerType, uuid, usageCache, config).allowed
                    || getCodexTokenQuotaStatus(providerType, provider, usageCache).exceeded) return null;
                sharing ??= this._codexSharingDeadlines();
                return codexCandidateRecovery(config, sharing, now);
            })
            .filter(recoveryTime => Number.isFinite(recoveryTime) && recoveryTime > now);
        selectionDiagnostics.temporaryCooldownSkipped = temporaryRecoveryTimes.length;
        if (temporaryRecoveryTimes.length > 0) {
            selectionDiagnostics.nextTemporaryRecoveryTime = new Date(Math.min(...temporaryRecoveryTimes)).toISOString();
        }
    }

    async _getHealthyProvidersForType(providerType, requestedModel, options = {}) {
        const excludedProviderTypes = new Set(options.excludeProviderTypes || []);
        if (excludedProviderTypes.has(providerType)) {
            return [];
        }

        this._checkAndRecoverScheduledProviders(providerType);

        const diagnostics = options.selectionDiagnostics || {};
        if (isCodexProviderType(providerType)) {
            this._recordTemporaryRecovery(providerType, requestedModel, options, diagnostics, Date.now());
        }
        let candidates;
        if (isAntigravityProviderType(providerType) && Array.isArray(options.antigravityBaseCandidates)) {
            candidates = options.antigravityBaseCandidates.filter(p =>
                p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !p.config.needsRefresh
            );
        } else {
            const availableProviders = this.providerStatus[providerType] || [];
            candidates = availableProviders.filter(p =>
                this.isSelectableRuntime(providerType, p.uuid) && p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !p.config.needsRefresh
            );

            if (Array.isArray(options.allowedProviderUuids)) {
                const allowedProviderUuids = new Set(options.allowedProviderUuids.filter(Boolean).map(String));
                candidates = candidates.filter(p => {
                    const uuid = p.uuid || p.config?.uuid;
                    return allowedProviderUuids.has(uuid);
                });
            }

            const excludedProviderUuids = new Set(options.excludeProviderUuids || []);
            if (excludedProviderUuids.size > 0) {
                candidates = candidates.filter(p => {
                    const uuid = p.uuid || p.config?.uuid;
                    return !excludedProviderUuids.has(uuid);
                });
            }
        }

        candidates = candidates.filter(p => this.isSelectableRuntime(providerType, p.uuid));
        if (this.globalConfig.GPT_MIXED_ROUTING_ENABLED === true && isCodexProviderType(providerType)
            && isMixedTextModel(requestedModel) && !isLunaModel(requestedModel)) {
            candidates = candidates.filter(p => p.config.codexAllowNonLuna !== false);
        }
        if (requestedModel) {
            candidates = candidates.filter(p => this._supportsSelectionModel(providerType, p, requestedModel, options));
        }

        candidates = await this.filterCodex62UltrafastProviders(providerType, candidates, requestedModel, options.serviceTier);
        if (isCodexProviderType(providerType) && candidates.length > 0) {
            candidates = this._filterCodexProvidersByTokenQuota(providerType, candidates, requestedModel, diagnostics);
        }
        if (isAntigravityProviderType(providerType) && candidates.length > 0) {
            if (!Array.isArray(options.antigravityBaseCandidates)) {
                candidates = this._filterAntigravityProvidersByPlan(providerType, candidates, options.selectionDiagnostics);
            }
            candidates = await this._filterAntigravityProvidersByQuota(
                providerType,
                candidates,
                requestedModel,
                options.selectionDiagnostics,
                options
            );
        }

        return this._filterLocalCodexCapacity(candidates, requestedModel);
    }

    _getAntigravityBaseCandidates(providerType, options = {}) {
        this._checkAndRecoverScheduledProviders(providerType);
        let candidates = (this.providerStatus[providerType] || []).filter(p =>
            p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !p.config.needsRefresh
        );
        if (Array.isArray(options.allowedProviderUuids)) {
            const allowedProviderUuids = new Set(options.allowedProviderUuids.filter(Boolean).map(String));
            candidates = candidates.filter(p => allowedProviderUuids.has(p.uuid || p.config?.uuid));
        }
        const excludedProviderUuids = new Set(options.excludeProviderUuids || []);
        if (excludedProviderUuids.size > 0) {
            candidates = candidates.filter(p => !excludedProviderUuids.has(p.uuid || p.config?.uuid));
        }
        if (candidates.length > 0) {
            candidates = this._filterAntigravityProvidersByPlan(providerType, candidates, options.selectionDiagnostics);
        }
        return candidates;
    }

    _getCodexQuotaCandidateKey(providers = []) {
        return (Array.isArray(providers) ? providers : [])
            .map(provider => String(provider?.config?.uuid || provider?.uuid || ''))
            .filter(Boolean)
            .sort()
            .join(',');
    }

    _getCodexQuotaSnapshotKey(providerType, bucket, providers = []) {
        return `${providerType}:${bucket}:${this._getCodexQuotaCandidateKey(providers)}`;
    }

    _getCodexPoolSnapshotScope(providerType, bucket, providers = []) {
        const candidateHash = crypto.createHash('sha256')
            .update(this._getCodexQuotaCandidateKey(providers))
            .digest('hex')
            .slice(0, 16);
        return `codex-pool:${providerType}:${bucket}:${this.providerConfigRevision}:${candidateHash}`;
    }

    _codexSharingDeadlines(now = Date.now()) {
        const byAccount = new Map();
        for (const [type, providers] of Object.entries(this.providerStatus)) {
            if (!isCodexProviderType(type)) continue;
            for (const {config} of providers) {
                const until = getCodexSharedQuotaRecovery(config, now);
                if (until && config.codexAccountKey) {
                    byAccount.set(config.codexAccountKey, Math.max(until, byAccount.get(config.codexAccountKey) || 0));
                }
            }
        }
        return byAccount;
    }

    // Recheck the live account after an asynchronous lease grant, and again
    // before dispatch. A queued candidate can have become unavailable.
    codexDispatchBlock(type, config) {
        if (!config || !isCodexProviderType(type)) return null;
        const sharing = config.codexAccountKey ? this._codexSharingDeadlines() : null;
        const shared = getCodexSharedQuotaRecovery(config) || sharing?.has(config.codexAccountKey);
        if (shared || isCodexRateLimitCoolingDown(config)) {
            const reason = shared ? 'shared_quota_exceeded' : 'rate_limit_cooldown';
            return createCodexPoolUnavailableError({ [reason]: 1 }, null, null, codexCandidateRecovery(config, sharing, Date.now()));
        }
        return null;
    }

    _getCodexPoolStateFingerprint(providers, bucket, sharing = this._codexSharingDeadlines()) {
        return providers.map(provider => {
            const config = provider.config || {};
            const quota = config.codexQuotaHealth?.[bucket] || {};
            const cooldown = config.codexRateLimitCooldown?.[bucket] || {};
            return [
                config.uuid || provider.uuid || '',
                config.isHealthy === true,
                (config.isArchived || config.isDisabled === true),
                config.needsRefresh === true,
                config.codexGeneralMax5hPercent ?? '',
                config.codexGeneralMaxWeeklyPercent ?? '',
                quota.isHealthy === false,
                quota.scheduledRecoveryTime || '',
                sharing.get(config.codexAccountKey) || getCodexSharedQuotaRecovery(config) || '',
                cooldown.isCoolingDown === true,
                isCodexRateLimitCoolingDown(config, bucket),
                cooldown.scheduledRecoveryTime || ''
            ].join('|');
        }).sort().join('||');
    }

    async _hydrateCodexPoolSnapshot(providerType, providers, requestedModel) {
        if (!isCodexProviderType(providerType)) return;
        if (!this.coordination?.getRuntimeSnapshot || !providers?.length) return;
        const startedAt = performance.now();
        try {
            await this._hydrateCodexPoolSnapshotUnmetered(providerType, providers, requestedModel);
        } finally {
            accumulateRoutingWait('selectionHydrateMs', performance.now() - startedAt);
        }
    }

    async _hydrateCodexPoolSnapshotUnmetered(providerType, providers, requestedModel) {
        const bucket = CODEX_QUOTA_BUCKET.GENERAL;
        if (this._hasFreshLocalCodexPoolSnapshot(providerType, bucket, providers)) return;
        const scope = this._getCodexPoolSnapshotScope(providerType, bucket, providers);
        const snapshotKey = this._getCodexQuotaSnapshotKey(providerType, bucket, providers);
        try {
            const snapshot = await this.coordination.getRuntimeSnapshot(scope);
            if (!snapshot || snapshot.providerConfigRevision !== this.providerConfigRevision) {
                if (this.coordination.acquireRuntimeSnapshotLock) {
                    const owner = await this.coordination.acquireRuntimeSnapshotLock(scope, { ttlMs: 1500 });
                    if (owner) this._codexPoolSnapshotLocks.set(snapshotKey, { scope, owner });
                    else {
                        for (let attempt = 0; attempt < 3; attempt += 1) {
                            await new Promise(resolve => setTimeout(resolve, 50));
                            const waited = await this.coordination.getRuntimeSnapshot(scope);
                            if (waited && waited.providerConfigRevision === this.providerConfigRevision) {
                                this._applySharedCodexPoolSnapshot(providerType, bucket, providers, waited);
                                return;
                            }
                        }
                    }
                }
                return;
            }
            this._applySharedCodexPoolSnapshot(providerType, bucket, providers, snapshot);
        } catch {
            // Shared coordination is best effort; local filtering remains authoritative.
        }
    }

    _hasFreshLocalCodexPoolSnapshot(providerType, bucket, providers) {
        const now = Date.now();
        const usageCacheVersion = getCodexUsageCacheVersion(readFreshUsageCacheSync());
        const fingerprint = this._getCodexPoolStateFingerprint(providers, bucket);
        const shared = this._codexQuotaFilterSnapshots.get(`${providerType}:${bucket}:*`);
        const exhausted = this._codexPoolExhaustedSnapshots.get(this._getCodexQuotaSnapshotKey(providerType, bucket, providers));
        const cached = shared?.expiresAt > now
            ? shared
            : exhausted?.expiresAt > now
                ? exhausted
                : null;
        if (!cached) return false;
        if (cached.providerConfigRevision !== this.providerConfigRevision) return false;
        if (cached.stateFingerprint && cached.stateFingerprint !== fingerprint) return false;
        return (cached.usageCacheVersion || 'none') === usageCacheVersion;
    }

    _applySharedCodexPoolSnapshot(providerType, bucket, providers, snapshot) {
        const ttlMs = Math.max(500, Number(snapshot.ttlMs) || getCodexQuotaFilterTtlMs(this.globalConfig, Number(snapshot.unavailableCount || 0) > 0));
        if (snapshot.exhausted) {
            this._codexPoolExhaustedSnapshots.set(this._getCodexQuotaSnapshotKey(providerType, bucket, providers), {
                ...snapshot,
                expiresAt: Date.now() + ttlMs
            });
            return;
        }
        const expectedFingerprint = this._getCodexPoolStateFingerprint(providers, bucket);
        if (snapshot.stateFingerprint && snapshot.stateFingerprint !== expectedFingerprint) return;
        this._codexQuotaFilterSnapshots.set(`${providerType}:${bucket}:*`, {
            ...snapshot,
            allowedProviderUuids: Array.isArray(snapshot.allowedProviderUuids) ? snapshot.allowedProviderUuids : [],
            expiresAt: Date.now() + ttlMs,
            crossWorkerReuse: true,
            shared: true
        });
    }

    _hasAcquireCapacity(providerStatus, options = {}) {
        const config = providerStatus.config;
        const state = providerStatus.state;
        const concurrencyLimit = parseInt(config.concurrencyLimit || 0);
        const queueLimit = parseInt(config.queueLimit || 0);

        if (concurrencyLimit <= 0) return true;
        if (state.activeCount < concurrencyLimit) return true;
        if (options.skipCredentialQueue === true) return false;
        return queueLimit > 0 && state.waitingCount < queueLimit;
    }

    _compareProviderCandidates(a, b, requestedModel, options = {}, now = Date.now(), rankOptions = {}) {
        const deprioritizedTypes = new Set(options.deprioritizeProviderTypes || []);
        if (deprioritizedTypes.size > 0) {
            const aDeprioritized = deprioritizedTypes.has(a.type);
            const bDeprioritized = deprioritizedTypes.has(b.type);
            if (aDeprioritized !== bDeprioritized) return aDeprioritized ? 1 : -1;
        }

        const minSeq = Number.isFinite(rankOptions.minSeq)
            ? rankOptions.minSeq
            : Math.min(a.config?._lastSelectionSeq || 0, b.config?._lastSelectionSeq || 0);
        const weighted = rankOptions.weighted === true;

        if (weighted) {
            const weightedUsageA = this._getProviderWeightedBalanceScore(a.type, a, now, requestedModel, options);
            const weightedUsageB = this._getProviderWeightedBalanceScore(b.type, b, now, requestedModel, options);
            if (weightedUsageA !== weightedUsageB) return weightedUsageA - weightedUsageB;

            const loadA = a.state?.activeCount || 0;
            const loadB = b.state?.activeCount || 0;
            if (loadA !== loadB) return loadA - loadB;

            const lastUsedA = a.config.lastUsed ? new Date(a.config.lastUsed).getTime() : 0;
            const lastUsedB = b.config.lastUsed ? new Date(b.config.lastUsed).getTime() : 0;
            if (lastUsedA !== lastUsedB) return lastUsedA - lastUsedB;

            const typeCompare = (a.type || '').localeCompare(b.type || '');
            if (typeCompare !== 0) return typeCompare;
            return String(a.uuid || a.config?.uuid || '').localeCompare(String(b.uuid || b.config?.uuid || ''));
        }

        const scoreA = this._calculateNodeScore(a, now, minSeq);
        const scoreB = this._calculateNodeScore(b, now, minSeq);
        if (scoreA !== scoreB) return scoreA - scoreB;
        const typeCompare = (a.type || '').localeCompare(b.type || '');
        if (typeCompare !== 0) return typeCompare;
        return String(a.uuid || a.config?.uuid || '').localeCompare(String(b.uuid || b.config?.uuid || ''));
    }

    _selectFromMixedCandidates(candidates, requestedModel, options = {}) {
        if (candidates.length === 0) return null;

        const deprioritizedTypes = new Set(options.deprioritizeProviderTypes || []);
        if (deprioritizedTypes.size > 0) {
            const preferredCandidates = candidates.filter(p => !deprioritizedTypes.has(p.type));
            if (preferredCandidates.length > 0) {
                candidates = preferredCandidates;
            }
        }

        const now = Date.now();
        const minSeq = Math.min(...candidates.map(p => p.config._lastSelectionSeq || 0));
        const weighted = hasCustomProviderWeights(candidates, requestedModel, options);

        let selected;
        if (options.stickyProviderKey) {
            selected = selectWeightedStickyProvider(
                candidates,
                `mixed:${requestedModel || ''}:${options.stickyProviderKey}`,
                requestedModel,
                options
            );
        } else {
            selected = [...candidates].sort((a, b) => this._compareProviderCandidates(
                a,
                b,
                requestedModel,
                options,
                now,
                { minSeq, weighted }
            ))[0];
        }

        selected.config.lastUsed = new Date().toISOString();
        this._selectionSequence++;
        selected.config._lastSelectionSeq = this._selectionSequence;

        if (!options.skipUsageCount) {
            selected.config.usageCount++;
        }

        this._recordProviderSelectionLoad(selected.type, selected, now);
        this._debouncedSave(selected.type);
        return selected;
    }

    async selectProviderFromMixedPool(providerType, requestedModel = null, options = {}) {
        const mixedPool = this._getMixedProviderPoolConfig(providerType, requestedModel);
        if (!mixedPool) return null;

        const candidates = [];
        for (const candidateType of mixedPool.candidateProviders) {
            try {
                const candidateProviders = this.providerStatus[candidateType] || [];
                await this._hydrateCodexPoolSnapshot(candidateType, candidateProviders, requestedModel);
                const providers = await this._getHealthyProvidersForType(candidateType, requestedModel, options);
                candidates.push(...providers);
            } catch (error) {
                if (error.status === 429 || error.code === 429) {
                    this._log('info', `Mixed pool ${mixedPool.name} skipping busy/limited type ${candidateType}: ${error.message}`);
                    continue;
                }
                throw error;
            }
        }

        const selected = this._selectFromMixedCandidates(candidates, requestedModel, options);
        if (!selected) {
            this._log('warn', `No available provider found in mixed pool ${mixedPool.name} for ${providerType} (${requestedModel})`);
            return null;
        }

        this._log('info', `Mixed pool ${mixedPool.name} selected ${selected.type}: ${this._getDisplayName(selected.config)}${requestedModel ? ` for model: ${requestedModel}` : ''}`);
        return {
            config: this.captureProviderConfig(selected.config, selected.type),
            actualProviderType: selected.type,
            isFallback: false,
            isMixedPool: true
        };
    }

    async acquireSlotFromMixedPool(providerType, requestedModel = null, options = {}) {
        const leaseScope = getProviderLeaseScope();
        const mixedPool = this._getMixedProviderPoolConfig(providerType, requestedModel);
        if (!mixedPool) return null;

        const candidates = [];
        for (const candidateType of mixedPool.candidateProviders) {
            try {
                const candidateProviders = this.providerStatus[candidateType] || [];
                await this._hydrateCodexPoolSnapshot(candidateType, candidateProviders, requestedModel);
                const providers = (await this._getHealthyProvidersForType(candidateType, requestedModel, options))
                    .filter(provider => this._hasAcquireCapacity(provider, options));
                candidates.push(...providers);
            } catch (error) {
                if (error.status === 429 || error.code === 429) {
                    this._log('info', `Mixed pool ${mixedPool.name} skipping busy/limited type ${candidateType}: ${error.message}`);
                    continue;
                }
                throw error;
            }
        }

        if (this.coordination) {
            const ordered = this._orderCoordinatedCandidates(candidates, providerType, requestedModel, options);
            const hasStickyAffinity = Boolean(options.stickyProviderKey);
            const coordinatedCandidates = ordered.map((provider, index) => ({
                providerType: provider.type,
                uuid: provider.uuid || provider.config?.uuid,
                ...(isAntigravityProviderType(provider.type) ? { cooldownGeneration: runtimeStateScope(provider.config) } : {}),
                rpmLimit: provider.config?.rpmLimit ?? 0,
                ...(isCodexProviderType(provider.type) ? codexGroupLimits(requestedModel, provider.config, this.globalConfig) : {}),
                concurrencyLimit: parseInt(provider.config?.concurrencyLimit || 0),
                queueLimit: parseInt(provider.config?.queueLimit || 0),
                preferred: hasStickyAffinity && index === 0,
                probeRequired: false
            }));
            const selectedGenerations = new Map(ordered.map(provider => [`${provider.type}/${provider.uuid}`, runtimeBinding(provider.config)]));
            const leaseStartedAt = performance.now();
            const lease = hasStickyAffinity
                ? await this._acquireCoordinatedLease(coordinatedCandidates, {
                    affinityKey: `mixed:${providerType}:${requestedModel || ''}:${options.stickyProviderKey}`,
                    requestedModel
                }, options)
                : await this._acquireCoordinatedLease(coordinatedCandidates, { requestedModel }, options);
            const leaseWaitMs = performance.now() - leaseStartedAt;
            requestContext.get('runtimeRequest')?.recordStage?.('redisLeaseMs', leaseWaitMs);
            accumulateRoutingWait('credentialLeaseWaitMs', leaseWaitMs);
            if (!lease) return null;
            const selected = this._findProvider(lease.providerType, lease.uuid);
            if (!selected || !this.isSelectableRuntime(lease.providerType, lease.uuid) || selected.config.isArchived || selected.config.isDisabled || selectedGenerations.get(`${lease.providerType}/${lease.uuid}`) !== runtimeBinding(selected.config)) {
                await this.coordination.release(lease.leaseId);
                return null;
            }
            const blocked = this.codexDispatchBlock(lease.providerType, selected.config);
            if (blocked) {
                await this.coordination.release(lease.leaseId);
                throw blocked;
            }
            await registerProviderLease(leaseScope, this.coordination, lease, requestedModel);
            selected.config.lastUsed = new Date().toISOString();
            return {
                config: this.captureProviderConfig(selected.config, selected.type),
                actualProviderType: selected.type,
                isFallback: false,
                isMixedPool: true
            };
        }

        const selected = this._selectFromMixedCandidates(candidates, requestedModel, { ...options, skipUsageCount: true });
        if (!selected) {
            this._log('warn', `No available slot found in mixed pool ${mixedPool.name} for ${providerType} (${requestedModel})`);
            return null;
        }

        const acquiredConfig = await this._acquireSelectedProviderSlot(selected, { ...options, requestedModel });
        if (!acquiredConfig) return null;
        this._log('info', `Mixed pool ${mixedPool.name} acquired ${selected.type}: ${this._getDisplayName(acquiredConfig)}${requestedModel ? ` for model: ${requestedModel}` : ''}`);
        return {
            config: this.captureProviderConfig(acquiredConfig, selected.type),
            actualProviderType: selected.type,
            isFallback: false,
            isMixedPool: true
        };
    }

    async _acquireSelectedProviderSlot(provider, options = {}) {
        const config = provider.config;
        if (provider.config.isArchived || provider.config.isDisabled) return null;
        const state = provider.state;
        this._assertLocalCodexCapacity(provider, options.requestedModel);
        const concurrencyLimit = parseInt(config.concurrencyLimit || 0);
        const queueLimit = parseInt(config.queueLimit || 0);

        if (concurrencyLimit <= 0) {
            state.activeCount++;
            this._recordLocalCodexGroup(provider, options.requestedModel);
            return this.captureProviderConfig(config, provider.type);
        }

        if (state.activeCount < concurrencyLimit) {
            state.activeCount++;
            this._recordLocalCodexGroup(provider, options.requestedModel);
            return this.captureProviderConfig(config, provider.type);
        }

        if (options.skipCredentialQueue !== true && queueLimit > 0 && state.waitingCount < queueLimit) {
            this._log('info', `[Concurrency] Node ${this._getDisplayName(config)} busy (${state.activeCount}/${concurrencyLimit}), enqueuing request (queue: ${state.waitingCount + 1}/${queueLimit})`);

            state.waitingCount++;
            try {
                await new Promise((resolve, reject) => {
                    const timeoutMs = options.queueTimeout || 300000;
                    const timeout = setTimeout(() => {
                        const idx = state.queue.indexOf(handler);
                        if (idx !== -1) {
                            state.queue.splice(idx, 1);
                            reject(new Error(`Queue timeout after ${timeoutMs / 1000}s`));
                        }
                    }, timeoutMs);

                    const handler = () => {
                        clearTimeout(timeout);
                        resolve();
                    };
                    state.queue.push(handler);
                });
            } finally {
                state.waitingCount--;
            }
            if (!this._acceptLocalWakeup(provider, options.requestedModel)) return null;
            if (isCodexProviderType(provider.type)) {
                const liveTotalLimit = Number(provider.config.concurrencyLimit) || 0;
                if (liveTotalLimit > 0 && state.activeCount >= liveTotalLimit) throw codexCapacityError();
            }

            state.activeCount++;
            this._recordLocalCodexGroup(provider, options.requestedModel);
            return this.captureProviderConfig(config, provider.type);
        }

        this._log('warn', `[Concurrency] Node ${this._getDisplayName(config)} full capacity (${state.activeCount}/${concurrencyLimit}, queue: ${state.waitingCount}/${queueLimit}), returning 429`);
        const error = new Error('Too many requests: account concurrency limit and queue reached');
        error.status = 429;
        error.code = 429;
        error.details = { reason: 'PROVIDER_QUEUE_EXHAUSTED' };
        throw error;
    }

    /**
     * 获取指定类型的健康节点数量
     */
    getHealthyCount(providerType) {
        return (this.providerStatus[providerType] || []).filter(p =>
            p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !p.config.needsRefresh
        ).length;
    }

    /**
     * Re-enqueue a refresh after another worker's fence TTL, so a lost in-memory
     * queue cannot leave needsRefresh stuck forever.
     * @private
     */
    _scheduleRefreshRetryAfterFence(providerType, providerStatus) {
        const uuid = providerStatus?.uuid;
        if (!uuid || this.refreshShutdownRequested) return;
        const retryKey = refreshKey(providerType, uuid);
        const previous = this.refreshRetryTimers.get(retryKey);
        if (previous) {
            if (previous.generation === runtimeBinding(providerStatus.config)) return;
            clearTimeout(previous.timer);
        }

        // Recheck the file once shortly after contention. If the owner is
        // still busy, fall back to the existing fence TTL instead of polling.
        const early = providerStatus.refreshCause && !providerStatus.rechecked;
        const delay = early ? 3000 : this.refreshTaskTimeoutMs + 30000;
        const waiting = { type: providerType, generation: runtimeBinding(providerStatus.config), target: providerStatus };
        waiting.timer = setTimeout(() => {
            if (this.refreshRetryTimers.get(retryKey) !== waiting) return;
            this.refreshRetryTimers.delete(retryKey);
            if (this.refreshShutdownRequested) return;
            const target = waiting.target;
            if (waiting.generation !== runtimeBinding(target.config)) return;
            // A replicated needsRefresh flag is only a scheduling hint. It
            // cannot prove that a specific rejected access token was replaced.
            if (target.refreshCause?.reason === 'auth') {
                const captured = { uuid, _runtimeState: { generation: waiting.generation } };
                const live = this._findProviderForUpdate(providerType, captured);
                if (!live || live.config.isDisabled || !this.isSelectableRuntime(providerType, uuid)) return;
                if (this.refreshingUuids.has(uuid)) {
                    this.markProviderNeedRefresh(providerType, captured, target.refreshCause);
                    return;
                }
            } else if (target.config?.needsRefresh !== true) return;
            this._enqueueRefresh(providerType, early ? { ...target, rechecked: true } : target, true);
        }, delay);
        waiting.timer.unref?.();
        this.refreshRetryTimers.set(retryKey, waiting);
    }

    sweepStuckNeedsRefresh(now = Date.now()) {
        return this._sweepStuckNeedsRefresh(now);
    }

    /**
     * Re-queue credentials that were marked needsRefresh but never actually started
     * a refresh (refreshCount stays 0) for longer than the stuck threshold.
     * @private
     */
    _sweepStuckNeedsRefresh(now = Date.now()) {
        const result = { requeued: 0, skippedQueued: 0, skippedFenceRetry: 0 };
        if (this.refreshShutdownRequested) return result;
        for (const providerType in this.providerStatus) {
            for (const providerStatus of this.providerStatus[providerType] || []) {
                const config = providerStatus.config;
                if (!config || config.isArchived || config.isDisabled || config.needsRefresh !== true) continue;
                if ((config.refreshCount || 0) !== 0) continue;
                const lastActivity = Math.max(
                    Date.parse(config.lastHealthStateTime || '') || 0,
                    Number(config.lastRefreshAttemptTime || 0)
                );
                if (lastActivity > 0 && (now - lastActivity) < STUCK_NEEDS_REFRESH_SWEEP_MS) continue;
                if (this.refreshingUuids.has(config.uuid)) {
                    result.skippedQueued++;
                    continue;
                }
                if (this.refreshRetryTimers.has(refreshKey(providerType, config.uuid))) {
                    result.skippedFenceRetry++;
                    continue;
                }
                this._log('warn', `Re-enqueuing stuck needsRefresh for ${this._getDisplayName(config)} (${providerType})`);
                this.refreshNode(providerType, config.uuid, true);
                result.requeued++;
            }
        }
        return result;
    }

    /**
     * 日志输出方法，支持日志级别控制
     * @private
     */
    _log(level, message) {
        const levels = { debug: 0, info: 1, warn: 2, error: 3 };
        if (levels[level] >= levels[this.logLevel]) {
            logger[level](`[ProviderPoolManager] ${message}`);
        }
    }

    /**
     * 获取节点的显示名称（优先显示自定义名称/别名）
     * @param {object} config - 节点配置对象
     * @returns {string} 显示名称
     * @private
     */
    _getDisplayName(config) {
        if (!config) return 'unknown';
        return config.customName || (config.uuid ? config.uuid.substring(0, 8) : 'unknown');
    }

    /**
     * 记录健康状态变化日志
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置
     * @param {string} fromStatus - 之前状态
     * @param {string} toStatus - 当前状态
     * @param {string} [errorMessage] - 错误信息（可选）
     * @private
     */
    _logHealthStatusChange(providerType, providerConfig, fromStatus, toStatus, errorMessage = null) {
        const customName = providerConfig.customName || providerConfig.uuid;
        const timestamp = new Date().toISOString();
        
        const logEntry = {
            timestamp,
            providerType,
            uuid: providerConfig.uuid,
            customName,
            fromStatus,
            toStatus,
            errorMessage,
            usageCount: providerConfig.usageCount || 0,
            errorCount: providerConfig.errorCount || 0
        };
        
        // 输出详细的状态变化日志
        if (toStatus === 'unhealthy') {
            logger.warn(`[HealthMonitor] ⚠️ Provider became UNHEALTHY: ${customName} (${providerType})`);
            logger.warn(`[HealthMonitor]    Reason: ${errorMessage || 'Unknown'}`);
            logger.warn(`[HealthMonitor]    Error Count: ${providerConfig.errorCount}`);
            
            // 触发告警（如果配置了 Webhook）
            this._triggerHealthAlert(providerType, providerConfig, 'unhealthy', errorMessage);
        } else if (toStatus === 'healthy' && fromStatus === 'unhealthy') {
            logger.info(`[HealthMonitor] ✅ Provider recovered to HEALTHY: ${customName} (${providerType})`);
            
            // 触发恢复通知
            this._triggerHealthAlert(providerType, providerConfig, 'recovered', null);
        }
        
        // 广播健康状态变化事件
        broadcastEvent('health_status_change', logEntry);
    }

    /**
     * 触发健康状态告警
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置
     * @param {string} status - 状态 ('unhealthy' | 'recovered')
     * @param {string} [errorMessage] - 错误信息
     * @private
     */
    async _triggerHealthAlert(providerType, providerConfig, status, errorMessage = null) {
        const webhookUrl = this.globalConfig?.HEALTH_ALERT_WEBHOOK_URL;
        if (!webhookUrl) {
            return; // 未配置 Webhook，跳过
        }
        
        const customName = providerConfig.customName || providerConfig.uuid;
        const payload = {
            timestamp: new Date().toISOString(),
            providerType,
            uuid: providerConfig.uuid,
            customName,
            status,
            errorMessage,
            stats: {
                usageCount: providerConfig.usageCount || 0,
                errorCount: providerConfig.errorCount || 0
            }
        };
        
        try {
            const axios = (await import('axios')).default;
            await axios.post(webhookUrl, payload, {
                timeout: 5000,
                headers: { 'Content-Type': 'application/json' }
            });
            this._log('info', `Health alert sent to webhook for ${customName}: ${status}`);
        } catch (error) {
            this._log('error', `Failed to send health alert to webhook: ${error.message}`);
        }
    }

    /**
     * 查找指定的 provider
     * @private
     */
    isSelectableRuntime(type, uuid) {
        return !this.unprovenRuntimeProviders.has(type + '/' + uuid) && !providerHeld(this,type,uuid);
    }

    _findProviderForUpdate(providerType, captured) {
        if (providerHeld(this, providerType, captured?.uuid)) return null;
        const provider = this._findProvider(providerType, captured?.uuid);
        const binding = captured?._runtimeState?.generation
            || requestContext.get('providerRuntimeBindings')?.get(`${providerType}/${captured?.uuid}`);
        return provider && !provider.config.isArchived && (!this.protectedRuntime || binding)
            && (!binding || binding === runtimeBinding(provider.config)) ? provider : null;
    }

    captureProviderConfig(config, providerType = null) {
        if (config._runtimeState) ensureHealthCausality(config);
        const captured = { ...config, _runtimeState: structuredClone(config._runtimeState) };
        if (providerType && requestContext.storage.getStore()) {
            const bindings = requestContext.get('providerRuntimeBindings') || new Map();
            bindings.set(`${providerType}/${config.uuid}`, runtimeBinding(config));
            requestContext.set('providerRuntimeBindings', bindings);
            const captures = requestContext.get('providerRuntimeCaptures') || new Map();
            captures.set(`${providerType}/${config.uuid}`, { uuid: config.uuid, _runtimeState: structuredClone(captured._runtimeState) });
            requestContext.set('providerRuntimeCaptures', captures);
        }
        return captured;
    }

    getCapturedProviderConfig(providerType, uuid) {
        return structuredClone(requestContext.get('providerRuntimeCaptures')?.get(`${providerType}/${uuid}`) || { uuid });
    }

    _findProvider(providerType, uuid) {
        if (!providerType || !uuid) {
            this._log('error', `Invalid parameters: providerType=${providerType}, uuid=${uuid}`);
            return null;
        }
        const pool = this.providerStatus[providerType];
        return pool?.find(p => p.uuid === uuid) || null;
    }

    /**
     * 根据 UUID 在所有池中查找提供商配置
     * @param {string} uuid - 提供商 UUID
     * @returns {object|null} 提供商配置对象或 null
     */
    findProviderByUuid(uuid) {
        if (!uuid) return null;
        for (const type in this.providerStatus) {
            const provider = this.providerStatus[type].find(p => p.uuid === uuid);
            if (provider) return provider.config;
        }
        return null;
    }

    /**
     * Initializes the status for each provider in the pools.
     * Preserve saved scheduling history on startup. Only new providers use the defaults.
     * @param {boolean} syncFromConfig - 是否强制从配置同步统计数据（不保留内存中的旧数据）
     */
    initializeProviderStatus(syncFromConfig = false) {
        const oldFullStatus = this.providerStatus || {};
        const isColdStart = Object.keys(oldFullStatus).length === 0;
        this.providerStatus = {}; // Tracks health and usage for each provider instance
        for (const providerType in this.providerPools) {
            const oldStatus = oldFullStatus[providerType] || [];
            this.providerStatus[providerType] = [];
            this.roundRobinIndex[providerType] = 0; // Initialize round-robin index for each type
            // 只有在锁不存在时才初始化，避免在运行中被重置导致并发问题
            if (!this._selectionLocks[providerType]) {
                this._selectionLocks[providerType] = Promise.resolve();
            }
            
            const pool = this.providerPools[providerType];
            
            // 如果是同步配置，主动使该类型下所有已有的服务适配器失效，确保代理等设置能即时生效
            if (syncFromConfig) {
                this._log('info', `Syncing config for type ${providerType}, invalidating existing service adapters to apply new proxy settings.`);
                pool.forEach(config => {
                    if (config.uuid) {
                        invalidateServiceAdapter(providerType, config.uuid);
                    }
                });
            }
            
            pool.forEach((providerConfig) => {
                try {
                    // 尝试从旧状态中恢复活跃请求计数和队列，避免重载配置时重置并发限制
                    const existing = oldStatus.find(p => p.uuid === providerConfig.uuid);

                    if (!providerConfig._runtimeState?.generation) {
                        this.runtimeBootstrapTypes.add(providerType);
                        if (process.env.RUNTIME_WORKER_ROLE === 'execution') this.unprovenRuntimeProviders.add(`${providerType}/${providerConfig.uuid}`);
                    }
                    ensureRuntimeState(providerType, providerConfig);
                    if (isColdStart && !this.protectedRuntime) restoreRuntimeCounter(providerConfig);
                    this.providerConfigRevision = Math.max(this.providerConfigRevision, providerConfig._runtimeState.policyRevision || 0);
                    // Ensure initial health and usage stats are present in the config
                    providerConfig.isHealthy = providerConfig.isHealthy !== undefined ? providerConfig.isHealthy : true;
                    providerConfig.isDisabled = providerConfig.isArchived === true || (providerConfig.isDisabled !== undefined ? providerConfig.isDisabled : false);
                    
                    // --- V3: 统计数据管理 ---
                    if (isColdStart || syncFromConfig) {
                        // 冷启动和显式同步均保留已落盘的计数与时间。
                        providerConfig.lastUsed = providerConfig.lastUsed || null;
                        providerConfig.lastSuccessTime = providerConfig.lastSuccessTime || null;
                        providerConfig.lastHealthStateTime = providerConfig.lastHealthStateTime || null;
                        providerConfig.usageCount = providerConfig.usageCount || 0;
                        providerConfig.errorCount = providerConfig.errorCount || 0;
                        providerConfig.lastErrorTime = providerConfig.lastErrorTime || null;
                        providerConfig.lastErrorMessage = providerConfig.lastErrorMessage || null;
                    } else if (existing) {
                        // 热重载：从旧状态中恢复统计数据，避免被配置文件中的旧数据覆盖
                        providerConfig.lastUsed = existing.config.lastUsed;
                        providerConfig.lastSuccessTime = existing.config.lastSuccessTime;
                        providerConfig.lastHealthStateTime = existing.config.lastHealthStateTime;
                        providerConfig.usageCount = existing.config.usageCount;
                        providerConfig.errorCount = existing.config.errorCount;
                        providerConfig.lastErrorTime = existing.config.lastErrorTime;
                        providerConfig.lastErrorMessage = existing.config.lastErrorMessage;
                    } else {
                        // 新增节点或默认初始化
                        providerConfig.lastUsed = providerConfig.lastUsed || null;
                        providerConfig.lastSuccessTime = providerConfig.lastSuccessTime || null;
                        providerConfig.lastHealthStateTime = providerConfig.lastHealthStateTime || null;
                        providerConfig.usageCount = providerConfig.usageCount || 0;
                        providerConfig.errorCount = providerConfig.errorCount || 0;
                    }
                    
                    // --- V2: 刷新监控字段 ---
                    const persistedNeedsRefresh = providerConfig.needsRefresh !== undefined ? providerConfig.needsRefresh : false;
                    const persistedRefreshCount = providerConfig.refreshCount !== undefined ? providerConfig.refreshCount : 0;
                    if (isColdStart && (persistedNeedsRefresh || persistedRefreshCount > 0)) {
                        this._log('info', `Retaining saved refresh state for provider ${this._getDisplayName(providerConfig)} (${providerType}) on startup.`);
                    }
                    providerConfig.needsRefresh = persistedNeedsRefresh;
                    providerConfig.refreshCount = persistedRefreshCount;
                    
                    // 优化2: 简化 lastErrorTime 处理逻辑
                    providerConfig.lastErrorTime = providerConfig.lastErrorTime instanceof Date
                        ? providerConfig.lastErrorTime.toISOString()
                        : (providerConfig.lastErrorTime || null);
                    
                    // 健康检测相关字段
                    providerConfig.lastHealthCheckTime = providerConfig.lastHealthCheckTime || null;
                    providerConfig.lastHealthCheckModel = providerConfig.lastHealthCheckModel || null;
                    providerConfig.lastErrorMessage = providerConfig.lastErrorMessage || null;
                    providerConfig.customName = providerConfig.customName || null;
                    providerConfig.providerWeight = getProviderWeight(providerConfig);
                    delete providerConfig.weight;

                    const beforeColdRepair = runtimeSnapshot(providerConfig);
                    // Quota exhaustion is bucket-scoped and must not leave a
                    // persisted Codex credential looking auth-unhealthy.
                    if (!this.protectedRuntime && isCodexProviderType(providerType)
                        && (!providerConfig.isArchived && providerConfig.isDisabled !== true)
                        && providerConfig.isHealthy === false
                        && isCodexQuotaExhaustionMessage(providerConfig.lastErrorMessage)) {
                        providerConfig.isHealthy = true;
                        providerConfig.errorCount = 0;
                        providerConfig.lastErrorTime = null;
                        providerConfig.lastErrorMessage = null;
                        providerConfig.scheduledRecoveryTime = null;
                        providerConfig.lastHealthStateTime = new Date().toISOString();
                        if (this.persistenceEnabled) recordRuntimeChange(providerType, providerConfig,
                            beforeColdRepair, this.runtimeSource, this.providerConfigRevision);
                        this._log('info', `Repaired persisted Codex quota-only health state for ${this._getDisplayName(providerConfig)}`);
                    }

                    this.providerStatus[providerType].push({
                        config: providerConfig,
                        uuid: providerConfig.uuid, // Still keep uuid at the top level for easy access
                        type: providerType, // 保存 providerType 引用
                        state: existing ? existing.state : {
                            activeCount: 0,
                            waitingCount: 0,
                            queue: []
                        }
                    });
                } catch (nodeError) {
                    if (nodeError.code === 'PROVIDER_STATE_UNPROVEN' || this.protectedRuntime) throw nodeError;
                    logger.error(`[ProviderPoolManager] Error initializing node for ${providerType}: ${nodeError.message}`);
                }
            });
            
            // Rebuilding/synchronizing is not a business operation. Never derive
            // a new local contribution from an authoritative snapshot.
            if (!syncFromConfig) this._debouncedSave(providerType, { publishStateEvent: false });
        }
        this._log('info', `Initialized provider statuses: ok (maxErrorCount: ${this.maxErrorCount})`);
        for (const [type, entries] of Object.entries(this.providerStatus)) {
            for (const item of entries) {
                this.runtimeBaselines.set(`${type}/${item.uuid}`, runtimeSnapshot(item.config));
                this.runtimeBaselineGenerations.set(`${type}/${item.uuid}`, runtimeBinding(item.config));
            }
        }

    }

    /**
     * 获取一个可用的提供商插槽，考虑并发限制和队列
     * @param {string} providerType 
     * @param {string} requestedModel 
     * @param {object} options 
     */
    async _acquireCoordinatedLease(candidates, leaseOptions, options) {
        if (candidates.length && candidates.every(candidate=>candidate.providerType==='openai-codex-oauth') && typeof this.coordination.acquireWeighted==='function') {
            return this.coordination.acquireWeighted(candidates, leaseOptions, options);
        }
        if (!candidates.some(candidate => isAntigravityProviderType(candidate.providerType) && candidate.queueLimit > 0)) {
            return this.coordination.acquire(candidates, leaseOptions);
        }
        return acquireWithProviderQueue(this.coordination, candidates, leaseOptions, {
            ...options,
            isEligible: async candidate => {
                const current = await this._getHealthyProvidersForType(candidate.providerType, leaseOptions.requestedModel, {
                    ...options, acquireSlot: false
                });
                const provider = current.find(item => (item.uuid || item.config?.uuid) === candidate.uuid);
                if (!provider) return false;
                candidate.concurrencyLimit = parseInt(provider.config?.concurrencyLimit || 0);
                return true;
            }
        });
    }

    getCodexLocalRpmState(config, model, consume = false, options = {}) {
        const group = codexGroupLimits(model, config, this.globalConfig, options);
        return this.localCodexRpm.state(config.uuid, Number(config.rpmLimit) || 0,
            { group: group.limitGroup, limit: group.groupRpmLimit }, consume);
    }

    _assertLocalCodexCapacity(provider, model, checkCooldown = true) {
        if (this.coordination || !isCodexProviderType(provider.type)) return;
        const blocked = checkCooldown && this.codexDispatchBlock(provider.type, provider.config);
        if (blocked) throw blocked;
        const group = codexGroupLimits(model, provider.config, this.globalConfig);
        if (group.groupConcurrencyLimit > 0 && (provider.state.groupActiveCounts?.[group.limitGroup] || 0) >= group.groupConcurrencyLimit) {
            recordCodexGroupRejection({ ...group, providerType: provider.type, uuid: provider.config.uuid }, 'concurrency');
            throw codexCapacityError();
        }
        const rpm = this.getCodexLocalRpmState(provider.config, model);
        if (!rpm.allowed) {
            if (rpm.blockedGroup) recordCodexGroupRejection({ ...group, providerType: provider.type, uuid: provider.config.uuid }, 'rpm');
            throw createProviderRpmError(rpm);
        }
    }

    _filterLocalCodexCapacity(providers, model) {
        if (this.coordination) return providers;
        let failure;
        const allowed = providers.filter(provider => {
            // Quota filtering already checked all aliases in one pass.
            try { this._assertLocalCodexCapacity(provider, model, false); return true; }
            catch (error) { failure = error; return false; }
        });
        if (!allowed.length && failure) throw failure;
        return allowed;
    }

    _recordLocalCodexGroup(provider, model) {
        if (!isCodexProviderType(provider.type)) return;
        const { limitGroup } = codexGroupLimits(model, provider.config, this.globalConfig);
        const counts = provider.state.groupActiveCounts ||= {};
        counts[limitGroup] = (counts[limitGroup] || 0) + 1;
        if (!requestContext.storage.getStore()) {
            (provider.state.unscopedCodexGroups ||= []).push(limitGroup);
            return;
        }
        const groups = requestContext.get('localCodexGroups') || new Map();
        const key = `${provider.type}:${provider.config.uuid}`;
        const records = groups.get(key) || [];
        records.push(limitGroup);
        groups.set(key, records);
        requestContext.set('localCodexGroups', groups);
    }

    getLunaRetryGuard() {
        return this._lunaRetryGuard ||= new LunaRetryGuard(this);
    }

    async _filterLunaPrimaryCandidates(providerType, model, candidates, options) {
        if (providerType !== 'openai-codex-oauth' || !isLunaRetryModel(model)
            || options.lunaPoolPrimary !== true || options.lunaRetrySelection
            || !requestContext.get('lunaDeadline')) return candidates;
        const guard = this.getLunaRetryGuard();
        return guard.enabled() ? guard.filterPrimary(candidates, { signal: options.signal || options.abortSignal }) : candidates;
    }

    _recordLunaPrimarySelection(providerType, model, config, options) {
        if (providerType === 'openai-codex-oauth' && isLunaRetryModel(model)
            && options.lunaPoolPrimary && !options.lunaRetrySelection
            && requestContext.get('lunaDeadline') && this.getLunaRetryGuard().enabled()) {
            recordLunaRouting({targetGroup:lunaEgressGroup(config)});
            this.getLunaRetryGuard().primarySelected(config.uuid);
        }
    }

    async acquireSlot(providerType, requestedModel = null, options = {}) {
        const leaseScope = getProviderLeaseScope();
        if (this.coordination) {
            await this._hydrateCodexPoolSnapshot(providerType, this.providerStatus[providerType] || [], requestedModel);
            const healthyProviders = await this._filterLunaPrimaryCandidates(providerType, requestedModel,
                await this._getHealthyProvidersForType(providerType, requestedModel, options), options);
            const ordered = this._orderCoordinatedCandidates(
                healthyProviders,
                providerType,
                requestedModel,
                options
            );
            const hasStickyAffinity = Boolean(options.stickyProviderKey) && isCodexProviderType(providerType);
            const hotShardProvider = hasStickyAffinity
                ? await this._selectCodexHotShardProvider(
                    healthyProviders,
                    providerType,
                    requestedModel,
                    options,
                    Date.now()
                )
                : null;
            const candidates = ordered.map((provider, index) => ({
                    providerType,
                    uuid: provider.uuid || provider.config?.uuid,
                    ...(options.lunaPoolPrimary && !options.lunaRetrySelection && isLunaRetryModel(requestedModel)
                        ? {lunaHealthRank:requestContext.get('lunaPrimaryHealthRanks')?.get(provider.uuid || provider.config?.uuid)} : {}),
                    ...(isAntigravityProviderType(providerType) ? { cooldownGeneration: runtimeStateScope(provider.config) } : {}),
                    rpmLimit: provider.config?.rpmLimit ?? 0,
                ...(isCodexProviderType(providerType) ? codexGroupLimits(requestedModel, provider.config, this.globalConfig) : {}),
                concurrencyLimit: parseInt(provider.config?.concurrencyLimit || 0),
                    queueLimit: parseInt(provider.config?.queueLimit || 0),
                    preferred: hasStickyAffinity && index === 0,
                    probeRequired: false
                }));
            const selectedGenerations = new Map(ordered.map(provider => [provider.uuid, runtimeBinding(provider.config)]));
            const leaseStartedAt = performance.now();
            const lease = hasStickyAffinity
                ? await this._acquireCoordinatedLease(candidates, {
                    affinityKey: `${providerType}:${requestedModel || ''}:${options.stickyProviderKey}`,
                    requestedModel,
                    routedProviderKey: hotShardProvider
                        ? `${providerType}:${hotShardProvider.uuid || hotShardProvider.config?.uuid}`
                        : ''
                }, options)
                : await this._acquireCoordinatedLease(candidates, { requestedModel }, options);
            const leaseWaitMs = performance.now() - leaseStartedAt;
            requestContext.get('runtimeRequest')?.recordStage?.('redisLeaseMs', leaseWaitMs);
            accumulateRoutingWait('credentialLeaseWaitMs', leaseWaitMs);
            if (!lease) return null;
            const selected = this._findProvider(lease.providerType, lease.uuid);
            if (!selected || !this.isSelectableRuntime(lease.providerType, lease.uuid) || selected.config.isArchived || selected.config.isDisabled || selectedGenerations.get(lease.uuid) !== runtimeBinding(selected.config)) {
                await this.coordination.release(lease.leaseId);
                return null;
            }
            const blocked = this.codexDispatchBlock(lease.providerType, selected.config);
            if (blocked) {
                await this.coordination.release(lease.leaseId);
                throw blocked;
            }
            await registerProviderLease(leaseScope, this.coordination, lease, requestedModel);
            selected.config.lastUsed = new Date().toISOString();
            if (!options.skipUsageCount) {
                selected.config.usageCount = (selected.config.usageCount || 0) + 1;
            }
            this._recordProviderSelectionLoad(lease.providerType, selected, Date.now());
            this._recordLunaPrimarySelection(providerType, requestedModel, selected.config, options);
            return this.captureProviderConfig(selected.config, selected.type || providerType);
        }
        // 使用 selectProvider 进行初次选择（评分逻辑已经包含了并发考虑）
        const selectedConfig = await this.selectProvider(providerType, requestedModel, { ...options, skipUsageCount: true });
        
        if (!selectedConfig) {
            return null;
        }

        const provider = this._findProvider(providerType, selectedConfig.uuid);
        if (!provider || runtimeBinding(provider.config) !== runtimeBinding(selectedConfig)) return null;

        const config = provider.config;
        if (provider.config.isArchived || provider.config.isDisabled) return null;
        const state = provider.state;
        this._assertLocalCodexCapacity(provider, requestedModel);
        const concurrencyLimit = parseInt(config.concurrencyLimit || 0);
        const queueLimit = parseInt(config.queueLimit || 0);

        // 如果没有限制，直接增加活跃计数并返回
        if (concurrencyLimit <= 0) {
            state.activeCount++;
            this._recordLocalCodexGroup(provider, requestedModel);
            return this._finishLocalKeyAcquisition(provider, requestedModel);
        }

        // 检查是否在并发限制内
        if (state.activeCount < concurrencyLimit) {
            state.activeCount++;
            this._recordLocalCodexGroup(provider, requestedModel);
            return this._finishLocalKeyAcquisition(provider, requestedModel);
        }

        // 超过并发限制，尝试进入队列
        if (options.skipCredentialQueue !== true && queueLimit > 0 && state.waitingCount < queueLimit) {
            this._log('info', `[Concurrency] Node ${this._getDisplayName(config)} busy (${state.activeCount}/${concurrencyLimit}), enqueuing request (queue: ${state.waitingCount + 1}/${queueLimit})`);
            
            state.waitingCount++;
            try {
                // 等待释放信号
                await new Promise((resolve, reject) => {
                    // 设置较短的超时用于测试验证，或者由外部控制
                    const timeoutMs = options.queueTimeout || 300000;
                    const timeout = setTimeout(() => {
                        const idx = state.queue.indexOf(handler);
                        if (idx !== -1) {
                            state.queue.splice(idx, 1);
                            reject(new Error(`Queue timeout after ${timeoutMs/1000}s`));
                        }
                    }, timeoutMs);

                    const handler = () => {
                        clearTimeout(timeout);
                        resolve();
                    };
                    state.queue.push(handler);
                });
            } finally {
                state.waitingCount--;
            }
            if (!this._acceptLocalWakeup(provider, requestedModel)) return null;
            if (isCodexProviderType(provider.type)) {
                const liveTotalLimit = Number(provider.config.concurrencyLimit) || 0;
                if (liveTotalLimit > 0 && state.activeCount >= liveTotalLimit) throw codexCapacityError();
            }

            // 获得信号后，增加活跃计数
            state.activeCount++;
            this._recordLocalCodexGroup(provider, requestedModel);
            return this._finishLocalKeyAcquisition(provider, requestedModel);
        }

        // 队列也满了
        this._log('warn', `[Concurrency] Node ${this._getDisplayName(config)} full capacity (${state.activeCount}/${concurrencyLimit}, queue: ${state.waitingCount}/${queueLimit}), returning 429`);
        const error = new Error('Too many requests: account concurrency limit and queue reached');
        error.status = 429;
        error.code = 429;
        error.details = { reason: 'PROVIDER_QUEUE_EXHAUSTED' };
        throw error;
    }

    /**
     * 释放提供商插槽
     */
    async _finishLocalKeyAcquisition(provider, model) {
        if (['openaiResponses-custom', 'openai-custom'].includes(provider.type) && requestContext.storage.getStore()) {
            await registerProviderLease(getProviderLeaseScope(), {
                release: () => { this._releaseLocalAccountSlot(provider.type, provider.config.uuid, provider); return true; }
            }, { leaseId: `local-${crypto.randomUUID()}`, providerType: provider.type, uuid: provider.config.uuid }, model);
        }
        const captured = this.captureProviderConfig(provider.config, provider.type);
        this.localAcquisitionOwners.set(captured, provider);
        return captured;
    }

    releaseAccountSlot(providerType, uuid) {
        if (!providerType || !uuid) return;

        if (this.coordination) {
            const released = releaseProviderLease(providerType, uuid);
            this._notifyGeminiElasticWaiters(providerType);
            return released;
        }
        
        if (['openaiResponses-custom', 'openai-custom'].includes(providerType) && requestContext.storage.getStore()) {
            return releaseProviderLease(providerType, uuid);
        }
        return this._releaseLocalAccountSlot(providerType, uuid);
    }

    _acceptLocalWakeup(provider, model) {
        const {config,state,type} = provider;
        let accepted = false;
        try {
            const live = this._findProvider(type, config.uuid);
            if (!live || live.config.isArchived || live.config.isDisabled ||
                runtimeBinding(config) !== runtimeBinding(live.config)) return false;
            this._assertLocalCodexCapacity(live, model);
            accepted = true;
            return true;
        } finally {
            // No slot was claimed. Pass on the wakeup without decrementing
            // another request's active count or group counters.
            if (!accepted && state.queue.length) setImmediate(state.queue.shift());
        }
    }

    _releaseLocalAccountSlot(providerType, uuid, provider = this._findProvider(providerType, uuid)) {
        if (!provider) return;
        const state = provider.state;
        const localGroups = requestContext.get('localCodexGroups');
        const group = localGroups?.get(`${providerType}:${uuid}`)?.pop() || (!requestContext.storage.getStore() ? state.unscopedCodexGroups?.pop() : null);
        if (group && state.groupActiveCounts?.[group] > 0) state.groupActiveCounts[group]--;
        if (state.activeCount > 0) {
            state.activeCount--;
        }

        // 如果队列中有等待的任务，释放下一个
        if (state.queue && state.queue.length > 0) {
            const next = state.queue.shift();
            if (next) {
                // 异步触发
                setImmediate(next);
            }
        }
        this._notifyGeminiElasticWaiters(providerType);
    }

    // Kept for non-request callers; request-level Key leases are released by
    // the provider lease scope, independently of account slot rotation.
    releaseSlot(providerType, uuid) {
        return this.releaseAccountSlot(providerType, uuid);
    }

    /**
     * Selects a provider from the pool for a given provider type.
     * Currently uses a simple round-robin for healthy providers.
     * If requestedModel is provided, providers that don't support the model will be excluded.
     *
     * 注意：此方法现在返回 Promise，使用互斥锁确保并发安全。
     *
     * @param {string} providerType - The type of provider to select (e.g., 'gemini-cli', 'openai-custom').
     * @param {string} [requestedModel] - Optional. The model name to filter providers by.
     * @returns {Promise<object|null>} The selected provider's configuration, or null if no healthy provider is found.
     */
    async selectProvider(providerType, requestedModel = null, options = {}) {
        // 参数校验
        if (!providerType || typeof providerType !== 'string') {
            this._log('error', `Invalid providerType: ${providerType}`);
            return null;
        }

        const selectionStartedAt = Date.now();
        const callerDiagnostics = options.selectionDiagnostics;
        const attemptDiagnostics = callerDiagnostics ? {} : null;
        const attemptOptions = attemptDiagnostics
            ? { ...options, selectionDiagnostics: attemptDiagnostics }
            : options;
 
        // 使用标志位 + 异步等待实现更强力的互斥锁
        // 这种方式能更好地处理同一微任务循环内的并发
        while (this._isSelecting[providerType]) {
            await new Promise(resolve => setImmediate(resolve));
        }
        
        this._isSelecting[providerType] = true;
        
        try {
            // 在锁内部串行执行选择；Redis 热度统计可能需要异步协调
            return await this._doSelectProvider(providerType, requestedModel, attemptOptions);
        } finally {
            this._isSelecting[providerType] = false;
            if (callerDiagnostics && attemptDiagnostics) {
                const attempts = Array.isArray(callerDiagnostics.attempts)
                    ? callerDiagnostics.attempts
                    : [];
                attempts.push({ ...attemptDiagnostics });
                if (attempts.length > 32) attempts.splice(0, attempts.length - 32);
                Object.assign(callerDiagnostics, attemptDiagnostics, { attempts });
                callerDiagnostics.capacityExhausted = attempts.some(attempt => attempt.capacityExhausted === true);
            }
            this._logSlowProviderSelection(providerType, requestedModel, selectionStartedAt);
        }
    }

    // Pool-only feasibility check. Never relax plan, model, quota or health
    // eligibility just because a request has time left in its queue deadline.
    getCodexPoolWaitState(providerType, requestedModel, options, deadlineAt) {
        const now = Date.now();
        const sharing = this._codexSharingDeadlines(now);
        const usageCache = readFreshUsageCacheSync();
        const excluded = new Set((options.excludeProviderUuids || [])
            .filter(uuid => !(options.retryableProviderUuids || []).includes(uuid)));
        const blocked = [];
        const quotaBlocked = [];
        const excludedFilterReasons = {};
        const excludedAccountFilterReasons = {};
        const excludedTimes = [];
        const recoveries = [];
        const seen = new Set();
        for (const provider of this.providerStatus[providerType] || []) {
            const config = provider.config;
            const uuid = config.uuid || provider.uuid;
            if (seen.has(uuid)) continue;
            seen.add(uuid);
            if (excluded.has(uuid) || config.isDisabled || config.isArchived || config.needsRefresh) continue;
            if (options.allowedProviderUuids && !options.allowedProviderUuids.includes(uuid)) continue;
            if (!this._eligibleForRecovery(providerType, provider, requestedModel, options)) continue;
            if (!getCodexPlanStatusForProvider(providerType, uuid, usageCache, config).allowed) continue;
            if (getCodexTokenQuotaStatus(providerType, provider, usageCache).exceeded) continue;
            const sharedUntil = sharing.get(config.codexAccountKey) || getCodexSharedQuotaRecovery(config, now);
            let recoveryAt = sharedUntil || now;
            const states = [
                config.isHealthy === false ? config : null,
                config.codexQuotaHealth?.general?.isHealthy === false
                    && Number.isFinite(Date.parse(config.codexQuotaHealth.general.scheduledRecoveryTime || ''))
                    ? config.codexQuotaHealth.general : null,
                config.codexRateLimitCooldown?.general?.isCoolingDown === true ? config.codexRateLimitCooldown.general : null
            ].filter(Boolean);
            for (const state of states) {
                const time = Date.parse(state.scheduledRecoveryTime || '');
                recoveryAt = Math.max(recoveryAt, Number.isFinite(time) ? time : Infinity);
            }
            recoveryAt = Math.max(recoveryAt, requestContext.get('codexPoolRateLimitCooldowns')?.get(uuid) || 0);
            const quota = config.codexQuotaHealth?.general;
            const quotaResetAt = Date.parse(quota?.scheduledRecoveryTime || '');
            const quotaActive = sharedUntil || (quota?.isHealthy === false && Number.isFinite(quotaResetAt) && quotaResetAt > now);
            if (quotaActive || (requestContext.get('codexPoolRateLimitCooldowns')?.get(uuid) || 0) > now) {
                blocked.push(uuid);
                excludedTimes.push(recoveryAt);
                if (quotaActive) quotaBlocked.push(uuid);
                const reason = sharedUntil ? 'shared_quota_exceeded' : quotaActive ? 'general_quota_exceeded' : 'rate_limit_cooldown';
                const key = codexQuotaAccountKey(provider);
                if (!Object.hasOwn(excludedAccountFilterReasons, key)) {
                    excludedAccountFilterReasons[key] = reason;
                    excludedFilterReasons[reason] = (excludedFilterReasons[reason] || 0) + 1;
                }
            }
            // Eligible but full accounts may free a slot at any point. Keep
            // their weighted waiter until the original deadline.
            if (recoveryAt < deadlineAt) recoveries.push(recoveryAt > now ? recoveryAt : deadlineAt);
        }
        return { excludedRecoveryAt: earliestKnownRecovery(excludedTimes, now), recoveryAt: Math.min(Infinity, ...recoveries), excludedProviderUuids: blocked, quotaBlockedProviderUuids: quotaBlocked, excludedFilterReasons, excludedAccountFilterReasons };
    }

    _getProviderSelectionSlowWarnMs() {
        return getPositiveIntegerConfig(
            this.globalConfig?.CODEX_PROVIDER_SELECTION_SLOW_WARN_MS,
            DEFAULT_PROVIDER_SELECTION_SLOW_WARN_MS
        );
    }

    _logSlowProviderSelection(providerType, requestedModel, startedAt) {
        const elapsedMs = Date.now() - startedAt;
        const thresholdMs = this._getProviderSelectionSlowWarnMs();
        if (elapsedMs < thresholdMs) return;

        this._log(
            'warn',
            `Slow provider selection for ${providerType}${requestedModel ? `/${requestedModel}` : ''}: ${elapsedMs}ms (threshold=${thresholdMs}ms)`
        );
    }

    /**
     * 实际执行 provider 选择的内部方法（由锁保护）
     * @private
     */
    async _doSelectProvider(providerType, requestedModel, options) {
        const availableProviders = this.providerStatus[providerType] || [];
        const selectionDiagnostics = options.selectionDiagnostics;
        if (selectionDiagnostics) {
            Object.assign(selectionDiagnostics, {
                totalCandidateCount: availableProviders.length,
                healthCooldownSkipped: 0,
                temporaryCooldownSkipped: 0,
                nextTemporaryRecoveryTime: null,
                concurrencyLimitSkipped: 0,
                eligibleCandidateCount: 0,
                capacityExhausted: false,
                filterReasons: {},
                hotShardApplied: false
            });
        }
        
        // 检查并恢复已到恢复时间的提供商
        this._checkAndRecoverScheduledProviders(providerType);
        
        // 获取固定时间戳，确保排序过程中一致
        const now = Date.now();

        if (selectionDiagnostics) this._recordTemporaryRecovery(providerType, requestedModel, options, selectionDiagnostics, now);
        
        // 提前计算池中最小序列号，避免在排序算法中重复 O(N) 计算
        const minSeq = Math.min(...availableProviders.map(p => p.config._lastSelectionSeq || 0));

        let availableAndHealthyProviders = availableProviders.filter(p =>
            p.config.isHealthy && !(p.config.isArchived || p.config.isDisabled) && !p.config.needsRefresh
        );
        if (selectionDiagnostics) {
            selectionDiagnostics.healthCooldownSkipped = availableProviders.length - availableAndHealthyProviders.length;
            const healthReasons = {};
            for (const provider of availableProviders) {
                if (provider.config.isArchived || provider.config.isDisabled) healthReasons.disabled = (healthReasons.disabled || 0) + 1;
                else if (provider.config.needsRefresh) healthReasons.needs_refresh = (healthReasons.needs_refresh || 0) + 1;
                else if (!provider.config.isHealthy) healthReasons.unhealthy = (healthReasons.unhealthy || 0) + 1;
            }
            selectionDiagnostics.filterReasons = {
                ...(selectionDiagnostics.filterReasons || {}),
                ...healthReasons
            };
        }

        if (Array.isArray(options.allowedProviderUuids)) {
            const allowedProviderUuids = new Set(options.allowedProviderUuids.filter(Boolean).map(String));
            availableAndHealthyProviders = availableAndHealthyProviders.filter(p => {
                const uuid = p.uuid || p.config?.uuid;
                return allowedProviderUuids.has(uuid);
            });
        }

        const excludedProviderUuids = new Set(options.excludeProviderUuids || []);
        if (excludedProviderUuids.size > 0) {
            availableAndHealthyProviders = availableAndHealthyProviders.filter(p => {
                const uuid = p.uuid || p.config?.uuid;
                return !excludedProviderUuids.has(uuid);
            });
        }

        // 如果指定了模型，则排除不支持该模型的提供商
        availableAndHealthyProviders = availableAndHealthyProviders.filter(p => this.isSelectableRuntime(providerType, p.uuid));
        if (requestedModel) {
            const modelFilteredProviders = availableAndHealthyProviders.filter(p => this._supportsSelectionModel(providerType, p, requestedModel, options));

            if (modelFilteredProviders.length === 0) {
                if (selectionDiagnostics && availableAndHealthyProviders.length > 0) {
                    selectionDiagnostics.filterReasons = {
                        ...(selectionDiagnostics.filterReasons || {}),
                        model_unsupported: availableAndHealthyProviders.length
                    };
                }
                this._log('warn', `No available providers for type: ${providerType} that support model: ${requestedModel}`);
                return null;
            }

            availableAndHealthyProviders = modelFilteredProviders;
            this._log('debug', `Filtered ${modelFilteredProviders.length} providers supporting model: ${requestedModel}`);
        }

        if (availableAndHealthyProviders.length === 0) {
            this._log('warn', `No available and healthy providers for type: ${providerType}`);
            return null;
        }

        availableAndHealthyProviders = await this.filterCodex62UltrafastProviders(
            providerType, availableAndHealthyProviders, requestedModel, options.serviceTier
        );
        if (availableAndHealthyProviders.length === 0) return null;

        if (isCodexProviderType(providerType)) {
            await this._hydrateCodexPoolSnapshot(providerType, this.providerStatus[providerType] || availableAndHealthyProviders, requestedModel);
            availableAndHealthyProviders = this._filterCodexProvidersByTokenQuota(providerType, availableAndHealthyProviders, requestedModel, selectionDiagnostics);
        }
        if (isAntigravityProviderType(providerType)) {
            if (!Array.isArray(options.antigravityBaseCandidates)) {
                availableAndHealthyProviders = this._filterAntigravityProvidersByPlan(providerType, availableAndHealthyProviders, selectionDiagnostics);
            }
            availableAndHealthyProviders = await this._filterAntigravityProvidersByQuota(
                providerType,
                availableAndHealthyProviders,
                requestedModel,
                selectionDiagnostics,
                options
            );
        }

        availableAndHealthyProviders = this._filterLocalCodexCapacity(availableAndHealthyProviders, requestedModel);
        if (options.acquireSlot === true && !(this.coordination && providerType === 'openai-codex-oauth')) {
            const beforeConcurrencyFilter = availableAndHealthyProviders.length;
            availableAndHealthyProviders = availableAndHealthyProviders.filter(provider => this._hasAcquireCapacity(provider, options));
            if (selectionDiagnostics) {
                selectionDiagnostics.concurrencyLimitSkipped = beforeConcurrencyFilter - availableAndHealthyProviders.length;
                selectionDiagnostics.capacityExhausted = beforeConcurrencyFilter > 0
                    && availableAndHealthyProviders.length === 0
                    && selectionDiagnostics.concurrencyLimitSkipped === beforeConcurrencyFilter;
            }
        }
        availableAndHealthyProviders = await this._filterLunaPrimaryCandidates(
            providerType, requestedModel, availableAndHealthyProviders, options);
        if (!this.coordination && options.lunaPoolPrimary && !options.lunaRetrySelection && isLunaRetryModel(requestedModel)) {
            const ranks=requestContext.get('lunaPrimaryHealthRanks');
            const sendable=availableAndHealthyProviders.filter(p=>this._hasAcquireCapacity(p,{...options,skipCredentialQueue:true}));
            if (ranks && sendable.length) {
                const best=Math.min(...sendable.map(p=>ranks.get(p.uuid) ?? 0));
                availableAndHealthyProviders=sendable.filter(p=>(ranks.get(p.uuid) ?? 0)===best);
            }
        }
        if (selectionDiagnostics) {
            selectionDiagnostics.eligibleCandidateCount = availableAndHealthyProviders.length;
        }

        if (availableAndHealthyProviders.length === 0) {
            this._log('warn', `No normally schedulable providers for type: ${providerType}`);
            return null;
        }

        let selected;
        if (options.preferredProviderUuid) {
            selected = availableAndHealthyProviders.find(provider =>
                (provider.uuid || provider.config?.uuid) === options.preferredProviderUuid
            );
            if (selected) {
                this._log('debug', `Selected preferred provider for ${providerType}: ${this._getDisplayName(selected.config)}`);
            }
        }
        if (!selected && availableAndHealthyProviders.every(provider => getProviderNextQuotaReset(provider.config, now) !== null)) {
            // 月度额度 key 池：离下次重置最近的 key 先用，让即将作废的额度优先被消耗
            selected = [...availableAndHealthyProviders].sort((a, b) => {
                const resetA = getProviderNextQuotaReset(a.config, now);
                const resetB = getProviderNextQuotaReset(b.config, now);
                if (resetA !== resetB) return resetA - resetB;

                const loadA = a.state?.activeCount || 0;
                const loadB = b.state?.activeCount || 0;
                if (loadA !== loadB) return loadA - loadB;

                const lastUsedA = a.config.lastUsed ? new Date(a.config.lastUsed).getTime() : 0;
                const lastUsedB = b.config.lastUsed ? new Date(b.config.lastUsed).getTime() : 0;
                if (lastUsedA !== lastUsedB) return lastUsedA - lastUsedB;

                return (a.uuid || '').localeCompare(b.uuid || '');
            })[0];
            this._log('debug', `Selected provider for ${providerType} by quota reset order: ${this._getDisplayName(selected.config)}`);
        } else if (!selected && options.routingStrategy === 'image-round-robin') {
            selected = this._selectImageRoundRobinProvider(
                availableAndHealthyProviders,
                providerType,
                requestedModel
            );
        } else if (!selected && options.routingMode === 'pool' && options.poolKeyId) {
            const schedulerKey = `${options.poolKeyId}:${providerType}:${requestedModel || ''}`
                + (usesNonLunaWeight(providerType, requestedModel, options) ? ':non-luna' : '');
            let scheduler = this._poolKeySchedulers.get(schedulerKey);
            if (!scheduler) {
                scheduler = new SmoothWeightedRoundRobin();
                this._poolKeySchedulers.set(schedulerKey, scheduler);
            }
            for (const provider of availableAndHealthyProviders) {
                scheduler.setWeight(provider.uuid || provider.config?.uuid, getSelectionWeight(providerType, provider.config, requestedModel, options));
            }
            scheduler.clearMissing(availableAndHealthyProviders.map(provider => provider.uuid || provider.config?.uuid));
            const selectedUuid = scheduler.select(availableAndHealthyProviders.map(provider => provider.uuid || provider.config?.uuid));
            selected = availableAndHealthyProviders.find(provider => (provider.uuid || provider.config?.uuid) === selectedUuid) || null;
            this._log('debug', `Selected provider for pool key ${options.poolKeyId} by smooth weighted round robin: ${this._getDisplayName(selected?.config || {})}`);
        } else if (!selected && options.stickyProviderKey && isCodexProviderType(providerType)) {
            selected = await this._selectCodexHotShardProvider(
                availableAndHealthyProviders,
                providerType,
                requestedModel,
                options,
                now
            ) || selectWeightedStickyProvider(
                    availableAndHealthyProviders,
                    `${providerType}:${requestedModel || ''}:${options.stickyProviderKey}`,
                    requestedModel,
                    options,
                    providerType
                );
            this._log('debug', `Selected provider for ${providerType} by sticky affinity: ${this._getDisplayName(selected.config)}${requestedModel ? ` for model: ${requestedModel}` : ''}`);
        } else if (!selected && hasCustomProviderWeights(availableAndHealthyProviders, requestedModel, options, providerType)) {
            selected = [...availableAndHealthyProviders].sort((a, b) => {
                const weightedUsageA = this._getProviderWeightedBalanceScore(providerType, a, now, requestedModel, options);
                const weightedUsageB = this._getProviderWeightedBalanceScore(providerType, b, now, requestedModel, options);
                if (weightedUsageA !== weightedUsageB) return weightedUsageA - weightedUsageB;

                const loadA = a.state?.activeCount || 0;
                const loadB = b.state?.activeCount || 0;
                if (loadA !== loadB) return loadA - loadB;

                const lastUsedA = a.config.lastUsed ? new Date(a.config.lastUsed).getTime() : 0;
                const lastUsedB = b.config.lastUsed ? new Date(b.config.lastUsed).getTime() : 0;
                if (lastUsedA !== lastUsedB) return lastUsedA - lastUsedB;

                return (a.uuid || '').localeCompare(b.uuid || '');
            })[0];
            this._log('debug', `Selected provider for ${providerType} by weight: ${this._getDisplayName(selected.config)} (weight=${getSelectionWeight(providerType, selected.config, requestedModel, options)})${requestedModel ? ` for model: ${requestedModel}` : ''}`);
        } else if (!selected) {
            // 改进：使用统一的评分策略进行选择
            // 传入当前时间戳 now 确保一致性
            selected = availableAndHealthyProviders.sort((a, b) => {
                const scoreA = this._calculateNodeScore(a, now, minSeq);
                const scoreB = this._calculateNodeScore(b, now, minSeq);
                if (scoreA !== scoreB) return scoreA - scoreB;
                // 如果分值相同，使用 UUID 排序确保确定性
                return a.uuid < b.uuid ? -1 : 1;
            })[0];
        }

        // 始终更新 lastUsed（确保 LRU 策略生效，避免并发请求选到同一个 provider）
        // usageCount 只在请求成功后才增加（由 skipUsageCount 控制）
        selected.config.lastUsed = new Date().toISOString();
        
        // 更新自增序列号，确保即使毫秒级并发，也能在下一轮排序中被区分开
        this._selectionSequence++;
        selected.config._lastSelectionSeq = this._selectionSequence;
        this._recordProviderSelectionLoad(providerType, selected, now);
        this._recordLunaPrimarySelection(providerType, requestedModel, selected.config, options);
        
        // 强制打印选中日志，方便排查并发问题
        this._log('info', `[Concurrency Control] Atomic selection: ${this._getDisplayName(selected.config)} (Seq: ${this._selectionSequence})`);

        if (!options.skipUsageCount) {
            selected.config.usageCount++;
        }
        // 使用防抖保存（文件 I/O 是异步的，但内存已经更新）
        this._debouncedSave(providerType);

        this._log('debug', `Selected provider for ${providerType} (LRU): ${this._getDisplayName(selected.config)}${requestedModel ? ` for model: ${requestedModel}` : ''}${options.skipUsageCount ? ' (skip usage count)' : ''}`);
        
        return this.captureProviderConfig(selected.config, selected.type || providerType);
    }

    _filterCodexProvidersByTokenQuota(providerType, providers, requestedModel = null, selectionDiagnostics = null) {
        const candidateAccountCount = new Set(providers.map(quotaIdentity)).size;
        if (selectionDiagnostics) {
            selectionDiagnostics.candidateProviderCount = candidateAccountCount;
            selectionDiagnostics.unavailableProviderCount = 0;
        }
        const bucket = CODEX_QUOTA_BUCKET.GENERAL;
        const snapshotKey = this._getCodexQuotaSnapshotKey(providerType, bucket, providers);
        const sharing = this._codexSharingDeadlines();
        const getStateFingerprint = () => this._getCodexPoolStateFingerprint(providers, bucket, sharing);
        const stateFingerprint = getStateFingerprint();
        const usageCache = readFreshUsageCacheSync();
        const usageCacheVersion = getCodexUsageCacheVersion(usageCache);
        // Exhaustion snapshots store reasons only. Recompute against this request's subset and clock.
        const poolRecovery = () => {
            const clock = Date.now();
            const times = providers.map(provider => {
                const { config } = provider;
                if (!getCodexPlanStatusForProvider(providerType, config.uuid || provider.uuid, usageCache, config).allowed
                    || getCodexTokenQuotaStatus(providerType, provider, usageCache, bucket).exceeded) return null;
                return codexCandidateRecovery(config, sharing, clock);
            });
            if (selectionDiagnostics?.nextTemporaryRecoveryTime) times.push(Date.parse(selectionDiagnostics.nextTemporaryRecoveryTime));
            return earliestKnownRecovery(times, clock);
        };
        const cachedExhaustion = this._codexPoolExhaustedSnapshots.get(snapshotKey);
        const snapshotTtlMs = Math.min(Math.max(500, Number(this.globalConfig?.CODEX_POOL_SNAPSHOT_TTL_MS ?? 3000) || 3000), 15000);
        if (cachedExhaustion
            && cachedExhaustion.expiresAt > Date.now()
            && cachedExhaustion.providerConfigRevision === this.providerConfigRevision
            && (!cachedExhaustion.stateFingerprint || cachedExhaustion.stateFingerprint === stateFingerprint)
            && (cachedExhaustion.usageCacheVersion || 'none') === usageCacheVersion
            ) {
            const error = createCodexPoolUnavailableError(cachedExhaustion.filterReasons, selectionDiagnostics?.candidateGroupId || null, cachedExhaustion.accountFilterReasons, poolRecovery());
            error.details.candidateProviderCount = candidateAccountCount;
            if (selectionDiagnostics) {
                selectionDiagnostics.filterReasons = {
                    ...(selectionDiagnostics.filterReasons || {}),
                    ...cachedExhaustion.filterReasons
                };
                selectionDiagnostics.candidateProviderCount = candidateAccountCount;
                selectionDiagnostics.unavailableProviderCount = error.details.unavailableProviderCount;
            }
            throw error;
        }

        let limitedCount = 0;
        let unavailableCount = 0;
        const allowed = [];
        const filterReasons = {};
        const countedAccounts = new Set();
        const accountFilterReasons = {};
        const recordFilterReason = (reason, provider) => {
            const identity = codexQuotaAccountKey(provider);
            if (countedAccounts.has(identity)) return;
            countedAccounts.add(identity);
            accountFilterReasons[identity] = reason;
            filterReasons[reason] = (filterReasons[reason] || 0) + 1;
        };
        let updatedLastKnownPlan = false;
        const now = Date.now();
        const candidateUuids = providers.map(provider => provider.config?.uuid || provider.uuid || '').sort();
        const filterCacheKey = `${providerType}:${bucket}:${candidateUuids.join(',')}`;
        const stateFingerprintBefore = getStateFingerprint();
        const localCachedFilter = this._codexQuotaFilterSnapshots.get(filterCacheKey);
        const sharedCachedFilter = this._codexQuotaFilterSnapshots.get(`${providerType}:${bucket}:*`);
        const cachedFilter = localCachedFilter || sharedCachedFilter;
        // Full-pool counts and eligible UUIDs cannot classify a restricted subset.
        const cachedStateMatches = cachedFilter && cachedFilter.stateFingerprint === stateFingerprintBefore;
        this._codexQuotaFilterMetrics.calls += 1;
        if (cachedFilter
            && cachedFilter.expiresAt > now
            && cachedFilter.providerConfigRevision === this.providerConfigRevision
            && cachedStateMatches
            && cachedFilter.usageCacheVersion === usageCacheVersion
        ) {
            this._codexQuotaFilterMetrics.cacheHits += 1;
            this._codexQuotaFilterMetrics.crossWorkerReuse += cachedFilter.crossWorkerReuse ? 1 : 0;
            if (selectionDiagnostics) {
                selectionDiagnostics.filterReasons = {
                    ...(selectionDiagnostics.filterReasons || {}),
                    ...cachedFilter.filterReasons
                };
            }
            const allowedUuids = new Set(cachedFilter.allowedProviderUuids);
            return providers.filter(provider => allowedUuids.has(provider.config?.uuid || provider.uuid || ''));
        }
        this._codexQuotaFilterMetrics.cacheMisses += 1;

        for (const provider of providers) {
            const state = getCodexRateLimitCooldownState(provider.config, bucket);
            if (state.isCoolingDown !== true || !state.scheduledRecoveryTime) continue;
            const recoveryMs = Date.parse(state.scheduledRecoveryTime);
            if (Number.isFinite(recoveryMs) && now >= recoveryMs) {
                delete provider.config.codexRateLimitCooldown[bucket];
                this._debouncedSave(providerType);
            }
        }

        for (const provider of providers) {
            const uuid = provider.config?.uuid || provider.uuid;
            const planStatus = getCodexPlanStatusForProvider(providerType, uuid, usageCache, provider.config);
            if (!planStatus.allowed) {
                limitedCount += 1;
                recordFilterReason(planStatus.plan === 'unknown' ? 'plan_unknown' : `plan_${planStatus.plan}`, provider);
                this._log('info', `Skipping Codex provider ${this._getDisplayName(provider.config)}: plan ${planStatus.plan} is not eligible for routing`);
                continue;
            }
            if (planStatus.source === 'usage' && provider.config?.lastKnownCodexPlan !== planStatus.plan) {
                provider.config.lastKnownCodexPlan = planStatus.plan;
                provider.config.lastKnownCodexPlanUpdatedAt = new Date().toISOString();
                updatedLastKnownPlan = true;
            }

            if (sharing.has(provider.config.codexAccountKey) || getCodexSharedQuotaRecovery(provider.config, now)) {
                limitedCount += 1;
                recordFilterReason('shared_quota_exceeded', provider);
                continue;
            }

            const quotaStatus = getCodexTokenQuotaStatus(providerType, provider, usageCache, bucket);
            if (quotaStatus.configured === false) {
                // No local quota limit is configured; leave any diagnostic state untouched.
            } else if (!quotaStatus.limited) {
                this.markCodexQuotaBucketHealthy(providerType, provider.config, bucket);
            } else if (quotaStatus.exceeded) {
                limitedCount += 1;
                recordFilterReason(`${bucket}_quota_exceeded`, provider);
                this._log('info', `Skipping Codex provider ${this._getDisplayName(provider.config)}: ${quotaStatus.reason}`);
                this.markCodexQuotaBucketUnhealthy(providerType, provider.config, bucket, quotaStatus.reason);
                continue;
            } else {
                if (quotaStatus.reason) {
                    unavailableCount += 1;
                    this._log('warn', `Codex quota check for ${this._getDisplayName(provider.config)}: ${quotaStatus.reason}`);
                }
                this.markCodexQuotaBucketHealthy(providerType, provider.config, bucket);
            }

            if (isCodexRateLimitCoolingDown(provider.config, bucket, now)) {
                limitedCount += 1;
                recordFilterReason('rate_limit_cooldown', provider);
                const recoveryMs = Date.parse(getCodexRateLimitCooldownState(provider.config, bucket).scheduledRecoveryTime || '');
                this._log('info', `Skipping Codex provider ${this._getDisplayName(provider.config)}: ${bucket} rate-limit cooldown is active until ${new Date(recoveryMs).toISOString()}`);
                continue;
            }

            if (!quotaStatus.limited) {
                allowed.push(provider);
                continue;
            }
            allowed.push(provider);
        }

        const finalStateFingerprint = getStateFingerprint();
        const filterTtlMs = getCodexQuotaFilterTtlMs(this.globalConfig, unavailableCount > 0);
        this._codexQuotaFilterMetrics.providersScanned += providers.length;
        this._codexQuotaFilterMetrics.unavailableProviders += unavailableCount;
        if (allowed.length === 0 && providers.length > 0 && limitedCount > 0) {
            if (updatedLastKnownPlan) {
                this._debouncedSave(providerType);
            }
            const error = createCodexPoolUnavailableError(filterReasons, selectionDiagnostics?.candidateGroupId || null, accountFilterReasons, poolRecovery());
            const message = error.message;
            if (selectionDiagnostics) {
                selectionDiagnostics.filterReasons = { ...selectionDiagnostics.filterReasons, ...filterReasons };
                selectionDiagnostics.unavailableProviderCount = countedAccounts.size;
            }
            this._codexPoolExhaustedSnapshots.set(snapshotKey, {
                exhausted: true,
                expiresAt: Date.now() + snapshotTtlMs,
                providerConfigRevision: this.providerConfigRevision,
                stateFingerprint: getStateFingerprint(),
                message,
                filterReasons: { ...filterReasons },
                accountFilterReasons,
                usageCacheVersion
            });
            const lock = this._codexPoolSnapshotLocks.get(snapshotKey);
            if (this.coordination?.setRuntimeSnapshot) {
                Promise.resolve(this.coordination.setRuntimeSnapshot(this._getCodexPoolSnapshotScope(providerType, bucket, providers), {
                    providerConfigRevision: this.providerConfigRevision,
                    stateFingerprint: getStateFingerprint(),
                    message,
                    filterReasons: { ...filterReasons },
                    accountFilterReasons,
                    exhausted: true,
                    ttlMs: snapshotTtlMs,
                    usageCacheVersion
                }, { ttlMs: snapshotTtlMs })).catch(() => {});
            }
            if (lock && this.coordination?.releaseRuntimeSnapshotLock) {
                Promise.resolve(this.coordination.releaseRuntimeSnapshotLock(lock.scope, lock.owner)).catch(() => {});
                this._codexPoolSnapshotLocks.delete(snapshotKey);
            }
            throw error;
        }

        this._codexQuotaFilterSnapshots.set(filterCacheKey, {
            allowedProviderUuids: allowed.map(provider => provider.config?.uuid || provider.uuid || ''),
            filterReasons: { ...filterReasons },
            unavailableCount,
            computedAt: now,
            expiresAt: now + filterTtlMs,
            stateFingerprint: finalStateFingerprint,
            usageCacheVersion,
            providerConfigRevision: this.providerConfigRevision,
            crossWorkerReuse: false
        });
        if (this.coordination?.setRuntimeSnapshot) {
            Promise.resolve(this.coordination.setRuntimeSnapshot(this._getCodexPoolSnapshotScope(providerType, bucket, providers), {
                providerConfigRevision: this.providerConfigRevision,
                stateFingerprint: finalStateFingerprint,
                allowedProviderUuids: allowed.map(provider => provider.config?.uuid || provider.uuid || ''),
                filterReasons: { ...filterReasons },
                unavailableCount,
                exhausted: false,
                ttlMs: filterTtlMs,
                usageCacheVersion
            }, { ttlMs: filterTtlMs })).catch(() => {});
        }
        this._log('debug', `Codex quota snapshot computed: providerType=${providerType} bucket=${bucket} providers=${providers.length} unavailable=${unavailableCount} ttlMs=${filterTtlMs}`);

        this._codexPoolExhaustedSnapshots.delete(snapshotKey);
        const lock = this._codexPoolSnapshotLocks.get(snapshotKey);
        if (lock && this.coordination?.deleteRuntimeSnapshot) {
            Promise.resolve(this.coordination.deleteRuntimeSnapshot(lock.scope)).catch(() => {});
        }
        if (lock && this.coordination?.releaseRuntimeSnapshotLock) {
            Promise.resolve(this.coordination.releaseRuntimeSnapshotLock(lock.scope, lock.owner)).catch(() => {});
            this._codexPoolSnapshotLocks.delete(snapshotKey);
        }

        if (updatedLastKnownPlan) {
            this._debouncedSave(providerType);
        }

        if (selectionDiagnostics) {
            selectionDiagnostics.filterReasons = {
                ...(selectionDiagnostics.filterReasons || {}),
                ...filterReasons
            };
        }

        return allowed;
    }

    _filterAntigravityProvidersByPlan(providerType, providers, selectionDiagnostics = null) {
        const startedAt = performance.now();
        try {
            return this._filterAntigravityProvidersByPlanUnmetered(providerType, providers, selectionDiagnostics);
        } finally {
            accumulateRoutingWait('selectionPlanFilterMs', performance.now() - startedAt);
        }
    }

    _filterAntigravityProvidersByPlanUnmetered(providerType, providers, selectionDiagnostics = null) {
        const usageCache = readFreshUsageCacheSync();
        if (this._antigravityPlanFilterCache.usageCache !== usageCache) {
            this._antigravityPlanFilterCache = { usageCache, byUuid: new Map() };
        }
        const planByUuid = this._antigravityPlanFilterCache.byUuid;
        const allowed = [];
        let freeCount = 0;
        let updatedLastKnownPlan = false;

        for (const provider of providers) {
            const uuid = provider.config?.uuid || provider.uuid;
            let planStatus = planByUuid.get(uuid);
            if (!planStatus) {
                planStatus = getAntigravityPlanStatusForProvider(providerType, uuid, usageCache, provider.config);
                planByUuid.set(uuid, planStatus);
            }
            if (planStatus.isFree) {
                freeCount += 1;
                this._log('info', `Skipping Antigravity provider ${this._getDisplayName(provider.config)}: plan ${planStatus.plan} is free`);
                continue;
            }
            if (
                planStatus.source === 'usage'
                && provider.config?.lastKnownAntigravityPlan !== planStatus.plan
            ) {
                provider.config.lastKnownAntigravityPlan = planStatus.plan;
                provider.config.lastKnownAntigravityPlanUpdatedAt = new Date().toISOString();
                updatedLastKnownPlan = true;
            }
            allowed.push(provider);
        }

        if (updatedLastKnownPlan) this._debouncedSave(providerType);
        if (selectionDiagnostics && freeCount > 0) {
            selectionDiagnostics.filterReasons = {
                ...(selectionDiagnostics.filterReasons || {}),
                plan_free: freeCount
            };
        }
        if (allowed.length === 0 && providers.length > 0 && freeCount > 0) {
            const error = new Error(`All Antigravity providers are on the free plan (plan_free=${freeCount})`);
            error.status = 503;
            error.statusCode = 503;
            error.code = 'PROVIDER_CREDENTIALS_UNAVAILABLE';
            error.filterReasons = { plan_free: freeCount };
            throw error;
        }
        return allowed;
    }

    _getAntigravityAvailabilityScope(providerType, canonicalModel, providers = [], options = {}) {
        const modelRevision = this._antigravityAvailabilityModelRevisions.get(canonicalModel) || 0;
        const fingerprint = providers
            .map(provider => provider.config?.uuid || provider.uuid || '')
            .sort()
            .join(',');
        const routingStrategy = String(options.routingStrategy || '').trim();
        const cacheKey = `${providerType}|${canonicalModel}|${this.providerConfigRevision}|${this._antigravityAvailabilityRevision}|${modelRevision}|${routingStrategy}|${fingerprint}`;
        const cached = this._antigravityAvailabilityScopeCache.get(cacheKey);
        if (cached) return cached;
        const candidateHash = fingerprint
            .split(',')
            .filter(Boolean)
            .map(uuid => this._getAntigravityCredentialHash(uuid))
            .sort()
            .join(',');
        const scope = `antigravity-availability:${providerType}:${canonicalModel}:${this.providerConfigRevision}:${this._antigravityAvailabilityRevision}:${modelRevision}:${routingStrategy}:${candidateHash}`;
        this._antigravityAvailabilityScopeCache.set(cacheKey, scope);
        if (this._antigravityAvailabilityScopeCache.size > ANTIGRAVITY_AVAILABILITY_SCOPE_CACHE_LIMIT) {
            const oldest = this._antigravityAvailabilityScopeCache.keys().next().value;
            this._antigravityAvailabilityScopeCache.delete(oldest);
        }
        return scope;
    }

    _getAntigravityCredentialHash(providerUuid) {
        const key = String(providerUuid || '');
        const cached = this._antigravityCredentialHashCache.get(key);
        if (cached) return cached;
        const hash = crypto.createHash('sha256')
            .update(`antigravity-credential:${key}`)
            .digest('hex')
            .slice(0, 16);
        this._antigravityCredentialHashCache.set(key, hash);
        return hash;
    }

    _getAntigravityAvailabilityTtl(snapshot) {
        if (snapshot?.exhausted === true) {
            const recoveryMs = Date.parse(snapshot.nearestRecoveryTime || '');
            const retryMs = Number.isFinite(recoveryMs) ? Math.max(1, recoveryMs - Date.now()) : 3000;
            return Math.min(30_000, retryMs);
        }
        return 1000;
    }

    _isAntigravityAvailabilitySnapshotValid(snapshot, now = Date.now()) {
        const expiry = Number(snapshot?.localExpiresAt || snapshot?.expiresAt);
        // A shared negative result may have been written by the prior version.
        // Recheck when any currently excluded candidate reaches its recovery.
        const recoveryAt = Date.parse(snapshot?.nearestRecoveryTime || '');
        if (Number.isFinite(recoveryAt) && recoveryAt <= now) return false;
        return Boolean(snapshot
            && snapshot.version === 1
            && snapshot.configRevision === this.providerConfigRevision
            && expiry > now
            && Array.isArray(snapshot.eligibleCredentialHashes)
            && Array.isArray(snapshot.coolingCredentialHashes));
    }

    _attachAntigravityLocalExpiry(snapshot) {
        if (!snapshot || !Number.isFinite(Number(snapshot.expiresAt))) return snapshot;
        const createdAt = Number(snapshot.createdAt) || Date.now();
        const sharedExpiry = Number(snapshot.expiresAt);
        const localTtlMs = Math.min(200, Math.max(1, sharedExpiry - createdAt));
        return {
            ...snapshot,
            localExpiresAt: Math.min(sharedExpiry, createdAt + localTtlMs)
        };
    }

    async _getOrRefreshAntigravityAvailability(scope, refresh) {
        const startedAt = performance.now();
        try {
            return await this._getOrRefreshAntigravityAvailabilityUnmetered(scope, refresh);
        } finally {
            accumulateRoutingWait('availabilityRefreshMs', performance.now() - startedAt);
        }
    }

    async _getOrRefreshAntigravityAvailabilityUnmetered(scope, refresh) {
        const now = Date.now();
        const local = this._antigravityAvailabilityLocal.get(scope);
        if (this._isAntigravityAvailabilitySnapshotValid(local, now)) {
            this._antigravityAvailabilityMetrics.cacheHits += 1;
            if (local.exhausted) this._antigravityAvailabilityMetrics.negativeCacheHits += 1;
            return local;
        }

        const existingFlight = this._antigravityAvailabilityFlights.get(scope);
        if (existingFlight) {
            this._antigravityAvailabilityMetrics.singleFlightHits += 1;
            return existingFlight;
        }

        const flight = (async () => {
            let owner = null;
            let shared = null;
            try {
                try {
                    shared = await this.coordination?.getRuntimeSnapshot?.(scope);
                } catch {
                    shared = null;
                }
                if (this._isAntigravityAvailabilitySnapshotValid(shared)) {
                    this._antigravityAvailabilityMetrics.cacheHits += 1;
                    if (shared.exhausted) this._antigravityAvailabilityMetrics.negativeCacheHits += 1;
                    const localShared = this._attachAntigravityLocalExpiry(shared);
                    this._antigravityAvailabilityLocal.set(scope, localShared);
                    return localShared;
                }

                try {
                    owner = await this.coordination?.acquireRuntimeSnapshotLock?.(scope, { ttlMs: 1500 });
                } catch {
                    owner = null;
                }
                if (!owner && this.coordination?.getRuntimeSnapshot) {
                    for (let attempt = 0; attempt < 5; attempt += 1) {
                        await new Promise(resolve => setTimeout(resolve, 10));
                        try {
                            shared = await this.coordination.getRuntimeSnapshot(scope);
                        } catch {
                            shared = null;
                        }
                        if (this._isAntigravityAvailabilitySnapshotValid(shared)) {
                            this._antigravityAvailabilityMetrics.cacheHits += 1;
                            if (shared.exhausted) this._antigravityAvailabilityMetrics.negativeCacheHits += 1;
                            const localShared = this._attachAntigravityLocalExpiry(shared);
                            this._antigravityAvailabilityLocal.set(scope, localShared);
                            return localShared;
                        }
                    }
                    // Another worker owns the refresh. Do not duplicate the
                    // expensive credential scan; let the caller proceed with
                    // the current provider set while the shared snapshot is
                    // being published.
                    const inProgress = this._attachAntigravityLocalExpiry({
                        version: 1,
                        providerType: MODEL_PROVIDER.ANTIGRAVITY,
                        model: 'unknown',
                        eligibleCredentialHashes: [],
                        coolingCredentialHashes: [],
                        unavailableCredentialCount: 0,
                        reason: 'refresh_in_progress',
                        refreshInProgress: true,
                        exhausted: false,
                        configRevision: this.providerConfigRevision,
                        createdAt: Date.now(),
                        expiresAt: Date.now() + 100,
                        ttlMs: 100
                    });
                    this._antigravityAvailabilityLocal.set(scope, inProgress);
                    return inProgress;
                }

                this._antigravityAvailabilityMetrics.cacheMisses += 1;
                const startedAt = performance.now();
                const snapshot = await refresh();
                const ttlMs = this._getAntigravityAvailabilityTtl(snapshot);
                const createdAt = Date.now();
                const enriched = {
                    version: 1,
                    ...snapshot,
                    configRevision: this.providerConfigRevision,
                    createdAt,
                    expiresAt: createdAt + ttlMs,
                    ttlMs
                };
                this._antigravityAvailabilityMetrics.providersScanned += Number(snapshot.providersScanned || 0);
                this._antigravityAvailabilityMetrics.refreshMs += performance.now() - startedAt;
                const localSnapshot = this._attachAntigravityLocalExpiry(enriched);
                this._antigravityAvailabilityLocal.set(scope, localSnapshot);
                try {
                    const sharedSnapshot = { ...enriched };
                    await this.coordination?.setRuntimeSnapshot?.(scope, sharedSnapshot, { ttlMs });
                } catch {
                    // Local filtering remains authoritative when Redis is unavailable.
                }
                return localSnapshot;
            } finally {
                if (owner) {
                    try {
                        await this.coordination?.releaseRuntimeSnapshotLock?.(scope, owner);
                    } catch {
                        // Lock expiry remains the fallback when release cannot reach Redis.
                    }
                }
            }
        })();
        this._antigravityAvailabilityFlights.set(scope, flight);
        try {
            return await flight;
        } finally {
            this._antigravityAvailabilityFlights.delete(scope);
        }
    }

    getAntigravityAvailabilityMetrics() {
        const metrics = this._antigravityAvailabilityMetrics;
        const calls = metrics.cacheHits + metrics.cacheMisses;
        return {
            ...metrics,
            cacheHitRatio: calls > 0 ? metrics.cacheHits / calls : 0,
            negativeCacheHitRatio: calls > 0 ? metrics.negativeCacheHits / calls : 0,
            singleFlightHitRatio: calls > 0 ? metrics.singleFlightHits / calls : 0,
            activeSnapshots: [...this._antigravityAvailabilityLocal.values()]
                .filter(snapshot => this._isAntigravityAvailabilitySnapshotValid(snapshot)).length
        };
    }

    getAntigravityRoutingMetrics() {
        return { ...this._antigravityRoutingMetrics };
    }

    recordAntigravityRoutingEvent(field) {
        if (!Object.prototype.hasOwnProperty.call(this._antigravityRoutingMetrics, field)) return false;
        this._antigravityRoutingMetrics[field] += 1;
        return true;
    }

    invalidateAntigravityAvailability(canonicalModel = null, options = {}) {
        const minIntervalMs = Math.max(0, Number(options.minIntervalMs) || 0);
        const now = Date.now();
        if (canonicalModel) {
            const model = normalizeAntigravityQuotaModel(canonicalModel);
            if (minIntervalMs > 0) {
                const last = this._antigravityAvailabilityLastInvalidateAt.get(model) || 0;
                if (now - last < minIntervalMs) return 0;
            }
            const prefix = `antigravity-availability:${MODEL_PROVIDER.ANTIGRAVITY}:${model}:`;
            let count = 0;
            for (const key of this._antigravityAvailabilityLocal.keys()) {
                if (!key.startsWith(prefix)) continue;
                this._antigravityAvailabilityLocal.delete(key);
                count += 1;
            }
            this._antigravityAvailabilityModelRevisions.set(
                model,
                (this._antigravityAvailabilityModelRevisions.get(model) || 0) + 1
            );
            this._antigravityAvailabilityLastInvalidateAt.set(model, now);
            this._antigravityAvailabilityMetrics.invalidations += count;
            return count;
        }
        const prefix = `antigravity-availability:${MODEL_PROVIDER.ANTIGRAVITY}:`;
        let count = 0;
        for (const key of this._antigravityAvailabilityLocal.keys()) {
            if (!key.startsWith(prefix)) continue;
            this._antigravityAvailabilityLocal.delete(key);
            count += 1;
        }
        this._antigravityAvailabilityRevision += 1;
        this._antigravityAvailabilityModelRevisions.clear();
        this._antigravityAvailabilityLastInvalidateAt.clear();
        this._antigravityAvailabilityScopeCache.clear();
        this._antigravityAvailabilityMetrics.invalidations += count;
        return count;
    }

    /**
     * Records the model list an Antigravity credential actually advertises
     * upstream. Without this write-back `getAntigravityAvailableModels` sees an
     * empty set in production and the intersection filter silently degrades to
     * the hand-maintained static chain.
     */
    async _probeAntigravityAvailableModels(providerType, providerStatus) {
        if (!isAntigravityProviderType(providerType)) return false;
        const config = providerStatus?.config;
        if (!config || config.isArchived || config.isDisabled) return false;

        try {
            const tempConfig = {
                ...this.globalConfig,
                ...config,
                MODEL_PROVIDER: providerType
            };
            delete tempConfig.providerPools;
            const serviceAdapter = this.serviceAdapterFactory(tempConfig);
            const service = serviceAdapter?.antigravityApiService;
            if (!service?.fetchAvailableModels) return false;

            await service._ensureInitialized();
            await service.fetchAvailableModels();
            return true;
        } catch (error) {
            this._log('warn', `Antigravity model probe failed for ${this._getDisplayName(config)}: ${error.message}`);
            return false;
        }
    }

    recordAntigravityAvailableModels(providerType, providerUuid, models) {
        if (!isAntigravityProviderType(providerType) || !providerUuid) return false;
        const provider = this._findProvider(providerType, providerUuid);
        if (!provider) return false;
        const normalized = [...new Set(
            (Array.isArray(models) ? models : [])
                .map(model => String(model || '').trim())
                .filter(Boolean)
        )];
        if (normalized.length === 0) return false;
        const existing = Array.isArray(provider.config.availableModels) ? provider.config.availableModels : [];
        if (existing.length === normalized.length && existing.every((model, index) => model === normalized[index])) {
            return false;
        }
        provider.config.availableModels = normalized;
        this.invalidateAntigravityAvailability();
        this._log('info', `Recorded ${normalized.length} probed Antigravity models for ${this._getDisplayName(provider.config)}`);
        return true;
    }

    _getAntigravityVerifiedModels(providerType) {
        const models = getAntigravityAvailableModels(this.providerStatus?.[providerType] || []);
        if (models.length === 0 && isAntigravityProviderType(providerType)) {
            this._antigravityRoutingMetrics.availableModelsUnknown += 1;
            const now = Date.now();
            if (now - this._antigravityAvailableModelsWarnedAt > 60_000) {
                this._antigravityAvailableModelsWarnedAt = now;
                this._log('warn', `No probed model list is known for ${providerType}; the elastic chain is falling back to the static model order`);
            }
        }
        return models;
    }

    _getAntigravityModelNotFoundScope(providerType) {
        return `antigravity-model-not-found:${providerType}:${this.providerConfigRevision}`;
    }

    _getAntigravityModelNotFoundKey(providerType, canonicalModel) {
        return `${providerType}:${this.providerConfigRevision}:${canonicalModel}`;
    }

    isAntigravityModelNotFound(providerType, model) {
        const canonicalModel = normalizeAntigravityQuotaModel(model);
        if (!canonicalModel) return false;
        const key = this._getAntigravityModelNotFoundKey(providerType, canonicalModel);
        const expiresAt = Number(this._antigravityModelNotFound.get(key));
        if (!Number.isFinite(expiresAt)) return false;
        if (expiresAt <= Date.now()) {
            this._antigravityModelNotFound.delete(key);
            return false;
        }
        return true;
    }

    markAntigravityModelNotFound(providerType, model, errorMessage = null) {
        if (!isAntigravityProviderType(providerType)) return false;
        const canonicalModel = normalizeAntigravityQuotaModel(model);
        if (!canonicalModel) return false;
        const alreadyKnown = this.isAntigravityModelNotFound(providerType, canonicalModel);
        this._antigravityModelNotFound.set(
            this._getAntigravityModelNotFoundKey(providerType, canonicalModel),
            Date.now() + ANTIGRAVITY_MODEL_NOT_FOUND_TTL_MS
        );
        this._antigravityRoutingMetrics.modelNotFoundMarked += 1;
        if (!alreadyKnown) {
            this._log('warn', `Antigravity model ${canonicalModel} does not exist upstream; excluding it from routing for ${ANTIGRAVITY_MODEL_NOT_FOUND_TTL_MS / 60000} minutes (${errorMessage || 'not found'})`);
            this.invalidateAntigravityAvailability(canonicalModel);
        }
        this._publishAntigravityModelNotFound(providerType);
        return true;
    }

    clearAntigravityModelNotFound() {
        const count = this._antigravityModelNotFound.size;
        this._antigravityModelNotFound.clear();
        this._antigravityModelNotFoundSync.fetchedAt = 0;
        return count;
    }

    getAntigravityModelNotFoundModels(providerType) {
        const now = Date.now();
        const prefix = `${providerType}:${this.providerConfigRevision}:`;
        const models = [];
        for (const [key, expiresAt] of this._antigravityModelNotFound) {
            if (!key.startsWith(prefix)) continue;
            if (Number(expiresAt) <= now) {
                this._antigravityModelNotFound.delete(key);
                continue;
            }
            models.push(key.slice(prefix.length));
        }
        return models;
    }

    _publishAntigravityModelNotFound(providerType) {
        if (typeof this.coordination?.setModelNegativeCache !== 'function') return;
        const models = {};
        for (const model of this.getAntigravityModelNotFoundModels(providerType)) {
            models[model] = Number(this._antigravityModelNotFound.get(
                this._getAntigravityModelNotFoundKey(providerType, model)
            ));
        }
        Promise.resolve(this.coordination.setModelNegativeCache(
            this._getAntigravityModelNotFoundScope(providerType),
            { version: 1, models },
            { ttlMs: ANTIGRAVITY_MODEL_NOT_FOUND_TTL_MS }
        )).catch(error => this._log('warn', `Failed to publish Antigravity model-not-found cache: ${error.message}`));
    }

    /**
     * Pulls the shared model-not-found set so a worker that has never seen the
     * 404 itself still skips the model. Rate limited so the routing path costs
     * at most one Redis read per interval instead of one per request.
     */
    async _hydrateAntigravityModelNotFound(providerType) {
        if (!isAntigravityProviderType(providerType)) return;
        if (typeof this.coordination?.getModelNegativeCache !== 'function') return;
        const sync = this._antigravityModelNotFoundSync;
        if (sync.promise) {
            await sync.promise;
            return;
        }
        if (Date.now() - sync.fetchedAt < ANTIGRAVITY_MODEL_NOT_FOUND_SYNC_INTERVAL_MS) return;
        sync.promise = (async () => {
            try {
                const shared = await this.coordination.getModelNegativeCache(
                    this._getAntigravityModelNotFoundScope(providerType)
                );
                const models = shared?.models;
                if (!models || typeof models !== 'object') return;
                const now = Date.now();
                for (const [model, expiresAt] of Object.entries(models)) {
                    const canonicalModel = normalizeAntigravityQuotaModel(model);
                    const numericExpiry = Number(expiresAt);
                    if (!canonicalModel || !Number.isFinite(numericExpiry) || numericExpiry <= now) continue;
                    const key = this._getAntigravityModelNotFoundKey(providerType, canonicalModel);
                    const localExpiry = Number(this._antigravityModelNotFound.get(key)) || 0;
                    if (numericExpiry > localExpiry) this._antigravityModelNotFound.set(key, numericExpiry);
                }
            } catch (error) {
                this._log('warn', `Failed to hydrate Antigravity model-not-found cache: ${error.message}`);
            } finally {
                sync.fetchedAt = Date.now();
                sync.promise = null;
            }
        })();
        await sync.promise;
    }

    _excludeAntigravityModelsNotFound(providerType, models) {
        if (!isAntigravityProviderType(providerType)) return models;
        return models.filter(model => {
            if (!this.isAntigravityModelNotFound(providerType, model)) return true;
            this._antigravityRoutingMetrics.skippedByNegativeCache += 1;
            return false;
        });
    }

    _createAntigravityModelNotFoundError(requestedModel) {
        const canonicalModel = normalizeAntigravityQuotaModel(requestedModel);
        this._antigravityRoutingMetrics.modelNotFoundFastFails += 1;
        return createGeminiRoutingError(
            `Antigravity model ${canonicalModel} does not exist upstream`,
            'MODEL_NOT_FOUND',
            404,
            { quotaScope: 'model', quotaKey: canonicalModel }
        );
    }

    async _filterAntigravityProvidersByQuota(providerType, providers, requestedModel = null, selectionDiagnostics = null, options = {}) {
        if (!requestedModel) return providers;

        const canonicalModel = normalizeAntigravityQuotaModel(requestedModel);
        const scope = this._getAntigravityAvailabilityScope(providerType, canonicalModel, providers, options);
        const providerByHash = new Map(providers.map(provider => {
            const uuid = provider.config?.uuid || provider.uuid || '';
            return [this._getAntigravityCredentialHash(uuid), provider];
        }));
        const snapshot = await this._getOrRefreshAntigravityAvailability(scope, async () => {
            const now = Date.now();
            const allowed = [];
            const coolingCredentialHashes = [];
            const filterReasons = {};
            const recoveryTimes = [];
            let updated = false;
            const recordReason = reason => {
                filterReasons[reason] = (filterReasons[reason] || 0) + 1;
            };

            for (const provider of providers) {
                const config = provider.config || {};
                const quotaHealth = config.antigravityQuotaHealth || { families: {}, models: {} };
                quotaHealth.families = quotaHealth.families || {};
                quotaHealth.models = quotaHealth.models || {};
                config.antigravityQuotaHealth = quotaHealth;
                for (const [family, familyState] of Object.entries(quotaHealth.families)) {
                    if (familyState?.source === 'usage_cache') {
                        delete quotaHealth.families[family];
                        updated = true;
                    }
                }
                const uuid = provider.config?.uuid || provider.uuid || '';
                const credentialHash = this._getAntigravityCredentialHash(uuid);
                const modelState = getActiveAntigravityQuotaState(quotaHealth.models[canonicalModel], now);
                if (modelState) {
                    coolingCredentialHashes.push(credentialHash);
                    recordReason('model_cooldown');
                    const recoveryMs = Date.parse(modelState.scheduledRecoveryTime || '');
                    if (Number.isFinite(recoveryMs) && recoveryMs > now) recoveryTimes.push(recoveryMs);
                    continue;
                }
                if (quotaHealth.models[canonicalModel] && !quotaHealth.models[canonicalModel].recoversVersion) {
                    delete quotaHealth.models[canonicalModel];
                    updated = true;
                }
                allowed.push(provider);
            }
            this.coordination?.updateGeminiSchedulingGauge?.(canonicalModel, {
                schedulable: allowed.length,
                cooling: Number(filterReasons.model_cooldown || 0),
                quotaUnknown: 0
            });
            if (updated) this._debouncedSave(providerType);
            const nearestRecoveryTime = recoveryTimes.length > 0
                ? new Date(Math.min(...recoveryTimes)).toISOString()
                : null;
            return {
                providerType,
                model: canonicalModel,
                eligibleCredentialHashes: allowed.map(provider => this._getAntigravityCredentialHash(provider.config?.uuid || provider.uuid || '')),
                coolingCredentialHashes,
                unavailableCredentialCount: coolingCredentialHashes.length,
                nearestRecoveryTime,
                reason: allowed.length === 0 ? 'all_credentials_unavailable' : 'partial_cooldown',
                exhausted: allowed.length === 0 && coolingCredentialHashes.length > 0,
                filterReasons,
                providersScanned: providers.length
            };
        });

        if (selectionDiagnostics && snapshot.filterReasons && Object.keys(snapshot.filterReasons).length > 0) {
            selectionDiagnostics.filterReasons = {
                ...(selectionDiagnostics.filterReasons || {}),
                ...snapshot.filterReasons
            };
            if (snapshot.nearestRecoveryTime) selectionDiagnostics.nextModelRecoveryTime = snapshot.nearestRecoveryTime;
        }
        if (options.captureSourceAvailability === true) {
            this._pinAntigravitySourceAvailability({
                snapshot,
                model: canonicalModel,
                planFreeSkipped: options.sourcePlanFreeSkipped
                    ?? selectionDiagnostics?.filterReasons?.plan_free
                    ?? options.selectionDiagnostics?.filterReasons?.plan_free
            });
        }
        if (snapshot.exhausted === true) {
            this._antigravityAvailabilityMetrics.allModelsUnavailable += 1;
            this._antigravityRoutingMetrics.skippedByNegativeCache += 1;
            const error = new Error(`All Antigravity providers are cooling down for model ${canonicalModel}`);
            error.status = 429;
            error.code = 429;
            error.quotaScope = 'model';
            error.quotaKey = canonicalModel;
            error.filterReasons = { ...(snapshot.filterReasons || {}) };
            if (snapshot.nearestRecoveryTime) error.nextRecoveryTime = snapshot.nearestRecoveryTime;
            throw error;
        }
        if (snapshot.refreshInProgress === true) return [];
        return providers.filter(provider => providerByHash.has(this._getAntigravityCredentialHash(provider.config?.uuid || provider.uuid || ''))
            && snapshot.eligibleCredentialHashes.includes(this._getAntigravityCredentialHash(provider.config?.uuid || provider.uuid || '')));
    }

    _getAntigravityElasticRoutingConfig() {
        const configured = this.globalConfig?.antigravityElasticRouting || {};
        const configuredFallbacks = Array.isArray(configured.fallbackModels)
            ? configured.fallbackModels.map(model => String(model || '').trim()).filter(Boolean)
            : ANTIGRAVITY_ELASTIC_DEFAULTS.fallbackModels;
        return {
            enabled: configured.enabled !== false,
            maxQueueWaitMs: positiveInteger(configured.maxQueueWaitMs, ANTIGRAVITY_ELASTIC_DEFAULTS.maxQueueWaitMs),
            preferOriginalWaitMs: positiveInteger(configured.preferOriginalWaitMs, ANTIGRAVITY_ELASTIC_DEFAULTS.preferOriginalWaitMs, { allowZero: true }),
            fallbackModels: configuredFallbacks,
            globalQueueLimit: positiveInteger(configured.globalQueueLimit, ANTIGRAVITY_ELASTIC_DEFAULTS.globalQueueLimit),
            perKeyModelQueueLimit: positiveInteger(configured.perKeyModelQueueLimit, ANTIGRAVITY_ELASTIC_DEFAULTS.perKeyModelQueueLimit),
            globalQueuedBytesLimit: positiveInteger(configured.globalQueuedBytesLimit, ANTIGRAVITY_ELASTIC_DEFAULTS.globalQueuedBytesLimit),
            recoveryJitterMinMs: positiveInteger(configured.recoveryJitterMinMs, ANTIGRAVITY_ELASTIC_DEFAULTS.recoveryJitterMinMs, { allowZero: true }),
            recoveryJitterMaxMs: positiveInteger(configured.recoveryJitterMaxMs, ANTIGRAVITY_ELASTIC_DEFAULTS.recoveryJitterMaxMs, { allowZero: true })
        };
    }

    _isAntigravityElasticRoutingEligible(providerType, requestedModel) {
        const canonicalModel = normalizeAntigravityQuotaModel(requestedModel);
        return this._getAntigravityElasticRoutingConfig().enabled
            && isAntigravityProviderType(providerType)
            && Object.prototype.hasOwnProperty.call(ANTIGRAVITY_ELASTIC_MODEL_FALLBACKS, canonicalModel);
    }

    getCodexQuotaFilterMetrics() {
        const calls = Number(this._codexQuotaFilterMetrics?.calls || 0);
        const cacheHits = Number(this._codexQuotaFilterMetrics?.cacheHits || 0);
        const snapshots = [...this._codexQuotaFilterSnapshots.values()];
        const now = Date.now();
        const snapshotAgeMs = snapshots.length > 0
            ? Math.max(0, now - Math.max(...snapshots.map(snapshot => Number(snapshot.computedAt) || now)))
            : 0;
        return {
            ...this._codexQuotaFilterMetrics,
            cacheHitRatio: calls > 0 ? cacheHits / calls : 0,
            activeSnapshots: this._codexQuotaFilterSnapshots.size,
            snapshotAgeMs,
            codexQuotaFilterCalls: calls,
            codexQuotaFilterCacheHits: cacheHits,
            codexQuotaFilterCacheMisses: Number(this._codexQuotaFilterMetrics?.cacheMisses || 0),
            codexQuotaProvidersScanned: Number(this._codexQuotaFilterMetrics?.providersScanned || 0),
            codexQuotaUnavailableProviders: Number(this._codexQuotaFilterMetrics?.unavailableProviders || 0),
            codexQuotaSnapshotAgeMs: snapshotAgeMs,
            codexQuotaCrossWorkerReuse: Number(this._codexQuotaFilterMetrics?.crossWorkerReuse || 0)
        };
    }

    async _selectGeminiWithModelFallback(providerType, requestedModel, options, select) {
        await this._hydrateAntigravityModelNotFound(providerType);
        const availableModels = this._getAntigravityVerifiedModels(providerType);
        const models = this._excludeAntigravityModelsNotFound(providerType, [
            requestedModel,
            ...getAntigravityElasticFallbackModels(
                requestedModel,
                getConfiguredGeminiFallbackModels(this.globalConfig),
                availableModels
            )
        ]);
        if (models.length === 0) throw this._createAntigravityModelNotFoundError(requestedModel);
        let lastError = null;
        for (let index = 0; index < models.length; index += 1) {
            const model = models[index];
            try {
                const selectedConfig = await select(model);
                if (!selectedConfig) continue;
                const isFallback = index > 0;
                return {
                    config: selectedConfig,
                    actualProviderType: providerType,
                    actualModel: model,
                    isFallback,
                    modelFallbackReason: isFallback ? 'SOURCE_MODEL_UNAVAILABLE' : null,
                    fallbackAttemptCount: index
                };
            } catch (error) {
                lastError = error;
                if (error?.status !== 429 && error?.code !== 429) throw error;
            }
        }
        if (lastError) throw lastError;
        return null;
    }

    getGeminiElasticQueueSnapshot() {
        return {
            waiting: this._geminiElasticQueue.waiting,
            queuedBytes: this._geminiElasticQueue.queuedBytes,
            perKeyModel: Object.fromEntries(this._geminiElasticQueue.perKeyModel)
        };
    }

    // Only Antigravity requests queue here, yet every releaseSlot call used to
    // wake all of them. Codex traffic dominates release volume, so unscoped
    // wakes made each Codex completion re-run the whole Gemini selection loop
    // for every waiter.
    _notifyGeminiElasticWaiters(providerType = null) {
        for (const waiter of [...this._geminiElasticQueue.waiters]) {
            if (providerType && waiter.providerType && waiter.providerType !== providerType) continue;
            waiter.wake();
        }
    }

    async _acquireGeminiElasticQueueEntry(requestedModel, options, config) {
        const queueKey = `${String(options.queueKey || 'anonymous')}:${requestedModel}`;
        const bytes = Math.max(0, Number(options.queueRequestBytes) || 0);

        if (this.coordination) {
            if (typeof this.coordination.acquireGeminiQueueSlot !== 'function') {
                throw createGeminiRoutingError('Gemini queue coordination is unavailable', 'COORDINATION_UNAVAILABLE', 503);
            }
            let entry;
            try {
                entry = await this.coordination.acquireGeminiQueueSlot({
                    queueKey,
                    bytes,
                    ttlMs: config.maxQueueWaitMs + 5000,
                    globalLimit: config.globalQueueLimit,
                    perKeyLimit: config.perKeyModelQueueLimit,
                    byteLimit: config.globalQueuedBytesLimit
                });
            } catch (cause) {
                const error = createGeminiRoutingError(
                    'Gemini queue coordination is unavailable',
                    'COORDINATION_UNAVAILABLE',
                    503
                );
                error.cause = cause;
                throw error;
            }
            if (!entry) {
                throw createGeminiRoutingError('Gemini elastic queue capacity exceeded', 'QUEUE_CAPACITY_EXCEEDED', 429);
            }
            return entry;
        }

        const currentForKey = this._geminiElasticQueue.perKeyModel.get(queueKey) || 0;
        if (
            this._geminiElasticQueue.waiting >= config.globalQueueLimit
            || currentForKey >= config.perKeyModelQueueLimit
            || this._geminiElasticQueue.queuedBytes + bytes > config.globalQueuedBytesLimit
        ) {
            throw createGeminiRoutingError('Gemini elastic queue capacity exceeded', 'QUEUE_CAPACITY_EXCEEDED', 429);
        }
        this._geminiElasticQueue.waiting += 1;
        this._geminiElasticQueue.queuedBytes += bytes;
        this._geminiElasticQueue.perKeyModel.set(queueKey, currentForKey + 1);
        return { local: true, queueKey, bytes };
    }

    async _releaseGeminiElasticQueueEntry(entry) {
        if (!entry) return;
        if (!entry.local) {
            await this.coordination?.releaseGeminiQueueSlot?.(entry.leaseId).catch(error => {
                this._log('warn', `[Coordination] Gemini queue slot release deferred to TTL: ${error.message}`);
            });
            return;
        }
        const currentForKey = this._geminiElasticQueue.perKeyModel.get(entry.queueKey) || 0;
        if (currentForKey <= 1) this._geminiElasticQueue.perKeyModel.delete(entry.queueKey);
        else this._geminiElasticQueue.perKeyModel.set(entry.queueKey, currentForKey - 1);
        this._geminiElasticQueue.waiting = Math.max(0, this._geminiElasticQueue.waiting - 1);
        this._geminiElasticQueue.queuedBytes = Math.max(0, this._geminiElasticQueue.queuedBytes - entry.bytes);
    }

    _waitForGeminiElasticWake({ timeoutMs, abortSignal, providerType = null }) {
        if (abortSignal?.aborted) {
            return Promise.reject(createGeminiRoutingError('Client aborted while queued', 'CLIENT_ABORTED', 499));
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const waiter = { providerType, wake: () => finish(resolve) };
            const onAbort = () => finish(() => reject(createGeminiRoutingError('Client aborted while queued', 'CLIENT_ABORTED', 499)));
            const cleanup = () => {
                clearTimeout(timer);
                this._geminiElasticQueue.waiters.delete(waiter);
                abortSignal?.removeEventListener?.('abort', onAbort);
            };
            const finish = callback => {
                if (settled) return;
                settled = true;
                cleanup();
                callback();
            };
            const timer = setTimeout(waiter.wake, Math.max(1, timeoutMs));
            timer.unref?.();
            this._geminiElasticQueue.waiters.add(waiter);
            abortSignal?.addEventListener?.('abort', onAbort, { once: true });
        });
    }

    async _waitForGeminiElasticWakeTracked(args) {
        const startedAt = performance.now();
        try {
            return await this._waitForGeminiElasticWake(args);
        } finally {
            accumulateRoutingWait('elasticQueueWaitMs', performance.now() - startedAt);
        }
    }

    _getRecoveryTimeFromError(error) {
        const value = Date.parse(error?.nextRecoveryTime || error?.retryAfter || '');
        return Number.isFinite(value) ? value : null;
    }

    _pinAntigravitySourceAvailability({ snapshot = null, model = null, planFreeSkipped = 0, fallbackReason = null } = {}) {
        const store = requestContext.getStore();
        if (!store || typeof store !== 'object') return null;
        if (!store.antigravityRouting || typeof store.antigravityRouting !== 'object') {
            store.antigravityRouting = {};
        }
        const routing = store.antigravityRouting;
        if (routing.sourceAvailability?.model) {
            if (fallbackReason && !routing.sourceAvailability.fallbackReason) {
                routing.sourceAvailability.fallbackReason = fallbackReason;
            }
            return routing.sourceAvailability;
        }
        const pinnedModel = String(model || snapshot?.model || '').trim();
        if (!pinnedModel) return null;
        routing.sourceAvailability = {
            model: pinnedModel,
            schedulableCount: Math.max(0, Number(snapshot?.providersScanned ?? snapshot?.schedulableCount) || 0),
            coolingCount: Math.max(0, Number(snapshot?.unavailableCredentialCount ?? snapshot?.coolingCount ?? snapshot?.coolingCredentialHashes?.length) || 0),
            eligibleCount: Math.max(0, Number(snapshot?.eligibleCount ?? snapshot?.eligibleCredentialHashes?.length) || 0),
            planFreeSkipped: Math.max(0, Number(planFreeSkipped) || 0),
            exhausted: snapshot?.exhausted === true,
            fallbackReason: fallbackReason || null
        };
        return routing.sourceAvailability;
    }

    _setAntigravitySourceFallbackReason(reason) {
        const snapshot = requestContext.getStore()?.antigravityRouting?.sourceAvailability;
        if (!snapshot || snapshot.fallbackReason || !reason) return snapshot || null;
        snapshot.fallbackReason = reason;
        return snapshot;
    }

    _resolveAntigravitySourceFallbackReason({ originalWaitMs = 0, error = null } = {}) {
        const snapshot = requestContext.getStore()?.antigravityRouting?.sourceAvailability;
        if (snapshot?.exhausted === true) return 'ALL_CREDENTIALS_COOLING';
        if (Number(originalWaitMs) > 0 && snapshot && snapshot.exhausted !== true) return 'PREFER_ORIGINAL_WAIT_EXPIRED';
        if (error?.code === 'MODEL_NOT_FOUND' || Number(error?.status) === 404) return 'MODEL_NOT_FOUND';
        return 'SOURCE_MODEL_UNAVAILABLE';
    }

    async _tryAntigravityElasticModel(providerType, model, options) {
        accumulateRoutingWait('elasticAttemptCount', 1);
        try {
            const config = await this.acquireSlot(providerType, model, {
                ...options,
                skipCredentialQueue: true
            });
            return { config, error: null };
        } catch (error) {
            if (error?.code === 'PROVIDER_CONCURRENCY_EXHAUSTED' && this.coordination
                && (this.providerStatus[providerType] || []).some(provider =>
                    !provider.config.isArchived && !provider.config.isDisabled && Number(provider.config.queueLimit) > 0)) {
                // Credential capacity is shared by all models: reserve its bounded queue,
                // rather than adding another waiter to the model-recovery/fallback queue.
                const config = await this.acquireSlot(providerType, model, {
                    ...options,
                    skipCredentialQueue: false,
                    queueTimeout: this._getAntigravityElasticRoutingConfig().maxQueueWaitMs
                });
                return { config, error: null };
            }
            if (error?.status === 429 || error?.code === 429) return { config: null, error };
            throw error;
        }
    }

    _createAntigravityAllModelsUnavailableError(requestedModel, errors = []) {
        const recoveryTimes = errors
            .map(error => error?.nextRecoveryTime || error?.retryAfter)
            .map(value => Date.parse(value || ''))
            .filter(value => Number.isFinite(value) && value > Date.now());
        const nextRecoveryTime = recoveryTimes.length > 0
            ? new Date(Math.min(...recoveryTimes)).toISOString()
            : null;
        const error = createGeminiRoutingError(
            `All Antigravity models are unavailable for ${normalizeAntigravityQuotaModel(requestedModel)}`,
            'ALL_MODELS_UNAVAILABLE',
            429,
            {
                quotaScope: 'model',
                quotaKey: normalizeAntigravityQuotaModel(requestedModel),
                nextRecoveryTime,
                retryAfter: nextRecoveryTime
            }
        );
        this._antigravityAvailabilityMetrics.allModelsUnavailable += 1;
        this._antigravityRoutingMetrics.allModelsUnavailable += 1;
        this._antigravityRoutingMetrics.retrySuppressed += 1;
        return error;
    }

    _shouldFastFailAntigravityModels(errors, models) {
        if (!Array.isArray(errors) || errors.length !== models.length || errors.length === 0) return false;
        if (!errors.every(error => error?.quotaScope === 'model')) return false;
        const recoveryTimes = errors.map(error => this._getRecoveryTimeFromError(error));
        if (recoveryTimes.some(value => Number.isFinite(value) && value <= Date.now())) return false;
        const futureRecoveries = recoveryTimes.filter(value => Number.isFinite(value) && value > Date.now());
        const nearestRecoveryMs = futureRecoveries.length > 0
            ? Math.min(...futureRecoveries) - Date.now()
            : null;
        return nearestRecoveryMs === null || nearestRecoveryMs > 2000;
    }

    _isAntigravityModelStillCooling(error, now = Date.now()) {
        if (error?.quotaScope !== 'model') return false;
        const recovery = this._getRecoveryTimeFromError(error);
        return Number.isFinite(recovery) && recovery > now;
    }

    _shouldFallForwardFromAntigravitySource(error, sourceModelUsable) {
        if (!sourceModelUsable) return true;
        if (error?.code === 'MODEL_NOT_FOUND' || Number(error?.status) === 404) return true;
        const status = Number(error?.status);
        const code = error?.code;
        const isUnavailable = status === 429 || code === 429 || code === 'ALL_MODELS_UNAVAILABLE';
        return isUnavailable && error?.quotaScope === 'model';
    }

    _shouldWaitOnlyForModelRecovery(errors) {
        return Array.isArray(errors)
            && errors.length > 0
            && errors.every(error => error?.quotaScope === 'model');
    }

    async _acquireAntigravityElasticSlot(providerType, requestedModel, options = {}) {
        const policy = this._getAntigravityElasticRoutingConfig();
        const canonicalRequestedModel = normalizeAntigravityQuotaModel(requestedModel);
        const requestStore = requestContext.getStore();
        const requestRouting = requestStore.antigravityRouting || {
            attemptedModels: [],
            passAttemptedModels: [],
            skippedNotFoundModels: [],
            modelErrors: {},
            negativeCacheVersion: this._antigravityAvailabilityRevision,
            sourceModelCooldownMs: null
        };
        requestRouting.passAttemptedModels = Array.isArray(requestRouting.passAttemptedModels)
            ? requestRouting.passAttemptedModels
            : [];
        requestRouting.skippedNotFoundModels = Array.isArray(requestRouting.skippedNotFoundModels)
            ? requestRouting.skippedNotFoundModels
            : [];
        requestRouting.modelErrors = requestRouting.modelErrors && typeof requestRouting.modelErrors === 'object'
            ? requestRouting.modelErrors
            : {};
        requestStore.antigravityRouting = requestRouting;
        const configuredFallbacks = Array.isArray(policy.fallbackModels) ? policy.fallbackModels : [];
        const availableModels = this._getAntigravityVerifiedModels(providerType);
        await this._hydrateAntigravityModelNotFound(providerType);
        const models = this._excludeAntigravityModelsNotFound(
            providerType,
            [requestedModel, ...getAntigravityElasticFallbackModels(requestedModel, configuredFallbacks, availableModels)]
        );
        if (models.length === 0) {
            this._pinAntigravitySourceAvailability({
                model: requestedModel,
                snapshot: { exhausted: false, providersScanned: 0, unavailableCredentialCount: 0, eligibleCredentialHashes: [] },
                fallbackReason: 'MODEL_NOT_FOUND'
            });
            throw this._createAntigravityModelNotFoundError(requestedModel);
        }
        // The requested model itself may be the one upstream does not host, in
        // which case every surviving entry is a fallback and must be attempted.
        const sourceModelUsable = models[0] === requestedModel;
        if (!sourceModelUsable) {
            this._pinAntigravitySourceAvailability({
                model: requestedModel,
                snapshot: { exhausted: false, providersScanned: 0, unavailableCredentialCount: 0, eligibleCredentialHashes: [] },
                fallbackReason: 'MODEL_NOT_FOUND'
            });
        }
        const startedAt = Date.now();
        const deadline = startedAt + policy.maxQueueWaitMs;
        let queueEntry = null;
        let queueStartedAt = null;
        let latestErrors = [];
        let originalWaitMs = 0;
        let sourceAttempt = { config: null, error: null };
        let passOptions = {
            ...options,
            captureSourceAvailability: false,
            antigravityBaseCandidates: this._getAntigravityBaseCandidates(providerType, options)
        };
        const queueTimeout = () => {
            this._antigravityRoutingMetrics.queueTimeouts += 1;
            const recoveries = latestErrors.map(error => this._getRecoveryTimeFromError(error)).filter(time => Number.isFinite(time) && time > Date.now());
            const nextRecoveryTime = recoveries.length ? new Date(Math.min(...recoveries)).toISOString() : null;
            return createGeminiRoutingError(`Gemini model queue wait timed out after ${policy.maxQueueWaitMs}ms`, 'QUEUE_WAIT_TIMEOUT', 429,
                { quotaScope: 'model', quotaKey: canonicalRequestedModel, terminalProviderQueue: true, nextRecoveryTime, retryAfter: nextRecoveryTime });
        };
        const guardedTry = async (model, attemptOptions) => {
            if (queueEntry && Date.now() >= deadline) throw queueTimeout();
            const attempt = await this._tryAntigravityElasticModel(providerType, model, attemptOptions);
            if (queueEntry && Date.now() >= deadline) {
                if (attempt.config) {
                    try {
                        if (this.coordination) await this.releaseAccountSlot(providerType, attempt.config.uuid);
                        else {
                            const owner = this.localAcquisitionOwners.get(attempt.config);
                            if (!owner) throw stateError('expired selection owner unknown');
                            this._releaseLocalAccountSlot(providerType, attempt.config.uuid, owner);
                        }
                    } catch (error) { this.statePersistenceFailure ||= error; error.terminalProviderQueue = true; throw error; }
                }
                // Admission RPM is never refunded when an acquired lease is
                // released after the terminal queue deadline.
                throw queueTimeout();
            }
            return attempt;
        };

        const finishElasticResult = (result, { isSourceFallback = false } = {}) => {
            if (!result) return result;
            if (isSourceFallback) {
                this._setAntigravitySourceFallbackReason(
                    this._resolveAntigravitySourceFallbackReason({ originalWaitMs, error: sourceAttempt.error })
                );
            }
            if (requestRouting.sourceAvailability) {
                result.sourceAvailability = requestRouting.sourceAvailability;
            }
            return result;
        };

        const markStructuralSkip = (model, error) => {
            if (error?.code === 'MODEL_NOT_FOUND' || Number(error?.status) === 404 || this.isAntigravityModelNotFound(providerType, model)) {
                if (!requestRouting.skippedNotFoundModels.includes(model)) {
                    requestRouting.skippedNotFoundModels.push(model);
                }
            }
        };

        const attemptModels = async ({ includeSource = true, resetPass = false } = {}) => {
            if (resetPass) requestRouting.passAttemptedModels = [];
            latestErrors = [];
            const startIndex = (includeSource || !sourceModelUsable) ? 0 : 1;
            for (let index = startIndex; index < models.length; index += 1) {
                const model = models[index];
                if (requestRouting.skippedNotFoundModels.includes(model) || this.isAntigravityModelNotFound(providerType, model)) {
                    this._antigravityRoutingMetrics.retrySuppressed += 1;
                    continue;
                }
                const priorError = requestRouting.modelErrors[model];
                if (this._isAntigravityModelStillCooling(priorError)) {
                    this._antigravityRoutingMetrics.retrySuppressed += 1;
                    latestErrors.push(priorError);
                    continue;
                }
                if (requestRouting.passAttemptedModels.includes(model)) {
                    this._antigravityRoutingMetrics.retrySuppressed += 1;
                    continue;
                }
                requestRouting.passAttemptedModels.push(model);
                if (!requestRouting.attemptedModels.includes(model)) requestRouting.attemptedModels.push(model);
                if (index === 0) this._antigravityRoutingMetrics.sourceAttempts += 1;
                else this._antigravityRoutingMetrics.fallbackAttempts += 1;
                const attempt = await guardedTry(model, passOptions);
                if (attempt.config) {
                    const isFallback = model !== requestedModel;
                    if (isFallback) {
                        this.recordGeminiSchedulingEvent('fallbacks');
                        this._antigravityRoutingMetrics.fallbackSuccesses += 1;
                    }
                    return {
                        config: attempt.config,
                        actualProviderType: providerType,
                        actualModel: model,
                        isFallback,
                        modelFallbackReason: isFallback ? 'SOURCE_MODEL_UNAVAILABLE' : null,
                        fallbackAttemptCount: index,
                        queueWaitMs: queueEntry ? Date.now() - startedAt : 0
                    };
                }
                markStructuralSkip(model, attempt.error);
                if (attempt.error) requestRouting.modelErrors[model] = attempt.error;
                latestErrors.push(attempt.error);
            }
            return null;
        };

        try {
            if (sourceModelUsable) {
                if (!requestRouting.attemptedModels.includes(requestedModel)) requestRouting.attemptedModels.push(requestedModel);
                if (!requestRouting.passAttemptedModels.includes(requestedModel)) requestRouting.passAttemptedModels.push(requestedModel);
                sourceAttempt = await guardedTry(requestedModel, {
                    ...passOptions,
                    captureSourceAvailability: true,
                    sourcePlanFreeSkipped: Number(options.selectionDiagnostics?.filterReasons?.plan_free || 0)
                });
                this._antigravityRoutingMetrics.sourceAttempts += 1;
                if (sourceAttempt.config) {
                    return finishElasticResult({
                        config: sourceAttempt.config,
                        actualProviderType: providerType,
                        actualModel: requestedModel,
                        isFallback: false,
                        fallbackAttemptCount: 0,
                        queueWaitMs: 0
                    });
                }
                markStructuralSkip(requestedModel, sourceAttempt.error);
                if (sourceAttempt.error) requestRouting.modelErrors[requestedModel] = sourceAttempt.error;
            }

            const sourceRecovery = this._getRecoveryTimeFromError(sourceAttempt.error);
            const sourceWaitMs = sourceRecovery ? sourceRecovery - Date.now() : Infinity;
            requestRouting.sourceModelCooldownMs = sourceWaitMs === Infinity ? null : Math.max(0, sourceWaitMs);
            requestRouting.negativeCacheVersion = this._antigravityAvailabilityRevision;
            const sourceFullyUnavailable = this._shouldFallForwardFromAntigravitySource(sourceAttempt.error, sourceModelUsable);
            originalWaitMs = !sourceModelUsable
                ? 0
                : sourceFullyUnavailable
                    ? (sourceWaitMs > 0 && sourceWaitMs <= policy.preferOriginalWaitMs ? sourceWaitMs : 0)
                    : Math.min(policy.preferOriginalWaitMs, Math.max(0, deadline - Date.now()));
            if (originalWaitMs > 0) {
                queueEntry = await this._acquireGeminiElasticQueueEntry(requestedModel, options, policy);
                queueStartedAt = Date.now();
                this._antigravityRoutingMetrics.queueEnqueued += 1;
                await this._waitForGeminiElasticWakeTracked({
                    timeoutMs: Math.min(originalWaitMs, Math.max(1, deadline - Date.now())),
                    abortSignal: options.abortSignal,
                    providerType
                });
                this.invalidateAntigravityAvailability(canonicalRequestedModel);
                const jitterRange = Math.max(0, policy.recoveryJitterMaxMs - policy.recoveryJitterMinMs);
                const jitterMs = policy.recoveryJitterMinMs + Math.floor(Math.random() * (jitterRange + 1));
                if (jitterMs > 0 && Date.now() < deadline) {
                    await this._waitForGeminiElasticWakeTracked({
                        timeoutMs: Math.min(jitterMs, Math.max(1, deadline - Date.now())),
                        abortSignal: options.abortSignal,
                        providerType
                    });
                }
                passOptions = {
                    ...options,
                    captureSourceAvailability: false,
                    antigravityBaseCandidates: this._getAntigravityBaseCandidates(providerType, options)
                };
                const recovered = await guardedTry(requestedModel, passOptions);
                if (recovered.config) {
                    return finishElasticResult({
                        config: recovered.config,
                        actualProviderType: providerType,
                        actualModel: requestedModel,
                        isFallback: false,
                        queueOutcome: 'recovered_original',
                        fallbackAttemptCount: 0,
                        queueWaitMs: Date.now() - startedAt
                    });
                }
                if (recovered.error) requestRouting.modelErrors[requestedModel] = recovered.error;
            }

            const immediateFallback = await attemptModels({ includeSource: false });
            if (immediateFallback) return finishElasticResult(immediateFallback, { isSourceFallback: true });
            const allModelErrors = sourceModelUsable
                ? [sourceAttempt.error, ...latestErrors]
                : [...latestErrors];
            if (this._shouldFastFailAntigravityModels(allModelErrors, models)) {
                throw this._createAntigravityAllModelsUnavailableError(requestedModel, allModelErrors);
            }
            if (!queueEntry) {
                queueEntry = await this._acquireGeminiElasticQueueEntry(requestedModel, options, policy);
                queueStartedAt = Date.now();
                this._antigravityRoutingMetrics.queueEnqueued += 1;
            }

            while (Date.now() < deadline) {
                const now = Date.now();
                const recoveryTimes = latestErrors
                    .map(error => this._getRecoveryTimeFromError(error))
                    .filter(value => Number.isFinite(value) && value > now);
                const nearestRecovery = recoveryTimes.length > 0 ? Math.min(...recoveryTimes) : null;
                const remainingMs = Math.max(1, deadline - now);
                const recoveryDelay = nearestRecovery ? Math.max(1, nearestRecovery - now) : remainingMs;
                const quotaOnly = nearestRecovery !== null && this._shouldWaitOnlyForModelRecovery(latestErrors);
                const wakeCapMs = (!quotaOnly && this.coordination) ? 1000 : remainingMs;
                await this._waitForGeminiElasticWakeTracked({
                    timeoutMs: Math.min(remainingMs, recoveryDelay, wakeCapMs),
                    abortSignal: options.abortSignal,
                    providerType
                });
                this.invalidateAntigravityAvailability(canonicalRequestedModel, {
                    minIntervalMs: ANTIGRAVITY_AVAILABILITY_INVALIDATE_MIN_INTERVAL_MS
                });
                if (Date.now() >= deadline) throw queueTimeout();
                passOptions = {
                    ...options,
                    captureSourceAvailability: false,
                    antigravityBaseCandidates: this._getAntigravityBaseCandidates(providerType, options)
                };
                const selected = await attemptModels({ includeSource: true, resetPass: true });
                if (selected) {
                    selected.queueOutcome = selected.isFallback ? 'fallback_after_wait' : 'recovered_original';
                    return finishElasticResult(selected, { isSourceFallback: selected.isFallback === true });
                }
                if (this._shouldFastFailAntigravityModels(latestErrors, models)) {
                    throw this._createAntigravityAllModelsUnavailableError(requestedModel, latestErrors);
                }
            }

            const recoveryTimes = latestErrors
                .map(error => this._getRecoveryTimeFromError(error))
                .filter(value => Number.isFinite(value) && value > Date.now());
            const nextRecoveryTime = recoveryTimes.length > 0
                ? new Date(Math.min(...recoveryTimes)).toISOString()
                : null;
            this._antigravityRoutingMetrics.queueTimeouts += 1;
            throw createGeminiRoutingError(
                `Gemini model queue wait timed out after ${policy.maxQueueWaitMs}ms`,
                'QUEUE_WAIT_TIMEOUT',
                429,
                {
                    quotaScope: 'model',
                    quotaKey: normalizeAntigravityQuotaModel(requestedModel),
                    terminalProviderQueue: true,
                    nextRecoveryTime,
                    retryAfter: nextRecoveryTime
                }
            );
        } finally {
            if (queueEntry && queueStartedAt !== null) {
                this._antigravityRoutingMetrics.queueWaitMs += Math.max(0, Date.now() - queueStartedAt);
            }
            await this._releaseGeminiElasticQueueEntry(queueEntry);
        }
    }

    recordGeminiSchedulingEvent(field) {
        return this.coordination?.recordGeminiSchedulingEvent?.(field) === true;
    }

    /**
     * 获取一个可用的提供商插槽，支持 Fallback 机制
     */
    async acquireSlotWithFallback(providerType, requestedModel = null, options = {}) {
        const directOptions = officialDirectAttemptOptions(this, providerType, requestedModel, options);
        if (directOptions) {
            let directError = null;
            try {
                const config = await this.acquireSlot(providerType, requestedModel, directOptions);
                if (config) return { config, actualProviderType: providerType, isFallback: false,
                    officialDirect: isOfficialDirectBypassSelection(directOptions, config.uuid),
                    officialDirectFingerprint: officialDirectSelectionFingerprint(directOptions, config.uuid) };
            } catch (error) {
                if (Number(error.status || error.statusCode || error.code) !== 429 || error.terminalProviderQueue) throw error;
                directError = error;
            }
            // No upstream send occurred. Fallback retains its exact old lists.
            const primaryDiagnostics = options.selectionDiagnostics ? { ...options.selectionDiagnostics } : null;
            const fallback = await this.acquireSlotWithFallback(providerType, requestedModel, withoutOfficialDirectSelection(options));
            if (fallback) return fallback;
            if (primaryDiagnostics?.capacityExhausted) Object.assign(options.selectionDiagnostics, primaryDiagnostics);
            if (directError) throw directError;
            return null;
        }
        options = withoutOfficialDirectSelection(options);
        if (!providerType || typeof providerType !== 'string') {
            this._log('error', `Invalid providerType: ${providerType}`);
            return null;
        }
        if (providerType === 'openai-codex-oauth' && isLunaModel(requestedModel)) {
            let codexCandidates;
            try {
                codexCandidates = await this._getHealthyProvidersForType(providerType, requestedModel, options);
            } catch (error) {
                if (Number(error.status || error.statusCode) !== 429 || !error.filterReasons) throw error;
                codexCandidates = [];
            }
            if (codexCandidates.length > 0) options = { ...options, disableProviderFallback: true };
        }

        if (this._isAntigravityElasticRoutingEligible(providerType, requestedModel)) {
            return this._acquireAntigravityElasticSlot(providerType, requestedModel, options);
        }

        // Gemini stays on the same provider type, but model fallback is still
        // allowed when the requested model has no selectable credential.
        if (isGeminiProviderType(providerType)) {
            return this._selectGeminiWithModelFallback(
                providerType,
                requestedModel,
                options,
                model => this.acquireSlot(providerType, model, options)
            );
        }

        // A failed acquisition is not the same as an empty credential pool.
        // Keep rate/capacity evidence until every permitted fallback has failed.
        let lastQuotaError = null;
        let lastConcurrencyError = null;
        let lastRateError = null;
        const rememberRateError = error => {
            const concurrency = error?.code === 'PROVIDER_CONCURRENCY_EXHAUSTED'
                || ['PROVIDER_QUEUE_EXHAUSTED', 'PROVIDER_CONCURRENCY_EXHAUSTED'].includes(error?.details?.reason);
            const status = Number(error?.status ?? error?.statusCode ?? (Number(error?.code) || 0));
            if (status !== 429 && !(concurrency && !status)) throw error;
            if (error.quotaScope) {
                lastQuotaError = error;
            } else if (concurrency) {
                error.status = 429;
                error.statusCode = 429;
                error.code = 'PROVIDER_CONCURRENCY_EXHAUSTED';
                lastConcurrencyError = error;
            } else {
                lastRateError = error;
            }
        };

        if (options.disableProviderFallback === true) {
            let selectedConfig;
            try {
                selectedConfig = await this.acquireSlot(providerType, requestedModel, options);
            } catch (error) {
                if (error.terminalProviderQueue) throw error;
                rememberRateError(error);
                throw error;
            }
            return selectedConfig
                ? {
                    config: selectedConfig,
                    actualProviderType: providerType,
                    isFallback: false
                }
                : null;
        }

        const mixedSlot = options.routingStrategy === 'image-round-robin'
            ? null
            : await this.acquireSlotFromMixedPool(providerType, requestedModel, options);
        if (mixedSlot) {
            return mixedSlot;
        }

        const triedTypes = new Set();
        const typesToTry = [providerType];
        
        const fallbackTypes = this.fallbackChain[providerType] || [];
        if (Array.isArray(fallbackTypes)) {
            typesToTry.push(...fallbackTypes);
        }
        let modelFallbackReason = null;
        const modelFallbackTarget = getCodexModelFallbackTarget(requestedModel, this.globalConfig);
        for (const currentType of typesToTry) {
            if (triedTypes.has(currentType)) continue;
            triedTypes.add(currentType);

            if (!this.providerStatus[currentType] || this.providerStatus[currentType].length === 0) {
                continue;
            }

            if (currentType !== providerType && requestedModel) {
                const primaryProtocol = getProtocolPrefix(providerType);
                const fallbackProtocol = getProtocolPrefix(currentType);
                if (primaryProtocol !== fallbackProtocol) continue;

                const supportedModels = getProviderModels(currentType);
                if (supportedModels.length > 0 && !supportedModels.includes(requestedModel)) continue;
            }

            // 尝试获取插槽
            try {
                const selectedConfig = await this.acquireSlot(currentType, requestedModel, options);
                if (selectedConfig) {
                    if (currentType !== providerType) {
                        this._log('info', `Fallback Slot activated (Chain): ${providerType} -> ${currentType} (node: ${this._getDisplayName(selectedConfig)})`);
                    }
                    return {
                        config: selectedConfig,
                        actualProviderType: currentType,
                        isFallback: currentType !== providerType
                    };
                }
            } catch (err) {
                if (err.terminalProviderQueue) throw err;
                rememberRateError(err);
                if (modelFallbackTarget) {
                    modelFallbackReason = err.message;
                    break;
                }
                this._log('info', `Type ${currentType} busy (429), trying next fallback...`);
            }
        }

        if (modelFallbackTarget) {
            try {
                const selectedConfig = await this.acquireSlot(providerType, modelFallbackTarget, options);
                if (selectedConfig) {
                    return {
                        config: selectedConfig,
                        actualProviderType: providerType,
                        isFallback: true,
                        actualModel: modelFallbackTarget,
                        modelFallbackReason: modelFallbackReason || 'SOURCE_MODEL_UNAVAILABLE'
                    };
                }
            } catch (error) {
                if (error.terminalProviderQueue) throw error;
                rememberRateError(error);
            }
        }

        // Model Fallback Mapping
        if (requestedModel && this.modelFallbackMapping && this.modelFallbackMapping[requestedModel]) {
            const mapping = this.modelFallbackMapping[requestedModel];
            const targetProviderType = mapping.targetProviderType;
            const targetModel = mapping.targetModel;

            if (targetProviderType && targetModel) {
                if (this.providerStatus[targetProviderType] && this.providerStatus[targetProviderType].length > 0) {
                    try {
                        const selectedConfig = await this.acquireSlot(targetProviderType, targetModel, options);
                        if (selectedConfig) {
                            return {
                                config: selectedConfig,
                                actualProviderType: targetProviderType,
                                isFallback: true,
                                actualModel: targetModel
                            };
                        }
                    } catch (err) {
                        if (err.terminalProviderQueue) throw err;
                        rememberRateError(err);
                        // 如果目标类型繁忙，尝试它的 fallback chain
                        const targetFallbackTypes = this.fallbackChain[targetProviderType] || [];
                        for (const fallbackType of targetFallbackTypes) {
                             const targetProtocol = getProtocolPrefix(targetProviderType);
                             const fallbackProtocol = getProtocolPrefix(fallbackType);
                             if (targetProtocol !== fallbackProtocol) continue;
                             
                             const supportedModels = getProviderModels(fallbackType);
                             if (supportedModels.length > 0 && !supportedModels.includes(targetModel)) continue;
                             
                             try {
                                const fallbackSelectedConfig = await this.acquireSlot(fallbackType, targetModel, options);
                                if (fallbackSelectedConfig) {
                                    return {
                                        config: fallbackSelectedConfig,
                                        actualProviderType: fallbackType,
                                        isFallback: true,
                                        actualModel: targetModel
                                    };
                                }
                             } catch (e) {
                                 if (e.terminalProviderQueue) throw e;
                                 rememberRateError(e);
                                 continue;
                             }
                        }
                    }
                }
            }
        }

        if (lastQuotaError) throw lastQuotaError;
        if (lastConcurrencyError) throw lastConcurrencyError;
        if (lastRateError) throw lastRateError;
        return null;
    }

    /**
     * Selects a provider from the pool with fallback support.
     * When the primary provider type has no healthy providers, it will try fallback types.
     * @param {string} providerType - The primary type of provider to select.
     * @param {string} [requestedModel] - Optional. The model name to filter providers by.
     * @param {Object} [options] - Optional. Additional options.
     * @param {boolean} [options.skipUsageCount] - Optional. If true, skip incrementing usage count.
     * @returns {object|null} An object containing the selected provider's configuration and the actual provider type used, or null if no healthy provider is found.
     */
    /**
     * Selects a provider from the pool with fallback support.
     * When the primary provider type has no healthy providers, it will try fallback types.
     *
     * 注意：此方法现在返回 Promise，因为内部调用的 selectProvider 是异步的。
     *
     * @param {string} providerType - The primary type of provider to select.
     * @param {string} [requestedModel] - Optional. The model name to filter providers by.
     * @param {Object} [options] - Optional. Additional options.
     * @param {boolean} [options.skipUsageCount] - Optional. If true, skip incrementing usage count.
     * @returns {Promise<object|null>} An object containing the selected provider's configuration and the actual provider type used, or null if no healthy provider is found.
     */
    async selectProviderWithFallback(providerType, requestedModel = null, options = {}) {
        const directOptions = officialDirectAttemptOptions(this, providerType, requestedModel, options);
        if (directOptions) {
            let directError = null;
            try {
                const config = await this.selectProvider(providerType, requestedModel, directOptions);
                if (config) return { config, actualProviderType: providerType, isFallback: false,
                    officialDirect: isOfficialDirectBypassSelection(directOptions, config.uuid),
                    officialDirectFingerprint: officialDirectSelectionFingerprint(directOptions, config.uuid) };
            } catch (error) {
                if (Number(error.status || error.statusCode || error.code) !== 429 || error.terminalProviderQueue) throw error;
                directError = error;
            }
            // No upstream send occurred. Fallback retains its exact old lists.
            const primaryDiagnostics = options.selectionDiagnostics ? { ...options.selectionDiagnostics } : null;
            const fallback = await this.selectProviderWithFallback(providerType, requestedModel, withoutOfficialDirectSelection(options));
            if (fallback) return fallback;
            if (primaryDiagnostics?.capacityExhausted) Object.assign(options.selectionDiagnostics, primaryDiagnostics);
            if (directError) throw directError;
            return null;
        }
        options = withoutOfficialDirectSelection(options);
        // 参数校验
        if (!providerType || typeof providerType !== 'string') {
            this._log('error', `Invalid providerType: ${providerType}`);
            return null;
        }

        if (this._isAntigravityElasticRoutingEligible(providerType, requestedModel)) {
            return this._acquireAntigravityElasticSlot(providerType, requestedModel, options);
        }

        // Gemini stays on the same provider type, but model fallback is still
        // allowed when the requested model has no selectable credential.
        if (isGeminiProviderType(providerType)) {
            return this._selectGeminiWithModelFallback(
                providerType,
                requestedModel,
                options,
                model => this.selectProvider(providerType, model, options)
            );
        }

        if (options.disableProviderFallback === true) {
            const selectedConfig = await this.selectProvider(providerType, requestedModel, options);
            return selectedConfig
                ? {
                    config: selectedConfig,
                    actualProviderType: providerType,
                    isFallback: false
                }
                : null;
        }

        const mixedSelection = options.routingStrategy === 'image-round-robin'
            ? null
            : await this.selectProviderFromMixedPool(providerType, requestedModel, options);
        if (mixedSelection) {
            return mixedSelection;
        }

        // ==========================
        // 优先级 1: Provider Fallback Chain (同协议/兼容协议的回退)
        // ==========================
        
        // 记录尝试过的类型，避免循环
        const triedTypes = new Set();
        const typesToTry = [providerType];
        
        const fallbackTypes = this.fallbackChain[providerType] || [];
        if (Array.isArray(fallbackTypes)) {
            typesToTry.push(...fallbackTypes);
        }
        let modelFallbackReason = null;
        const modelFallbackTarget = getCodexModelFallbackTarget(requestedModel, this.globalConfig);

        for (const currentType of typesToTry) {
            // 避免重复尝试
            if (triedTypes.has(currentType)) {
                continue;
            }
            triedTypes.add(currentType);

            // 检查该类型是否有配置的池
            if (!this.providerStatus[currentType] || this.providerStatus[currentType].length === 0) {
                this._log('debug', `No provider pool configured for type: ${currentType}`);
                continue;
            }

            // 如果是 fallback 类型，需要检查模型兼容性
            if (currentType !== providerType && requestedModel) {
                // 检查协议前缀是否兼容
                const primaryProtocol = getProtocolPrefix(providerType);
                const fallbackProtocol = getProtocolPrefix(currentType);
                
                if (primaryProtocol !== fallbackProtocol) {
                    this._log('debug', `Skipping fallback type ${currentType}: protocol mismatch (${primaryProtocol} vs ${fallbackProtocol})`);
                    continue;
                }

                // 检查 fallback 类型是否支持请求的模型
                const supportedModels = getProviderModels(currentType);
                if (supportedModels.length > 0 && !supportedModels.includes(requestedModel)) {
                    this._log('debug', `Skipping fallback type ${currentType}: model ${requestedModel} not supported`);
                    continue;
                }
            }

            // 尝试从当前类型选择提供商（现在是异步的）
            let selectedConfig;
            try {
                selectedConfig = await this.selectProvider(currentType, requestedModel, options);
            } catch (error) {
                if (error.terminalProviderQueue) throw error;
                if (modelFallbackTarget && (error.status === 429 || error.code === 429)) {
                    modelFallbackReason = error.message;
                    break;
                }
                throw error;
            }
            
            if (selectedConfig) {
                if (currentType !== providerType) {
                    this._log('info', `Fallback activated (Chain): ${providerType} -> ${currentType} (node: ${this._getDisplayName(selectedConfig)})`);
                }
                return {
                    config: selectedConfig,
                    actualProviderType: currentType,
                    isFallback: currentType !== providerType
                };
            }
        }

        if (modelFallbackTarget) {
            const selectedConfig = await this.selectProvider(providerType, modelFallbackTarget, options);
            if (selectedConfig) {
                return {
                    config: selectedConfig,
                    actualProviderType: providerType,
                    isFallback: true,
                    actualModel: modelFallbackTarget,
                    modelFallbackReason: modelFallbackReason || 'SOURCE_MODEL_UNAVAILABLE'
                };
            }
        }

        // ==========================
        // 优先级 2: Model Fallback Mapping (跨协议/特定模型的回退)
        // ==========================

        if (requestedModel && this.modelFallbackMapping && this.modelFallbackMapping[requestedModel]) {
            const mapping = this.modelFallbackMapping[requestedModel];
            const targetProviderType = mapping.targetProviderType;
            const targetModel = mapping.targetModel;

            if (targetProviderType && targetModel) {
                this._log('info', `Trying Model Fallback Mapping for ${requestedModel}: -> ${targetProviderType} (${targetModel})`);
                
                // 递归调用 selectProviderWithFallback，但这次针对目标提供商类型
                // 注意：这里我们直接尝试从目标提供商池中选择，因为如果再次递归可能会导致死循环或逻辑复杂化
                // 简单起见，我们直接尝试选择目标提供商
                
                // 检查目标类型是否有配置的池
                if (this.providerStatus[targetProviderType] && this.providerStatus[targetProviderType].length > 0) {
                    // 尝试从目标类型选择提供商（使用转换后的模型名，现在是异步的）
                    const selectedConfig = await this.selectProvider(targetProviderType, targetModel, options);
                    
                    if (selectedConfig) {
                        this._log('info', `Fallback activated (Model Mapping): ${providerType} (${requestedModel}) -> ${targetProviderType} (${targetModel}) (node: ${this._getDisplayName(selectedConfig)})`);
                        return {
                            config: selectedConfig,
                            actualProviderType: targetProviderType,
                            isFallback: true,
                            actualModel: targetModel // 返回实际使用的模型名，供上层进行请求转换
                        };
                    } else {
                        // 如果目标类型的主池也不可用，尝试目标类型的 fallback chain
                        // 例如 claude-kiro-oauth (mapped) -> claude-custom (chain)
                        // 这需要我们小心处理，避免无限递归。
                        // 我们可以手动检查目标类型的 fallback chain
                        
                        const targetFallbackTypes = this.fallbackChain[targetProviderType] || [];
                        for (const fallbackType of targetFallbackTypes) {
                             // 检查协议兼容性 (目标类型 vs 它的 fallback)
                             const targetProtocol = getProtocolPrefix(targetProviderType);
                             const fallbackProtocol = getProtocolPrefix(fallbackType);
                             
                             if (targetProtocol !== fallbackProtocol) continue;
                             
                             // 检查模型支持
                             const supportedModels = getProviderModels(fallbackType);
                             if (supportedModels.length > 0 && !supportedModels.includes(targetModel)) continue;
                             
                             const fallbackSelectedConfig = await this.selectProvider(fallbackType, targetModel, options);
                             if (fallbackSelectedConfig) {
                                 this._log('info', `Fallback activated (Model Mapping -> Chain): ${providerType} (${requestedModel}) -> ${targetProviderType} -> ${fallbackType} (${targetModel}) (node: ${this._getDisplayName(fallbackSelectedConfig)})`);
                                 return {
                                     config: fallbackSelectedConfig,
                                     actualProviderType: fallbackType,
                                     isFallback: true,
                                     actualModel: targetModel
                                 };
                             }
                        }
                    }
                } else {
                    this._log('warn', `Model Fallback target provider ${targetProviderType} not configured or empty.`);
                }
            }
        }

        this._log('warn', `None available provider found for ${providerType} (Model: ${requestedModel}) after checking fallback chain and model mapping.`);
        return null;
    }

    /**
     * Gets the fallback chain for a given provider type.
     * @param {string} providerType - The provider type to get fallback chain for.
     * @returns {Array<string>} The fallback chain array, or empty array if not configured.
     */
    getFallbackChain(providerType) {
        return this.fallbackChain[providerType] || [];
    }

    /**
     * Sets or updates the fallback chain for a provider type.
     * @param {string} providerType - The provider type to set fallback chain for.
     * @param {Array<string>} fallbackTypes - Array of fallback provider types.
     */
    setFallbackChain(providerType, fallbackTypes) {
        if (!Array.isArray(fallbackTypes)) {
            this._log('error', `Invalid fallbackTypes: must be an array`);
            return;
        }
        this.fallbackChain[providerType] = fallbackTypes;
        this._log('info', `Updated fallback chain for ${providerType}: ${fallbackTypes.join(' -> ')}`);
    }

    /**
     * Checks if all providers of a given type are unhealthy.
     * @param {string} providerType - The provider type to check.
     * @returns {boolean} True if all providers are unhealthy or disabled.
     */
    isAllProvidersUnhealthy(providerType) {
        const providers = this.providerStatus[providerType] || [];
        if (providers.length === 0) {
            return true;
        }
        return providers.every(p => p.config.isArchived || !p.config.isHealthy || p.config.isDisabled);
    }

    /**
     * Gets statistics about provider health for a given type.
     * @param {string} providerType - The provider type to get stats for.
     * @returns {Object} Statistics object with total, healthy, unhealthy, and disabled counts.
     */
    getProviderStats(providerType) {
        const providers = this.providerStatus[providerType] || [];
        const stats = {
            total: providers.length,
            healthy: 0,
            unhealthy: 0,
            disabled: 0
        };
        
        for (const p of providers) {
            if (p.config.isArchived || p.config.isDisabled) {
                stats.disabled++;
            } else if (p.config.isHealthy) {
                stats.healthy++;
            } else {
                stats.unhealthy++;
            }
        }
        
        return stats;
    }

    /**
     * Gets all available models across all provider pools, with optional format conversion.
     * @param {string} [endpointType] - Optional endpoint type for format conversion (OPENAI_MODEL_LIST or GEMINI_MODEL_LIST).
     * @returns {Promise<Object|Array>} Formatted model list or raw array of model objects.
     */
    async getAllAvailableModels(endpointType = null) {
        const allModels = [];
        
        // 获取所有已注册的提供商和号池中的提供商
        const registeredProviders = getRegisteredProviders();
        const allProviderTypes = Array.from(new Set([...registeredProviders]));

        for (const providerType of allProviderTypes) {
            if (this.providerStatus[providerType]) {
                const customAliases = getCustomModelAliasesForProvider(this.globalConfig, providerType);
                const customModelIds = getCustomModelIdsForProvider(this.globalConfig, providerType);
                const configuredSupportedModels = normalizeModelIds(
                    this.providerStatus[providerType].flatMap(providerStatus =>
                        getConfiguredSupportedModels(providerType, providerStatus.config)
                    )
                );
                let models = configuredSupportedModels.length > 0
                    ? normalizeModelIds([...configuredSupportedModels, ...customModelIds])
                    : normalizeModelIds([
                        ...getProviderModels(providerType).filter(model => !customAliases.has(model)),
                        ...customModelIds
                    ]);

                // 如果硬编码的模型列表为空，或者该类型的提供商在号池中没有配置节点，尝试从服务获取
                // 只有在非号池模式，或者号池中有节点时才尝试获取，避免无节点时读取全局默认配置
                if (models.length === 0 && (!this.providerStatus[providerType] || this.providerStatus[providerType].length > 0)) {
                    try {
                        // 确定使用的配置：优先使用号池中第一个节点的配置，否则使用全局配置
                        let targetConfig = this.globalConfig;
                        if (this.providerStatus[providerType] && this.providerStatus[providerType].length > 0) {
                            targetConfig = this.providerStatus[providerType][0].config;
                        } else {
                            // 如果该提供商是属于号池类型的提供商（在 PROVIDER_MAPPINGS 中），且号池为空，则不应尝试读取全局配置
                            const { PROVIDER_MAPPINGS } = await import('../utils/provider-utils.js');
                            const isPoolable = PROVIDER_MAPPINGS.some(m => m.providerType === providerType);
                            if (isPoolable) {
                                this._log('debug', `Skipping model fetch for poolable provider ${providerType} with empty pool to avoid reading default config.`);
                                continue;
                            }
                        }

                        const tempConfig = {
                            ...this.globalConfig,
                            ...targetConfig,
                            MODEL_PROVIDER: providerType
                        };
                        delete tempConfig.providerPools;
                        const serviceAdapter = getServiceAdapter(tempConfig);
                        
                        if (typeof serviceAdapter.listModels === 'function') {
                            const nativeModels = await serviceAdapter.listModels();
                            // 统一转换为 OpenAI 格式以便提取 ID
                            const convertedData = convertData(nativeModels, 'modelList', providerType, MODEL_PROVIDER.OPENAI_CUSTOM);
                            if (convertedData && Array.isArray(convertedData.data)) {
                                const fetchedModels = convertedData.data.map(m => m.id);
                                if (fetchedModels.length > 0) {
                                    models = fetchedModels;
                                }
                            }
                        }
                    } catch (err) {
                        this._log('debug', `Failed to fetch model list for ${providerType} from service: ${err.message}`);
                        // 保持原有的 models (可能是硬编码的空列表或 getProviderModels 返回的结果)
                    }
                }

                if (isCodexProviderType(providerType)) {
                    models = normalizeModelIds([...models, ...GPT62_MODELS
                        .filter(model => models.includes(model)).map(model => `${model}-fast`)]);
                }
                for (const model of models) {
                    allModels.push({
                        id: `${providerType}:${model}`,
                        provider: providerType,
                        model: model
                    });
                }
            }
        }
        
        // 如果没有指定 endpointType，返回原始数组
        if (!endpointType) {
            return allModels;
        }
        
        // 根据 endpointType 转换为对应格式        
        if (endpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST) {
            // OpenAI 格式聚合
            return {
                object: "list",
                data: allModels.map(m => ({
                    id: m.id,
                    object: "model",
                    created: Math.floor(Date.now() / 1000),
                    owned_by: m.provider
                }))
            };
        } else if (endpointType === ENDPOINT_TYPE.GEMINI_MODEL_LIST) {
            // Gemini 格式聚合
            return {
                models: allModels.map(m => ({
                    name: `models/${m.id}`,
                    baseModelId: m.model,
                    version: "v1",
                    displayName: `${m.model} (${m.provider})`,
                    description: `Model ${m.model} provided by ${m.provider}`,
                    supportedGenerationMethods: ["generateContent", "countTokens"]
                }))
            };
        }
        
        // 默认返回空列表
        return { data: [] };
    }

    /**
     * 标记提供商需要刷新并推入刷新队列
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置（包含 uuid）
     */
    markProviderNeedRefresh(providerType, providerConfig, cause = null) {

        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in markProviderNeedRefresh');
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            if (this.refreshShutdownRequested || provider.config.isDisabled || !this.isSelectableRuntime(providerType, provider.uuid)) return;
            // Coalesce authentication failures without dropping one behind a no-op heartbeat.
            if (this.refreshingUuids.has(provider.uuid)) {
                if (cause?.reason === 'auth') {
                    // The transition gate reserves the entire UUID, but a task
                    // may settle authentication failures only for its own owner.
                    const requests = this.deferredAuthRefreshes.get(provider.uuid) || new Map();
                    const pending = requests.get(providerType);
                    const generation = runtimeBinding(provider.config);
                    const same = pending && runtimeBinding(pending.captured) === generation;
                    requests.set(providerType, { type: providerType,
                        cause: same ? mergeAuthRefreshes(pending.cause, cause) : cause,
                        captured: { uuid: provider.uuid, _runtimeState: { generation } } });
                    this.deferredAuthRefreshes.set(provider.uuid, requests);
                }
                this._log('info', `Provider ${this._getDisplayName(providerConfig)} is already in refresh queue, ignoring duplicate refresh request.`);
                return;
            }

            const retryKey = refreshKey(providerType, provider.uuid);
            const waiting = this.refreshRetryTimers.get(retryKey);
            if (waiting?.type === providerType && waiting.generation === runtimeBinding(provider.config) && cause) {
                // An expiry-only heartbeat may be waiting with needsRefresh=false.
                // Upgrade it once. Later failures join the same deadline.
                if (cause.reason === 'auth') {
                    provider.config.needsRefresh = true;
                    if (waiting.target.refreshCause) {
                        waiting.target.refreshCause = mergeAuthRefreshes(waiting.target.refreshCause, cause);
                    } else {
                        clearTimeout(waiting.timer);
                        this.refreshRetryTimers.delete(retryKey);
                        this._scheduleRefreshRetryAfterFence(providerType, { ...provider, refreshCause: cause,
                            refreshGeneration: waiting.generation });
                    }
                    this._debouncedSave(providerType);
                }
                return;
            }
            // 防并发机制 B: 如果 30 秒内刚刷新过，忽略请求（防止滞后的 401 错误导致重复刷新）
            const now = Date.now();
            const lastRefreshActivityTime = Math.max(
                Number(provider.config.lastRefreshTime || 0),
                Number(provider.config.lastRefreshAttemptTime || 0)
            );
            if (now - lastRefreshActivityTime < 30000) {
                this._log('info', `Provider ${this._getDisplayName(providerConfig)} had recent refresh activity (${Math.round((now - lastRefreshActivityTime)/1000)}s ago), ignoring refresh request.`);
                return;
            }

            if (waiting) {
                clearTimeout(waiting.timer);
                this.refreshRetryTimers.delete(retryKey);
            }
            provider.config.needsRefresh = true;
            provider.config.lastHealthStateTime = new Date().toISOString();
            this._log('info', `Marked provider ${this._getDisplayName(providerConfig)} as needsRefresh. Enqueuing...`);
            
            // 推入异步刷新队列
            const target = cause ? { ...provider, refreshCause: cause, refreshGeneration: runtimeBinding(provider.config) } : provider;
            this._enqueueRefresh(providerType, target, true);
            
            this._debouncedSave(providerType);
        } else {
            let matchedType = null;
            for (const [type, providers] of Object.entries(this.providerStatus || {})) {
                if (providers.some(p => p.uuid === providerConfig.uuid)) {
                    matchedType = type;
                    break;
                }
            }
            const knownTypes = Object.keys(this.providerStatus || {}).join(', ') || 'none';
            if (matchedType === providerType) {
                this._log('warn', `Refresh skipped for ${providerType}/${this._getDisplayName(providerConfig)}: inactive or missing/stale runtime binding.`);
                return;
            }
            const typeHint = matchedType ? ` Found same uuid under provider type ${matchedType}.` : '';
            this._log('warn', `Provider ${this._getDisplayName(providerConfig)} not found in providerStatus for type ${providerType}; refresh not enqueued.${typeHint} Known provider types: ${knownTypes}`);
        }
    }

    /**
     * Marks a provider as unhealthy (e.g., after an API error).
     * @param {string} providerType - The type of the provider.
     * @param {object} providerConfig - The configuration of the provider to mark.
     * @param {string} [errorMessage] - Optional error message to store.
     */
    markProviderUnhealthy(providerType, providerConfig, errorMessage = null) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in markProviderUnhealthy');
            return;
        }

        if (isCodexProviderType(providerType) && isCodexQuotaExhaustionMessage(errorMessage)) {
            this._log('info', `Ignoring Codex quota exhaustion as provider failure for ${this._getDisplayName(providerConfig)}`);
            return;
        }

        if (isTransientProviderJitterError(errorMessage)) {
            const jitterProvider = this._findProviderForUpdate(providerType, providerConfig);
            if (jitterProvider) {
                if (errorMessage) jitterProvider.config.lastErrorMessage = errorMessage;
                this._log('info', `Skipping errorCount for transient jitter on ${this._getDisplayName(jitterProvider.config)} (${providerType})`);
                this._debouncedSave(providerType);
            }
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            const wasHealthy = provider.config.isHealthy;
            const now = Date.now();
            const lastErrorTime = provider.config.lastErrorTime ? new Date(provider.config.lastErrorTime).getTime() : 0;
            noteHealthFailure(provider.config);
            const errorWindowMs = 10000; // 10 秒窗口期

            // 如果距离上次错误超过窗口期，重置错误计数
            if (now - lastErrorTime > errorWindowMs) {
                provider.config.errorCount = 1;
            } else {
                provider.config.errorCount++;
            }

            provider.config.lastErrorTime = new Date().toISOString();
            provider.config.lastHealthStateTime = new Date().toISOString();
            // 更新 lastUsed 时间，避免因 LRU 策略导致失败节点被重复选中
            provider.config.lastUsed = new Date().toISOString();
            
            // 只要报错，就清除刷新标记，由下次触发或健康检查决定是否需要刷新
            provider.config.needsRefresh = false;
            provider.config.refreshCount = 0;

            // 保存错误信息
            if (errorMessage) {
                provider.config.lastErrorMessage = errorMessage;
            }

            if (this.maxErrorCount > 0 && provider.config.errorCount >= this.maxErrorCount) {
                provider.config.isHealthy = false;
                
                // 健康状态变化日志
                if (wasHealthy) {
                    this._logHealthStatusChange(providerType, provider.config, 'healthy', 'unhealthy', errorMessage);
                }
                
                this._log('warn', `Marked provider as unhealthy: ${this._getDisplayName(providerConfig)} for type ${providerType}. Total errors: ${provider.config.errorCount}`);
            } 

            this._debouncedSave(providerType);
        }
    }

    /**
     * Marks a provider as unhealthy immediately (without accumulating error count).
     * Used for definitive authentication errors like 401/403.
     * @param {string} providerType - The type of the provider.
     * @param {object} providerConfig - The configuration of the provider to mark.
     * @param {string} [errorMessage] - Optional error message to store.
     */
    markProviderUnhealthyImmediately(providerType, providerConfig, errorMessage = null) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in markProviderUnhealthyImmediately');
            return;
        }

        if (isCodexProviderType(providerType) && isCodexQuotaExhaustionMessage(errorMessage)) {
            this._log('info', `Ignoring Codex quota exhaustion as provider failure for ${this._getDisplayName(providerConfig)}`);
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            const wasHealthy = provider.config.isHealthy;
            noteHealthFailure(provider.config);
            provider.config.scheduledRecoveryTime = null;
            provider.config.isHealthy = false;
            provider.config.needsRefresh = false; // 报错时不健康，清除刷新标记，防止卡死
            provider.config.refreshCount = 0;
            provider.config.errorCount = this.maxErrorCount; // Set to max to indicate definitive failure
            provider.config.lastErrorTime = new Date().toISOString();
            provider.config.lastHealthStateTime = new Date().toISOString();
            provider.config.lastUsed = new Date().toISOString();

            if (errorMessage) {
                provider.config.lastErrorMessage = errorMessage;
            }

            // 健康状态变化日志
            if (wasHealthy) {
                this._logHealthStatusChange(providerType, provider.config, 'healthy', 'unhealthy', errorMessage);
            }

            this._log('warn', `Immediately marked provider as unhealthy: ${this._getDisplayName(providerConfig)} for type ${providerType}. Reason: ${errorMessage || 'Authentication error'}`);
           
            this._debouncedSave(providerType);
        }
    }

    /**
     * Marks a provider as unhealthy with a scheduled recovery time.
     * Used for quota exhaustion errors (402) where the quota will reset at a specific time.
     * @param {string} providerType - The type of the provider.
     * @param {object} providerConfig - The configuration of the provider to mark.
     * @param {string} [errorMessage] - Optional error message to store.
     * @param {Date|string} [recoveryTime] - Optional recovery time when the provider should be marked healthy again.
     */
    markProviderUnhealthyWithRecoveryTime(providerType, providerConfig, errorMessage = null, recoveryTime = null) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in markProviderUnhealthyWithRecoveryTime');
            return;
        }

        if (isCodexProviderType(providerType) && isCodexQuotaExhaustionMessage(errorMessage)) {
            this._log('info', `Ignoring Codex quota exhaustion as provider failure for ${this._getDisplayName(providerConfig)}`);
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            provider.config.isHealthy = false;
            provider.config.needsRefresh = false; // 报错时不健康，清除刷新标记，防止卡死
            provider.config.refreshCount = 0;
            provider.config.errorCount = this.maxErrorCount; // Set to max to indicate definitive failure
            provider.config.lastErrorTime = new Date().toISOString();
            provider.config.lastHealthStateTime = new Date().toISOString();
            provider.config.lastUsed = new Date().toISOString();

            if (errorMessage) {
                provider.config.lastErrorMessage = errorMessage;
            }

            // Set recovery time if provided
            if (recoveryTime) {
                const recoveryDate = recoveryTime instanceof Date ? recoveryTime : new Date(recoveryTime);
                provider.config.scheduledRecoveryTime = recoveryDate.toISOString();
                this._log('warn', `Marked provider as unhealthy with recovery time: ${this._getDisplayName(providerConfig)} for type ${providerType}. Recovery at: ${recoveryDate.toISOString()}. Reason: ${errorMessage || 'Quota exhausted'}`);
            } else {
                provider.config.scheduledRecoveryTime = null;
                this._log('warn', `Marked provider as unhealthy: ${this._getDisplayName(providerConfig)} for type ${providerType}. Reason: ${errorMessage || 'Quota exhausted'}`);
            }

            this._debouncedSave(providerType);
        }
    }

    /**
     * 月度额度型 key（配置了 quotaResetDay）耗尽后冷却到下一次重置；未配置重置日时返回 false，由调用方走原有 429 策略。
     */
    markQuotaExhaustedUntilReset(providerType, providerConfig, errorMessage = null) {
        const provider = providerConfig?.uuid ? this._findProviderForUpdate(providerType, providerConfig) : null;
        if (provider && providerType === MODEL_PROVIDER.OPENAI_CUSTOM_RESPONSES) {
            const retry = provider.config.openaiQuotaRecovery && provider.config.openaiQuotaRecovery.phase !== 'normal';
            const state = createQuotaWait(provider.config, Date.now(), Boolean(retry));
            state.revision = Number(provider.config.openaiQuotaRecovery?.revision || 0) + 1;
            provider.config.openaiQuotaRecovery = state;
            this.markProviderUnhealthyWithRecoveryTime(providerType, providerConfig, errorMessage,
                state.recoveryAt === null ? null : new Date(state.recoveryAt));
            return true;
        }
        const resetTime = provider ? getProviderNextQuotaReset(provider.config) : null;
        if (resetTime === null) return false;
        this.markProviderUnhealthyWithRecoveryTime(providerType, providerConfig, errorMessage || 'Quota exhausted until monthly reset', new Date(resetTime));
        return true;
    }

    _orderCoordinatedCandidates(candidates, providerType, requestedModel, options = {}) {
        const startedAt = performance.now();
        try {
            return this._orderCoordinatedCandidatesUnmetered(candidates, providerType, requestedModel, options);
        } finally {
            accumulateRoutingWait('selectionRankMs', performance.now() - startedAt);
        }
    }

    _orderCoordinatedCandidatesUnmetered(candidates, providerType, requestedModel, options = {}) {
        if (candidates.length <= 1) return candidates;
        if (options.stickyProviderKey) {
            const remaining = [...candidates];
            const ordered = [];
            while (remaining.length > 0) {
                const selected = this._selectFromMixedCandidates(remaining, requestedModel, { ...options, skipUsageCount: true })
                    || remaining[0];
                ordered.push(selected);
                const index = remaining.indexOf(selected);
                remaining.splice(index < 0 ? 0 : index, 1);
            }
            return ordered;
        }
        const now = Date.now();
        const minSeq = Math.min(...candidates.map(provider => provider.config?._lastSelectionSeq || 0));
        const weighted = hasCustomProviderWeights(candidates, requestedModel, options, providerType);
        return [...candidates].sort((a, b) => this._compareProviderCandidates(
            a,
            b,
            requestedModel,
            options,
            now,
            { minSeq, weighted }
        ));
    }

    markAntigravityModelQuotaUnhealthy(providerType, providerConfig, modelName, errorMessage = null, recoveryTime = null) {
        if (!providerConfig?.uuid || !isAntigravityProviderType(providerType)) return;
        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;

        const canonicalModel = normalizeAntigravityQuotaModel(modelName);
        if (!canonicalModel) return;
        this.invalidateAntigravityAvailability(canonicalModel);
        provider.config.antigravityQuotaHealth = provider.config.antigravityQuotaHealth || {};
        provider.config.antigravityQuotaHealth.families = provider.config.antigravityQuotaHealth.families || {};
        provider.config.antigravityQuotaHealth.models = provider.config.antigravityQuotaHealth.models || {};
        provider.config.antigravityQuotaHealth.models[canonicalModel] = versionCooldown({
            isHealthy: false,
            lastErrorTime: new Date().toISOString(),
            lastErrorMessage: errorMessage || null,
            scheduledRecoveryTime: recoveryTime ? new Date(recoveryTime).toISOString() : null,
            source: 'upstream_429'
        });
        this.recordGeminiSchedulingEvent('rateLimited');
        provider.config.lastUsed = new Date().toISOString();
        this._log('warn', `Marked Antigravity model ${canonicalModel} as cooling down for ${this._getDisplayName(provider.config)} until ${provider.config.antigravityQuotaHealth.models[canonicalModel].scheduledRecoveryTime || 'manual recovery'}`);
        if (this.coordination?.setProviderModelCooldown) {
            const recoveryMs = Date.parse(provider.config.antigravityQuotaHealth.models[canonicalModel].scheduledRecoveryTime || '');
            const retryAfterMs = Number.isFinite(recoveryMs)
                ? Math.max(1000, recoveryMs - Date.now())
                : 30_000;
            this.coordination.setProviderModelCooldown(providerType, provider.config.uuid, canonicalModel, {
                retryAfterMs,
                reason: errorMessage || 'upstream_429',
                version: provider.config.antigravityQuotaHealth.models[canonicalModel].version,
                generation: runtimeStateScope(provider.config),
                updatedAt: provider.config.antigravityQuotaHealth.models[canonicalModel].updatedAt
            }).catch(error => this._log('warn', `Failed to publish Antigravity cooldown: ${error.message}`));
        }
        this._debouncedSave(providerType);
    }

    markAntigravityModelCapacityUnavailable(providerType, providerConfig, modelName, recoveryTime = null, errorMessage = 'MODEL_CAPACITY_EXHAUSTED') {
        if (!providerConfig?.uuid || !isAntigravityProviderType(providerType)) return;
        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;

        const canonicalModel = normalizeAntigravityQuotaModel(modelName);
        if (!canonicalModel) return;
        this.invalidateAntigravityAvailability(canonicalModel);
        provider.config.antigravityQuotaHealth = provider.config.antigravityQuotaHealth || {};
        provider.config.antigravityQuotaHealth.families = provider.config.antigravityQuotaHealth.families || {};
        provider.config.antigravityQuotaHealth.models = provider.config.antigravityQuotaHealth.models || {};
        const existing = provider.config.antigravityQuotaHealth.models[canonicalModel];
        if (typeof recoveryTime === 'string' && errorMessage instanceof Date) {
            [recoveryTime, errorMessage] = [errorMessage, recoveryTime];
        }
        const recoveryDate = recoveryTime ? new Date(recoveryTime) : null;
        const requestedRecoveryMs = recoveryDate && Number.isFinite(recoveryDate.getTime())
            ? recoveryDate.getTime()
            : NaN;
        const existingRecoveryMs = Date.parse(existing?.scheduledRecoveryTime || '');
        const recoveryMs = Number.isFinite(existingRecoveryMs) && Number.isFinite(requestedRecoveryMs)
            ? Math.max(existingRecoveryMs, requestedRecoveryMs)
            : (Number.isFinite(requestedRecoveryMs) ? requestedRecoveryMs : existingRecoveryMs);
        const now = new Date().toISOString();
        const nextState = {
            isHealthy: false,
            lastErrorTime: now,
            lastErrorMessage: errorMessage,
            scheduledRecoveryTime: Number.isFinite(recoveryMs) ? new Date(recoveryMs).toISOString() : null,
            source: 'upstream_capacity'
        };
        if (existing
            && existing.isHealthy === nextState.isHealthy
            && (existing.lastErrorMessage || null) === nextState.lastErrorMessage
            && (existing.scheduledRecoveryTime || null) === nextState.scheduledRecoveryTime
            && existing.source === nextState.source) {
            return;
        }
        provider.config.antigravityQuotaHealth.models[canonicalModel] = versionCooldown(nextState);
        provider.config.lastUsed = now;
        this._log('warn', `Marked Antigravity model ${canonicalModel} as capacity cooling down for ${this._getDisplayName(provider.config)} until ${nextState.scheduledRecoveryTime || 'manual recovery'}`);
        if (this.coordination?.setProviderModelCooldown) {
            const retryAfterMs = Number.isFinite(recoveryMs) ? Math.max(1000, recoveryMs - Date.now()) : 15_000;
            this.coordination.setProviderModelCooldown(providerType, provider.config.uuid, canonicalModel, {
                retryAfterMs,
                reason: errorMessage,
                version: provider.config.antigravityQuotaHealth.models[canonicalModel].version,
                generation: runtimeStateScope(provider.config),
                updatedAt: provider.config.antigravityQuotaHealth.models[canonicalModel].updatedAt
            }).catch(error => this._log('warn', `Failed to publish Antigravity capacity cooldown: ${error.message}`));
        }
        this._debouncedSave(providerType);
    }

    listAntigravityCooldownProbes() {
        const tasks = [];
        for (const provider of this.providerStatus[MODEL_PROVIDER.ANTIGRAVITY] || []) {
            if (!this.isSelectableRuntime(MODEL_PROVIDER.ANTIGRAVITY, provider.uuid)) continue;
            for (const [model, state] of Object.entries(provider.config.antigravityQuotaHealth?.models || {})) {
                const canonical = normalizeProbeModel(model);
                if (!canonical.startsWith('gemini-') || canonical.startsWith('gemini-claude-')) continue;
                if (!cooldownProbeEligible(provider.config, state)) continue;
                tasks.push({ uuid: provider.config.uuid, model, canonical,
                    version: cooldownVersion(state), generation: runtimeBinding(provider.config), scope: runtimeStateScope(provider.config), configRevision: this.providerConfigRevision });
            }
        }
        return tasks;
    }

    getAntigravityCooldownProbeTarget(task) {
        if (task.configRevision > this.providerConfigRevision) return null;
        const provider = this._findProvider(MODEL_PROVIDER.ANTIGRAVITY, task.uuid);
        if (!this.isSelectableRuntime(MODEL_PROVIDER.ANTIGRAVITY, task.uuid)) return null;
        if (!task.generation || task.generation !== runtimeBinding(provider?.config)) return null;
        const state = provider?.config.antigravityQuotaHealth?.models?.[task.model];
        if (provider?.config.isArchived || !cooldownProbeEligible(provider?.config, state) || cooldownVersion(state) !== task.version) return null;
        return provider;
    }

    async acquireAntigravityCooldownProbeSlot(task) {
        const provider = this.getAntigravityCooldownProbeTarget(task);
        if (!provider) return null;
        if (this.coordination) {
            // Deliberately omit requestedModel: only this maintenance lease bypasses
            // the model cooldown; the ordinary shared credential capacity still applies.
            const lease = await this.coordination.acquire([{
                providerType: MODEL_PROVIDER.ANTIGRAVITY, uuid: task.uuid,
                concurrencyLimit: parseInt(provider.config.concurrencyLimit || 0)
            }]);
            return lease ? () => this.coordination.release(lease.leaseId) : null;
        }
        const limit = parseInt(provider.config.concurrencyLimit || 0);
        if (limit > 0 && provider.state.activeCount >= limit) return null;
        provider.state.activeCount++;
        return () => this._releaseLocalAccountSlot(MODEL_PROVIDER.ANTIGRAVITY, task.uuid, provider);
    }

    async applyAntigravityCooldownProbeResult(task, result, redisSnapshot, startedAt) {
        let provider = this.getAntigravityCooldownProbeTarget(task);
        if (!provider || (!result.success && !result.recoveryTime)) return false;
        const state = provider.config.antigravityQuotaHealth.models[task.model];
        const next = versionCooldown(result.success ? {
            isHealthy: true, lastErrorTime: null, lastErrorMessage: null,
            scheduledRecoveryTime: null, source: 'cooldown_probe', recoversVersion: task.version
        } : {
            ...state, isHealthy: false, lastErrorTime: new Date(startedAt).toISOString(),
            lastErrorMessage: '429 Too Many Requests - model cooldown',
            scheduledRecoveryTime: result.recoveryTime, source: 'upstream_429'
        }, startedAt);
        next.supersedesVersion = task.version;
        if (this.coordination) {
            if (this.protectedRuntime && !redisSnapshot?.probeOwner) return false;
            if (!redisSnapshot || !await this.coordination.compareProviderModelCooldown(
                MODEL_PROVIDER.ANTIGRAVITY, task.uuid, task.canonical, redisSnapshot, next, task.scope ?? task.generation, redisSnapshot.probeOwner || '')) return false;
            provider = this.getAntigravityCooldownProbeTarget(task);
            if (!provider) {
                // Configuration/state may change while Redis CAS is in flight.
                // Restore the current cooldown only if our CAS still owns Redis.
                const currentState = this._findProvider(MODEL_PROVIDER.ANTIGRAVITY, task.uuid)
                    ?.config.antigravityQuotaHealth?.models?.[task.model];
                if (currentState?.isHealthy === false && runtimeBinding(this._findProvider(MODEL_PROVIDER.ANTIGRAVITY, task.uuid)?.config) === task.generation) {
                    const current = await this.coordination.getProviderModelCooldown(MODEL_PROVIDER.ANTIGRAVITY, task.uuid, task.canonical, task.scope ?? task.generation);
                    if (current.revision && JSON.parse(current.revision).version === next.version) {
                        await this.coordination.compareProviderModelCooldown(MODEL_PROVIDER.ANTIGRAVITY, task.uuid, task.canonical, current, {
                            ...currentState, version: cooldownVersion(currentState),
                            updatedAt: currentState.updatedAt || currentState.lastErrorTime || new Date(startedAt).toISOString()
                        }, task.scope ?? task.generation);
                    }
                }
                return false;
            }
        }
        provider.config.antigravityQuotaHealth.models[task.model] = next;
        this.invalidateAntigravityAvailability(task.canonical);
        this._notifyGeminiElasticWaiters(MODEL_PROVIDER.ANTIGRAVITY);
        this._debouncedSave(MODEL_PROVIDER.ANTIGRAVITY);
        if (this.persistenceEnabled) {
            try {
                await this._flushPendingSaves({ throwOnError: true });
            } catch (error) {
                // Keep the pair retryable after a failed durable update. Never
                // roll back over a newer business request's state.
                if (provider.config.antigravityQuotaHealth.models[task.model]?.version === next.version) {
                    const rollback = versionCooldown({ ...state, source: 'cooldown_probe_rollback', supersedesVersion: next.version }, startedAt);
                    provider.config.antigravityQuotaHealth.models[task.model] = rollback;
                    this.invalidateAntigravityAvailability(task.canonical);
                    this._debouncedSave(MODEL_PROVIDER.ANTIGRAVITY);
                    if (this.coordination) {
                        const current = await this.coordination.getProviderModelCooldown(MODEL_PROVIDER.ANTIGRAVITY, task.uuid, task.canonical, task.scope ?? task.generation);
                        if (current.revision && JSON.parse(current.revision).version === next.version) {
                            await this.coordination.compareProviderModelCooldown(MODEL_PROVIDER.ANTIGRAVITY, task.uuid, task.canonical, current, rollback, task.scope ?? task.generation);
                        }
                    }
                }
                throw error;
            }
        }
        return provider.config.antigravityQuotaHealth.models[task.model]?.version === next.version;
    }

    markCodexQuotaBucketUnhealthy(providerType, providerConfig, bucket, errorMessage = null, recoveryTime = null, upstreamReason = null) {
        if (!providerConfig?.uuid || !isCodexProviderType(providerType)) {
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;

        const persistedQuotaHealth = provider.config.codexQuotaHealth;
        if (!persistedQuotaHealth || typeof persistedQuotaHealth !== 'object' || Array.isArray(persistedQuotaHealth)) {
            let normalizedQuotaHealth = {};
            if (typeof persistedQuotaHealth === 'string') {
                try {
                    const parsed = JSON.parse(persistedQuotaHealth);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) normalizedQuotaHealth = parsed;
                } catch {
                    this._log('warn', `Invalid persisted Codex quota health state for ${this._getDisplayName(provider.config)}; resetting state`);
                }
            }
            provider.config.codexQuotaHealth = normalizedQuotaHealth;
        }
        const recoveryIso = recoveryTime ? new Date(recoveryTime).toISOString() : null;
        const existingBucket = provider.config.codexQuotaHealth[bucket];
        const shared = upstreamReason === 'subscription_sharing_usage_limit_exceeded' && recoveryIso;
        if (shared && getCodexSharedQuotaRecovery(provider.config) >= Date.parse(recoveryIso)) return;
        if (!shared && existingBucket?.isHealthy === false
            && (existingBucket.lastErrorMessage || null) === (errorMessage || null)
            && (existingBucket.scheduledRecoveryTime || null) === recoveryIso) {
            return;
        }
        if (shared) {
            provider.config.codexQuotaHealth.sharing = {
                isHealthy: false, scheduledRecoveryTime: recoveryIso,
                reasonCode: upstreamReason, updatedAt: new Date().toISOString()
            };
        }
        provider.config.codexQuotaHealth[bucket] = {
            ...(provider.config.codexQuotaHealth[bucket] || {}),
            isHealthy: false,
            lastErrorTime: new Date().toISOString(),
            lastErrorMessage: errorMessage || null,
            scheduledRecoveryTime: recoveryIso,
            reasonCode: 'CODEX_QUOTA_EXHAUSTED',
            updatedAt: new Date().toISOString()
        };
        provider.config.lastUsed = new Date().toISOString();
        this._log('warn', `Marked Codex quota bucket ${bucket} as unhealthy for ${this._getDisplayName(provider.config)} (${providerType}). Reason: ${errorMessage || 'Quota exhausted'}`);
        this._debouncedSave(providerType);
    }

    markCodexRateLimitCooldown(providerType, providerConfig, bucket, errorMessage = null, recoveryTime = null) {
        if (!providerConfig?.uuid || !isCodexProviderType(providerType)) return;

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;

        const persistedCooldownState = provider.config.codexRateLimitCooldown;
        if (!persistedCooldownState || typeof persistedCooldownState !== 'object' || Array.isArray(persistedCooldownState)) {
            let normalizedCooldownState = {};
            if (typeof persistedCooldownState === 'string') {
                try {
                    const parsed = JSON.parse(persistedCooldownState);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        normalizedCooldownState = parsed;
                    }
                } catch {
                    this._log('warn', `Invalid persisted Codex rate-limit cooldown state for ${this._getDisplayName(provider.config)}; resetting state`);
                }
            }
            provider.config.codexRateLimitCooldown = normalizedCooldownState;
        }
        const recoveryIso = recoveryTime ? new Date(recoveryTime).toISOString() : null;
        const existingBucket = provider.config.codexRateLimitCooldown[bucket];
        if (existingBucket?.isCoolingDown === true
            && (existingBucket.lastErrorMessage || null) === (errorMessage || null)
            && (existingBucket.scheduledRecoveryTime || null) === recoveryIso) {
            return;
        }
        provider.config.codexRateLimitCooldown[bucket] = {
            ...(provider.config.codexRateLimitCooldown[bucket] || {}),
            isCoolingDown: true,
            lastErrorTime: new Date().toISOString(),
            lastErrorMessage: errorMessage || null,
            scheduledRecoveryTime: recoveryIso,
            source: 'upstream_429'
        };
        provider.config.lastUsed = new Date().toISOString();
        this._log('warn', `Marked Codex ${bucket} rate-limit cooldown for ${this._getDisplayName(provider.config)} (${providerType}) until ${provider.config.codexRateLimitCooldown[bucket].scheduledRecoveryTime || 'manual recovery'}`);
        this._debouncedSave(providerType);
    }

    markCodexQuotaBucketHealthy(providerType, providerConfig, bucket) {
        if (!providerConfig?.uuid || !isCodexProviderType(providerType)) {
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        const quotaState = provider?.config?.codexQuotaHealth?.[bucket];
        if (!provider || quotaState?.isHealthy !== false) return;

        provider.config.codexQuotaHealth[bucket] = {
            ...quotaState,
            isHealthy: true,
            lastErrorTime: null,
            lastErrorMessage: null,
            scheduledRecoveryTime: null,
            reasonCode: null,
            updatedAt: new Date().toISOString()
        };
        this._log('info', `Recovered Codex quota bucket ${bucket} for ${this._getDisplayName(provider.config)} (${providerType})`);
        this._debouncedSave(providerType);
    }

    syncCodexQuotaHealth(providerType, providerConfig, quotaHealth) {
        if (!providerConfig?.uuid || !isCodexProviderType(providerType) || !quotaHealth || typeof quotaHealth !== 'object') {
            return null;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return null;

        const nextQuotaHealth = {
            ...quotaHealth,
            general: quotaHealth.general ? { ...quotaHealth.general } : quotaHealth.general
        };
        const currentQuotaHealth = provider.config.codexQuotaHealth || {};
        if (currentQuotaHealth.sharing) nextQuotaHealth.sharing = currentQuotaHealth.sharing;
        else delete nextQuotaHealth.sharing;
        const updatedAt = new Date().toISOString();
        if (nextQuotaHealth.general && JSON.stringify(currentQuotaHealth.general || null) !== JSON.stringify(nextQuotaHealth.general)) {
            nextQuotaHealth.general.updatedAt = updatedAt;
        }
        if (JSON.stringify(currentQuotaHealth) === JSON.stringify(nextQuotaHealth)) {
            return provider.config.codexQuotaHealth;
        }

        provider.config.codexQuotaHealth = nextQuotaHealth;
        if (providerConfig !== provider.config) {
            providerConfig.codexQuotaHealth = nextQuotaHealth;
        }
        this._debouncedSave(providerType);
        return nextQuotaHealth;
    }

    syncAntigravityQuotaHealth(providerType, providerConfig, quotaHealth) {
        if (!providerConfig?.uuid || !isAntigravityProviderType(providerType) || !quotaHealth || typeof quotaHealth !== 'object') {
            return null;
        }
        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return null;

        const nextQuotaHealth = {
            families: { ...(quotaHealth.families || {}) },
            models: { ...(quotaHealth.models || {}) }
        };
        // Usage refreshes can finish with snapshots captured before a probe or a
        // new 429. Preserve versioned model state using the worker merge rules.
        const versionedModels = Object.fromEntries(Object.entries(provider.config.antigravityQuotaHealth?.models || {})
            .filter(([, state]) => state?.version));
        nextQuotaHealth.models = mergeQuotaState({ models: versionedModels }, { models: nextQuotaHealth.models }).models;
        if (JSON.stringify(provider.config.antigravityQuotaHealth || null) === JSON.stringify(nextQuotaHealth)) {
            return provider.config.antigravityQuotaHealth;
        }
        provider.config.antigravityQuotaHealth = nextQuotaHealth;
        if (providerConfig !== provider.config) providerConfig.antigravityQuotaHealth = nextQuotaHealth;
        this._debouncedSave(providerType);
        return nextQuotaHealth;
    }

    syncAntigravityPlan(providerType, providerConfig, plan) {
        const normalizedPlan = String(plan || '').trim();
        if (
            !providerConfig?.uuid
            || !isAntigravityProviderType(providerType)
            || !normalizedPlan
            || normalizedPlan.toLowerCase() === 'unknown'
        ) {
            return null;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return null;
        if (provider.config.lastKnownAntigravityPlan === normalizedPlan) {
            return normalizedPlan;
        }

        const updatedAt = new Date().toISOString();
        provider.config.lastKnownAntigravityPlan = normalizedPlan;
        provider.config.lastKnownAntigravityPlanUpdatedAt = updatedAt;
        if (providerConfig !== provider.config) {
            providerConfig.lastKnownAntigravityPlan = normalizedPlan;
            providerConfig.lastKnownAntigravityPlanUpdatedAt = updatedAt;
        }
        this._debouncedSave(providerType);
        return normalizedPlan;
    }

    _markProviderHealthyState(providerType, providerConfig) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in provider health update');
            return null;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (isOpenAIQuotaRecoveryPending(providerType, provider?.config)) return null;
        if (provider) {
            const wasHealthy = provider.config.isHealthy;
            let captured = providerConfig._runtimeState ? providerConfig : this.getCapturedProviderConfig(providerType, providerConfig.uuid);
            // Standalone synchronous legacy callers historically supplied UUID
            // only. Protected/asynchronous request paths require their capture.
            if (!captured._runtimeState && !this.protectedRuntime && !requestContext.storage.getStore()) captured = this.captureProviderConfig(provider.config);
            applyObservedHealthRecovery(provider.config, captured, { ...provider.config,
                isHealthy: true, errorCount: 0, lastErrorTime: null, lastErrorMessage: null,
                scheduledRecoveryTime: null, lastHealthStateTime: new Date().toISOString() });
            provider.config._lastSelectionSeq = 0;
            if (!wasHealthy && provider.config.isHealthy) {
                this._logHealthStatusChange(providerType, provider.config, 'unhealthy', 'healthy', null);
            }
            return provider;
        }
        return null;
    }

    /** Records a completed successful business request without changing routing or token-refresh timestamps. */
    markProviderRequestSucceeded(providerType, providerConfig) {
        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;
        if (!safeCount((provider.config.usageCount ?? 0) + 1)) {
            this.statePersistenceFailure ||= Object.assign(stateError('scheduling counter overflow'), { code: 'PROVIDER_STATE_COUNTER_OVERFLOW' });
            this.unprovenRuntimeProviders.add(`${providerType}/${provider.config.uuid}`);
            // Keep the independent completed-request accounting path running;
            // quarantine scheduling and make final close fail instead of rounding.
            return false;
        }
        this._markProviderHealthyState(providerType, providerConfig);
        provider.config.usageCount = (provider.config.usageCount || 0) + 1;
        provider.config.lastSuccessTime = new Date().toISOString();
        this._log('debug', `Recorded successful request for ${this._getDisplayName(provider.config)} (${providerType})`);
        this._debouncedSave(providerType);
    }

    /** Records a completed successful health check without changing usage, LRU, or refresh state. */
    markProviderHealthCheckSucceeded(providerType, providerConfig, healthCheckModel = null) {
        const provider = this._markProviderHealthyState(providerType, providerConfig);
        if (!provider) return;
        provider.config.lastHealthCheckTime = new Date().toISOString();
        if (healthCheckModel) provider.config.lastHealthCheckModel = healthCheckModel;
        this._log('debug', `Recorded successful health check for ${this._getDisplayName(provider.config)} (${providerType})`);
        this._debouncedSave(providerType);
    }

    /** Records a completed failed health check without polluting business-use or token-refresh fields. */
    markProviderHealthCheckFailed(providerType, providerConfig, errorMessage = null, healthCheckModel = null, immediate = false) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in markProviderHealthCheckFailed');
            return;
        }
        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (!provider) return;
        if (isOpenAIQuotaRecoveryPending(providerType, provider.config)) return;

        if (isCodexProviderType(providerType) && isCodexQuotaExhaustionMessage(errorMessage)) {
            this._log('info', `Ignoring Codex quota exhaustion as provider health failure for ${this._getDisplayName(provider.config)}`);
            return;
        }

        const wasHealthy = provider.config.isHealthy;
        const now = Date.now();
        const lastErrorTime = provider.config.lastErrorTime ? Date.parse(provider.config.lastErrorTime) : 0;
        if (!immediate && isTransientProviderJitterError(errorMessage)) {
            provider.config.lastErrorTime = new Date(now).toISOString();
            provider.config.lastErrorMessage = errorMessage || provider.config.lastErrorMessage || null;
            provider.config.lastHealthStateTime = new Date(now).toISOString();
            provider.config.lastHealthCheckTime = new Date(now).toISOString();
            if (healthCheckModel) provider.config.lastHealthCheckModel = healthCheckModel;
            this._log('info', `Skipping health-check errorCount for transient jitter on ${this._getDisplayName(provider.config)}`);
            this._debouncedSave(providerType);
            return;
        }
        noteHealthFailure(provider.config);
        if (immediate) provider.config.scheduledRecoveryTime = null;
        if (immediate) {
            provider.config.errorCount = this.maxErrorCount;
            provider.config.isHealthy = false;
        } else {
            provider.config.errorCount = now - lastErrorTime > 10_000
                ? 1
                : (provider.config.errorCount || 0) + 1;
            if (this.maxErrorCount > 0 && provider.config.errorCount >= this.maxErrorCount) {
                provider.config.isHealthy = false;
            }
        }
        provider.config.lastErrorTime = new Date(now).toISOString();
        provider.config.lastErrorMessage = errorMessage || provider.config.lastErrorMessage || null;
        provider.config.lastHealthStateTime = new Date(now).toISOString();
        provider.config.lastHealthCheckTime = new Date(now).toISOString();
        if (healthCheckModel) provider.config.lastHealthCheckModel = healthCheckModel;
        if (wasHealthy && provider.config.isHealthy === false) {
            this._logHealthStatusChange(providerType, provider.config, 'healthy', 'unhealthy', errorMessage);
        }
        this._debouncedSave(providerType);
    }

    /**
     * Backward-compatible wrapper. New code should use the explicit business/health-check methods above.
     */
    markProviderHealthy(providerType, providerConfig, resetUsageCount = false, healthCheckModel = null) {
        if (healthCheckModel) {
            this.markProviderHealthCheckSucceeded(providerType, providerConfig, healthCheckModel);
            return;
        }
        if (resetUsageCount) {
            if (this.protectedRuntime) throw stateError('unproved protected usage reset');
            const provider = this._markProviderHealthyState(providerType, providerConfig);
            if (!provider) return;
            provider.config.usageCount = 0;
            rotateRuntimeState(provider.config);
            if (this.persistenceEnabled) this.publishProviderConfig(providerType,
                this.providerStatus[providerType].map(item => item.config), { action: 'sync', changedUuids: [providerConfig.uuid] });
            this._debouncedSave(providerType);
            return;
        }
        this.markProviderRequestSucceeded(providerType, providerConfig);
    }

    /**
     * 重置提供商的刷新状态（needsRefresh 和 refreshCount）
     * 并将其标记为健康，以便立即投入使用
     * @param {string} providerType - 提供商类型
     * @param {string} uuid - 提供商 UUID
     */
    resetProviderRefreshStatus(providerType, uuid, captured = null) {
        if (!providerType || !uuid) {
            this._log('error', 'Invalid parameters in resetProviderRefreshStatus');
            return;
        }

        const snapshot = captured?._runtimeState ? { uuid, _runtimeState: captured._runtimeState } : this.getCapturedProviderConfig(providerType, uuid);
        const provider = this.protectedRuntime ? this._findProviderForUpdate(providerType, snapshot) : this._findProvider(providerType, uuid);
        if (provider) {
            // A token refresh for the same subject is not a manual account reset.
            if (!this.protectedRuntime) rotateRuntimeState(provider.config);
            provider.config.needsRefresh = false;
            provider.config.refreshCount = 0;
            provider.config.lastRefreshTime = Date.now(); // 显式重置时也更新刷新时间
            // 标记为健康，以便立即投入使用
            this._log('info', `Reset refresh status and marked healthy for provider ${this._getDisplayName(provider.config)} (${providerType})`);

            if (this.persistenceEnabled && !this.protectedRuntime) this.publishProviderConfig(providerType,
                this.providerStatus[providerType].map(item => item.config), { action: 'sync', changedUuids: [uuid] });
            this._debouncedSave(providerType);
        }
    }

    /**
     * 重置提供商的计数器（错误计数和使用计数）
     * @param {string} providerType - The type of the provider.
     * @param {object} providerConfig - The configuration of the provider to mark.
     */
    resetProviderCounters(providerType, providerConfig) {
        if (this.protectedRuntime) throw stateError('unproved reset of a protected identity');
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in resetProviderCounters');
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            provider.config.errorCount = 0;
            provider.config.usageCount = 0;
            rotateRuntimeState(provider.config);
            provider.config.isHealthy = true;
            provider.config.lastErrorTime = null;
            provider.config.lastErrorMessage = null;
            provider.config.lastHealthStateTime = new Date().toISOString();
            provider.config._lastSelectionSeq = 0;
            this._log('info', `Reset provider counters: ${this._getDisplayName(provider.config)} for type ${providerType}`);
            
            if (this.persistenceEnabled) this.publishProviderConfig(providerType,
                this.providerStatus[providerType].map(item => item.config), { action: 'sync', changedUuids: [providerConfig.uuid] });
            this._debouncedSave(providerType);
        }
    }

    /**
     * 重置特定类型的所有提供商健康状态
     * @param {string} providerType - 提供商类型
     */
    resetAllHealthInType(providerType) {
        if (this.protectedRuntime) throw stateError('unproved reset of protected identities');
        const pool = this.providerStatus[providerType];
        if (!pool) return;

        pool.forEach(provider => {
            if (provider.config.isArchived) return;
            rotateRuntimeState(provider.config);
            provider.config.isHealthy = true;
            provider.config.errorCount = 0;
            provider.config.lastErrorTime = null;
            provider.config.lastErrorMessage = null;
            provider.config.lastHealthStateTime = new Date().toISOString();
            provider.config.refreshCount = 0;
            provider.config.needsRefresh = false;
        });

        this._log('info', `Reset all health status for type ${providerType}`);
        if (this.persistenceEnabled) this.publishProviderConfig(providerType,
            this.providerStatus[providerType].map(item => item.config), { action: 'sync' });
        this._debouncedSave(providerType);
    }

    /**
     * 禁用指定提供商
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置
     */
    disableProvider(providerType, providerConfig) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in disableProvider');
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            provider.config.isDisabled = true;
            this._log('info', `Disabled provider: ${this._getDisplayName(providerConfig)} for type ${providerType}`);
            this._debouncedSave(providerType);
        }
    }

    /**
     * 启用指定提供商
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置
     */
    enableProvider(providerType, providerConfig) {
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in enableProvider');
            return;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            if (provider.config.isArchived) return;
            provider.config.isDisabled = false;
            this._syncProviderBalanceOnEnable(providerType, provider);
            this._log('info', `Enabled provider: ${this._getDisplayName(providerConfig)} for type ${providerType}`);
            this._debouncedSave(providerType);
        }
    }

    /**
     * 刷新指定提供商的 UUID
     * 用于在认证错误（如 401）时更换 UUID，以便重新尝试
     * @param {string} providerType - 提供商类型
     * @param {object} providerConfig - 提供商配置（包含当前 uuid）
     * @returns {string|null} 新的 UUID，如果失败则返回 null
     */
    refreshProviderUuid(providerType, providerConfig) {
        if (this.protectedRuntime) throw stateError('UUID rotation requires trusted state-scope continuity');
        if (!providerConfig?.uuid) {
            this._log('error', 'Invalid providerConfig in refreshProviderUuid');
            return null;
        }

        const provider = this._findProviderForUpdate(providerType, providerConfig);
        if (provider) {
            const oldUuid = provider.config.uuid;
            // 生成新的 UUID
            const newUuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
                const r = Math.random() * 16 | 0;
                const v = c === 'x' ? r : (r & 0x3 | 0x8);
                return v.toString(16);
            });
            
            // 更新 provider 的 UUID
            provider.uuid = newUuid;
            provider.config.uuid = newUuid;
            invalidateServiceAdapter(providerType, oldUuid);
            invalidateServiceAdapter(providerType, newUuid);
            
            // 同时更新 providerPools 中的原始数据
            const poolArray = this.providerPools[providerType];
            if (poolArray) {
                const originalProvider = poolArray.find(p => p.uuid === oldUuid);
                if (originalProvider) {
                    originalProvider.uuid = newUuid;
                }
            }
            
            this._log('info', `Refreshed provider UUID for ${this._getDisplayName(provider.config)}: ${oldUuid} -> ${newUuid} for type ${providerType}`);
            this._debouncedSave(providerType);
            
            return newUuid;
        }
        
        this._log('warn', `Provider not found for UUID refresh: ${this._getDisplayName(providerConfig)} in ${providerType}`);
        return null;
    }

    /**
     * 检查并恢复已到恢复时间的提供商
     * @param {string} [providerType] - 可选，指定要检查的提供商类型。如果不提供，检查所有类型
     * @private
     */
    _checkAndRecoverScheduledProviders(providerType = null) {
        const now = new Date();
        const typesToCheck = providerType ? [providerType] : Object.keys(this.providerStatus);
        
        for (const type of typesToCheck) {
            const providers = this.providerStatus[type] || [];
            for (const providerStatus of providers) {
                const config = providerStatus.config;
                
                // A request for B can sweep all of A's buckets. A held or
                // archived account cannot create old-generation events here.
                if (config.isArchived || !this.isSelectableRuntime(type, providerStatus.uuid)) continue;
                // 检查是否有 scheduledRecoveryTime 且已到恢复时间
                if (config.scheduledRecoveryTime && !config.isHealthy) {
                    const recoveryTime = new Date(config.scheduledRecoveryTime);
                    if (now >= recoveryTime) {
                        this._log('info', `Auto-recovering provider ${this._getDisplayName(config)} (${type}). Scheduled recovery time reached: ${recoveryTime.toISOString()}`);
                        
                        // 恢复健康状态
                        config.isHealthy = true;
                        config.errorCount = 0;
                        config.lastErrorTime = null;
                        config.lastErrorMessage = null;
                        config.lastHealthStateTime = new Date().toISOString();
                        config.scheduledRecoveryTime = null; // 清除恢复时间
                        
                        // 保存更改
                        this._debouncedSave(type);
                    }
                }

                if (isCodexProviderType(type) && config.codexQuotaHealth && typeof config.codexQuotaHealth === 'object') {
                    let recoveredBucket = false;
                    for (const [bucket, quotaState] of Object.entries(config.codexQuotaHealth)) {
                        if (quotaState?.isHealthy !== false || !quotaState?.scheduledRecoveryTime) {
                            continue;
                        }
                        const recoveryTime = new Date(quotaState.scheduledRecoveryTime);
                        if (Number.isFinite(recoveryTime.getTime()) && now >= recoveryTime) {
                            config.codexQuotaHealth[bucket] = {
                                ...quotaState,
                                isHealthy: true,
                                lastErrorTime: null,
                                lastErrorMessage: null,
                                scheduledRecoveryTime: null
                            };
                            recoveredBucket = true;
                            this._log('info', `Auto-recovering Codex quota bucket ${bucket} for ${this._getDisplayName(config)} (${type}). Scheduled recovery time reached: ${recoveryTime.toISOString()}`);
                        }
                    }
                    if (recoveredBucket) {
                        this._debouncedSave(type);
                    }
                }

                if (isCodexProviderType(type) && config.codexRateLimitCooldown && typeof config.codexRateLimitCooldown === 'object') {
                    let recoveredRateLimit = false;
                    for (const [bucket, state] of Object.entries(config.codexRateLimitCooldown)) {
                        const recoveryTime = new Date(state?.scheduledRecoveryTime || '');
                        if (state?.isCoolingDown === true && Number.isFinite(recoveryTime.getTime()) && now >= recoveryTime) {
                            delete config.codexRateLimitCooldown[bucket];
                            recoveredRateLimit = true;
                            this._log('info', `Auto-recovered Codex ${bucket} rate-limit cooldown for ${this._getDisplayName(config)} (${type})`);
                        }
                    }
                    if (recoveredRateLimit) this._debouncedSave(type);
                }

                if (isAntigravityProviderType(type) && config.antigravityQuotaHealth && typeof config.antigravityQuotaHealth === 'object') {
                    let recoveredAntigravityQuota = false;
                    const families = config.antigravityQuotaHealth.families || {};
                    const models = config.antigravityQuotaHealth.models || {};
                    for (const [family, state] of Object.entries(families)) {
                        const recoveryTime = Date.parse(state?.scheduledRecoveryTime || '');
                        if (state?.isHealthy === false && Number.isFinite(recoveryTime) && now.getTime() >= recoveryTime) {
                            delete families[family];
                            recoveredAntigravityQuota = true;
                            this._log('info', `Auto-recovered Antigravity family quota ${family} for ${this._getDisplayName(config)}`);
                        }
                    }
                    for (const [model, state] of Object.entries(models)) {
                        const recoveryTime = Date.parse(state?.scheduledRecoveryTime || '');
                        if (state?.isHealthy === false && Number.isFinite(recoveryTime) && now.getTime() >= recoveryTime) {
                            delete models[model];
                            recoveredAntigravityQuota = true;
                            this._log('info', `Auto-recovered Antigravity model quota ${model} for ${this._getDisplayName(config)}`);
                        }
                    }
                    config.antigravityQuotaHealth.families = families;
                    config.antigravityQuotaHealth.models = models;
                    if (recoveredAntigravityQuota) this._debouncedSave(type);
                }
            }
        }

    }

    reconcileProviderForRouting(providerType, uuid) {
        const provider = this._findProvider(providerType, uuid);
        if (!provider) return { status: 'missing', provider: null };
        const before = {
            isHealthy: provider.config.isHealthy,
            scheduledRecoveryTime: provider.config.scheduledRecoveryTime || null
        };
        this._checkAndRecoverScheduledProviders(providerType);
        const after = {
            isHealthy: provider.config.isHealthy,
            scheduledRecoveryTime: provider.config.scheduledRecoveryTime || null
        };
        return {
            status: before.isHealthy !== after.isHealthy || before.scheduledRecoveryTime !== after.scheduledRecoveryTime
                ? 'recovered'
                : 'unchanged',
            provider,
            before,
            after
        };
    }

    /**
     * Performs initial (startup) health checks on selected providers.
     * Respects SCHEDULED_HEALTH_CHECK.providerTypes configuration.
     * Called once at server startup.
     *
     * 设计决策：如果没有选择任何 provider types，则不进行检查任何 provider。
     * 这是有意为之的设计 - 如果用户没有明确选择，则不需要自动健康检查。
     * 区别于原来的逻辑（检查所有 provider），现在的行为更符合用户预期。
     */
    async performInitialHealthChecks() {
        const scheduledConfig = this.globalConfig?.SCHEDULED_HEALTH_CHECK;
        const selectedProviderTypes = scheduledConfig?.providerTypes;
        
        // 如果没有选择任何 provider types，不进行检查
        // 设计决策：如果用户没有选择任何 provider，明确不执行健康检查是合理的
        if (!Array.isArray(selectedProviderTypes) || selectedProviderTypes.length === 0) {
            return;
        }
        
        this._log('info', 'Performing health checks on selected providers...');
        const now = new Date();
        
        // 首先检查并恢复已到恢复时间的提供商
        this._checkAndRecoverScheduledProviders();
        
        for (const providerType in this.providerStatus) {
            // Only check selected provider types
            if (!selectedProviderTypes.includes(providerType)) {
                continue;
            }
            
            for (const providerStatus of this.providerStatus[providerType]) {
                const providerConfig = this.captureProviderConfig(providerStatus.config);

                const quotaCooldown = getCodexAutomaticHealthCheckCooldown(providerType, providerConfig);
                if (quotaCooldown) {
                    const recoveryDescription = quotaCooldown.recoveryTime || 'usage refresh provides a valid recovery time';
                    this._log('debug', `Skipping startup health check for ${this._getDisplayName(providerConfig)} (${providerType}): general quota exhausted; waiting until ${recoveryDescription}`);
                    continue;
                }

                // 如果提供商有 scheduledRecoveryTime 且未到恢复时间，跳过健康检查
                if (providerConfig.scheduledRecoveryTime && !providerConfig.isHealthy) {
                    const recoveryTime = new Date(providerConfig.scheduledRecoveryTime);
                    if (now < recoveryTime) {
                        this._log('debug', `Skipping health check for ${this._getDisplayName(providerConfig)} (${providerType}). Waiting for scheduled recovery at ${recoveryTime.toISOString()}`);
                        continue;
                    }
                }

                // Only attempt to health check unhealthy providers after a certain interval
                if (!providerStatus.config.isHealthy && providerStatus.config.lastErrorTime &&
                    (now.getTime() - new Date(providerStatus.config.lastErrorTime).getTime() < this.healthCheckInterval)) {
                    this._log('debug', `Skipping health check for ${this._getDisplayName(providerConfig)} (${providerType}). Last error too recent.`);
                    continue;
                }

                try {
                    // Perform actual health check based on provider type
                    const healthResult = await this._checkProviderHealth(providerType, providerConfig);
                    
                    if (healthResult?.skipped) continue;
                    if (healthResult === null) {
                        this._log('debug', `Health check for ${this._getDisplayName(providerConfig)} (${providerType}) skipped: Check not implemented.`);
                        this.markProviderHealthCheckSucceeded(providerType, providerConfig);
                        continue;
                    }
                    
                    if (healthResult.success) {
                        if (!providerStatus.config.isHealthy) {
                            // Provider was unhealthy but is now healthy
                            // 恢复健康时不重置使用计数，保持原有值
                            if (!healthResult.reused) this.markProviderHealthCheckSucceeded(providerType, providerConfig, healthResult.modelName);
                            this._log('info', `Health check for ${this._getDisplayName(providerConfig)} (${providerType}): Marked Healthy (actual check)`);
                        } else {
                            // Provider was already healthy and still is
                            // 只在初始化时重置使用计数
                            if (!healthResult.reused) this.markProviderHealthCheckSucceeded(providerType, providerConfig, healthResult.modelName);
                            this._log('debug', `Health check for ${this._getDisplayName(providerConfig)} (${providerType}): Still Healthy`);
                        }
                    } else {
                        // Provider is not healthy
                        this._log('warn', `Health check for ${this._getDisplayName(providerConfig)} (${providerType}) failed: ${healthResult.errorMessage || 'Provider is not responding correctly.'}`);
                        if (!healthResult.reused) {
                            this.markProviderHealthCheckFailed(providerType, providerConfig, healthResult.errorMessage, healthResult.modelName);
                        }
                    }

                } catch (error) {
                    this._log('error', `Health check for ${this._getDisplayName(providerConfig)} (${providerType}) failed: ${error.message}`);
                    // If a health check fails, mark it unhealthy, which will update error count and lastErrorTime
                    this.markProviderHealthCheckFailed(providerType, providerConfig, error.message, null);
                }
            }
        }
    }

    /**
     * Performs scheduled health checks on all providers.
     * This method is designed to be called periodically to proactively check provider health.
     * It respects provider-level isDisabled flag.
     */
    async performHealthChecks() {
        this._sweepStuckNeedsRefresh();
        const scheduledConfig = this.globalConfig?.SCHEDULED_HEALTH_CHECK;
        const checkStartTime = Date.now();
        
        // Check if scheduled health checks are disabled
        if (!scheduledConfig?.enabled) {
            this._log('debug', '[ScheduledHealthCheck] Scheduled health checks are disabled via configuration');
            return;
        }
        
        // Get selected provider types
        let selectedProviderTypes = scheduledConfig?.providerTypes;
        
        // Validate providerTypes is an array
        if (!Array.isArray(selectedProviderTypes) || selectedProviderTypes.length === 0) {
            this._log('info', '[ScheduledHealthCheck] No provider types selected, skipping health check');
            return;
        }

        this._checkAndRecoverScheduledProviders();
        
        // Count providers to be checked
        let totalProviders = 0;
        let skippedCount = 0;
        let providersToCheck = [];
        
        for (const providerType in this.providerStatus) {
            // Only check selected provider types
            if (!selectedProviderTypes.includes(providerType)) {
                this._log('debug', `[ScheduledHealthCheck] Skipping provider type ${providerType}: not in selected types`);
                continue;
            }
            
            for (const provider of this.providerStatus[providerType]) {
                // Skip manually disabled providers
                if (provider.config.isArchived || provider.config.isDisabled === true) {
                    skippedCount++;
                    this._log('debug', `[ScheduledHealthCheck] Skipping ${this._getDisplayName(provider.config)} (${providerType}): manually disabled`);
                    continue;
                }

                const quotaCooldown = getCodexAutomaticHealthCheckCooldown(providerType, provider.config);
                if (quotaCooldown) {
                    skippedCount++;
                    const recoveryDescription = quotaCooldown.recoveryTime || 'usage refresh provides a valid recovery time';
                    this._log('info', `[ScheduledHealthCheck] Skipping ${this._getDisplayName(provider.config)} (${providerType}): general quota exhausted; waiting until ${recoveryDescription}`);
                    continue;
                }
                
                totalProviders++;
                providersToCheck.push({ providerType, provider, uuid: provider.config.uuid, customName: provider.config.customName });
            }
        }
        
        this._log('info', `[ScheduledHealthCheck] Starting scheduled health checks: ${totalProviders} provider(s) to check, ${skippedCount} skipped (interval: ${scheduledConfig.interval}ms, types: ${selectedProviderTypes.join(', ')})`);
        
        let successCount = 0;
        let failCount = 0;
        
        for (const { providerType, provider, uuid, customName } of providersToCheck) {
            const providerCheckStart = Date.now();
            const capturedCheckConfig = this.captureProviderConfig(provider.config);
            const baseProviderType = this._getBaseProviderType(providerType);
            const checkModelName = provider.config.checkModelName || 
                                ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[providerType] || 
                                ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[baseProviderType] || 
                                'unknown';
            const displayName = this._getDisplayName(provider.config);

            try {
                // Perform health check (health check is based on providerTypes configuration, not per-provider checkHealth flag)
                const result = await this._checkProviderHealth(providerType, capturedCheckConfig);
                const checkDuration = Date.now() - providerCheckStart;
                if (result?.skipped) { skippedCount++; continue; }
                
                if (!result.success) {
                    // Provider is unhealthy
                    failCount++;
                    this._log('warn', `[ScheduledHealthCheck] ${displayName} (${providerType}) FAILED: ${result.errorMessage || 'Provider is not responding correctly.'} (${checkDuration}ms)`);
                    if (!result.reused) {
                        this.markProviderHealthCheckFailed(providerType, capturedCheckConfig, result.errorMessage, result.modelName, true);
                    }
                } else {
                    // Provider is healthy
                    successCount++;
                    this._log('info', `[ScheduledHealthCheck] ${displayName} (${providerType}) PASSED: model=${result.modelName || checkModelName} (${checkDuration}ms)`);
                    if (!result.reused) this.markProviderHealthCheckSucceeded(providerType, capturedCheckConfig, result.modelName);
                }
            } catch (error) {
                const checkDuration = Date.now() - providerCheckStart;
                failCount++;
                this._log('error', `[ScheduledHealthCheck] ${displayName} (${providerType}) EXCEPTION: ${error.message} (${checkDuration}ms)`);
                this.markProviderHealthCheckFailed(providerType, capturedCheckConfig, error.message, checkModelName, true);
            }
        }
        
        const totalDuration = Date.now() - checkStartTime;
        this._log('info', `[ScheduledHealthCheck] Completed: ${successCount} passed, ${failCount} failed, ${skippedCount} skipped, ${totalDuration}ms total`);
    }

    /**
     * 构建健康检查请求（返回多种格式用于重试）
     * @private
     * @returns {Array} 请求格式数组，按优先级排序
     */
    _buildHealthCheckRequests(providerType, modelName) {
        const baseMessage = { role: 'user', content: 'Hi' };
        const requests = [];
        
        // Gemini 使用 contents 格式
        if (providerType.startsWith('gemini')) {
            requests.push({
                contents: [{
                    role: 'user',
                    parts: [{ text: baseMessage.content }]
                }]
            });
            return requests;
        }
        
        // Kiro OAuth 只支持 messages 格式
        if (providerType.startsWith('claude-kiro')) {
            requests.push({
                messages: [baseMessage],
                model: modelName,
                max_tokens: 1
            });
            return requests;
        }
        
        // OpenAI Custom Responses 使用特殊格式
        if (this._getBaseProviderType(providerType) === MODEL_PROVIDER.OPENAI_CUSTOM_RESPONSES) {
            requests.push({
                input: [baseMessage],
                model: modelName
            });
            return requests;
        }

        // Codex OAuth 健康检查先构造标准 OpenAI messages，
        // 再在这里显式转换为 Codex 所需的 responses input 格式
        if (this._getBaseProviderType(providerType) === MODEL_PROVIDER.CODEX_API) {
            const openAICompatibleRequest = {
                model: modelName,
                messages: [baseMessage]
            };
            requests.push(convertData(
                openAICompatibleRequest,
                'request',
                MODEL_PROVIDER.OPENAI_CUSTOM,
                MODEL_PROVIDER.CODEX_API
            ));
            return requests;
        }
        
        // 其他提供商（OpenAI、Claude、Qwen）使用标准 messages 格式
        requests.push({
            messages: [baseMessage],
            model: modelName
        });
        
        return requests;
    }

    /**
     * 根据提供商类型获取基准提供商类型（用于查找配置和模型）
     * 例如：openai-custom-1 -> openai-custom
     * @private
     */
    _getBaseProviderType(providerType) {
        if (ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[providerType]) {
            return providerType;
        }
        
        // 尝试前缀匹配
        for (const key of Object.keys(ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS)) {
            if (providerType === key || providerType.startsWith(key + '-')) {
                return key;
            }
        }
        
        return providerType;
    }

    /**
     * Performs an actual health check for a specific provider.
     * 
     * 设计决策：不检查 providerConfig.checkHealth 标志。
     * 健康检查是否执行由上层调用方（performHealthChecks / performInitialHealthChecks）
     * 通过 providerTypes 数组来决定，不在每个 provider 级别控制。
     * 这样简化了逻辑，避免 per-provider 的 checkHealth flag 变得无用。
     * 
     * @param {string} providerType - The type of the provider.
     * @param {object} providerConfig - The configuration of the provider to check.
     * @returns {Promise<{success: boolean, modelName: string, errorMessage: string}>} - Health check result object.
     */
    async _checkProviderHealth(providerType, providerConfig) {
        providerConfig = this.captureProviderConfig(providerConfig);
        if (this._findProvider(providerType, providerConfig.uuid)?.config.isArchived || providerConfig.isArchived) return null;
        const current = this._findProvider(providerType, providerConfig.uuid)?.config || providerConfig;
        if (isOpenAIQuotaRecoveryPending(providerType, current)) {
            return { success: false, skipped: true, errorCode: 'OPENAI_QUOTA_RECOVERY_WAIT' };
        }
        const healthCheckKey = providerConfig?.uuid
            ? `${providerType}:${providerConfig.uuid}:${runtimeBinding(providerConfig) || ''}` : null;
        if (healthCheckKey && this.healthCheckPromises.has(healthCheckKey)) {
            this._log('debug', `[HealthCheck] Reusing in-flight check for ${healthCheckKey}`);
            return this.healthCheckPromises.get(healthCheckKey).then(result => ({ ...result, reused: true }));
        }

        const baseProviderType = this._getBaseProviderType(providerType);
        const fallbackModelName = providerConfig.checkModelName ||
            ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[providerType] ||
            ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[baseProviderType] ||
            null;
        const healthCheckPromise = this._runProviderHealthCheck(providerType, providerConfig)
            .catch(error => ({
                success: false,
                modelName: fallbackModelName,
                errorMessage: error?.message || 'Health check failed'
            }));
        if (healthCheckKey) {
            this.healthCheckPromises.set(healthCheckKey, healthCheckPromise);
            healthCheckPromise.then(result => {
                const release = () => {
                    if (this.healthCheckPromises.get(healthCheckKey) === healthCheckPromise) {
                        this.healthCheckPromises.delete(healthCheckKey);
                    }
                };
                if (result?.timedOut) {
                    const guardMs = Number(this.globalConfig?.HEALTH_CHECK_TIMEOUT_GUARD_MS ?? 60_000);
                    const guardTimer = setTimeout(release, Math.max(0, guardMs));
                    guardTimer.unref?.();
                } else {
                    release();
                }
            }, () => {
                if (this.healthCheckPromises.get(healthCheckKey) === healthCheckPromise) {
                    this.healthCheckPromises.delete(healthCheckKey);
                }
            });
        }
        return healthCheckPromise;
    }

    async _runProviderHealthCheck(providerType, providerConfig) {
        if (this._findProvider(providerType, providerConfig.uuid)?.config.isArchived || providerConfig.isArchived) return null;
        // 确定健康检查使用的模型名称
        const baseProviderType = this._getBaseProviderType(providerType);
        const modelName = providerConfig.checkModelName ||
                        ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[providerType] ||
                        ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS[baseProviderType];

        if (!modelName) {
            this._log('warn', `Unknown provider type for health check: ${providerType}. Please check DEFAULT_HEALTH_CHECK_MODELS.`);
            return { 
                success: false, 
                modelName: null, 
                errorMessage: `Unknown provider type '${providerType}'. No default health check model configured.` 
            };
        }

        // ========== 实际 API 健康检查（带超时保护）==========
        const healthCheckTimeout = 60_000;
        const tempConfig = {
            ...this.globalConfig,
            ...providerConfig,
            MODEL_PROVIDER: providerType,
            HEALTH_CHECK_REQUEST_TIMEOUT_MS: healthCheckTimeout
        };
        delete tempConfig.providerPools;
        const serviceAdapter = this.serviceAdapterFactory(tempConfig);

        // 获取所有可能的请求格式
        const healthCheckRequests = this._buildHealthCheckRequests(providerType, modelName);

        const deadline = Date.now() + healthCheckTimeout;
        let lastError = null;

        // 重试机制：尝试不同的请求格式
        for (let i = 0; i < healthCheckRequests.length; i++) {
            const healthCheckRequest = healthCheckRequests[i];
            const remainingMs = Math.max(0, deadline - Date.now());
            if (remainingMs === 0) {
                lastError = new Error(`Health check timed out after ${healthCheckTimeout}ms`);
                lastError.code = 'HEALTH_CHECK_TIMEOUT';
                break;
            }
            let timeoutId;

            try {
                const timeoutPromise = new Promise((_, reject) => {
                    timeoutId = setTimeout(() => {
                        const timeoutError = new Error(`Health check timed out after ${healthCheckTimeout}ms`);
                        timeoutError.code = 'HEALTH_CHECK_TIMEOUT';
                        reject(timeoutError);
                    }, remainingMs);
                    timeoutId.unref?.();
                });
                const oauth = serviceAdapter.codexApiService || serviceAdapter.grokCliApiService;
                const send = () => serviceAdapter.generateContent(modelName, structuredClone(healthCheckRequest));
                await Promise.race([
                    oauth ? observeCredential(oauth, this, send, { providerType, providerConfig, deadline }) : send(),
                    timeoutPromise
                ]);
                clearTimeout(timeoutId);
                // 注意：使用量计数由调用方处理（performHealthChecks/performInitialHealthChecks）
                // 这里只返回成功结果，让调用方统一处理状态更新和计数
                return { success: true, modelName, errorMessage: null };
            } catch (error) {
                if (timeoutId) clearTimeout(timeoutId);
                if (error?.staleCredential || error?.code === 'OAUTH_CREDENTIAL_UNAVAILABLE') {
                    return { success: false, skipped: true, modelName, errorCode: 'OAUTH_CREDENTIAL_UNAVAILABLE',
                        errorMessage: 'Credential changed or unavailable during health check' };
                }
                if (error?.origin === 'local_provider_rpm') return {
                    success: false, skipped: true, modelName, errorCode: error.code,
                    errorMessage: error.message, retryAfterMs: error.retryAfterMs
                };
                lastError = error;
                if (error?.code === 'HEALTH_CHECK_TIMEOUT') break;
            }
        }

        // 所有尝试都失败
        this._log('warn', `[HealthCheck] ${providerType} failed after ${healthCheckRequests.length} attempts: ${lastError?.message}`);
        return {
            success: false,
            modelName,
            errorMessage: lastError?.message || 'All health check attempts failed',
            timedOut: lastError?.code === 'HEALTH_CHECK_TIMEOUT'
        };
    }

    /**
     * 优化1: 添加防抖保存方法
     * 延迟保存操作，避免频繁的文件 I/O
     * @private
     */
    getProviderStateBacklog() {
        const redis = this.coordination?.getStatus?.();
        return { pending: [...this.pendingStateEvents.values()].reduce((sum, entries) => sum + entries.size, 0),
            pendingTypes: new Set([...this.pendingSaves, ...this.pendingPolicySaves.keys(), ...this.activeSaveTypes]).size,
            activeWrites: this.activeSaveTypes.size,
            failed: this.statePersistenceFailure !== null,
            failureCode: this.statePersistenceFailure?.code || (this.statePersistenceFailure ? 'PROVIDER_STATE_WRITE_FAILED' : null),
            redisPending: redis?.pendingOperations ?? 0,
            redisFailed: (redis?.unresolvedOperations ?? redis?.failedOperations ?? 0) + (redis?.uncertainReleases ?? 0) };
    }

    _captureRuntimeChanges(providerType) {
        const snapshots = this.pendingStateEvents.get(providerType) || new Map();
        for (const provider of this.providerStatus[providerType] || []) {
            const key = `${providerType}/${provider.uuid}`;
            if (this.unprovenRuntimeProviders.has(key)) continue;
            const baseline = this.runtimeBaselineGenerations.get(key) === runtimeBinding(provider.config)
                ? this.runtimeBaselines.get(key) || runtimeSnapshot(provider.config) : runtimeSnapshot(provider.config);
            this.runtimeBaselineGenerations.set(key, runtimeBinding(provider.config));
            const event = recordRuntimeChange(providerType, provider.config, baseline, this.runtimeSource, this.providerConfigRevision);
            if (event) snapshots.set(provider.uuid, event);
            this.runtimeBaselines.set(key, runtimeSnapshot(provider.config));
        }
        if (snapshots.size) this.pendingStateEvents.set(providerType, snapshots);
    }

    _scheduleStateDelivery() {
        if (this.stateEventTimer || !this.stateEventSink || !this.pendingStateEvents.size) return;
        this.stateEventTimer = setTimeout(() => {
            this.stateEventTimer = null;
            for (const snapshots of this.pendingStateEvents.values()) {
                for (const event of snapshots.values()) this.stateEventSink(event);
            }
            // Retain cumulative contributions until a durable authority ACK arrives.
            if (!this.persistenceEnabled) this._scheduleStateDelivery();
        }, Math.min(this.saveDebounceTime, 1000));
        this.stateEventTimer.unref?.();
    }

    _debouncedSave(providerType, { publishStateEvent = true } = {}) {
        if (publishStateEvent) this._captureRuntimeChanges(providerType);
        if (!this.persistenceEnabled) {
            this._scheduleStateDelivery();
            return;
        }
        this.pendingSaves.add(providerType);
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => { this._flushPendingSaves(); }, this.saveDebounceTime);
        this.saveTimer.unref?.();
    }

    async flushPendingSaves({ waitForAck = false, timeoutMs = 5000 } = {}) {
        for (const type of Object.keys(this.providerStatus)) this._captureRuntimeChanges(type);
        // An unrelated Redis failure must not discard a completed request.
        // Finish local delivery and persistence, then report the failed drain.
        let redisFailure;
        try { await this.coordination?.drainPending?.(); }
        catch (error) { redisFailure = error || stateError('failed Redis drain'); }
        if (!this.persistenceEnabled) {
            for (const snapshots of this.pendingStateEvents.values()) for (const event of snapshots.values()) this.stateEventSink?.(waitForAck ? { ...event, flushRequested: true } : event);
            this._scheduleStateDelivery();
            if (!waitForAck || !this.pendingStateEvents.size) {
                if (this.statePersistenceFailure) throw this.statePersistenceFailure;
                if (redisFailure) throw redisFailure;
                return;
            }
            await new Promise((resolve, reject) => {
                const complete = () => { clearTimeout(timer); this.stateAckWaiters.delete(complete); resolve(); };
                const timer = setTimeout(() => {
                    this.stateAckWaiters.delete(complete);
                    reject(Object.assign(new Error('Provider state durable acknowledgement timed out'), { code: 'PROVIDER_STATE_ACK_TIMEOUT' }));
                }, timeoutMs);
                this.stateAckWaiters.add(complete);
            });
            if (this.statePersistenceFailure) throw this.statePersistenceFailure;
            if (redisFailure) throw redisFailure;
            return;
        }
        // Capturing final changes can create events without a debounce timer.
        // A writer can acknowledge them only after a verified readback.
        for (const type of this.pendingStateEvents.keys()) this.pendingSaves.add(type);
        do { await this._flushPendingSaves({ throwOnError: true }); }
        while (waitForAck && (this.pendingSaves.size || this.pendingPolicySaves.size));
        if (waitForAck && this.pendingStateEvents.size) throw stateError('unacknowledged writer events at shutdown');
        if (this.statePersistenceFailure) throw this.statePersistenceFailure;
        if (redisFailure) throw redisFailure;
    }
    
    /**
     * 批量保存所有待保存的 providerType（优化为单次文件写入）
     * @private
     */
    async _flushPendingSaves({ throwOnError = false } = {}) {
        if (!this.persistenceEnabled) return;
        // 立即置空定时器，防止重叠调用
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }

        const filePath = this.globalConfig.PROVIDER_POOLS_FILE_PATH || 'configs/provider_pools.json';
        
        // 使用文件锁确保并发安全
        await withFileLock(filePath, async (checkValidity) => {
            // 原子化提取待保存任务并清空，防止在异步循环期间丢失新更新
            const typesToSave = [...new Set([...this.pendingSaves, ...this.pendingPolicySaves.keys()])];
            if (typesToSave.length === 0) return;
            this.pendingSaves.clear();
            for (const type of typesToSave) this.activeSaveTypes.add(type);

            try {
                let currentPools = {};

                // 采用“读取-合并-写入”策略，保留可能存在的未知字段
                try {
                    const fileContent = await fs.promises.readFile(filePath, 'utf8');
                    currentPools = JSON.parse(fileContent);
                } catch (readError) {
                    if (readError.code === 'ENOENT') {
                        this._log('info', 'configs/provider_pools.json does not exist, creating new file.');
                    } else {
                        throw readError;
                    }
                }

                // 检查锁是否依然有效
                this._validateRuntimePools(currentPools, { allowMissing: !this.protectedRuntime });
                checkValidity();

                // Disk owns static policy. Only merge state of the same incarnation.
                const durable = new Map();
                const durablePolicies = new Map();
                for (const providerType of typesToSave) {
                    const live = this.providerStatus[providerType] || [];
                    const policy = this.pendingPolicySaves.get(providerType);
                    if (policy) durablePolicies.set(providerType, policy);
                    if (policy) currentPools[providerType] = structuredClone(policy.providers);
                    if (!Array.isArray(currentPools[providerType])) currentPools[providerType] = live.map(p => structuredClone(p.config));
                    currentPools[providerType] = currentPools[providerType].map(config => {
                        const provider = live.find(p => p.uuid === config.uuid);
                        if (provider && (!config._runtimeState || runtimeBinding(config) === runtimeBinding(provider.config))) {
                            Object.assign(config, runtimeSnapshot(provider.config));
                            config._runtimeState = structuredClone(provider.config._runtimeState);
                        }
                        return config;
                    });
                    durable.set(providerType, structuredClone(currentPools[providerType]));
                }
                checkValidity();
                this._validateRuntimePools(currentPools);
                await atomicWriteFile(filePath, JSON.stringify(currentPools, null, 2), { encoding: 'utf8', mode: 0o600 });
                const readback = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
                this._validateRuntimePools(readback);
                if (JSON.stringify(readback) !== JSON.stringify(currentPools)) throw stateError('durable readback mismatch');
                for (const [type, policy] of durablePolicies) {
                    if (this.pendingPolicySaves.get(type) === policy) this.pendingPolicySaves.delete(type);
                }
                // ACK exactly the persisted snapshot, never newer changes made during await.
                if (this.stateEventSink) for (const [providerType, providers] of durable) {
                    for (const config of providers) this.stateEventSink({ type: 'provider_state', authority: true,
                        providerType, uuid: config.uuid, configRevision: this.providerConfigRevision,
                        generation: runtimeBinding(config), state: runtimeSnapshot(config), metadata: config._runtimeState });
                }
                for (const [providerType, providers] of durable) {
                    const pending = this.pendingStateEvents.get(providerType);
                    for (const config of providers) {
                        const event = pending?.get(config.uuid);
                        if (event && config._runtimeState?.sources?.[event.source]?.seq >= event.sequence) pending.delete(config.uuid);
                    }
                    if (pending && !pending.size) this.pendingStateEvents.delete(providerType);
                }

                this._log('info', `configs/provider_pools.json updated successfully for types: ${typesToSave.join(', ')}`);
            } catch (error) {
                this.statePersistenceFailure ||= error;
                this._log('error', `Failed to write provider_pools.json: ${error.message}`);
                for (const type of typesToSave) this.pendingSaves.add(type);
                if (throwOnError) {
                    throw error;
                }
            } finally {
                for (const type of typesToSave) this.activeSaveTypes.delete(type);
            }
        });
    }

    applyRemoteProviderState(event) {
        const provider = this._findProvider(event?.providerType, event?.uuid);
        if (!provider) return false;
        const config = provider.config;
        let applied;
        if (event.authority) {
            if (this.persistenceEnabled || event.configRevision > this.providerConfigRevision || event.generation !== runtimeBinding(config)) return false;
            try {
                validateRuntimeMetadata(event.metadata);
                validateProviderRuntime({ ...event.state, uuid: event.uuid, _runtimeState: event.metadata });
                if (event.metadata.generation !== event.generation || !Number.isSafeInteger(event.configRevision) || event.configRevision < 0) return false;
                const own = this.pendingStateEvents.get(event.providerType)?.get(event.uuid);
                const acknowledged = event.metadata.sources[own?.source];
                if (own && acknowledged?.seq >= own.sequence && acknowledged.usage < own.contribution) return false;
                const local = config._runtimeState.sources[own?.source];
                if (own && acknowledged && (!local || acknowledged.seq > local.seq || acknowledged.usage > local.usage)) return false;
            } catch { return false; }
            mergeRuntimeSnapshot(config, { ...event.state, _runtimeState: event.metadata });
            const pending = this.pendingStateEvents.get(event.providerType);
            const own = pending?.get(event.uuid);
            if (own && event.metadata?.sources?.[own.source]?.seq >= own.sequence
                && event.metadata.sources[own.source].usage >= own.contribution) pending.delete(event.uuid);
            if (pending && !pending.size) this.pendingStateEvents.delete(event.providerType);
            if (!this.pendingStateEvents.size) for (const done of this.stateAckWaiters) done();
            applied = true;
        } else {
            if (!this.persistenceEnabled) return false;
            try { validateRuntimeEvent(event); } catch (error) {
                if (event.generation === runtimeBinding(config)) {
                    this.unprovenRuntimeProviders.add(`${event.providerType}/${event.uuid}`);
                    this.statePersistenceFailure ||= error;
                }
                return false;
            }
            applied = mergeRuntimeEvent(config, event, this.providerConfigRevision);
            // Duplicate deliveries still need an ACK after control restart or lost IPC.
            if (applied || (event.generation === runtimeBinding(config) && config._runtimeState.sources?.[event.source]?.seq >= event.sequence)) {
                this._debouncedSave(event.providerType, { publishStateEvent: false });
                if (event.flushRequested) void this._flushPendingSaves({ throwOnError: true })
                    .catch(error => this._log('error', `Provider state final flush failed: ${error.message}`));
            }
        }
        if (applied) {
            this.runtimeBaselines.set(`${event.providerType}/${event.uuid}`, runtimeSnapshot(config));
            const pool = this.providerPools[event.providerType]?.find(p => p.uuid === event.uuid);
            if (pool && pool !== config) Object.assign(pool, runtimeSnapshot(config), { _runtimeState: structuredClone(config._runtimeState) });
            this.invalidateAntigravityAvailability();
            this._notifyGeminiElasticWaiters(event.providerType);
        }
        return Boolean(applied);
    }

    applyProviderConfigSync(event) {
        this._validateRuntimePools({ [event.providerType]: event.providers });
        // A worker must never silently drop an old contribution on a
        // generation boundary. Normal transition preflight drains or refuses it.
        if (this.protectedRuntime && !this.persistenceEnabled && event.revision >= this.providerConfigRevision) {
            const next = new Map(event.providers.map(config => [config.uuid, config]));
            const pending = this.pendingStateEvents.get(event.providerType);
            if (pending && [...pending].some(([uuid, state]) => runtimeBinding(next.get(uuid)) !== state.generation)) {
                // The whole type update will be rejected. Keep the old pending
                // events for diagnosis and fence every affected old identity
                // before the transition releases the temporary hold.
                for (const row of this.providerStatus[event.providerType] || []) {
                    const replacement = next.get(row.uuid);
                    if (runtimeBinding(replacement) !== runtimeBinding(row.config)
                        || replacement?.isArchived || replacement?.isDisabled || event.changedUuids?.includes(row.uuid)) {
                        this.unprovenRuntimeProviders.add(event.providerType + '/' + row.uuid);
                    }
                }
                this.statePersistenceFailure ||= stateError('unconfirmed provider generation transition');
                return { applied: false, revision: this.providerConfigRevision, changedUuids: [] };
            }
        }
        const previousConfigs = new Map((this.providerStatus[event.providerType] || []).map(item => [item.uuid, item.config]));
        const nextEvent = structuredClone(event);
        if (!this.persistenceEnabled) for (const config of nextEvent.providers || []) {
            const local = this._findProvider(event.providerType, config.uuid)?.config;
            if (local) mergeRuntimeSnapshot(config, local);
        }
        const result = applyProviderConfigEvent(this.providerPools, nextEvent, { revision: this.providerConfigRevision });
        if (!result.applied) return result;
        for (const provider of event.providers) if (provider._runtimeState?.generation) this.unprovenRuntimeProviders.delete(`${event.providerType}/${provider.uuid}`);
        this.providerPools[event.providerType] = this.providerPools[event.providerType].map(next => {
            const previous = previousConfigs.get(next.uuid);
            if (!previous || runtimeBinding(previous) !== runtimeBinding(next)) return next;
            for (const field of Object.keys(previous)) if (!Object.hasOwn(next, field)) delete previous[field];
            Object.assign(previous, next);
            return previous;
        });
        // Queued work may still hold the old config object. Mark it before rebuilding.
        for (const provider of this.providerStatus[event.providerType] || []) {
            const next = event.providers.find(item => item.uuid === provider.uuid);
            if (next?.isArchived) Object.assign(provider.config, { isArchived: true, isDisabled: true, archivedAt: next.archivedAt });
        }
        this._codexQuotaFilterSnapshots?.clear();
        this.invalidateAntigravityAvailability();
        this.providerConfigRevision = result.revision;
        this.initializeProviderStatus(true);
        for (const [type, snapshots] of this.pendingStateEvents) {
            for (const [uuid, pending] of snapshots) {
                if (runtimeBinding(this._findProvider(type, uuid)?.config) !== pending.generation) snapshots.delete(uuid);
            }
            if (!snapshots.size) this.pendingStateEvents.delete(type);
        }
        return result;
    }

    async bootstrapRuntimeState() {
        if (!this.persistenceEnabled || !this.runtimeBootstrapTypes.size) return;
        if (this.protectedRuntime) throw stateError('trusted release adoption record required before bootstrap');
        const filePath = this.globalConfig.PROVIDER_POOLS_FILE_PATH || 'configs/provider_pools.json';
        await withFileLock(filePath, async checkValidity => {
            let pools;
            try { pools = JSON.parse(await fs.promises.readFile(filePath, 'utf8')); }
            catch (error) { if (error.code !== 'ENOENT') throw error; pools = structuredClone(this.providerPools); }
            let revision = this.providerConfigRevision;
            const events = [];
            for (const type of this.runtimeBootstrapTypes) {
                if (!Array.isArray(pools[type])) continue;
                const providers = pools[type].map(config => {
                    const live = this._findProvider(type, config.uuid)?.config;
                    if (!config._runtimeState && live) config._runtimeState = structuredClone(live._runtimeState);
                    ensureRuntimeState(type, config);
                    restoreRuntimeCounter(config);
                    return config;
                });
                revision++;
                for (const config of providers) config._runtimeState.policyRevision = revision;
                events.push(createProviderConfigEvent(type, providers, { revision, action: 'runtime_bootstrap' }));
            }
            checkValidity();
            validateRuntimePools(pools);
            await atomicWriteFile(filePath, JSON.stringify(pools, null, 2), { encoding: 'utf8', mode: 0o600 });
            const readback = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
            validateRuntimePools(readback);
            if (JSON.stringify(readback) !== JSON.stringify(pools)) throw stateError('bootstrap readback');
            for (const event of events) {
                this.applyProviderConfigSync(event);
                this.configEventSink?.(event);
            }
            this.runtimeBootstrapTypes.clear();
        });
    }

    _validateRuntimePools(pools, options) {
        return this.protectedRuntime ? validateProtectedProviderPools(pools) : validateRuntimePools(pools, options);
    }

    _assertProtectedPolicyChange(pools, options = {}) {
        if (!this.protectedRuntime) return;
        if (!this.persistenceEnabled) throw stateError('configuration writer must be control');
        const added = /^(add|auto_link|quick_link|quick_link_batch)$/.test(options.action);
        const removed = /^(delete|delete_unhealthy)$/.test(options.action);
        validateRuntimePools(pools, { allowMissing: added });
        for (const [type, entries] of Object.entries(pools)) {
            const current = this.providerPools[type] || [];
            if (!removed && current.some(p => !entries.some(row => row.uuid === p.uuid))) {
                throw stateError('unapproved provider removal or UUID rotation');
            }
            if (removed && current.some(p => !entries.some(row => row.uuid === p.uuid)
                && ((options.providerType && type !== options.providerType)
                    || !options.changedUuids?.includes(p.uuid)
                    || (this.coordination?.instance && !providerHeld(this, type, p.uuid))))) {
                throw stateError('provider removal needs explicit quiescent targets');
            }
            for (const proposed of entries) {
                const previous = current.find(config => config.uuid === proposed.uuid);
                if (!previous) {
                    if (!added || options.providerType && options.providerType !== type) throw stateError('unapproved provider addition');
                    continue;
                }
                const prepared = this.preparedProviderConfigs?.get(proposed);
                if (prepared && prepared.generation !== runtimeBinding(previous)) throw stateError('concurrent identity change');
                if (!prepared && runtimeBinding(proposed) !== runtimeBinding(previous)) throw stateError('stale management input');
                if (prepared) continue;
                const changing = options.providerType === type
                    && (!options.changedUuids || options.changedUuids.includes(proposed.uuid));
                if (this.coordination?.instance && (Boolean(previous.isArchived) !== Boolean(proposed.isArchived)
                    || credentialChanged(previous,proposed) || changing && ['reauthorize', 'reset_health'].includes(options.action))
                    && !providerHeld(this,type,proposed.uuid)) throw stateError('provider transition not acknowledged');
                if (Boolean(previous.isArchived) !== Boolean(proposed.isArchived)
                    && (!changing || !['archive','restore'].includes(options.action))) throw stateError('unproved archive change');
                if (credentialChanged(previous, proposed)) {
                    if (!changing || options.action !== 'reauthorize') throw stateError('credential replacement requires reauthorization');
                    // Never erase an existing restriction for an ambiguous subject.
                    if (type === 'openai-codex-oauth' && (!previous.codexAccountKey || !proposed.codexAccountKey)) {
                        throw stateError('unverified account identity');
                    }
                }
            }
        }
    }

    mergeProviderPoolsForWrite(pools, options = {}) {
        // Here the caller replaces the entire file. A last-row deletion can
        // omit its type on disk. Check it before any write, just like a row.
        if (this.protectedRuntime) {
            for (const [type, rows] of Object.entries(this.providerPools)) {
                if (!rows.length || Object.hasOwn(pools, type)) continue;
                if (type !== options.providerType || !['delete', 'delete_unhealthy'].includes(options.action)
                    || rows.some(row => !options.changedUuids?.includes(row.uuid))) {
                    throw stateError('missing provider type on full-file save');
                }
                this._assertProtectedPolicyChange({ [type]: [] }, options);
            }
        }
        this._assertProtectedPolicyChange(pools, options);
        if (process.env.RUNTIME_WORKER_ROLE === 'execution') throw Object.assign(new Error('Provider configuration has a control-worker-only writer'), {
            code: 'CONTROL_WORKER_REQUIRED', status: 403
        });
        this.preparedProviderConfigs ||= new WeakMap();
        for (const [type, entries] of Object.entries(pools)) {
            this._captureRuntimeChanges(type);
            pools[type] = entries.map(proposed => {
                const current = this._findProvider(type, proposed.uuid)?.config;
                const config = mergeProviderPolicy(type, current, proposed,
                    { ...options, changed: options.providerType === type && (!options.changedUuids || options.changedUuids.includes(proposed.uuid)),
                        revision: !options.runtimeOnly && (options.providerType === type || !current)
                            ? this.providerConfigRevision + 1 : current?._runtimeState?.policyRevision || 0 });
                this.preparedProviderConfigs.set(config, { generation: runtimeBinding(current), action: options.action });
                return config;
            });
        }
        if (this.protectedRuntime) validateProtectedProviderPools(pools);
        return pools;
    }

    publishProviderConfig(providerType, providers, options = {}) {
        this._assertProtectedPolicyChange({ [providerType]: providers }, options);
        if (process.env.RUNTIME_WORKER_ROLE === 'execution') throw Object.assign(new Error('Provider configuration has a control-worker-only writer'), {
            code: 'CONTROL_WORKER_REQUIRED', status: 403
        });
        const revision = this.providerConfigRevision + 1;
        this._captureRuntimeChanges(providerType);
        const changed = new Set(options.changedUuids || providers.map(p => p.uuid));
        const canonical = providers.map(proposed => {
            const current = this._findProvider(providerType, proposed.uuid)?.config;
            if (this.preparedProviderConfigs?.has(proposed)) {
                const proof = this.preparedProviderConfigs.get(proposed);
                this.preparedProviderConfigs.delete(proposed);
                const next = structuredClone(proposed);
                if (runtimeBinding(next) === runtimeBinding(current)) {
                    Object.assign(next, runtimeSnapshot(current), { _runtimeState: structuredClone(current._runtimeState) });
                } else if (current && proof.generation === runtimeBinding(current) && !/reset/i.test(proof.action || '')) {
                    // A completed old request received during the file write remains
                    // consumed even when the new policy starts a different generation.
                    next.usageCount = current.usageCount;
                    next._runtimeState.usageBase = Number(current.usageCount || 0);
                    if (runtimeStateScope(next) === runtimeStateScope(current)) {
                        // A policy write that crosses an event must retain its
                        // just-observed failure as well as the usage count.
                        Object.assign(next,runtimeSnapshot(current));
                        delete next._runtimeState.healthCausal;
                        ensureHealthCausality(next);
                    }
                }
                next._runtimeState.policyRevision = revision;
                return next;
            }
            return mergeProviderPolicy(providerType, current, proposed, { ...options, revision, changed: changed.has(proposed.uuid) });
        });
        const event = createProviderConfigEvent(providerType, canonical, { ...options, revision });
        const result = this.applyProviderConfigSync(event);
        if (result.applied) {
            this.pendingPolicySaves.set(providerType, { revision, providers: structuredClone(canonical) });
            this.configEventSink?.(event);
            this._debouncedSave(providerType, { publishStateEvent: false });
        }
        return { ...result, event };
    }

    getProviderIdentity(providerType, uuid) {
        const provider = this._findProvider(providerType, uuid);
        const config = provider?.config || provider;
        if (!config?.codexAccountKey) return null;
        return {
            codexAccountKey: String(config.codexAccountKey || ''),
            codexAccountId: String(config.codexAccountId || ''),
            codexEmail: String(config.codexEmail || '')
        };
    }

    async reconcileProviderIdentity(providerType, uuid, observedIdentity = {}, options = {}) {
        const provider = this._findProvider(providerType, uuid);
        if (!provider) return { status: 'missing-provider' };
        const expectedGeneration = options.generation || requestContext.get('providerRuntimeBindings')?.get(`${providerType}/${uuid}`);
        if ((options.requireGeneration && !expectedGeneration) || (expectedGeneration && expectedGeneration !== runtimeBinding(provider.config))) return { status: 'stale-identity' };

        const observed = {
            codexAccountKey: String(observedIdentity.codexAccountKey || ''),
            codexAccountId: String(observedIdentity.codexAccountId || ''),
            codexEmail: String(observedIdentity.codexEmail || '')
        };
        if (!observed.codexAccountKey) return { status: 'invalid' };

        const current = this.getProviderIdentity(providerType, uuid);
        if (current) {
            const fields = ['codexAccountKey', 'codexAccountId', 'codexEmail'];
            const conflict = fields.some(field => current[field] && observed[field] && current[field] !== observed[field]);
            if (conflict && options.allowConflictUpdate !== true) {
                this.providerIdentityConflicts++;
                return { status: 'conflict' };
            }
            if (fields.every(field => current[field] === observed[field])) return { status: 'unchanged' };
        }

        const nextConfig = {
            ...provider.config,
            codexAccountKey: observed.codexAccountKey,
            codexAccountId: observed.codexAccountId,
            codexEmail: observed.codexEmail
        };
        if (!this.persistenceEnabled) {
            provider.config = nextConfig;
            const poolConfig = (this.providerPools[providerType] || []).find(item => String(item?.uuid || '') === String(uuid));
            if (poolConfig) Object.assign(poolConfig, nextConfig);
            this.identityEventSink?.({
                type: 'provider_identity_discovered',
                providerType,
                providerUuid: uuid,
                identity: observed,
                generation: runtimeBinding(provider.config)
            });
            return { status: 'discovered' };
        }
        const providers = (this.providerStatus[providerType] || []).map(item =>
            String(item.uuid || item.config?.uuid || '') === String(uuid) ? nextConfig : { ...item.config }
        );
        const result = this.publishProviderConfig(providerType, providers, {
            action: 'codex_identity',
            changedUuids: [uuid]
        });
        if (result.applied) await this._flushPendingSaves({ throwOnError: true });
        return { status: result.applied ? 'updated' : 'unchanged', revision: result.revision };
    }

}

