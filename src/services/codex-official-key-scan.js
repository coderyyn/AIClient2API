import path from 'node:path';
import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { officialKeyDayWindow } from './codex-official-key-summary.js';

let activeStore = null;
const cache = new WeakMap();
export function setOfficialKeyRequestStore(store) { activeStore = store; }

// Core-owned, fixed worker entry point. Only a file path and observation time
// cross the thread boundary; no database handle, event payload or credentials.
export async function scanOfficialKeyDatabase(dbPath, now, { timeoutMs = 30000, WorkerClass = Worker } = {}) {
    if (!dbPath || dbPath === ':memory:') throw new Error('A file-backed SQLite store is required');
    const absolutePath = path.resolve(dbPath);
    if (!(await stat(absolutePath)).isFile()) throw new Error('SQLite file is unavailable');
    return new Promise((resolve, reject) => {
        let worker, result, failure, settled = false, timer;
        const finish = code => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            worker?.removeAllListeners();
            if (failure || code !== 0 || !result) reject(failure || new Error('Official Key worker exited without a result'));
            else resolve(result);
        };
        const abort = error => {
            failure ||= error;
            // Wait for termination before resolving/rejecting, so no scan outlives its caller.
            worker.terminate().then(() => finish(1), terminationError => { failure ||= terminationError; finish(1); });
        };
        try {
            worker = new WorkerClass(new URL('./codex-official-key-scan-worker.js', import.meta.url), {
                workerData: { dbPath: absolutePath, now }, execArgv: []
            });
            worker.once('message', message => {
                if (!message || typeof message.available !== 'boolean'
                    || ![message.requestCount, message.estimatedUsd].every(value => value === null || (Number.isFinite(value) && value >= 0))) {
                    abort(new Error('Invalid official Key worker result')); return;
                }
                result = { available: message.available, requestCount: message.requestCount, estimatedUsd: message.estimatedUsd,
                    missingCostCount: message.missingCostCount || 0, window: officialKeyDayWindow(now) };
            });
            worker.once('error', abort);
            worker.once('exit', finish);
            timer = setTimeout(() => abort(Object.assign(new Error('Official Key scan timed out'), {
                code: 'OFFICIAL_KEY_SCAN_TIMEOUT'
            })), timeoutMs);
        } catch (error) {
            if (worker) abort(error);
            else reject(error);
        }
    });
}

export async function getOfficialKeyTodaySummary(config = {}, now = Date.now()) {
    const unavailable = { available: false, requestCount: null, estimatedUsd: null, window: officialKeyDayWindow(now) };
    if (config.REQUEST_AUDIT_ENABLED === false || config.REQUEST_AUDIT_ENABLED === 'false') return unavailable;
    const source = config._gptRequestStore || activeStore;
    if (!source?.dbPath || source.dbPath === ':memory:') return unavailable;
    let days = cache.get(source);
    if (!days) { days = new Map(); cache.set(source, days); }
    const cached = days.get(unavailable.window.since);
    if (cached) {
        if (cached.pending) return cached.pending;
        const age = Date.now() - cached.at;
        if (age >= 0 && age < cached.ttl) return cached.summary;
    }
    const state = { day: unavailable.window.since };
    state.pending = Promise.resolve().then(async () => {
        try {
            const summary = await scanOfficialKeyDatabase(source.dbPath, now);
            Object.assign(state, { at: Date.now(), ttl: 60000, summary, pending: null });
            return summary;
        } catch {
            Object.assign(state, { at: Date.now(), ttl: 10000, summary: unavailable, pending: null });
            return unavailable;
        }
    });
    days.set(state.day, state);
    for (const [day, value] of days) if (days.size > 2 && !value.pending && day !== state.day) days.delete(day);
    return state.pending;
}
