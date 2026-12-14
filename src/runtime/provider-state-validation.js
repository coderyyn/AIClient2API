// Validate complete envelopes before any merge mutates live authority.
export const safeCount = value => Number.isSafeInteger(value) && value >= 0;
export const safeSource = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
    && !['__proto__', 'prototype', 'constructor'].includes(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.prototype.toString.call(value) === '[object Object]'
    && !Object.keys(value).some(key => ['__proto__', 'constructor', 'prototype'].includes(key));
const map = value => object(value) && Object.keys(value).length <= 4096 && Object.keys(value).every(safeSource);
export function stateError(reason) {
    return Object.assign(new Error(`Unproved provider runtime state: ${reason}`), { code: 'PROVIDER_STATE_UNPROVEN' });
}
function validateQuotaTree(value, depth = 0, ancestors = new Set()) {
    if (depth > 24 || (typeof value === 'number' && !Number.isFinite(value))) throw stateError('quota value');
    if (value === null || value === undefined || ['string','boolean','number'].includes(typeof value)) return;
    if ((!object(value) && !Array.isArray(value)) || ancestors.has(value) || Object.keys(value).length > 4096) throw stateError('quota structure');
    ancestors.add(value);
    for (const [key, child] of Object.entries(value)) {
        if (['isHealthy','isCoolingDown'].includes(key) && typeof child !== 'boolean') throw stateError('quota health flag');
        validateQuotaTree(child, depth + 1, ancestors);
    }
    ancestors.delete(value);
}
function validateQuotaFields(state) {
    for (const field of ['antigravityQuotaHealth','codexQuotaHealth','codexRateLimitCooldown']) {
        if (state[field] != null) { if (!object(state[field])) throw stateError('quota object'); validateQuotaTree(state[field]); }
    }
}
export function validateHealthFrame(frame) {
    if (!object(frame)) throw stateError('health frame');
    if (frame.isHealthy !== undefined && typeof frame.isHealthy !== 'boolean') throw stateError('health flag');
    if (frame.errorCount !== undefined && !safeCount(frame.errorCount)) throw stateError('error count');
    if (frame.lastErrorMessage != null && typeof frame.lastErrorMessage !== 'string') throw stateError('health message structure');
    if (frame.openaiQuotaRecovery != null) validateOpenAIQuotaState(frame.openaiQuotaRecovery);
}
export function validateOpenAIQuotaState(state) {
    if (!object(state) || !['normal','waiting','attempting','blocked'].includes(state.phase)
        || typeof state.version !== 'string' || !state.version || state.version.length > 256
        || (state.recoveryAt !== null && !safeCount(state.recoveryAt))
        || (['normal','blocked'].includes(state.phase) && state.recoveryAt !== null)
        || (state.revision !== undefined && !safeCount(state.revision))
        || (state.updatedAt !== undefined && (typeof state.updatedAt !== 'string' || !Number.isFinite(Date.parse(state.updatedAt))))) throw stateError('quota state');
    return true;
}
export function validateHealthCausal(causal) {
    if (!object(causal) || causal.schema !== 1 || !map(causal.failures) || !map(causal.recovered)) throw stateError('health frontier');
    validateHealthFrame(causal.healthy);
    if (!Array.isArray(causal.healthyStamp) || causal.healthyStamp.length !== 2
        || !safeCount(causal.healthyStamp[0]) || !safeSource(causal.healthyStamp[1])) throw stateError('healthy stamp');
    for (const entry of Object.values(causal.failures)) {
        if (!object(entry) || !safeCount(entry.seq) || entry.seq < 1) throw stateError('failure sequence');
        validateHealthFrame(entry.frame);
    }
    for (const [source, seq] of Object.entries(causal.recovered)) {
        // A cumulative recovery includes the failures it observed. It may arrive
        // before the original failure packet, but cannot invent a future one.
        if (!safeCount(seq) || seq < 1 || seq > (causal.failures[source]?.seq || 0)) throw stateError('unobserved recovery');
    }
    return true;
}
export function validateRuntimeMetadata(meta) {
    if (!object(meta) || !safeSource(meta.generation) || !safeCount(meta.usageBase)
        || !safeCount(meta.clock) || !safeCount(meta.policyRevision) || !map(meta.sources)
        || !object(meta.versions) || !object(meta.quotaChanges)) throw stateError('checkpoint structure');
    let total = meta.usageBase;
    if (meta.stateScope !== undefined && !safeSource(meta.stateScope)) throw stateError('state scope');
    for (const entry of Object.values(meta.sources)) {
        if (!object(entry) || !safeCount(entry.seq) || entry.seq < 1 || !safeCount(entry.usage)) throw stateError('cumulative source');
        total += entry.usage;
        if (!safeCount(total)) throw stateError('counter overflow');
    }
    for (const stamp of Object.values(meta.versions)) {
        if (!Array.isArray(stamp) || stamp.length !== 2 || !safeCount(stamp[0]) || stamp[0] < 1
            || stamp[0] > meta.clock || !safeSource(stamp[1])) throw stateError('field version');
    }
    if (Object.keys(meta.quotaChanges).length > 4096) throw stateError('quota frontier size');
    for (const [key, entry] of Object.entries(meta.quotaChanges)) {
        let parts; try { parts = JSON.parse(key); } catch { throw stateError('quota path'); }
        if (!Array.isArray(parts) || ![2, 3].includes(parts.length)
            || !['antigravityQuotaHealth', 'codexQuotaHealth', 'codexRateLimitCooldown'].includes(parts[0])
            || !parts.every(part => typeof part === 'string' && part.length > 0 && part.length <= 256 && !['__proto__', 'constructor', 'prototype'].includes(part)) || !object(entry) || !Array.isArray(entry.stamp)
            || entry.stamp.length !== 2 || !safeCount(entry.stamp[0]) || entry.stamp[0] < 1
            || entry.stamp[0] > meta.clock || !safeSource(entry.stamp[1])
            || (entry.deleted !== true && !Object.hasOwn(entry, 'value'))) throw stateError('quota change');
        if (entry.deleted !== true) validateQuotaTree(entry.value);
    }
    validateHealthCausal(meta.healthCausal);
    return total;
}
export function validateProviderRuntime(config, { allowMissing = false } = {}) {
    if (!object(config) || typeof config.uuid !== 'string' || !config.uuid) throw stateError('provider identity');
    if (config.usageCount !== undefined && !safeCount(config.usageCount)) throw stateError('usage count');
    validateHealthFrame(config);
    validateQuotaFields(config);
    if (!Object.hasOwn(config, '_runtimeState') && allowMissing) return true;
    validateRuntimeMetadata(config._runtimeState);
    return true;
}
export function validateRuntimePools(pools, options) {
    if (!object(pools)) throw stateError('pool structure');
    for (const entries of Object.values(pools)) {
        if (!Array.isArray(entries)) throw stateError('pool entries');
        const seen = new Set();
        for (const config of entries) {
            validateProviderRuntime(config, options);
            if (seen.has(config.uuid)) throw stateError('duplicate provider');
            seen.add(config.uuid);
        }
    }
    return true;
}
export function validateRuntimeEvent(event) {
    if (!object(event) || !safeSource(event.generation) || !safeSource(event.source)
        || !safeCount(event.sequence) || event.sequence < 1 || !safeCount(event.contribution)
        || !safeCount(event.configRevision) || !object(event.state) || !object(event.versions)) throw stateError('event envelope');
    validateHealthFrame(event.state);
    validateQuotaFields(event.state);
    // Legacy packets without a frontier are accepted only by the explicit
    // compatibility merge; a malformed supplied frontier is never repaired.
    if (event.healthCausal !== undefined) validateHealthCausal(event.healthCausal);
    if (event.healthCausal !== undefined && event.sourceFrontier !== undefined) {
        if (!map(event.sourceFrontier)) throw stateError('source frontier');
        for (const entry of Object.values(event.sourceFrontier)) if (!object(entry) || !safeCount(entry.seq) || entry.seq < 1 || !safeCount(entry.usage)) throw stateError('source frontier counter');
        if (event.sourceFrontier[event.source]?.seq !== event.sequence || event.sourceFrontier[event.source]?.usage !== event.contribution) throw stateError('source frontier binding');
        for (const [source, entry] of Object.entries(event.healthCausal?.failures || {})) {
            if (!['seed', 'legacyCheckpoint'].includes(source) && (event.sourceFrontier[source]?.seq || 0) < entry.seq) throw stateError('unproved failure frontier');
        }
    }
    const stamps = [...Object.values(event.versions), ...Object.values(event.quotaChanges || {}).map(value => value?.stamp)];
    const clock = Math.max(0, ...stamps.map(stamp => stamp?.[0] || 0));
    validateRuntimeMetadata({ generation: event.generation, usageBase: 0, clock, policyRevision: event.configRevision,
        sources: { [event.source]: { seq: event.sequence, usage: event.contribution } }, versions: event.versions,
        quotaChanges: event.quotaChanges || {}, healthCausal: event.healthCausal || { schema: 1, failures: {}, recovered: {}, healthy: {}, healthyStamp: [0, 'seed'] } });
    return true;
}
