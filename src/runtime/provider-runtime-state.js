import { CODEX_GROUP_LIMIT_FIELDS } from '../providers/openai/codex-egress-policy.js';
import { cooldownVersion } from '../providers/antigravity-cooldown-state.js';
import { randomUUID } from 'node:crypto';
import { validateRuntimePools, validateRuntimeMetadata, validateRuntimeEvent, validateProviderRuntime, safeCount, safeSource, stateError } from './provider-state-validation.js';
import { ensureHealthCausality, recordHealthChange, mergeHealthCausality, restoreHealthCausality, hasPendingHealthRecovery, hasPendingHealthFailure, healthFrame, projectedHealthFrame, HEALTH_FIELDS } from './provider-health-causality.js';

// This metadata belongs to the provider configuration, never to the usage ledger.
// Sources are process-instance IDs, not worker slots (which are reused on restart).
export const RUNTIME_FIELDS = [
    'openaiQuotaRecovery', 'isHealthy', 'needsRefresh', 'errorCount', 'usageCount',
    'lastUsed', 'lastSuccessTime', 'lastRefreshTime', 'lastRefreshAttemptTime',
    'lastHealthStateTime', 'lastErrorTime', 'lastErrorMessage', 'lastHealthCheckTime',
    'lastHealthCheckModel', 'scheduledRecoveryTime', 'refreshCount',
    'antigravityQuotaHealth', 'codexQuotaHealth', 'codexRateLimitCooldown',
    'lastKnownAntigravityPlan', 'lastKnownAntigravityPlanUpdatedAt',
    'lastKnownCodexPlan', 'lastKnownCodexPlanUpdatedAt'
];
const HEALTH = new Set(['isHealthy', 'errorCount', 'lastHealthStateTime', 'lastErrorTime',
    'lastErrorMessage', 'scheduledRecoveryTime', 'openaiQuotaRecovery']);
const group = field => HEALTH.has(field) ? 'health' : field;
const QUOTA_FIELDS = new Set(['antigravityQuotaHealth', 'codexQuotaHealth', 'codexRateLimitCooldown']);
const VERSION_GROUPS = new Set(RUNTIME_FIELDS.map(group));
const validSource = source => typeof source === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(source) && !['__proto__', 'constructor', 'prototype'].includes(source);
const clone = value => value === undefined ? undefined : structuredClone(value);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const identityFields = config => Object.keys(config || {}).filter(key =>
    /(?:API_KEY|BASE_URL|CREDS_FILE_PATH|TOKEN_FILE_PATH|ACCESS_TOKEN|REFRESH_TOKEN)$/.test(key)
    || ['MODEL_PROVIDER', 'codexAccountKey', 'codexAccountId', 'codexEmail', 'CODEX_EMAIL', 'GROK_COOKIE_TOKEN', 'GEMINI_OAUTH_CREDS_BASE64', 'KIRO_OAUTH_CREDS_BASE64'].includes(key)).sort();
const NEW_PRINCIPAL_POLICY = new Set(['uuid','customName','providerWeight','nonLunaWeight','isDisabled','isArchived','archivedAt',
    'supportedModels','notSupportedModels','checkModelName','checkHealth','concurrencyLimit','rpmLimit','queueLimit','queueTimeout',
    'identity','identityVersion','session','retryPolicy','timeContext',...CODEX_GROUP_LIMIT_FIELDS,'codexAllowNonLuna','quotaResetDay','quotaResetTimezone',
    'PROXY_ID','PROXY_POOLS_FILE_PATH','PROXY_URL','PROXY_ENABLED_PROVIDERS','TLS_SIDECAR_ENABLED','TLS_SIDECAR_ENABLED_PROVIDERS',
    'TLS_SIDECAR_PROXY_URL','ipNodeProxy','USE_SYSTEM_PROXY_OPENAI','CODEX_BASE_URL','CODEX_CLIENT_VERSION','CODEX_CLIENT_MODE',
    'CODEX_FINGERPRINT_MODE','CODEX_SYSTEM_PROMPT_MODE','customModels','modelMappings']);
export function credentialChanged(previous, next) {
    return [...new Set([...identityFields(previous), ...identityFields(next)])].some(key =>
        // Filling an identity discovered from the same credential is not reauthorization.
        previous[key] !== next[key] && (!key.startsWith('codex') || Boolean(previous[key])));
}
export function validateProtectedProviderPools(pools) {
    validateRuntimePools(pools);
    const comparable = frame => JSON.stringify(HEALTH_FIELDS.map(field => frame[field] ?? null));
    for (const [type, entries] of Object.entries(pools)) for (const config of entries) {
        for (const field of ['concurrencyLimit','rpmLimit',...CODEX_GROUP_LIMIT_FIELDS,'queueLimit']) {
            // A null per-group override means inherit the provider limit.
            if (type === 'openai-codex-oauth' && CODEX_GROUP_LIMIT_FIELDS.includes(field) && config[field] === null) continue;
            if (config[field] === null && Array.isArray(config._runtimeState.legacyNullLimits)
                && config._runtimeState.legacyNullLimits.includes(field)) continue;
            if (Object.hasOwn(config, field) && !safeCount(config[field])) throw stateError(`shared limit ${field}`);
        }
        if (!safeSource(config._runtimeState.stateScope)) throw stateError('unproved protected state scope');
        if (!safeCount(config.usageCount) || config.usageCount !== validateRuntimeMetadata(config._runtimeState)) throw stateError('unproved displayed counter');
        if (typeof config.isHealthy !== 'boolean' || !safeCount(config.errorCount)
            || comparable(healthFrame(config)) !== comparable(projectedHealthFrame(config))) throw stateError('unproved displayed health');
    }
    return true;
}
export function ensureRuntimeState(type, config) {
    if (Object.hasOwn(config, '_runtimeState')) {
        const meta = config._runtimeState;
        validateRuntimeMetadata(meta);
        return meta;
    }
    // A missing checkpoint is not proof of an earlier incarnation. In particular
    // a downgrade must never recreate the same generation from UUID/credentials.
    validateProviderRuntime(config, { allowMissing: true });
    config._runtimeState = { generation: randomUUID(), usageBase: config.usageCount ?? 0,
        clock: 0, sources: {}, versions: {}, quotaChanges: {}, policyRevision: 0 };
    config._runtimeState.stateScope = config._runtimeState.generation;
    ensureHealthCausality(config);
    return config._runtimeState;
}

export function restoreRuntimeCounter(config) {
    const meta = config._runtimeState;
    if (meta) config.usageCount = validateRuntimeMetadata(meta);
    if (meta) restoreHealthCausality(config);
}
export function rotateRuntimeState(config, { preserveScope = true } = {}) {
    const legacyLimits = config._runtimeState?.legacyNullLimits;
    const scope = preserveScope ? config._runtimeState?.stateScope || config._runtimeState?.generation : null;
    config._runtimeState = { generation: randomUUID(), usageBase: Number(config.usageCount || 0), clock: 0, sources: {}, versions: {}, quotaChanges: {}, policyRevision: config._runtimeState?.policyRevision || 0 };
    config._runtimeState.stateScope = scope || config._runtimeState.generation;
    if (legacyLimits) config._runtimeState.legacyNullLimits = [...legacyLimits];
    ensureHealthCausality(config);
    validateRuntimeMetadata(config._runtimeState);
}
export const runtimeSnapshot = config => Object.fromEntries(RUNTIME_FIELDS
    .filter(field => config[field] !== undefined).map(field => [field, clone(config[field])]));
export function runtimeBinding(config) {
    return config?._runtimeState?.generation || null;
}
export const runtimeStateScope = config => config?._runtimeState?.stateScope === 'retained_uuid_v1'
    ? '' : config?._runtimeState?.stateScope || runtimeBinding(config);
export function sameRuntimeIdentity(current, captured) {
    return Boolean(current && !current.isArchived && (!runtimeBinding(current)
        || runtimeBinding(current) === runtimeBinding(captured)));
}
const newer = (a, b) => !b || Number(a?.[0]) > Number(b[0])
    || Number(a?.[0]) === Number(b[0]) && String(a?.[1]) > String(b[1]);

function quotaEntries(field, value) {
    const entries = new Map();
    if (!value || typeof value !== 'object') return entries;
    for (const [key, entry] of Object.entries(value)) {
        if (field === 'antigravityQuotaHealth' && ['models', 'families'].includes(key) && entry && typeof entry === 'object') {
            for (const [name, state] of Object.entries(entry)) entries.set(JSON.stringify([field, key, name]), state);
        } else entries.set(JSON.stringify([field, key]), entry);
    }
    return entries;
}
function applyQuotaChanges(target, meta, changes) {
    meta.quotaChanges ||= {};
    for (const [key, entry] of Object.entries(changes || {})) {
        let path;
        try { path = JSON.parse(key); } catch { continue; }
        if (!Array.isArray(path) || ![2, 3].includes(path.length) || !QUOTA_FIELDS.has(path[0])
            || path.some(segment => typeof segment !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(segment))
            || !Array.isArray(entry?.stamp) || !Number.isSafeInteger(entry.stamp[0]) || entry.stamp[0] < 1 || !validSource(entry.stamp[1])) continue;
        // Independent workers can receive overlapping sharing rejections.
        // Their logical clocks do not order the upstream reset deadlines.
        if (path.length === 2 && path[0] === 'codexQuotaHealth' && path[1] === 'sharing') {
            const current = target.codexQuotaHealth?.sharing;
            const before = current?.isHealthy === false ? Date.parse(current.scheduledRecoveryTime) : NaN;
            const after = !entry.deleted && entry.value?.isHealthy === false ? Date.parse(entry.value.scheduledRecoveryTime) : NaN;
            const now = Date.now();
            if (before > now && !(after >= before)) continue;
            if (!(after > now && !(before >= after)) && !newer(entry.stamp, meta.quotaChanges[key]?.stamp)) continue;
        } else if (!newer(entry.stamp, meta.quotaChanges[key]?.stamp)) continue;
        let parent = target;
        for (const segment of path.slice(0, -1)) {
            if (!parent[segment] || typeof parent[segment] !== 'object') parent[segment] = {};
            parent = parent[segment];
        }
        const leaf = path.at(-1), current = parent[leaf];
        const recovering = entry.deleted || entry.value?.isHealthy === true || entry.value?.isCoolingDown === false;
        const currentCooling = current?.isHealthy === false || current?.isCoolingDown === true;
        if (recovering && currentCooling && entry.baseVersion !== cooldownVersion(current)
            && entry.value?.recoversVersion !== cooldownVersion(current)
            && entry.value?.supersedesVersion !== cooldownVersion(current)) continue;
        if (entry.deleted) delete parent[leaf]; else parent[leaf] = clone(entry.value);
        meta.quotaChanges[key] = clone(entry);
        meta.clock = Math.max(meta.clock || 0, entry.stamp[0]);
    }
}

export function recordRuntimeChange(type, config, baseline, source, revision) {
    const meta = ensureRuntimeState(type, config);
    validateProviderRuntime(config);
    const state = runtimeSnapshot(config);
    const changed = RUNTIME_FIELDS.filter(field => !equal(state[field], baseline?.[field]));
    if (!changed.length && !hasPendingHealthRecovery(config) && !hasPendingHealthFailure(config)) return null;
    const previous = meta.sources[source] || { seq: 0, usage: 0 };
    const contribution = previous.usage + (state.usageCount ?? 0) - (baseline?.usageCount ?? 0);
    if (!safeCount(contribution) || !safeCount(meta.clock + 1) || !safeCount(previous.seq + 1)) throw stateError('local counter rollback or overflow');
    meta.clock = Number(meta.clock || 0) + 1;
    const stamp = [meta.clock, source];
    meta.quotaChanges ||= {};
    for (const field of changed.filter(field => QUOTA_FIELDS.has(field))) {
        const before = quotaEntries(field, baseline?.[field]), after = quotaEntries(field, state[field]);
        for (const key of new Set([...before.keys(), ...after.keys()])) if (!equal(before.get(key), after.get(key))) {
            meta.quotaChanges[key] = { stamp, baseVersion: before.has(key) ? cooldownVersion(before.get(key)) : null,
                ...(after.has(key) ? { value: clone(after.get(key)) } : { deleted: true }) };
        }
    }
    recordHealthChange(config, baseline, source, stamp);
    for (const field of changed) meta.versions[group(field)] = stamp;
    meta.sources[source] = { seq: previous.seq + 1,
        usage: contribution };
    return { type: 'provider_state', providerType: type, uuid: config.uuid,
        generation: meta.generation, source, sequence: meta.sources[source].seq,
        contribution: meta.sources[source].usage, versions: clone(meta.versions), healthCausal: clone(meta.healthCausal), quotaChanges: clone(meta.quotaChanges),
        sourceFrontier: clone(meta.sources),
        state: runtimeSnapshot(config), configRevision: revision, occurredAt: new Date().toISOString() };
}

export function mergeRuntimeEvent(target, event, revision) {
    if (!target?.uuid || event?.uuid !== target.uuid) return false;
    try { validateRuntimeMetadata(target?._runtimeState); validateRuntimeEvent(event); } catch { return false; }
    const meta = target?._runtimeState;
    if (!meta || !event?.generation || meta.generation !== event.generation || target.isArchived
        || !Number.isSafeInteger(event.configRevision) || event.configRevision < 0
        || event.configRevision > Number(revision || 0)) return false;
    if (!validSource(event.source) || !Number.isSafeInteger(event.sequence) || event.sequence <= 0
        || !Number.isFinite(event.contribution)) return false;
    const before = meta.sources[event.source] || { seq: 0, usage: 0 };
    if (event.sequence <= before.seq) return false;
    if (event.contribution < before.usage || !safeCount(validateRuntimeMetadata(meta) - before.usage + event.contribution)) return false;
    const joinedSources = clone(meta.sources);
    for (const [source, entry] of Object.entries((event.healthCausal && event.sourceFrontier) || { [event.source]: { seq: event.sequence, usage: event.contribution } })) {
        const current = joinedSources[source];
        if (current && ((entry.seq > current.seq && entry.usage < current.usage) || (entry.seq < current.seq && entry.usage > current.usage)
            || (entry.seq === current.seq && entry.usage !== current.usage))) return false;
        if (!current || entry.seq > current.seq) joinedSources[source] = clone(entry);
    }
    if (!safeCount(meta.usageBase + Object.values(joinedSources).reduce((sum, entry) => sum + entry.usage, 0))) return false;
    meta.sources = joinedSources;
    target.usageCount = Number(meta.usageBase || 0) + Object.values(meta.sources).reduce((sum, source) => sum + Number(source.usage || 0), 0);
    ensureHealthCausality(target);
    // Old senders retain consumption compatibility but cannot authorize a
    // recovery without an observed frontier. Import their failures conservatively.
    if (event.healthCausal?.schema === 1) mergeHealthCausality(target, event.healthCausal);
    else if (event.state?.isHealthy === false || Number(event.state?.errorCount) > 0) {
        mergeHealthCausality(target, { schema: 1, failures: { [event.source]: { seq: event.sequence, frame: event.state } },
            recovered: {}, healthy: {}, healthyStamp: [0, 'seed'] });
    }
    for (const field of RUNTIME_FIELDS) {
        if (HEALTH.has(field)) continue;
        if (field === 'usageCount' || QUOTA_FIELDS.has(field) || event.state?.[field] === undefined) continue;
        const key = group(field), stamp = event.versions?.[key];
        if (!Array.isArray(stamp) || !Number.isSafeInteger(stamp[0]) || stamp[0] < 1 || !validSource(stamp[1])) continue;
        if (newer(stamp, meta.versions[key])) target[field] = clone(event.state[field]);
    }
    applyQuotaChanges(target, meta, event.quotaChanges);
    for (const [key, stamp] of Object.entries(event.versions || {})) {
        if (VERSION_GROUPS.has(key) && Array.isArray(stamp) && Number.isSafeInteger(stamp[0]) && stamp[0] > 0 && validSource(stamp[1])) {
            if (key === 'health') continue;
            if (newer(stamp, meta.versions[key])) meta.versions[key] = clone(stamp);
            meta.clock = Math.max(meta.clock || 0, stamp[0]);
        }
    }
    return true;
}

// Combine durable authority with locally unacknowledged contributions without
// turning synchronization, reconstruction or replay into a business increment.
export function mergeRuntimeSnapshot(target, incoming) {
    if (!target?._runtimeState || !incoming?._runtimeState || runtimeBinding(target) !== runtimeBinding(incoming)) return target;
    if (incoming.uuid !== undefined && incoming.uuid !== target.uuid) throw stateError('snapshot provider binding');
    validateRuntimeMetadata(target._runtimeState);
    validateProviderRuntime({ ...incoming, uuid: target.uuid });
    const state = runtimeSnapshot(incoming), meta = incoming._runtimeState;
    for (const [source, value] of Object.entries(meta.sources || {})) {
        mergeRuntimeEvent(target, { uuid: target.uuid, generation: meta.generation, source, sequence: value.seq,
            contribution: value.usage, versions: meta.versions, healthCausal: meta.healthCausal, quotaChanges: meta.quotaChanges, state, configRevision: 0 }, Infinity);
    }
    mergeHealthCausality(target, meta.healthCausal);
    // A generation may have no business contribution yet (e.g. initial seed).
    return target;
}

export function mergeProviderPolicy(type, current, proposed, { action = 'update', revision = 0, changed = true } = {}) {
    const next = clone(proposed);
    delete next._runtimeState; // Management input cannot manufacture a generation or ACK.
    if (!current) {
        next.usageCount ??= 0;
        next.errorCount ??= 0;
        next.isHealthy ??= true;
        ensureRuntimeState(type, next);
        rotateRuntimeState(next); // Same UUID after deletion is a different incarnation.
    } else {
        ensureRuntimeState(type, current);
        next._runtimeState = clone(current._runtimeState);
        Object.assign(next, runtimeSnapshot(current));
        const boundary = changed && /(?:reset|reauthoriz|archive|restore)/i.test(action);
        if (credentialChanged(current, proposed) || boundary || Boolean(current.isArchived) !== Boolean(proposed.isArchived)) {
            // A different principal gets static policy and consumed scheduling
            // count only. Unknown rebinds retain restrictions until proved.
            const samePrincipal = current.codexAccountKey && current.codexAccountKey === proposed.codexAccountKey;
            const newPrincipal = current.codexAccountKey && proposed.codexAccountKey && current.codexAccountKey !== proposed.codexAccountKey;
            if (newPrincipal) {
                const identity = new Set(identityFields(proposed));
                for (const field of Object.keys(next)) if (field !== '_runtimeState' && !NEW_PRINCIPAL_POLICY.has(field) && !identity.has(field)) delete next[field];
                next.usageCount = current.usageCount;
                next.isHealthy = true; next.errorCount = 0;
            }
            rotateRuntimeState(next, { preserveScope: !newPrincipal });
            if (changed && action === 'reset_health') {
                // A management health reset never imports counters or quota from
                // the form or the older disk image.
                Object.assign(next, { isHealthy: true, errorCount: 0, lastErrorTime: null,
                    lastErrorMessage: null, scheduledRecoveryTime: null, needsRefresh: false,
                    refreshCount: 0, lastHealthStateTime: new Date().toISOString() });
            } else if (changed && /reset/i.test(action) && !samePrincipal) Object.assign(next, runtimeSnapshot(proposed));
            if (changed && /reauthoriz/i.test(action) && !samePrincipal && !newPrincipal) for (const field of ['isHealthy', 'needsRefresh', 'errorCount', 'lastErrorTime', 'lastErrorMessage']) {
                if (proposed[field] !== undefined) next[field] = clone(proposed[field]);
            }
        }
    }
    if (!current || runtimeBinding(next) !== runtimeBinding(current)) next._runtimeState.usageBase = Number(next.usageCount || 0);
    if (!current || runtimeBinding(next) !== runtimeBinding(current)) {
        delete next._runtimeState.healthCausal;
        ensureHealthCausality(next);
    }
    next._runtimeState.policyRevision = revision;
    return next;
}
