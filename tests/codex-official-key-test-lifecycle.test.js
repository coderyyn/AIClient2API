import { EventEmitter } from 'node:events';
import { ScanTestLifecycle, validateScanEvidence } from './fixtures/codex-official-key-test-lifecycle.js';

test('expired synchronous fixture records its budget and prevents scan startup', () => {
    let time = 0;
    const lifecycle = new ScanTestLifecycle({ clock: () => time });
    time = 30000;
    expect(() => { lifecycle.checkBudget('fixture'); lifecycle.track(() => Promise.resolve()); })
        .toThrow('OFFICIAL_KEY_TEST_FIXTURE_TIMEOUT');
    expect(lifecycle.metrics.stages.map(stage => stage.phase)).not.toContain('scan_start');
    expect(lifecycle.metrics.stages.find(stage => stage.phase === 'fixture_budget').remainingMs).toBe(0);
});

test('teardown waits for pending pre-worker scan, stops timers and observes exit before deleting', async () => {
    const lifecycle = new ScanTestLifecycle();
    let releaseStat, releaseScan, removed = false;
    const stat = new Promise(resolve => { releaseStat = resolve; });
    const scan = new Promise(resolve => { releaseScan = resolve; });
    const pending = lifecycle.track(async () => {
        await lifecycle.observeStat(() => stat);
        const worker = new EventEmitter();
        worker.threadId = 7;
        lifecycle.workerCreated(worker);
        await scan;
        worker.emit('message', { available: true });
        worker.threadId = -1;
        worker.emit('exit', 0);
    });
    lifecycle.interval(() => { throw new Error('timer survived teardown'); }, 1);
    const cleanup = lifecycle.teardown(() => { removed = true; });
    await Promise.resolve();
    expect(removed).toBe(false);
    expect(lifecycle.timers.size).toBe(0);
    releaseStat({});
    await new Promise(resolve => setImmediate(resolve));
    expect(lifecycle.workers).toHaveLength(1);
    expect(removed).toBe(false);
    releaseScan();
    await pending; await cleanup;
    expect(removed).toBe(true);
    expect(lifecycle.metrics.workersReleased).toBe(true);
    expect(lifecycle.metrics.validCompletion).toBe(false);
    expect(() => lifecycle.assertionsPassed()).toThrow('OFFICIAL_KEY_TEST_CANCELLED');
    const phases = lifecycle.metrics.stages.map(stage => stage.phase);
    expect(phases.indexOf('database_remove')).toBeGreaterThan(phases.indexOf('worker_exit'));
});

test('pending scan rejection is captured with only its code before cleanup', async () => {
    const lifecycle = new ScanTestLifecycle();
    lifecycle.track(() => { throw Object.assign(new Error('private content'), { code: 'SYNTHETIC_SCAN_FAILURE' }); });
    await lifecycle.teardown(() => {});
    expect(lifecycle.metrics.stages).toContainEqual(expect.objectContaining({ phase: 'scan_error', code: 'SYNTHETIC_SCAN_FAILURE' }));
    expect(JSON.stringify(lifecycle.metrics)).not.toContain('private content');
});

test('evidence consumer rejects wrong owner, late/incomplete results and null write metrics', () => {
    const valid = { runId: 'synthetic-run', pid: 123, validCompletion: true, assertionsPassed: true,
        workersReleased: true, databaseRemoved: true, pendingScans: 0,
        stages: ['fixture_end', 'scan_end', 'teardown_end'].map(phase => ({ phase })),
        fixtureRows: 200000, summaryAvailable: true, summaryRequestCount: 200000, maxDelayMs: 1,
        writeMs: 1, ticks: 20, workerErrors: [], costVerified: true, rowsAfterWrite: 200001,
        heapGrowthBytes: 1, fixtureSetupMs: 1000, elapsedMs: 1000 };
    const owner = { runId: 'synthetic-run', pid: 123 };
    expect(validateScanEvidence(valid, owner)).toBe(true);
    for (const change of [{ runId: 'stale' }, { pid: 124 }, { validCompletion: false },
        { pendingScans: 1 }, { workersReleased: false }, { summaryAvailable: false },
        { writeMs: null }, { failureCode: 'LATE_FAILURE' }, { maxDelayMs: 100 }]) {
        expect(() => validateScanEvidence({ ...valid, ...change }, owner)).toThrow();
    }
});
