import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

let active;
export const getActiveScanLifecycle = () => active;
export const setActiveScanLifecycle = value => { active = value; };

// Test-owned observation survives Jest's timeout/mock restoration. No payloads or paths are recorded.
export class ScanTestLifecycle {
    constructor({ runId = randomUUID(), metricsPath, budgetMs = 30000, clock = () => performance.now() } = {}) {
        this.clock = clock;
        this.started = clock();
        this.budgetMs = budgetMs;
        this.metricsPath = metricsPath;
        this.pending = new Set();
        this.workers = [];
        this.timers = new Set();
        this.observers = [];
        this.closing = false;
        this.metrics = { runId, pid: process.pid, budgetMs, validCompletion: false, stages: [], workerErrors: [] };
        this.stage('test_start');
    }
    enableEvidence() {
        this.metricsPath ||= process.env.OFFICIAL_KEY_METRICS_PATH || path.join(os.tmpdir(),
            `official-key-${this.metrics.runId}-${process.pid}.json`);
        this.save();
    }
    save() {
        if (this.metricsPath) fs.writeFileSync(this.metricsPath, JSON.stringify(this.metrics, null, 2));
    }
    stage(phase, details = {}) {
        this.metrics.stages.push({ phase, atMs: this.clock() - this.started, ...details });
        this.save();
    }
    fail(code) {
        this.metrics.failureCode ||= code;
        this.stage('failure', { code });
        return Object.assign(new Error(code), { code });
    }
    checkBudget(phase) {
        const elapsedMs = this.clock() - this.started;
        this.stage(`${phase}_budget`, { elapsedMs, remainingMs: this.budgetMs - elapsedMs });
        if (elapsedMs >= this.budgetMs) throw this.fail(`OFFICIAL_KEY_TEST_${phase.toUpperCase()}_TIMEOUT`);
        if (this.closing) throw this.fail('OFFICIAL_KEY_TEST_CANCELLED');
    }
    async observeStat(operation) {
        this.stage('stat_start');
        try { const result = await operation(); this.stage('stat_end'); return result; }
        catch (error) { this.stage('stat_error', { code: error.code || 'STAT_FAILED' }); throw error; }
    }
    workerCreated(worker) {
        this.workers.push(worker);
        const index = this.workers.length - 1;
        this.stage('worker_create', { index, duringTeardown: this.closing });
        const message = value => this.stage('worker_message', { index, available: value?.available });
        const error = value => {
            const code = value?.code || 'WORKER_ERROR';
            this.metrics.workerErrors.push({ code });
            this.stage('worker_error', { index, code });
        };
        const exit = code => this.stage('worker_exit', { index, code });
        worker.on('message', message); worker.on('error', error); worker.on('exit', exit);
        this.observers.push(() => {
            worker.off('message', message); worker.off('error', error); worker.off('exit', exit);
        });
    }
    track(operation) {
        if (this.closing) throw this.fail('OFFICIAL_KEY_TEST_CANCELLED');
        this.stage('scan_start');
        const promise = Promise.resolve().then(operation);
        this.pending.add(promise);
        // Both branches handle rejection; no detached rejected finally Promise.
        promise.then(() => { this.pending.delete(promise); this.stage('scan_end'); }, error => {
            this.pending.delete(promise); this.stage('scan_error', { code: error?.code || 'SCAN_FAILED' });
        });
        return promise;
    }
    interval(callback, ms) {
        const timer = setInterval(callback, ms);
        this.timers.add(timer);
        return timer;
    }
    stopTimers() { for (const timer of this.timers) clearInterval(timer); this.timers.clear(); }
    assertionsPassed() {
        if (this.closing) throw this.fail('OFFICIAL_KEY_TEST_CANCELLED');
        this.metrics.assertionsPassed = true;
        this.stage('test_end');
    }
    async teardown(removeDatabase) {
        this.closing = true;
        this.stage('teardown_start', { pendingScans: this.pending.size });
        this.stopTimers();
        // Await the API Promise even when it has not constructed its worker yet (stat may be pending).
        await Promise.allSettled([...this.pending]);
        await Promise.all(this.workers.filter(worker => worker.threadId !== -1).map(async worker => {
            this.stage('worker_cancel');
            await worker.terminate();
        }));
        this.metrics.workersReleased = this.workers.every(worker => worker.threadId === -1);
        this.metrics.pendingScans = this.pending.size;
        if (!this.metrics.workersReleased || this.pending.size) throw this.fail('OFFICIAL_KEY_TEST_CLEANUP_INCOMPLETE');
        this.stage('database_remove');
        removeDatabase();
        this.metrics.databaseRemoved = true;
        this.stage('database_removed');
        for (const remove of this.observers) remove();
        this.metrics.validCompletion = Boolean(this.metrics.assertionsPassed && !this.metrics.failureCode);
        this.stage('teardown_end');
    }
}

export function validateScanEvidence(metrics, { runId, pid }) {
    if (metrics.runId !== runId || metrics.pid !== pid) throw new Error('OFFICIAL_KEY_EVIDENCE_OWNER_MISMATCH');
    const phases = metrics.stages.map(stage => stage.phase);
    if (!metrics.validCompletion || !metrics.assertionsPassed || metrics.failureCode
        || !metrics.workersReleased || !metrics.databaseRemoved || metrics.pendingScans !== 0 || phases.at(-1) !== 'teardown_end'
        || !phases.includes('fixture_end') || !phases.includes('scan_end')
        || metrics.fixtureRows !== 200000 || metrics.summaryAvailable !== true
        || metrics.summaryRequestCount !== 200000 || metrics.maxDelayMs >= 100
        || ![metrics.writeMs, metrics.ticks, metrics.maxDelayMs, metrics.fixtureSetupMs, metrics.elapsedMs,
            metrics.heapGrowthBytes].every(Number.isFinite)
        || metrics.writeMs < 0 || metrics.ticks <= 10 || metrics.workerErrors.length
        || !metrics.costVerified || metrics.rowsAfterWrite !== 200001 || metrics.heapGrowthBytes >= 64 * 1024 * 1024
        || metrics.fixtureSetupMs + metrics.elapsedMs >= 30000) throw new Error('OFFICIAL_KEY_EVIDENCE_INCOMPLETE');
    return true;
}
