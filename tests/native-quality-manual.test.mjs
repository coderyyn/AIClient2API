import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { NativeQualityMonitor } from '../src/services/native-quality-monitor.js';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { qualityOperator } from '../src/services/native-quality-operator.js';
import { qualityWindow, QUALITY_WINDOW_MS as W } from '../src/services/native-quality-policy.js';
import { QUALITY_MODEL, scoreQualitySamples, loadQualityBank } from '../src/services/native-quality-policy.js';
import { NativeQualityTransport } from '../src/services/native-quality-transport.js';
import { manualRecord } from '../src/services/native-quality-manual.js';
import { latestManualRow } from '../static/app/native-quality-monitor.js';

const env = { RUNTIME_WORKER_ROLE: 'control', RUNTIME_MULTI_WORKER_ENABLED: 'true', NATIVE_QUALITY_MONITOR_TARGET: os.hostname(),
    NATIVE_QUALITY_MONITOR_RELEASE: '1'.repeat(40), RUNTIME_DEPLOYMENT_EPOCH: 'isolated-manual' };

function harness(t, count = 2) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-manual-'));
    const store = new NativeQualityStore(folder);
    let now = qualityWindow(Date.now()) + 10;
    const rows = Array.from({ length: count }, (_, i) => ({ uuid: 'synthetic-' + i, generation: 'subject-' + i, segment: 's', id: 'id-' + i, accountHash: 'hash-' + i,
        credentials: { access_token: 'synthetic-private-value' }, config: { concurrencyLimit: 1 } }));
    const counts = { leases: 0, released: 0, calls: 0 };
    const coord = {
        async acquireNativeQuality() { return { leaseId: 'l' + ++counts.leases }; },
        async renewNativeQuality() { return true; }, async release() { counts.released++; return true; }
    };
    const monitor = new NativeQualityMonitor({ store, manager: { coordination: coord }, now: () => now, env, fleetReady: () => true,
        loadBank: async () => ({}), score: () => ({ kind: 'matched', prediction: 'gpt-6-sol' }),
        discover: async () => ({ identities: rows, skipped: [{ uuid: 'expired', reason: 'AUTH_REQUIRED' }], conflicts: [], failures: [] }),
        transport: { verify: async () => ({ proxy: { url: 'http://127.0.0.1:9' } }),
            execute: async (id, q, signal, guard, send) => { await guard(); send(); counts.calls++; return { outputTokens: 9 }; } }
    }).start();
    store.set('control', { enabled: true, nonce: monitor.binding.nonce, effectiveFrom: qualityWindow(now) + W });
    t.after(async () => {
        if (store.db.open) {
            clearInterval(monitor.timer);
            if (monitor.running) await monitor.pause();
            store.close();
        }
        fs.rmSync(folder, { recursive: true });
    });
    const advance = ms => {
        while (ms > 0) { const step = Math.min(60000, ms); now += step; ms -= step; assert.equal(store.renewOwner(monitor.token, now), true); }
    };
    const ready = async () => ({ taskId: (await monitor.manual.preview()).taskId, confirmed: true, uuids: rows.map(row => row.uuid), maxRequests: rows.length * 12 });
    return { monitor, store, rows, counts, advance, ready, coord };
}

function monotonicFixture() {
    let now = 0, sequence = 0;
    const timers = new Map();
    return { now: () => now,
        setTimeout(fn, ms) { const id = ++sequence; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout(id) { timers.delete(id); },
        advance(ms) { now += ms; for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.fn(); } } };
}

test('C formal automatic and manual jobs record an account deadline as incomplete, not low confidence', async t => {
    for (const automatic of [false, true]) {
        const { monitor:m, store, advance, ready, counts } = harness(t, 1);
        const time = monotonicFixture(); m.clock = time;
        m.transport.verify = () => new Promise(() => {});
        let running, job;
        if (automatic) { advance(W); running = m.tick(); }
        else { job = await ready(); m.manual.start(job); running = m.running; }
        await new Promise(resolve => setImmediate(resolve)); time.advance(300000); await running;
        const result = automatic ? store.summary(m.now()).identities[0].records[0] : manualRecord(store, job.taskId).accounts[0].result;
        assert.equal(result.kind, 'missing'); assert.equal(result.reason, 'ACCOUNT_DEADLINE');
        assert.equal(result.dispatched, 0); assert.equal(result.completed, 0); assert.equal(counts.leases, 0);
        assert.equal(m.enabled(), true);
        if (automatic) {
            const status = m.status();
            assert.equal(status.latestAuto.selectedCount, 1); assert.equal(status.latestAuto.validCount, 0);
            assert.equal(status.latestAuto.skipReasons.ACCOUNT_DEADLINE, 1); assert.equal(status.latestAuto.skippedCount, 2);
        }
    }
});

test('C late lease reclamation stays nonquiescent in API and operator state and blocks activation until release', async t => {
    const { monitor:m, store, ready, coord } = harness(t, 1);
    let grant;
    coord.acquireNativeQuality = () => new Promise(resolve => { grant = resolve; });
    const job = await ready(); m.manual.start(job);
    await new Promise(resolve => setImmediate(resolve)); m.manual.cancel(job.taskId);
    await new Promise(resolve => setImmediate(resolve));
    const options = { env, now:m.now(), target:os.hostname(), release:env.NATIVE_QUALITY_MONITOR_RELEASE, legacyQuiesced:true };
    assert.equal(m.status().cleanupPending, 1); assert.equal(m.status().quiescent, false);
    assert.equal(qualityOperator(store, 'status', options).quiescent, false);
    assert.throws(() => qualityOperator(store, 'enable', options), /QUIESCENCE_UNPROVEN/);
    const retry = await ready();
    assert.throws(() => m.manual.start(retry), /BUSY/);
    grant({ leaseId: 'late-synthetic' }); await m.running; await Promise.all([...m.cleanupTasks]);
    assert.equal(m.status().cleanupPending, 0); assert.equal(m.status().quiescent, true);
    assert.equal(qualityOperator(store, 'status', options).quiescent, true);
});

test('C cancelled physical workers remain inside the global four-account ceiling until reclaimed', async t => {
    for (const automatic of [false, true]) {
        const { monitor:m, ready, advance, counts } = harness(t, 5);
        const time = monotonicFixture(); m.clock = time;
        const completions = [];
        m.transport.execute = async (identity, _question, _signal, guard, dispatch) => {
            await guard(); dispatch(); counts.calls++;
            if (identity.uuid === 'synthetic-4') return {};
            return new Promise(resolve => completions.push(resolve));
        };
        let running;
        if (automatic) { advance(W); running = m.tick(); }
        else { const job = await ready(); m.manual.start(job); running = m.running; }
        await new Promise(resolve => setImmediate(resolve)); assert.equal(counts.calls, 4);
        time.advance(300000); await new Promise(resolve => setImmediate(resolve));
        assert.equal(counts.calls, 4, 'a fifth account cannot start while four cancelled workers are still active');
        assert.equal(m.cleanupTasks.size, 4);
        for (const complete of completions) complete({});
        await running;
        assert.equal(counts.calls, 7); assert.equal(counts.released, 7); assert.equal(m.cleanupTasks.size, 0);
    }
});

test('single or all accounts: idempotent explicit confirmation, including across an occupied slot and a restarted controller', async t => {
    const { monitor: m, store, ready, counts, advance } = harness(t);
    const preview = await m.manual.preview();
    assert.equal(preview.maxRequests, 24);
    assert.equal(preview.skipped[0].reason, 'AUTH_REQUIRED');
    assert.doesNotMatch(JSON.stringify(preview), /synthetic-private-value/);
    const data = { taskId: preview.taskId, uuids: ['synthetic-0'], confirmed: true, maxRequests: 12 };
    assert.throws(() => m.manual.start({ ...data, confirmed: false }), /CONFIRMATION_REQUIRED/);
    assert.throws(() => m.manual.start({ ...data, uuids: ['expired'] }), /SCOPE_CHANGED/);
    assert.throws(() => m.manual.start({ ...data, uuids: ['synthetic-0','synthetic-0'] }), /CONFIRMATION_REQUIRED/);
    assert.equal(counts.calls, 0);
    assert.equal((await m.tick()).outcome, 'next_window');
    const earlier = await ready();
    const job = m.manual.start(data);
    assert.equal(job.maxRequests, 12);
    assert.equal(m.manual.start(data).id, job.id);
    assert.throws(() => m.manual.start(earlier), /PREVIEW_EXPIRED|BUSY/);
    assert.equal((await m.tick()).outcome, 'overlap_rejected');
    assert.equal(qualityOperator(store, 'status', { env,now:m.now() }).running, true);
    await m.running;
    assert.equal(counts.calls, 3);
    assert.equal(counts.released, 3);
    assert.equal(m.manual.start(data).status, 'finished');
    const record = manualRecord(store,job.id);
    assert.equal(record.accounts[0].result.completed, 3);
    assert.equal(record.accounts[0].result.dispatched, 3);
    assert.doesNotMatch(JSON.stringify(record), /synthetic-private-value|127\\.0|access_token/);
    assert.deepEqual(store.summary(m.now()).identities, []);
    advance(W);
    assert.equal((await m.tick()).outcome, 'finished');
    const auto = JSON.stringify(store.summary(m.now()).identities);
    assert.equal(counts.calls, 9);
    const all = await ready(); m.manual.start(all); await m.running;
    assert.equal(counts.calls, 15);
    assert.equal(JSON.stringify(store.summary(m.now()).identities), auto);
    assert.equal((await m.tick()).outcome, 'window_already_claimed');
    assert.equal(store.db.prepare('SELECT count(*) n FROM claims').get().n, 6);
    assert.equal(store.db.prepare('SELECT count(*) n FROM observations').get().n, 2);
    clearInterval(m.timer); store.releaseOwner(m.token);
    const restarted = new NativeQualityMonitor({ store, env, now:m.now }).start();
    try {
        assert.equal(restarted.manual.start(data).id, job.id);
        assert.equal(restarted.running, null);
        assert.equal(restarted.status().manualJobs.length, 2);
    } finally { await restarted.stop(); }
});

test('the current badge survives 20 unrelated jobs without widening manual history or crossing identity', async t => {
    const { monitor, store, ready, rows, advance } = harness(t);
    const runOne = async () => {
        const ticket = await ready();
        monitor.manual.start({ ...ticket, uuids: [rows[0].uuid], maxRequests: 12 });
        await monitor.running;
        return ticket.taskId;
    };
    const unrelated = prefix => {
        for (let i = 0; i < 20; i++) store.set('manual-job:' + prefix + i, { id: prefix + i, accounts: [] });
    };
    const first = await runOne();
    unrelated('old');
    const subject = { generation: rows[0].generation, segment: rows[0].segment };
    const snapshot = await monitor.currentStatus();
    assert.equal(snapshot.manualJobs.length, 20);
    assert.equal(snapshot.retainedManual.length, 1);
    assert.equal(latestManualRow(snapshot, rows[0].uuid, subject)?.job.id, first);
    assert.doesNotMatch(JSON.stringify(snapshot.retainedManual), /synthetic-private-value|access_token|credentials/);
    assert.equal(latestManualRow(snapshot, rows[0].uuid, { ...subject, segment: 'other' }), undefined);
    advance(1000);
    const next = await runOne();
    unrelated('new');
    assert.equal(latestManualRow(await monitor.currentStatus(), rows[0].uuid, subject)?.job.id, next);
    rows[0].generation = 'another-owner';
    assert.deepEqual((await monitor.currentStatus()).retainedManual, []);
});

test('a corrupted recent manual record does not suppress valid rows or live eligibility', async t => {
    const { monitor, store, rows } = harness(t);
    store.set('manual-job:healthy', { id: 'healthy', accounts: [] });
    store.db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('manual-job:corrupt', '{');
    store.set('manual-job:missing-accounts', { id: 'incomplete' });
    const status = await monitor.currentStatus();
    assert.equal(status.retainedManualUnavailable, true);
    assert.deepEqual(status.manualJobs.map(job => job.id), ['healthy']);
    assert.deepEqual(status.eligibility.eligible.map(row => row.uuid), rows.map(row => row.uuid));
    assert.equal(store.db.prepare('SELECT value FROM settings WHERE key=?').get('manual-job:corrupt').value, '{');
});

test('expired ticket, changed binding and changed eligibility never switch accounts', async t => {
    const { monitor:m, ready, advance, rows, counts, store } = harness(t);
    const expired = await ready();
    advance(180001);
    assert.throws(() => m.manual.start(expired), /PREVIEW_EXPIRED/);
    const current = await ready();
    rows[0].generation = 'new';
    rows.pop();
    m.manual.start(current); await m.running;
    assert.equal(counts.calls, 0);
    assert.ok(manualRecord(store,current.taskId).accounts.every(r => r.status === 'skipped' && r.result.stage === 'not_sent'));
});

test('manual cancellation leaves automatic scheduling enabled and all acquired leases released', async t => {
    const { monitor:m, ready, counts, store } = harness(t, 3);
    store.set('maxParallel', 2);
    const job = await ready();
    m.transport.execute = async (_, q, signal, guard, dispatch) => {
        await guard(); dispatch(); counts.calls++;
        await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true})); signal.throwIfAborted();
    };
    m.manual.start(job);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(counts.calls, 2);
    assert.throws(() => m.manual.cancel('bogus'), /UNKNOWN_TASK/);
    m.manual.cancel(job.taskId); await m.running;
    assert.equal(m.enabled(), true);
    assert.equal(counts.released, 2);
    assert.equal(manualRecord(store,job.taskId).status, 'cancelled');
    assert.equal(manualRecord(store,job.taskId).accounts[2].result.stage, 'not_sent');
    assert.equal(store.get('manualActive'), null);
});

test('a manual job can span a slot and cannot displace an in-progress automatic round', async t => {
    const { monitor:m, ready, advance, counts } = harness(t, 1);
    const job = await ready(); m.manual.start(job);
    advance(W); await m.running;
    assert.equal(counts.calls, 3);
    const next = await ready();
    const automatic = m.tick();
    assert.throws(() => m.manual.start(next), /BUSY/);
    await automatic;
    assert.equal(counts.calls, 6);
});

test('no dispatch, transport failure, incomplete answer and exhausted budget remain distinct', async t => {
    const { monitor:m, ready, counts, store } = harness(t, 1);
    m.waitForRetry = async () => {};
    for (const [code,stage] of [['SIDECAR_REQUIRED','not_sent'],['TRANSPORT_REJECTED','dispatch_failed'],['INVALID_OUTPUT','invalid']]) {
        const job = await ready();
        m.transport.execute = async (_, q, signal, guard, dispatch) => {
            if (stage !== 'not_sent') { dispatch(); counts.calls++; }
            throw Object.assign(new Error('raw-private'), { code });
        };
        m.manual.start(job); await m.running;
        const row = manualRecord(store,job.taskId).accounts[0];
        assert.equal(row.result.stage, stage);
        assert.equal(row.result.reason, code);
        assert.equal(row.claims.filter(s => s==='missing').length,2);
        assert.doesNotMatch(JSON.stringify(row),/raw-private/);
    }
    assert.equal(counts.calls,5);
    assert.equal(counts.released,6);
});

test('later pre-send failure stays not_sent and persists only finite per-question diagnostics', async t => {
    const { monitor: m, ready, counts, store } = harness(t, 1);
    let attempts = 0;
    m.transport.execute = async (_, q, signal, guard, dispatch) => {
        if (++attempts === 2) throw Object.assign(new Error('raw-private-output'), { code: 'CAPACITY_UNAVAILABLE',
            diagnostic: { detail: 'raw-private-output', text: 'raw-private-output', observedCount: -1, transportMs: 3 } });
        await guard(); dispatch(); counts.calls++;
        return { outputTokens: 9, diagnostic: { observedCount: 294, expectedCount: 294, format: 'array', transportMs: 2, text: 'raw-private-output' } };
    };
    const job = await ready(); m.manual.start(job); await m.running;
    const result = manualRecord(store, job.taskId).accounts[0].result;
    assert.equal(result.stage, 'not_sent'); assert.equal(result.dispatched, 1); assert.equal(result.completed, 1);
    assert.equal(result.diagnostics.length, 2); assert.equal(result.diagnostics[0].stage, 'complete');
    assert.equal(result.diagnostics[0].observedCount, 294); assert.equal(result.diagnostics[1].stage, 'not_sent');
    assert.equal(result.diagnostics[1].reason, 'CAPACITY_UNAVAILABLE'); assert.ok(Number.isSafeInteger(result.diagnostics[1].elapsedMs));
    assert.doesNotMatch(JSON.stringify(result), /raw-private-output|"text"/);
    assert.equal(counts.calls, 1); assert.equal(store.db.prepare('SELECT COUNT(*) n FROM observations').get().n, 0);
});

for (const scenario of ['valid-filtered', 'constant', 'periodic', 'duplicate']) test(`v3 manual and automatic retry only the failed output: ${scenario}`, async t => {
    const { monitor: m, ready, counts, store, rows, advance } = harness(t, 1);
    rows[0].credentials = { access_token: 'synthetic-only', account_id: 'synthetic-account' };
    m.loadBank = loadQualityBank; m.score = scoreQualitySamples;
    m.waitForRetry = async () => {};
    const transport = new NativeQualityTransport({ sidecar: { getBaseUrl: () => 'http://127.0.0.1:9' }, send: async (_, { onDispatch }) => {
        onDispatch(); counts.calls++;
        const max = scenario === 'duplicate' ? 2 : scenario === 'valid-filtered' ? 3 : 1;
        const count = scenario === 'duplicate' ? 300 : [294, 311, 329][(counts.calls - 1) % max];
        const values = Array.from({ length: count }, (_, i) => scenario === 'constant' ? 1 : scenario === 'periodic' ? i % 8 + 1 : i % 355 + 1);
        const text = `0 ${values.join(' ')} 999`;
        return `data: ${JSON.stringify({ type: 'response.completed', response: { model: QUALITY_MODEL, status: 'completed',
            output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] } })}\n\n`;
    } });
    transport.verify = async () => ({ proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false });
    m.transport = transport;
    const job = await ready(); m.manual.start(job); await m.running;
    const manual = manualRecord(store, job.taskId).accounts[0].result;
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM observations').get().n, 0);
    advance(W); await m.tick();
    const automatic = store.summary(m.now()).identities[0].records[0];
    for (const result of [manual, automatic]) {
        assert.equal(result.diagnostics[0].observedCount, (scenario === 'duplicate' ? 300 : 294) + 2);
        assert.equal(result.diagnostics[0].effectiveCount, scenario === 'duplicate' ? 300 : 294);
        assert.equal(result.diagnostics[0].removedCount, 2);
        assert.doesNotMatch(JSON.stringify(result), /synthetic-only|synthetic-account|"text"|"numbers"|"normalizedText"/);
        if (scenario === 'valid-filtered') {
            assert.equal(result.completed, 3); assert.equal(result.dispatched, 3);
            assert.ok(['matched', 'mismatch', 'low_confidence'].includes(result.kind));
            assert.equal(result.top3.length, 3);
            assert.deepEqual(result.top3[0], { model: result.prediction, probability: result.probability });
            result.diagnostics.forEach((row, index) => {
                assert.equal(row.observedCount, [294, 311, 329][index] + 2);
                assert.equal(row.effectiveCount, [294, 311, 329][index]); assert.equal(row.removedCount, 2);
            });
        } else {
            assert.equal(result.kind, 'invalid');
            assert.equal(result.dispatched, scenario === 'duplicate' ? 5 : 4);
            assert.equal(result.diagnostics.length, scenario === 'duplicate' ? 2 : 1);
            assert.equal(result.diagnostics.at(-1).attempts, 4);
            if (scenario === 'duplicate') assert.equal(result.reason, 'DUPLICATE_OUTPUTS');
            else assert.equal(result.diagnostics[0].detail, scenario === 'constant' ? 'NUMBER_CONSTANT' : 'NUMBER_PERIODIC');
        }
    }
    const expectedCalls = scenario === 'valid-filtered' ? 6 : scenario === 'duplicate' ? 10 : 8;
    assert.equal(counts.calls, expectedCalls); assert.equal(counts.released, expectedCalls);
    const claims = store.db.prepare('SELECT status FROM claims ORDER BY challenge').all().map(r => r.status);
    assert.deepEqual(claims, scenario === 'valid-filtered' ? ['complete', 'complete', 'complete']
        : scenario === 'duplicate' ? ['complete', 'invalid', 'missing'] : ['invalid', 'missing', 'missing']);
});

test('manual and automatic retry just the oversized question after releasing capacity', async t => {
    const {monitor:m, counts, store, ready, advance} = harness(t, 1);
    const ids = [], waits = [];
    m.waitForRetry = async n => {
        assert.equal(counts.leases, counts.released);
        waits.push(n);
    };
    m.transport.execute = async (id, question, signal, guard, dispatch) => {
        await guard(); dispatch(); ids.push(question.id);
        if (ids.length % 4 === 2) throw Object.assign(new Error('private body'), {code:'RESPONSE_TOO_LARGE'});
        return {outputTokens: 12};
    };
    const cmd = await ready();
    m.manual.start(cmd); await m.running;
    const job = manualRecord(store,cmd.taskId);
    assert.deepEqual(job.accounts[0].attempts, [1,2,1]);
    assert.equal(m.manual.start(cmd).status, 'finished');
    assert.equal(store.summary(m.now()).identities.length, 0);
    advance(W); await m.tick();
    const [a,b,,d] = ids;
    assert.equal(new Set([a,b,d]).size,3);
    assert.deepEqual(ids,[a,b,b,d,a,b,b,d]);
    assert.deepEqual(waits,[1,1]);
    assert.equal(counts.released,8);
    assert.equal((await m.tick()).outcome,'window_already_claimed');
    for (const r of [job.accounts[0].result,store.summary(m.now()).identities[0].records[0]]) {
        assert.equal(r.dispatched,4); assert.equal(r.completed,3); assert.equal(r.kind,'matched');
        assert.deepEqual(r.diagnostics.map(row=>row.attempts),[1,2,1]);
        assert.deepEqual(r.diagnostics[1].retryReasons,['RESPONSE_TOO_LARGE']);
        assert.doesNotMatch(JSON.stringify(r),/private body/);
    }
});

test('retry ceiling is four physical sends per question, including the original', async t => {
    const {monitor:m,ready,counts,store,advance}=harness(t,1);
    const waits=[];
    m.waitForRetry=async n=>{waits.push(n);};
    m.transport.execute=async (_id,_q,_signal,guard,dispatch)=>{
        await guard(); dispatch();
        const code=['TIMEOUT','TRANSPORT_ERROR','INCOMPLETE_WIRE',null][counts.calls++ % 4];
        if(code)throw Object.assign(new Error('private'),{code});
        return {outputTokens:9};
    };
    const cmd=await ready();m.manual.start(cmd);await m.running;
    const job=manualRecord(store,cmd.taskId);
    assert.deepEqual(job.accounts[0].attempts,[4,4,4]);
    assert.equal(job.maxRequests,12);
    advance(W);await m.tick();
    for(const row of [job.accounts[0].result,store.summary(m.now()).identities[0].records[0]]){
        assert.equal(row.dispatched,12);assert.equal(row.completed,3);
        assert.equal(row.kind,'matched');
        assert.deepEqual(row.diagnostics.map(step=>step.attempts),[4,4,4]);
    }
    assert.equal(counts.calls,24);assert.equal(counts.released,24);
    assert.deepEqual(waits,Array(6).fill([1,2,3]).flat());
});

test('cancel during retry backoff releases the lease and prevents a second send', async t => {
    const {monitor:m,ready,counts,store}=harness(t,1);
    let notify;
    const sleeping=new Promise(resolve=>{notify=resolve;});
    const wait=m.waitForRetry.bind(m);
    m.waitForRetry=async (n,signal)=>{notify();await wait(n,signal);};
    m.transport.execute=async (_id,_q,_signal,guard,dispatch)=>{
        await guard();dispatch();counts.calls++;
        throw Object.assign(new Error('synthetic'),{code:'RESPONSE_TOO_LARGE'});
    };
    const cmd=await ready();m.manual.start(cmd);
    await sleeping;
    assert.equal(counts.released,1);
    m.manual.cancel(cmd.taskId);await m.running;
    const job=manualRecord(store,cmd.taskId);
    assert.equal(job.status,'cancelled');
    assert.equal(job.accounts[0].result.dispatched,1);
    assert.equal(counts.calls,1);assert.equal(counts.leases,1);
});

test('an automatic retry cannot cross a slot or survive changed account eligibility', async t => {
    for(const why of ['rollover','AUTH_REQUIRED','QUOTA_EXHAUSTED','IDENTITY_DRIFT']){
        const {monitor:m,counts,store,advance}=harness(t,1);
        m.waitForRetry=async ()=>{
            if(why==='rollover')advance(W);
            else m.transport.verify=async()=>{throw Object.assign(new Error('synthetic'),{code:why});};
        };
        m.transport.execute=async (_id,_q,_signal,guard,dispatch)=>{
            await guard();dispatch();counts.calls++;throw Object.assign(new Error('synthetic'),{code:'TIMEOUT'});
        };
        advance(W);await m.tick();
        assert.equal(counts.calls,1);assert.equal(counts.released,1);
        assert.equal(store.summary(m.now()).reservedUnknown,0);
    }
});

test('failed retry readmission retains only actual send counts reasons and prior failure evidence', async t => {
    for (const automatic of [false, true]) for (const physical of [1, 2]) for (const stop of ['AUTH_REQUIRED', 'CANCELLED', 'capacity']) {
        const { monitor:m, ready, counts, store, advance } = harness(t, 1);
        m.waitForRetry = async n => {
            if (n !== physical) return;
            if (stop === 'capacity') m.manager.coordination.acquireNativeQuality = async () => null;
            else m.transport.verify = async () => { throw Object.assign(new Error('private-readmission'), { code: stop }); };
        };
        m.transport.execute = async (_id, _q, _signal, guard, dispatch) => {
            await guard(); dispatch(); counts.calls++;
            throw Object.assign(new Error('private-upstream'), { code: 'TIMEOUT', diagnostic: { expectedCount: 294, transportMs: 7 } });
        };
        let result;
        if (automatic) { advance(W); await m.tick(); result = store.summary(m.now()).identities[0].records[0]; }
        else { const job = await ready(); m.manual.start(job); await m.running; result = manualRecord(store, job.taskId).accounts[0].result; }
        assert.equal(counts.calls, physical); assert.equal(result.dispatched, physical);
        assert.equal(result.diagnostics[0].attempts, physical);
        assert.equal(result.diagnostics[0].reason, 'TIMEOUT'); assert.equal(result.diagnostics[0].stage, 'dispatch_failed');
        assert.equal(result.diagnostics[0].transportMs, 7);
        assert.deepEqual(result.diagnostics[0].retryReasons || [], Array(physical - 1).fill('TIMEOUT'));
        assert.doesNotMatch(JSON.stringify(result), /private-readmission|private-upstream/);
    }
});

test('automatic and manual HTTP 200 SSE explicit denials never retry or retain messages', async t => {
    for (const automatic of [false, true]) for (const code of ['authentication_error', 'permission_error', 'invalid_api_key', 'rate_limit_exceeded', 'insufficient_quota', 401, 403, 429]) {
        const { monitor:m, ready, counts, store, rows, advance } = harness(t, 1);
        rows[0].credentials.account_id = 'synthetic-account';
        m.waitForRetry = async () => assert.fail('explicit denials cannot retry');
        const transport = new NativeQualityTransport({ sidecar: { getBaseUrl: () => 'http://127.0.0.1:9' }, send: async (_, { onDispatch }) => {
            onDispatch(); counts.calls++;
            return `data: ${JSON.stringify({ type: 'response.failed', response: { model: QUALITY_MODEL, error: { code, message: 'private-denial' } } })}\n\n`;
        } });
        transport.verify = async () => ({ proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false }); m.transport = transport;
        let result;
        if (automatic) { advance(W); await m.tick(); result = store.summary(m.now()).identities[0].records[0]; }
        else { const job = await ready(); m.manual.start(job); await m.running; result = manualRecord(store, job.taskId).accounts[0].result; }
        assert.equal(counts.calls, 1); assert.equal(counts.released, 1); assert.equal(result.dispatched, 1);
        assert.equal(result.reason, 'TRANSPORT_REJECTED'); assert.equal(result.diagnostics[0].attempts, 1);
        assert.deepEqual(result.diagnostics[0].retryReasons || [], []); assert.doesNotMatch(JSON.stringify(result), /private-denial/);
    }
});

test('overlapping lease renewal failure stops following sends even after retry or success was selected', async t => {
    for (const fail of [false, true]) {
        const { monitor:m, ready, counts, coord, store } = harness(t, 1);
        let resolveRenewal, started;
        const pending = new Promise(resolve => { resolveRenewal = resolve; });
        const entered = new Promise(resolve => { started = resolve; });
        let renewals = 0;
        coord.renewNativeQuality = async () => {
            if (++renewals === 2) { started(); return pending; }
            return true;
        };
        m.waitForRetry = async () => assert.fail('failed renewal cannot reach retry backoff');
        m.transport.execute = async (_id, _q, _signal, guard, dispatch) => {
            await guard(); dispatch(); counts.calls++; await entered;
            setImmediate(() => resolveRenewal(false));
            if (fail) throw Object.assign(new Error('synthetic'), { code: 'TIMEOUT' });
            return { outputTokens: 1 };
        };
        const job = await ready(); m.manual.start(job); await m.running;
        assert.equal(counts.calls, 1); assert.equal(counts.released, 1);
        assert.equal(manualRecord(store, job.taskId).status, 'failed_unknown');
        const row = manualRecord(store, job.taskId).accounts[0];
        assert.equal(row.result.dispatched, 1); assert.equal(row.result.completed, fail ? 0 : 1);
        assert.deepEqual(row.claims, [fail ? 'dispatch_failed' : 'complete', 'missing', 'missing']);
        assert.equal(row.result.diagnostics[0].attempts, 1);
    }
});

test('followup automatic and manual damaged SSE structured denials send once without backoff', async t => {
    for (const automatic of [false, true]) for (const code of ['usage_limit_reached', 'invalid_grant', 'account_disabled']) for (const shape of ['complete', 'bad-prefix', 'no-delimiter', 'post-terminal']) {
        const { monitor:m, ready, counts, store, rows, advance } = harness(t, 1);
        rows[0].credentials.account_id = 'synthetic-account';
        m.waitForRetry = async () => assert.fail('denial cannot enter backoff');
        const transport = new NativeQualityTransport({ sidecar: { getBaseUrl: () => 'http://127.0.0.1:9' }, send: async (_, { onDispatch }) => {
            onDispatch(); counts.calls++;
            const denial = `data: ${JSON.stringify({ type: 'response.failed', response: { error: { code, message: 'private-followup-denial' } } })}\n\n`;
            const terminal = `data: ${JSON.stringify({ type: 'response.completed', response: { model: QUALITY_MODEL, status: 'completed', output: [] } })}\n\n`;
            return shape === 'complete' ? denial : shape === 'bad-prefix' ? 'data: {broken}\n\n' + denial : shape === 'no-delimiter' ? denial.trimEnd() : terminal + denial.trimEnd();
        } });
        transport.verify = async () => ({ proxy: { url: 'http://127.0.0.1:9' }, privatePipe: false }); m.transport = transport;
        let result;
        if (automatic) { advance(W); await m.tick(); result = store.summary(m.now()).identities[0].records[0]; }
        else { const job = await ready(); m.manual.start(job); await m.running; result = manualRecord(store, job.taskId).accounts[0].result; }
        assert.equal(counts.calls, 1); assert.equal(counts.released, 1); assert.equal(result.dispatched, 1);
        assert.equal(result.reason, 'TRANSPORT_REJECTED'); assert.equal(result.diagnostics[0].attempts, 1);
        assert.deepEqual(result.diagnostics[0].retryReasons || [], []); assert.doesNotMatch(JSON.stringify(result), /private-followup-denial/);
    }
});

test('followup automatic late failed renewal preserves first success or timeout and closes only later unsent claims', async t => {
    for (const fail of [false, true]) {
        const { monitor:m, counts, coord, store, advance, rows } = harness(t, 2);
        store.set('maxParallel', 1);
        let resolveRenewal, started, renewals = 0;
        const pending = new Promise(resolve => { resolveRenewal = resolve; });
        const entered = new Promise(resolve => { started = resolve; });
        coord.renewNativeQuality = async () => { if (++renewals === 2) { started(); return pending; } return true; };
        m.waitForRetry = async () => assert.fail('failed renewal cannot retry');
        m.transport.execute = async (_id, _q, _signal, guard, dispatch) => {
            await guard(); dispatch(); counts.calls++; await entered;
            setImmediate(() => resolveRenewal(false));
            if (fail) throw Object.assign(new Error('synthetic'), { code: 'TIMEOUT' });
            return { outputTokens: 1 };
        };
        advance(W); assert.equal((await m.tick()).outcome, 'failed_unknown');
        assert.equal(counts.calls, 1); assert.equal(counts.released, 1);
        assert.deepEqual(store.db.prepare('SELECT status FROM claims ORDER BY challenge').all().map(row => row.status), [fail ? 'dispatch_failed' : 'complete', 'missing', 'missing']);
        assert.equal(store.summary(m.now()).reservedUnknown, 0);
        const result = JSON.parse(store.db.prepare('SELECT result FROM observations WHERE identity=?').get(rows[0].id).result);
        assert.equal(result.dispatched, 1); assert.equal(result.completed, fail ? 0 : 1);
        assert.equal(result.diagnostics[0].attempts, 1);
        assert.equal(result.diagnostics[0].stage, fail ? 'dispatch_failed' : 'complete');
        if (fail) assert.equal(result.diagnostics[0].reason, 'TIMEOUT');
        assert.equal((await m.tick()).outcome, 'window_already_claimed'); assert.equal(counts.calls, 1);
    }
});

test('followup account eligibility drift stops just that account while other accounts continue', async t => {
    const { monitor:m, counts, coord, store, advance, rows } = harness(t, 2);
    store.set('maxParallel', 1);
    let resolveRenewal, started, renewals = 0, changed = false;
    const pending = new Promise(resolve => { resolveRenewal = resolve; });
    const entered = new Promise(resolve => { started = resolve; });
    coord.renewNativeQuality = async () => { if (++renewals === 2) { started(); return pending; } return true; };
    m.transport.verify = async id => {
        if (id.id === rows[0].id && changed) throw Object.assign(new Error('synthetic'), { code: 'AUTH_REQUIRED' });
        return { proxy: { url: 'http://127.0.0.1:9' } };
    };
    m.transport.execute = async (id, _q, _signal, guard, dispatch) => {
        await guard(); dispatch(); counts.calls++;
        if (id.id === rows[0].id) { await entered; setImmediate(() => { changed = true; resolveRenewal(true); }); }
        return { outputTokens: 1 };
    };
    advance(W); assert.equal((await m.tick()).outcome, 'finished');
    assert.equal(counts.calls, 4); assert.equal(counts.released, 4); assert.equal(store.summary(m.now()).reservedUnknown, 0);
    const first = JSON.parse(store.db.prepare('SELECT result FROM observations WHERE identity=?').get(rows[0].id).result);
    assert.equal(first.reason, 'AUTH_REQUIRED'); assert.equal(first.dispatched, 1); assert.equal(first.completed, 1);
    assert.deepEqual(store.db.prepare('SELECT status FROM claims WHERE identity=? ORDER BY challenge').all(rows[0].id).map(row => row.status), ['complete', 'missing', 'missing']);
});

test('four independent accounts can progress while each account stays serial', async t => {
    const {monitor:m,ready,store,counts}=harness(t,6);
    assert.equal(m.status().maxParallel,4);
    let peak=0;
    const active=new Set();
    m.transport.execute=async (id,_q,_signal,guard,dispatch)=>{
        await guard();dispatch();counts.calls++;
        assert.equal(active.has(id.uuid),false);
        active.add(id.uuid);peak=Math.max(peak,active.size);
        await new Promise(resolve=>setImmediate(resolve));
        active.delete(id.uuid);
        return {outputTokens:1};
    };
    m.manual.start(await ready());await m.running;
    assert.equal(peak,4);assert.equal(counts.calls,18);assert.equal(counts.released,18);
});

test('a lost manual lease acknowledgement blocks further admission and never authorizes a replay', async t => {
    const { monitor:m, ready, coord, counts, store } = harness(t,1);
    coord.release=async()=>false;
    const job = await ready();
    m.manual.start(job); await m.running;
    assert.equal(counts.calls,1);
    assert.equal(m.enabled(),false);
    assert.equal(manualRecord(store,job.taskId).status,'failed_unknown');
    assert.equal(m.manual.start(job).status,'failed_unknown');
    assert.equal(m.status().quiescent,false);
    assert.equal(store.get('releaseUncertain'),true);
});

test('a retryable error cannot retry if its lease release was not acknowledged', async t => {
    const {monitor:m,ready,counts,coord}=harness(t,1);
    m.waitForRetry=async()=>assert.fail('must stop before backoff');
    coord.release=async()=>false;
    m.transport.execute=async (_id,_q,_signal,guard,dispatch)=>{
        await guard();dispatch();counts.calls++;
        throw Object.assign(new Error('synthetic'),{code:'RESPONSE_TOO_LARGE'});
    };
    m.manual.start(await ready());await m.running;
    assert.equal(counts.calls,1);
    assert.equal(m.enabled(),false);
    assert.equal(m.status().releaseUncertain,true);
});

test('pause, CLI reactivation and a competing start invalidate suspended previews', async t => {
    const { monitor:m, ready, store } = harness(t,1);
    const pending = [];
    const discover = m.discover;
    const suspend = () => { m.discover = () => new Promise(resolve => pending.push(resolve)); return m.manual.preview(); };
    const options = { env, now:m.now(), target:os.hostname(), release:env.NATIVE_QUALITY_MONITOR_RELEASE, legacyQuiesced:true };
    const stale = await ready();
    const paused = suspend();
    await m.pause();
    qualityOperator(store,'enable',options);
    pending.shift()(await discover());
    await assert.rejects(paused,/PREVIEW_EXPIRED/);
    assert.throws(() => m.manual.start(stale),/PREVIEW_EXPIRED/);
    m.discover = discover;
    const accepted = await ready();
    const competing = suspend();
    m.discover = discover;
    m.manual.start(accepted);
    pending.shift()(await discover());
    await assert.rejects(competing,/PREVIEW_EXPIRED|BUSY/);
    await m.running;
});

test('a second challenge denied before dispatch preserves the first physical send', async t => {
    const {monitor:m, ready, counts, store} = harness(t,1);
    m.transport.execute = async (_id,_q,_signal,guard,dispatch) => {
        await guard();
        if (counts.calls) throw Object.assign(new Error('private'),{code:'SIDECAR_REQUIRED'});
        dispatch(); counts.calls++; return {outputTokens:9};
    };
    const job = await ready(); m.manual.start(job); await m.running;
    const result = manualRecord(store,job.taskId).accounts[0].result;
    assert.equal(result.dispatched,1);
    assert.equal(result.completed,1);
    assert.equal(result.stage,'not_sent');
});

test('manual claim rechecks confirmation under the database writer lock', async t => {
    const {monitor:m, ready, store, counts}=harness(t,1);
    const job=await ready(), assertOwner=store.assertOwner;
    store.assertOwner=function(...args){
        assertOwner.apply(this,args);
        this.set('manualConfirmation','newer-cli-activation');
    };
    assert.throws(()=>m.manual.start(job),/PREVIEW_EXPIRED/);
    store.assertOwner=assertOwner;
    assert.equal(manualRecord(store,job.taskId),null);
    assert.equal(counts.calls,0);
});

test('restart seals a suspended dispatched manual task unknown and fences the old sender', async t => {
    const {monitor:m, ready, counts, store} = harness(t,1);
    let release;
    m.transport.execute = async (_id,_q,_signal,guard,dispatch) => {
        await new Promise(resolve => {release=resolve;});
        await guard(); dispatch(); counts.calls++; return {outputTokens:9};
    };
    const job = await ready(); m.manual.start(job);
    await new Promise(resolve => setImmediate(resolve));
    clearInterval(m.timer); store.releaseOwner(m.token);
    const restarted = new NativeQualityMonitor({store,env,now:m.now}).start();
    assert.equal(manualRecord(store,job.taskId).status,'abandoned_unknown');
    assert.equal(manualRecord(store,job.taskId).accounts[0].result.stage,'not_sent');
    release(); await m.running;
    assert.equal(counts.calls,0);
    assert.equal(manualRecord(store,job.taskId).status,'abandoned_unknown');
    assert.equal(restarted.manual.start(job).status,'abandoned_unknown');
    clearInterval(restarted.timer); store.releaseOwner(restarted.token);
});

test('restart preserves a physical dispatch as unknown and never replays the old confirmation', async t => {
    const {monitor:m, ready, counts, store} = harness(t,1);
    let release;
    m.transport.execute = async (_id,_q,_signal,guard,dispatch) => {
        await guard(); dispatch(); counts.calls++;
        await new Promise(resolve => {release=resolve;});
        return {outputTokens:9};
    };
    const job = await ready(); m.manual.start(job);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(counts.calls,1);
    clearInterval(m.timer); store.releaseOwner(m.token);
    const restarted = new NativeQualityMonitor({store,env,now:m.now}).start();
    const recovered = manualRecord(store,job.taskId);
    assert.equal(recovered.status,'abandoned_unknown');
    assert.equal(recovered.accounts[0].result.stage,'unknown');
    assert.equal(recovered.accounts[0].result.dispatched,1);
    release(); await m.running;
    assert.equal(counts.calls,1);
    assert.deepEqual(manualRecord(store,job.taskId),recovered);
    assert.equal(restarted.manual.start(job).status,'abandoned_unknown');
    assert.equal(counts.calls,1);
    clearInterval(restarted.timer); store.releaseOwner(restarted.token);
});

test('a guard suspended after renewal rechecks ownership before allowing dispatch', async t => {
    const {monitor:m,ready,counts,store} = harness(t,1);
    let release, verified=0;
    m.transport.verify = async () => {
        if (++verified===2) await new Promise(resolve => {release=resolve;});
        return {proxy:{url:'http://127.0.0.1:9'}};
    };
    const job=await ready(); m.manual.start(job);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(verified,2);
    clearInterval(m.timer); store.releaseOwner(m.token);
    const restarted=new NativeQualityMonitor({store,env,now:m.now}).start();
    // Even a cached positive capability check cannot substitute for ownership.
    m.enabled=()=>true;
    release(); await m.running;
    assert.equal(counts.calls,0);
    assert.equal(manualRecord(store,job.taskId).status,'abandoned_unknown');
    clearInterval(restarted.timer); store.releaseOwner(restarted.token);
});

test('cancel invalidates previews already waiting on discovery without disabling automation', async t => {
    const {monitor:m,ready,store} = harness(t,1);
    let stop, resumePreview;
    m.transport.execute=async(_id,_q,signal,guard,dispatch)=>{
        await guard(); dispatch();
        await new Promise(resolve=>{stop=resolve;signal.addEventListener('abort',resolve,{once:true});});
        signal.throwIfAborted(); return {outputTokens:9};
    };
    const job=await ready(); m.manual.start(job);
    await new Promise(resolve=>setImmediate(resolve));
    const discover=m.discover;
    m.discover=()=>new Promise(resolve=>{resumePreview=resolve;});
    const pending=m.manual.preview();
    m.manual.cancel(job.taskId);
    resumePreview(await discover());
    await assert.rejects(pending,/PREVIEW_EXPIRED/);
    stop(); await m.running;
    assert.equal(m.enabled(),true);
    assert.equal(manualRecord(store,job.taskId).accounts[0].result.dispatched,1);
    assert.equal(manualRecord(store,job.taskId).accounts[0].result.stage,'dispatch_failed');
});

test('automatic headline excludes historical segments and deduplicates only this round eligibility skips', async t => {
    const {monitor:m,store,rows,advance}=harness(t,6);
    store.register({id:'old-segment',uuid:rows[0].uuid,accountHash:'old',generation:'old',segment:'old'},m.now());
    m.discover=async()=>({identities:rows,failures:[],skipped:[
        {uuid:'quota-unknown',reason:'QUOTA_UNKNOWN'},{uuid:'quota-unknown',reason:'AUTH_REQUIRED'},
        {uuid:'sol-denied',reason:'SOL_DISABLED'},{uuid:'archived',reason:'DISABLED'},{uuid:'disabled',reason:'DISABLED'},
        {uuid:rows[0].uuid,reason:'AUTH_REQUIRED'}
    ]});
    const kinds=['matched','capacity','cancelled','missing','error'];
    m.runIdentity=async(id,slot)=>{
        const kind=kinds[rows.indexOf(id)];
        if(kind) store.observation(id.id,slot,m.now(),{kind,...(kind==='error'?{stage:'not_sent'}:{})});
    };
    advance(W); await m.tick();
    const first=m.status().latestAuto;
    assert.deepEqual(first.counts,{matched:1,error:1});
    assert.equal(first.skippedCount,6); // 2 ineligible UUIDs + 3 explicit skips + 1 uncompleted selected identity.
    assert.deepEqual(first.skipReasons,{AUTH_REQUIRED:1,SOL_DISABLED:1,capacity:1,cancelled:1,missing:1,UNCOMPLETED:1});
    assert.equal(first.selectedCount,6); assert.equal(first.validCount,1);
    assert.equal(store.db.prepare("SELECT count(*) n FROM observations WHERE slot=? AND identity='old-segment'").get(first.slot).n,1);
    assert.equal(m.status().discovery.skipped.length,6);
    // A new window has its own scope; the earlier skip count cannot leak forward.
    m.discover=async()=>({identities:[rows[0]],failures:[],skipped:[]});
    advance(W); await m.tick();
    assert.deepEqual(m.status().latestAuto.counts,{matched:1});
    assert.equal(m.status().latestAuto.skippedCount,0);
    assert.deepEqual(m.status().latestAuto.skipReasons,{});
});

test('legacy automatic errors remain visible without inventing historical skip counts', async t => {
    const {monitor:m,store}=harness(t,0), slot=qualityWindow(m.now());
    assert.equal(store.claimWindow(slot,m.token,m.now()),true);
    for(let i=0;i<6;i++) store.observation('legacy-'+i,slot,m.now(),{kind:'error'});
    store.finishWindow(slot,m.token);
    const latest=m.status().latestAuto;
    assert.deepEqual(latest.counts,{error:6});
    assert.equal(Object.hasOwn(latest,'skippedCount'),false);
});

test('an undiscovered new window cannot inherit historical results or invent zero eligibility skips', async t => {
    const {monitor:m,store,advance}=harness(t,0);
    store.register({id:'historical',uuid:'old',accountHash:'old',generation:'old',segment:'old'},m.now());
    m.loadBank=async()=>{throw new Error('synthetic-bank-unavailable');};
    advance(W); assert.equal((await m.tick()).outcome,'failed_unknown');
    assert.deepEqual(m.status().latestAuto.counts,{});
    assert.equal(Object.hasOwn(m.status().latestAuto,'skippedCount'),false);
    assert.equal(m.status().latestAuto.selectedCount,null);
});


test('disconnect after structured denial is terminal for automatic and manual HTTP attempts', async t => {
    for (const automatic of [false, true]) for (const code of ['invalid_grant', 'insufficient_quota', 'permission_denied', 'server_error']) {
        const { monitor:m, ready, counts, store, rows, advance } = harness(t, 1);
        const server = http.createServer((req, res) => {
            req.resume(); counts.calls++;
            res.writeHead(200, { 'X-Aiclient-Quality-Transport': 'once-v1' });
            const data = `data: ${JSON.stringify({ type:'response.failed', response:{error:{code, message:'private-disconnect'}} })}\n\n`;
            res.write(data.slice(0, 21), () => setImmediate(() => res.write(data.slice(21), () => setImmediate(() => res.destroy()))));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            rows[0].credentials.account_id = 'synthetic-account';
            let backoffs = 0;
            m.waitForRetry = async () => { backoffs++; };
            const transport = new NativeQualityTransport({sidecar:{getBaseUrl:()=>`http://127.0.0.1:${server.address().port}`}});
            transport.verify = async () => ({proxy:{url:'http://127.0.0.1:9'}, privatePipe:false}); m.transport = transport;
            let result;
            if (automatic) { advance(W); await m.tick(); result=store.summary(m.now()).identities[0].records[0]; }
            else { const job=await ready(); m.manual.start(job); await m.running; result=manualRecord(store,job.taskId).accounts[0].result; }
            const transient = code === 'server_error';
            assert.equal(counts.calls, transient ? 4 : 1); assert.equal(backoffs, transient ? 3 : 0);
            assert.equal(counts.released, counts.calls); assert.equal(result.dispatched, counts.calls);
            assert.equal(result.reason, transient ? 'TRANSPORT_ERROR' : 'TRANSPORT_REJECTED');
            assert.doesNotMatch(JSON.stringify(result), /private-disconnect/);
        } finally { await new Promise(resolve => server.close(resolve)); }
    }
});

test('renewal identity credential and proxy verification failures stay account-local in automatic and manual runs', async t => {
    for (const automatic of [false, true]) for (const code of ['IDENTITY_UNPROVEN', 'CREDENTIAL_UNAVAILABLE', 'PROXY_GEO_UNVERIFIED']) {
        const {monitor:m, ready, counts, store, rows, advance} = harness(t, 2);
        store.set('maxParallel', 1);
        let changed = false;
        m.waitForRetry = async () => assert.fail('eligibility failure cannot retry');
        m.transport.verify = async id => {
            if (id.id === rows[0].id && changed) throw Object.assign(new Error('private-eligibility'),{code});
            return {proxy:{url:'http://127.0.0.1:9'}};
        };
        m.transport.execute = async (id, _q, signal, guard, dispatch) => {
            await guard(); dispatch(); counts.calls++;
            if (id.id === rows[0].id) {
                changed = true;
                await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
                throw Object.assign(new Error('synthetic abort'),{code:'CANCELLED'});
            }
            return {outputTokens:1};
        };
        let first;
        if (automatic) {
            advance(W); assert.equal((await m.tick()).outcome,'finished');
            first=JSON.parse(store.db.prepare('SELECT result FROM observations WHERE identity=?').get(rows[0].id).result);
            assert.deepEqual(store.db.prepare('SELECT status FROM claims WHERE identity=? ORDER BY challenge').all(rows[0].id).map(row=>row.status),['dispatch_failed','missing','missing']);
        } else {
            const job=await ready(); m.manual.start(job); await m.running;
            const record=manualRecord(store,job.taskId); first=record.accounts.find(a=>a.uuid===rows[0].uuid).result;
            assert.equal(record.status,'finished');
        }
        assert.equal(counts.calls,4); assert.equal(counts.released,4);
        assert.equal(first.reason,code); assert.equal(first.dispatched,1); assert.equal(first.completed,0);
        assert.equal(m.enabled(),true); assert.doesNotMatch(JSON.stringify(first),/private-eligibility/);
    }
});
