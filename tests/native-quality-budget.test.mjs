import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeQualityMonitor } from '../src/services/native-quality-monitor.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { QUALITY_TRANSPORT_LIMITS, QUALITY_ACCOUNT_TIMEOUT_MS, QUALITY_CAPACITY_WAIT_MS } from '../src/services/native-quality-policy.js';
import { NativeQualityTransport } from '../src/services/native-quality-transport.js';
import { qualityBadgeState, latestManualRow } from '../static/app/native-quality-monitor.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
function clock() {
    let now = 0, sequence = 0;
    const timers = new Map();
    return { now: () => now,
        setTimeout(fn, ms) { const id = ++sequence; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); },
        advance(ms) { now += ms; for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.fn(); } },
        size: () => timers.size };
}
function harness() {
    const time = clock(), records = [], released = [];
    const store = { assertOwner() {}, preclaim: () => true, claimResult() {}, closeUnsentClaims() {},
        observation: (_id, _slot, _at, result) => records.push(result), renewOwner: () => true, set() {} };
    const identity = { id: 'synthetic-id', uuid: 'synthetic-uuid', config: { concurrencyLimit: 0, nonLunaConcurrencyLimit: 0 } };
    const monitor = new NativeQualityMonitor({ store, clock: time, manager: { coordination: {
        acquireNativeQuality: async () => ({ leaseId: 'synthetic-lease' }), renewNativeQuality: async () => true,
        release: async id => { released.push(id); return true; }
    } }, fleetReady: () => true, score: () => ({ kind: 'matched' }),
    transport: { verify: async () => ({ proxy: { url: 'http://127.0.0.1:9' } }),
        execute: async (_id, _question, _signal, guard, dispatch) => { await guard(); dispatch(); return {}; } } });
    // Algorithm-only unit double. Formal activation is exercised by the existing
    // operator/manual suites in a git-archive fixture with synthetic REVISION.
    monitor.enabled = () => true;
    return { monitor, time, identity, records, released };
}

test('C deadline policy is 300s per account, 60s admission and 90s transport, retaining 16MiB', () => {
    assert.equal(QUALITY_ACCOUNT_TIMEOUT_MS, 300000);
    assert.equal(QUALITY_CAPACITY_WAIT_MS, 60000);
    assert.equal(QUALITY_TRANSPORT_LIMITS.clientTimeoutMs, 90000);
    assert.equal(QUALITY_TRANSPORT_LIMITS.responseByteLimit, 16 * 1024 * 1024);
});

test('C account deadline includes a verification read that never resolves in time', async () => {
    const { monitor, time, identity } = harness();
    const cancel = new AbortController();
    let resume, result, ended = false;
    monitor.transport.verify = () => new Promise(resolve => { resume = resolve; });
    const run = monitor.runIdentity(identity, null, {}, cancel.signal, () => {}).then(value => { ended = true; result = value; });
    await flush(); time.advance(300000); await flush();
    const endedAtDeadline = ended;
    cancel.abort(); resume({ proxy: { url: 'http://127.0.0.1:9' } }); await run;
    assert.equal(endedAtDeadline, true, 'verification must not extend the account deadline');
    assert.equal(result.kind, 'missing'); assert.equal(result.reason, 'ACCOUNT_DEADLINE');
    assert.equal(result.dispatched, 0); assert.equal(time.size(), 0);
});

test('C Redis admission preserves zero as unlimited for total and group business capacity', async () => {
    const coordinator = new RedisLeaseCoordinator({ redis: { evalScript() {} }, epoch: 'synthetic-only', workerId: 'synthetic-control' });
    coordinator.ready = true; coordinator.bootId = 'synthetic-boot';
    coordinator._checkRedisMemoryPressure = async () => {};
    let candidate;
    coordinator._eval = async (_name, _script, args) => { candidate = JSON.parse(args[4])[0]; return '{}'; };
    await coordinator.acquireNativeQuality({ providerType: 'openai-codex-oauth', uuid: 'synthetic', concurrencyLimit: 0, groupConcurrencyLimit: 0 });
    assert.equal(candidate.concurrencyLimit, 0); assert.equal(candidate.groupConcurrencyLimit, 0);
});

test('C each admission waits at most 60s, never sends or consumes another attempt', async () => {
    const { monitor, time, identity, released } = harness();
    let sends = 0;
    let waiting;
    const withdrawn = [];
    monitor.manager.coordination.acquireNativeQuality = async (_c, options) => {
        assert.equal(options.waitMs(), QUALITY_CAPACITY_WAIT_MS);
        waiting = options.waitId;
        return { busy: true };
    };
    monitor.manager.coordination.cancelNativeQualityWait = async (_c, id) => withdrawn.push(id);
    monitor.transport.execute = async () => { sends++; };
    let result;
    const run = monitor.runIdentity(identity, null, {}, new AbortController().signal, () => {}).then(value => { result = value; });
    await flush(); time.advance(59999); await flush(); assert.equal(result, undefined);
    time.advance(1); await run;
    await Promise.all([...monitor.cleanupTasks]);
    assert.ok(waiting);
    assert.deepEqual(withdrawn,[waiting]);
    assert.equal(result.kind, 'capacity'); assert.equal(result.reason, 'CAPACITY_UNAVAILABLE');
    assert.equal(result.dispatched, 0); assert.equal(sends, 0); assert.deepEqual(released, []); assert.equal(time.size(), 0);
});

test('cancelled late busy registration is withdrawn only after it settles, with no send or release', async () => {
    const { monitor, identity, released } = harness();
    const ctl = new AbortController(), withdrawn = [];
    let finish, owner;
    monitor.manager.coordination.acquireNativeQuality = (_c, {waitId}) => {
        owner = waitId;
        return new Promise(resolve => { finish = resolve; });
    };
    monitor.manager.coordination.cancelNativeQualityWait = async (_c, id) => withdrawn.push(id);
    const running = monitor.runIdentity(identity, null, {}, ctl.signal, () => {});
    await flush();
    ctl.abort();
    const result = await running;
    assert.equal(result.dispatched,0);
    assert.ok(owner);
    assert.deepEqual(withdrawn,[]);
    assert.equal(monitor.accountRuns.size,1);
    finish({busy:true});
    await Promise.all([...monitor.cleanupTasks]);
    assert.deepEqual(withdrawn,[owner]);
    assert.deepEqual(released,[]);
    assert.equal(monitor.accountRuns.size,0);
});

test('an invalidated identity withdraws its priority before another question or RPM debit', async () => {
    const {monitor,identity,released}=harness();
    const starts=[], withdrawals=[];
    monitor.manager.coordination.acquireNativeQuality = async (_c, opts) => {
        starts.push(opts.waitId);
        identity.config.nonLunaConcurrencyLimit=1;
        return {busy:true};
    };
    monitor.manager.coordination.cancelNativeQualityWait = async (_c,id) => withdrawals.push(id);
    const result=await monitor.runIdentity(identity,null,{},new AbortController().signal,()=>{});
    await Promise.all([...monitor.cleanupTasks]);
    assert.equal(result.reason,'CAPACITY_DRIFT');
    assert.equal(result.dispatched,0);
    assert.equal(starts.length,1);
    assert.deepEqual(withdrawals,starts);
    assert.deepEqual(released,[]);
});

test('C late Redis grants after cancellation are reclaimed once and retain the account lock until reclaimed', async () => {
    for (const deadline of [false, true]) {
        const { monitor, time, identity, released } = harness();
        const controller = new AbortController();
        let grant;
        monitor.manager.coordination.acquireNativeQuality = () => new Promise(resolve => { grant = resolve; });
        const run = monitor.runIdentity(identity, null, {}, controller.signal, () => {});
        await flush();
        if (deadline) time.advance(300000); else controller.abort();
        const result = await run;
        assert.equal(result.reason, deadline ? 'ACCOUNT_DEADLINE' : 'CANCELLED'); assert.equal(result.dispatched, 0);
        assert.equal(monitor.cleanupTasks.size, 1);
        assert.equal((await monitor.runIdentity(identity, null, {}, new AbortController().signal, () => {})).reason, 'ACCOUNT_BUSY');
        grant({ leaseId: 'late-lease' }); await Promise.all([...monitor.cleanupTasks]);
        assert.deepEqual(released, ['late-lease']); assert.equal(monitor.accountRuns.size, 0); assert.equal(monitor.cleanupTasks.size, 0);
    }
});

test('C deadline includes backoff and does not dispatch a late retry or overwrite its diagnostic', async () => {
    const { monitor, time, identity, released } = harness();
    let sends = 0, backoff = false;
    monitor.transport.execute = async (_id, _question, _signal, guard, dispatch) => {
        await guard(); dispatch(); sends++; time.advance(299999);
        throw Object.assign(new Error('synthetic'), { code: 'TIMEOUT', diagnostic: { transportMs: 11 } });
    };
    monitor.waitForRetry = () => { backoff = true; return new Promise(() => {}); };
    const run = monitor.runIdentity(identity, null, {}, new AbortController().signal, () => {});
    await flush(); assert.equal(backoff, true); time.advance(1);
    const result = await run;
    assert.equal(result.kind, 'missing'); assert.equal(result.reason, 'ACCOUNT_DEADLINE');
    assert.equal(sends, 1); assert.equal(result.dispatched, 1); assert.deepEqual(released, ['synthetic-lease']);
    assert.equal(result.diagnostics[0].reason, 'TIMEOUT'); assert.equal(result.diagnostics[0].transportMs, 11);
});

test('C account deadline aborts an active send and late completion cannot claim success or release early', async () => {
    const { monitor, time, identity, released } = harness();
    let complete, lateDispatch, aborted = false;
    const claims = [];
    monitor.transport.execute = async (_id, _question, signal, guard, dispatch) => {
        await guard(); dispatch(); lateDispatch = dispatch;
        signal.addEventListener('abort', () => { aborted = true; });
        return new Promise(resolve => { complete = resolve; });
    };
    const run = monitor.runIdentity(identity, null, {}, new AbortController().signal, (...args) => claims.push(args));
    await flush(); time.advance(300000); const result = await run;
    assert.equal(result.kind, 'missing'); assert.equal(result.completed, 0); assert.equal(result.dispatched, 1); assert.equal(aborted, true);
    assert.equal(monitor.cleanupTasks.size, 1); assert.deepEqual(released, []);
    assert.throws(lateDispatch, { code: 'ACCOUNT_DEADLINE' });
    complete({ text: 'late-private-output' }); await Promise.all([...monitor.cleanupTasks]);
    assert.deepEqual(released, ['synthetic-lease']); assert.equal(claims.some(row => row[1] === 'complete'), false);
    assert.doesNotMatch(JSON.stringify(result), /late-private-output/);
});

test('C three questions share one monotonic account budget for manual and automatic execution', async () => {
    for (const automatic of [false, true]) {
        const { monitor, time, identity, records } = harness();
        let index = 0, stop;
        monitor.now = () => 0;
        monitor.transport.execute = async (_id, _question, _signal, guard, dispatch) => {
            await guard(); dispatch(); index++;
            if (index < 3) { time.advance(85000); return {}; }
            return new Promise(resolve => { stop = resolve; });
        };
        const run = monitor.runIdentity(identity, automatic ? 0 : null, {}, new AbortController().signal, () => {});
        await flush(); assert.equal(index, 3); time.advance(130000);
        const result = await run;
        assert.equal(result.reason, 'ACCOUNT_DEADLINE'); assert.equal(result.completed, 2); assert.equal(result.dispatched, 3);
        if (automatic) assert.equal(records[0].reason, 'ACCOUNT_DEADLINE'); else assert.equal(records.length, 0);
        stop({}); await Promise.all([...monitor.cleanupTasks]);
    }
});

test('C native transport caps a send at both 90s and the remaining account budget', async () => {
    for (const [remaining, expected] of [[200000, 90000], [13000, 13000]]) {
        const transport = new NativeQualityTransport({ sidecar: { getBaseUrl: () => 'http://127.0.0.1:9' },
            send: async (_url, options) => { assert.equal(options.timeoutMs, expected); throw Object.assign(new Error('synthetic'), { code: 'TRANSPORT_REJECTED' }); } });
        transport.verify = async () => ({ proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false });
        const identity = { credentials: { access_token: 'synthetic-private-value', account_id: 'synthetic' } };
        await assert.rejects(transport.execute(identity, { prompt: 'synthetic' }, new AbortController().signal, async () => {}, () => {},
            { remainingMs: () => remaining }), { code: 'TRANSPORT_REJECTED' });
    }
});

test('C native transport cancellation bounds its own pre-send verification and guard reads', async () => {
    for (const stage of ['verify', 'guard']) {
        let finish, sends = 0;
        const pending = new Promise(resolve => { finish = resolve; });
        const transport = new NativeQualityTransport({ send: async () => { sends++; } });
        const verified = { proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false };
        transport.verify = () => stage === 'verify' ? pending : verified;
        const controller = new AbortController();
        const run = transport.execute({ credentials: { access_token: 'synthetic', account_id: 'synthetic' } }, { prompt: 'synthetic' },
            controller.signal, () => stage === 'guard' ? pending : undefined, () => { sends++; });
        await flush(); controller.abort(); await assert.rejects(run, { code: 'CANCELLED' });
        finish(verified); await flush(); assert.equal(sends, 0);
    }
});

test('C unfinished automatic and manual attempts preserve the last valid badge with its original timestamp', () => {
    const subject = { generation: 'g', segment: 's' };
    const manual = { at: 30, result: { kind: 'matched', completed: 3 } };
    for (const kind of ['missing', 'capacity', 'cancelled', 'error', 'invalid']) {
        const latest = { records: [{ kind: 'matched', at: 20, window: 0, completed: 3 }, { kind, at: 40, window: 1, completed: 0 }],
            history: { state: 'unknown', lastObservation: { kind, at: 40, completed: 0 } } };
        assert.deepEqual(qualityBadgeState({ latest }), { label: '匹配', tone: 'good', source: 'auto', at: 20 });
        assert.equal(qualityBadgeState({ latest, manual }).at, 30);
        assert.equal(qualityBadgeState({ latest, manual, taskRow: { at: 50, result: { kind, completed: 0 } } }).at, 30);
        const good = { uuid: 'u', ...subject, at: 30, result: { kind: 'matched', completed: 3 } };
        const unfinished = { uuid: 'u', ...subject, at: 50, result: { kind, completed: 0 } };
        assert.equal(latestManualRow({ manualJobs: [{ accounts: [unfinished] }, { accounts: [good] }] }, 'u', subject).at, 30);
    }
});
