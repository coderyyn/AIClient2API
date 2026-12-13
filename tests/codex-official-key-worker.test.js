import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { getOfficialKeyTodaySummary } from '../src/plugins/request-audit/api-routes.js';
import { scanOfficialKeyDatabase } from '../src/services/codex-official-key-scan.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
import { ScanTestLifecycle, setActiveScanLifecycle } from './fixtures/codex-official-key-test-lifecycle.js';

jest.mock('node:worker_threads', () => {
    const actual = jest.requireActual('node:worker_threads');
    return { ...actual, Worker: class extends actual.Worker {
        constructor(...args) {
            super(...args);
            require('./fixtures/codex-official-key-test-lifecycle.js').getActiveScanLifecycle()?.workerCreated(this);
        }
    } };
});
jest.mock('node:fs/promises', () => {
    const actual = jest.requireActual('node:fs/promises');
    return { ...actual, stat: (...args) => {
        const lifecycle = require('./fixtures/codex-official-key-test-lifecycle.js').getActiveScanLifecycle();
        return lifecycle ? lifecycle.observeStat(() => actual.stat(...args)) : actual.stat(...args);
    } };
});

const now = Date.parse('2027-03-01T10:00:00Z');
const event = id => ({ eventId: id, requestId: id, timestamp: new Date(now).toISOString(),
    request: { toProvider: 'openaiResponses-custom', model: 'gpt-6-sol', billingModel: 'gpt-6-sol' },
    usage: { promptTokens: 1000, completionTokens: 100, totalTokens: 1100 } });
let store, directory, threads, lifecycle;
beforeEach(async () => {
    lifecycle = new ScanTestLifecycle({ runId: process.env.OFFICIAL_KEY_RUN_ID });
    setActiveScanLifecycle(lifecycle);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'official-key-worker-'));
    store = await new GptRequestStore({ dbPath: path.join(directory, 'audit.sqlite') }).init();
    threads = lifecycle.workers;
});
afterEach(async () => {
    await lifecycle.teardown(() => {
        store.close();
        fs.rmSync(directory, { recursive: true });
    });
    setActiveScanLifecycle(undefined);
});
class TrackedWorker extends Worker {
    constructor(url, options) { super(url, options); }
}

test('200000-row API scan keeps main-thread timer delay below 100ms and WAL audit writes progressing', async () => {
    lifecycle.started = performance.now();
    lifecycle.enableEvidence();
    lifecycle.stage('fixture_start');
    const fixtureStarted = performance.now();
    expect(store.db.pragma('journal_mode', { simple: true })).toBe('wal');
    const insert = store.db.prepare(`WITH RECURSIVE fixture(i) AS (
        SELECT 0 UNION ALL SELECT i + 1 FROM fixture WHERE i < 199999
    ) INSERT INTO gpt_requests(event_id,request_id,timestamp,provider,payload_json)
        SELECT 'synthetic-' || i, 'synthetic-' || i, ?, ?, ? FROM fixture ORDER BY i`);
    const payload = JSON.stringify(event('synthetic'));
    const timestamp = new Date(now).toISOString();
    store.db.transaction(() => {
        insert.run(timestamp, 'openaiResponses-custom', payload);
    })();
    lifecycle.stage('fixture_insert_end');
    // Controlled failure injection stays inside the original 30s fixture/test budget.
    if (process.env.OFFICIAL_KEY_FIXTURE_STALL_MS) {
        const delay = Number(process.env.OFFICIAL_KEY_FIXTURE_STALL_MS);
        if (delay !== 30500) throw new Error('Only the documented 30500ms fixture injection is allowed');
        lifecycle.stage('fixture_stall_injected', { delayMs: delay });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
    const fixtureSetupMs = performance.now() - fixtureStarted;
    const fixtureRows = store.db.prepare('SELECT COUNT(*) n FROM gpt_requests').get().n;
    Object.assign(lifecycle.metrics, { fixtureRows, fixtureSetupMs });
    lifecycle.stage('fixture_end');
    lifecycle.checkBudget('fixture');
    expect(fixtureRows).toBe(200000);
    const start = performance.now(), heap = process.memoryUsage().heapUsed;
    let last = start, maxDelayMs = 0, ticks = 0, writeMs = null, writeError;
    lifecycle.interval(() => {
        const at = performance.now();
        maxDelayMs = Math.max(maxDelayMs, at - last - 5); last = at; ticks++;
        if (writeMs === null && at - start > 500) {
            try {
                store.append({ ...event('synthetic-live-write'), timestamp: new Date(now + 1).toISOString() });
                writeMs = performance.now() - at;
            } catch (error) { writeError = error; writeMs = -1; lifecycle.stage('write_error', { code: error.code || 'WRITE_FAILED' }); }
        }
    }, 5);
    let summary;
    try { summary = await lifecycle.track(() => getOfficialKeyTodaySummary({ _gptRequestStore: store }, now)); }
    finally { lifecycle.stopTimers(); }
    lifecycle.checkBudget('scan');
    const metrics = { elapsedMs: performance.now() - start, maxDelayMs, ticks, writeMs,
        heapGrowthBytes: process.memoryUsage().heapUsed - heap, fixtureRows, fixtureSetupMs,
        summaryAvailable: summary?.available, summaryRequestCount: summary?.requestCount };
    Object.assign(lifecycle.metrics, metrics);
    lifecycle.stage('scan_metrics');
    // Report a failed/unavailable scan before secondary heartbeat assertions.
    expect(summary).toMatchObject({ available: true, requestCount: 200000, missingCostCount: 0 });
    expect(writeError).toBeUndefined();
    expect(writeMs).not.toBeNull();
    expect(ticks).toBeGreaterThan(10);
    expect(maxDelayMs).toBeLessThan(100);
    expect(metrics.heapGrowthBytes).toBeLessThan(64 * 1024 * 1024);
    expect(summary.estimatedUsd).toBeCloseTo(200000 * estimateUsageCost(event('x').usage, 'gpt-6-sol',
        { at: new Date(now).toISOString(), trackDiagnostics: false }).usd, 6);
    const rowsAfterWrite = store.db.prepare('SELECT COUNT(*) n FROM gpt_requests').get().n;
    expect(rowsAfterWrite).toBe(200001);
    expect(threads).toHaveLength(1);
    expect(threads[0].threadId).toBe(-1);
    expect(store.db.pragma('wal_checkpoint(TRUNCATE)')[0].busy).toBe(0);
    expect(lifecycle.metrics.workerErrors).toEqual([]);
    Object.assign(lifecycle.metrics, { rowsAfterWrite, costVerified: true });
    lifecycle.assertionsPassed();
}, 30000);

test('normal scan exits its thread and releases the read connection', async () => {
    store.append(event('Test-1'));
    expect(await lifecycle.track(() => scanOfficialKeyDatabase(store.dbPath, now, { WorkerClass: TrackedWorker })))
        .toMatchObject({ available: true, requestCount: 1 });
    expect(threads).toHaveLength(1);
    expect(threads[0].threadId).toBe(-1);
    expect(store.db.pragma('wal_checkpoint(TRUNCATE)')[0].busy).toBe(0);
});

test('readonly statistics worker runs without routing or image dependencies', async () => {
    store.append(event('Test-1'));
    class LeanWorker extends TrackedWorker {
        constructor(url, options) {
            super(url, { ...options, execArgv: ['--import',
                new URL('./fixtures/codex-official-key-no-image-imports.mjs', import.meta.url).href] });
        }
    }
    await expect(lifecycle.track(() => scanOfficialKeyDatabase(store.dbPath, now, { WorkerClass: LeanWorker })))
        .resolves.toMatchObject({ available: true, requestCount: 1 });
    expect(threads[0].threadId).toBe(-1);
});

test('worker SQL exception closes the readonly database and exits before rejection', async () => {
    const file = path.join(directory, 'missing-schema.sqlite');
    const writer = new Database(file);
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE synthetic(n INTEGER); INSERT INTO synthetic VALUES (1)');
    try {
        await expect(lifecycle.track(() => scanOfficialKeyDatabase(file, now, { WorkerClass: TrackedWorker }))).rejects.toMatchObject({
            code: 'SQLITE_ERROR', message: expect.stringContaining('no such table')
        });
        expect(threads[0].threadId).toBe(-1);
        expect(writer.pragma('wal_checkpoint(TRUNCATE)')[0].busy).toBe(0);
        writer.exec('INSERT INTO synthetic VALUES (2)');
    } finally { writer.close(); }
});

test('timeout terminates a live readonly connection and releases its WAL snapshot', async () => {
    store.append(event('Test-1'));
    const state = new SharedArrayBuffer(8);
    class StalledWorker extends TrackedWorker {
        constructor(_url, options) {
            super(new URL('./fixtures/codex-official-key-stalled-worker.mjs', import.meta.url), {
                ...options, workerData: { ...options.workerData, state }
            });
        }
    }
    const pending = lifecycle.track(() => scanOfficialKeyDatabase(store.dbPath, now, { WorkerClass: StalledWorker, timeoutMs: 2000 })).catch(error => error);
    for (let i = 0; i < 150 && !Atomics.load(new Int32Array(state), 0); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(Atomics.load(new Int32Array(state), 0)).toBe(1);
    expect(Atomics.load(new Int32Array(state), 1)).toBe(1);
    store.append(event('Test-2'));
    expect(await pending).toMatchObject({ code: 'OFFICIAL_KEY_SCAN_TIMEOUT' });
    expect(threads[0].threadId).toBe(-1);
    expect(store.db.pragma('wal_checkpoint(TRUNCATE)')[0].busy).toBe(0);
});

test('missing files and in-memory stores return unknown without spawning or synchronously scanning', async () => {
    const source = { dbPath: path.join(directory, 'absent.sqlite'), queryFinalOfficialKeyEvents: jest.fn() };
    expect(await lifecycle.track(() => getOfficialKeyTodaySummary({ _gptRequestStore: source }, now))).toMatchObject({ available: false, requestCount: null });
    expect(source.queryFinalOfficialKeyEvents).not.toHaveBeenCalled();
    expect(fs.existsSync(source.dbPath)).toBe(false);
    expect(await lifecycle.track(() => getOfficialKeyTodaySummary({ _gptRequestStore: { dbPath: ':memory:' } }, now))).toMatchObject({ available: false });
});

test('core-owned worker runs under real production security hooks without relaxing plugin restrictions', () => {
    store.append(event('Test-1'));
    const result = spawnSync(process.execPath, [path.join(process.cwd(), 'tests/fixtures/codex-official-key-hardening-probe.mjs'),
        store.dbPath, String(now)], { cwd: process.cwd(), encoding: 'utf8', timeout: 15000 });
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    expect(result.stdout).toContain('core-owned-readonly-worker-ok');
});
