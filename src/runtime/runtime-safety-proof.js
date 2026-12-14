import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RUNTIME_FIELDS } from './provider-runtime-state.js';
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
export function providerPolicyProof(pools) {
    return Object.keys(pools).sort().map(type => ({ type, digest: digest(pools[type].map(config => ({
        uuid: config.uuid, generation: config._runtimeState?.generation,
        scope: config._runtimeState?.stateScope,
        revision: config._runtimeState?.policyRevision,
        policy: Object.fromEntries(Object.entries(config).filter(([key]) => !['_runtimeState', '_lastSelectionSeq'].includes(key)
            && !(type === 'gemini-antigravity' && key === 'availableModels') && !RUNTIME_FIELDS.includes(key)))
    })).sort((a, b) => a.uuid.localeCompare(b.uuid))) }));
}
export function createRuntimeSampler({ workerId, role, epoch, boot = randomUUID(), now = Date.now } = {}) {
    let sequence = 0;
    return () => ({ workerId, role, epoch, boot, sequence: ++sequence, at: now(), monotonicMs: performance.now() });
}
export function freshRuntimeFleet({ snapshots, instances, expectedExecution, epoch, now = Date.now(), maxAgeMs = 15000 } = {}) {
    const reasons = [], rows = [];
    const expected = expectedExecution + 1;
    if (!Number.isInteger(expectedExecution) || expectedExecution < 1 || snapshots?.size !== expected || instances?.size !== expected) reasons.push('TOPOLOGY_UNKNOWN');
    if (!completePersistenceSamples(snapshots, expected)) reasons.push('PERSISTENCE_SAMPLE_INCOMPLETE');
    let control;
    for (const [id, instance] of instances || []) {
        const snapshot = snapshots.get(id), sample = snapshot?.runtimeSample;
        if (!sample || sample.workerId !== id || sample.boot !== instance.boot || sample.epoch !== epoch
            || sample.role !== instance.role || !Number.isSafeInteger(sample.sequence) || sample.sequence < 1
            || !Number.isFinite(sample.monotonicMs) || !Number.isFinite(sample.at) || now - sample.at < -1000 || now - sample.at > maxAgeMs) {
            reasons.push(`STALE_OR_MISSING:${id}`); continue;
        }
        const state = snapshot.providerState;
        if (!state || !['pending', 'pendingTypes', 'activeWrites', 'redisPending', 'redisFailed'].every(key => Number.isSafeInteger(state[key]) && state[key] >= 0)
            || typeof state.failed !== 'boolean' || state.failed || state.redisFailed) reasons.push(`PERSISTENCE_UNKNOWN:${id}`);
        if (!Array.isArray(snapshot.providerPolicyProof) || !snapshot.providerPolicyProof.every(row => typeof row.type === 'string' && /^[a-f0-9]{64}$/.test(row.digest))) reasons.push(`POLICY_UNKNOWN:${id}`);
        if (!snapshot.keyConfigProof?.epoch || !Number.isSafeInteger(snapshot.keyConfigProof.revision)) reasons.push(`KEY_CONFIG_UNKNOWN:${id}`);
        const coordination = snapshot.providerCoordination;
        if (!coordination?.ready || coordination.recovering || !coordination.bootId || coordination.epoch !== epoch) reasons.push(`REDIS_UNKNOWN:${id}`);
        if (instance.role === 'control') control = snapshot;
        rows.push({ id, ...sample });
    }
    if (!control) reasons.push('CONTROL_UNKNOWN');
    for (const [id, snapshot] of snapshots || []) {
        if (JSON.stringify(snapshot.providerPolicyProof) !== JSON.stringify(control?.providerPolicyProof)) reasons.push(`POLICY_DIVERGENCE:${id}`);
        if (JSON.stringify(snapshot.keyConfigProof) !== JSON.stringify(control?.keyConfigProof)) reasons.push(`KEY_DIVERGENCE:${id}`);
        if (snapshot.providerCoordination?.bootId !== control?.providerCoordination?.bootId) reasons.push(`REDIS_BOOT_DIVERGENCE:${id}`);
    }
    return { ready: reasons.length === 0, reasons, rows, epoch, sampledAt: now };
}
export function advanceFleetSamples(previous, next) {
    if (!next?.ready || !previous?.ready || previous.epoch !== next.epoch || previous.rows.length !== next.rows.length) return false;
    return next.rows.every(row => {
        const old = previous.rows.find(item => item.id === row.id);
        return old && old.boot === row.boot && row.sequence > old.sequence && row.monotonicMs > old.monotonicMs && row.at > old.at;
    });
}
export function createFleetSafetyTracker() {
    let previous = null, rounds = 0;
    return proof => {
        if (!proof.ready) { previous = null; rounds = 0; }
        else if (!previous) { previous = proof; rounds = 1; }
        else if (advanceFleetSamples(previous, proof)) { previous = proof; rounds++; }
        else if (proof.rows.some(row => !previous.rows.some(old => old.id === row.id && old.boot === row.boot))) { previous = proof; rounds = 1; }
        return { ...proof, observedRounds: rounds, ready: proof.ready && rounds >= 3,
            reasons: proof.ready && rounds < 3 ? [...proof.reasons, 'THREE_ADVANCING_SAMPLES_REQUIRED'] : proof.reasons };
    };
}
export function completePersistenceSamples(snapshots, expected) {
    return snapshots?.size === expected && [...snapshots.values()].every(snapshot => {
        const state = snapshot?.providerState, hooks = snapshot?.hooks;
        return state && ['pending','pendingTypes','activeWrites','redisPending','redisFailed'].every(key => Number.isSafeInteger(state[key]) && state[key] >= 0)
            && typeof state.failed === 'boolean' && hooks && ['pending','spooled','consumerLag'].every(key => Number.isSafeInteger(hooks[key]) && hooks[key] >= 0);
    });
}
