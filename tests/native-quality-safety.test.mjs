import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeQualityMonitor, validateQualityFleetWatermarks } from '../src/services/native-quality-monitor.js';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { qualityWindow, QUALITY_WINDOW_MS } from '../src/services/native-quality-policy.js';
test('parallel preclaim failure cancels peers and cannot finish or clear running before every peer settles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-safety-')), store = new NativeQualityStore(dir), now = Date.now();
    const slot = qualityWindow(now), token = 'synthetic-owner'; store.bindOwner(token, now); store.set('control', { effectiveFrom: slot });
    let release, active = 0, aborted = false, returned = false;
    const barrier = new Promise(resolve => { release = resolve; });
    const monitor = Object.assign(Object.create(NativeQualityMonitor.prototype), { store, token, now: () => now, enabled: () => true, fleetReady: () => true,
        maxParallel: 2, loadBank: async () => ({}), discover: async () => ({ identities: ['a','b'].map(id => ({ id, uuid: id, accountHash: id, generation: id, segment: id })), failures: [] }),
        runIdentity: async (identity, _slot, _bank, signal) => {
            if (identity.id === 'b') throw new Error('synthetic preclaim failure');
            active++; signal.addEventListener('abort', () => { aborted = true; }); await barrier; active--;
        } });
    try {
        const running = monitor.tick().then(result => { returned = true; return result; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(aborted, true); assert.equal(active, 1); assert.equal(returned, false); assert.ok(monitor.running);
        assert.equal(store.db.prepare('SELECT status FROM windows').get().status, 'running');
        release(); assert.equal((await running).outcome, 'failed_unknown'); assert.equal(active, 0); assert.equal(monitor.running, null);
        assert.equal(store.db.prepare('SELECT status FROM windows').get().status, 'failed_unknown');
    } finally { release?.(); store.close(); fs.rmSync(dir, { recursive: true }); }
});
test('invalid/missing attempt evidence never claims complete zero and conflicting duplicate is retained as unknown', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-evidence-')), store = new NativeQualityStore(dir), now = Date.now();
    store.register({ id: 'identity', uuid: 'provider', accountHash: 'hash', generation: 'generation', segment: 'segment' }, now);
    const monitor = Object.assign(Object.create(NativeQualityMonitor.prototype), { store, now: () => now });
    const attempt = { attemptId: 'attempt', providerType: 'openai-codex-oauth', providerUuid: 'provider', qualityGeneration: 'generation', qualitySegment: 'segment',
        status: 'success', outboundModel: 'gpt-6-sol', completedAt: new Date(now - 1).toISOString(), qualityUsage: { input: 5, output: 7, cached: 1 } };
    const message = item => ({ eventId: `event-${Math.random()}`, hookName: 'onRequestCompleted', sourceWorkerId: 'execution-1', createdAt: new Date(now).toISOString(),
        args: [{ requestAttempts: [item], qualityBusinessStamp: { workerId: 'execution-1', boot: 'boot', sequence: 1, startedAt: now - 100, at: now } }] });
    try {
        for (const mutate of [a => { delete a.attemptId; }, a => { a.completedAt = 'invalid'; }, a => { a.qualityGeneration = 'unknown'; },
            a => { a.qualityUsage.output = -1; }, a => { a.qualityUsage.input = 0.5; }]) {
            const item = structuredClone(attempt); mutate(item); monitor.observeRuntimeMessage(message(item));
            assert.equal(store.get('lastUnsequencedBusinessAt'), now); assert.equal(store.db.prepare('SELECT COUNT(*) n FROM business').get().n, 0);
        }
        monitor.observeRuntimeMessage(message(attempt)); monitor.observeRuntimeMessage(message(attempt));
        assert.equal(store.db.prepare('SELECT COUNT(*) n FROM business').get().n, 1);
        monitor.observeRuntimeMessage(message({ ...attempt, qualityUsage: { input: 5, output: 8, cached: 1 } }));
        assert.equal(store.get('businessInputFailure').reason, 'CONFLICTING_ATTEMPT');
    } finally { store.close(); fs.rmSync(dir, { recursive: true }); }
});
test('caller rejects missing, future and mismatched fleet watermark collections before storage', () => {
    const now = Date.now(), epoch = 'synthetic';
    const fleet = { expectedWorkers: 3, readyWorkers: ['execution-1','execution-2','execution-3'], safety: { ready: true, epoch, sampledAt: now,
        rows: [1,2,3].map(n => ({ id: `execution-${n}`, role: 'execution' })) }, sources: [1,2,3].map(n => ({ workerId: `execution-${n}`, boot: `boot-${n}`,
        at: now, startedAt: now - QUALITY_WINDOW_MS, sequence: 0, pending: 0, inFlight: 0, pendingHooks: 0, spooled: 0, dropped: 0, pendingEvicted: 0, pendingExpired: 0 })) };
    assert.equal(validateQualityFleetWatermarks(fleet, { epoch, now }), true);
    for (const mutate of [f => f.sources.pop(), f => { f.sources[2].at = now + 2000; }, f => { f.safety.epoch = 'old'; },
        f => { delete f.sources[0].pending; }, f => { f.sources[2] = f.sources[0]; }, f => { f.safety.ready = false; }]) {
        const value = structuredClone(fleet); mutate(value); assert.equal(validateQualityFleetWatermarks(value, { epoch, now }), false);
    }
});
test('an unconfirmed lease release stops the round and future admission, retains all three reservations and fails close', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-release-')), store = new NativeQualityStore(dir);
    const slot = qualityWindow(Date.now()), now = slot + QUALITY_WINDOW_MS;
    const env = { RUNTIME_WORKER_ROLE: 'control', RUNTIME_MULTI_WORKER_ENABLED: 'true', NATIVE_QUALITY_MONITOR_TARGET: os.hostname(),
        NATIVE_QUALITY_MONITOR_RELEASE: '1'.repeat(40), RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-release' };
    let sends = 0;
    const identity = { id: 'identity', uuid: 'provider', accountHash: 'hash', generation: 'generation', segment: 'segment', config: { concurrencyLimit: 1 } };
    const monitor = new NativeQualityMonitor({ store, env, now: () => now, fleetReady: () => true,
        manager: { coordination: { acquireNativeQuality: async () => ({ leaseId: 'lease' }), renewNativeQuality: async () => true, release: async () => false } },
        discover: async () => ({ identities: [identity], failures: [] }), loadBank: async () => ({}), score: () => ({ kind: 'matched' }),
        transport: { verify: async () => ({ proxy: { url: 'http://127.0.0.1:9' } }), execute: async (_identity, _challenge, _signal, guard) => { await guard(); sends++; return {}; } } }).start();
    // The control capability still requires a full next window. This fixture
    // explicitly sets the independently constructed prior start window.
    monitor.binding.startedWindow = slot;
    store.set('control', { enabled: true, nonce: monitor.binding.nonce, effectiveFrom: now });
    try {
        assert.equal((await monitor.tick()).outcome, 'failed_unknown'); assert.equal(sends, 1); assert.equal(monitor.fatalFailure, true);
        assert.equal(store.db.prepare('SELECT COUNT(*) n FROM claims').get().n, 3);
        assert.equal((await monitor.tick()).outcome, 'disabled');
        const {qualityOperator}=await import('../src/services/native-quality-operator.js');
        const options = {env, now, target:os.hostname(), release:env.NATIVE_QUALITY_MONITOR_RELEASE,legacyQuiesced:true};
        const state=qualityOperator(store,'status',options);
        assert.equal(state.control.enabled,false);assert.equal(state.quiescent,false);assert.equal(state.releaseUncertain,true);
        assert.equal(monitor.status().quiescent,false);assert.equal(monitor.status().error,'LEASE_RELEASE_UNKNOWN');
        assert.throws(()=>qualityOperator(store,'enable',options), /QUIESCENCE_UNPROVEN/);
        await assert.rejects(monitor.stop(), /LEASE_RELEASE_UNKNOWN/);
    } finally { clearInterval(monitor.timer); if (store.db.open) store.close(); fs.rmSync(dir, { recursive: true }); }
});
