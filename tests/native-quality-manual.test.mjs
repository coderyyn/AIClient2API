import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeQualityMonitor } from '../src/services/native-quality-monitor.js';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { qualityOperator } from '../src/services/native-quality-operator.js';
import { qualityWindow, QUALITY_WINDOW_MS as W } from '../src/services/native-quality-policy.js';
import { QUALITY_MODEL, scoreQualitySamples, loadQualityBank } from '../src/services/native-quality-policy.js';
import { NativeQualityTransport } from '../src/services/native-quality-transport.js';
import { manualRecord } from '../src/services/native-quality-manual.js';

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
    const ready = async () => ({ taskId: (await monitor.manual.preview()).taskId, confirmed: true, uuids: rows.map(row => row.uuid) });
    return { monitor, store, rows, counts, advance, ready, coord };
}

test('single or all accounts: idempotent explicit confirmation, including across an occupied slot and a restarted controller', async t => {
    const { monitor: m, store, ready, counts, advance } = harness(t);
    const preview = await m.manual.preview();
    assert.equal(preview.maxRequests, 6);
    assert.equal(preview.skipped[0].reason, 'AUTH_REQUIRED');
    assert.doesNotMatch(JSON.stringify(preview), /synthetic-private-value/);
    const data = { taskId: preview.taskId, uuids: ['synthetic-0'], confirmed: true };
    assert.throws(() => m.manual.start({ ...data, confirmed: false }), /CONFIRMATION_REQUIRED/);
    assert.throws(() => m.manual.start({ ...data, uuids: ['expired'] }), /SCOPE_CHANGED/);
    assert.throws(() => m.manual.start({ ...data, uuids: ['synthetic-0','synthetic-0'] }), /CONFIRMATION_REQUIRED/);
    assert.equal(counts.calls, 0);
    assert.equal((await m.tick()).outcome, 'next_window');
    const earlier = await ready();
    const job = m.manual.start(data);
    assert.equal(job.maxRequests, 3);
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
    assert.equal(counts.calls,2);
    assert.equal(counts.released,3);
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

for (const scenario of ['valid-filtered', 'constant', 'periodic', 'duplicate']) test(`v3 manual and auto share real parsing, first diagnostics and first-failure stopping: ${scenario}`, async t => {
    const { monitor: m, ready, counts, store, rows, advance } = harness(t, 1);
    rows[0].credentials = { access_token: 'synthetic-only', account_id: 'synthetic-account' };
    m.loadBank = loadQualityBank; m.score = scoreQualitySamples;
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
            result.diagnostics.forEach((row, index) => {
                assert.equal(row.observedCount, [294, 311, 329][index] + 2);
                assert.equal(row.effectiveCount, [294, 311, 329][index]); assert.equal(row.removedCount, 2);
            });
        } else {
            assert.equal(result.kind, 'invalid');
            assert.equal(result.dispatched, scenario === 'duplicate' ? 2 : 1);
            assert.equal(result.diagnostics.length, result.dispatched);
            if (scenario === 'duplicate') assert.equal(result.reason, 'DUPLICATE_OUTPUTS');
            else assert.equal(result.diagnostics[0].detail, scenario === 'constant' ? 'NUMBER_CONSTANT' : 'NUMBER_PERIODIC');
        }
    }
    const expectedCalls = scenario === 'valid-filtered' ? 6 : scenario === 'duplicate' ? 4 : 2;
    assert.equal(counts.calls, expectedCalls); assert.equal(counts.released, expectedCalls);
    const claims = store.db.prepare('SELECT status FROM claims ORDER BY challenge').all().map(r => r.status);
    assert.deepEqual(claims, scenario === 'valid-filtered' ? ['complete', 'complete', 'complete']
        : scenario === 'duplicate' ? ['complete', 'invalid', 'missing'] : ['invalid', 'missing', 'missing']);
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
    assert.equal(store.db.prepare("SELECT count(*) n FROM observations WHERE slot=? AND identity='old-segment'").get(first.slot).n,1);
    assert.equal(m.status().discovery.skipped.length,6);
    // A new window has its own scope; the earlier skip count cannot leak forward.
    m.discover=async()=>({identities:[rows[0]],failures:[],skipped:[]});
    advance(W); await m.tick();
    assert.deepEqual(m.status().latestAuto.counts,{matched:1});
    assert.equal(m.status().latestAuto.skippedCount,0);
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
});
