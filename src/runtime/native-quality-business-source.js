import { randomUUID } from 'node:crypto';

// This independent monitor watermark contains no business identifiers/content.
// It does not change usage ledger schemas, quota settlement or pricing hooks.
const boot = randomUUID();
const startedAt = Date.now();
let sequence = 0, pending = 0;
export function beginQualityCompletion(attempts = []) {
    if (!attempts.some(a => a.providerType === 'openai-codex-oauth')) return null;
    pending += 1;
    let finished = false, stamp = null;
    return {
        stamp() {
            return stamp ||= { boot, workerId: process.env.RUNTIME_WORKER_ID || 'standalone', sequence: ++sequence, startedAt, at: Date.now() };
        },
        finish() { if (!finished) { pending -= 1; finished = true; } }
    };
}
export function qualityBusinessSourceSnapshot() {
    return { boot, workerId: process.env.RUNTIME_WORKER_ID || 'standalone', sequence, pending, startedAt, at: Date.now() };
}


// Capture the roster in the master. Reading the execution workers' Redis boot
// avoids enrolling the control process as an extra worker in the recovery set.
export function qualityFleetPacket({ workers, ready, metrics, expected, epoch, providerAcks, keyAcks, now = Date.now() }) {
    const execution = [...workers.values()].filter(worker => worker.role === 'execution');
    const ids = execution.map(worker => worker.id);
    const sync = providerAcks.snapshot(ids);
    const keys = keyAcks.snapshot(ids);
    const sources = execution.map(({ id }) => {
        const m = metrics.get(id);
        return { ...m?.nativeQualityBusinessSource, workerId: id,
            inFlight: m?.inFlight, pendingHooks: m?.hooks?.pending,
            configRevision: m?.nativeQualityProviderRevision,
            spooled: m?.hooks?.spooled, dropped: m?.hooks?.dropped,
            pendingEvicted: m?.hooks?.pendingEvicted, pendingExpired: m?.hooks?.pendingExpired };
    });
    const readyWorkers = execution.filter(w => w.child.connected && ready.has(w.id)).map(w => w.id);
    const redisBoot = metrics.get(ids[0])?.providerCoordination?.bootId;
    const complete = Number.isSafeInteger(expected) && expected > 0 && ids.length === expected
        && new Set(ids).size === expected && readyWorkers.length === expected
        && typeof redisBoot === 'string' && redisBoot.length > 0 && keys.pendingWorkerCount === 0
        && sync.pendingWorkerCount === 0 && Number.isSafeInteger(keys.currentRevision)
        && ids.every(id => {
            const m = metrics.get(id), k = keys.workerStates?.[id];
            return m?.workerId === id && m.nativeQualityBusinessSource?.workerId === id
                && m.providerCoordination?.ready === true && m.providerCoordination.recovering === false
                && m.providerCoordination.bootId === redisBoot && m.nativeQualityProviderRevision === sync.currentRevision
                && sync.workerRevisions[id] === sync.currentRevision
                && k?.epoch === keys.currentEpoch && k?.revision === keys.currentRevision;
        });
    const control = metrics.get('control-1');
    const controlAt = control?.nativeQualityBusinessSource?.at;
    const hooks = control?.hooks;
    const ledger = hooks?.usageLedger;
    const controlIdle = control?.workerId === 'control-1' && Number.isFinite(controlAt)
        && controlAt <= now && now - controlAt <= 15000 && hooks?.available === true
        && !hooks.redisDegraded && [hooks.pending, hooks.dropped, hooks.pendingEvicted, hooks.pendingExpired,
            hooks.spooled, hooks.consumerLag, ledger?.pending].every(value => value === 0)
        && ledger?.projections && Object.values(ledger.projections).every(projection => projection?.lag === 0);
    return { expectedWorkers: expected, readyWorkers, sources, sync, redisBoot, controlIdle: !!controlIdle, controlAt,
        safety: { ready: complete, sampledAt: now, epoch, rows: ids.map(id => ({ id, role: 'execution' })) } };
}

export function compactQualityBusinessStamp(value) {
    if (!value || !/^[\w-]{1,128}$/.test(value.boot || '') || !/^[\w-]{1,128}$/.test(value.workerId || '')
        || !Number.isSafeInteger(value.sequence) || value.sequence < 1 || !Number.isFinite(value.startedAt) || !Number.isFinite(value.at)) return undefined;
    return { boot: value.boot, workerId: value.workerId, sequence: value.sequence, startedAt: value.startedAt, at: value.at };
}
