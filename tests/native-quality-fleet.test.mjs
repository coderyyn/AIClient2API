import test from 'node:test';
import assert from 'node:assert/strict';
import { qualityFleetReady } from '../src/services/native-quality-monitor.js';

test('C3 complete fresh execution topology and per-process config revision are mandatory', () => {
    const now = Date.now();
    const valid = { now, coordination: { ready: true, bootId: 'synthetic-redis-boot', recovering: false },
        sync: { pendingWorkerCount: 0, currentRevision: 3, workerRevisions: { 'execution-1': 3, 'execution-2': 3 } },
        fleet: { expectedWorkers: 2, receivedAt: now, readyWorkers: ['execution-1', 'execution-2'],
            sources: [1,2].map(n => ({ workerId: `execution-${n}`, boot: `synthetic-boot-${n}`, at: now, sequence: 0, configRevision: 3 })) } };
    assert.equal(qualityFleetReady(valid), true);
    for (const mutate of [
        x => { x.coordination.bootId = null; }, x => { x.coordination.recovering = true; },
        x => { x.fleet.expectedWorkers = 3; }, x => { x.fleet.readyWorkers.pop(); },
        x => { x.fleet.sources.pop(); }, x => { x.fleet.sources[1] = x.fleet.sources[0]; },
        x => { x.fleet.sources[1].boot = null; }, x => { x.fleet.sources[1].at = now - 16000; },
        x => { x.fleet.receivedAt = now - 16000; }, x => { x.fleet.sources[1].configRevision = 2; },
        x => { x.sync.workerRevisions['execution-2'] = 2; }, x => { x.sync.pendingWorkerCount = 1; }
    ]) { const value = structuredClone(valid); mutate(value); assert.equal(qualityFleetReady(value), false); }
    assert.equal(qualityFleetReady({}), false, 'old-master or unknown topology fails closed');
});

import { qualityFleetPacket } from '../src/runtime/native-quality-business-source.js';
import { validateQualityFleetWatermarks } from '../src/services/native-quality-monitor.js';
import { qualityGeneration } from '../src/services/native-quality-policy.js';

test('master supplies a complete fresh 1+3 roster before any config changes, stale or partial state is not ready', () => {
    const now = Date.now(), ids = ['execution-1', 'execution-2', 'execution-3'];
    const workers = new Map(['control-1', ...ids].map(id => [id, {id, role: id === 'control-1' ? 'control' : 'execution', child: {connected: true}}]));
    const ready = new Set(ids);
    const metrics = new Map(ids.map(id => [id, {workerId:id, inFlight:0, nativeQualityProviderRevision:0,
        providerCoordination:{ready:true,recovering:false,bootId:'redis-a'},
        nativeQualityBusinessSource:{workerId:id, boot:'boot-' + id, sequence:0, pending:0, startedAt:now - 1000, at:now},
        hooks:{pending:0,spooled:0,dropped:0,pendingEvicted:0,pendingExpired:0}}]));
    const sync = {currentRevision:0,pendingWorkerCount:0,workerRevisions:Object.fromEntries(ids.map(id=>[id,0]))};
    const keys = {currentEpoch:null,currentRevision:0,pendingWorkerCount:0,workerStates:Object.fromEntries(ids.map(id=>[id,{epoch:null,revision:0}]))};
    const packet = () => qualityFleetPacket({workers,ready,metrics,expected:3,epoch:'live',now,
        providerAcks:{snapshot:()=>sync},keyAcks:{snapshot:()=>keys}});
    const usable = () => validateQualityFleetWatermarks(packet(), {epoch:'live',now});
    assert.equal(usable(), true);
    assert.equal(packet().redisBoot, 'redis-a');
    keys.pendingWorkerCount=1; assert.equal(usable(),false); keys.pendingWorkerCount=0;
    sync.workerRevisions['execution-1']=9;assert.equal(usable(),false);sync.workerRevisions['execution-1']=0;
    const first=metrics.get(ids[0]);
    first.providerCoordination.bootId='redis-b';assert.equal(usable(),false);first.providerCoordination.bootId='redis-a';
    first.nativeQualityBusinessSource.at=now-16000;assert.equal(usable(),false);first.nativeQualityBusinessSource.at=now;
    assert.equal(usable(),true);
    assert.equal(packet().controlIdle,false,'missing control heartbeat');
    const control={workerId:'control-1',nativeQualityBusinessSource:{at:now}, hooks:{available:true,pending:0,consumerLag:0,
        spooled:0,dropped:0,pendingEvicted:0,pendingExpired:0,usageLedger:{pending:0,projections:{ledger:{lag:0}}}}};
    metrics.set('control-1',control);
    assert.equal(packet().controlIdle,true);
    for (const mutate of [c=>c.hooks.available=false,c=>c.hooks.consumerLag=4,c=>c.hooks.usageLedger.pending=8,
        c=>c.hooks.usageLedger.projections.ledger.lag=1,c=>c.nativeQualityBusinessSource.at=now-16000]) {
        const bad=structuredClone(control);mutate(bad);metrics.set('control-1',bad);
        assert.equal(packet().controlIdle,false);assert.equal(usable(),true,'coverage is separate from fleet admission');
    }
    ready.delete(ids[2]);assert.equal(usable(),false);
});
test('monitor identity follows the authenticated subject, not token refresh, UUID or scheduler metadata', async () => {
    const key = (sub, account = 'synthetic', exp = 100) => 'fake.' + Buffer.from(JSON.stringify({sub,exp,'https://api.openai.com/auth':{chatgpt_account_id:account}})).toString('base64url') + '.fake';
    const g = qualityGeneration('synthetic',key('one'));
    assert.match(g,/^[a-f0-9]{64}$/);
    assert.equal(qualityGeneration('synthetic',key('one','synthetic',200)),g);
    assert.notEqual(qualityGeneration('synthetic',key('two')),g);
    assert.equal(qualityGeneration('synthetic',key('one','other')),undefined);
    assert.equal(qualityGeneration('synthetic','broken'),undefined);
    const {CodexApiService} = await import('../src/providers/openai/codex-core.js');
    const {createCodexEgressPolicy} = await import('../src/providers/openai/codex-egress-policy.js');
    const state = {policy:createCodexEgressPolicy({identity:'legacy'})};
    const adapter = {accountId:'synthetic',accessToken:key('one')};
    const meta = CodexApiService.prototype.requestAttemptPolicy.call(adapter,state,'gpt-6-sol');
    adapter.accessToken=key('two');
    assert.equal(meta.qualityGeneration,g);
    const prepared = { authorization:'Bearer ' + key('one'), 'chatgpt-account-id':'synthetic' };
    const captured = CodexApiService.prototype.requestAttemptPolicy.call(adapter,state,'gpt-6-sol',prepared);
    assert.equal(captured.qualityGeneration,g);
    assert.notEqual(captured.qualityGeneration,CodexApiService.prototype.requestAttemptPolicy.call(adapter,state,'gpt-6-sol').qualityGeneration);
    const fs=await import('node:fs');
    const source=fs.readFileSync(new URL('../src/providers/openai/codex-core.js',import.meta.url),'utf8');
    assert.equal((source.match(/requestAttemptPolicy\(fingerprintState, body.model \|\| selectedModel, headers\)/g)||[]).length,2);
    assert.ok(!JSON.stringify(captured).includes('fake.'));
    assert.equal(JSON.stringify(meta).includes('fake.'),false);
});
