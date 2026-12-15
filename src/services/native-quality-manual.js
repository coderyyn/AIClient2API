import { randomUUID } from 'node:crypto';
import requestContext from '../utils/context.js';
import { qualityError, QUALITY_MAX_REQUESTS, QUALITY_RETRIES } from './native-quality-policy.js';

const jobKey = id => 'manual-job:' + id;
const validId = id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id);
const stamp = row => ({ uuid: row.uuid, generation: row.generation, segment: row.segment });
const matches = (a, b) => a && b && a.uuid === b.uuid && a.generation === b.generation && a.segment === b.segment;
const subjectKey = row => JSON.stringify([row.uuid, row.generation, row.segment]);
const historyLimit = 20;

export function manualRecord(store, id) {
    return validId(id) ? store.get(jobKey(id)) : null;
}

// Only durable, non-secret summaries live in the existing private settings DB.
// No manual task inserts into automatic windows, claims, identities or observations.
function historyJob(value) {
    try {
        const job = JSON.parse(value);
        if (typeof job?.id === 'string' && Array.isArray(job.accounts)
            && job.accounts.every(row => row && typeof row.uuid === 'string')) return job;
    } catch { /* Only the read-only history view can skip a damaged entry. */ }
    return null;
}

export function recentManual(store, limit = historyLimit, onUnavailable = () => {}) {
    const jobs = [];
    try {
        const records = store.db.prepare("SELECT value FROM settings WHERE key GLOB 'manual-job:*' ORDER BY rowid DESC LIMIT ?").all(limit);
        for (const record of records) {
            const job = historyJob(record.value);
            if (job) jobs.push(job);
            else onUnavailable();
        }
    } catch { onUnavailable(); }
    return jobs;
}

function endJob(store, job, status, at) {
    for (const row of job.accounts) {
        if (row.result) continue;
        const dispatched = row.attempts?.reduce((n, count) => n + count, 0)
            ?? row.claims?.filter(v => ['dispatching', 'complete', 'invalid', 'dispatch_failed'].includes(v)).length ?? 0;
        const completed = row.claims?.filter(v => v === 'complete').length || 0;
        const cancelled = status === 'cancelled';
        row.status = cancelled ? 'cancelled' : 'unknown';
        row.at = at;
        row.result = store.safeResult({ kind: cancelled ? 'cancelled' : 'error', stage: dispatched ? 'unknown' : 'not_sent', dispatched, completed });
    }
    job.status = status;
    job.endedAt = at;
    store.set(jobKey(job.id), job);
    store.set('manualActive', null);
}

export function recoverManual(store, now) {
    const active = store.get('manualActive');
    if (!active) return;
    const job = manualRecord(store, active);
    if (!job) throw qualityError('MANUAL_RECORD_MISSING');
    store.db.transaction(() => endJob(store, job, 'abandoned_unknown', now)).immediate();
}

export class ManualQuality {
    constructor(monitor) {
        this.monitor = monitor;
        this.tickets = new Map();
    }

    rememberConclusion(job, row, index = this.conclusions) {
        if (!index || !validId(job.id) || !['matched', 'mismatch', 'low_confidence'].includes(row.result?.kind)
            || (row.result.completed !== undefined && row.result.completed !== 3)) return;
        const key = subjectKey(row);
        const at = row.at ?? job.startedAt;
        if (Number.isFinite(at) && (index.get(key)?.at ?? -Infinity) <= at) {
            index.set(key, { id: job.id, at });
        }
    }

    // The history page is bounded, but a badge follows the current identity.
    // Index only pointers once per monitor, then maintain them on successful saves.
    retainedFor(eligible, recent, partial = false) {
        if (!eligible.length || (!partial && recent.length < historyLimit)) return [];
        if (!this.conclusions) {
            const index = new Map();
            for (const record of this.monitor.store.db.prepare("SELECT value FROM settings WHERE key GLOB 'manual-job:*' ORDER BY rowid").iterate()) {
                const job = historyJob(record.value);
                if (!job) continue;
                for (const row of job.accounts) this.rememberConclusion(job, row, index);
            }
            this.conclusions = index;
        }
        const visible = new Set(recent.map(job => job.id));
        const retained = [];
        for (const subject of eligible) {
            const pointer = this.conclusions.get(subjectKey(subject));
            if (!pointer || visible.has(pointer.id)) continue;
            const job = manualRecord(this.monitor.store, pointer.id);
            const row = job?.accounts.find(item => matches(item, subject));
            if (row) retained.push({ id: job.id, startedAt: job.startedAt, status: job.status,
                accounts: [{ ...stamp(row), status: row.status, at: pointer.at, result: row.result }] });
        }
        return retained;
    }

    invalidate() {
        this.tickets.clear();
        this.monitor.store.set('manualConfirmation', randomUUID());
    }

    async preview() {
        const m = this.monitor;
        if (!m.enabled()) throw qualityError('DISABLED');
        const revision = m.store.get('manualConfirmation');
        const found = await m.discover();
        if (m.store.get('manualConfirmation') !== revision) throw qualityError('PREVIEW_EXPIRED');
        if (!m.enabled()) throw qualityError('DISABLED');
        const now = m.now();
        const eligible = found.identities.map(stamp);
        const skipped = found.skipped || [];
        for (const [id, ticket] of this.tickets) if (ticket.expiresAt <= now) this.tickets.delete(id);
        while (this.tickets.size >= 64) this.tickets.delete(this.tickets.keys().next().value);
        const taskId = randomUUID(), expiresAt = now + 180000;
        this.tickets.set(taskId, { eligible, expiresAt, revision });
        return { taskId, expiresAt, eligible, skipped, requestsPerAccount: QUALITY_MAX_REQUESTS,
            maxRequests: eligible.length * QUALITY_MAX_REQUESTS };
    }

    start({ taskId, uuids, confirmed, maxRequests } = {}) {
        if (!validId(taskId) || confirmed !== true || !Array.isArray(uuids) || !uuids.length
            || uuids.some(id => typeof id !== 'string' || !id) || new Set(uuids).size !== uuids.length)
            throw qualityError('CONFIRMATION_REQUIRED');
        const m = this.monitor, store = m.store;
        const previous = manualRecord(store, taskId);
        if (previous) {
            if (previous.accounts.length !== uuids.length || previous.accounts.some(a => !uuids.includes(a.uuid))) throw qualityError('SCOPE_CHANGED');
            return previous;
        }
        const ticket = this.tickets.get(taskId);
        if (!ticket || ticket.expiresAt <= m.now() || ticket.revision !== store.get('manualConfirmation')) throw qualityError('PREVIEW_EXPIRED');
        if (!m.enabled()) throw qualityError('DISABLED');
        if (m.running || m.cleanupTasks.size || store.get('manualActive')) throw qualityError('BUSY');
        if (!m.fleetReady()) throw qualityError('COORDINATION_UNAVAILABLE');
        const wanted = ticket.eligible.filter(row => uuids.includes(row.uuid));
        if (wanted.length !== uuids.length) throw qualityError('SCOPE_CHANGED');
        // An old page promising only three requests must refresh before authorizing retries.
        if (maxRequests !== wanted.length * QUALITY_MAX_REQUESTS) throw qualityError('CONFIRMATION_REQUIRED');
        const job = { id: taskId, source: 'manual', status: 'running', startedAt: m.now(), maxRequests,
            accounts: wanted.map(row => ({ ...row, status: 'queued' })) };
        // Atomic claim precedes all asynchronous work, including identity rediscovery.
        store.db.transaction(() => {
            store.assertOwner(m.token, m.now());
            // A CLI pause/enable can interleave with the checks above from a
            // different process. Confirm again while holding the writer lock.
            if (ticket.revision !== store.get('manualConfirmation')) throw qualityError('PREVIEW_EXPIRED');
            if (!m.enabled()) throw qualityError('DISABLED');
            if (store.get('manualActive') || manualRecord(store, taskId)) throw qualityError('BUSY');
            store.set(jobKey(taskId), job);
            store.set('manualActive', taskId);
            this.invalidate();
        }).immediate();
        m.controller = new AbortController();
        const signal = m.controller.signal;
        m.running = requestContext.run({}, () => this.execute(job, signal)).catch(() => {
            m.lastError = 'MANUAL_PERSISTENCE_UNKNOWN';
            m.fatalFailure = true;
        }).finally(() => { m.running = null; m.controller = null; });
        return job;
    }

    cancel(id) {
        const m = this.monitor;
        const job = manualRecord(m.store, id);
        if (!job) throw qualityError('UNKNOWN_TASK');
        if (job.status === 'running' && m.store.get('manualActive') === id) {
            this.invalidate();
            m.controller?.abort();
        }
        return job;
    }

    async execute(job, signal) {
        const m = this.monitor, store = m.store;
        const save = () => {
            store.assertOwner(m.token, m.now());
            if (store.get('manualActive') !== job.id) throw qualityError('OWNER_LOST');
            store.set(jobKey(job.id), job);
        };
        let failed = false;
        try {
            const bank = await m.loadBank();
            const found = await m.discover();
            let index = 0;
            const next = async () => {
                try {
                    while (!signal.aborted && index < job.accounts.length) {
                        const row = job.accounts[index++];
                        const item = found.identities.find(id => matches(id, row));
                        if (!item) {
                            row.status = 'skipped';
                            row.at = m.now();
                            const reason = found.skipped?.find(s => s.uuid === row.uuid)?.reason || 'IDENTITY_DRIFT';
                            row.result = store.safeResult({ kind: 'missing', reason, stage: 'not_sent' });
                            save();
                            continue;
                        }
                        // Keep the three logical questions and count each physical send before dispatch.
                        row.status = 'running';
                        row.claims = ['reserved_unknown', 'reserved_unknown', 'reserved_unknown'];
                        row.attempts = [0, 0, 0];
                        save();
                        const progress = (i, state, attempt) => {
                            if (!Number.isInteger(i) || i < 0 || i >= row.claims.length) throw qualityError('INVALID_BUDGET');
                            if (state === 'missing' && (row.attempts[i] !== 0 || row.claims[i] !== 'reserved_unknown')) return;
                            if (state === 'dispatching') {
                                const eligible = row.attempts[i] === 0 ? row.claims[i] === 'reserved_unknown'
                                    : ['invalid', 'dispatch_failed'].includes(row.claims[i]);
                                if (!eligible || attempt !== row.attempts[i] + 1 || attempt > QUALITY_RETRIES + 1) throw qualityError('DUPLICATE_SEND');
                                row.attempts[i] = attempt;
                            }
                            row.claims[i] = state;
                            save();
                        };
                        let result;
                        try { result = await m.runIdentity(item, null, bank, signal, progress); }
                        catch (error) {
                            if (error.qualityResult) {
                                store.assertOwner(m.token, m.now());
                                row.result = store.safeResult(error.qualityResult); row.status = 'unknown'; row.at = m.now(); save();
                            }
                            throw error;
                        }
                        row.result = store.safeResult(result);
                        row.status = 'finished';
                        row.at = m.now();
                        save();
                        this.rememberConclusion(job, row);
                        await Promise.allSettled([...m.cleanupTasks]);
                    }
                } catch {
                    failed = true;
                    m.controller?.abort();
                }
            };
            const parallel = store.get('maxParallel', m.maxParallel);
            if (!Number.isInteger(parallel) || parallel < 1 || parallel > 4) throw qualityError('INVALID_SCHEDULING_CONTROL');
            await Promise.all(Array.from({ length: Math.min(parallel, job.accounts.length) }, next));
        } catch { failed = true; }
        store.db.transaction(() => {
            store.assertOwner(m.token, m.now());
            if (store.get('manualActive') !== job.id) throw qualityError('OWNER_LOST');
            endJob(store, job, failed ? 'failed_unknown' : signal.aborted ? 'cancelled' : 'finished', m.now());
        }).immediate();
    }
}
