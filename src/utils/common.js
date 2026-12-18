import { CoordinationUnavailableError } from '../runtime/redis-lease-coordinator.js';
import { beginCodexStream, codexStreamSettlement, observeWrittenChunk } from './codex-stream-settlement.js';
import { prepareOfficialDirectRequest, revokeOfficialDirectRequest, getOfficialDirectModelList, stopOfficialDirectRetry, observeOfficialDirectOutput, officialDirectFailureWithoutOutput } from '../services/openai-official-direct.js';
import { activeNoContentPolicy, captureCodexClientIntent, assertNoContentFallbackAllowed, hasNoContentRetryTime, noContentError, CAN_REPLACE_BUFFERED_TEXT } from '../runtime/codex-no-content.js';
import { activateLunaDeadline, assertLunaDeadline, withLunaDeadline, recordLunaDecision, isLunaModel } from '../runtime/luna-deadline.js';
import { STREAM_USAGE_STATE, extractUsage, mergeUsage, normalizeUsageCandidate, usageKnown } from './usage-normalizer.js';
import { advanceCodexCredentialSwitches } from '../providers/openai/codex-retry-policy.js';
import { resolveKeyRoutingAssignment } from '../services/codex-key-routing.js';
import { getProvidedPromptCacheKey } from '../providers/openai/codex-session-utils.js';
import { StringDecoder } from 'node:string_decoder';
import { prepareMixedRequest, hasMixedNativeAttempts, hasSubmittedMixedCatalog, MIXED_POLICY_ERROR } from '../services/gpt-mixed-routing.js';
import { resolveClientNetwork } from './client-network.js';
export { MODEL_PROTOCOL_PREFIX, MODEL_PROVIDER } from './constants.js';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as http from 'http'; // Add http for IncomingMessage and ServerResponse types
import * as crypto from 'crypto'; // Import crypto for MD5 hashing
import { performance } from 'node:perf_hooks';
import { isIP } from 'net';
import logger from './logger.js';
import { writeWithBackpressure } from '../runtime/runtime-backpressure.js';
import { convertData, getOpenAIStreamChunkStop, releaseStreamState } from '../convert/convert.js';
import { ProviderStrategyFactory } from './provider-strategies.js';
import { getPluginManager } from '../core/plugin-manager.js';
import { MODEL_PROTOCOL_PREFIX, MODEL_PROVIDER, SUPPORTED_IMAGE_MODELS } from './constants.js';
import {
    codexOverloadFailoverStore,
    resolveCodexOverloadFailoverKey
} from '../providers/openai/codex-overload-failover.js';
import { codexTransientRetryObservability } from '../providers/openai/codex-transient-observability.js';
import {
    CODEX_FINGERPRINT_CONTEXT_KEY,
    extractOriginalCodexSessionId,
    extractOriginalCodexWindowNumber
} from '../providers/openai/codex-fingerprint.js';
import { resolveOriginalCodexRootTurnId, resolveOriginalCodexTurnId } from '../providers/openai/codex-turn-state.js';
import { beginRequestAttempt, finishRequestAttempt, getRequestAttempts, getSuccessfulOutboundModel, shareRetryAttempts, tieredCodexBillingModel } from './request-attempts.js';
import { matchesModelFamily } from '../providers/openai/codex-model-routing.js';
import requestContext from './context.js';
import { INVALID_STRUCTURED_OUTPUT, STRUCTURED_OUTPUT_MESSAGE, prepareChatDelivery, strictChatDelivery } from '../runtime/codex-chat-schema.js';
import { assertCodexRoutingIntegrity } from '../services/codex-routing-integrity.js';
import {
    applyModelFallbackResponseHeaders,
    shouldPreserveFallbackResponseModel
} from './model-fallback-response-metadata.js';
import {
    buildGeminiRetryDiagnostic,
    buildGeminiCleanupDiagnostic,
    classifyProviderInitializationError
} from './gemini-diagnostics.js';
import { getCachedModelList } from '../services/model-list-cache.js';
import { RPM_ERROR, CODEX_RPM_SEND_DENIAL, codexAlternativeFilter } from '../runtime/provider-rpm.js';
import { getProviderLeaseScope } from '../runtime/provider-lease-scope.js';
import { hasCodexRetryBudget, rememberCodexAvailabilityBody } from '../providers/openai/codex-retry-policy.js';
import { rememberCodexHttpLimit, SHARING_LIMIT, TOOL_LIMIT } from '../providers/openai/codex-limit.js';
import { UpstreamErrorLogSampler } from './upstream-error-sampler.js';
import { isTransientProviderJitterError } from './provider-error-classification.js';

import { REQUEST_ABORT_SIGNAL, REQUEST_ROUTING_MODE, REQUEST_POOL_WAIT_ENABLED, hasConfiguredCodexPoolWait, throwIfRequestAborted, waitWithAbort, requestAbortedError } from '../runtime/request-abort.js';

const upstreamErrorLogSampler = new UpstreamErrorLogSampler();

function outputErrorResponse(structured = true) {
    const code = structured ? INVALID_STRUCTURED_OUTPUT : 'invalid_upstream_output';
    const message = structured ? STRUCTURED_OUTPUT_MESSAGE : 'Unable to deliver the upstream Chat response.';
    return { error: { type: 'upstream_output_error', code, message } };
}

// Delivery can fail after a paid generation. Never treat that as a failed
// credential or leak the upstream body / converter exception in the error.
function normalizedOutputError(structured = true) {
    const data = outputErrorResponse(structured);
    return Object.assign(new Error(data.error.message), {
        code: data.error.code, status: 502, statusCode: 502,
        origin: 'upstream_output', skipRetry: true, skipErrorCount: true,
        shouldSwitchCredential: false,
        response: { status: 502, data }
    });
}

function isGeminiDiagnosticsProvider(providerType) {
    return providerType === MODEL_PROVIDER.GEMINI_CLI || providerType === MODEL_PROVIDER.ANTIGRAVITY;
}

function logGeminiRetryDiagnostic({ mode, model, providerType, providerUuid, attempt, maxRetries, error, backoffMs, switchedProvider, nextEligibleCount = null, fallbackCount = 0, outcome }) {
    if (!isGeminiDiagnosticsProvider(providerType)) return;
    try {
        logger.info(`[Gemini Diagnostics] ${JSON.stringify(buildGeminiRetryDiagnostic({
            workerId: process.env.RUNTIME_WORKER_ID || 'standalone', mode, requestedModel: model,
            providerType, providerUuid, attempt, maxRetries,
            reason: classifyProviderInitializationError(error),
            status: getErrorStatusCode(error), backoffMs, switchedProvider,
            nextEligibleCount, fallbackCount, outcome
        }))}`);
    } catch {}
}

function logGeminiCleanupDiagnostic({ mode, model, providerType, providerUuid, clientAborted, queueCancelled = false, leaseReleased = false, upstreamAborted = false, retryTimerCancelled = false, startedAt }) {
    if (!isGeminiDiagnosticsProvider(providerType)) return;
    try {
        logger.info(`[Gemini Diagnostics] ${JSON.stringify(buildGeminiCleanupDiagnostic({
            workerId: process.env.RUNTIME_WORKER_ID || 'standalone', requestedModel: model, providerType, providerUuid,
            clientAborted, queueCancelled, leaseReleased, upstreamAborted, retryTimerCancelled,
            cleanupMs: startedAt ? performance.now() - startedAt : 0
        }))}`);
    } catch {}
}

// A single client request must not be able to fan out into a long chain of
// upstream calls: cascading model and credential retries were the main
// amplifier behind the CPU saturation and the 404 storm.
const DEFAULT_MAX_UPSTREAM_ATTEMPTS_PER_REQUEST = 3;
const DEFAULT_ANTIGRAVITY_CAPACITY_MAX_UPSTREAM_ATTEMPTS = 6;
const DEFAULT_CREDENTIAL_SWITCH_MAX_RETRIES = 2;
const GEMINI_MALFORMED_FUNCTION_CALL_MAX_RETRIES = 2;

function accountSlotRelease(manager, providerType, uuid, failClosed = false) {
    let operation;
    return () => operation ||= Promise.resolve().then(() => {
        if (!manager || !uuid) return;
        return (manager.releaseAccountSlot || manager.releaseSlot)?.call(manager, providerType, uuid);
    }).catch(error => {
        if (!failClosed) throw error;
        return false;
    });
}

async function releaseBeforeCodexAlternative(release, signal, required = true) {
    const released = await release();
    // A cancellation/deadline that won while release was pending keeps its terminal.
    throwIfRequestAborted(signal);
    if (required && released === false) {
        throw new CoordinationUnavailableError('Provider lease release acknowledgement is unavailable');
    }
}

function protectCodexAlternativeTarget(result) {
    if (result?.validTarget) {
        // Reuse the adapter's check on both sides of the async RPM permit.
        // A destination chosen after the first send must retain its snapshot too.
        requestContext.set('codexRpmHandoff', {
            validTarget: result.validTarget, rejection: noContentError('no_different_account', false)
        });
    }
}

function requestAbortSignal(retryContext) {
    const scopeSignal = getProviderLeaseScope().abortController.signal;
    const provided = retryContext?.abortSignal;
    return AbortSignal.any([provided, scopeSignal, requestContext.get('lunaDeadline')?.controller.signal].filter(Boolean));
}

function throwIfGeminiResponseFailed(response, provider) {
    if (!isGeminiDiagnosticsProvider(provider)) return;
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(provider));
    const failure = strategy.classifyResponseFailure(response);
    if (!failure) return;
    const error = new Error(`[${provider}] Upstream returned ${failure.code}.`);
    error.code = failure.code;
    error.status = failure.status || 502;
    error.origin = 'upstream_response';
    error.skipErrorCount = true;
    error.shouldSwitchCredential = failure.retryable !== false;
    error.skipRetry = failure.retryable === false;
    error.isGeminiMalformedFunctionCall = failure.retryable !== false;
    throw error;
}

function normalizeRetryBudgetModel(model) {
    const normalized = String(model || '').trim().toLowerCase();
    if (!normalized) return '';
    const separator = normalized.lastIndexOf(':');
    return separator >= 0 ? normalized.slice(separator + 1) : normalized;
}

function resolveRetryBudgetModel(retryContext, model) {
    return retryContext?.clientRequestedModel || model;
}

function explicitCodexRetryOverride(config, model, key) {
    const normalized = normalizeRetryBudgetModel(model);
    if (!matchesModelFamily(normalized, 'gpt-5.6-sol') && !matchesModelFamily(normalized, 'gpt-6-astra')) return undefined;
    // Retain explicitly configured legacy aliases, with no model-specific default.
    return process.env[key] ?? config?.[key];
}

export function getMaxUpstreamAttempts(config, error = null, model = null) {
    if (error?.isAntigravityModelCapacity === true) {
        const configured = Number(config?.ANTIGRAVITY_CAPACITY_MAX_UPSTREAM_ATTEMPTS);
        return Number.isInteger(configured) && configured >= 1
            ? configured
            : DEFAULT_ANTIGRAVITY_CAPACITY_MAX_UPSTREAM_ATTEMPTS;
    }
    const configured = Number(process.env.MAX_UPSTREAM_ATTEMPTS_PER_REQUEST
        ?? explicitCodexRetryOverride(config, model, 'CODEX_HIGH_RETRY_MAX_UPSTREAM_ATTEMPTS') ?? config?.MAX_UPSTREAM_ATTEMPTS_PER_REQUEST);
    return Number.isInteger(configured) && configured >= 1
        ? configured
        : DEFAULT_MAX_UPSTREAM_ATTEMPTS_PER_REQUEST;
}

export function getCredentialSwitchMaxRetries(config, model = null) {
    const configured = Number(process.env.CREDENTIAL_SWITCH_MAX_RETRIES
        ?? explicitCodexRetryOverride(config, model, 'CODEX_HIGH_RETRY_CREDENTIAL_SWITCH_MAX_RETRIES') ?? config?.CREDENTIAL_SWITCH_MAX_RETRIES);
    return Number.isInteger(configured) && configured >= 0
        ? configured
        : DEFAULT_CREDENTIAL_SWITCH_MAX_RETRIES;
}

function recordUpstreamAttempt() {
    const store = requestContext.getStore();
    store.upstreamAttempts = (Number(store.upstreamAttempts) || 0) + 1;
    return store.upstreamAttempts;
}

function hasUpstreamAttemptBudget(config, error = null, model = null) {
    const store = requestContext.getStore();
    return (Number(store.upstreamAttempts) || 0) < getMaxUpstreamAttempts(config, error, model);
}

function updateGeminiRequestMetadata({ retryCount, fallbackCount, providerUuid } = {}) {
    const runtimeRequest = requestContext.get('runtimeRequest');
    if (!runtimeRequest?.setMetadata) return;
    runtimeRequest.setMetadata({
        ...(retryCount !== undefined ? { geminiRetryCount: retryCount } : {}),
        ...(fallbackCount !== undefined ? { geminiFallbackCount: fallbackCount } : {}),
        ...(providerUuid ? { geminiFinalProviderUuidHash: buildGeminiRetryDiagnostic({ providerUuid }).providerUuidHash } : {})
    });
}

const CODEX_FINGERPRINT_HEADER_NAMES = Object.freeze([
    'x-codex-turn-metadata',
    'x-codex-window-id',
    'x-codex-installation-id',
    'x-client-request-id',
    'session-id',
    'session_id',
    'thread-id',
    'x-codex-turn-state',
    // 客户端身份三元组：仅在关闭 CODEX_CLOAKING_ENABLED 时透传给上游。
    'user-agent',
    'originator',
    'version',
    'x-codex-beta-features', 'x-codex-guardian', 'x-codex-exclude', 'x-codex-exclude-stream-fields'
]);

export function extractInboundCodexFingerprintContext(req, requestBody = {}) {
    const inboundCodexHeaders = {};
    for (const name of CODEX_FINGERPRINT_HEADER_NAMES) {
        const value = req?.headers?.[name];
        if (value === undefined || value === null || Array.isArray(value)) continue;
        inboundCodexHeaders[name] = String(value);
    }
    return {
        inboundCodexHeaders,
        originalPromptCacheKey: getProvidedPromptCacheKey(requestBody) || '',
        originalClientSessionId: extractOriginalCodexSessionId(inboundCodexHeaders, requestBody),
        originalTurnId: resolveOriginalCodexTurnId(inboundCodexHeaders, requestBody),
        originalRootTurnId: resolveOriginalCodexRootTurnId(inboundCodexHeaders, requestBody),
        windowNumber: extractOriginalCodexWindowNumber(inboundCodexHeaders, requestBody)
    };
}

export function resolveFinalUsageAccountContext(finalRouteResult = null, fallback = {}) {
    const finalProviderUuid = finalRouteResult?.selectedProviderUuid || fallback.providerUuid || null;
    const fallbackMatchesFinalProvider = !finalRouteResult?.selectedProviderUuid
        || !fallback.providerUuid
        || finalRouteResult.selectedProviderUuid === fallback.providerUuid;
    return {
        providerUuid: finalProviderUuid,
        providerName: finalRouteResult?.providerName
            || (fallbackMatchesFinalProvider ? fallback.providerName : null),
        accountIdentity: finalRouteResult?.accountIdentity
            || (fallbackMatchesFinalProvider ? fallback.accountIdentity : null),
        accountEmail: finalRouteResult?.accountEmail
            || (fallbackMatchesFinalProvider ? fallback.accountEmail : null)
    };
}

// A display name can also be an email-based metering key. Never fill missing
// fields of a new credential from the previous account.
function canReuseRetryAccount(result, provider, uuid) {
    const nextProvider = result.actualProviderType || provider;
    return Boolean(uuid && result.uuid === uuid && nextProvider === provider
        && !hasMixedNativeAttempts(nextProvider));
}

function preserveClientResponseModel(value, retryContext) {
    const requestedModel = retryContext?.clientResponseModel;
    if (!value || typeof value !== 'object' || !requestedModel) return value;
    if (Array.isArray(value)) {
        return value.map(item => preserveClientResponseModel(item, retryContext));
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
        key, key === 'model' ? requestedModel : preserveClientResponseModel(child, retryContext)
    ]));
}

// ==================== 时间与时区 ====================

/**
 * 获取北京时间 (UTC+8) 的日期字符串 (YYYY-MM-DD)
 * @returns {string} - YYYY-MM-DD 格式的日期字符串
 */
export function getBeijingDateString() {
    const now = new Date();
    // 强制增加 8 小时偏移来模拟 UTC+8
    const utc8Time = new Date(now.getTime() + (8 * 60 * 60 * 1000));
    return utc8Time.toISOString().split('T')[0];
}

// ==================== 网络错误处理 ====================

/**
 * 可重试的网络错误标识列表
 * 这些错误可能出现在 error.code 或 error.message 中
 */
export const RETRYABLE_NETWORK_ERRORS = [
    'ECONNRESET',      // 连接被重置
    'ETIMEDOUT',       // 连接超时
    'ECONNREFUSED',    // 连接被拒绝
    'ENOTFOUND',       // DNS 解析失败
    'ENETUNREACH',     // 网络不可达
    'EHOSTUNREACH',    // 主机不可达
    'EPIPE',           // 管道破裂
    'EAI_AGAIN',       // DNS 临时失败
    'ECONNABORTED',    // 连接中止
    'ESOCKETTIMEDOUT', // Socket 超时
];

/**
 * 检查是否为可重试的网络错误
 * @param {Error} error - 错误对象
 * @returns {boolean} - 是否为可重试的网络错误
 */
export function isRetryableNetworkError(error) {
    if (!error) return false;
    
    const errorCode = error.code || '';
    const errorMessage = error.message || '';
    
    return RETRYABLE_NETWORK_ERRORS.some(err => 
        errorCode === err || errorMessage.includes(err)
    );
}

/**
 * 确保状态码是有效的 HTTP 状态码
 * @param {any} code - 待检查的状态码
 * @returns {number} - 有效的 HTTP 状态码 (100-599)，默认为 500
 */
export function ensureValidStatusCode(code) {
    const num = parseInt(code, 10);
    if (!isNaN(num) && num >= 100 && num < 600) {
        return num;
    }
    return 500;
}

function looksLikeAntigravityCapacityError(error) {
    if (!error) return false;
    if (error.isAntigravityModelCapacity === true) return true;
    if (error.code === 'MODEL_CAPACITY_UNAVAILABLE') return true;
    return isAntigravityTransientCapacityError(error, MODEL_PROVIDER.ANTIGRAVITY);
}

function getNumericHttpStatus(error) {
    if (error?.codexMethodFailure) return 405;
    // Capacity 503s often keep a gRPC `UNAVAILABLE` / axios 503 after normalize.
    // Client-facing exits must still emit 429 instead of 503 or the ?? 500 fallback.
    if (!error?.codexAvailabilityFailure && !error?.codexLimit && looksLikeAntigravityCapacityError(error)) {
        return 429;
    }
    const candidates = [
        error?.response?.status,
        error?.statusCode,
        error?.status,
        error?.code
    ];
    for (const value of candidates) {
        const num = parseInt(value, 10);
        if (!isNaN(num) && num >= 100 && num < 600) {
            return num;
        }
    }
    return null;
}

function getErrorStatusCode(error) {
    return getNumericHttpStatus(error);
}

function isCodexTransientCredentialError(error) {
    return error?.isCodexOverload === true || error?.isCodexModelCapacity === true;
}

function isCodexUpstreamRateLimit(error, providerType) {
    return isCodexProviderType(providerType)
        && Number(getErrorStatusCode(error)) === 429
        && error?.origin === 'upstream_codex'
        && error?.isCodexModelCapacity !== true
        && error?.isCodexOverload !== true
        && error?.isCodexUsageLimit !== true
        && error?.quotaScope !== 'general'
        && error?.details?.reason === 'UPSTREAM_RATE_LIMIT';
}

function getCodexGroupRateLimitWaitMs(config, error) {
    if (hasConfiguredCodexPoolWait(config)) return 0;
    const configured = Number(config?.CODEX_GROUP_RATE_LIMIT_WAIT_MS ?? 30_000);
    const maxWaitMs = Number.isFinite(configured) ? Math.min(300_000, Math.max(0, configured)) : 30_000;
    if (maxWaitMs <= 0) return 0;
    const recoveryMs = Date.parse(error?.nextRecoveryTime || error?.details?.nextRecoveryAt || '');
    if (Number.isFinite(recoveryMs)) return Math.min(maxWaitMs, Math.max(0, recoveryMs - Date.now()));
    const retryAfterMs = Number(error?.retryAfterMs || error?.retryAfter);
    if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return Math.min(maxWaitMs, retryAfterMs);
    return maxWaitMs;
}

export function isAntigravityTransientCapacityError(error, providerType) {
    if (providerType !== MODEL_PROVIDER.ANTIGRAVITY || !error) {
        return false;
    }
    if (error.isAntigravityModelCapacity === true) {
        return true;
    }

    const errorText = [
        error?.message,
        extractReadableErrorText(error?.response?.data)
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    if (errorText.includes('model_capacity_exhausted')
        || errorText.includes('model capacity exhausted')
        || errorText.includes('no capacity available for model')) {
        return true;
    }

    return antigravityCapacityPayloadLooksExhausted(error?.response?.data);
}

function hasActiveCodexRetryBudget(retryContext, CONFIG) {
    return hasCodexRetryBudget({
        startedAt: retryContext?.retryStartedAt || retryContext?._startedAt || Date.now(),
        maxDurationMs: CONFIG?.CODEX_RETRY_MAX_DURATION_MS ?? 120000
    });
}

function shouldAttemptCredentialSwitch({
    isTerminalAntigravityUnavailable,
    isAntigravityTransientCapacity,
    credentialMarkedUnhealthy,
    upstreamBudgetAvailable,
    retryContext,
    CONFIG,
    currentRetry,
    maxRetries,
    providerPoolManager
}) {
    if (isTerminalAntigravityUnavailable || currentRetry >= maxRetries || !providerPoolManager || !CONFIG) {
        return false;
    }
    // Capacity errors must keep switching remaining credentials even after the
    // Codex retry window has expired. That window is unrelated to Antigravity.
    if (isAntigravityTransientCapacity) {
        return true;
    }
    return Boolean(
        credentialMarkedUnhealthy
        && upstreamBudgetAvailable
        && hasActiveCodexRetryBudget(retryContext, CONFIG)
    );
}

function logSkippedAntigravityCapacitySwitch(label, {
    isAntigravityTransientCapacity,
    isTerminalAntigravityUnavailable,
    CONFIG,
    providerPoolManager,
    currentRetry,
    maxRetries,
    upstreamBudgetAvailable
}) {
    if (!isAntigravityTransientCapacity || isTerminalAntigravityUnavailable) return;
    const reasons = [];
    if (!CONFIG) reasons.push('no CONFIG');
    if (!providerPoolManager) reasons.push('no pool');
    if (currentRetry >= maxRetries) reasons.push('maxRetries');
    if (!upstreamBudgetAvailable) reasons.push('budget');
    logger.warn(`[${label}] Skipping Antigravity capacity credential switch: ${reasons.join(', ') || 'no eligible'}`);
}

function antigravityCapacityPayloadLooksExhausted(data) {
    let hit = false;
    walkErrorPayload(parseErrorBody(data), value => {
        if (hit || !value || typeof value !== 'object' || Array.isArray(value)) return;
        const reason = String(value.reason || '').toLowerCase();
        const status = String(value.status || '').toLowerCase();
        if (reason === 'model_capacity_exhausted' || status === 'model_capacity_exhausted') {
            hit = true;
            return;
        }
        const errorNumber = String(value.metadata?.error_number ?? value.error_number ?? '');
        if (errorNumber === '2010') hit = true;
    });
    return hit;
}

function assignOwnProperty(target, key, value) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
        return false;
    }
    try {
        target[key] = value;
        return target[key] === value;
    } catch {
        return false;
    }
}

function assignNormalizedHttpStatus(error, statusCode) {
    if (!error) return;
    assignOwnProperty(error, 'status', statusCode);
    assignOwnProperty(error, 'statusCode', statusCode);
    if (!error.response) {
        assignOwnProperty(error, 'response', { status: statusCode });
        return;
    }
    assignOwnProperty(error.response, 'status', statusCode);
}

export function normalizeAntigravityCapacityExhaustion(error, providerType, requestedModel) {
    if (!isAntigravityTransientCapacityError(error, providerType)) {
        return false;
    }

    const retryAfterMs = getRetryAfterMs(error);
    const fallbackMs = Number(error.capacityCooldownMs || 15_000);
    const cooldownMs = Math.min(
        60_000,
        Math.max(5_000, Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : fallbackMs)
    );

    error.isAntigravityModelCapacity = true;
    assignNormalizedHttpStatus(error, 429);
    error.code = 'MODEL_CAPACITY_UNAVAILABLE';
    error.retryable = true;
    error.shouldSwitchCredential = true;
    error.capacityScope = 'model';
    error.capacityKey = requestedModel || error.capacityKey;
    if (!error.nextRecoveryTime) {
        error.nextRecoveryTime = new Date(Date.now() + cooldownMs).toISOString();
        error.retryAfterSeconds = Math.ceil(cooldownMs / 1000);
    }
    return true;
}

const ANTIGRAVITY_ACCOUNT_DISABLED_COOLDOWN_MS = 30 * 60 * 1000;
const ANTIGRAVITY_ACCOUNT_DISABLED_PATTERN = /TOS_VIOLATION|violation of Terms of Service|service has been disabled in this account/i;

/**
 * Google answers every call from an account it banned for a Terms of Service
 * violation with 403 TOS_VIOLATION, for all models. Unlike other Antigravity
 * errors this is account-level: on 2026-10-20 banned accounts stayed in rotation
 * and turned most of the pool's traffic into 503s.
 */
export function isAntigravityAccountDisabledError(error) {
    if (!error) return false;
    if (error.code === 'ANTIGRAVITY_ACCOUNT_DISABLED') return true;
    if (Number(getErrorStatusCode(error)) !== 403) return false;
    const errorText = [
        error.message,
        extractReadableErrorText(error.response?.data)
    ]
        .filter(Boolean)
        .join(' ');
    return ANTIGRAVITY_ACCOUNT_DISABLED_PATTERN.test(errorText);
}

export function markAntigravityAccountDisabled(error) {
    error.code = 'ANTIGRAVITY_ACCOUNT_DISABLED';
    assignNormalizedHttpStatus(error, 403);
    error.shouldSwitchCredential = true;
    return error;
}

/**
 * Cools the whole account down so later requests stop selecting it. The
 * cooldown expires on its own, so a misclassified account recovers and a
 * banned one is retried at most once per window.
 */
export function applyAntigravityAccountDisabledCooldown({ error, providerPoolManager, providerType, providerUuid, providerConfig }) {
    if (providerType !== MODEL_PROVIDER.ANTIGRAVITY || error?.code !== 'ANTIGRAVITY_ACCOUNT_DISABLED') return false;
    if (!providerPoolManager?.markProviderUnhealthyWithRecoveryTime || !providerUuid) return false;
    const recoveryTime = new Date(Date.now() + ANTIGRAVITY_ACCOUNT_DISABLED_COOLDOWN_MS);
    logger.warn(`[Provider Pool] Cooling down ${providerType} (${providerUuid}) until ${recoveryTime.toISOString()}: account disabled by upstream`);
    providerPoolManager.markProviderUnhealthyWithRecoveryTime(providerType, providerConfig || { uuid: providerUuid }, error.message, recoveryTime);
    return true;
}

/**
 * Upstream Antigravity answers a request for a model it does not host with a
 * 404 `Requested entity was not found`. That is a model-level fact, not a
 * credential problem: retrying it across credentials produced a 404 storm in
 * production, so it must be classified separately and cached negatively.
 */
export function isAntigravityModelNotFoundError(error, providerType) {
    if (providerType !== MODEL_PROVIDER.ANTIGRAVITY) return false;
    if (error?.code === 'MODEL_NOT_FOUND') return true;
    const status = Number(getErrorStatusCode(error));
    const errorText = [
        error?.message,
        extractReadableErrorText(error?.response?.data)
    ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
    if (status === 404) return true;
    return errorText.includes('requested entity was not found');
}

function normalizeAntigravityModelNotFound(error, requestedModel) {
    error.code = 'MODEL_NOT_FOUND';
    assignNormalizedHttpStatus(error, 404);
    error.retryable = false;
    error.shouldSwitchCredential = false;
    error.skipErrorCount = true;
    error.quotaScope = 'model';
    error.quotaKey = error.quotaKey || requestedModel || null;
    return error;
}

function isTerminalAntigravityModelUnavailable(error, providerType) {
    return providerType === MODEL_PROVIDER.ANTIGRAVITY
        && (error?.code === 'ALL_MODELS_UNAVAILABLE'
            || isAntigravityModelNotFoundError(error, providerType)
            || (error?.quotaScope === 'model' && error?.code === 'QUEUE_WAIT_TIMEOUT'));
}

function getCodexRetryAuditFields(config, error) {
    return {
        requestId: config?._monitorRequestId || logger.getCurrentRequestId() || null,
        httpStatus: getErrorStatusCode(error),
        retryAfterMs: getRetryAfterMs(error),
        auditEnabled: config?.CODEX_RETRY_AUDIT_ENABLED,
        auditDirectory: config?.CODEX_RETRY_AUDIT_DIR,
        auditMaxFileSize: config?.CODEX_RETRY_AUDIT_MAX_FILE_SIZE,
        auditMaxFiles: config?.CODEX_RETRY_AUDIT_MAX_FILES,
        auditRetentionDays: config?.CODEX_RETRY_AUDIT_RETENTION_DAYS
    };
}

function shouldRecordRetryAudit(error) {
    return isCodexTransientCredentialError(error) || getErrorStatusCode(error) === 429;
}

function getRetryAuditKind(error) {
    if (error?.isCodexModelCapacity === true) return 'capacity';
    if (error?.isCodexOverload === true) return 'overload';
    return 'rate_limit';
}

const codexPoolMessages = new Map([
    ['CODEX_QUOTA_EXHAUSTED', '[上游 Codex] 可用账号额度已耗尽，请等待额度恢复'],
    ['CODEX_RATE_LIMITED', '[上游 Codex] 可用账号均在限流冷却中，请稍后重试'],
    ['CODEX_POOL_UNAVAILABLE', '[上游 Codex] 当前没有符合条件的可用账号']
]);
function codexPoolReason(error) {
    const reason = error?.details?.reason;
    return error?.status === 429 && error?.filterReasons && codexPoolMessages.has(reason) ? reason : null;
}

function getClientFacingErrorMessage(error, fallbackMessage) {
    const poolReason = codexPoolReason(error);
    if (poolReason) return codexPoolMessages.get(poolReason);
    if (error?.code === RPM_ERROR) return '本地账号请求频率达到上限，请按 Retry-After 重试';
    if (error?.origin === 'local_provider_rpm') return '账号请求频率协调暂不可用，请稍后重试';
    if (error?.code === 'MODEL_NOT_SUPPORTED') {
        return fallbackMessage;
    }
    if (error?.isAntigravityModelCapacity === true) {
        return '[上游 Antigravity] 所选模型当前容量不足，已自动重试可用账号后仍不可用，请稍后重试';
    }
    if (error?.isCodexModelCapacity === true) {
        return '[上游 Codex] 所选模型当前容量不足，请稍后重试';
    }
    if (error?.isCodexOverload === true) {
        return '[上游 Codex] 服务当前繁忙，请稍后重试';
    }
    if (error?.origin === 'upstream_codex') {
        return fallbackMessage;
    }
    return '[2API 内部] 服务处理请求失败，请稍后重试';
}

function getHttpStatusLabel(status) {
    switch (status) {
        case 400: return 'Bad Request';
        case 401: return 'Unauthorized';
        case 402: return 'Payment Required';
        case 403: return 'Forbidden';
        case 404: return 'Not Found';
        case 408: return 'Request Timeout';
        case 409: return 'Conflict';
        case 422: return 'Unprocessable Entity';
        case 429: return 'Too Many Requests';
        case 500: return 'Internal Server Error';
        case 502: return 'Bad Gateway';
        case 503: return 'Service Unavailable';
        case 504: return 'Gateway Timeout';
        default: return 'HTTP Error';
    }
}

function extractReadableErrorText(data) {
    if (data === undefined || data === null) return '';
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');

    if (Array.isArray(data)) {
        return data
            .map(item => extractReadableErrorText(item))
            .filter(Boolean)
            .join(' | ');
    }

    if (typeof data !== 'object') {
        return String(data);
    }

    const directFields = [
        data.message,
        data.error_description,
        data.description,
        data.detail,
        data.reason,
        data.msg
    ].filter(value => typeof value === 'string' && value.trim());

    if (directFields.length > 0) {
        return directFields.join(' | ');
    }

    if (typeof data.error === 'string' && data.error.trim()) {
        return data.error;
    }

    if (data.error && typeof data.error === 'object') {
        const nestedError = extractReadableErrorText(data.error);
        if (nestedError) return nestedError;
    }

    if (Array.isArray(data.details)) {
        const detailText = data.details
            .map(detail => extractReadableErrorText(detail))
            .filter(Boolean)
            .join(' | ');
        if (detailText) return detailText;
    }

    if (data.metadata && typeof data.metadata === 'object') {
        const metadataText = extractReadableErrorText(data.metadata);
        if (metadataText) return metadataText;
    }

    try {
        return JSON.stringify(data);
    } catch {
        return String(data);
    }
}

const UPSTREAM_ERROR_READ_LIMIT_BYTES = 64 * 1024;
const UPSTREAM_ERROR_MESSAGE_LIMIT_BYTES = 2 * 1024;
const UPSTREAM_RESPONSE_LOG_LIMIT = 4 * 1024;
const SAFE_UPSTREAM_ERROR_KEY = '_safeUpstreamErrorDiagnostic';

function truncateUtf8(value, maxBytes) {
    const text = String(value || '');
    const encoded = Buffer.from(text, 'utf8');
    if (encoded.length <= maxBytes) return { value: text, truncated: false };
    return {
        value: encoded.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/u, ''),
        truncated: true
    };
}

function sanitizeUpstreamDiagnosticCode(value) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value);
    return text.length <= 128 ? text : text.slice(0, 128);
}

export function normalizeUpstreamDiagnosticText(value) {
    return String(value || '');
}

function defineSafeUpstreamDiagnostic(error, diagnostic) {
    if (!error || typeof error !== 'object') return diagnostic;
    try {
        Object.defineProperty(error, SAFE_UPSTREAM_ERROR_KEY, {
            value: diagnostic,
            configurable: true,
            writable: true,
            enumerable: false
        });
    } catch {
        error[SAFE_UPSTREAM_ERROR_KEY] = diagnostic;
    }
    return diagnostic;
}

function buildSafeUpstreamDiagnostic(error, { payload, rawText = '', readTruncated = false } = {}) {
    const response = error?.response || {};
    const root = payload && typeof payload === 'object' ? payload : null;
    const upstreamError = root?.error && typeof root.error === 'object' ? root.error : root;
    const readable = extractReadableErrorText(upstreamError || payload)
        || extractReadableErrorText(payload)
        || rawText
        || error?.message
        || '';
    const message = truncateUtf8(normalizeUpstreamDiagnosticText(readable), UPSTREAM_ERROR_MESSAGE_LIMIT_BYTES);
    const serializedBody = rawText || (() => {
        if (payload === undefined || payload === null) return '';
        if (typeof payload === 'string') return payload;
        try { return JSON.stringify(payload); } catch { return String(payload); }
    })();
    const body = truncateUtf8(normalizeUpstreamDiagnosticText(serializedBody), UPSTREAM_RESPONSE_LOG_LIMIT);
    const headerRequestId = response.headers?.['x-request-id'] || response.headers?.['request-id'] || null;
    const requestId = upstreamError?.request_id || root?.request_id || headerRequestId || null;
    return {
        status: Number(response.status || error?.statusCode || error?.status || 0) || null,
        code: sanitizeUpstreamDiagnosticCode(upstreamError?.code || error?.code || null),
        type: sanitizeUpstreamDiagnosticCode(upstreamError?.type || null),
        param: sanitizeUpstreamDiagnosticCode(upstreamError?.param || null),
        message: message.value || null,
        requestId: sanitizeUpstreamDiagnosticCode(requestId),
        retryAfter: response.headers?.['retry-after'] || error?.retryAfter || null,
        body: body.value || null,
        truncated: Boolean(readTruncated || message.truncated || body.truncated)
    };
}

export function getSafeUpstreamErrorDiagnostic(error) {
    if (!error || typeof error !== 'object') return null;
    if (error[SAFE_UPSTREAM_ERROR_KEY]) return error[SAFE_UPSTREAM_ERROR_KEY];
    const data = error?.response?.data;
    if (data && typeof data?.on === 'function' && typeof data?.read === 'function') return null;
    return defineSafeUpstreamDiagnostic(error, buildSafeUpstreamDiagnostic(error, {
        payload: data,
        rawText: typeof data === 'string' ? data : ''
    }));
}

function extractPartialJsonStringField(rawText, field) {
    const marker = new RegExp(`"${field}"\\s*:\\s*"`, 'i').exec(rawText);
    if (!marker) return null;
    const start = marker.index + marker[0].length;
    let escaped = false;
    let value = '';
    for (let index = start; index < rawText.length; index += 1) {
        const character = rawText[index];
        if (!escaped && character === '"') break;
        value += character;
        if (!escaped && character === '\\') escaped = true;
        else escaped = false;
    }
    try { return JSON.parse(`"${value}"`); } catch { return value.replace(/\\[nrt]/g, ' ').replace(/\\"/g, '"'); }
}

function extractPartialJsonError(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;
    const error = Object.fromEntries(['code', 'type', 'param', 'message']
        .map(field => [field, extractPartialJsonStringField(rawText, field)])
        .filter(([, value]) => value !== null));
    return Object.keys(error).length ? { error } : null;
}

export async function captureSafeUpstreamErrorDiagnostic(error) {
    const cached = getSafeUpstreamErrorDiagnostic(error);
    if (cached) return cached;
    const data = error?.response?.data;
    if (!data || typeof data?.on !== 'function' || typeof data?.read !== 'function') {
        return getSafeUpstreamErrorDiagnostic(error);
    }

    const chunks = [];
    let totalBytes = 0;
    let readTruncated = false;
    try {
        for await (const chunk of data) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const remaining = UPSTREAM_ERROR_READ_LIMIT_BYTES - totalBytes;
            if (remaining <= 0) {
                readTruncated = true;
                break;
            }
            if (buffer.length > remaining) {
                chunks.push(buffer.subarray(0, remaining));
                totalBytes += remaining;
                readTruncated = true;
                break;
            }
            chunks.push(buffer);
            totalBytes += buffer.length;
        }
        if (readTruncated && typeof data.destroy === 'function') data.destroy();
    } catch (readError) {
        readTruncated = true;
        logger.warn(`[Error Normalize] Failed to read error response stream: ${readError.message}`);
    }

    const rawText = Buffer.concat(chunks).toString('utf8');
    let payload = rawText;
    if (rawText) {
        try {
            payload = JSON.parse(rawText);
            if (!readTruncated && error.response?.request?.res?.complete !== false) {
                rememberCodexAvailabilityBody(error, payload);
                rememberCodexHttpLimit(error, payload);
            }
        } catch { payload = extractPartialJsonError(rawText) || rawText; }
    }
    return defineSafeUpstreamDiagnostic(error, buildSafeUpstreamDiagnostic(error, { payload, rawText, readTruncated }));
}

const HTML_CHALLENGE_MARKERS = ['<html', '<!doctype html', 'cf-ray', 'just a moment', 'attention required'];
const DEACTIVATION_MARKERS = ['account_deactivated', 'deactivated_workspace'];

export function isDefinitiveProviderAuthFailure(error) {
    if (error?.codexMethodFailure) return false;
    if (error?.codexLimit) return false;
    if (error?.codexAvailabilityFailure) return error.codexExplicitAuthFailure === true;
    const status = Number(getErrorStatusCode(error));
    const responseText = extractReadableErrorText(error?.response?.data);
    const codeText = [
        error?.code,
        error?.status,
        error?.statusCode,
        error?.response?.status
    ].filter(value => value !== undefined && value !== null).join(' ');
    const searchableText = [
        error?.message,
        responseText,
        codeText
    ].filter(Boolean).join(' ').toLowerCase();

    if (status === 401) {
        return true;
    }

    if (status === 403) {
        // Cloudflare/WAF 挑战页是网络层拦截，不是凭据失效；裸 "forbidden" 同理，只作普通错误处理。
        if (HTML_CHALLENGE_MARKERS.some(marker => searchableText.includes(marker))) return false;
        return [
            'authentication_error',
            'token_invalidated',
            'invalid token',
            'expired token',
            'unauthorized',
            're-authenticate',
            'signing in again',
            ...DEACTIVATION_MARKERS
        ].some(marker => searchableText.includes(marker));
    }

    return [
        ...DEACTIVATION_MARKERS,
        'token_invalidated',
        'authentication_error',
        'invalid token',
        'expired token',
        'authentication token has been invalidated',
        'please try signing in again',
        're-authenticate'
    ].some(marker => searchableText.includes(marker));
}

export async function getNormalizedErrorResponseText(error) {
    const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
    return diagnostic?.message || error?.message || '';
}

export function buildHttpErrorReason(status, context, responseText = '', options = {}) {
    const statusLabel = getHttpStatusLabel(status);
    const responseSnippet = responseText ? responseText.substring(0, 500) : '';
    const suffix = options.suffix ? ` - ${options.suffix}` : '';
    const prefix = status ? `${status} ${statusLabel}` : statusLabel;
    return `${prefix}${context ? ` (${context})` : ''}${suffix}${responseSnippet ? `: ${responseSnippet}` : ''}`;
}

export async function normalizeProviderErrorMessage(error, options = {}) {
    const status = options.status ?? getErrorStatusCode(error);
    const responseText = await getNormalizedErrorResponseText(error);
    const reason = buildHttpErrorReason(status, options.context || '', responseText, {
        suffix: options.suffix || ''
    });
    // Normalize in place so existing throw/logging paths that keep using `error`
    // automatically see the readable message without forcing every caller to reassign.
    error.message = reason;
    return { responseText, reason, status, diagnostic: getSafeUpstreamErrorDiagnostic(error) };
}

function getHeaderValue(headers, headerName) {
    if (!headers) return null;

    if (typeof headers.get === 'function') {
        return headers.get(headerName) || headers.get(headerName.toLowerCase());
    }

    const lowerName = headerName.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lowerName) {
            return Array.isArray(value) ? value[0] : value;
        }
    }

    return null;
}

function parseRetryAfterMs(value, now = Date.now()) {
    if (value === null || value === undefined) return null;

    const rawValue = Array.isArray(value) ? value[0] : value;
    const text = String(rawValue).trim();
    if (!text) return null;

    const seconds = Number(text);
    if (Number.isFinite(seconds)) {
        return Math.max(0, Math.round(seconds * 1000));
    }

    const dateMs = Date.parse(text);
    if (!Number.isNaN(dateMs)) {
        return Math.max(0, dateMs - now);
    }

    return null;
}

function parseDurationMs(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));

    const text = String(value).trim();
    const compoundMatch = text.match(/^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
    if (compoundMatch && compoundMatch.slice(1).some(part => part !== undefined)) {
        const [, days = 0, hours = 0, minutes = 0, seconds = 0] = compoundMatch;
        return Math.max(0, Math.round((
            Number(days) * 24 * 60 * 60 +
            Number(hours) * 60 * 60 +
            Number(minutes) * 60 +
            Number(seconds)
        ) * 1000));
    }

    const isoMatch = text.match(/^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);
    if (isoMatch && isoMatch.slice(1).some(part => part !== undefined)) {
        const [, days = 0, hours = 0, minutes = 0, seconds = 0] = isoMatch;
        return Math.max(0, Math.round((
            Number(days) * 24 * 60 * 60 +
            Number(hours) * 60 * 60 +
            Number(minutes) * 60 +
            Number(seconds)
        ) * 1000));
    }

    const match = text.match(/^([\d.]+)\s*(ms|s)?$/i);
    if (!match) return null;

    const amount = Number(match[1]);
    if (!Number.isFinite(amount)) return null;

    return Math.max(0, Math.round(match[2]?.toLowerCase() === 's' ? amount * 1000 : amount));
}

function parseErrorBody(errorBody) {
    if (typeof errorBody !== 'string') return errorBody;
    try {
        return JSON.parse(errorBody);
    } catch {
        return errorBody;
    }
}

function walkErrorPayload(value, visitor, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    visitor(value);
    if (Array.isArray(value)) {
        value.forEach(item => walkErrorPayload(item, visitor, seen));
        return;
    }
    Object.values(value).forEach(item => walkErrorPayload(item, visitor, seen));
}

function getAntigravityQuotaSignal(error, requestedModel, config = {}, now = Date.now()) {
    const payload = parseErrorBody(error?.response?.data);
    let metadata = null;
    walkErrorPayload(payload, value => {
        if (!metadata && value.metadata && typeof value.metadata === 'object') {
            const candidate = value.metadata;
            if (candidate.model || candidate.quotaResetTimeStamp || candidate.quotaResetDelay) {
                metadata = candidate;
            }
        }
    });

    const rawModel = metadata?.model || requestedModel || '';
    let model = String(rawModel).trim();
    if (model.startsWith(`${MODEL_PROVIDER.ANTIGRAVITY}:`)) {
        model = model.slice(`${MODEL_PROVIDER.ANTIGRAVITY}:`.length);
    }
    if (model.startsWith('models/')) model = model.slice('models/'.length);
    if (model.startsWith('gemini-claude-')) model = model.replace(/^gemini-/, '');

    const maxCooldownMs = getPositiveInteger(
        config.ANTIGRAVITY_MODEL_COOLDOWN_MAX_MS,
        7 * 24 * 60 * 60 * 1000
    );
    const defaultCooldownMs = getPositiveInteger(config.RATE_LIMIT_COOLDOWN_MS, 30000);
    const absoluteResetMs = Date.parse(metadata?.quotaResetTimeStamp || '');
    const quotaResetDelayMs = getRetryDelayFromBody(error?.response?.data);
    const retryAfterMs = parseRetryAfterMs(getHeaderValue(error?.response?.headers, 'retry-after'), now)
        ?? parseDurationMs(error?.retryAfterMs)
        ?? parseDurationMs(error?.retryAfter);
    let cooldownMs = Number.isFinite(absoluteResetMs) && absoluteResetMs > now
        ? absoluteResetMs - now
        : (quotaResetDelayMs ?? retryAfterMs);
    if (cooldownMs === null) cooldownMs = defaultCooldownMs;
    cooldownMs = Math.min(Math.max(0, cooldownMs), Math.max(defaultCooldownMs, maxCooldownMs));

    return {
        model,
        recoveryTime: new Date(now + cooldownMs)
    };
}

function getRetryDelayFromBody(errorBody) {
    try {
        const data = parseErrorBody(errorBody);

        let resetDelay = null;
        walkErrorPayload(data, value => {
            if (resetDelay !== null) return;
            const resetsInSeconds = Number(value?.resets_in_seconds ?? value?.resetsInSeconds);
            if (Number.isFinite(resetsInSeconds) && resetsInSeconds > 0) {
                resetDelay = resetsInSeconds * 1000;
                return;
            }
            const resetsAt = Number(value?.resets_at ?? value?.resetsAt);
            if (Number.isFinite(resetsAt) && resetsAt > 0) {
                const delay = resetsAt > 1e12
                    ? resetsAt - Date.now()
                    : resetsAt * 1000 - Date.now();
                if (delay > 0) resetDelay = delay;
            }
        });
        if (resetDelay !== null) return resetDelay;

        const directDelay = parseDurationMs(data?.retryDelay ?? data?.retry_delay ?? data?.retryAfterMs);
        if (directDelay !== null) return directDelay;

        let nestedDelay = null;
        walkErrorPayload(data, value => {
            if (nestedDelay !== null) return;
            nestedDelay = parseDurationMs(value?.retryDelay || value?.metadata?.quotaResetDelay);
        });
        if (nestedDelay !== null) return nestedDelay;

        let message = data?.error?.message;
        walkErrorPayload(data, value => {
            if (!message && typeof value?.message === 'string') message = value.message;
        });
        if (message) {
            const match = message.match(/after\s+((?:\d+(?:\.\d+)?[dhms])+)(?:[.\s]|$)/i);
            if (match) {
                return parseDurationMs(match[1]);
            }
        }
    } catch {}

    return null;
}

// Unlike normal request handling, a maintenance probe must not invent a new
// cooldown deadline when upstream omitted it.
export function getAntigravityExplicitRecoveryTime(error, now = Date.now(), config = {}) {
    let absolute = null;
    walkErrorPayload(parseErrorBody(error?.response?.data), value => {
        const time = Date.parse(value?.quotaResetTimeStamp || '');
        if (absolute === null && Number.isFinite(time) && time > now) absolute = time;
    });
    const delay = absolute === null ? getRetryAfterMs(error, now) : absolute - now;
    if (!Number.isFinite(delay) || delay < 0) return null;
    const max = getPositiveInteger(config.ANTIGRAVITY_MODEL_COOLDOWN_MAX_MS, 7 * 24 * 60 * 60 * 1000);
    return new Date(now + Math.min(delay, max)).toISOString();
}

export function getRetryAfterMs(error, now = Date.now()) {
    if (error?.codexLimit && Number.isFinite(error.retryAfterMs)) return error.retryAfterMs;
    const headerDelay = parseRetryAfterMs(getHeaderValue(error?.response?.headers, 'retry-after'), now);
    if (headerDelay !== null) return headerDelay;

    const explicitDelay = parseDurationMs(error?.retryAfterMs);
    if (explicitDelay !== null) return explicitDelay;

    const internalRetryAfterDelay = parseDurationMs(error?.retryAfter);
    if (internalRetryAfterDelay !== null) return internalRetryAfterDelay;

    const retryAfterDelay = parseRetryAfterMs(error?.response?.data?.retryAfter ?? error?.response?.data?.retry_after, now);
    if (retryAfterDelay !== null) return retryAfterDelay;

    return getRetryDelayFromBody(error?.response?.data);
}

export function getHttpRetryAfterValue(error, statusCode, now = Date.now()) {
    if (Number(statusCode) !== 429) return null;
    if (error?.codexLimit?.kind === 'tool' && error.codexLimit.delay == null) return null;

    if (codexPoolReason(error) && !error.nextRecoveryTime) return null;
    const explicitSeconds = Number(error?.retryAfterSeconds);
    if (Number.isFinite(explicitSeconds) && explicitSeconds >= 0) {
        return String(Math.max(1, Math.ceil(explicitSeconds)));
    }

    for (const value of [error?.nextRecoveryTime, error?.retryAfter]) {
        const recoveryMs = Date.parse(String(value || ''));
        if (Number.isFinite(recoveryMs)) {
            return String(Math.max(1, Math.ceil((recoveryMs - now) / 1000)));
        }
    }

    const retryAfterMs = getRetryAfterMs(error, now);
    if (retryAfterMs !== null) return String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    return '1';
}

function getErrorResponseHeaders(error, statusCode) {
    const headers = { 'Content-Type': 'application/json' };
    if (error?.codexAfterTerminal) headers['x-should-retry'] = 'false';
    const retryAfter = getHttpRetryAfterValue(error, statusCode);
    if (retryAfter) headers['Retry-After'] = retryAfter;
    return headers;
}

function getPositiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback;
}

/**
 * Calculates a scheduled recovery time for optional 429 account cooldown.
 * Returns null when cooldown is disabled or the error is not an HTTP 429.
 */
export function getRateLimitCooldownRecoveryTime(error, config = {}, now = Date.now()) {
    if (!config?.RATE_LIMIT_COOLDOWN_ENABLED || Number(getErrorStatusCode(error)) !== 429) {
        return null;
    }

    const defaultCooldownMs = getPositiveInteger(config.RATE_LIMIT_COOLDOWN_MS, 30000);
    const maxCooldownMs = getPositiveInteger(config.RATE_LIMIT_COOLDOWN_MAX_MS, 300000);
    const jitterMs = getPositiveInteger(config.RATE_LIMIT_COOLDOWN_JITTER_MS, 0);
    const retryAfterMs = getRetryAfterMs(error, now);
    const baseCooldownMs = retryAfterMs === null ? defaultCooldownMs : retryAfterMs;
    const cappedCooldownMs = Math.min(baseCooldownMs, Math.max(defaultCooldownMs, maxCooldownMs));
    const jitter = jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0;

    return new Date(now + cappedCooldownMs + jitter);
}

export function getSafeUpstreamResponseSummary(error) {
    const response = error?.response;
    if (!response) return null;
    const diagnostic = getSafeUpstreamErrorDiagnostic(error);
    if (diagnostic) {
        return {
            status: diagnostic.status,
            requestId: diagnostic.requestId,
            retryAfter: diagnostic.retryAfter,
            body: diagnostic.body,
            truncated: diagnostic.truncated
        };
    }
    let body = response.data;
    if (body !== undefined && typeof body !== 'string') {
        try { body = JSON.stringify(body); } catch { body = String(body); }
    }
    body = body === undefined || body === null ? null : normalizeUpstreamDiagnosticText(String(body));
    const limitedBody = body === null ? { value: null, truncated: false } : truncateUtf8(body, UPSTREAM_RESPONSE_LOG_LIMIT);
    return {
        status: Number(response.status || error.statusCode || error.status || 0) || null,
        requestId: response.headers?.['x-request-id'] || response.headers?.['request-id'] || null,
        retryAfter: response.headers?.['retry-after'] || error.retryAfter || null,
        body: limitedBody.value,
        truncated: limitedBody.truncated
    };
}

function requestAttemptFailureFields(error) {
    const diagnostic = getSafeUpstreamErrorDiagnostic(error);
    return {
        httpStatus: Number(diagnostic?.status || error?.response?.status || 0) || null,
        errorCode: diagnostic?.code || error?.code || null,
        errorType: diagnostic?.type || null,
        errorMessage: diagnostic?.message || null,
        upstreamRequestId: diagnostic?.requestId || null,
        errorTruncated: diagnostic?.truncated === true
    };
}

export async function mixedRetryBody(body, previousProvider, nextProvider, retryContext) {
    assertNoContentFallbackAllowed(body);
    if (!requestContext.get('gptMixedState') || getProtocolPrefix(previousProvider) === getProtocolPrefix(nextProvider)) return body;
    const source = retryContext?.mixedRequestSource;
    if (!source) throw Object.assign(new Error('Original GPT request is unavailable for provider switching'), {
        status: 503, code: 'MIXED_REQUEST_SOURCE_UNAVAILABLE', origin: 'local_provider_policy', skipErrorCount: true
    });
    let converted = structuredClone(source.body);
    converted.model = requestContext.get('gptMixedState').selection.model;
    if (isCodexProvider(nextProvider)) converted[CODEX_FINGERPRINT_CONTEXT_KEY] = source.fingerprint;
    if (getProtocolPrefix(source.provider) !== getProtocolPrefix(nextProvider)) {
        converted = convertData(converted, 'request', source.provider, nextProvider);
    }
    converted = await _applySystemPromptFromFile(retryContext.CONFIG, converted, nextProvider);
    await _manageSystemPrompt(converted, nextProvider);
    if (retryContext.CONFIG.customConfig) _applyCustomModelParameters(converted, retryContext.CONFIG.customConfig, nextProvider);
    shareRetryAttempts(body, converted);
    return converted;
}

// A denied permit before the very first send is still primary admission. The
// legacy unary handler charged one tentative attempt on entry. Only undo that
// exact charge, never one belonging to a prior wire attempt or another adapter.
function unchargeInitialLunaDenial(error, body, policy, uuid, model, provider, charge) {
    const denial = error[CODEX_RPM_SEND_DENIAL];
    if (!denial || error.origin !== 'local_provider_rpm' || error.code !== RPM_ERROR || error.skipRetry
        || provider !== MODEL_PROVIDER.CODEX_API || !uuid || denial.uuid !== uuid
        || !isLunaModel(model) || denial.model !== model.replace(/-(?:ultra)?fast$/i, '')
        || body[REQUEST_ROUTING_MODE] !== 'pool' || policy?.sends !== 0 || policy.retried
        || policy.hasContent || policy.outputObserved || policy.transportInterrupted || policy.retryVeto
        || charge !== 1 || getRequestAttempts(body).length) return false;
    const store = requestContext.getStore();
    if (!store.lunaDeadline || store.upstreamAttempts !== charge || store.upstreamAttemptReservations
        || store.requestAudit?.attempts?.length || store.lunaRetryIsRetry) return false;
    store.upstreamAttempts = 0;
    return true;
}

async function handleLocalProviderRpmFailure(error, args) {
    const { res, service, model, requestBody, fromProvider, toProvider, PROMPT_LOG_MODE,
        PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, customName, retryContext,
        accountIdentity, accountEmail, stream } = args;
    const signal = retryContext?.abortSignal;
    const reselections = retryContext?.rpmReselections ?? 0;
    if (args.initialRpmDenial) recordLunaDecision({rpmRejections: reselections + 1, rpmReselections: reselections});
    const slotReleased = await args.releaseAccountSlotOnce();
    if (signal?.aborted && !args.initialRpmDenial) {
        recordTerminalRequestFailure(requestAbortedError(signal));
        return;
    }
    const excluded = [...new Set([...(retryContext?.rpmExcludedUuids || []), pooluuid].filter(Boolean))];
    requestContext.set('providerRpmExcludedUuids', excluded);
    const audit = requestContext.get('requestAudit');
    if (audit && error !== requestContext.get('codexRpmHandoff')?.rejection) {
        const field = error.origin === 'local_provider_policy' ? 'providerPolicyRejections' : 'providerRpmRejections';
        audit[field] ||= [];
        audit[field].push({ providerType: toProvider, providerUuid: pooluuid,
            code: error.code, limit: error.details?.rpmLimit, used: error.details?.used,
            reason: error.details?.reason, retryAfterMs: error.retryAfterMs, phase: 'send' });
    }
    // A lost Redis release reply leaves ownership uncertain. Do not acquire a
    // second account until the old slot is known to be released. Local pools
    // normally return undefined on success, so only explicit false blocks.
    if (args.initialRpmDenial && slotReleased === false) {
        recordLunaDecision({rpmSelectionOutcome: 'coordination_lost'});
        error = new CoordinationUnavailableError('Provider lease release acknowledgement is unavailable');
    }
    if (args.initialRpmDenial && slotReleased !== false && providerPoolManager && retryContext.CONFIG && !signal.aborted
        && reselections < Math.min(2, retryContext.maxRetries ?? DEFAULT_CREDENTIAL_SWITCH_MAX_RETRIES)
        && !res.headersSent && !res.writableEnded && !res.destroyed
        && !requestBody.previous_response_id && !requestContext.get('gptRequestPolicy')?.previousResponseId
        && !requestContext.get('gptMixedState')?.selection) {
        const { getCodexRpmAlternative } = await import('../services/service-manager.js');
        let next;
        try {
            next = await getCodexRpmAlternative(retryContext.CONFIG, model, {
                providerType: toProvider, providerUuid: pooluuid, accountIdentity, signal,
                deniedAccountKey: error[CODEX_RPM_SEND_DENIAL].accountKey,
                excludeProviderUuids: [...new Set([...(retryContext.failedCredentialUuids || []), ...excluded])]
            });
        } catch (selectionError) {
            // No immediate capacity keeps the original RPM response and Retry-After.
            if (selectionError.code === 'COORDINATION_UNAVAILABLE') {
                recordLunaDecision({rpmSelectionOutcome: 'coordination_lost'});
                error = selectionError;
            } else if (selectionError.noContentReason === 'no_different_account') {
                recordLunaDecision({rpmSelectionOutcome: 'no_eligible_account'});
            }
        }
        if (next?.service) {
            if (!signal.aborted && !res.headersSent && !res.writableEnded && !res.destroyed) {
                requestContext.set('codexRpmHandoff', { validTarget: next.validTarget, rejection: error });
                recordLunaDecision({rpmReselections: reselections + 1});
                // Same protocol and original body. Never invoke mixed routing or reset the replay observer.
                return await handleUnaryRequest(res, next.service, model, requestBody, fromProvider, toProvider,
                    PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, next.uuid, next.serviceConfig.customName || null,
                    { ...retryContext, rpmExcludedUuids: excluded, rpmReselections: reselections + 1,
                        rpmTargetCurrent: next.validTarget },
                    next.serviceConfig.codexAccountKey, next.serviceConfig.codexEmail || null);
            }
            await providerPoolManager.releaseAccountSlot(toProvider, next.uuid);
        }
    }
    if (args.initialRpmDenial) {
        if (signal.aborted) {
            error = requestAbortedError(signal);
            if (error.code === 'LUNA_DEADLINE_EXCEEDED') return deliverLunaDeadline(res, error, fromProvider);
            if (error.status === 499) { recordTerminalRequestFailure(error); return; }
        }
        if (res.headersSent || res.writableEnded || res.destroyed) return;
    } else if (!error.skipRetry && !activeNoContentPolicy(requestBody) && (error.code === RPM_ERROR || error.code === MIXED_POLICY_ERROR) && retryContext?.CONFIG && providerPoolManager) {
        try {
            const { getApiServiceWithFallback } = await import('../services/service-manager.js');
            const result = await getApiServiceWithFallback(retryContext.CONFIG, model, {
                acquireSlot: true, disableProviderFallback: true,
                abortSignal: retryContext.abortSignal,
                excludeProviderUuids: [...new Set([...(retryContext.failedCredentialUuids || []), ...excluded])],
                allowExcludedProviderFallback: false
            });
            if (result?.service && (result.actualProviderType !== toProvider || !excluded.includes(result.uuid))) {
                const handler = stream ? handleStreamRequest : handleUnaryRequest;
                return await handler(res, result.service, result.actualModel || model, await mixedRetryBody(requestBody, toProvider, result.actualProviderType, retryContext),
                    fromProvider, result.actualProviderType, PROMPT_LOG_MODE, PROMPT_LOG_FILENAME,
                    providerPoolManager, result.uuid, result.serviceConfig?.customName || null,
                    { ...retryContext, rpmExcludedUuids: excluded },
                    result.serviceConfig?.codexAccountKey || result.serviceConfig?.codexAccountId || null,
                    result.serviceConfig?.codexEmail || null);
            }
        } catch (selectionError) {
            // Preserve local RPM semantics when the remaining route has no capacity.
            if (selectionError.code === 'COORDINATION_UNAVAILABLE') error = selectionError;
            else if (selectionError.code === RPM_ERROR && selectionError.retryAfterMs < error.retryAfterMs) error = selectionError;
        }
    }
    recordTerminalRequestFailure(error);
    const status = getNumericHttpStatus(error) ?? 503;
    await handleUnifiedResponse(res, JSON.stringify(createErrorResponse(error, fromProvider)),
        false, status, getErrorResponseHeaders(error, status));
}

export function recordTerminalRequestFailure(error) {
    const audit = requestContext.get('requestAudit');
    if (!audit || typeof audit !== 'object') return null;
    if (error?.code === 'REQUEST_ABORTED' || error?.status === 499) {
        audit.terminal = { outcome: 'client_aborted', errorClass: 'client_aborted' };
        return audit.terminal;
    }
    if (audit.terminal?.outcome === 'client_aborted') return audit.terminal;
    const diagnostic = getSafeUpstreamErrorDiagnostic(error)
        || buildSafeUpstreamDiagnostic(error, { payload: error?.response?.data });
    const upstream = Boolean(error?.response || String(error?.origin || '').startsWith('upstream_'));
    const status = Number(diagnostic?.status || getErrorStatusCode(error) || 0) || null;
    const poolReason = codexPoolReason(error);
    const errorClass = poolReason || (error?.origin === 'local_provider_rpm' ? error.code : null) || diagnostic?.type || diagnostic?.code || (status ? `${upstream ? 'upstream' : 'stream'}_http_${status}` : 'stream_error');
    audit.terminal = {
        outcome: error?.origin === 'local_provider_rpm' ? 'local_rate_limit' : (upstream ? 'upstream_error' : 'stream_error'),
        errorClass,
        failure: {
            source: upstream ? 'upstream' : 'internal',
            upstreamHttpStatus: upstream ? status : null,
            ...(Number.isFinite(Date.parse(error?.nextRecoveryTime)) ? {nextRecoveryTime:new Date(error.nextRecoveryTime).toISOString()} : {}),
            code: poolReason || diagnostic?.code || error?.code || null,
            type: diagnostic?.type || null,
            message: poolReason ? codexPoolMessages.get(poolReason) : diagnostic?.message || normalizeUpstreamDiagnosticText(error?.message || ''),
            requestId: diagnostic?.requestId || null,
            truncated: diagnostic?.truncated === true
        }
    };
    return audit.terminal;
}

function getUpstreamErrorLogDecision(error, scope, providerType = null, model = null) {
    return upstreamErrorLogSampler.record({
        scope,
        providerType: providerType || error?.providerType || 'unknown',
        model: model || error?.model || 'unknown',
        status: getErrorStatusCode(error)
    });
}

function logUpstreamResponse(error, scope, providerType = null, model = null, decision = null) {
    const logDecision = decision || getUpstreamErrorLogDecision(error, scope, providerType, model);
    if (!logDecision.log) return logDecision;
    const summary = getSafeUpstreamResponseSummary(error);
    if (summary) logger.error(`[${scope}] Upstream response: ${JSON.stringify(summary)}`);
    if (logDecision.summary) logger.warn(`[${scope}] transient upstream error summary count=${logDecision.count} provider=${providerType || 'unknown'} model=${model || 'unknown'}`);
    return logDecision;
}

function getCodexRateLimitCooldownRecoveryTime(error, config = {}, now = Date.now()) {
    const strict = error?.codexRetryPolicy === 'strict';
    const isPoolRateLimit = hasConfiguredCodexPoolWait(config) && isCodexUpstreamRateLimit(error, MODEL_PROVIDER.CODEX_API);
    if ((!strict && !config?.RATE_LIMIT_COOLDOWN_ENABLED && !isPoolRateLimit) || Number(getErrorStatusCode(error)) !== 429) {
        return null;
    }

    if (error.codexLimit?.kind === 'rate' && error.codexLimit.delay > 0) {
        return new Date(now + error.codexLimit.delay);
    }
    if (isPoolRateLimit && !strict) {
        // Pool waits use the operator's existing cooldown and jitter policy.
        const retryAfterMs = getRetryAfterMs(error, now);
        if (!(retryAfterMs > 0)) return getRateLimitCooldownRecoveryTime({ response: { status: 429 } }, {
            ...config, RATE_LIMIT_COOLDOWN_ENABLED: true
        }, now);
        const maxCooldownMs = getPositiveInteger(config.RATE_LIMIT_COOLDOWN_MAX_MS, 300000);
        return new Date(now + Math.min(retryAfterMs, maxCooldownMs));
    }

    const defaultCooldownMs = getPositiveInteger(config.CODEX_RATE_LIMIT_COOLDOWN_MS, 3000);
    const maxCooldownMs = (strict ? 8 * 24 * 3600000 : getPositiveInteger(config.CODEX_RATE_LIMIT_COOLDOWN_MAX_MS, 300000));
    const retryAfterMs = strict && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : getRetryAfterMs(error, now);
    const baseCooldownMs = retryAfterMs === null ? defaultCooldownMs : retryAfterMs;
    const cappedCooldownMs = retryAfterMs === null
        ? Math.min(baseCooldownMs, Math.max(defaultCooldownMs, maxCooldownMs))
        : Math.min(baseCooldownMs, Math.max(1000, maxCooldownMs));
    return new Date(now + cappedCooldownMs);
}

const CODEX_QUOTA_BUCKET = {
    GENERAL: 'general'
};

function isCodexProviderType(providerType) {
    return providerType === MODEL_PROVIDER.CODEX_API || providerType?.startsWith(`${MODEL_PROVIDER.CODEX_API}-`);
}

function isCodexUsageLimitReached(error) {
    if (error?.codexLimit) return error.codexLimit.kind === 'sharing';
    const errorBody = error?.response?.data?.error;
    const code = String(errorBody?.code || '').toLowerCase();
    const type = String(errorBody?.type || '').toLowerCase();
    const message = String(errorBody?.message || error?.message || '').toLowerCase();
    return error?.isCodexUsageLimit === true || type === 'usage_limit_reached' ||
        type === 'insufficient_quota' ||
        code === 'insufficient_quota' ||
        (!error?.codexAvailabilityFailure && message.includes('usage limit has been reached'));
}

function isInsufficientQuotaError(error) {
    const errorBody = error?.response?.data?.error;
    return ['insufficient_quota', 'credit_balance_exhausted'].includes(String(errorBody?.code || getSafeUpstreamErrorDiagnostic(error)?.code || '').toLowerCase())
        || String(errorBody?.type || '').toLowerCase() === 'insufficient_quota';
}

export function resolveCodexQuotaBucketForModel(requestedModel = null) {
    const model = String(requestedModel || '').trim();
    if (!model) return null;
    return CODEX_QUOTA_BUCKET.GENERAL;
}

export function applyProviderRateLimitCooldown({
    error,
    config = {},
    providerPoolManager,
    providerType,
    providerUuid,
    providerConfig,
    requestedModel,
    loggerPrefix = '[Provider Pool]'
}) {
    if (error?.origin === 'local_provider_rpm') return false;
    // Transport diagnostics may expose an otherwise valid JSON prefix.
    // It is not an authoritative quota event until the response is complete.
    if (error?.codexLimit?.kind === 'tool') return false;
    if ((error?.codexMethodFailure || error?.codexAvailabilityIncomplete) && isCodexProviderType(providerType)) return false;
    if (error?.openaiQuotaHandled) return true;
    // Configured monthly dates are the operator's explicit recovery policy.
    if (providerType === MODEL_PROVIDER.OPENAI_CUSTOM_RESPONSES && providerPoolManager && providerUuid
        && Number(getErrorStatusCode(error)) === 429) {
        const diagnostic = getSafeUpstreamErrorDiagnostic(error);
        const code = String(diagnostic?.code || diagnostic?.type || '').toLowerCase();
        const exhausted = ['insufficient_quota', 'credit_balance_exhausted', 'usage_limit_reached'].includes(code);
        const delay = getRetryAfterMs(error);
        if (exhausted && providerPoolManager.markQuotaExhaustedUntilReset?.(providerType,
            (providerConfig || { uuid: providerUuid }), 'OpenAI quota exhausted; waiting for a scheduled business attempt')) return true;
        if (delay !== null || exhausted) {
            providerPoolManager.markProviderUnhealthyWithRecoveryTime(providerType, (providerConfig || { uuid: providerUuid }),
                exhausted ? 'Upstream quota exhausted; recovery requires explicit reset or verification' : 'Upstream rate limit',
                delay !== null ? new Date(Date.now() + delay) : null);
            return true;
        }
    }

    // Antigravity may report model-wide capacity exhaustion as HTTP 503. Normalize
    // this one explicit upstream condition before the generic 429 handling below;
    // unrelated 503 errors must retain their normal server-error semantics.
    normalizeAntigravityCapacityExhaustion(error, providerType, requestedModel);

    if (
        providerType === MODEL_PROVIDER.ANTIGRAVITY &&
        error.isAntigravityModelCapacity === true &&
        providerPoolManager &&
        providerUuid &&
        typeof providerPoolManager.markAntigravityModelCapacityUnavailable === 'function'
    ) {
        const recoveryTime = new Date(error.nextRecoveryTime || (Date.now() + 15_000));
        providerPoolManager.markAntigravityModelCapacityUnavailable(providerType, (providerConfig || { uuid: providerUuid }), requestedModel, recoveryTime);
        return true;
    }

    if (
        providerType === MODEL_PROVIDER.ANTIGRAVITY &&
        Number(getErrorStatusCode(error)) === 429 &&
        providerPoolManager &&
        providerUuid &&
        typeof providerPoolManager.markAntigravityModelQuotaUnhealthy === 'function'
    ) {
        const signal = getAntigravityQuotaSignal(error, requestedModel, config);
        if (signal.model) {
            error.quotaScope = 'model';
            error.quotaKey = signal.model;
            error.nextRecoveryTime = signal.recoveryTime.toISOString();
            logger.info(`${loggerPrefix} Applying Antigravity model cooldown for ${providerType}/${signal.model} (${providerUuid}) until ${signal.recoveryTime.toISOString()}`);
            providerPoolManager.markAntigravityModelQuotaUnhealthy(providerType, (providerConfig || { uuid: providerUuid }), signal.model, '429 Too Many Requests - model cooldown', signal.recoveryTime);
            return true;
        }
    }

    const isCodexProvider = isCodexProviderType(providerType);
    if (isCodexProvider && error?.codexLimit?.kind === 'sharing' && providerUuid
        && typeof providerPoolManager?.markCodexQuotaBucketUnhealthy === 'function') {
        const recovery = new Date(Date.now() + error.codexLimit.delay);
        providerPoolManager.markCodexQuotaBucketUnhealthy(providerType, providerConfig || {uuid:providerUuid},
            CODEX_QUOTA_BUCKET.GENERAL, 'Codex shared quota exhausted until upstream reset', recovery, SHARING_LIMIT);
        return true;
    }
    const isCodexQuotaExhaustion = isCodexProvider && (isCodexUsageLimitReached(error)
        || (hasConfiguredCodexPoolWait(config)
            && String(error?.response?.data?.error?.code || '').toLowerCase() === 'usage_limit_reached'));
    const rateLimitRecoveryTime = isCodexProvider
        ? getCodexRateLimitCooldownRecoveryTime(error, config)
        : getRateLimitCooldownRecoveryTime(error, config);

    // Codex quota exhaustion is a credential-state signal, not merely an
    // optional generic 429 cooldown. If the upstream supplied a reset delay,
    // persist the quota bucket until that reset even when generic cooldown is
    // disabled. This prevents immediate reuse of an exhausted account while
    // leaving reset-less transient 429s on the existing policy path.
    if (isCodexQuotaExhaustion && providerPoolManager && providerUuid) {
        const poolMode = hasConfiguredCodexPoolWait(config);
        const resetDelayMs = poolMode
            ? (getRetryDelayFromBody(error?.response?.data) ?? getRetryAfterMs(error))
            : getRetryAfterMs(error);
        const quotaRecoveryTime = poolMode
            ? (resetDelayMs > 0 ? new Date(Date.now() + resetDelayMs)
                : getRateLimitCooldownRecoveryTime({ response: { status: 429 } }, {
                    ...config, RATE_LIMIT_COOLDOWN_ENABLED: true
                }))
            : (resetDelayMs !== null ? new Date(Date.now() + resetDelayMs) : rateLimitRecoveryTime);
        if ((quotaRecoveryTime || poolMode) && typeof providerPoolManager.markCodexQuotaBucketUnhealthy === 'function') {
            const bucket = resolveCodexQuotaBucketForModel(requestedModel);
            if (bucket && (rateLimitRecoveryTime === null || poolMode)) {
                logger.info(`${loggerPrefix} Persisting Codex ${bucket} quota exhaustion for ${providerType} (${providerUuid}) until ${quotaRecoveryTime?.toISOString() || 'explicit recovery'}`);
                providerPoolManager.markCodexQuotaBucketUnhealthy(providerType, (providerConfig || { uuid: providerUuid }), bucket, 'Codex quota exhausted until upstream reset', quotaRecoveryTime);
                return true;
            }
        }
    }

    if (
        !isCodexProvider &&
        providerPoolManager &&
        providerUuid &&
        isInsufficientQuotaError(error) &&
        typeof providerPoolManager.markQuotaExhaustedUntilReset === 'function' &&
        providerPoolManager.markQuotaExhaustedUntilReset(providerType, (providerConfig || { uuid: providerUuid }), 'insufficient_quota - cooldown until monthly quota reset')
    ) {
        logger.info(`${loggerPrefix} Quota exhausted for ${providerType} (${providerUuid}); cooling down until its monthly reset`);
        return true;
    }

    if (!rateLimitRecoveryTime || !providerPoolManager || !providerUuid) {
        return false;
    }

    if (isCodexProvider && isCodexUsageLimitReached(error)) {
        const bucket = resolveCodexQuotaBucketForModel(requestedModel);

        if (bucket && typeof providerPoolManager.markCodexQuotaBucketUnhealthy === 'function') {
            logger.info(`${loggerPrefix} Applying Codex ${bucket} quota cooldown for ${providerType} (${providerUuid}) until ${rateLimitRecoveryTime.toISOString()}`);
            providerPoolManager.markCodexQuotaBucketUnhealthy(providerType, (providerConfig || { uuid: providerUuid }), bucket, '429 Too Many Requests - short cooldown', rateLimitRecoveryTime);
            return true;
        }

        logger.warn(`${loggerPrefix} Codex usage_limit_reached for ${providerType} (${providerUuid}) could not be mapped to a quota bucket; skipping provider-level cooldown`);
        return true;
    }

    if (isCodexProvider && typeof providerPoolManager.markCodexRateLimitCooldown === 'function') {
        const bucket = resolveCodexQuotaBucketForModel(requestedModel);
        if (bucket) {
            if (hasConfiguredCodexPoolWait(config) && !config.RATE_LIMIT_COOLDOWN_ENABLED) {
                const store = requestContext.getStore();
                store.codexPoolRateLimitCooldowns ||= new Map();
                store.codexPoolRateLimitCooldowns.set(providerUuid, rateLimitRecoveryTime.getTime());
                return true;
            }
            logger.info(`${loggerPrefix} Applying Codex ${bucket} rate-limit cooldown for ${providerType} (${providerUuid}) until ${rateLimitRecoveryTime.toISOString()}`);
            try {
                providerPoolManager.markCodexRateLimitCooldown(providerType, (providerConfig || { uuid: providerUuid }), bucket, '429 Too Many Requests - short cooldown', rateLimitRecoveryTime);
            } catch (cooldownError) {
                logger.warn(`${loggerPrefix} Failed to persist Codex rate-limit cooldown; preserving upstream 429: ${cooldownError?.message || cooldownError}`);
            }
            return true;
        }
    }

    logger.info(`${loggerPrefix} Applying 429 cooldown for ${providerType} (${providerUuid}) until ${rateLimitRecoveryTime.toISOString()}`);
    providerPoolManager.markProviderUnhealthyWithRecoveryTime(providerType, (providerConfig || { uuid: providerUuid }), '429 Too Many Requests - short cooldown', rateLimitRecoveryTime);
    return true;
}

function parseJsonObject(value) {
    if (!value || typeof value !== 'string') return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function normalizeImageModelName(model) {
    let normalized = String(model || '').trim().toLowerCase();
    if (normalized.includes(':')) {
        normalized = normalized.split(':').slice(1).join(':');
    }
    if (/(?:-fast|-ultrafast)$/.test(normalized)) {
        normalized = normalized.replace(/-(?:fast|ultrafast)$/, '');
    }
    return normalized;
}

export function isImageGenerationRequest({ requestPath = null, model = null, body = null } = {}) {
    const pathName = String(requestPath || '').split('?')[0];
    if (pathName === '/v1/images/generations' || pathName === '/v1/images/edits') {
        return true;
    }

    const normalizedModel = normalizeImageModelName(model || body?.model);
    if (
        SUPPORTED_IMAGE_MODELS.has(normalizedModel) ||
        /(^|[-_.])image($|[-_.])/.test(normalizedModel)
    ) {
        return true;
    }

    if (Array.isArray(body?.tools) && body.tools.some(tool => tool?.type === 'image_generation')) {
        return true;
    }

    const generationConfig = body?.generationConfig || body?.generation_config;
    const responseModalities = generationConfig?.responseModalities || generationConfig?.response_modalities;
    if (
        Array.isArray(responseModalities) &&
        responseModalities.some(modality => String(modality).toUpperCase() === 'IMAGE')
    ) {
        return true;
    }

    return Boolean(generationConfig?.imageConfig || generationConfig?.image_config);
}

export function resolveImageProviderRoutingStrategy(config, request = {}) {
    const configured = config?.IMAGE_PROVIDER_ROUND_ROBIN_ENABLED;
    if (configured === false || configured === 0 || configured === '0' || configured === 'false') {
        return undefined;
    }
    return isImageGenerationRequest(request) ? 'image-round-robin' : undefined;
}

export function extractCodexCacheAffinityScope(requestBody = {}) {
    const clientMetadata = requestBody?.client_metadata || {};
    const requestMetadata = requestBody?.metadata || {};
    const clientTurnMetadata = parseJsonObject(clientMetadata['x-codex-turn-metadata']);
    const requestTurnMetadata = parseJsonObject(requestMetadata['x-codex-turn-metadata']);
    const firstPresent = (...values) => values.find(value => value !== undefined && value !== null && value !== '');

    const promptCacheKey = firstPresent(
        requestBody?.prompt_cache_key,
        clientMetadata.prompt_cache_key,
        requestMetadata.prompt_cache_key,
        clientTurnMetadata.prompt_cache_key,
        requestTurnMetadata.prompt_cache_key
    );
    const threadId = firstPresent(
        requestBody?.thread_id,
        clientMetadata.thread_id,
        requestMetadata.thread_id,
        clientTurnMetadata.thread_id,
        requestTurnMetadata.thread_id
    );
    const sessionId = firstPresent(
        requestBody?.session_id,
        clientMetadata.session_id,
        requestMetadata.session_id,
        clientTurnMetadata.session_id,
        requestTurnMetadata.session_id
    );
    const installationId =
        firstPresent(
            requestBody?.installation_id,
            clientMetadata.installation_id,
            requestMetadata.installation_id,
            clientMetadata['x-codex-installation-id'],
            requestMetadata['x-codex-installation-id'],
            clientTurnMetadata.installation_id,
            requestTurnMetadata.installation_id
        );
    const turnId = firstPresent(
        requestBody?.turn_id,
        requestBody?.request_id,
        requestBody?.response_id,
        clientMetadata.turn_id,
        clientMetadata.request_id,
        clientMetadata.response_id,
        requestMetadata.turn_id,
        requestMetadata.request_id,
        requestMetadata.response_id,
        clientTurnMetadata.turn_id,
        clientTurnMetadata.request_id,
        clientTurnMetadata.response_id,
        requestTurnMetadata.turn_id,
        requestTurnMetadata.request_id,
        requestTurnMetadata.response_id
    );

    const scope = {};
    if (promptCacheKey) scope.promptCacheKey = String(promptCacheKey);
    if (threadId) scope.threadId = String(threadId);
    if (sessionId) scope.sessionId = String(sessionId);
    if (installationId) scope.installationId = String(installationId);
    if (turnId) scope.turnId = String(turnId);
    return Object.keys(scope).length > 0 ? scope : null;
}

// ==================== API 常量 ====================

export const API_ACTIONS = {
    GENERATE_CONTENT: 'generateContent',
    STREAM_GENERATE_CONTENT: 'streamGenerateContent',
};
export const DEFAULT_REQUEST_BODY_MAX_BYTES = 100 * 1024 * 1024;

import {
    usesManagedModelList,
    getConfiguredSupportedModels,
    getCustomModelConfig,
    getCustomModelActualProvider,
    getCustomModelListProvider,
    normalizeModelIds
} from '../providers/provider-models.js';

/**
 * 获取指定提供商类型下，所有节点配置的已选模型列表（去重聚合）
 * @param {object} providerPoolManager - 提供商池管理器
 * @param {string} providerType - 提供商类型
 * @returns {string[]} 聚合后的模型 ID 列表
 */
function getConfiguredSupportedModelsFromPool(providerPoolManager, providerType) {
    if (!providerPoolManager?.providerStatus?.[providerType]) {
        return [];
    }

    return [...new Set(
        providerPoolManager.providerStatus[providerType]
            .flatMap(providerStatus => getConfiguredSupportedModels(providerType, providerStatus.config))
    )].sort((a, b) => a.localeCompare(b));
}

function getCustomModelEntriesForProvider(config, providerType = null, options = {}) {
    const customModels = Array.isArray(config?.customModels) ? config.customModels : [];
    const entries = [];

    customModels.forEach(modelConfig => {
        if (!modelConfig?.id) {
            return;
        }

        const modelProvider = getCustomModelListProvider(modelConfig);
        const actualProvider = getCustomModelActualProvider(modelConfig);
        const isMatch = !providerType ||
            modelProvider === providerType ||
            (modelProvider && providerType.startsWith(modelProvider + '-'));

        if (!isMatch) {
            return;
        }

        const modelId = modelConfig.id;
        if (!modelId) {
            return;
        }

        const responseId = options.prefixProvider && modelProvider
            ? `${modelProvider}:${modelId}`
            : modelId;

        entries.push({
            id: responseId,
            modelId,
            provider: modelProvider || providerType || MODEL_PROVIDER.AUTO,
            actualProvider: actualProvider || modelProvider || providerType || MODEL_PROVIDER.AUTO,
            config: modelConfig
        });
    });

    return entries;
}

export function resolveCustomModelRouting(model, currentProvider, customModelConfig = getCustomModelConfig(model, currentProvider)) {
    if (!customModelConfig) {
        return {
            isCustomModel: false,
            model,
            provider: currentProvider,
            actualModel: model,
            actualProvider: currentProvider,
            config: null
        };
    }

    const customActualProvider = getCustomModelActualProvider(customModelConfig);
    const customActualModel = customModelConfig.actualModel || customModelConfig.id || model;

    return {
        isCustomModel: true,
        model: customActualModel,
        provider: customActualProvider || currentProvider,
        actualModel: customActualModel,
        actualProvider: customActualProvider || currentProvider,
        config: customModelConfig
    };
}

function appendCustomModelsToModelList(clientModelList, customEntries, providerType, listEndpointType) {
    const entries = Array.isArray(customEntries) ? customEntries : [];
    const hasMetadataValue = (value) => value !== undefined && value !== null;

    if (!entries.length) {
        return clientModelList;
    }

    if (listEndpointType === ENDPOINT_TYPE.GEMINI_MODEL_LIST) {
        const models = Array.isArray(clientModelList?.models) ? clientModelList.models : [];

        entries.forEach(entry => {
            const existingModel = models.find(model => {
                const existingId = model?.baseModelId || model?.name;
                if (!existingId) return false;
                const normalizedId = existingId.startsWith('models/') ? existingId.substring(7) : existingId;
                return normalizedId === entry.id;
            });
            if (existingModel) {
                existingModel.displayName = entry.config.name || existingModel.displayName || entry.id;
                existingModel.description = entry.config.description || existingModel.description || `Model ${entry.modelId} provided by ${entry.provider || providerType}`;
                if (hasMetadataValue(entry.config.contextLength)) existingModel.inputTokenLimit = entry.config.contextLength;
                if (hasMetadataValue(entry.config.maxTokens)) existingModel.outputTokenLimit = entry.config.maxTokens;
                return;
            }

            const modelResponse = {
                name: `models/${entry.id}`,
                baseModelId: entry.id,
                version: 'v1',
                displayName: entry.config.name || entry.id,
                description: entry.config.description || `Model ${entry.modelId} provided by ${entry.provider || providerType}`,
                supportedGenerationMethods: ['generateContent', 'countTokens']
            };

            if (hasMetadataValue(entry.config.contextLength)) modelResponse.inputTokenLimit = entry.config.contextLength;
            if (hasMetadataValue(entry.config.maxTokens)) modelResponse.outputTokenLimit = entry.config.maxTokens;

            models.push(modelResponse);
        });

        return {
            ...clientModelList,
            models
        };
    }

    if (listEndpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST) {
        const models = Array.isArray(clientModelList?.data) ? clientModelList.data : [];

        entries.forEach(entry => {
            const existingModel = models.find(model => model?.id === entry.id);
            if (existingModel) {
                // 更新现有模型的元数据
                if (entry.config.name) existingModel.display_name = entry.config.name;
                if (entry.config.description) existingModel.description = entry.config.description;
                if (hasMetadataValue(entry.config.contextLength)) existingModel.context_length = entry.config.contextLength;
                if (hasMetadataValue(entry.config.maxTokens)) existingModel.max_tokens = entry.config.maxTokens;
                return;
            }

            // 添加新模型
            const modelResponse = {
                id: entry.id,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: entry.provider || providerType || 'custom',
                display_name: entry.config.name || entry.id
            };

            if (entry.config.description) modelResponse.description = entry.config.description;
            if (hasMetadataValue(entry.config.contextLength)) modelResponse.context_length = entry.config.contextLength;
            if (hasMetadataValue(entry.config.maxTokens)) modelResponse.max_tokens = entry.config.maxTokens;

            models.push(modelResponse);
        });

        return {
            ...clientModelList,
            object: 'list',
            data: models
        };
    }

    return clientModelList;
}

/**
 * Extracts the protocol prefix from a given model provider string.
 * This is used to determine if two providers belong to the same underlying protocol (e.g., gemini, openai, claude).
 * @param {string} provider - The model provider string (e.g., 'gemini-cli', 'openai-custom').
 * @returns {string} The protocol prefix (e.g., 'gemini', 'openai', 'claude').
 */
export function getProtocolPrefix(provider) {
    // Special case for Codex - it needs its own protocol
    if (provider === 'openai-codex-oauth') {
        return MODEL_PROTOCOL_PREFIX.CODEX;
    }
    // Grok CLI OAuth talks to xAI Responses API directly.
    if (provider === 'grok-cli-oauth' || provider.startsWith('grok-cli-oauth-')) {
        return MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES;
    }
    // Special case for AtlasCloud - it uses openai protocol
    if (provider === 'atlascloud' || provider.startsWith('atlascloud-')) {
        return MODEL_PROTOCOL_PREFIX.OPENAI;
    }

    const hyphenIndex = provider.indexOf('-');
    if (hyphenIndex !== -1) {
        return provider.substring(0, hyphenIndex);
    }
    return provider; // Return original if no hyphen is found
}

export const ENDPOINT_TYPE = {
    OPENAI_CHAT: 'openai_chat',
    OPENAI_RESPONSES: 'openai_responses',
    GEMINI_CONTENT: 'gemini_content',
    CLAUDE_MESSAGE: 'claude_message',
    OPENAI_MODEL_LIST: 'openai_model_list',
    GEMINI_MODEL_LIST: 'gemini_model_list',
};

export const FETCH_SYSTEM_PROMPT_FILE = path.join(process.cwd(), 'configs', 'fetch_system_prompt.txt');
export const INPUT_SYSTEM_PROMPT_FILE = path.join(process.cwd(), 'configs', 'input_system_prompt.txt');

export function formatExpiryTime(expiryTimestamp) {
    if (!expiryTimestamp || typeof expiryTimestamp !== 'number') return "No expiry date available";
    const diffMs = expiryTimestamp - Date.now();
    if (diffMs <= 0) return "Token has expired";
    let totalSeconds = Math.floor(diffMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    totalSeconds %= 3600;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const pad = (num) => String(num).padStart(2, '0');
    return `${pad(hours)}h ${pad(minutes)}m ${pad(seconds)}s`;
}

/**
 * 格式化日志输出，统一日志格式
 * @param {string} tag - 日志标签，如 'Qwen', 'Kiro' 等
 * @param {string} message - 日志消息
 * @param {Object} [data] - 可选的数据对象，将被格式化输出
 * @returns {string} 格式化后的日志字符串
 */
export function formatLog(tag, message, data = null) {
    let logMessage = `[${tag}] ${message}`;
    
    if (data !== null && data !== undefined) {
        if (typeof data === 'object') {
            const dataStr = Object.entries(data)
                .map(([key, value]) => `${key}: ${value}`)
                .join(', ');
            logMessage += ` | ${dataStr}`;
        } else {
            logMessage += ` | ${data}`;
        }
    }
    
    return logMessage;
}

/**
 * 格式化凭证过期时间日志
 * @param {string} tag - 日志标签，如 'Qwen', 'Kiro' 等
 * @param {number} expiryDate - 过期时间戳
 * @param {number} nearMinutes - 临近过期的分钟数
 * @returns {{message: string, isNearExpiry: boolean}} 格式化后的日志字符串和是否临近过期
 */
export function formatExpiryLog(tag, expiryDate, nearMinutes) {
    const currentTime = Date.now();
    const nearMinutesInMillis = nearMinutes * 60 * 1000;
    const thresholdTime = currentTime + nearMinutesInMillis;
    const isNearExpiry = expiryDate <= thresholdTime;
    
    const message = formatLog(tag, 'Checking expiry date', {
        'Expiry date': expiryDate,
        'Current time': currentTime,
        [`${nearMinutes} minutes from now`]: thresholdTime,
        'Is near expiry': isNearExpiry
    });
    
    return { message, isNearExpiry };
}

export function getClientIp(req, config = {}, options = {}) {
    return resolveClientNetwork(req, config, options);
}

/**
 * Reads the entire request body from an HTTP request.
 * @param {http.IncomingMessage} req - The HTTP request object.
 * @param {{ maxBytes?: number }} options - Optional body limits.
 * @returns {Promise<Object>} A promise that resolves with the parsed JSON request body.
 * @throws {Error} If the request body is not valid JSON.
 */
export function getRequestBody(req, options = {}) {
    return new Promise((resolve, reject) => {
        const decoder = new StringDecoder('utf8');
        let body = '';
        let receivedBytes = 0;
        let settled = false;
        let bodyIncompleteRecorded = false;
        const runtimeRequest = requestContext.get('runtimeRequest');
        const capture = requestContext.get('ioCapture');
        runtimeRequest?.mark?.('bodyReadStart');
        let firstChunk = true;
        const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_REQUEST_BODY_MAX_BYTES;
        const cleanupSignal = () => options.signal?.removeEventListener('abort', onSignalAbort);
        const onSignalAbort = () => {
            recordBodyIncomplete();
            fail(requestAbortedError(options.signal));
        };

        // 1. Quick check Content-Length header
        const headers = req.headers || {};
        const contentLength = parseInt(headers['content-length'] || '0', 10);
        if (!isNaN(contentLength) && contentLength > maxBytes) {
            req.resume(); // drain & discard
            const error = new Error(`Request body too large. Maximum size is ${maxBytes} bytes.`);
            error.statusCode = 413;
            error.code = 'BODY_TOO_LARGE';
            return reject(error);
        }

        const fail = (error) => {
            if (settled) return;
            settled = true;
            cleanupSignal();
            if (typeof req.destroy === 'function') {
                req.destroy();
            }
            reject(error);
        };

        const rejectTooLarge = (error) => {
            if (settled) return;
            settled = true;
            cleanupSignal();
            capture?.invalidInput(receivedBytes, 'body_too_large');
            if (typeof req.resume === 'function') {
                req.resume();
            }
            reject(error);
        };

        req.on('data', chunk => {
            if (settled) return;
            if (firstChunk) { firstChunk = false; runtimeRequest?.mark?.('bodyFirstChunk'); }
            receivedBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
            if (maxBytes && receivedBytes > maxBytes) {
                const error = new Error(`Request body too large. Maximum size is ${maxBytes} bytes.`);
                error.statusCode = 413;
                error.code = 'BODY_TOO_LARGE';
                rejectTooLarge(error);
                return;
            }
            body += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        });
        // Event callbacks run outside the request's async context, so the runtime handle
        // has to be captured here or the body stages are never recorded.
        runtimeRequest?.setMetadata?.({ requestBodyContentLength: isNaN(contentLength) ? 0 : contentLength });
        const recordBodyIncomplete = () => {
            if (settled || bodyIncompleteRecorded) return;
            bodyIncompleteRecorded = true;
            capture?.invalidInput(receivedBytes, 'input_interrupted');
            runtimeRequest?.mark?.('bodyAbortedMs');
            runtimeRequest?.setMetadata?.({ requestBodyReceivedBytes: receivedBytes, requestBodyComplete: false });
        };
        req.on('aborted', () => { recordBodyIncomplete(); fail(requestAbortedError(options.signal)); });
        req.on('close', () => { if (!settled) { recordBodyIncomplete(); fail(requestAbortedError(options.signal)); } });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            cleanupSignal();
            runtimeRequest?.mark?.('bodyReadEnd');
            runtimeRequest?.setMetadata?.({ requestBodyReceivedBytes: receivedBytes, requestBodyComplete: true });
            body += decoder.end();
            runtimeRequest?.mark?.('bodyParseStart');
            if (!body) {
                runtimeRequest?.mark?.('bodyParsed');
                capture?.input({}, 0);
                return resolve({});
            }
            try {
                runtimeRequest?.setMetadata?.({
                    requestBodyBytes: Buffer.byteLength(body)
                });
                const parsed = JSON.parse(body);
                capture?.input(parsed, receivedBytes);
                runtimeRequest?.mark?.('bodyParsed');
                resolve(parsed);
            } catch (error) {
                capture?.invalidInput(receivedBytes, 'invalid_json');
                reject(new Error("Invalid JSON in request body."));
            }
        });
        req.on('error', err => {
            recordBodyIncomplete();
            fail(err);
        });
        options.signal?.addEventListener('abort', onSignalAbort, {once:true});
        if (options.signal?.aborted) onSignalAbort();
    });
}

export async function logConversation(type, content, logMode, logFilename) {
    if (logMode === 'none') return;
    if (!content) return;

    const timestamp = new Date().toLocaleString();
    const logEntry = `${timestamp} [${type.toUpperCase()}]:\n${content}\n--------------------------------------\n`;

    if (logMode === 'console') {
        logger.info(logEntry);
    } else if (logMode === 'file') {
        try {
            // Append to the file
            await fs.appendFile(logFilename, logEntry);
        } catch (err) {
            logger.error(`[Error] Failed to write conversation log to ${logFilename}:`, err);
        }
    }
}

/**
 * Checks if the request is authorized based on API key.
 * @param {http.IncomingMessage} req - The HTTP request object.
 * @param {URL} requestUrl - The parsed URL object.
 * @param {string} REQUIRED_API_KEY - The API key required for authorization.
 * @returns {boolean} True if authorized, false otherwise.
 */
export function isAuthorized(req, requestUrl, REQUIRED_API_KEY) {
    const authHeader = req.headers['authorization'];
    const queryKey = requestUrl.searchParams.get('key');
    const googApiKey = req.headers['x-goog-api-key'];
    const claudeApiKey = req.headers['x-api-key']; // Claude-specific header

    // Check for Bearer token in Authorization header (OpenAI style)
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7);
        if (token === REQUIRED_API_KEY) {
            return true;
        }
    }

    // Check for API key in URL query parameter (Gemini style)
    if (queryKey === REQUIRED_API_KEY) {
        return true;
    }

    // Check for API key in x-goog-api-key header (Gemini style)
    if (googApiKey === REQUIRED_API_KEY) {
        return true;
    }

    // Check for API key in x-api-key header (Claude style)
    if (claudeApiKey === REQUIRED_API_KEY) {
        return true;
    }

    logger.info(`[Auth] Unauthorized request denied. Bearer: "${authHeader ? 'present' : 'N/A'}", Query Key: "${queryKey ? 'present' : 'N/A'}", x-goog-api-key: "${googApiKey ? 'present' : 'N/A'}", x-api-key: "${claudeApiKey ? 'present' : 'N/A'}"`);
    return false;
}

/**
 * Handles the common logic for sending API responses (unary and stream).
 * This includes writing response headers, logging conversation, and logging auth token expiry.
 * @param {http.ServerResponse} res - The HTTP response object.
 * @param {Object} responsePayload - The actual response payload (string for unary, object for stream chunks).
 * @param {boolean} isStream - Whether the response is a stream.
 */
function markClientFirstOutput() {
    const store = requestContext.getStore();
    const runtimeRequest = store?.runtimeRequest;
    if (!runtimeRequest || store.clientFirstOutputRecorded === true) return false;
    store.clientFirstOutputRecorded = true;
    runtimeRequest.mark?.('clientFirstOutputMs');
    return true;
}

export async function handleUnifiedResponse(res, responsePayload, isStream, statusCode = 200, headers = {}) {
    if (!isStream) markClientFirstOutput();
    const validatedStatusCode = ensureValidStatusCode(statusCode);
    if (isStream) {
        res.writeHead(200, { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive", "Transfer-Encoding": "chunked" });
    } else {
        res.writeHead(validatedStatusCode, { ...headers, 'Content-Type': 'application/json' });
    }

    if (isStream) {
        // Stream chunks are handled by the calling function that iterates the stream
    } else {
        res.end(responsePayload);
    }
}

function getPluginHookRequestId(config) {
    return config?._monitorRequestId || null;
}

function isCodexProvider(provider) {
    return provider === MODEL_PROVIDER.CODEX_API || provider?.startsWith(`${MODEL_PROVIDER.CODEX_API}-`);
}

function isAntigravityProvider(provider) {
    return provider === MODEL_PROVIDER.ANTIGRAVITY || provider?.startsWith(`${MODEL_PROVIDER.ANTIGRAVITY}-`);
}

function normalizeResponseModelValue(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function extractAntigravityResponseModel(value) {
    if (!value || typeof value !== 'object') return null;
    if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index -= 1) {
            const model = extractAntigravityResponseModel(value[index]);
            if (model) return model;
        }
        return null;
    }
    return normalizeResponseModelValue(value.modelVersion);
}

function addAntigravityModelMetadata(value, requestModel, responseModel, { pendingResponseModel = false } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const normalizedRequestModel = normalizeResponseModelValue(requestModel);
    if (!normalizedRequestModel) return value;

    value.request_model = normalizedRequestModel;
    const normalizedResponseModel = normalizeResponseModelValue(responseModel);
    if (normalizedResponseModel) {
        value.response_model = normalizedResponseModel;
    } else if (pendingResponseModel) {
        value.response_model = null;
    } else {
        delete value.response_model;
    }
    return value;
}

function isTerminalTextResponseChunk(chunk) {
    if (!chunk || typeof chunk !== 'object') return false;
    if (chunk.type === 'message_stop') return true;
    if (chunk.type === 'response.completed' || chunk.type === 'response.incomplete') return true;
    if (chunk.choices?.some(choice => choice?.finish_reason)) return true;
    return Boolean(chunk.candidates?.some(candidate => candidate?.finishReason));
}

function shouldForceCodexFamilyFallback(error, provider, model) {
    return isCodexProvider(provider)
        && getErrorStatusCode(error) === 429
        && (matchesModelFamily(model, 'gpt-5.3') || matchesModelFamily(model, 'gpt-5.4'));
}

function getUsageTrackingModel(model, requestBody, toProvider) {
    const normalizedModel = String(model || requestBody?.model || '').trim();
    if (!normalizedModel) return model;

    const officialCatalog = Boolean(requestContext.get('gptMixedState')?.catalog);
    const attempt = getRequestAttempts(requestBody).findLast(item => item.status === 'success')
        || (officialCatalog ? getRequestAttempts(requestBody).at(-1) : null);
    const officialTiered = officialCatalog && tieredCodexBillingModel(attempt?.outboundModel, attempt?.serviceTier, true);
    if (officialTiered) return officialTiered;
    if (attempt?.outboundModel === 'gpt-6.3-astra') {
        return tieredCodexBillingModel(attempt.outboundModel, attempt.serviceTier);
    }
    if (!isCodexProvider(toProvider) && !/^gpt-6\.3-astra(?:-fast)?$/.test(normalizedModel)) return normalizedModel;

    const baseModel = normalizedModel.replace(/-(?:fast|ultrafast)$/i, '');

    if (
        ['priority', 'fast'].includes(requestBody?.service_tier) &&
        !/-fast$/i.test(normalizedModel)
    ) {
        return `${baseModel}-fast`;
    }

    if (
        requestBody?.service_tier === 'ultrafast' &&
        !/-ultrafast$/i.test(normalizedModel)
    ) {
        return `${baseModel}-ultrafast`;
    }

    return normalizedModel;
}

export async function handleStreamRequest(res, service, model, requestBody, fromProvider, toProvider, PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, customName, retryContext = null, accountIdentity = null, accountEmail = null) {
    const capturedProviderUpdate = providerPoolManager?.getCapturedProviderConfig?.(toProvider, pooluuid) || { uuid: pooluuid };
    let fullResponseText = '';
    let fullResponseJson = '';
    let fullOldResponseJson = '';
    let responseClosed = false;
    let genericAttempt = null;
    let anyDataSent = retryContext?.anyDataSent || false; // 跟踪是否已向客户端发送过任何数据
    const includeAntigravityModelMetadata = isAntigravityProvider(toProvider);
    let antigravityRequestModel = null;
    let antigravityResponseModel = null;
    let antigravityFirstMetadataSent = false;
    const ensureStreamResponseHeaders = async () => {
        if (res.headersSent) return;
        const turnState = requestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY]?.downstreamCodexTurnState;
        if (isCodexProvider(toProvider) && turnState) res.setHeader('X-Codex-Turn-State', turnState);
        await handleUnifiedResponse(res, '', true);
    };
    
    // 重试上下文：包含 CONFIG 和重试计数
    // maxRetries: 凭证切换最大次数（跨凭证），默认 2 次
    const maxRetries = retryContext?.maxRetries ?? DEFAULT_CREDENTIAL_SWITCH_MAX_RETRIES;
    const currentRetry = retryContext?.currentRetry ?? 0;
    const CONFIG = retryContext?.CONFIG;
    const streamCompletion = retryContext?.streamCompletion || { terminalSent: false };
    // Shared by every recursive route, even when conversion creates a new body.
    const usageAttemptSequence = retryContext?.usageAttemptSequence || { value: 0 };
    retryContext = { ...retryContext, streamCompletion, usageAttemptSequence };
    const localAbortController = retryContext?.abortController || new AbortController();
    const abortSignal = AbortSignal.any([requestAbortSignal(retryContext), localAbortController.signal]);
    retryContext.abortController = localAbortController;
    retryContext.abortSignal = abortSignal;
    const releaseAccountSlotOnce = accountSlotRelease(providerPoolManager, toProvider, pooluuid);
    const isRetry = currentRetry > 0;
    
    // 使用共享的 clientDisconnected 状态（如果是重试，继承上层的状态）
    let clientDisconnected = retryContext?.clientDisconnected || { value: false };
    if (!isRetry) {
        clientDisconnected = { value: false }; // 使用对象引用，便于在递归中共享状态
    }

    // 监听客户端断开连接事件（命名函数，便于移除）
    const onClientClose = () => {
        clientDisconnected.value = true;
        localAbortController.abort();
        logger.info('[Stream] Client disconnected, stopping stream processing');
        logGeminiCleanupDiagnostic({ mode: 'stream', model, providerType: toProvider, providerUuid: pooluuid, clientAborted: true, upstreamAborted: true, startedAt: retryContext?._startedAt });
    };
    
    const onClientError = (err) => {
        clientDisconnected.value = true;
        localAbortController.abort();
        logger.error('[Stream] Response stream error:', err.message);
    };
    
    // 只在首次请求时注册事件监听器（避免重试时重复注册）
    if (!isRetry) {
        res.on('close', onClientClose);
        res.on('error', onClientError);
    }

    let hasToolCall = false;
    let hasMessageStop = false; // 跟踪是否已经发送过结束标志（message_stop / done）
    // finally 必须能访问这两个值：客户端 close、上游 throw 和无终止块 EOF 都要释放状态。
    // generateContentStream 初始化失败前 streamRequestId 仍为空，安全跳过清理。
    let needsConversion = false;
    let streamRequestId = null;
    const delivery = beginCodexStream(requestContext.getStore?.(), isCodexProvider(toProvider));
    const streamUsageState = { delivery };
    const meteringAttempt = {
        attemptId: crypto.randomUUID(), sequence: ++usageAttemptSequence.value, status: 'started'
    };
    const previousUsageState = requestBody[STREAM_USAGE_STATE];
    if (streamUsageState) requestBody[STREAM_USAGE_STATE] = streamUsageState;
    const usageAttemptContext = () => ({
        ...meteringAttempt, providerUuid: pooluuid, providerName: customName,
        accountIdentity, accountEmail, model: getUsageTrackingModel(model, requestBody, toProvider),
        fromProvider, toProvider
    });
    if (isCodexProvider(toProvider)) {
        streamUsageState.beginCodexAttempt = attempt => {
            // Same-credential retries happen inside the adapter, before any
            // frame is yielded. Preserve each dispatch for audit/model usage.
            if (streamUsageState.attempt) {
                const previous = streamUsageState.attempt;
                (streamUsageState.previous ??= []).push({
                    usage: streamUsageState.codexUsage,
                    attempt: { ...usageAttemptContext(), status: previous.status, isStream: true,
                        usageKnown: Boolean(streamUsageState.codexUsage) }
                });
                meteringAttempt.sequence = ++usageAttemptSequence.value;
            }
            streamUsageState.attempt = attempt;
            streamUsageState.codexUsage = null;
            meteringAttempt.attemptId = attempt.attemptId;
        };
    }

    try {
        // fs.writeFile('request'+Date.now()+'.json', JSON.stringify(requestBody));
        // The service returns a stream in its native format (toProvider).
        needsConversion = getProtocolPrefix(fromProvider) !== getProtocolPrefix(toProvider);
        requestBody.model = model;
        assertCodexRoutingIntegrity(CONFIG || {}, pooluuid);
        // Attribute the request to the routed provider before the upstream call,
        // otherwise a failure is reported against the default provider.
        requestContext.get('runtimeRequest')?.setMetadata?.({
            model,
            providerType: toProvider,
            stream: true
        });
        if (!(isCodexProvider(toProvider) && (service?.codexApiService?.config?.retryPolicy || service?.config?.retryPolicy) === 'strict')) recordUpstreamAttempt();
        if (isCodexProvider(toProvider) && requestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY]) {
            delete requestBody[CODEX_FINGERPRINT_CONTEXT_KEY].downstreamCodexTurnState;
            delete requestBody[CODEX_FINGERPRINT_CONTEXT_KEY].upstreamResponseModel;
        }
        genericAttempt = !isCodexProvider(toProvider) && !hasMixedNativeAttempts(toProvider) ? beginRequestAttempt(requestBody, {
            attemptId: meteringAttempt.attemptId,
            providerType: toProvider,
            providerUuid: pooluuid || null,
            plannedModel: retryContext?.clientRequestedModel || model,
            outboundModel: model,
            reasoningEffort: requestBody?.reasoning?.effort || requestBody?.reasoning_effort || null,
            serviceTier: requestBody?.service_tier || null,
            stream: true
        }) : null;
        throwIfRequestAborted(abortSignal);
        Object.defineProperty(requestBody, REQUEST_ABORT_SIGNAL, { value: abortSignal, configurable: true });
        Object.defineProperty(requestBody, REQUEST_ROUTING_MODE, { value: CONFIG?._codexRouting?.routingMode || CONFIG?.potluckKeyData?.routingMode || 'legacy', configurable: true });
        Object.defineProperty(requestBody, REQUEST_POOL_WAIT_ENABLED, { value: hasConfiguredCodexPoolWait(CONFIG), configurable: true });
        const nativeStream = await service.generateContentStream(model, requestBody);
        
        // 如果提供者内部发生了模型回退（如 Antigravity 自动降级），同步更新本地 model 变量
        // 这确保了后续的监控钩子和统计插件记录的是实际使用的模型
        if (requestBody.model && requestBody.model !== model) {
            model = requestBody.model;
        }
        const usageTrackingModel = getUsageTrackingModel(model, requestBody, toProvider);
        requestContext.get('runtimeRequest')?.setMetadata?.({
            model: usageTrackingModel,
            providerType: toProvider,
            stream: true
        });
        const addEvent = getProtocolPrefix(fromProvider) === MODEL_PROTOCOL_PREFIX.CLAUDE || getProtocolPrefix(fromProvider) === MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES;
        // 为每个请求生成唯一 ID，用于在单例 converter 中隔离并发流状态。
        streamRequestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

        // Gemini may send repeated STOP frames followed by usage-only tails.
        // Flush the Claude terminal pair only after the iterator really finishes.
        const deferClaudeStop = getProtocolPrefix(toProvider) === MODEL_PROTOCOL_PREFIX.GEMINI
            && getProtocolPrefix(fromProvider) === MODEL_PROTOCOL_PREFIX.CLAUDE;
        async function* clientFrames() {
            yield* nativeStream;
            if (deferClaudeStop) yield null;
        }
        for await (const nativeChunk of clientFrames()) {
            observeOfficialDirectOutput(nativeChunk);
            if (!delivery && clientDisconnected.value) break;
            const late = streamUsageState.terminalSeen;
            const snapshot = late ? null : extractUsage(nativeChunk);
            if (delivery && ['response.completed','response.incomplete'].includes(nativeChunk?.type)) {
                streamUsageState.terminalSeen = true;
            }
            if (usageKnown(snapshot) !== undefined) {
                streamUsageState.known = streamUsageState.known || usageKnown(snapshot);
                streamUsageState.usage = mergeUsage(streamUsageState.usage, snapshot);
            }
            // 检查客户端是否已断开连接
            if (clientDisconnected.value) {
                logger.info('[Stream] Stopping iteration due to client disconnect');
                break;
            }
            if (nativeChunk) throwIfGeminiResponseFailed(nativeChunk, toProvider);
            if (includeAntigravityModelMetadata) {
                antigravityRequestModel = normalizeResponseModelValue(requestBody?.model)
                    || antigravityRequestModel
                    || normalizeResponseModelValue(model);
                antigravityResponseModel = extractAntigravityResponseModel(nativeChunk)
                    || antigravityResponseModel;
            }
            
            // Extract text for logging purposes
            const chunkText = nativeChunk ? extractResponseText(nativeChunk, toProvider) : null;
            if (chunkText && !Array.isArray(chunkText)) {
                fullResponseText += chunkText;
            }

            // Convert the complete chunk object to the client's format (fromProvider), if necessary.
            let chunkToSend = needsConversion
                ? convertData(nativeChunk, 'streamChunk', toProvider, fromProvider, model, streamRequestId)
                : nativeChunk;
            chunkToSend = preserveClientResponseModel(chunkToSend, retryContext);

            // 监控钩子：流式响应分块
            const hookRequestId = getPluginHookRequestId(CONFIG);
            if (hookRequestId) {
                try {
                    const pluginManager = getPluginManager();
                    await pluginManager.executeHook('onStreamChunk', {
                        nativeChunk,
                        chunkToSend,
                        fromProvider,
                        toProvider,
                        providerUuid: pooluuid,
                        providerName: customName,
                        accountIdentity,
                        accountEmail,
                        model: usageTrackingModel,
                        // Client converters can emit placeholder counters (including
                        // a synthetic EOF frame). Only native evidence is metered.
                        usageAttempt: { ...usageAttemptContext(), isStream: true, usageKnown: usageKnown(snapshot) === true },
                        requestId: hookRequestId
                    });
                } catch (e) {}
            }

            if (!chunkToSend) {
                continue;
            }

            // 处理 chunkToSend 可能是数组或对象的情况
            const chunksToSend = Array.isArray(chunkToSend) ? chunkToSend : [chunkToSend];

            for (const chunk of chunksToSend) {
                // 再次检查客户端连接状态
                if (clientDisconnected.value) {
                    break;
                }

                if (includeAntigravityModelMetadata) {
                    const terminalChunk = isTerminalTextResponseChunk(chunk);
                    if (!antigravityFirstMetadataSent || terminalChunk) {
                        addAntigravityModelMetadata(
                            chunk,
                            antigravityRequestModel,
                            antigravityResponseModel,
                            { pendingResponseModel: !terminalChunk && !antigravityResponseModel }
                        );
                        antigravityFirstMetadataSent = true;
                    }
                }
                
                // [FIX] 跟踪工具调用并在结束时修正 finish_reason
                // OpenAI 格式
                if (chunk.choices?.[0]?.delta?.tool_calls || chunk.choices?.[0]?.finish_reason === 'tool_calls') {
                    hasToolCall = true;
                }
                // Claude 格式
                if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'tool_use') {
                    hasToolCall = true;
                }
                if (chunk.type === 'message_delta' && (chunk.delta?.stop_reason === 'tool_use' || chunk.stop_reason === 'tool_use')) {
                    hasToolCall = true;
                }
                // Gemini 格式
                if (chunk.candidates?.[0]?.content?.parts?.some(p => p.functionCall)) {
                    hasToolCall = true;
                }

                // 如果之前有工具调用，且当前 chunk 是正常结束，修正为 tool_calls / tool_use / FINISH_REASON_TOOL_CALLS
                if (hasToolCall && needsConversion) {
                    if (chunk.choices?.[0]?.finish_reason === 'stop') {
                        chunk.choices[0].finish_reason = 'tool_calls';
                    } else if (chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'end_turn') {
                        chunk.delta.stop_reason = 'tool_use';
                    } else if (chunk.candidates?.[0]?.finishReason === 'STOP' || chunk.candidates?.[0]?.finishReason === 'stop') {
                        // 修正 Gemini 原生格式的结束原因
                        chunk.candidates[0].finishReason = 'TOOL_CALLS';
                    }
                }

                // 防止重复发送结束标志
                // OpenAI: choices[].finish_reason
                // Claude: message_stop
                // OpenAI Responses: done
                // Gemini: candidates[].finishReason（如 STOP / MAX_TOKENS / SAFETY 等）
                if (
                    chunk?.choices?.some(choice => choice?.finish_reason) ||
                    chunk?.type === 'message_stop' ||
                    chunk?.type === 'done' ||
                    chunk?.candidates?.some(candidate => candidate?.finishReason)
                ) {
                    hasMessageStop = true;
                    streamCompletion.terminalSent = true;
                }

                if (addEvent) {
                    // fullOldResponseJson += chunk.type+"\n";
                    // fullResponseJson += chunk.type+"\n";
                    if (!clientDisconnected.value && !res.writableEnded) {
                        try {
                            await ensureStreamResponseHeaders();
                            markClientFirstOutput();
                            await writeWithBackpressure(res, `event: ${chunk.type}\n`);
                            anyDataSent = true;
                        } catch (writeErr) {
                            logger.error('[Stream] Failed to write event:', writeErr.message);
                            clientDisconnected.value = true;
                            break;
                        }
                    }
                    // logger.info(`event: ${chunk.type}\n`);
                }

                // fullOldResponseJson += JSON.stringify(chunk)+"\n";
                // fullResponseJson += JSON.stringify(chunk)+"\n\n";
                if (!clientDisconnected.value && !res.writableEnded) {
                    try {
                        await ensureStreamResponseHeaders();
                        markClientFirstOutput();
                        await writeWithBackpressure(res, `data: ${JSON.stringify(chunk)}\n\n`);
                        anyDataSent = true;
                        if (!late) observeWrittenChunk(delivery, chunk, nativeChunk);
                    } catch (writeErr) {
                        logger.error('[Stream] Failed to write data:', writeErr.message);
                        clientDisconnected.value = true;
                        break;
                    }
                }
                // logger.info(`data: ${JSON.stringify(chunk)}\n`);
            }
        }

        // 上游流正常结束但一个字节都没发给客户端：这是「静默空响应」，不能算成功。
        // 直接抛出通用空响应错误，交给下面的 isEmptyUpstreamResponse 分支做小额重试；
        // 同时避免把实际没有产出的凭证标记为健康。
        // 客户端主动断开属于正常情况，不在此列。
        if (!anyDataSent && !clientDisconnected.value) {
            finishRequestAttempt(genericAttempt, { status: 'empty', errorCode: 'empty_response' });
            throw createEmptyUpstreamResponseError(customName ? `${toProvider}/${customName}` : toProvider);
        }
        meteringAttempt.status = clientDisconnected.value ? 'client_aborted' : 'success';
        finishRequestAttempt(genericAttempt, { status: meteringAttempt.status, httpStatus: 200 });

        // 流式请求成功完成，统计使用次数，错误次数重置为0
        if (providerPoolManager && pooluuid && !clientDisconnected.value && !abortSignal.aborted) {
            const customNameDisplay = customName ? `, ${customName}` : '';
            logger.info(`[Provider Pool] Increasing usage count for ${toProvider} (${pooluuid}${customNameDisplay}) after successful stream request`);
            const recordSuccess = providerPoolManager.markProviderRequestSucceeded || providerPoolManager.markProviderHealthy;
            recordSuccess.call(providerPoolManager, toProvider, capturedProviderUpdate);
        }

    }  catch (error) {
        // Codex admits each retry before beginning its native attempt. A local
        // refusal has no attempt of its own and cannot erase the last dispatch.
        const rejectedLocally = ['local_provider_rpm', 'local_provider_policy'].includes(error.origin);
        const dispatched = streamUsageState.attempt;
        meteringAttempt.status = rejectedLocally && !dispatched ? 'not_sent'
            : dispatched?.status === 'client_aborted' ? 'client_aborted' : 'error';
        finishRequestAttempt(genericAttempt, {
            status: abortSignal.aborted ? 'client_aborted'
                : error.code === 'OFFICIAL_OPENAI_ROUTE_CHANGED' ? 'not_sent' : 'error',
            ...requestAttemptFailureFields(error)
        });
        // The Codex adapter still returns 499 to its caller; retain any known
        // upstream failure solely for the account-state updates below.
        error = error.providerFailure || error;
        const terminalOfficialDirect = stopOfficialDirectRetry(error);
        const upstreamLogDecision = getUpstreamErrorLogDecision(error, 'Server', toProvider, model);
        if (upstreamLogDecision.log) logger.error('\n[Server] Error during stream processing:', error.stack);
        logUpstreamResponse(error, 'Server', toProvider, model, upstreamLogDecision);

        if (error.recordProviderForNextRequest && pooluuid && CONFIG?._codexOverloadFailoverKey) {
            codexOverloadFailoverStore.recordFailure(CONFIG._codexOverloadFailoverKey, pooluuid);
            logger.info(`[Codex Overload] Recorded soft exclusion for next request: ${pooluuid}`);
        }
        
        if (toProvider === MODEL_PROVIDER.OPENAI_CUSTOM_RESPONSES && applyProviderRateLimitCooldown({
            error, config: CONFIG, providerPoolManager, providerType: toProvider,
            providerUuid: pooluuid, providerConfig: capturedProviderUpdate, requestedModel: model
        })) error.credentialMarkedUnhealthy = true;

        // An explicit stream limit survives partial delivery and cancellation.
        // Native images may have applied the same signal already.
        if (isCodexProviderType(toProvider) && (error.codexRetryPolicy === 'strict' || error.codexLimit) && !error.credentialMarkedUnhealthy
            && applyProviderRateLimitCooldown({ error, config: CONFIG, providerPoolManager,
                providerType: toProvider, providerUuid: pooluuid, providerConfig: capturedProviderUpdate, requestedModel: model })) {
            error.credentialMarkedUnhealthy = true;
        }


        // 如果已经发送了数据（包括 metadata），不进行重试（避免响应数据损坏或顺序错误）
        if (anyDataSent && !clientDisconnected.value && !abortSignal.aborted) {
            logger.info(`[Stream Retry] Cannot retry: data already sent to client`);
            // 直接发送错误并结束
            normalizeAntigravityCapacityExhaustion(error, toProvider, model);
            recordTerminalRequestFailure(error);
            const errorPayload = createStreamErrorResponse(error, fromProvider);
            if (!res.writableEnded) {
                try {
                    markClientFirstOutput();
                    await writeWithBackpressure(res, errorPayload);
                    res.end();
                } catch (writeErr) {
                    logger.error('[Stream] Failed to write error response:', writeErr.message);
                }
            }
            responseClosed = true;
            return;
        }
        
        if (error.origin === 'local_provider_rpm' || error.origin === 'local_provider_policy') {
            return await handleLocalProviderRpmFailure(error, {
                res, service, model, requestBody, fromProvider, toProvider, PROMPT_LOG_MODE,
                PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, customName, retryContext,
                accountIdentity, accountEmail, releaseAccountSlotOnce, stream: true
            });
        }

        // 获取状态码（用于日志记录，不再用于判断是否重试）
        const status = getErrorStatusCode(error);
        
        // 检查是否应该跳过错误计数（用于 429/5xx 等需要直接切换凭证的情况）
        if (isAntigravityModelNotFoundError(error, toProvider)) {
            normalizeAntigravityModelNotFound(error, model);
            providerPoolManager?.markAntigravityModelNotFound?.(toProvider, model, error.message);
        }
        const isAntigravityTransientCapacity = isAntigravityTransientCapacityError(error, toProvider);
        const isTerminalAntigravityUnavailable = isTerminalAntigravityModelUnavailable(error, toProvider);
        // Antigravity request/model errors must not quarantine the whole OAuth
        // credential; model capacity is tracked separately at model scope.
        const isTransientJitter = isTransientProviderJitterError(error);
        const skipErrorCount = error.skipErrorCount === true
            || isAntigravityTransientCapacity
            || toProvider === MODEL_PROVIDER.ANTIGRAVITY
            || isTransientJitter;
        // 检查是否应该切换凭证（用于 429/5xx/402/403 等情况）
        const shouldSwitchCredential = !error.skipRetry && !isTerminalAntigravityUnavailable
            && (error.shouldSwitchCredential === true
                || isAntigravityTransientCapacity
                || (isTransientJitter && toProvider !== MODEL_PROVIDER.ANTIGRAVITY));
        if (isTerminalAntigravityUnavailable) {
            providerPoolManager?.recordAntigravityRoutingEvent?.('retrySuppressed');
        }
        
        // 检查凭证是否已在底层被标记为不健康（避免重复标记）
        let credentialMarkedUnhealthy = error.credentialMarkedUnhealthy === true;

        if (!error.credentialMarkedUnhealthy && applyProviderRateLimitCooldown({
            error,
            config: CONFIG,
            providerPoolManager,
            providerType: toProvider,
            providerUuid: pooluuid,
            providerConfig: capturedProviderUpdate,
            requestedModel: model
        })) {
            credentialMarkedUnhealthy = true;
        }

        if (applyAntigravityAccountDisabledCooldown({
            error,
            providerPoolManager,
            providerType: toProvider,
            providerUuid: pooluuid,
            providerConfig: capturedProviderUpdate
        })) {
            credentialMarkedUnhealthy = true;
        }

        if (isDefinitiveProviderAuthFailure(error) && providerPoolManager && pooluuid) {
            logger.info(`[Provider Pool] Marking ${toProvider} (${pooluuid}) immediately unhealthy due to definitive stream auth failure (status: ${status || 'unknown'})`);
            providerPoolManager.markProviderUnhealthyImmediately(toProvider, capturedProviderUpdate, error.message);
            credentialMarkedUnhealthy = true;
        }
        
        // 如果底层未标记，且不跳过错误计数，则在此处标记
        if (!credentialMarkedUnhealthy && !skipErrorCount && providerPoolManager && pooluuid) {
            // 400 报错码通常是请求参数问题，不记录为提供商错误
            if (error.response?.status === 400) {
                logger.info(`[Provider Pool] Skipping unhealthy marking for ${toProvider} (${pooluuid}) due to status 400 (client error)`);
            } else {
                logger.info(`[Provider Pool] Marking ${toProvider} as unhealthy due to stream error (status: ${status || 'unknown'})`);
                // 如果是号池模式，并且请求处理失败，则标记当前使用的提供者为不健康
                providerPoolManager.markProviderUnhealthy(toProvider, capturedProviderUpdate, error.message);
                credentialMarkedUnhealthy = true;
            }
        }
        
        // 如果客户端已断开，不需要发送错误响应
        if (abortSignal.aborted) recordTerminalRequestFailure(requestAbortedError(abortSignal));
        if (clientDisconnected.value || abortSignal.aborted) {
            logger.info('[Stream] Skipping error response due to client disconnect');
            responseClosed = true;
            return;
        }

        // 如果需要切换凭证（无论是否标记不健康），都设置标记以触发重试
        if (shouldSwitchCredential && !credentialMarkedUnhealthy) {
            credentialMarkedUnhealthy = true; // 触发下面的重试逻辑
        }
        
        // 凭证已被标记为不健康后，尝试切换到新凭证重试
        // 不再依赖状态码判断，只要凭证被标记不健康且可以重试，就尝试切换
        const retryBudgetModel = resolveRetryBudgetModel(retryContext, model);
        const upstreamBudgetAvailable = hasUpstreamAttemptBudget(CONFIG, error, retryBudgetModel);
        if (!isTerminalAntigravityUnavailable && credentialMarkedUnhealthy && !upstreamBudgetAvailable) {
            providerPoolManager?.recordAntigravityRoutingEvent?.('retrySuppressed');
            logger.warn(`[Retry] Upstream attempt cap (${getMaxUpstreamAttempts(CONFIG, error, retryBudgetModel)}) reached for ${toProvider}/${model}; not switching credential again.`);
        }
        const strictOAuthSwitches = Number(retryContext?.codexCredentialSwitches || 0);
        const strictOfficialFallbackOnly = error.codexRetryPolicy === 'strict' && strictOAuthSwitches >= 2;
        const strictRouteAllowed = !strictOfficialFallbackOnly || (CONFIG?.GPT_MIXED_ROUTING_ENABLED === true
            && resolveKeyRoutingAssignment(CONFIG?.potluckKeyData || {}).routingMode === 'pool');
        const shouldSwitchNow = !hasSubmittedMixedCatalog() && !error.skipRetry && !terminalOfficialDirect && strictRouteAllowed && !(error.codexRetryPolicy === 'strict' && (error.skipRetry || !error.shouldSwitchCredential)) && shouldAttemptCredentialSwitch({
            isTerminalAntigravityUnavailable,
            isAntigravityTransientCapacity,
            credentialMarkedUnhealthy,
            upstreamBudgetAvailable,
            retryContext,
            CONFIG,
            currentRetry: error.codexRetryPolicy === 'strict' ? Math.min(strictOAuthSwitches, 1) : currentRetry,
            maxRetries: error.codexRetryPolicy === 'strict' ? Math.min(maxRetries, 2) : error.isGeminiMalformedFunctionCall
                ? Math.min(maxRetries, GEMINI_MALFORMED_FUNCTION_CALL_MAX_RETRIES)
                : maxRetries,
            providerPoolManager
        });
        if (shouldSwitchNow) {
            const isCodexTransient = isCodexTransientCredentialError(error);
            const isProviderTransient = isCodexTransient || isAntigravityTransientCapacity || error.isGeminiMalformedFunctionCall
                || (toProvider === MODEL_PROVIDER.ANTIGRAVITY
                    && (error.code === 'MODEL_LIST_UNAVAILABLE' || error.code === 'ANTIGRAVITY_ACCOUNT_DISABLED'));
            if (isAntigravityTransientCapacity) providerPoolManager.recordGeminiSchedulingEvent?.('retryAttempts');
            const failedCredentialUuids = [
                ...(retryContext?.failedCredentialUuids || []),
                pooluuid
            ].filter(Boolean);
            const rateLimitedCredentialUuids = [...new Set([
                ...(retryContext?.rateLimitedCredentialUuids || []),
                ...(isCodexUpstreamRateLimit(error, toProvider) ? [pooluuid] : [])
            ].filter(Boolean))];
            const failedProviderTypes = [
                ...(retryContext?.failedProviderTypes || []),
                toProvider
            ].filter(Boolean);
            // Codex 上游容量/过载已由服务端进行受控轮转，避免额外等待；其他类型保留原有抖动。
            const groupRateLimitWaitMs = error.codexRetryPolicy !== 'strict' && isCodexUpstreamRateLimit(error, toProvider)
                ? getCodexGroupRateLimitWaitMs(CONFIG, error)
                : 0;
            const randomDelay = groupRateLimitWaitMs > 0
                ? groupRateLimitWaitMs
                : ((error.codexRetryPolicy === 'strict' || isProviderTransient || (hasConfiguredCodexPoolWait(CONFIG) && isCodexUpstreamRateLimit(error, toProvider))) ? 0 : Math.floor(Math.random() * 10000));
            if (groupRateLimitWaitMs > 0) {
                CONFIG._codexRouting = {
                    ...(CONFIG._codexRouting || {}),
                    groupWaitMs: Number(CONFIG._codexRouting?.groupWaitMs || 0) + groupRateLimitWaitMs,
                    groupRetryCount: Number(CONFIG._codexRouting?.groupRetryCount || 0) + 1,
                    availabilityReason: 'UPSTREAM_RATE_LIMIT'
                };
            }
            updateGeminiRequestMetadata({ retryCount: currentRetry + 1 });
            logGeminiRetryDiagnostic({ mode: 'stream', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: false, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'scheduled' });
            logger.info(`[Stream Retry] Credential switch requested. Waiting ${randomDelay}ms before retry ${currentRetry + 1}/${maxRetries} with different credential...`);
            await releaseAccountSlotOnce();
            try {
                await waitWithAbort(randomDelay, abortSignal);
                throwIfRequestAborted(abortSignal);
            } catch (abortError) {
                recordTerminalRequestFailure(abortError);
                return;
            }
            
            try {
                // 动态导入以避免循环依赖
                const { getApiServiceWithFallback } = await import('../services/service-manager.js');
                const selectionDiagnostics = {};
                // 使用 acquireSlot: true 以占用新凭证的并发插槽
                const result = await getApiServiceWithFallback(CONFIG, model, {
                    acquireSlot: true,
                    abortSignal,
                    queueKey: retryContext?.queueKey,
                    queueRequestBytes: retryContext?.queueRequestBytes,
                    excludeProviderUuids: failedCredentialUuids,
                    retryableProviderUuids: rateLimitedCredentialUuids,
                    deprioritizeProviderTypes: failedProviderTypes,
                    allowExcludedProviderFallback: error.codexRetryPolicy !== 'strict' && isCodexTransient,
                    ...(strictOfficialFallbackOnly ? { excludeProviderTypes: [MODEL_PROVIDER.CODEX_API, toProvider] } : {}),
                    ...(shouldForceCodexFamilyFallback(error, toProvider, model)
                        ? { forceCodexModelFallback: true, modelFallbackReason: 'UPSTREAM_429' }
                        : {}),
                    selectionDiagnostics
                });
                if (shouldRecordRetryAudit(error)) {
                    codexTransientRetryObservability.record({
                        ...getCodexRetryAuditFields(CONFIG, error),
                        kind: getRetryAuditKind(error),
                        model,
                        providerUuid: pooluuid,
                        attempt: currentRetry + 1,
                        maxRetries,
                        eligibleCandidateCount: selectionDiagnostics.eligibleCandidateCount,
                        outcome: result?.service ? 'switch' : 'exhausted',
                        reused: Boolean(result?.uuid && failedCredentialUuids.includes(result.uuid)),
                        noEligible: !result?.service,
                        skipReasons: selectionDiagnostics.filterReasons,
                        healthCooldownSkipped: selectionDiagnostics.healthCooldownSkipped,
                        concurrencyLimitSkipped: selectionDiagnostics.concurrencyLimitSkipped
                    });
                }
                
                if (result?.service && hasConfiguredCodexPoolWait(CONFIG)
                    && !hasActiveCodexRetryBudget(retryContext, CONFIG)) {
                    await providerPoolManager.releaseAccountSlot(result.actualProviderType || toProvider, result.uuid);
                    throw error;
                }
                if (result && result.service) {
                    updateGeminiRequestMetadata({ providerUuid: result.uuid });
                    logGeminiRetryDiagnostic({ mode: 'stream', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: true, nextEligibleCount: selectionDiagnostics.eligibleCandidateCount, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'switch' });
                    logger.info(`[Stream Retry] Switched to new credential: ${result.uuid} (provider: ${result.actualProviderType})`);
                    const requestedResponseModel = retryContext?.clientRequestedModel || model;
                    const retryModelRouting = {
                        requestedModel: requestedResponseModel,
                        actualModel: result.actualModel || model,
                        modelFallbackReason: result.modelFallbackReason || CONFIG._modelRouting?.modelFallbackReason || null
                    };
                    applyModelFallbackResponseHeaders(res, retryModelRouting);
                    
                    // 使用新服务重试
                    const newRetryContext = {
                        ...retryContext,
                        CONFIG,
                        currentRetry: currentRetry + 1,
                        codexCredentialSwitches: advanceCodexCredentialSwitches(retryContext?.codexCredentialSwitches, toProvider, result.actualProviderType || toProvider),
                        maxRetries,
                        failedCredentialUuids,
                        rateLimitedCredentialUuids,
                        failedProviderTypes,
                        clientDisconnected,  // 传递断开状态
                        anyDataSent          // 传递数据发送状态
                    };
                    if (shouldPreserveFallbackResponseModel(retryModelRouting)) {
                        newRetryContext.clientResponseModel = requestedResponseModel;
                    }
                    
                    // 递归调用，使用新的服务
                    const sameAccount = canReuseRetryAccount(result, toProvider, pooluuid)
                        && !isGeminiDiagnosticsProvider(result.actualProviderType || toProvider);
                    return await handleStreamRequest(
                        res,
                        result.service,
                        result.actualModel || model,
                        await mixedRetryBody(requestBody, toProvider, result.actualProviderType || toProvider, retryContext),
                        fromProvider,
                        result.actualProviderType || toProvider,
                        PROMPT_LOG_MODE,
                        PROMPT_LOG_FILENAME,
                        providerPoolManager,
                        result.uuid,
                        result.serviceConfig?.customName || (sameAccount ? customName : null),
                        newRetryContext,
                        result.serviceConfig?.codexAccountKey || result.serviceConfig?.codexAccountId || (sameAccount ? accountIdentity : null),
                        result.serviceConfig?.codexEmail || result.serviceConfig?.accountEmail || (sameAccount ? accountEmail : null)
                    );
                } else {
                    logGeminiRetryDiagnostic({ mode: 'stream', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: false, nextEligibleCount: selectionDiagnostics.eligibleCandidateCount, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'exhausted' });
                    logger.info(`[Stream Retry] No healthy credential available for retry.`);
                    logSkippedAntigravityCapacitySwitch('Stream Retry', {
                        isAntigravityTransientCapacity,
                        isTerminalAntigravityUnavailable,
                        CONFIG,
                        providerPoolManager,
                        currentRetry,
                        maxRetries,
                        upstreamBudgetAvailable
                    });
                }
            } catch (retryError) {
                if (abortSignal.aborted) { recordTerminalRequestFailure(requestAbortedError(abortSignal)); return; }
                if (shouldRecordRetryAudit(error)) {
                    codexTransientRetryObservability.record({
                        ...getCodexRetryAuditFields(CONFIG, error),
                        kind: getRetryAuditKind(error),
                        model,
                        providerUuid: pooluuid,
                        attempt: currentRetry + 1,
                        maxRetries,
                        outcome: 'exhausted',
                        noEligible: true,
                        skipReasons: retryError.filterReasons
                    });
                }
                logger.error(`[Stream Retry] Failed to get alternative service:`, retryError.message);
                logSkippedAntigravityCapacitySwitch('Stream Retry', {
                    isAntigravityTransientCapacity,
                    isTerminalAntigravityUnavailable,
                    CONFIG,
                    providerPoolManager,
                    currentRetry,
                    maxRetries,
                    upstreamBudgetAvailable
                });
            }
        } else {
            logSkippedAntigravityCapacitySwitch('Stream Retry', {
                isAntigravityTransientCapacity,
                isTerminalAntigravityUnavailable,
                CONFIG,
                providerPoolManager,
                currentRetry,
                maxRetries,
                upstreamBudgetAvailable
            });
        }

        // 使用新方法创建符合 fromProvider 格式的流式错误响应
        normalizeAntigravityCapacityExhaustion(error, toProvider, model);
        recordTerminalRequestFailure(error);
        const errorPayload = createStreamErrorResponse(error, fromProvider);
        if (!clientDisconnected.value && !res.writableEnded) {
            try {
                await ensureStreamResponseHeaders();
                markClientFirstOutput();
                await writeWithBackpressure(res, errorPayload);
                res.end();
            } catch (writeErr) {
                logger.error('[Stream] Failed to write error response:', writeErr.message);
            }
        }
        responseClosed = true;
    } finally {
        // Meter independently of conversion, terminal validation and disconnects.
        // Consumers merge within attemptId, then choose the successful/last
        // attempt for billing and retain every attempt for account attribution.
        // This also captures usage-only tails that were never yielded to the client.
        if (streamUsageState) {
            if (previousUsageState === undefined) delete requestBody[STREAM_USAGE_STATE];
            else requestBody[STREAM_USAGE_STATE] = previousUsageState;
            const requestId = getPluginHookRequestId(CONFIG);
            const tail = extractUsage({ usageMetadata: streamUsageState.usageMetadata });
            const usage = mergeUsage(mergeUsage(streamUsageState.usage, tail), streamUsageState.codexUsage);
            meteringAttempt.isStream = true;
            meteringAttempt.usageKnown = (streamUsageState.known ?? Boolean(streamUsageState.usage))
                || usageKnown(tail) === true || Boolean(streamUsageState.codexUsage);
            if (genericAttempt && meteringAttempt.usageKnown) genericAttempt.usage = usage;
            if (requestId) {
                for (const prior of streamUsageState.previous || []) {
                    try {
                        await getPluginManager().executeHook('onStreamChunk', {
                            requestId, nativeChunk: { usage: prior.usage }, usageAttempt: prior.attempt,
                            chunkToSend: null, fromProvider, toProvider, providerUuid: pooluuid,
                            providerName: customName, accountIdentity, accountEmail, model: prior.attempt.model
                        });
                    } catch {}
                }
                try {
                    await getPluginManager().executeHook('onStreamChunk', {
                        requestId, nativeChunk: { usage }, usageAttempt: usageAttemptContext(),
                        chunkToSend: null, fromProvider, toProvider, providerUuid: pooluuid,
                        providerName: customName, accountIdentity, accountEmail,
                        model: getUsageTrackingModel(model, requestBody, toProvider)
                    });
                } catch (e) {}
            }
        }
        // 单例转换器中的 Gemini → OpenAI 状态不能只依赖上游 finishReason 清理。
        // 客户端 close、上游 throw、无终止块 EOF 都会绕过转换器的正常终止分支。
        // 状态保存在“来源协议”的转换器内：Gemini → OpenAI 时必须释放 GeminiConverter，
        // 不能传客户端 fromProvider（OpenAI）或未归一化的 provider 名。
        if (needsConversion && streamRequestId) {
            releaseStreamState(getProtocolPrefix(toProvider), streamRequestId);
        }

        // 释放并发插槽
        await releaseAccountSlotOnce();
        logGeminiCleanupDiagnostic({ mode: 'stream', model, providerType: toProvider, providerUuid: pooluuid, clientAborted: clientDisconnected.value, leaseReleased: Boolean(providerPoolManager && pooluuid), upstreamAborted: clientDisconnected.value, retryTimerCancelled: false, startedAt: retryContext?._startedAt });

        // 只在首次请求时移除事件监听器（避免重试时误删）
        if (!isRetry) {
            res.off('close', onClientClose);
            res.off('error', onClientError);
        }
        
        // 只在非重试或重试失败时才发送结束标记
        // 如果是重试成功，递归调用会处理结束标记
        if (!responseClosed && !clientDisconnected.value && !isRetry) {
            hasMessageStop ||= streamCompletion.terminalSent;
            // 根据客户端协议发送相应的流式结束标记
            const clientProtocol = getProtocolPrefix(fromProvider);
            if (!res.writableEnded) {
                try {
                    if (clientProtocol === MODEL_PROTOCOL_PREFIX.OPENAI) {
                        await writeWithBackpressure(res, 'data: [DONE]\n\n');
                        hasMessageStop = true;
                    } else if (clientProtocol === MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES) {
                        // OpenAI Responses 以 response.completed/response.incomplete（或 error）作为结束事件。
                        // 连接关闭即表示流结束；不要再追加 `event: done` + `data: {}`，否则会触发下游类型校验失败（AI_TypeValidationError）。
                    } else if (clientProtocol === MODEL_PROTOCOL_PREFIX.CLAUDE) {
                        if (!hasMessageStop) {
                            const messageStop = { type: 'message_stop' };
                            if (includeAntigravityModelMetadata) {
                                addAntigravityModelMetadata(
                                    messageStop,
                                    antigravityRequestModel,
                                    antigravityResponseModel
                                );
                            }
                            await writeWithBackpressure(res, 'event: message_stop\n');
                            await writeWithBackpressure(res, `data: ${JSON.stringify(messageStop)}\n\n`);
                            hasMessageStop = true;
                        }
                    } else if (clientProtocol === MODEL_PROTOCOL_PREFIX.GEMINI) {
                        if (!hasMessageStop) {
                            const terminalChunk = { candidates: [{ finishReason: 'STOP' }] };
                            if (includeAntigravityModelMetadata) {
                                addAntigravityModelMetadata(
                                    terminalChunk,
                                    antigravityRequestModel,
                                    antigravityResponseModel
                                );
                            }
                            await writeWithBackpressure(res, `data: ${JSON.stringify(terminalChunk)}\n\n`);
                            hasMessageStop = true;
                        }
                    }
                    res.end();
                } catch (writeErr) {
                    logger.error('[Stream] Failed to write completion marker:', writeErr.message);
                }
            }
        }
        
        // 只在首次请求时记录日志（避免重试时重复记录）
        if (!isRetry) {
            await logConversation('output', fullResponseText, PROMPT_LOG_MODE, PROMPT_LOG_FILENAME);
        }
        // fs.writeFile('oldResponseChunk'+Date.now()+'.json', fullOldResponseJson);
        // fs.writeFile('responseChunk'+Date.now()+'.json', fullResponseJson);
    }
}


// Internal lifecycle evidence shared across unary retries, never read from JSON.
const UNARY_DELIVERY_OUTCOME = Symbol('unaryDeliveryOutcome');

function unaryNoContentUsageAttempt(body, fields, attempt = getRequestAttempts(body).at(-1)) {
    if (!attempt) return null;
    return { ...fields, attemptId: attempt.attemptId, sequence: getRequestAttempts(body).indexOf(attempt) + 1,
        status: attempt.status, isStream: false, usageKnown: Boolean(attempt.usage), providerUuid: attempt.providerUuid || fields.pooluuid,
        providerName: fields.customName };
}

async function meterNoContentAttempts(body, config, fields) {
    const requestId = getPluginHookRequestId(config);
    if (!requestId) return;
    for (const attempt of getRequestAttempts(body)) {
        if (!attempt.usage || attempt.noContentMetered || attempt.status === 'success') continue;
        attempt.noContentMetered = true;
        try {
            await getPluginManager().executeHook('onStreamChunk', {
                requestId, nativeChunk: { usage: attempt.usage }, chunkToSend: null,
                usageAttempt: unaryNoContentUsageAttempt(body, fields, attempt), ...fields
            });
        } catch {}
    }
}

async function deliverLunaDeadline(res, error, fromProvider) {
    recordTerminalRequestFailure(error);
    if (res.headersSent || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) res.destroy?.();
        return;
    }
    await handleUnifiedResponse(res, JSON.stringify(createErrorResponse(error, fromProvider)), false, 504);
}

export async function handleUnaryRequest(res, service, model, requestBody, fromProvider, toProvider, PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, customName, retryContext = null, accountIdentity = null, accountEmail = null) {
    const capturedProviderUpdate = providerPoolManager?.getCapturedProviderConfig?.(toProvider, pooluuid) || { uuid: pooluuid };
    // 重试上下文：包含 CONFIG 和重试计数
    // maxRetries: 凭证切换最大次数（跨凭证），默认 2 次
    const maxRetries = retryContext?.maxRetries ?? DEFAULT_CREDENTIAL_SWITCH_MAX_RETRIES;
    const currentRetry = retryContext?.currentRetry ?? 0;
    const CONFIG = retryContext?.CONFIG;
    const ownsAbortController = !retryContext?.abortController;
    const localAbortController = retryContext?.abortController || new AbortController();
    const abortSignal = ownsAbortController
        ? AbortSignal.any([requestAbortSignal(retryContext), localAbortController.signal, requestBody?.[REQUEST_ABORT_SIGNAL]].filter(Boolean))
        : retryContext.abortSignal;
    const onClientClose = () => { if (!res.writableEnded) localAbortController.abort(); };
    if (ownsAbortController) res.on?.('close', onClientClose);
    retryContext = { ...retryContext, abortSignal, abortController: localAbortController };
    const protectedCodexRetry = toProvider === MODEL_PROVIDER.CODEX_API
        && (CONFIG?._codexRouting?.routingMode || CONFIG?.potluckKeyData?.routingMode) === 'pool';
    const releaseAccountSlotOnce = accountSlotRelease(providerPoolManager, toProvider, pooluuid, protectedCodexRetry);
    const entryAttemptCount = getRequestAttempts(requestBody).length;
    const entrySends = activeNoContentPolicy(requestBody)?.sends || 0;
    const cleanupStartedAt = performance.now();
    let genericAttempt = null;
    let unaryCharge;
    let nativeResponse;
    let chatResultReceived = false;
    
    try{
        throwIfRequestAborted(abortSignal);
        // The service returns the response in its native format (toProvider).
        const clientProtocol = getProtocolPrefix(fromProvider);
        const upstreamProtocol = getProtocolPrefix(toProvider);
        const needsConversion = clientProtocol !== upstreamProtocol;
        requestBody.model = model;
        // fs.writeFile('oldRequest'+Date.now()+'.json', JSON.stringify(requestBody));
        assertCodexRoutingIntegrity(CONFIG || {}, pooluuid);
        // Attribute the request to the routed provider before the upstream call,
        // otherwise a failure is reported against the default provider.
        requestContext.get('runtimeRequest')?.setMetadata?.({
            model,
            providerType: toProvider,
            stream: false
        });
        if (!(isCodexProvider(toProvider) && (service?.codexApiService?.config?.retryPolicy || service?.config?.retryPolicy) === 'strict')) unaryCharge = recordUpstreamAttempt();
        if (isCodexProvider(toProvider) && requestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY]) {
            delete requestBody[CODEX_FINGERPRINT_CONTEXT_KEY].downstreamCodexTurnState;
            delete requestBody[CODEX_FINGERPRINT_CONTEXT_KEY].upstreamResponseModel;
        }
        genericAttempt = !isCodexProvider(toProvider) && !hasMixedNativeAttempts(toProvider) ? beginRequestAttempt(requestBody, {
            providerType: toProvider,
            providerUuid: pooluuid || null,
            plannedModel: retryContext?.clientRequestedModel || model,
            outboundModel: model,
            reasoningEffort: requestBody?.reasoning?.effort || requestBody?.reasoning_effort || null,
            serviceTier: requestBody?.service_tier || null,
            stream: false
        }) : null;
        throwIfRequestAborted(abortSignal);
        Object.defineProperty(requestBody, REQUEST_ABORT_SIGNAL, { value: abortSignal, configurable: true });
        Object.defineProperty(requestBody, REQUEST_ROUTING_MODE, { value: CONFIG?._codexRouting?.routingMode || CONFIG?.potluckKeyData?.routingMode || 'legacy', configurable: true });
        Object.defineProperty(requestBody, REQUEST_POOL_WAIT_ENABLED, { value: hasConfiguredCodexPoolWait(CONFIG), configurable: true });
        if (isCodexProvider(toProvider) && requestBody[REQUEST_ROUTING_MODE] === 'pool') {
            // This is a negative preflight only. The live selector still owns
            // account identity, queue fairness, concurrency and admission.
            Object.defineProperty(requestBody, CAN_REPLACE_BUFFERED_TEXT, { configurable:true, value: () => {
                if (res.headersSent || res.writableEnded || res.destroyed || abortSignal.aborted
                    || !providerPoolManager || currentRetry >= maxRetries
                    || !hasUpstreamAttemptBudget(CONFIG, null, resolveRetryBudgetModel(retryContext, model))) return false;
                const pool = providerPoolManager.providerStatus?.[toProvider];
                if (!Array.isArray(pool)) return !retryContext.rpmReselections;
                if (retryContext.rpmReselections && !retryContext.rpmTargetCurrent?.()) return false;
                // Without a verified alternative, keep waiting for the buffered
                // answer. Do not do asynchronous credential I/O from the timer.
                const eligible = retryContext.rpmReselections && codexAlternativeFilter(
                    pool.map(({config:c}) => ({uuid:c?.uuid, key:c?.codexAccountKey})), {
                        sourceUuid:pooluuid, sourceIdentity:accountIdentity,
                        excludedUuids:retryContext.rpmExcludedUuids,
                        excludedAccounts:requestContext.get('providerRpmExcludedAccounts')
                    });
                return pool.some(({config:c, state}) => c?.uuid && c.uuid !== pooluuid
                    && (eligible ? eligible(c.uuid, c.codexAccountKey)
                        : !accountIdentity || !c.codexAccountKey || c.codexAccountKey !== accountIdentity)
                    && !c.isDisabled && !c.isArchived && !c.needsRefresh && c.isHealthy !== false
                    && !c.notSupportedModels?.includes(model)
                    && !(Number(c.concurrencyLimit) > 0 && state?.activeCount >= Number(c.concurrencyLimit)));
            }});
            // A pre-send handoff retains the policy but the capacity check belongs to the new account.
            const policy = activeNoContentPolicy(requestBody);
            if (policy?.sends === 0) policy.canReplaceBufferedText = requestBody[CAN_REPLACE_BUFFERED_TEXT];
        }
        nativeResponse = await service.generateContent(model, requestBody);
        // The adapter owns transport retries. Once it returns a result,
        // translating that result to Chat must never dispatch another request.
        chatResultReceived = clientProtocol === MODEL_PROTOCOL_PREFIX.OPENAI
            && [MODEL_PROTOCOL_PREFIX.CODEX, MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES].includes(upstreamProtocol);
        assertLunaDeadline();
        observeOfficialDirectOutput(nativeResponse);
        throwIfGeminiResponseFailed(nativeResponse, toProvider);
        const antigravityRequestModel = isAntigravityProvider(toProvider)
            ? normalizeResponseModelValue(requestBody?.model) || normalizeResponseModelValue(model)
            : null;
        const antigravityResponseModel = isAntigravityProvider(toProvider)
            ? extractAntigravityResponseModel(nativeResponse)
            : null;
        finishRequestAttempt(genericAttempt, {
            status: 'success',
            httpStatus: 200,
            upstreamResponseModel: nativeResponse?.model || nativeResponse?.response?.model || null
        });
        const turnState = requestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY]?.downstreamCodexTurnState;
        if (isCodexProvider(toProvider) && turnState && !res.headersSent) {
            res.setHeader('X-Codex-Turn-State', turnState);
        }
        
        // 如果提供者内部发生了模型回退（如 Antigravity 自动降级），同步更新本地 model 变量
        // 这确保了后续的监控钩子和统计插件记录的是实际使用的模型
        if (requestBody.model && requestBody.model !== model) {
            model = requestBody.model;
        }
        const usageTrackingModel = getUsageTrackingModel(model, requestBody, toProvider);
        requestContext.get('runtimeRequest')?.setMetadata?.({
            model: usageTrackingModel,
            providerType: toProvider,
            stream: false
        });
        
        // Convert the response back to the client's format (fromProvider), if necessary.
        let clientResponse = nativeResponse;
        if (needsConversion) {
            logger.debug(`[Response Convert] Converting response from ${toProvider} to ${fromProvider}`);
            clientResponse = convertData(nativeResponse, 'response', toProvider, fromProvider, model);
        }
        clientResponse = preserveClientResponseModel(clientResponse, retryContext);
        if (isAntigravityProvider(toProvider)) {
            clientResponse = addAntigravityModelMetadata(
                clientResponse,
                antigravityRequestModel,
                antigravityResponseModel
            );
        }

        // Finish conversion and serialization before announcing success to
        // usage hooks. A serialization failure has the same owner as conversion.
        const chatPayload = chatResultReceived ? JSON.stringify(clientResponse) : undefined;
        // Preserve known failed-attempt usage before the successful attempt selects billing.
        if (activeNoContentPolicy(requestBody)) await meterNoContentAttempts(requestBody, CONFIG, { model: usageTrackingModel, fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail });
        // 监控钩子：非流式响应
        const hookRequestId = getPluginHookRequestId(CONFIG);
        if (hookRequestId) {
            try {
                const pluginManager = getPluginManager();
                // A malformed final usage must not erase an earlier valid
                // observation from this attempt, or change client delivery.
                const observed = activeNoContentPolicy(requestBody) && getRequestAttempts(requestBody).at(-1)?.usage;
                const fallback = observed && usageKnown(extractUsage(nativeResponse)) !== true;
                await withLunaDeadline(() => pluginManager.executeHook('onUnaryResponse', {
                    nativeResponse: fallback ? { ...nativeResponse, usage: observed } : nativeResponse,
                    clientResponse,
                    ...(activeNoContentPolicy(requestBody) ? { usageAttempt: unaryNoContentUsageAttempt(requestBody, { model: usageTrackingModel, fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail }) } : {}),
                    fromProvider,
                    toProvider,
                    providerUuid: pooluuid,
                    providerName: customName,
                    accountIdentity,
                    accountEmail,
                    model: usageTrackingModel,
                    requestId: hookRequestId
                }));
            } catch (e) {}
        }

        //logger.info(`[Response] Sending response to client: ${JSON.stringify(clientResponse)}`);
        assertLunaDeadline();
        await handleUnifiedResponse(res, chatPayload ?? JSON.stringify(clientResponse), false);
        if (retryContext[UNARY_DELIVERY_OUTCOME]) retryContext[UNARY_DELIVERY_OUTCOME].state = 'delivered';
        // Logging must never turn a completed, billed response into a second
        // upstream request. Validate and deliver first, then observe best-effort.
        if (PROMPT_LOG_MODE === 'console' || PROMPT_LOG_MODE === 'file') {
            try {
                await logConversation('output', extractResponseText(nativeResponse, toProvider), PROMPT_LOG_MODE, PROMPT_LOG_FILENAME);
            } catch {
                logger.warn('[Response] Skipped unreadable conversation output');
            }
        }
        // fs.writeFile('oldResponse'+Date.now()+'.json', JSON.stringify(clientResponse));
        
        // 一元请求成功完成，统计使用次数，错误次数重置为0
        if (providerPoolManager && pooluuid) {
            const customNameDisplay = customName ? `, ${customName}` : '';
            logger.info(`[Provider Pool] Increasing usage count for ${toProvider} (${pooluuid}${customNameDisplay}) after successful unary request`);
            const recordSuccess = providerPoolManager.markProviderRequestSucceeded || providerPoolManager.markProviderHealthy;
            recordSuccess.call(providerPoolManager, toProvider, capturedProviderUpdate);
        }
    } catch (error) {
        if (chatResultReceived && (res.headersSent || res.writableEnded)) return;
        const deadlineExceeded = error?.code === 'LUNA_DEADLINE_EXCEEDED' || abortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED';
        if (error?.code === INVALID_STRUCTURED_OUTPUT || (chatResultReceived && !deadlineExceeded && !abortSignal.aborted)) {
            error = normalizedOutputError(error?.code === INVALID_STRUCTURED_OUTPUT || strictChatDelivery());
            // Conversion can fail after the adapter recorded upstream success.
            // Preserve its usage, but do not classify failed delivery as success.
            const attempt = genericAttempt || getRequestAttempts(requestBody).at(-1);
            const usage = nativeResponse?.response?.usage ?? nativeResponse?.usage;
            const usageModel = getUsageTrackingModel(model, requestBody, toProvider);
            let recoveredUsage;
            if (!attempt?.usage && usage) {
                try { recoveredUsage = normalizeUsageCandidate(usage); }
                catch { logger.warn('[Response] Unable to recover malformed upstream usage'); }
            }
            finishRequestAttempt(attempt, {
                status: 'error', ...requestAttemptFailureFields(error),
                ...(recoveredUsage ? {usage:recoveredUsage} : {})
            });
            if (retryContext[UNARY_DELIVERY_OUTCOME]) Object.assign(retryContext[UNARY_DELIVERY_OUTCOME], {
                state: 'failed', failureCode:error.code, outputFailure:true
            });
            const terminal = recordTerminalRequestFailure(error);
            if (terminal) terminal.errorClass = error.code;
            await meterNoContentAttempts(requestBody, CONFIG, {
                model: usageModel, fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail
            });
            if (!res.headersSent) res.setHeader('x-should-retry', 'false');
            if (!res.destroyed && !res.writableEnded) await handleUnifiedResponse(res, JSON.stringify(error.response.data), false, 502);
            return;
        }
        finishRequestAttempt(genericAttempt, {
            status: abortSignal.aborted ? 'client_aborted'
                : error.code === 'OFFICIAL_OPENAI_ROUTE_CHANGED' ? 'not_sent' : 'error',
            ...requestAttemptFailureFields(error)
        });
        // Client cancellation / deadline retain their own classification.
        if (chatResultReceived) {
            error.skipRetry = true;
            error.skipErrorCount = true;
            error.shouldSwitchCredential = false;
        }
        const noContentPolicy = activeNoContentPolicy(requestBody);
        if (noContentPolicy && retryContext[UNARY_DELIVERY_OUTCOME]?.state === 'delivered') return;
        if (noContentPolicy && retryContext[UNARY_DELIVERY_OUTCOME]) retryContext[UNARY_DELIVERY_OUTCOME].state = 'failed';
        if (error === requestContext.get('codexRpmHandoff')?.rejection && noContentPolicy?.sends === entrySends
            && getRequestAttempts(requestBody).length === entryAttemptCount) {
            // The gate rejected before an actual attempt, including a target
            // selected after an earlier successful pre-send RPM handoff.
            if (unaryCharge && requestContext.get('upstreamAttempts') === unaryCharge) requestContext.set('upstreamAttempts', unaryCharge - 1);
            if (entrySends === 0) recordLunaDecision({rpmSelectionOutcome:'binding_changed'});
            else {
                getRequestAttempts(requestBody).at(-1).noContentRetryResult = 'binding_changed';
                recordLunaDecision({retryDecision:'blocked',retryBlockedReason:'binding_changed'});
            }
        }
        const initialRpmDenial = unchargeInitialLunaDenial(error, requestBody, noContentPolicy, pooluuid, model, toProvider, unaryCharge);
        if (noContentPolicy && !initialRpmDenial) noContentPolicy.lastError = error;
        if (noContentPolicy && (noContentPolicy.hasContent
            || noContentPolicy.replayDisabled || noContentPolicy.retryVeto
            || noContentPolicy.transportInterrupted || noContentPolicy.sends >= 2)) {
            error.skipRetry = true;
            error.shouldSwitchCredential = false;
        }
        if (error.code === 'LUNA_DEADLINE_EXCEEDED' || abortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED') {
            if (retryContext[UNARY_DELIVERY_OUTCOME]) Object.assign(retryContext[UNARY_DELIVERY_OUTCOME], {state:'failed', failureCode:'LUNA_DEADLINE_EXCEEDED'});
            error = abortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED' ? abortSignal.reason : error;
            await meterNoContentAttempts(requestBody, CONFIG, {model, fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail});
            await deliverLunaDeadline(res, error, fromProvider);
            return;
        }
        if (error.isCodexNoContent || error.isCodexPreOutputOverload || error.isCodexSafeReset) {
            const originalOverload = error.isCodexPreOutputOverload ? error : null;
            if (originalOverload?.recordProviderForNextRequest && pooluuid && CONFIG?._codexOverloadFailoverKey) {
                codexOverloadFailoverStore.recordFailure(CONFIG._codexOverloadFailoverKey, pooluuid);
            }
            await meterNoContentAttempts(requestBody, CONFIG, { model, fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail });
            if (!abortSignal.aborted && !res.headersSent && !res.writableEnded && !res.destroyed
                && currentRetry < maxRetries && error.shouldSwitchCredential && !noContentPolicy.retried
                && (!originalOverload || !error.skipRetry)
                && hasUpstreamAttemptBudget(CONFIG, error, resolveRetryBudgetModel(retryContext, model))
                && noContentPolicy.sends < 2 && hasNoContentRetryTime(noContentPolicy)) {
                noContentPolicy.retried = true;
                const retryCause = error.isCodexSafeReset ? 'ECONNRESET'
                    : ['timeout','completion_timeout'].includes(error.noContentReason) ? 'timeout' : undefined;
                recordLunaDecision({retryDecision:'selecting', ...(retryCause ? {retryCause} : {})});
                try {
                    await releaseBeforeCodexAlternative(releaseAccountSlotOnce, abortSignal, protectedCodexRetry);
                    throwIfRequestAborted(abortSignal);
                    const { getCodexNoContentAlternative } = await import('../services/service-manager.js');
                    const result = await getCodexNoContentAlternative(CONFIG, model, {
                        providerType: toProvider, providerUuid: pooluuid, accountIdentity, signal: abortSignal,
                        allowExpiredDeadline: Boolean(retryCause), ...(retryCause ? {retryCause} : {})
                    });
                    if (abortSignal.aborted || res.headersSent || res.writableEnded || res.destroyed) {
                        await providerPoolManager.releaseAccountSlot(toProvider, result.uuid);
                        throw requestAbortedError(abortSignal);
                    }
                    if (!hasNoContentRetryTime(noContentPolicy)) {
                        await providerPoolManager.releaseAccountSlot(toProvider, result.uuid);
                        throw noContentError('attempt_budget', false);
                    }
                    getRequestAttempts(requestBody).at(-1).noContentRetryResult = 'switched';
                    recordLunaDecision({retryDecision:'switched'});
                    protectCodexAlternativeTarget(result);
                    return await handleUnaryRequest(res, result.service, model, requestBody, fromProvider, toProvider,
                        PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, result.uuid,
                        result.serviceConfig?.customName, retryContext, result.serviceConfig?.codexAccountKey,
                        result.serviceConfig?.codexEmail);
                } catch (selectionError) {
                    error = selectionError.code === 'COORDINATION_UNAVAILABLE' ? selectionError : originalOverload || selectionError;
                    getRequestAttempts(requestBody).at(-1).noContentRetryResult = selectionError.noContentReason || 'cancelled';
                    recordLunaDecision({retryDecision:'blocked', retryBlockedReason:selectionError.noContentReason || 'selection_failed'});
                }
            }
            if (abortSignal.aborted) {
                const aborted = requestAbortedError(abortSignal);
                recordTerminalRequestFailure(aborted);
                if (aborted.code === 'LUNA_DEADLINE_EXCEEDED') {
                    if (retryContext[UNARY_DELIVERY_OUTCOME]) retryContext[UNARY_DELIVERY_OUTCOME].failureCode = 'LUNA_DEADLINE_EXCEEDED';
                    await deliverLunaDeadline(res, aborted, fromProvider);
                }
                return;
            }
            recordTerminalRequestFailure(error);
            const response = createErrorResponse(error, fromProvider);
            await handleUnifiedResponse(res, JSON.stringify(response), false, getNumericHttpStatus(error) ?? 504);
            return;
        }
        const afterTerminal = error.codexAfterTerminal || error.providerFailure?.codexAfterTerminal;
        if (noContentPolicy || afterTerminal) {
            await meterNoContentAttempts(requestBody, CONFIG, { model: afterTerminal ? getUsageTrackingModel(model, requestBody, toProvider) : model,
                fromProvider, toProvider, pooluuid, customName, accountIdentity, accountEmail });
        }
        // The Codex adapter still returns 499 to its caller; retain any known
        // upstream failure solely for the account-state updates below.
        error = error.providerFailure || error;
        stopOfficialDirectRetry(error);
        const upstreamLogDecision = getUpstreamErrorLogDecision(error, 'Server', toProvider, model);
        if (String(toProvider || '').startsWith('openai-codex-oauth')) {
            if (upstreamLogDecision.log) logger.error('[Server] Codex unary request failed');
        } else {
            if (upstreamLogDecision.log) logger.error('\n[Server] Error during unary processing:', error.stack);
            logUpstreamResponse(error, 'Server', toProvider, model, upstreamLogDecision);
        }

        if (error.recordProviderForNextRequest && pooluuid && CONFIG?._codexOverloadFailoverKey) {
            codexOverloadFailoverStore.recordFailure(CONFIG._codexOverloadFailoverKey, pooluuid);
            logger.info(`[Codex Overload] Recorded soft exclusion for next request: ${pooluuid}`);
        }
        
        if (error.origin === 'local_provider_rpm' || error.origin === 'local_provider_policy') {
            return await handleLocalProviderRpmFailure(error, {
                res, service, model, requestBody, fromProvider, toProvider, PROMPT_LOG_MODE,
                PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, customName, retryContext,
                accountIdentity, accountEmail, releaseAccountSlotOnce, stream: false, initialRpmDenial
            });
        }

        // 获取状态码（用于日志记录，不再用于判断是否重试）
        const status = getErrorStatusCode(error);
        
        // 检查是否应该跳过错误计数（用于 429/5xx 等需要直接切换凭证的情况）
        if (isAntigravityModelNotFoundError(error, toProvider)) {
            normalizeAntigravityModelNotFound(error, model);
            providerPoolManager?.markAntigravityModelNotFound?.(toProvider, model, error.message);
        }
        const isAntigravityTransientCapacity = isAntigravityTransientCapacityError(error, toProvider);
        const isTerminalAntigravityUnavailable = isTerminalAntigravityModelUnavailable(error, toProvider);
        // Antigravity request/model errors must not quarantine the whole OAuth
        // credential; model capacity is tracked separately at model scope.
        const isTransientJitter = isTransientProviderJitterError(error);
        const skipErrorCount = error.skipErrorCount === true
            || isAntigravityTransientCapacity
            || toProvider === MODEL_PROVIDER.ANTIGRAVITY
            || isTransientJitter;
        // 检查是否应该切换凭证（用于 429/5xx/402/403 等情况）
        const shouldSwitchCredential = !error.skipRetry && !isTerminalAntigravityUnavailable
            && (error.shouldSwitchCredential === true
                || isAntigravityTransientCapacity
                || (isTransientJitter && toProvider !== MODEL_PROVIDER.ANTIGRAVITY));
        if (isTerminalAntigravityUnavailable) {
            providerPoolManager?.recordAntigravityRoutingEvent?.('retrySuppressed');
        }
        
        // 检查凭证是否已在底层被标记为不健康（避免重复标记）
        let credentialMarkedUnhealthy = error.credentialMarkedUnhealthy === true;

        if (!error.credentialMarkedUnhealthy && applyProviderRateLimitCooldown({
            error,
            config: CONFIG,
            providerPoolManager,
            providerType: toProvider,
            providerUuid: pooluuid,
            providerConfig: capturedProviderUpdate,
            requestedModel: model
        })) {
            credentialMarkedUnhealthy = true;
        }

        if (applyAntigravityAccountDisabledCooldown({
            error,
            providerPoolManager,
            providerType: toProvider,
            providerUuid: pooluuid,
            providerConfig: capturedProviderUpdate
        })) {
            credentialMarkedUnhealthy = true;
        }

        if (isDefinitiveProviderAuthFailure(error) && providerPoolManager && pooluuid) {
            logger.info(`[Provider Pool] Marking ${toProvider} (${pooluuid}) immediately unhealthy due to definitive unary auth failure (status: ${status || 'unknown'})`);
            providerPoolManager.markProviderUnhealthyImmediately(toProvider, capturedProviderUpdate, error.message);
            credentialMarkedUnhealthy = true;
        }
        
        // 如果底层未标记，且不跳过错误计数，则在此处标记
        if (!credentialMarkedUnhealthy && !skipErrorCount && providerPoolManager && pooluuid) {
            // 400 报错码通常是请求参数问题，不记录为提供商错误
            if (error.response?.status === 400) {
                logger.info(`[Provider Pool] Skipping unhealthy marking for ${toProvider} (${pooluuid}) due to status 400 (client error)`);
            } else {
                logger.info(`[Provider Pool] Marking ${toProvider} as unhealthy due to unary error (status: ${status || 'unknown'})`);
                // 如果是号池模式，并且请求处理失败，则标记当前使用的提供者为不健康
                providerPoolManager.markProviderUnhealthy(toProvider, capturedProviderUpdate, error.message);
                credentialMarkedUnhealthy = true;
            }
        }
        
        if (abortSignal.aborted) { recordTerminalRequestFailure(requestAbortedError(abortSignal)); return; }

        // 如果需要切换凭证（无论是否标记不健康），都设置标记以触发重试
        if (shouldSwitchCredential && !credentialMarkedUnhealthy) {
            credentialMarkedUnhealthy = true; // 触发下面的重试逻辑
        }
        
        // 凭证已被标记为不健康后，尝试切换到新凭证重试
        // 不再依赖状态码判断，只要凭证被标记不健康且可以重试，就尝试切换
        const retryBudgetModel = resolveRetryBudgetModel(retryContext, model);
        const upstreamBudgetAvailable = hasUpstreamAttemptBudget(CONFIG, error, retryBudgetModel);
        if (!isTerminalAntigravityUnavailable && credentialMarkedUnhealthy && !upstreamBudgetAvailable) {
            providerPoolManager?.recordAntigravityRoutingEvent?.('retrySuppressed');
            logger.warn(`[Retry] Upstream attempt cap (${getMaxUpstreamAttempts(CONFIG, error, retryBudgetModel)}) reached for ${toProvider}/${model}; not switching credential again.`);
        }
        const strictOAuthSwitches = Number(retryContext?.codexCredentialSwitches || 0);
        const strictOfficialFallbackOnly = error.codexRetryPolicy === 'strict' && strictOAuthSwitches >= 2;
        const strictRouteAllowed = !strictOfficialFallbackOnly || (CONFIG?.GPT_MIXED_ROUTING_ENABLED === true
            && resolveKeyRoutingAssignment(CONFIG?.potluckKeyData || {}).routingMode === 'pool');
        const shouldSwitchNow = !hasSubmittedMixedCatalog() && !error.skipRetry && strictRouteAllowed
            && (!noContentPolicy || (!noContentPolicy.retried && !res.headersSent
                && hasNoContentRetryTime(noContentPolicy)))
            && !(error.codexRetryPolicy === 'strict' && (error.skipRetry || !error.shouldSwitchCredential)) && shouldAttemptCredentialSwitch({
            isTerminalAntigravityUnavailable,
            isAntigravityTransientCapacity,
            credentialMarkedUnhealthy,
            upstreamBudgetAvailable,
            retryContext,
            CONFIG,
            currentRetry: error.codexRetryPolicy === 'strict' ? Math.min(strictOAuthSwitches, 1) : currentRetry,
            maxRetries: error.codexRetryPolicy === 'strict' ? Math.min(maxRetries, 2) : error.isGeminiMalformedFunctionCall
                ? Math.min(maxRetries, GEMINI_MALFORMED_FUNCTION_CALL_MAX_RETRIES)
                : maxRetries,
            providerPoolManager
        });
        if (shouldSwitchNow) {
            const isCodexTransient = isCodexTransientCredentialError(error);
            const isProviderTransient = isCodexTransient || isAntigravityTransientCapacity || error.isGeminiMalformedFunctionCall
                || (noContentPolicy && [401,502,503,504].includes(Number(status)))
                || (toProvider === MODEL_PROVIDER.ANTIGRAVITY
                    && (error.code === 'MODEL_LIST_UNAVAILABLE' || error.code === 'ANTIGRAVITY_ACCOUNT_DISABLED'));
            if (isAntigravityTransientCapacity) providerPoolManager.recordGeminiSchedulingEvent?.('retryAttempts');
            const failedCredentialUuids = [
                ...(retryContext?.failedCredentialUuids || []),
                pooluuid
            ].filter(Boolean);
            const rateLimitedCredentialUuids = [...new Set([
                ...(retryContext?.rateLimitedCredentialUuids || []),
                ...(isCodexUpstreamRateLimit(error, toProvider) ? [pooluuid] : [])
            ].filter(Boolean))];
            const failedProviderTypes = [
                ...(retryContext?.failedProviderTypes || []),
                toProvider
            ].filter(Boolean);
            // Codex 上游容量/过载已由服务端进行受控轮转，避免额外等待；其他类型保留原有抖动。
            const groupRateLimitWaitMs = error.codexRetryPolicy !== 'strict' && isCodexUpstreamRateLimit(error, toProvider)
                ? getCodexGroupRateLimitWaitMs(CONFIG, error)
                : 0;
            const randomDelay = groupRateLimitWaitMs > 0
                ? groupRateLimitWaitMs
                : ((error.codexRetryPolicy === 'strict' || isProviderTransient || (hasConfiguredCodexPoolWait(CONFIG) && isCodexUpstreamRateLimit(error, toProvider))) ? 0 : Math.floor(Math.random() * 10000));
            if (groupRateLimitWaitMs > 0) {
                CONFIG._codexRouting = {
                    ...(CONFIG._codexRouting || {}),
                    groupWaitMs: Number(CONFIG._codexRouting?.groupWaitMs || 0) + groupRateLimitWaitMs,
                    groupRetryCount: Number(CONFIG._codexRouting?.groupRetryCount || 0) + 1,
                    availabilityReason: 'UPSTREAM_RATE_LIMIT'
                };
            }
            updateGeminiRequestMetadata({ retryCount: currentRetry + 1 });
            logGeminiRetryDiagnostic({ mode: 'unary', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: false, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'scheduled' });
            logger.info(`[Unary Retry] Credential switch requested. Waiting ${randomDelay}ms before retry ${currentRetry + 1}/${maxRetries} with different credential...`);
            try {
                await releaseBeforeCodexAlternative(releaseAccountSlotOnce, abortSignal, protectedCodexRetry);
                await waitWithAbort(randomDelay, abortSignal);
                throwIfRequestAborted(abortSignal);
                // 动态导入以避免循环依赖
                const { getApiServiceWithFallback, getCodexNoContentAlternative } = await import('../services/service-manager.js');
                const selectionDiagnostics = {};
                // 使用 acquireSlot: true 以占用新凭证的并发插槽
                const result = noContentPolicy
                    ? await getCodexNoContentAlternative(CONFIG, model, { providerType: toProvider, providerUuid: pooluuid, accountIdentity, signal: abortSignal })
                    : await getApiServiceWithFallback(CONFIG, model, {
                    acquireSlot: true,
                    abortSignal,
                    queueKey: retryContext?.queueKey,
                    queueRequestBytes: retryContext?.queueRequestBytes,
                    excludeProviderUuids: failedCredentialUuids,
                    retryableProviderUuids: rateLimitedCredentialUuids,
                    deprioritizeProviderTypes: failedProviderTypes,
                    allowExcludedProviderFallback: error.codexRetryPolicy !== 'strict' && isCodexTransient,
                    ...(strictOfficialFallbackOnly ? { excludeProviderTypes: [MODEL_PROVIDER.CODEX_API, toProvider] } : {}),
                    ...(shouldForceCodexFamilyFallback(error, toProvider, model)
                        ? { forceCodexModelFallback: true, modelFallbackReason: 'UPSTREAM_429' }
                        : {}),
                    selectionDiagnostics
                });
                if (noContentPolicy && result?.service) {
                    if (abortSignal.aborted || !hasNoContentRetryTime(noContentPolicy)) {
                        await providerPoolManager.releaseAccountSlot(toProvider, result.uuid);
                        throw abortSignal.aborted ? requestAbortedError(abortSignal) : noContentError('attempt_budget', false);
                    }
                    noContentPolicy.retried = true;
                    protectCodexAlternativeTarget(result);
                }
                if (shouldRecordRetryAudit(error)) {
                    codexTransientRetryObservability.record({
                        ...getCodexRetryAuditFields(CONFIG, error),
                        kind: getRetryAuditKind(error),
                        model,
                        providerUuid: pooluuid,
                        attempt: currentRetry + 1,
                        maxRetries,
                        eligibleCandidateCount: selectionDiagnostics.eligibleCandidateCount,
                        outcome: result?.service ? 'switch' : 'exhausted',
                        reused: Boolean(result?.uuid && failedCredentialUuids.includes(result.uuid)),
                        noEligible: !result?.service,
                        skipReasons: selectionDiagnostics.filterReasons,
                        healthCooldownSkipped: selectionDiagnostics.healthCooldownSkipped,
                        concurrencyLimitSkipped: selectionDiagnostics.concurrencyLimitSkipped
                    });
                }
                
                if (result?.service && hasConfiguredCodexPoolWait(CONFIG)
                    && !hasActiveCodexRetryBudget(retryContext, CONFIG)) {
                    await providerPoolManager.releaseAccountSlot(result.actualProviderType || toProvider, result.uuid);
                    throw error;
                }
                if (result && result.service) {
                    updateGeminiRequestMetadata({ providerUuid: result.uuid });
                    logGeminiRetryDiagnostic({ mode: 'unary', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: true, nextEligibleCount: selectionDiagnostics.eligibleCandidateCount, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'switch' });
                    logger.info(`[Unary Retry] Switched to new credential: ${result.uuid} (provider: ${result.actualProviderType})`);
                    const requestedResponseModel = retryContext?.clientRequestedModel || model;
                    const retryModelRouting = {
                        requestedModel: requestedResponseModel,
                        actualModel: result.actualModel || model,
                        modelFallbackReason: result.modelFallbackReason || CONFIG._modelRouting?.modelFallbackReason || null
                    };
                    applyModelFallbackResponseHeaders(res, retryModelRouting);
                    
                    // 使用新服务重试
                    const newRetryContext = {
                        ...retryContext,
                        CONFIG,
                        currentRetry: currentRetry + 1,
                        codexCredentialSwitches: advanceCodexCredentialSwitches(retryContext?.codexCredentialSwitches, toProvider, result.actualProviderType || toProvider),
                        maxRetries,
                        failedCredentialUuids,
                        rateLimitedCredentialUuids,
                        failedProviderTypes
                    };
                    if (shouldPreserveFallbackResponseModel(retryModelRouting)) {
                        newRetryContext.clientResponseModel = requestedResponseModel;
                    }
                    
                    // 递归调用，使用新的服务
                    const sameAccount = canReuseRetryAccount(result, toProvider, pooluuid);
                    return await handleUnaryRequest(
                        res,
                        result.service,
                        result.actualModel || model,
                        noContentPolicy ? requestBody : await mixedRetryBody(requestBody, toProvider, result.actualProviderType || toProvider, retryContext),
                        fromProvider,
                        result.actualProviderType || toProvider,
                        PROMPT_LOG_MODE,
                        PROMPT_LOG_FILENAME,
                        providerPoolManager,
                        result.uuid,
                        result.serviceConfig?.customName || (sameAccount ? customName : null),
                        newRetryContext,
                        result.serviceConfig?.codexAccountKey || result.serviceConfig?.codexAccountId || (sameAccount ? accountIdentity : null),
                        result.serviceConfig?.codexEmail || (sameAccount ? accountEmail : null)
                    );
                } else {
                    logGeminiRetryDiagnostic({ mode: 'unary', model, providerType: toProvider, providerUuid: pooluuid, attempt: currentRetry + 1, maxRetries, error, backoffMs: randomDelay, switchedProvider: false, nextEligibleCount: selectionDiagnostics.eligibleCandidateCount, fallbackCount: retryContext?.geminiFallbackCount || 0, outcome: 'exhausted' });
                    logger.info(`[Unary Retry] No healthy credential available for retry.`);
                    logSkippedAntigravityCapacitySwitch('Unary Retry', {
                        isAntigravityTransientCapacity,
                        isTerminalAntigravityUnavailable,
                        CONFIG,
                        providerPoolManager,
                        currentRetry,
                        maxRetries,
                        upstreamBudgetAvailable
                    });
                }
            } catch (retryError) {
                if (abortSignal.aborted) {
                    const aborted = requestAbortedError(abortSignal);
                    recordTerminalRequestFailure(aborted);
                    if (aborted.code === 'LUNA_DEADLINE_EXCEEDED') await deliverLunaDeadline(res, aborted, fromProvider);
                    return;
                }
                if (protectedCodexRetry && retryError.code === 'COORDINATION_UNAVAILABLE') {
                    error = retryError;
                    recordTerminalRequestFailure(error);
                }
                if (shouldRecordRetryAudit(error)) {
                    codexTransientRetryObservability.record({
                        ...getCodexRetryAuditFields(CONFIG, error),
                        kind: getRetryAuditKind(error),
                        model,
                        providerUuid: pooluuid,
                        attempt: currentRetry + 1,
                        maxRetries,
                        outcome: 'exhausted',
                        noEligible: true,
                        skipReasons: retryError.filterReasons
                    });
                }
                if (String(toProvider || '').startsWith('openai-codex-oauth')) logger.error('[Unary Retry] Codex alternative unavailable');
                else logger.error(`[Unary Retry] Failed to get alternative service:`, retryError.message);
                logSkippedAntigravityCapacitySwitch('Unary Retry', {
                    isAntigravityTransientCapacity,
                    isTerminalAntigravityUnavailable,
                    CONFIG,
                    providerPoolManager,
                    currentRetry,
                    maxRetries,
                    upstreamBudgetAvailable
                });
            }
        } else {
            logSkippedAntigravityCapacitySwitch('Unary Retry', {
                isAntigravityTransientCapacity,
                isTerminalAntigravityUnavailable,
                CONFIG,
                providerPoolManager,
                currentRetry,
                maxRetries,
                upstreamBudgetAvailable
            });
        }

        if (isTerminalAntigravityUnavailable) {
            normalizeAntigravityCapacityExhaustion(error, toProvider, model);
            const terminalResponse = createErrorResponse(error, fromProvider);
            const terminalStatus = getNumericHttpStatus(error) ?? 429;
            await handleUnifiedResponse(res, JSON.stringify(terminalResponse), false, terminalStatus, getErrorResponseHeaders(error, terminalStatus));
            return;
        }

        // 使用新方法创建符合 fromProvider 格式的错误响应
        normalizeAntigravityCapacityExhaustion(error, toProvider, model);
        if (error.isGeminiMalformedFunctionCall) recordTerminalRequestFailure(error);
        const errorResponse = createErrorResponse(error, fromProvider);
        const statusCode = getNumericHttpStatus(error) ?? 500;
        await handleUnifiedResponse(
            res,
            JSON.stringify(errorResponse),
            false,
            statusCode,
            getErrorResponseHeaders(error, statusCode)
        );
    } finally {
        // 确保在请求结束或出错时释放插槽
        await releaseAccountSlotOnce();
        if (ownsAbortController) res.off?.('close', onClientClose);
        logGeminiCleanupDiagnostic({ mode: 'unary', model, providerType: toProvider, providerUuid: pooluuid, clientAborted: false, leaseReleased: Boolean(providerPoolManager && pooluuid), startedAt: cleanupStartedAt });
    }
}

/**
 * Handles requests for listing available models. It fetches models from the
 * service, transforms them to the format expected by the client (OpenAI, Claude, etc.),
 * and sends the JSON response.
 * @param {http.IncomingMessage} req The HTTP request object.
 * @param {http.ServerResponse} res The HTTP response object.
 * @param {Object} service - The API service instance.
 * @param {string} endpointType The type of endpoint being called (e.g., OPENAI_MODEL_LIST).
 * @param {Object} CONFIG - The server configuration object.
 * @param {Object} providerPoolManager - The provider pool manager instance.
 * @param {string} pooluuid - The selected provider UUID.
 */
export async function handleModelListRequest(req, res, service, endpointType, CONFIG, providerPoolManager, pooluuid) {
    const clientProviderMap = {
        [ENDPOINT_TYPE.OPENAI_MODEL_LIST]: MODEL_PROTOCOL_PREFIX.OPENAI,
        [ENDPOINT_TYPE.GEMINI_MODEL_LIST]: MODEL_PROTOCOL_PREFIX.GEMINI,
    };

    const fromProvider = clientProviderMap[endpointType];

    try {        
        if (!fromProvider) {
            throw new Error(`Unsupported endpoint type for model list: ${endpointType}`);
        }

        let clientModelList;

        const buildConfiguredModelListResponse = (models, providerType, listEndpointType) => {
            if (listEndpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST) {
                return {
                    object: 'list',
                    data: models.map(modelId => {
                        const customConfig = getCustomModelConfig(modelId, providerType);
                        const modelResponse = {
                            id: modelId,
                            object: 'model',
                            created: Math.floor(Date.now() / 1000),
                            owned_by: providerType
                        };
                        
                        // 注入自定义元数据
                        if (customConfig) {
                            if (customConfig.contextLength) modelResponse.context_length = customConfig.contextLength;
                            if (customConfig.maxTokens) modelResponse.max_tokens = customConfig.maxTokens;
                            if (customConfig.description) modelResponse.description = customConfig.description;
                        }
                        
                        return modelResponse;
                    })
                };
            }

            if (listEndpointType === ENDPOINT_TYPE.GEMINI_MODEL_LIST) {
                return {
                    models: models.map(modelId => {
                        const customConfig = getCustomModelConfig(modelId, providerType);
                        const modelResponse = {
                            name: `models/${modelId}`,
                            baseModelId: modelId,
                            version: 'v1',
                            displayName: modelId,
                            description: `Model ${modelId} provided by ${providerType}`,
                            supportedGenerationMethods: ['generateContent', 'countTokens']
                        };
                        
                        if (customConfig) {
                            if (customConfig.contextLength) modelResponse.inputTokenLimit = customConfig.contextLength;
                            if (customConfig.maxTokens) modelResponse.outputTokenLimit = customConfig.maxTokens;
                            if (customConfig.description) modelResponse.description = customConfig.description;
                        }
                        
                        return modelResponse;
                    })
                };
            }

            return { data: [] };
        };

        const officialCatalog = endpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST
            ? await getOfficialDirectModelList(CONFIG, providerPoolManager) : null;
        if (officialCatalog) {
            const customEntries = getCustomModelEntriesForProvider(CONFIG, CONFIG.MODEL_PROVIDER);
            const officialIds = new Set(officialCatalog.data.map(item => item.id));
            const visibleCatalog = appendCustomModelsToModelList(officialCatalog, customEntries, CONFIG.MODEL_PROVIDER, endpointType);
            visibleCatalog.data = visibleCatalog.data.map(item => officialIds.has(item.id)
                ? item : { ...item, catalog_source: 'configured_custom_model' });
            res.writeHead(200, { 'Content-Type': 'application/json', 'X-Model-Catalog-Scope': 'selected-official-credential' });
            res.end(JSON.stringify(visibleCatalog));
            return;
        }

        // --- 核心逻辑: auto 路由模式下的模型聚合 ---
        if (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO && providerPoolManager) {
            logger.info(`[ModelList] Aggregating models for 'auto' mode...`);
            clientModelList = await getCachedModelList(
                `auto:${endpointType}:${CONFIG.providerConfigRevision || CONFIG.configRevision || ''}`,
                () => providerPoolManager.getAllAvailableModels(endpointType),
                { ttlMs: Number(CONFIG.MODEL_LIST_CACHE_TTL_MS || 5000) }
            );
        } else {
            // --- 单提供商逻辑 ---
            const toProvider = CONFIG.MODEL_PROVIDER;
            const pooledSupportedModels = getConfiguredSupportedModelsFromPool(providerPoolManager, toProvider);
            const configuredSupportedModels = pooledSupportedModels.length > 0
                ? pooledSupportedModels
                : getConfiguredSupportedModels(toProvider, CONFIG);

            if (usesManagedModelList(toProvider) && configuredSupportedModels.length > 0) {
                logger.info(`[ModelList] Returning configured supported models for ${toProvider}: ${configuredSupportedModels.join(', ')}`);
                clientModelList = buildConfiguredModelListResponse(configuredSupportedModels, toProvider, endpointType);
            } else {

            // service 可能未在上层预先注入（例如仅改了路径 provider 前缀），这里兜底获取
            let resolvedService = service;
            if (!resolvedService) {
                const { getApiService } = await import('../services/service-manager.js');
                resolvedService = await getApiService(CONFIG, null, { skipUsageCount: true });
                service = resolvedService;
            }

            if (!resolvedService || typeof resolvedService.listModels !== 'function') {
                throw new Error(`[ModelList] Service adapter is unavailable or does not implement listModels() for provider: ${toProvider}`);
            }

            // 1. Get the model list in the backend's native format.
            const nativeModelList = await getCachedModelList(
                `${toProvider}:${endpointType}:${CONFIG.uuid || CONFIG.providerUuid || ''}:${CONFIG.providerConfigRevision || CONFIG.configRevision || ''}`,
                () => resolvedService.listModels(),
                { ttlMs: Number(CONFIG.MODEL_LIST_CACHE_TTL_MS || 5000) }
            );

            // 2. Convert the model list to the client's expected format, if necessary.
            clientModelList = nativeModelList;
            if (!getProtocolPrefix(toProvider).includes(getProtocolPrefix(fromProvider))) {
                logger.info(`[ModelList Convert] Converting model list from ${toProvider} to ${fromProvider}`);
                clientModelList = convertData(nativeModelList, 'modelList', toProvider, fromProvider);
            } else {
                logger.info(`[ModelList Convert] Model list format matches. No conversion needed.`);
            }
            }

            const customEntries = getCustomModelEntriesForProvider(CONFIG, toProvider);
            clientModelList = appendCustomModelsToModelList(clientModelList, customEntries, toProvider, endpointType);
        }

        if (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO) {
            const customEntries = getCustomModelEntriesForProvider(CONFIG, null, { prefixProvider: true });
            clientModelList = appendCustomModelsToModelList(clientModelList, customEntries, MODEL_PROVIDER.AUTO, endpointType);
        }

        if (endpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST &&
            (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO || isCodexProvider(CONFIG.MODEL_PROVIDER))) {
            const { listCodex62UltrafastModels, listCodex63Models } = await import('../services/service-manager.js');
            const ultraAliases = await listCodex62UltrafastModels(CONFIG, providerPoolManager, service);
            const availableAliases = [...ultraAliases, ...await listCodex63Models(CONFIG, providerPoolManager, service)];
            clientModelList = { ...clientModelList };
            const allowed = new Set(availableAliases);
            clientModelList.data = (clientModelList.data || []).filter(({ id }) => {
                const [prefix, slug] = id.split(':');
                const codex = slug ? isCodexProvider(prefix) : isCodexProvider(CONFIG.MODEL_PROVIDER);
                return !codex || !/^(?:gpt-6\.2-(?:astra|sol)-ultrafast|gpt-6\.3-astra(?:-fast)?)$/i.test(slug || prefix) || allowed.has(id);
            });
            const existing = new Set(clientModelList.data.map(({ id }) => id));
            clientModelList.data.push(...availableAliases.filter(id => !existing.has(id)).map(id => ({
                id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: MODEL_PROVIDER.CODEX_API
            })));
        }

        // logger.info(`[ModelList Response] Sending model list to client: ${JSON.stringify(clientModelList)}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientModelList));
    } catch (error) {
        logger.error('\n[Server] Error during model list processing:', error.stack);
        // if (providerPoolManager && pooluuid && CONFIG.MODEL_PROVIDER !== MODEL_PROVIDER.AUTO) {
        //     // 如果是号池模式（且非 auto 模式），并且请求处理失败，则标记当前使用的提供者为不健康
        //     providerPoolManager.markProviderUnhealthy(CONFIG.MODEL_PROVIDER, {
        //         uuid: pooluuid
        //     }, error.message);
        // }
        handleError(res, error, CONFIG.MODEL_PROVIDER, fromProvider);
    }
}

export function createRequestLifecycleAbortController(req, res) {
    const controller = new AbortController();
    const cleanup = () => {
        req?.removeListener?.('aborted', abortAndCleanup);
        res?.removeListener?.('close', abortAndCleanup);
        res?.removeListener?.('finish', cleanup);
    };
    const abortAndCleanup = () => {
        controller.abort();
        cleanup();
    };

    req?.once?.('aborted', abortAndCleanup);
    res?.once?.('close', abortAndCleanup);
    res?.once?.('finish', cleanup);
    controller.cleanup = cleanup;
    return controller;
}


/**
 * Handles requests for content generation (both unary and streaming). This function
 * orchestrates request body parsing, conversion to the internal Gemini format,
 * logging, and dispatching to the appropriate stream or unary handler.
 * @param {http.IncomingMessage} req The HTTP request object.
 * @param {http.ServerResponse} res The HTTP response object.
 * @param {string} endpointType The type of endpoint being called (e.g., OPENAI_CHAT).
 * @param {Object} CONFIG - The server configuration object.
 * @param {string} PROMPT_LOG_FILENAME - The prompt log filename.
 */
export async function handleContentGenerationRequest(req, res, service, endpointType, CONFIG, PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, requestPath = null) {
    // Before a complete JSON body identifies model and stream intent, a generic
    // HTTP entry cannot safely apply a Luna-only cutoff. Reading still consumes
    // the trusted absolute budget and an expired Luna request sends nothing.
    if (requestContext.get('requestEnteredAt') == null) requestContext.set('requestEnteredAt', performance.now());
    const lifecycle = createRequestLifecycleAbortController(req, res);
    try {
        return await handleContentGeneration(req, res, service, endpointType, CONFIG, PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, requestPath, lifecycle);
    } finally {
        lifecycle.cleanup();
        if (!requestContext.get('lunaDeadlineHttpOwned')) requestContext.get('clearLunaDeadline')?.();
    }
}

async function handleContentGeneration(req, res, service, endpointType, CONFIG, PROMPT_LOG_FILENAME, providerPoolManager, pooluuid, requestPath, lifecycle) {
    const originalRequestBody = await getRequestBody(req, { maxBytes: CONFIG.REQUEST_BODY_MAX_BYTES, signal:lifecycle.signal });

    if (!originalRequestBody) {
        throw new Error("Request body is missing for content generation.");
    }

    CONFIG._codexRequestedServiceTier = originalRequestBody.service_tier;
    CONFIG._codexCacheAffinityScope = extractCodexCacheAffinityScope(originalRequestBody);
    CONFIG._codexOverloadFailoverKey = resolveCodexOverloadFailoverKey(CONFIG._codexCacheAffinityScope);
    const inboundCodexFingerprintContext = extractInboundCodexFingerprintContext(req, originalRequestBody);
    inboundCodexFingerprintContext.callerKeyHash = CONFIG.potluckApiKey
        ? crypto.createHash('sha256').update(String(CONFIG.potluckApiKey)).digest('hex')
        : (CONFIG.potluckKeyHash || CONFIG.potluckKeyData?.id || 'anonymous');

    const clientProviderMap = {
        [ENDPOINT_TYPE.OPENAI_CHAT]: MODEL_PROTOCOL_PREFIX.OPENAI,
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES,
        [ENDPOINT_TYPE.CLAUDE_MESSAGE]: MODEL_PROTOCOL_PREFIX.CLAUDE,
        [ENDPOINT_TYPE.GEMINI_CONTENT]: MODEL_PROTOCOL_PREFIX.GEMINI,
    };

    const fromProvider = clientProviderMap[endpointType];
    // 使用实际的提供商类型（可能是 fallback 后的类型）
    let toProvider = CONFIG.actualProviderType || CONFIG.MODEL_PROVIDER;
    let actualUuid = pooluuid;
    
    if (!fromProvider) {
        throw new Error(`Unsupported endpoint type for content generation: ${endpointType}`);
    }

    // 2. Extract model and determine if the request is for streaming.
    let { model, isStream } = _extractModelAndStreamInfo(req, originalRequestBody, fromProvider);
    activateLunaDeadline(originalRequestBody, CONFIG, {model, isStream});
    prepareChatDelivery(originalRequestBody, { isChat: endpointType === ENDPOINT_TYPE.OPENAI_CHAT, isStream });
    captureCodexClientIntent(originalRequestBody, { isStream, fromProvider,
        inboundHeaders: inboundCodexFingerprintContext.inboundCodexHeaders });

    if (!model) {
        throw new Error("Could not determine the model from the request.");
    }
    const clientRequestedModel = model;
    const originalModelPrefix = typeof model === 'string' && model.includes(':') ? model.slice(0, model.indexOf(':')) : null;
    const explicitOfficialProvider = ['openaiResponses-custom', 'openai-custom'].includes(originalModelPrefix)
        && (CONFIG.providerPools?.[originalModelPrefix] || providerPoolManager?.providerStatus?.[originalModelPrefix]);
    prepareOfficialDirectRequest(CONFIG, model, requestPath,
        isImageGenerationRequest({ requestPath, model, body: originalRequestBody }), providerPoolManager);
    prepareMixedRequest(explicitOfficialProvider ? { ...CONFIG, MODEL_PROVIDER: originalModelPrefix } : CONFIG,
        model, originalRequestBody, requestPath,
        isImageGenerationRequest({ requestPath, model, body: originalRequestBody }));
    const auditContext = requestContext.get('requestAudit');
    if (auditContext && typeof auditContext === 'object') {
        auditContext.requestedModel = clientRequestedModel;
    }

    // 2.1. 处理自定义模型映射和别名
    const customModelConfig = getCustomModelConfig(model, CONFIG.MODEL_PROVIDER);
    CONFIG.customConfig = customModelConfig || null;
    if (customModelConfig) {
        revokeOfficialDirectRequest();
        const customRouting = resolveCustomModelRouting(model, CONFIG.MODEL_PROVIDER, customModelConfig);
        logger.info(`[Custom Model] Resolved '${model}' to actual model '${customRouting.actualModel}'`);
        
        if (customRouting.actualProvider && customRouting.actualProvider !== CONFIG.MODEL_PROVIDER) {
            CONFIG.MODEL_PROVIDER = customRouting.actualProvider;
            toProvider = customRouting.actualProvider;
            logger.info(`[Custom Model] Switched provider to '${CONFIG.MODEL_PROVIDER}' based on custom model config`);
        }

        // 映射到实际模型 ID
        if (customRouting.actualModel) {
            model = customRouting.actualModel;
        }
    }

    logger.debug(`[Content Generation] Model: ${model}, Stream: ${isStream}`);

    let actualCustomName = CONFIG.customName;
    let actualAccountIdentity = CONFIG.codexAccountKey || CONFIG.codexAccountId || null;
    let actualAccountEmail = CONFIG.codexEmail || null;

    // 2.5. 根据模型选择服务适配器：
    // - service 缺失时（例如上游未预先注入）进行兜底选择
    // - 使用号池/AUTO 时按模型重选并支持 fallback
    // 注意：仅在号池场景开启 acquireSlot，占用并发名额或进入队列
    const modelPrefix = typeof model === 'string' && model.includes(':') ? model.slice(0, model.indexOf(':')) : null;
    const acquisitionProvider = modelPrefix && (CONFIG.providerPools?.[modelPrefix] || providerPoolManager?.providerStatus?.[modelPrefix])
        ? modelPrefix : CONFIG.MODEL_PROVIDER;
    const shouldSelectByPool = Boolean(
        providerPoolManager &&
        (acquisitionProvider === MODEL_PROVIDER.AUTO || CONFIG.providerPools?.[acquisitionProvider]
            || (['openaiResponses-custom', 'openai-custom'].includes(acquisitionProvider)
                && providerPoolManager.providerStatus?.[acquisitionProvider]))
    );
    const selectionAbortController = lifecycle;
    const selectionSignal = AbortSignal.any([selectionAbortController.signal,
        requestContext.get('lunaDeadline')?.controller.signal].filter(Boolean));
    const queueIdentity = CONFIG.potluckKeyData?.id || CONFIG.potluckApiKey || req.socket?.remoteAddress || 'anonymous';
    const queueKey = crypto.createHash('sha256').update(String(queueIdentity)).digest('hex').slice(0, 24);
    const contentLength = Number(req.headers?.['content-length']);
    const queueRequestBytes = Number.isFinite(contentLength) && contentLength >= 0
        ? contentLength
        : Buffer.byteLength(JSON.stringify(originalRequestBody));
    if (!service || shouldSelectByPool) {
        const { getApiServiceWithFallback } = await import('../services/service-manager.js');
        const routingStrategy = resolveImageProviderRoutingStrategy(CONFIG, {
            requestPath,
            model,
            body: originalRequestBody
        });
        const result = await withLunaDeadline(async () => {
            const selected = await getApiServiceWithFallback(CONFIG, model, {
            acquireSlot: shouldSelectByPool,
            abortSignal: selectionSignal,
            queueKey,
            queueRequestBytes,
            ...(routingStrategy ? { routingStrategy } : {})
            });
            // Return a grant even if its selector ignored an already-fired abort.
            // Lease scopes make this idempotent if handler cleanup won first.
            if (selectionSignal.aborted) {
                await accountSlotRelease(providerPoolManager, selected.actualProviderType, selected.uuid)();
                throw requestAbortedError(selectionSignal);
            }
            return selected;
        });

        service = result.service;
        toProvider = result.actualProviderType;
        actualUuid = result.uuid || pooluuid;
        actualCustomName = result.serviceConfig?.customName || CONFIG.customName;
        actualAccountIdentity = hasMixedNativeAttempts(toProvider) ? null
            : result.serviceConfig?.codexAccountKey || result.serviceConfig?.codexAccountId || actualAccountIdentity;
        actualAccountEmail = hasMixedNativeAttempts(toProvider) ? null
            : result.serviceConfig?.codexEmail || result.serviceConfig?.accountEmail || actualAccountEmail;

        const responseModelRouting = {
            requestedModel: clientRequestedModel,
            actualModel: result.actualModel || model,
            modelFallbackReason: result.modelFallbackReason || CONFIG._modelRouting?.modelFallbackReason || null
        };
        applyModelFallbackResponseHeaders(res, responseModelRouting);

        // 如果发生了模型级别的 fallback，需要更新请求使用的模型
        if (result.actualModel && result.actualModel !== model) {
            logger.info(`[Content Generation] Model Fallback: ${model} -> ${result.actualModel}`);
            model = result.actualModel;
        }

        if (result.isFallback) {
            logger.info(`[Content Generation] Fallback activated: ${CONFIG.MODEL_PROVIDER} -> ${toProvider} (uuid: ${actualUuid})`);
        } else {
            logger.debug(`[Content Generation] Selected service adapter based on model: ${model}`);
        }
    }

    // 1. Convert request body from client format to backend format, if necessary.
    // 使用浅拷贝以避免直接变异 originalRequestBody，保持原始数据的纯净性以供后续钩子使用
    let processedRequestBody = { ...originalRequestBody };
    // 旧 Fast 别名若已选定普通 GPT-6 Luna，不让原请求名在协议转换时重新启用 Fast 档位。
    // 调用方显式指定的 service_tier 仍由转换器保留。
    if (model === 'gpt-6-luna'
        && /-fast$/i.test(clientRequestedModel)
        && (!originalRequestBody.service_tier || originalRequestBody.service_tier === 'default')) {
        processedRequestBody.model = model;
    }
    if (isCodexProvider(toProvider)) {
        inboundCodexFingerprintContext.preserveToolFields = (service?.codexApiService?.config?.identity || service?.config?.identity) === 'fixed';
        processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY] = inboundCodexFingerprintContext;
    }

    // 将 _monitorRequestId 注入到 requestBody 中，以便在 service 内部访问
    if (CONFIG._monitorRequestId) {
        processedRequestBody._monitorRequestId = CONFIG._monitorRequestId;
    }
    
    // 将 requestBaseUrl 注入到 requestBody 中，以便在转换器中使用
    if (CONFIG.requestBaseUrl) {
        processedRequestBody._requestBaseUrl = CONFIG.requestBaseUrl;
    }

    // fs.writeFile('originalRequestBody'+Date.now()+'.json', JSON.stringify(originalRequestBody));
    const requestConvertStartedAt = performance.now();
    if (getProtocolPrefix(fromProvider) !== getProtocolPrefix(toProvider)) {
        logger.debug(`[Request Convert] Converting request from ${fromProvider} to ${toProvider}`);
        const preConvertBody = processedRequestBody;
        processedRequestBody = convertData(preConvertBody, 'request', fromProvider, toProvider);

        // 保持以 _ 开头的内部属性（如 _monitorRequestId, _requestBaseUrl）
        Object.keys(preConvertBody).forEach(key => {
            if (key.startsWith('_') && processedRequestBody[key] === undefined) {
                processedRequestBody[key] = preConvertBody[key];
            }
        });
    } else {
        logger.debug(`[Request Convert] Request format matches backend provider. No conversion needed.`);
    }
    requestContext.get('runtimeRequest')?.recordStage?.('requestConvertMs', performance.now() - requestConvertStartedAt);
    
    // 为 forward provider 添加原始请求路径作为 endpoint
    if (requestPath && getProtocolPrefix(toProvider) === MODEL_PROTOCOL_PREFIX.FORWARD) {
        logger.info(`[Forward API] Request path: ${requestPath}`);
        processedRequestBody.endpoint = requestPath;
    }

    // 3. Apply system prompt from file if configured.
    processedRequestBody = await withLunaDeadline(() => _applySystemPromptFromFile(CONFIG, processedRequestBody, toProvider));
    const systemPromptStartedAt = performance.now();
    await withLunaDeadline(() => _manageSystemPrompt(processedRequestBody, toProvider));
    requestContext.get('runtimeRequest')?.recordStage?.('systemPromptPersistMs', performance.now() - systemPromptStartedAt);

    // 4. Log the incoming prompt (after potential conversion to the backend's format).
    const promptText = extractPromptText(processedRequestBody, toProvider);
    
    // 4.1. 应用自定义模型参数 (温度、最大长度等)
    if (customModelConfig) {
        _applyCustomModelParameters(processedRequestBody, customModelConfig, toProvider);
    }

    await withLunaDeadline(() => logConversation('input', promptText, CONFIG.PROMPT_LOG_MODE, PROMPT_LOG_FILENAME));
    
    // 5. Call the appropriate stream or unary handler, passing the provider info.
    // 创建重试上下文，包含 CONFIG 以便在认证错误时切换凭证重试
    // 凭证切换重试次数（默认 2），可在配置中自定义更大的值
    // 注意：这与底层的 429/5xx 重试（REQUEST_MAX_RETRIES）是不同层次的重试机制
    // - 底层重试：同一凭证遇到 429/5xx 时的重试
    // - 凭证切换重试：凭证被标记不健康后切换到其他凭证
    // 当没有不同的健康凭证可用时，重试会自动停止
    const credentialSwitchMaxRetries = getCredentialSwitchMaxRetries(CONFIG, clientRequestedModel || model);
    const unaryDeliveryOutcome = { state: 'pending' };
    const retryContext = {
        CONFIG,
        [UNARY_DELIVERY_OUTCOME]: unaryDeliveryOutcome,
        ...(requestContext.get('gptMixedState') ? { mixedRequestSource: {
            body: originalRequestBody, provider: fromProvider, fingerprint: inboundCodexFingerprintContext
        } } : {}),
        _startedAt: performance.now(),
        retryStartedAt: Date.now(),
        currentRetry: 0,
        codexCredentialSwitches: 0,
        maxRetries: credentialSwitchMaxRetries,
        clientRequestedModel,
        abortSignal: selectionSignal,
        queueKey,
        queueRequestBytes,
        ...((
            (isCodexProvider(toProvider) && model !== clientRequestedModel)
            || shouldPreserveFallbackResponseModel(CONFIG._modelRouting)
        )
            ? { clientResponseModel: clientRequestedModel }
            : {})
    };
    requestContext.get('runtimeRequest')?.setMetadata?.({
        ...(CONFIG._geminiSelectionDiagnostic ? { geminiSelection: CONFIG._geminiSelectionDiagnostic } : {}),
        providerType: toProvider,
        model,
        geminiRetryCount: 0,
        geminiFallbackCount: 0,
        ...(actualUuid ? { geminiFinalProviderUuidHash: buildGeminiRetryDiagnostic({ providerUuid: actualUuid }).providerUuidHash } : {})
    });
    
    if (isStream) {
        await handleStreamRequest(res, service, model, processedRequestBody, fromProvider, toProvider, CONFIG.PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, actualUuid, actualCustomName, retryContext, actualAccountIdentity, actualAccountEmail);
    } else {
        await handleUnaryRequest(res, service, model, processedRequestBody, fromProvider, toProvider, CONFIG.PROMPT_LOG_MODE, PROMPT_LOG_FILENAME, providerPoolManager, actualUuid, actualCustomName, retryContext, actualAccountIdentity, actualAccountEmail);
    }

    // 同步更新模型名称（如果处理器内部或提供者发生了回退）
    if (processedRequestBody.model && processedRequestBody.model !== model) {
        model = processedRequestBody.model;
    }
    const finalRouteResult = CONFIG._codexRouteResult || null;
    const finalUsageModel = getUsageTrackingModel(model, processedRequestBody, toProvider);
    const finalUsageModelForAudit = CONFIG._codexRouteResult?.actualModel
        || finalUsageModel;
    // A credential retry may switch from Gemini to Codex. Use successful
    // outbound evidence regardless of the provider selected at request entry.
    const successfulAttempt = getRequestAttempts(processedRequestBody).findLast(attempt => attempt.status === 'success');
    const officialCatalog = Boolean(requestContext.get('gptMixedState')?.catalog);
    const pricingAttempt = successfulAttempt || (officialCatalog ? getRequestAttempts(processedRequestBody).at(-1) : null);
    const tieredModel = (/^gpt-6\.3-astra(?:-fast)?$/.test(finalUsageModel) || officialCatalog)
        && tieredCodexBillingModel(pricingAttempt?.outboundModel, pricingAttempt?.serviceTier, officialCatalog);
    const usagePricingModel = tieredModel
        || getSuccessfulOutboundModel(processedRequestBody, { requireOverride: true }) || finalUsageModelForAudit;
    const finalUsageProvider = retryContext.mixedRequestSource ? successfulAttempt?.providerType : toProvider;
    const finalUsageAccount = resolveFinalUsageAccountContext(finalRouteResult, {
        providerUuid: actualUuid,
        providerName: actualCustomName,
        accountIdentity: actualAccountIdentity,
        accountEmail: actualAccountEmail
    });

    // A handled unary failure must still reach onRequestCompleted, but cannot
    // announce generated content and settle the customer's quota first. Keep
    // existing semantics once content/tool effects were observed or delivered.
    const terminalNoContentPolicy = !isStream && activeNoContentPolicy(processedRequestBody);
    const undeliveredLuna = !isStream && unaryDeliveryOutcome.failureCode === 'LUNA_DEADLINE_EXCEEDED';
    if ((isStream && codexStreamSettlement(requestContext.getStore?.()) === 'release')
        || officialDirectFailureWithoutOutput() || undeliveredLuna || unaryDeliveryOutcome.outputFailure || (terminalNoContentPolicy && (!terminalNoContentPolicy.hasContent && !terminalNoContentPolicy.outputObserved)
        && unaryDeliveryOutcome.state === 'failed')) {
        // Completion owns failed-request audit/quota release. Retain the same
        // trusted route metadata even when no usage chunk reached the bridge.
        Object.assign(CONFIG, { fromProvider, toProvider, ...finalUsageAccount,
            model: finalUsageModelForAudit, usagePricingModel, isStream });
        return;
    }

    // 执行插件钩子：内容生成后
    try {
        const pluginManager = getPluginManager();
        await pluginManager.executeHook('onContentGenerated', {
            ...CONFIG,
            originalRequestBody,
            processedRequestBody,
            fromProvider,
            toProvider: finalUsageProvider || toProvider,
            ...finalUsageAccount,
            model: finalUsageModelForAudit,
            usagePricingModel,
            isStream
        });
    } catch (e) { /* 静默失败，不影响主流程 */ }
}

/**
 * Helper function to extract model and stream information from the request.
 * @param {http.IncomingMessage} req The HTTP request object.
 * @param {Object} requestBody The parsed request body.
 * @param {string} fromProvider The type of endpoint being called.
 * @returns {{model: string, isStream: boolean}} An object containing the model name and stream status.
 */
function _extractModelAndStreamInfo(req, requestBody, fromProvider) {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(fromProvider));
    return strategy.extractModelAndStreamInfo(req, requestBody);
}

async function _applySystemPromptFromFile(config, requestBody, toProvider) {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(toProvider));
    return strategy.applySystemPromptFromFile(config, requestBody);
}

export async function _manageSystemPrompt(requestBody, provider) {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(provider));
    await strategy.manageSystemPrompt(requestBody);
}

// Helper functions for content extraction and conversion (from convert.js, but needed here)
export function extractResponseText(response, provider) {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(provider));
    return strategy.extractResponseText(response);
}

export function extractPromptText(requestBody, provider) {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(provider));
    return strategy.extractPromptText(requestBody);
}

/**
 * 应用自定义模型参数到请求体
 * @param {Object} requestBody - 处理后的请求体
 * @param {Object} customConfig - 自定义模型配置
 * @param {string} provider - 目标提供商
 */
function _applyCustomModelParameters(requestBody, customConfig, provider) {
    const protocol = getProtocolPrefix(provider);
    const hasConfiguredValue = (value) => value !== undefined && value !== null;

    // 参数映射表
    const mappings = {
        temperature: {
            [MODEL_PROTOCOL_PREFIX.OPENAI]: 'temperature',
            [MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES]: 'temperature',
            [MODEL_PROTOCOL_PREFIX.CLAUDE]: 'temperature',
            [MODEL_PROTOCOL_PREFIX.GEMINI]: 'generationConfig.temperature'
        },
        maxTokens: {
            [MODEL_PROTOCOL_PREFIX.OPENAI]: 'max_tokens',
            [MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES]: 'max_output_tokens',
            [MODEL_PROTOCOL_PREFIX.CLAUDE]: 'max_tokens',
            [MODEL_PROTOCOL_PREFIX.GEMINI]: 'generationConfig.maxOutputTokens'
        },
        topP: {
            [MODEL_PROTOCOL_PREFIX.OPENAI]: 'top_p',
            [MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES]: 'top_p',
            [MODEL_PROTOCOL_PREFIX.CLAUDE]: 'top_p',
            [MODEL_PROTOCOL_PREFIX.GEMINI]: 'generationConfig.topP'
        }
    };

    // 处理嵌套路径 (例如 generationConfig.temperature)
    const setNestedProperty = (obj, path, value) => {
        const parts = path.split('.');
        let curr = obj;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!curr[parts[i]]) curr[parts[i]] = {};
            curr = curr[parts[i]];
        }
        curr[parts[parts.length - 1]] = value;
        logger.debug(`[Custom Model] Applied nested parameter ${path}=${value}`);
    };

    // 应用配置
    Object.keys(mappings).forEach(key => {
        const value = customConfig[key];
        const targetPath = mappings[key][protocol];
        
        if (hasConfiguredValue(value) && targetPath) {
            if (targetPath.includes('.')) {
                setNestedProperty(requestBody, targetPath, value);
            } else {
                requestBody[targetPath] = value;
                logger.debug(`[Custom Model] Applied ${key}=${value} to request (${targetPath})`);
            }
        }
    });

    // 处理特殊的 contextLength (通常不直接发给 API，但可能被某些插件使用)
    // if (hasConfiguredValue(customConfig.contextLength)) {
    //     requestBody._contextLength = customConfig.contextLength;
    // }
}

export function handleError(res, error, provider = null, fromProvider = null, req = null) {
    if (error?.code === INVALID_STRUCTURED_OUTPUT) {
        const terminal = recordTerminalRequestFailure(normalizedOutputError());
        if (terminal) terminal.errorClass = INVALID_STRUCTURED_OUTPUT;
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(outputErrorResponse()));
        return;
    }
    normalizeAntigravityCapacityExhaustion(error, provider, error?.capacityKey);
    recordTerminalRequestFailure(error);
    const statusCode = getNumericHttpStatus(error) ?? 500;
    logUpstreamResponse(error, 'Server Request Failed');
    
    // 如果没有提供 fromProvider 但提供了 req，尝试从路径推断
    if (!fromProvider && req && req.url) {
        if (req.url.includes('/v1/messages')) fromProvider = MODEL_PROTOCOL_PREFIX.CLAUDE;
        else if (req.url.includes('/v1/chat/completions')) fromProvider = MODEL_PROTOCOL_PREFIX.OPENAI;
        else if (req.url.includes('/v1beta/models')) fromProvider = MODEL_PROTOCOL_PREFIX.GEMINI;
    }

    // 如果指定了客户端协议，则使用 createErrorResponse 创建符合该协议的错误响应
    if (fromProvider) {
        const errorResponse = createErrorResponse(error, fromProvider);
        if (!res.headersSent) {
            res.writeHead(statusCode, getErrorResponseHeaders(error, statusCode));
        }
        res.end(JSON.stringify(errorResponse));
        return;
    }

    const poolReason = codexPoolReason(error);
    if (poolReason) {
        if (res.writableEnded || res.destroyed) return;
        if (!res.headersSent) res.writeHead(statusCode, getErrorResponseHeaders(error, statusCode));
        res.end(JSON.stringify({error:{message:codexPoolMessages.get(poolReason), code:statusCode, ...getQuotaErrorMetadata(error)}}));
        return;
    }
    const hasOriginalMessage = error.message && error.message.trim() !== '';
    let errorMessage = error.message;
    let suggestions = [];

    // 根据提供商获取适配的错误信息和建议
    const providerSuggestions = _getProviderSpecificSuggestions(statusCode, provider);
    
    // Provide detailed information and suggestions for different error types
    switch (statusCode) {
        case 401:
            errorMessage = 'Authentication failed. Please check your credentials.';
            suggestions = providerSuggestions.auth;
            break;
        case 403:
            errorMessage = 'Access forbidden. Insufficient permissions.';
            suggestions = providerSuggestions.permission;
            break;
        case 429:
            errorMessage = 'Too many requests. Rate limit exceeded.';
            suggestions = providerSuggestions.rateLimit;
            break;
        case 500:
        case 502:
        case 503:
        case 504:
            errorMessage = 'Server error occurred. This is usually temporary.';
            suggestions = providerSuggestions.serverError;
            break;
        default:
            if (statusCode >= 400 && statusCode < 500) {
                errorMessage = `Client error (${statusCode}): ${error.message}`;
                suggestions = providerSuggestions.clientError;
            } else if (statusCode >= 500) {
                errorMessage = `Server error (${statusCode}): ${error.message}`;
                suggestions = providerSuggestions.serverError;
            }
    }

    errorMessage = hasOriginalMessage ? error.message.trim() : errorMessage;
    logger.error(`\n[Server] Request failed (${statusCode}): ${errorMessage}`);
    if (suggestions.length > 0) {
        logger.error('[Server] Suggestions:');
        suggestions.forEach((suggestion, index) => {
            logger.error(`  ${index + 1}. ${suggestion}`);
        });
    }
    logger.error('[Server] Full error details:', error.stack);

    // 检查响应流是否已关闭或结束
    if (res.writableEnded || res.destroyed) {
        logger.warn('[Server] Response already ended or destroyed, skipping error response');
        return;
    }

    if (!res.headersSent) {
        res.writeHead(statusCode, getErrorResponseHeaders(error, statusCode));
    }

    const errorPayload = {
        error: {
            message: errorMessage,
            code: ['PROVIDER_CONCURRENCY_EXHAUSTED', RPM_ERROR, 'COORDINATION_UNAVAILABLE', 'FULL_CONTEXT_REQUIRED'].includes(error.code) ? error.code : statusCode,
            suggestions: suggestions,
            details: error.response?.data
        }
    };
    
    try {
        res.end(JSON.stringify(errorPayload));
    } catch (writeError) {
        logger.error('[Server] Failed to write error response:', writeError.message);
    }
}

/**
 * 根据提供商类型获取适配的错误建议
 * @param {number} statusCode - HTTP 状态码
 * @param {string|null} provider - 提供商类型
 * @returns {Object} 包含各类错误建议的对象
 */
function _getProviderSpecificSuggestions(statusCode, provider) {
    const protocolPrefix = provider ? getProtocolPrefix(provider) : null;
    
    // 默认/通用建议
    const defaultSuggestions = {
        auth: [
            'Verify your API key or credentials are valid',
            'Check if your credentials have expired',
            'Ensure the API key has the necessary permissions'
        ],
        permission: [
            'Check if your account has the necessary permissions',
            'Verify the API endpoint is accessible with your credentials',
            'Contact your administrator if permissions are restricted'
        ],
        rateLimit: [
            'The request has been automatically retried with exponential backoff',
            'If the issue persists, try reducing the request frequency',
            'Consider upgrading your API quota if available'
        ],
        serverError: [
            'The request has been automatically retried',
            'If the issue persists, try again in a few minutes',
            'Check the service status page for outages'
        ],
        clientError: [
            'Check your request format and parameters',
            'Verify the model name is correct',
            'Ensure all required fields are provided'
        ]
    };
    
    // 根据提供商返回特定建议
    switch (protocolPrefix) {
        case MODEL_PROTOCOL_PREFIX.GEMINI:
            return {
                auth: [
                    'Verify your OAuth credentials are valid',
                    'Try re-authenticating by deleting the credentials file',
                    'Check if your Google Cloud project has the necessary permissions'
                ],
                permission: [
                    'Ensure your Google Cloud project has the Gemini API enabled',
                    'Check if your account has the necessary permissions',
                    'Verify the project ID is correct'
                ],
                rateLimit: [
                    'The request has been automatically retried with exponential backoff',
                    'If the issue persists, try reducing the request frequency',
                    'Consider upgrading your Google Cloud API quota'
                ],
                serverError: [
                    'The request has been automatically retried',
                    'If the issue persists, try again in a few minutes',
                    'Check Google Cloud status page for service outages'
                ],
                clientError: [
                    'Check your request format and parameters',
                    'Verify the model name is a valid Gemini model',
                    'Ensure all required fields are provided'
                ]
            };
            
        case MODEL_PROTOCOL_PREFIX.OPENAI:
        case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES:
            return {
                auth: [
                    'Verify your OpenAI API key is valid',
                    'Check if your API key has expired or been revoked',
                    'Ensure the API key is correctly formatted (starts with sk-)'
                ],
                permission: [
                    'Check if your OpenAI account has access to the requested model',
                    'Verify your organization settings allow this operation',
                    'Ensure you have sufficient credits in your account'
                ],
                rateLimit: [
                    'The request has been automatically retried with exponential backoff',
                    'If the issue persists, try reducing the request frequency',
                    'Consider upgrading your OpenAI usage tier for higher limits'
                ],
                serverError: [
                    'The request has been automatically retried',
                    'If the issue persists, try again in a few minutes',
                    'Check OpenAI status page (status.openai.com) for outages'
                ],
                clientError: [
                    'Check your request format and parameters',
                    'Verify the model name is a valid OpenAI model',
                    'Ensure the message format is correct (role and content fields)'
                ]
            };
            
        case MODEL_PROTOCOL_PREFIX.CLAUDE:
            return {
                auth: [
                    'Verify your Anthropic API key is valid',
                    'Check if your API key has expired or been revoked',
                    'Ensure the x-api-key header is correctly set'
                ],
                permission: [
                    'Check if your Anthropic account has access to the requested model',
                    'Verify your account is in good standing',
                    'Ensure you have sufficient credits in your account'
                ],
                rateLimit: [
                    'The request has been automatically retried with exponential backoff',
                    'If the issue persists, try reducing the request frequency',
                    'Consider upgrading your Anthropic usage tier for higher limits'
                ],
                serverError: [
                    'The request has been automatically retried',
                    'If the issue persists, try again in a few minutes',
                    'Check Anthropic status page for service outages'
                ],
                clientError: [
                    'Check your request format and parameters',
                    'Verify the model name is a valid Claude model',
                    'Ensure the message format follows Anthropic API specifications'
                ]
            };
            
        default:
            return defaultSuggestions;
    }
}

/**
 * 从请求体中提取系统提示词。
 * @param {Object} requestBody - 请求体对象。
 * @param {string} provider - 提供商类型（'openai', 'gemini', 'claude'）。
 * @returns {string} 提取到的系统提示词字符串。
 */
export function extractSystemPromptFromRequestBody(requestBody, provider) {
    let incomingSystemText = '';
    switch (provider) {
        case MODEL_PROTOCOL_PREFIX.OPENAI:
            const openaiSystemMessage = requestBody.messages?.find(m => m.role === 'system' || m.role === 'developer');
            if (openaiSystemMessage?.content) {
                incomingSystemText = openaiSystemMessage.content;
            } else if (requestBody.messages?.length > 0) {
                // Fallback to first user message if no system message
                const userMessage = requestBody.messages.find(m => m.role === 'user');
                if (userMessage) {
                    incomingSystemText = userMessage.content;
                }
            }
            if (typeof incomingSystemText === 'object' && incomingSystemText !== null) {
                if (Array.isArray(incomingSystemText)) {
                    incomingSystemText = incomingSystemText
                        .map(item => (typeof item === 'string' ? item : item.text || JSON.stringify(item)))
                        .join('\n');
                } else {
                    incomingSystemText = JSON.stringify(incomingSystemText);
                }
            }
            break;
        case MODEL_PROTOCOL_PREFIX.GEMINI:
            const geminiSystemInstruction = requestBody.system_instruction || requestBody.systemInstruction;
            if (geminiSystemInstruction?.parts) {
                incomingSystemText = geminiSystemInstruction.parts
                    .filter(p => p?.text)
                    .map(p => p.text)
                    .join('\n');
            } else if (requestBody.contents?.length > 0) {
                // Fallback to first user content if no system instruction
                const userContent = requestBody.contents[0];
                if (userContent?.parts) {
                    incomingSystemText = userContent.parts
                        .filter(p => p?.text)
                        .map(p => p.text)
                        .join('\n');
                }
            }
            break;
        case MODEL_PROTOCOL_PREFIX.CLAUDE:
            if (typeof requestBody.system === 'string') {
                incomingSystemText = requestBody.system;
            } else if (typeof requestBody.system === 'object') {
                incomingSystemText = JSON.stringify(requestBody.system);
            } else if (requestBody.messages?.length > 0) {
                // Fallback to first user message if no system property
                const userMessage = requestBody.messages.find(m => m.role === 'user');
                if (userMessage) {
                    if (Array.isArray(userMessage.content)) {
                        incomingSystemText = userMessage.content.map(block => block.text).join('');
                    } else {
                        incomingSystemText = userMessage.content;
                    }
                }
            }
            break;
        case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES: {
            if (typeof requestBody.instructions === 'string') {
                incomingSystemText = requestBody.instructions;
            } else if (requestBody.instructions) {
                incomingSystemText = JSON.stringify(requestBody.instructions);
            } else if (Array.isArray(requestBody.input)) {
                const responsesSystemItem = requestBody.input.find(item =>
                    item?.role === 'system' ||
                    item?.role === 'developer' ||
                    item?.type === 'system' ||
                    item?.type === 'developer' ||
                    (item?.type === 'message' && (item?.role === 'system' || item?.role === 'developer'))
                );

                const content = responsesSystemItem?.content;
                if (typeof content === 'string') {
                    incomingSystemText = content;
                } else if (Array.isArray(content)) {
                    incomingSystemText = content
                        .map(part => typeof part === 'string' ? part : (part?.text || part?.content || JSON.stringify(part)))
                        .join('\n');
                } else if (content) {
                    incomingSystemText = JSON.stringify(content);
                }
            }
            break;
        }
        default:
            logger.warn(`[System Prompt] Unknown provider: ${provider}`);
            break;
    }
    return incomingSystemText;
}

/**
 * Generates an MD5 hash for a given object by first converting it to a JSON string.
 * @param {object} obj - The object to hash.
 * @returns {string} The MD5 hash of the object's JSON string representation.
 */
export function getMD5Hash(obj) {
    const jsonString = JSON.stringify(obj);
    return crypto.createHash('md5').update(jsonString).digest('hex');
}

/**
 * 将日期转换为系统本地时间格式
 * @param {string|number} dateInput - 日期字符串或时间戳
 * @returns {string} 格式化后的时间字符串
 */
export function formatToLocal(dateInput) {
    try {
        if (!dateInput) return '--';
        // 处理数值型时间戳（秒 -> 毫秒）
        let finalInput = dateInput;
        if (typeof dateInput === 'number' && dateInput < 10000000000) {
            finalInput = dateInput * 1000;
        }
        const date = new Date(finalInput);
        if (isNaN(date.getTime())) return '--';
        
        return date.toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).replace(/\//g, '-');
    } catch (e) {
        return '--';
    }
}


/**
 * 创建符合 fromProvider 格式的错误响应（非流式）
 * @param {Error} error - 错误对象
 * @param {string} fromProvider - 客户端期望的提供商格式
 * @returns {Object} 格式化的错误响应对象
 */
function getQuotaErrorMetadata(error) {
    if (error?.codexLimit?.kind === 'tool') {
        const delay = error.codexLimit.delay;
        return { code: TOOL_LIMIT, status: 429, ...(delay == null ? {} : { retry_after_ms: delay }) };
    }
    const metadata = {};
    const reason = codexPoolReason(error);
    if (reason) metadata.reason = reason;
    if (error?.quotaScope) metadata.quota_scope = error.quotaScope;
    if (error?.quotaKey) metadata.quota_key = error.quotaKey;
    if (error?.nextRecoveryTime) metadata.next_recovery_time = error.nextRecoveryTime;
    return metadata;
}

const CLIENT_RETRYABLE_CAPACITY_SHED_CODES = new Set(['server_is_overloaded', 'slow_down']);

function sanitizeCodexCapacityShedErrorCodeForClient(error, upstreamCode, fallbackType) {
    const code = String(upstreamCode || '').trim();
    const normalized = code.toLowerCase();
    if (
        error?.isCodexOverload === true
        || error?.isCodexModelCapacity === true
        || CLIENT_RETRYABLE_CAPACITY_SHED_CODES.has(normalized)
    ) {
        return 'server_error';
    }
    return code || fallbackType;
}

export function createErrorResponse(error, fromProvider) {
    if (error?.code === INVALID_STRUCTURED_OUTPUT) return outputErrorResponse();
    const protocolPrefix = getProtocolPrefix(fromProvider);
    const statusCode = getNumericHttpStatus(error) ?? 500;
    const errorMessage = getClientFacingErrorMessage(error, error.message || "An error occurred during processing.");
    const quotaMetadata = getQuotaErrorMetadata(error);
    if (error.codexMethodFailure) quotaMetadata.status = 405;
    
    // 根据 HTTP 状态码映射错误类型
    const getErrorType = (code) => {
        if (code === 401) return 'authentication_error';
        if (code === 403) return 'permission_error';
        if (code === 429) return 'rate_limit_error';
        if (code >= 500) return 'server_error';
        return 'invalid_request_error';
    };
    
    // 根据 HTTP 状态码映射 Gemini 的 status
    const getGeminiStatus = (code) => {
        if (code === 400) return 'INVALID_ARGUMENT';
        if (code === 401) return 'UNAUTHENTICATED';
        if (code === 403) return 'PERMISSION_DENIED';
        if (code === 404) return 'NOT_FOUND';
        if (code === 429) return 'RESOURCE_EXHAUSTED';
        if (code >= 500) return 'INTERNAL';
        return 'UNKNOWN';
    };
    
    switch (protocolPrefix) {
        case MODEL_PROTOCOL_PREFIX.OPENAI:
            // OpenAI 非流式错误格式
            return {
                error: {
                    message: errorMessage,
                    type: getErrorType(statusCode),
                    // Preserve normalized upstream failure codes.
                    code: ['PROVIDER_CONCURRENCY_EXHAUSTED', RPM_ERROR, 'COORDINATION_UNAVAILABLE', 'FULL_CONTEXT_REQUIRED'].includes(error.code)
                        ? error.code
                        : error.responseFailureCode || getErrorType(statusCode),
                    ...quotaMetadata
                }
            };

        case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES:
            // OpenAI Responses API 非流式错误格式
            return {
                error: {
                    type: getErrorType(statusCode),
                    message: errorMessage,
                    code: ['PROVIDER_CONCURRENCY_EXHAUSTED', RPM_ERROR, 'COORDINATION_UNAVAILABLE', 'FULL_CONTEXT_REQUIRED'].includes(error.code)
                        ? error.code
                        : error.responseFailureCode || getErrorType(statusCode),
                    ...quotaMetadata
                }
            };
            
        case MODEL_PROTOCOL_PREFIX.CLAUDE:
            // Claude 非流式错误格式（外层有 type 标记）
            return {
                type: "error",  // 核心区分标记
                error: {
                    type: getErrorType(statusCode),  // Claude 使用 error.type 作为核心判断
                    message: errorMessage,
                    ...quotaMetadata
                }
            };
            
        case MODEL_PROTOCOL_PREFIX.GEMINI:
            // Gemini 非流式错误格式（遵循 Google Cloud 标准）
            return {
                error: {
                    code: statusCode,
                    message: errorMessage,
                    status: getGeminiStatus(statusCode),  // Gemini 使用 status 作为核心判断
                    ...quotaMetadata
                }
            };
            
        default:
            // 默认使用 OpenAI 格式
            return {
                error: {
                    message: errorMessage,
                    type: getErrorType(statusCode),
                    code: error.origin === 'local_provider_rpm' ? error.code : getErrorType(statusCode),
                    ...quotaMetadata
                }
            };
    }
}

/**
 * 创建符合 fromProvider 格式的流式错误响应
 * @param {Error} error - 错误对象
 * @param {string} fromProvider - 客户端期望的提供商格式
 * @returns {string} 格式化的流式错误响应字符串
 */
export function createStreamErrorResponse(error, fromProvider) {
    const protocolPrefix = getProtocolPrefix(fromProvider);
    const statusCode = getNumericHttpStatus(error) ?? 500;
    const errorMessage = getClientFacingErrorMessage(error, error.message || "An error occurred during streaming.");
    const quotaMetadata = getQuotaErrorMetadata(error);
    if (error.codexMethodFailure) quotaMetadata.status = 405;
    
    // 根据 HTTP 状态码映射错误类型
    const getErrorType = (code) => {
        if (code === 401) return 'authentication_error';
        if (code === 403) return 'permission_error';
        if (code === 429) return 'rate_limit_error';
        if (code >= 500) return 'server_error';
        return 'invalid_request_error';
    };
    
    // 根据 HTTP 状态码映射 Gemini 的 status
    const getGeminiStatus = (code) => {
        if (code === 400) return 'INVALID_ARGUMENT';
        if (code === 401) return 'UNAUTHENTICATED';
        if (code === 403) return 'PERMISSION_DENIED';
        if (code === 404) return 'NOT_FOUND';
        if (code === 429) return 'RESOURCE_EXHAUSTED';
        if (code >= 500) return 'INTERNAL';
        return 'UNKNOWN';
    };
    
    switch (protocolPrefix) {
        case MODEL_PROTOCOL_PREFIX.OPENAI:
            // OpenAI 流式错误格式（SSE data 块）
            const openaiError = {
                error: {
                    message: errorMessage,
                    type: getErrorType(statusCode),
                    code: error.responseFailureCode || null,
                    ...quotaMetadata
                }
            };
            return `data: ${JSON.stringify(openaiError)}\n\n`;
            
        case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES: {
            // Codex / Responses 客户端把 response.completed 或 response.failed 当终结事件。
            // 只发 event: error 再关连接，下游会当成 stream closed before response.completed 并重试。
            const upstreamError = error.response?.data?.error && typeof error.response.data.error === 'object'
                ? error.response.data.error
                : {};
            const diagnostic = getSafeUpstreamErrorDiagnostic(error);
            const responseSnapshot = error.responseSnapshot && typeof error.responseSnapshot === 'object'
                ? error.responseSnapshot
                : {};
            const responseId = error.responseId || responseSnapshot.id || `resp_failed_${Date.now()}`;
            const upstreamMessage = diagnostic?.message
                || (typeof upstreamError.message === 'string' && upstreamError.message.trim() ? upstreamError.message.trim() : '');
            const failedMessage = error.isCodexOverload || error.isCodexModelCapacity || error.origin !== 'upstream_codex'
                ? errorMessage
                : (upstreamMessage || errorMessage);
            const failedCode = sanitizeCodexCapacityShedErrorCodeForClient(
                error,
                diagnostic?.code || upstreamError.code,
                getErrorType(statusCode)
            );
            const failedEvent = {
                type: 'response.failed',
                sequence_number: 0,
                response: {
                    created_at: Math.floor(Date.now() / 1000),
                    output_text: '',
                    incomplete_details: null,
                    instructions: null,
                    metadata: {},
                    model: error.responseModel || 'unknown',
                    object: 'response',
                    parallel_tool_calls: true,
                    temperature: null,
                    tool_choice: 'auto',
                    tools: [],
                    top_p: null,
                    ...responseSnapshot,
                    id: responseId,
                    object: 'response',
                    output: [],
                    status: 'failed',
                    error: {
                        code: failedCode,
                        message: failedMessage,
                        ...quotaMetadata
                    }
                }
            };
            return `event: response.failed\ndata: ${JSON.stringify(failedEvent)}\n\n`;
        }
            
        case MODEL_PROTOCOL_PREFIX.CLAUDE:
            // Claude 流式错误格式（SSE event + data）
            const claudeError = {
                type: "error",
                error: {
                    type: getErrorType(statusCode),
                    message: errorMessage,
                    ...quotaMetadata
                }
            };
            return `event: error\ndata: ${JSON.stringify(claudeError)}\n\n`;
            
        case MODEL_PROTOCOL_PREFIX.GEMINI:
            // Gemini 流式错误格式
            // 注意：虽然 Gemini 原生使用 JSON 数组，但在我们的实现中已经转换为 SSE 格式
            // 所以这里也需要使用 data: 前缀，保持与正常流式响应一致
            const geminiError = {
                error: {
                    code: statusCode,
                    message: errorMessage,
                    status: getGeminiStatus(statusCode),
                    ...quotaMetadata
                }
            };
            return `data: ${JSON.stringify(geminiError)}\n\n`;
            
        default:
            // 默认使用 OpenAI SSE 格式
            const defaultError = {
                error: {
                    message: errorMessage,
                    type: getErrorType(statusCode),
                    code: error.responseFailureCode || null,
                    ...quotaMetadata
                }
            };
            return `data: ${JSON.stringify(defaultError)}\n\n`;
    }
}
