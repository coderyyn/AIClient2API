// Observed-remove failure register. A success only acknowledges failures in the
// immutable frontier captured before its operation; consumption is independent.
import { validateHealthCausal, safeCount, stateError } from './provider-state-validation.js';
export const HEALTH_FIELDS = ['isHealthy', 'errorCount', 'lastHealthStateTime', 'lastErrorTime',
    'lastErrorMessage', 'scheduledRecoveryTime', 'openaiQuotaRecovery'];
const copy = value => value === undefined ? undefined : structuredClone(value);
const validSource = key => /^[a-zA-Z0-9_-]{1,128}$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const counter = n => Number.isSafeInteger(n) && n > 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export const healthFrame = config => Object.fromEntries(HEALTH_FIELDS.filter(k => config[k] !== undefined).map(k => [k, copy(config[k])]));
const pendingQuota = frame => frame.openaiQuotaRecovery && frame.openaiQuotaRecovery.phase !== 'normal';
const hasFailure = frame => frame.isHealthy === false || Number(frame.errorCount) > 0 || pendingQuota(frame);
const pendingRecovery = new WeakSet();
const pendingFailure = new WeakSet();
export function noteHealthFailure(config) {
    pendingRecovery.delete(config);
    pendingFailure.add(config);
}
export const hasPendingHealthFailure = config => pendingFailure.has(config);
export const hasPendingHealthRecovery = config => pendingRecovery.has(config);

export function ensureHealthCausality(config, initial = config) {
    const meta = config._runtimeState;
    if (!meta.healthCausal) {
        const frame = healthFrame(initial);
        meta.healthCausal = { schema: 1, failures: {}, recovered: {}, healthy: frame, healthyStamp: [0, 'seed'] };
        // Import an old checkpoint's failure once. Its recovery still requires
        // observation, and a retained checkpoint restores it after a downgrade.
        if (hasFailure(frame)) meta.healthCausal.failures.seed = { seq: 1, frame };
    }
    return meta.healthCausal;
}

export function applyObservedHealthRecovery(config, captured, frame) {
    if (!captured?._runtimeState || captured._runtimeState.generation !== config?._runtimeState?.generation) return false;
    validateHealthCausal(captured._runtimeState.healthCausal);
    const causal = ensureHealthCausality(config);
    const observed = captured?._runtimeState?.healthCausal?.failures || {};
    for (const [source, entry] of Object.entries(observed)) {
        if (validSource(source) && counter(entry?.seq)) causal.recovered[source] = Math.max(causal.recovered[source] || 0, entry.seq);
    }
    causal.healthy = healthFrame(frame);
    pendingRecovery.add(config);
    project(config, causal);
}

function project(config, causal) {
    const active = Object.entries(causal.failures).filter(([source, entry]) => entry.seq > (causal.recovered[source] || 0)).map(([, entry]) => entry.frame);
    const frame = copy(causal.healthy);
    if (active.length) {
        frame.isHealthy = active.every(entry => entry.isHealthy !== false);
        frame.errorCount = Math.max(...active.map(entry => Number(entry.errorCount) || 0));
        for (const field of ['lastErrorTime', 'lastHealthStateTime', 'lastErrorMessage']) {
            // Display fields only; never use a clock or source name to decide
            // whether a failure exists or whether a recovery covers it.
            frame[field] = active.map(entry => entry[field]).filter(value => typeof value === 'string').sort().at(-1) || null;
        }
        const unhealthy = active.filter(entry => entry.isHealthy === false);
        frame.scheduledRecoveryTime = unhealthy.length && unhealthy.every(entry => entry.scheduledRecoveryTime)
            ? unhealthy.map(entry => entry.scheduledRecoveryTime).sort().at(-1) : null;
        const quotas = active.map(entry => entry.openaiQuotaRecovery).filter(Boolean);
        if (quotas.length) {
            // An indefinite quota block dominates timed waits. For timed waits,
            // preserve the latest deadline; neither may be cleared by success.
            quotas.sort((a, b) => Number(a.recoveryAt === null) - Number(b.recoveryAt === null)
                || Number(a.recoveryAt || 0) - Number(b.recoveryAt || 0) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
            frame.openaiQuotaRecovery = copy(quotas.at(-1));
        }
    }
    for (const field of HEALTH_FIELDS) {
        if (frame[field] === undefined) delete config[field]; else config[field] = copy(frame[field]);
    }
}
export function projectedHealthFrame(config) {
    const projected = {};
    project(projected, config._runtimeState.healthCausal);
    return healthFrame(projected);
}

export function recordHealthChange(config, baseline, source, stamp) {
    const causal = ensureHealthCausality(config, baseline);
    if (pendingRecovery.delete(config)) {
        causal.healthyStamp = copy(stamp);
        project(config, causal);
        return;
    }
    const frame = healthFrame(config);
    const explicitFailure = pendingFailure.delete(config);
    if (!explicitFailure && HEALTH_FIELDS.every(field => same(frame[field], baseline?.[field]))) return;
    const failure = explicitFailure || frame.isHealthy === false
        // Expiry of an observed scheduled wait may make the account selectable
        // while retaining the SAME pending quota phase for a business trial.
        // A new/changed quota wait is still a failure, even if already due.
        || (pendingQuota(frame) && !same(frame.openaiQuotaRecovery, baseline?.openaiQuotaRecovery))
        || Number(frame.errorCount || 0) > Number(baseline?.errorCount || 0);
    if (failure) {
        const previous = causal.failures[source];
        if (!safeCount((previous?.seq || 0) + 1)) throw stateError('health sequence overflow');
        if (previous && previous.seq > (causal.recovered[source] || 0)) {
            // A later failure from the same process cannot implicitly recover
            // an earlier unresolved failure (e.g. quota mirror versus auth).
            project(frame, { healthy: frame, recovered: {}, failures: {
                prior: { seq: 1, frame: previous.frame }, fresh: { seq: 1, frame: copy(frame) }
            } });
        }
        causal.failures[source] = { seq: (previous?.seq || 0) + 1, frame };
    } else {
        for (const [key, entry] of Object.entries(causal.failures)) causal.recovered[key] = Math.max(causal.recovered[key] || 0, entry.seq);
        causal.healthy = frame;
        causal.healthyStamp = copy(stamp);
    }
    project(config, causal);
}

export function mergeHealthCausality(config, incoming) {
    if (incoming?.schema !== 1) return;
    validateHealthCausal(incoming);
    const causal = ensureHealthCausality(config);
    for (const [source, entry] of Object.entries(incoming.failures || {})) {
        if (!validSource(source) || !counter(entry?.seq) || !entry.frame || typeof entry.frame !== 'object') continue;
        if (entry.seq > (causal.failures[source]?.seq || 0)) causal.failures[source] = { seq: entry.seq, frame: healthFrame(entry.frame) };
    }
    for (const [source, seq] of Object.entries(incoming.recovered || {})) {
        if (validSource(source) && counter(seq)) causal.recovered[source] = Math.max(causal.recovered[source] || 0, seq);
    }
    const stamp = incoming.healthyStamp;
    if (Array.isArray(stamp) && Number.isSafeInteger(stamp[0]) && stamp[0] > 0 && validSource(stamp[1])
        && (stamp[0] > causal.healthyStamp[0] || stamp[0] === causal.healthyStamp[0] && stamp[1] > causal.healthyStamp[1])) {
        causal.healthy = healthFrame(incoming.healthy || {});
        causal.healthyStamp = copy(stamp);
    }
    project(config, causal);
}

export function restoreHealthCausality(config) {
    const persisted = healthFrame(config), causal = ensureHealthCausality(config);
    project(config, causal);
    const comparable = frame => ({ ...Object.fromEntries(HEALTH_FIELDS.map(field => [field, frame[field] ?? null])),
        isHealthy: frame.isHealthy !== false, errorCount: Number(frame.errorCount) || 0 });
    if (hasFailure(persisted) && !same(comparable(persisted), comparable(healthFrame(config)))) {
        // An older writer can preserve our checkpoint yet record a new failure
        // only in the legacy display fields. Import the divergence fail-closed;
        // its unobserved activity is not a proven consumption increment.
        causal.failures.legacyCheckpoint = { seq: (causal.failures.legacyCheckpoint?.seq || 0) + 1, frame: persisted };
        project(config, causal);
    }
}
