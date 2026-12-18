import path from 'node:path';
import { stat } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { officialKeyDayWindow } from './codex-official-key-summary.js';

let activeStore = null;
let cache = new WeakMap();
let generation = 0;
let accepting = true;
let nextSourceId = 0;
const sourceIds = new WeakMap();
const flights = new Set();

// Invalidate synchronously; callers shutting down a store must await termination
// before closing its DB. Ordinary registration may keep ignoring the Promise.
export function setOfficialKeyRequestStore(store) {
    if (store === activeStore && accepting === Boolean(store)) return waitForScans([...flights]);
    activeStore = store;
    accepting = Boolean(store);
    return invalidateScans();
}

function invalidateScans() {
    generation++;
    cache = new WeakMap();
    const pending = [...flights];
    for (const flight of pending) flight.controller.abort();
    return waitForScans(pending);
}

function waitForScans(pending) {
    return Promise.all(pending.map(flight => flight.pending)).then(() => undefined);
}

export function shutdownOfficialKeyScans() {
    accepting = false;
    activeStore = null;
    return invalidateScans();
}

// Core-owned, fixed worker entry point. Only a file path and observation time
// cross the thread boundary; no database handle, event payload or credentials.
export async function scanOfficialKeyDatabase(dbPath, now, { timeoutMs = 30000, WorkerClass = Worker, signal } = {}) {
    signal?.throwIfAborted();
    if (!dbPath || dbPath === ':memory:') throw new Error('A file-backed SQLite store is required');
    const absolutePath = path.resolve(dbPath);
    if (!(await stat(absolutePath)).isFile()) throw new Error('SQLite file is unavailable');
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        let worker, result, failure, settled = false, timer;
        const finish = code => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            worker?.removeAllListeners();
            if (failure || code !== 0 || !result) reject(failure || new Error('Official Key worker exited without a result'));
            else resolve(result);
        };
        const abort = error => {
            if (settled || failure) return;
            failure ||= error;
            // Wait for termination before resolving/rejecting, so no scan outlives its caller.
            worker.terminate().then(() => finish(1), terminationError => { failure ||= terminationError; finish(1); });
        };
        const onAbort = () => abort(new Error('Official Key scan cancelled'));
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
            signal?.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => abort(Object.assign(new Error('Official Key scan timed out'), {
                code: 'OFFICIAL_KEY_SCAN_TIMEOUT'
            })), timeoutMs);
        } catch (error) {
            if (worker) abort(error);
            else reject(error);
        }
    });
}

function getScanState(config, now) {
    const unavailable = { available: false, requestCount: null, estimatedUsd: null, window: officialKeyDayWindow(now) };
    const source = config._gptRequestStore || activeStore;
    if (config.REQUEST_AUDIT_ENABLED === false || config.REQUEST_AUDIT_ENABLED === 'false') {
        if (source) {
            const days = cache.get(source);
            cache.delete(source);
            sourceIds.delete(source);
            for (const state of days?.values() || []) { state.invalidated = true; state.controller?.abort(); }
        }
        return { unavailable };
    }
    if (!accepting || !source?.dbPath || source.dbPath === ':memory:') return { unavailable };
    if (!sourceIds.has(source)) sourceIds.set(source, ++nextSourceId);
    let days = cache.get(source);
    if (!days) { days = new Map(); cache.set(source, days); }
    const day = unavailable.window.since;
    const snapshotKey = `${generation}:${sourceIds.get(source)}:${day}`;
    const cached = days.get(day);
    if (cached) {
        if (cached.pending) return { unavailable, state: cached, snapshotKey };
        const age = Date.now() - cached.at;
        if (age >= 0 && age < cached.ttl) return { unavailable, state: cached, snapshotKey };
    }
    const epoch = generation;
    const state = { day, summary: cached?.summary, observedAt: cached?.observedAt,
        controller: new AbortController(), stale: Boolean(cached?.summary?.available) };
    days.set(day, state);
    state.pending = Promise.resolve().then(async () => {
        try {
            const summary = await scanOfficialKeyDatabase(source.dbPath, now, { signal: state.controller.signal });
            if (epoch !== generation || state.invalidated) return unavailable;
            Object.assign(state, { at: Date.now(), ttl: 60000, summary, waitSummary: summary,
                observedAt: new Date(Date.now()).toISOString(), stale: false });
            return summary;
        } catch {
            if (epoch !== generation || state.invalidated) return unavailable;
            Object.assign(state, { at: Date.now(), ttl: 10000, summary: state.summary || unavailable,
                waitSummary: unavailable, stale: Boolean(state.summary?.available) });
            return unavailable;
        } finally {
            state.pending = null;
            flights.delete(state);
        }
    });
    flights.add(state);
    for (const [day, value] of days) if (days.size > 2 && !value.pending && day !== state.day) days.delete(day);
    return { unavailable, state, snapshotKey };
}

// Synchronous snapshot: starts at most one source/day scan, never waits for I/O.
export function getOfficialKeyTodaySnapshot(config = {}, now = Date.now()) {
    const { unavailable, state, snapshotKey = null } = getScanState(config, now);
    return { ...(state?.summary || unavailable), pending: Boolean(state?.pending), stale: state?.stale === true,
        observedAt: state?.observedAt || null, snapshotKey };
}

// Preserve the existing waiting contract for dedicated consumers and tests.
export async function getOfficialKeyTodaySummary(config = {}, now = Date.now()) {
    const { unavailable, state } = getScanState(config, now);
    return state?.pending || state?.waitSummary || unavailable;
}
