import { projectionError } from './projection-error.js';

export class RuntimeUsageProjector {
    constructor({ store, executeProjection, executeProjectionBatch = null,
        onFatalProjectionError = null, onProgress = null, progressIntervalMs = 1000,
        batchSize = 100, retryDelayMs = 1000, maxBatchesPerRun = 10,
        drainTimeoutMs = 30000, retryBudgetMs = 30000, maxRetryAttempts = 6,
        maxRetryDelayMs = 30000, recoveryDelayMs = 60000, ledgerTimeoutMs = 7500, ledgerQueueTimeoutMs = 30000 } = {}) {
        Object.assign(this, { store, executeProjection, executeProjectionBatch, onFatalProjectionError, onProgress });
        this.progressIntervalMs = Math.max(0, Number(progressIntervalMs) || 0);
        this.lastProgressAt = 0;
        this.batchSize = Math.max(1, Number(batchSize) || 100);
        this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 0);
        this.maxBatchesPerRun = Math.max(1, Number(maxBatchesPerRun) || 10);
        this.drainTimeoutMs = Math.max(1, Number(drainTimeoutMs) || 30000);
        this.retryBudgetMs = Math.max(1, Number(retryBudgetMs) || 30000);
        this.maxRetryAttempts = Math.max(1, Number(maxRetryAttempts) || 6);
        this.maxRetryDelayMs = Math.max(1, Number(maxRetryDelayMs) || 30000);
        this.recoveryDelayMs = Math.max(100, Number(recoveryDelayMs) || 60000);
        this.ledgerTimeoutMs = Math.max(1, Number(ledgerTimeoutMs) || 7500);
        this.ledgerQueueTimeoutMs = Math.max(1, Number(ledgerQueueTimeoutMs) || 30000);
        this.currentACK = null;
        this.running = null;
        this.retryTimer = null;
        this.retryDueAt = 0;
        this.retryAttempts = 0;
        this.retryCostMs = 0;
        this.retryState = 'idle';
        this.wakeRequested = false;
        this.closed = false;
        this.closing = false;
        this.fatalError = null;
        this.abortController = new AbortController();
        this.ledgerOperations = new Set();
        this.pauseWaiters = new Set();
        this.draining = null;
        this.drainTask = null;
    }

    snapshot() {
        return { retryState: this.retryState, retryAttempts: this.retryAttempts,
            retryCostMs: this.retryCostMs, retryDueAt: this.retryDueAt || null,
            running: !!this.running, closed: this.closed };
    }

    _notifyFatal(error) {
        if (this.closed || this.fatalError) return;
        this.fatalError = error;
        this.retryState = 'fatal';
        this._clearRetry();
        this.onFatalProjectionError?.(error);
    }

    _clearRetry() {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
    }

    _armRetry() {
        if (!this.retryDueAt || this.retryTimer || this.closed || this.closing || this.fatalError) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.retryDueAt = 0;
            this.schedule().catch(error => this._notifyFatal(error));
        }, Math.max(1, this.retryDueAt - Date.now()));
        this.retryTimer.unref?.();
    }

    _retryDelay(costMs) {
        this.retryAttempts++;
        this.retryCostMs += Math.max(0, Number(costMs) || 0);
        const exhausted = this.retryAttempts >= this.maxRetryAttempts || this.retryCostMs >= this.retryBudgetMs;
        this.retryState = exhausted ? 'recovery' : 'backoff';
        const delay = exhausted ? Math.max(100, this.recoveryDelayMs)
            : Math.min(this.maxRetryDelayMs, Math.max(1, this.retryDelayMs) * 2 ** Math.min(20, this.retryAttempts - 1));
        return delay;
    }

    _storeCall(method, ...args) {
        let operation;
        try { operation = this.store[method](...args); } catch (error) { operation = Promise.reject(error); }
        operation = operation || Promise.resolve();
        this.ledgerOperations.add(operation);
        operation.then(() => this.ledgerOperations.delete(operation), () => this.ledgerOperations.delete(operation));
        return operation;
    }

    async _ledger(method, items) {
        const operation = this._storeCall(method, items);
        let timer;
        let settled = false;
        try {
            return await Promise.race([operation, new Promise((_, reject) => {
                const arm = (ms, phase) => {
                    clearTimeout(timer);
                    timer = setTimeout(() => reject(projectionError(new Error('Projection ledger ACK timed out'), { phase })), ms);
                };
                arm(operation.started ? this.ledgerQueueTimeoutMs : this.ledgerTimeoutMs, `${method}:queue`);
                operation.started?.then(() => { if (!settled) arm(this.ledgerTimeoutMs, `${method}:exec`); });
            })]);
        } finally { settled = true; clearTimeout(timer); }
    }

    drainOnce() {
        if (this.batchRunning) return this.batchRunning;
        const task = this._drainOnce();
        this.batchRunning = task.finally(() => { this.batchRunning = null; });
        return this.batchRunning;
    }

    async _drainOnce() {
        if (this.closed) throw new Error('Usage projector is closed');
        if (this.fatalError) throw this.fatalError;
        if (this.retryWaitStarted !== undefined) {
            this.retryCostMs += performance.now() - this.retryWaitStarted;
            this.retryWaitStarted = undefined;
        }
        const retainedACK = this.currentACK;
        const pending = retainedACK?.pending || await this._storeCall('listPendingProjections', { limit: this.batchSize });
        const completed = [];
        const failed = [];
        let fatalError = null;
        let retryDelay = 0;
        if (retainedACK) {
            completed.push(...retainedACK.completed); failed.push(...retainedACK.failed);
            fatalError = retainedACK.fatalError; retryDelay = retainedACK.retryDelay;
        } else if (this.executeProjectionBatch) {
            const groups = new Map();
            for (const item of pending) {
                if (!groups.has(item.projectionName)) groups.set(item.projectionName, []);
                groups.get(item.projectionName).push(item);
            }
            for (const [projectionName, items] of groups.entries()) {
                try {
                    const result = await this.executeProjectionBatch(projectionName, items, { signal: this.abortController.signal });
                    completed.push(...(result?.completed || []));
                    if (result?.retryable) retryDelay = this._retryDelay(result.attemptDurationMs);
                    failed.push(...(result?.failed || []).map(item => ({ ...item, retryDelayMs: retryDelay || this.retryDelayMs })));
                    if (result?.requiresRestart) {
                        fatalError = result.error || new Error(result.failed?.[0]?.error || `Fatal ${projectionName} projection batch failure`);
                        break;
                    }
                } catch (error) {
                    // An unclassified batch exception may follow a partial write.
                    fatalError = projectionError(error, { projectionName });
                    failed.push(...items.map(item => ({ ...item, error: error.message, retryDelayMs: this.retryDelayMs })));
                    break;
                }
            }
        } else {
            // Legacy hooks retain their existing failure semantics. Never add
            // automatic replay to an in-memory-mutating ordinary hook.
            for (const item of pending) {
                try {
                    await this.executeProjection(item.projectionName, item.hookName, ...(item.args || []), item.eventId);
                    completed.push(item);
                } catch (error) {
                    failed.push({ ...item, error: error?.message || String(error), retryDelayMs: this.retryDelayMs });
                }
            }
        }
        const ack = this.currentACK ||= { pending, completed, failed, fatalError, retryDelay, stage: 'complete' };
        const ackStarted = performance.now();
        try {
            if (ack.stage === 'complete') {
                if (completed.length > 0) await this._ledger('completeProjections', completed);
                ack.stage = 'fail';
            }
            if (failed.length > 0) await this._ledger('failProjections', failed);
            if (this.retryAttempts) this.retryCostMs += performance.now() - ackStarted;
            this.currentACK = null;
        } catch (error) {
            if (!fatalError && error.safeToRetry === true && error.code === 'SQLITE_BUSY' && error.phase === 'begin') {
                retryDelay = this._retryDelay(performance.now() - ackStarted);
                this.retryDueAt = Date.now() + retryDelay;
                this.retryWaitStarted = performance.now();
                this._armRetry();
                return { count: pending.length, failures: Math.max(1, failed.length) };
            }
            if (fatalError) fatalError.ledgerError = error;
            else fatalError = projectionError(error, { phase: error.phase || 'ledger' });
        }
        if (fatalError) this._notifyFatal(fatalError);
        else if (retryDelay) {
            if (this.retryCostMs >= this.retryBudgetMs || this.retryAttempts >= this.maxRetryAttempts) {
                this.retryState = 'recovery';
                retryDelay = this.recoveryDelayMs;
            }
            this.retryDueAt = Date.now() + retryDelay;
            this.retryWaitStarted = performance.now();
            this._armRetry();
        } else if (pending.length && !failed.length) {
            this.retryAttempts = 0; this.retryCostMs = 0; this.retryState = 'idle'; this.retryDueAt = 0;
        }
        const now = Date.now();
        if (!fatalError && this.onProgress && (this.progressIntervalMs === 0 || now - this.lastProgressAt >= this.progressIntervalMs)) {
            this.lastProgressAt = now;
            await this.onProgress({ count: pending.length, failures: failed.length });
        }
        return { count: pending.length, failures: failed.length };
    }

    schedule() {
        if (this.closed || this.closing) return Promise.reject(new Error('Usage projector is closed'));
        if (this.fatalError) return Promise.resolve();
        this.wakeRequested = true;
        if (this.running) return this.running;
        this._clearRetry();
        const run = (async () => {
            do {
                this.wakeRequested = false;
                for (let batch = 0; !this.closing && !this.fatalError; batch++) {
                    if (this.retryDueAt > Date.now()) break;
                    const result = await this.drainOnce();
                    if (!result.count || result.failures) break;
                    if ((batch + 1) % this.maxBatchesPerRun === 0) await new Promise(resolve => setImmediate(resolve));
                }
            } while (this.wakeRequested && !this.closing && !this.fatalError && !this.retryDueAt);
        })();
        this.running = run.finally(() => {
            this.running = null;
            this._armRetry();
            // A schedule arriving during the final await must not disappear.
            if (this.wakeRequested && !this.retryDueAt && !this.closing && !this.fatalError) {
                this.schedule().catch(error => this._notifyFatal(error));
            }
        });
        return this.running;
    }

    async _bounded(promise, timeoutMs) {
        let timer;
        try {
            await Promise.race([promise, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`Usage projection drain timed out after ${timeoutMs}ms`)), timeoutMs);
            })]);
        } finally { clearTimeout(timer); }
    }

    _pause(ms) {
        if (this.closing || this.closed) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => { clearTimeout(timer); this.pauseWaiters.delete(done); resolve(); };
            const timer = setTimeout(done, ms);
            this.pauseWaiters.add(done);
        });
    }

    drain({ timeoutMs = this.drainTimeoutMs } = {}) {
        if (this.closing || this.closed) return Promise.reject(new Error('Usage projector is closed'));
        if (this.draining) return this.draining;
        const deadline = Date.now() + timeoutMs;
        const checkActive = () => {
            if (this.closing || this.closed) throw new Error('Usage projector is closed');
            if (this.fatalError) throw this.fatalError;
            if (Date.now() >= deadline) throw new Error(`Usage projection drain timed out after ${timeoutMs}ms`);
        };
        const task = (async () => {
            do {
                checkActive();
                await this.schedule();
                checkActive();
                const snapshot = this.store.snapshot ? await this._storeCall('snapshot') : null;
                // A bounded caller may already have timed out or close may have
                // cancelled the drain while the underlying snapshot was pending.
                checkActive();
                if (!this.retryDueAt && !(snapshot?.pending > 0)) return;
                const wait = Math.max(1, Math.min(100, this.retryDueAt ? this.retryDueAt - Date.now() : 100));
                await this._pause(wait);
            } while (Date.now() < deadline);
            throw new Error(`Usage projection drain timed out after ${timeoutMs}ms`);
        })();
        this.drainTask = task;
        this.draining = this._bounded(task, timeoutMs);
        // Track the actual work, not just the timeout race. Close must wait for
        // its continuation to finish before relinquishing database ownership.
        const finished = () => { this.drainTask = null; this.draining = null; };
        task.then(finished, finished);
        return this.draining;
    }

    close({ drain = true, timeoutMs = this.drainTimeoutMs } = {}) {
        if (this.closed) return Promise.resolve();
        if (this.closePromise) return this.closePromise;
        this.closePromise = (async () => {
            if (drain) await this.drain({ timeoutMs });
            this.closing = true;
            this._clearRetry(); this.retryDueAt = 0; this.wakeRequested = false;
            this.abortController.abort();
            for (const done of this.pauseWaiters) done();
            // No successful close while prepare, synchronous write, or ledger
            // ACK remains active. A timeout leaves the DB owned by the caller.
            await this._bounded((async () => {
                await this.running;
                await this.batchRunning;
                await Promise.allSettled([this.drainTask]);
                await Promise.allSettled([...this.ledgerOperations]);
            })(), timeoutMs);
            this.closed = true;
            this.retryState = 'closed';
        })().catch(error => { this.closePromise = null; throw error; });
        return this.closePromise;
    }
}
