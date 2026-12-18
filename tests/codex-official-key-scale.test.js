import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { getOfficialKeyTodaySummary } from '../src/plugins/request-audit/api-routes.js';
import { getOfficialKeyTodaySnapshot, setOfficialKeyRequestStore, shutdownOfficialKeyScans } from '../src/services/codex-official-key-scan.js';
jest.mock('node:worker_threads', () => ({ Worker: jest.fn() }));
jest.mock('node:fs/promises', () => ({ ...jest.requireActual('node:fs/promises'), stat: jest.fn(async () => ({ isFile: () => true })) }));
const now = Date.parse('2026-12-10T06:00:00Z');
const data = () => ({ available: true, requestCount: 1, estimatedUsd: 0.001 });
const source = () => ({ dbPath: 'synthetic.sqlite', queryFinalOfficialKeyEvents: jest.fn(() => { throw new Error('main-thread scan forbidden'); }) });
function worker(action) {
    Worker.mockImplementation(() => {
        const thread = new EventEmitter();
        thread.terminate = jest.fn(async () => { thread.emit('exit', 1); return 1; });
        Promise.resolve().then(() => action(thread));
        return thread;
    });
}
afterEach(() => { jest.restoreAllMocks(); Worker.mockReset(); });

test('12 concurrent SQLite callers share one worker/day scan and cache lasts 60 seconds after completion', async () => {
    let clock = now;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    worker(thread => { clock = now + 120000; thread.emit('message', data()); thread.emit('exit', 0); });
    const sqlite = source(), config = { _gptRequestStore: sqlite };
    expect((await Promise.all(Array.from({ length: 12 }, () => getOfficialKeyTodaySummary(config, now))))
        .every(value => value.requestCount === 1)).toBe(true);
    expect(Worker).toHaveBeenCalledTimes(1);
    expect(sqlite.queryFinalOfficialKeyEvents).not.toHaveBeenCalled();
    clock += 59999;
    expect((await getOfficialKeyTodaySummary(config, clock)).window.until).toBe(new Date(now).toISOString());
    expect(Worker).toHaveBeenCalledTimes(1);
    clock = now + 180000;
    await getOfficialKeyTodaySummary(config, clock);
    expect(Worker).toHaveBeenCalledTimes(2);
    await getOfficialKeyTodaySummary(config, now + 86400000);
    expect(Worker).toHaveBeenCalledTimes(3);
});

test('slow failed worker starts its ten-second backoff at completion, not request start', async () => {
    let clock = now;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    worker(thread => { clock += 120000; thread.emit('error', new Error('synthetic failure')); });
    const config = { _gptRequestStore: source() };
    expect((await Promise.all(Array.from({ length: 12 }, () => getOfficialKeyTodaySummary(config, now))))
        .every(value => value.available === false)).toBe(true);
    clock = now + 129999;
    await getOfficialKeyTodaySummary(config, clock);
    expect(Worker).toHaveBeenCalledTimes(1);
    clock = now + 130000;
    await getOfficialKeyTodaySummary(config, clock);
    expect(Worker).toHaveBeenCalledTimes(2);
});

test('without SQLite or with workers unavailable returns unknown without JSONL or synchronous fallback', async () => {
    const jsonl = { forEachEvent: jest.fn(), query: jest.fn() };
    expect(await getOfficialKeyTodaySummary({ _requestAuditStore: jsonl }, now))
        .toMatchObject({ available: false, requestCount: null, estimatedUsd: null });
    expect(jsonl.forEachEvent).not.toHaveBeenCalled();
    expect(jsonl.query).not.toHaveBeenCalled();
    expect(await getOfficialKeyTodaySummary({ _gptRequestStore: source(), REQUEST_AUDIT_ENABLED: false }, now)).toMatchObject({ available: false });
    expect(Worker).not.toHaveBeenCalled();
    Worker.mockImplementation(() => { throw new Error('worker unavailable'); });
    const sqlite = source();
    expect(await getOfficialKeyTodaySummary({ _gptRequestStore: sqlite }, now)).toMatchObject({ available: false });
    expect(sqlite.queryFinalOfficialKeyEvents).not.toHaveBeenCalled();
});

test('cold snapshots return immediately, share the waiting flight, and retain stale values only on scan errors', async () => {
    let clock = now, thread;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    worker(value => { thread = value; });
    const config = { _gptRequestStore: source() };
    const cold = getOfficialKeyTodaySnapshot(config, clock);
    expect(cold).toMatchObject({ available: false, requestCount: null, pending: true, stale: false });
    const waiting = getOfficialKeyTodaySummary(config, clock);
    await new Promise(resolve => setImmediate(resolve));
    expect(Worker).toHaveBeenCalledTimes(1);
    thread.emit('message', data()); thread.emit('exit', 0);
    expect(await waiting).toMatchObject(data());
    expect(getOfficialKeyTodaySnapshot(config, clock)).toMatchObject({ ...data(), pending: false, stale: false });
    clock += 60000;
    expect(getOfficialKeyTodaySnapshot(config, clock)).toMatchObject({ ...data(), pending: true, stale: true });
    const failed = getOfficialKeyTodaySummary(config, clock);
    await new Promise(resolve => setImmediate(resolve));
    thread.emit('error', new Error('synthetic error'));
    expect(await failed).toMatchObject({ available: false });
    expect(getOfficialKeyTodaySnapshot(config, clock)).toMatchObject({ ...data(), pending: false, stale: true });
    clock += 10000;
    const incomplete = getOfficialKeyTodaySummary(config, clock);
    await new Promise(resolve => setImmediate(resolve));
    thread.emit('message', { available: false, requestCount: null, estimatedUsd: null }); thread.emit('exit', 0);
    await incomplete;
    expect(getOfficialKeyTodaySnapshot(config, clock)).toMatchObject({ available: false, requestCount: null, stale: false });
});

test('source changes, audit disable, Shanghai rollover and awaitable shutdown invalidate delayed scans', async () => {
    let thread;
    worker(value => { thread = value; });
    const first = source(), second = source();
    await setOfficialKeyRequestStore(first);
    const initial = getOfficialKeyTodaySnapshot({}, now);
    const waiting = getOfficialKeyTodaySummary({}, now);
    await new Promise(resolve => setImmediate(resolve));
    const old = thread;
    await setOfficialKeyRequestStore(second);
    expect(old.terminate).toHaveBeenCalledTimes(1);
    expect(await waiting).toMatchObject({ available: false });
    expect(getOfficialKeyTodaySnapshot({}, now)).toMatchObject({ available: false, pending: true });
    expect(getOfficialKeyTodaySnapshot({}, now).snapshotKey).not.toBe(initial.snapshotKey);
    await shutdownOfficialKeyScans();
    const count = Worker.mock.calls.length;
    expect(getOfficialKeyTodaySnapshot({}, now)).toMatchObject({ available: false, pending: false });
    await new Promise(resolve => setImmediate(resolve));
    expect(Worker).toHaveBeenCalledTimes(count);
    await setOfficialKeyRequestStore(second);
    const summary = getOfficialKeyTodaySummary({}, now);
    await new Promise(resolve => setImmediate(resolve));
    thread.emit('message', data()); thread.emit('exit', 0); await summary;
    expect(getOfficialKeyTodaySnapshot({ REQUEST_AUDIT_ENABLED: false }, now)).toMatchObject({ available: false, requestCount: null });
    expect(getOfficialKeyTodaySnapshot({}, now)).toMatchObject({ available: false, pending: true });
    expect(getOfficialKeyTodaySnapshot({}, Date.parse('2026-12-10T16:00:00Z'))).toMatchObject({ available: false, requestCount: null });
    await setOfficialKeyRequestStore(null);
});

test('repeated disable awaits actual worker termination even when registration ignored its first Promise', async () => {
    let thread, terminate;
    await setOfficialKeyRequestStore(source());
    worker(value => {
        thread = value;
        thread.terminate.mockImplementation(() => new Promise(resolve => { terminate = () => { thread.emit('exit', 1); resolve(1); }; }));
    });
    getOfficialKeyTodaySnapshot({}, now);
    await new Promise(resolve => setImmediate(resolve));
    const first = setOfficialKeyRequestStore(null);
    let stopped = false;
    const second = setOfficialKeyRequestStore(null).then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(thread.terminate).toHaveBeenCalledTimes(1);
    terminate();
    await Promise.all([first, second]);
    expect(stopped).toBe(true);
});
