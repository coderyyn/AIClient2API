import path from 'node:path';
import { Worker } from 'node:worker_threads';

export class UsageEventStore {
    constructor({
        dbPath = path.join(process.cwd(), 'configs', 'usage-events', 'usage-events.sqlite')
    } = {}) {
        this.dbPath = dbPath;
        this.nextMessageId = 1;
        this.pending = new Map();
        this.closed = false;
        this.workerExited = false;
        this.worker = new Worker(new URL('./usage-event-store-worker.js', import.meta.url), {
            workerData: { dbPath }
        });
        this.worker.on('message', message => this._handleMessage(message));
        this.worker.on('error', error => this._rejectPending(error));
        this.worker.on('exit', code => {
            this.workerExited = true;
            if (this.pending.size || !this.closed) this._rejectPending(new Error(`Usage event store worker exited with code ${code}`));
        });
    }

    _handleMessage({ id, result, error, started } = {}) {
        const operation = this.pending.get(id);
        if (!operation) return;
        if (started) { operation.start(); return; }
        this.pending.delete(id);
        if (error) {
            const failure = new Error(error.message);
            failure.stack = error.stack || failure.stack;
            for (const field of ['code', 'phase', 'cause', 'rollbackError', 'safeToRetry']) {
                if (error[field] !== undefined) failure[field] = error[field];
            }
            if (error.maintenance) failure.maintenance = error.maintenance;
            operation.reject(failure);
        } else {
            operation.resolve(result);
        }
    }

    _rejectPending(error) {
        for (const operation of this.pending.values()) operation.reject(error);
        this.pending.clear();
    }

    _call(action, payload = {}) {
        if (this.workerExited) return Promise.reject(new Error('Usage event store worker exited'));
        if (this.closed && action !== 'close') return Promise.reject(new Error('Usage event store is closed'));
        const id = this.nextMessageId++;
        let start;
        const started = new Promise(resolve => { start = resolve; });
        const operation = new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, start });
            this.worker.postMessage({ id, action, payload });
        });
        operation.started = started;
        return operation;
    }

    appendBatch(events) {
        return this._call('appendBatch', { events });
    }

    countEvents() {
        return this._call('countEvents');
    }

    markProjected(eventIds) {
        return this._call('markProjected', { eventIds });
    }

    listPendingProjections({ limit = 100 } = {}) {
        return this._call('listPendingProjections', { limit });
    }

    completeProjection({ eventId, projectionName }) {
        return this._call('completeProjection', { eventId, projectionName });
    }

    completeProjections(items) {
        return this._call('completeProjections', { items });
    }

    failProjection({ eventId, projectionName, error, retryDelayMs = 1000 }) {
        return this._call('failProjection', { eventId, projectionName, error, retryDelayMs });
    }

    failProjections(items) {
        return this._call('failProjections', { items });
    }

    snapshot() {
        return this._call('snapshot');
    }

    checkpoint() {
        return this._call('checkpoint');
    }

    prune({ before }) {
        return this._call('prune', { before });
    }

    close() {
        if (this.closePromise) return this.closePromise;
        const exited = new Promise(resolve => this.worker.once('exit', resolve));
        const closing = this._call('close');
        this.closed = true;
        this.closePromise = (async () => {
            const result = await closing;
            const code = await exited;
            if (code !== 0) throw new Error(`Usage event store worker exited with code ${code}`);
            return result;
        })();
        return this.closePromise;
    }
}

export function createUsageEventStore(options) {
    return new UsageEventStore(options);
}
