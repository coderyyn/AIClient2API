import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { ensureRuntimeState, runtimeSnapshot, recordRuntimeChange, mergeRuntimeEvent, mergeProviderPolicy } from '../src/runtime/provider-runtime-state.js';
import { validateRuntimePools } from '../src/runtime/provider-state-validation.js';
jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [], invalidateServiceAdapter: jest.fn() }));
const type = 'openaiResponses-custom';
const dirs = [], managers = [];

function redisFixture(manager) {
    const redis = { evalScript: jest.fn() };
    const coordinator = new RedisLeaseCoordinator({ redis, workerId: 'control-1', instance: 'worker-one',
        expectedWorkers: 4, fleetId: 'sample-fleet', epoch: 'isolated-incident' });
    const roster = { 'control-1': 'worker-one', 'execution-1': 'two', 'execution-2': 'three', 'execution-3': 'four' };
    coordinator.setRoster({members: roster, revision: 1, fleetId: 'sample-fleet'});
    manager.coordination = coordinator;
    const ready = { ready: true, readyWorkers: 4, bootId: 'same-redis' };
    const timeout = Object.assign(new Error('synthetic socket timeout'), { code: 'ETIMEDOUT' });
    return {redis, coordinator, roster, ready, timeout};
}

test('a lost heartbeat and 35 group reads recover without suppressing later writes or erasing diagnostics', async () => {
    const {manager, config, file} = setup();
    const {redis, coordinator: c, ready, timeout} = redisFixture(manager);
    redis.evalScript.mockResolvedValueOnce(ready);
    await c.synchronize();
    redis.evalScript.mockRejectedValue(timeout);
    const burst = await Promise.allSettled([c.synchronize(),
        ...Array.from({length:35}, (_, i) => c.getCodexGroupRuntime({uuid: 'fixture-' + i, rpmLimit:180}))]);
    expect(burst.filter(x => x.status === 'rejected')).toHaveLength(36);
    expect(c.getStatus().failedOperations).toBe(36);
    expect(manager.getProviderStateBacklog().redisFailed).toBeGreaterThan(0);
    await expect(c.drainPending()).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
    redis.evalScript.mockResolvedValueOnce({...ready,ready:false,readyWorkers:3});
    await c.synchronize();
    expect(manager.getProviderStateBacklog().redisFailed).toBeGreaterThan(0);
    redis.evalScript.mockResolvedValueOnce(ready);
    await c.synchronize();
    expect(manager.getProviderStateBacklog().redisFailed).toBe(0);
    expect(c.getStatus()).toMatchObject({failedOperations:36,unresolvedOperations:0,failedReads:35,failedSamples:1});
    manager.markProviderRequestSucceeded(type,manager.captureProviderConfig(config));
    await manager.flushPendingSaves({waitForAck:true});
    expect(JSON.parse(fs.readFileSync(file))[type][0].usageCount).toBe(8);
});

test('a diagnostic failure alone leaves no Redis mutations pending', async () => {
    const {manager} = setup();
    const {coordinator:c,redis,ready,timeout}=redisFixture(manager);
    redis.evalScript.mockResolvedValueOnce(ready).mockRejectedValueOnce(timeout);
    await c.synchronize();
    await expect(c.getCodexGroupRuntime({uuid:'fixture'})).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
    expect(c.getStatus()).toMatchObject({failedOperations:1,failedReads:1,unresolvedOperations:0});
    expect(manager.getProviderStateBacklog().redisFailed).toBe(0);
    await c.drainPending();
});

test('a delayed sample, a changed boot, or a different roster cannot acknowledge a newer lost heartbeat', async () => {
    const {manager} = setup();
    const {coordinator:c,redis,ready,timeout,roster}=redisFixture(manager);
    redis.evalScript.mockResolvedValueOnce(ready);
    await c.synchronize();
    let complete;
    const early = new Promise(resolve => { complete=resolve; });
    redis.evalScript.mockReturnValueOnce(early).mockRejectedValueOnce(timeout);
    const late = c.synchronize();
    await expect(c.synchronize()).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
    complete(ready);
    expect((await late).ready).toBe(false);
    expect(c.getStatus()).toMatchObject({ready:false, recovering:true, unresolvedOperations:1});
    const newBoot = {...ready,bootId:'unknown-boot'};
    redis.evalScript.mockResolvedValueOnce(newBoot);
    expect((await c.synchronize()).ready).toBe(false);
    expect(manager.getProviderStateBacklog().redisFailed).toBe(1);
    redis.evalScript.mockImplementationOnce(async () => {
        c.setRoster({members:{...roster,'execution-3':'new-worker'},fleetId:'sample-fleet',revision:2});
        return newBoot;
    });
    expect((await c.synchronize()).ready).toBe(false);
    expect(c.getStatus().unresolvedOperations).toBe(1);
    redis.evalScript.mockResolvedValueOnce(newBoot);
    expect((await c.synchronize()).ready).toBe(true);
    await c.drainPending();
});

test.each(['expiredLease','invalidLeaseOwner','ownerMismatch','staleRoster'])('new %s rejection must supersede concurrent recovery', async reason => {
    const {manager}=setup();
    const {coordinator:c,redis,ready,timeout}=redisFixture(manager);
    redis.evalScript.mockResolvedValueOnce(ready).mockRejectedValueOnce(timeout);
    await c.synchronize();
    await expect(c.synchronize()).rejects.toThrow();
    let finish;
    const slow=new Promise(resolve=>{finish=resolve;});
    redis.evalScript.mockResolvedValueOnce(ready).mockReturnValueOnce(slow);
    const first=c.synchronize(), second=c.synchronize();
    expect((await first).ready).toBe(true);
    finish({bootId:ready.bootId,ready:false,[reason]:true});
    expect((await second).ready).toBe(false);
    expect(c.getStatus()).toMatchObject({ready:false,recovering:true,unresolvedOperations:1});
    await expect(c.drainPending()).rejects.toThrow();
});

test('a complete re-registration on a new Redis boot recovers after confirmation, never from an older in-flight result', async () => {
    const {manager}=setup();
    const {coordinator:c,redis,ready,timeout}=redisFixture(manager);
    let finish;
    const late=new Promise(resolve=>{finish=resolve;});
    const replacement={...ready,bootId:'replacement'};
    redis.evalScript.mockResolvedValueOnce(ready).mockReturnValueOnce(late).mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(replacement).mockResolvedValueOnce(replacement);
    await c.synchronize();
    const obsolete=c.synchronize();
    await expect(c.synchronize()).rejects.toThrow();
    expect((await c.synchronize()).ready).toBe(false);
    expect(c.getStatus().bootId).toBe('replacement');
    expect((await c.synchronize()).ready).toBe(true);
    finish({ ...ready, ready:false, expiredLease:true });
    expect((await obsolete).ready).toBe(false);
    expect(c.getStatus()).toMatchObject({ready:true,bootId:'replacement',unresolvedOperations:0});
    await c.drainPending();
});

test('a subsequent successful sample never clears uncertain writes, malformed quota or an active lease recovery error', async () => {
    for (const op of ['write','bad-quota','in-flight','release']) {
        const {manager}=setup();
        const {coordinator:c,redis,ready,timeout}=redisFixture(manager);
        redis.evalScript.mockResolvedValueOnce(ready);
        await c.synchronize();
        redis.evalScript.mockRejectedValue(timeout);
        if(op==='write') await expect(c.setRuntimeSnapshot('fixture', {count:1}, {ttlMs:10000})).rejects.toThrow();
        if(op==='bad-quota'){
            redis.evalScript.mockResolvedValueOnce('not-json');
            await expect(c.getOpenAIQuotaState('fixture')).rejects.toThrow();
        }
        if(op==='in-flight')await expect(c.synchronize([{leaseId:'leased',providerKey:'type:test'}])).rejects.toThrow();
        if(op==='release'){
            c.activeLeases.set('leased',{leaseId:'leased'});
            await expect(c.release('leased')).rejects.toThrow();
            expect(c.getStatus().uncertainReleases).toBe(1);
        }
        redis.evalScript.mockResolvedValueOnce(ready);
        await c.synchronize();
        expect(manager.getProviderStateBacklog().redisFailed).toBeGreaterThan(0);
        await expect(c.drainPending()).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
    }
});

test('a failed Redis drain still checkpoints the local writer and propagates the failure', async () => {
    const {manager,config,file}=setup();
    const error=new Error('unknown Redis write');
    manager.coordination={drainPending:jest.fn().mockRejectedValue(error)};
    config.usageCount=8;
    await expect(manager.flushPendingSaves({waitForAck:true})).rejects.toBe(error);
    expect(JSON.parse(fs.readFileSync(file))[type][0].usageCount).toBe(8);
});
function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-safety-'));
    dirs.push(dir);
    const file = path.join(dir, 'pools.json');
    const config = { uuid: 'synthetic-state', usageCount: 7, isHealthy: true, errorCount: 0 };
    ensureRuntimeState(type, config);
    const pools = { [type]: [config] };
    fs.writeFileSync(file, JSON.stringify(pools));
    const manager = new ProviderPoolManager(pools, { saveDebounceTime: 100000, logLevel: 'error', globalConfig: { PROVIDER_POOLS_FILE_PATH: file } });
    managers.push(manager);
    return { manager, file, config: manager._findProvider(type, config.uuid).config };
}
afterEach(() => {
    jest.restoreAllMocks();
    for (const manager of managers.splice(0)) { clearTimeout(manager.saveTimer); clearTimeout(manager.stateEventTimer); }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
});
test('remote-only state remains visible as pending while atomic rename is suspended', async () => {
    const { manager, config } = setup();
    manager.pendingStateEvents.clear();
    manager.pendingSaves.add(type);
    let release, entered;
    const pause = new Promise(resolve => { release = resolve; });
    const waiting = new Promise(resolve => { entered = resolve; });
    const rename = fs.promises.rename;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => { entered(); await pause; return rename(...args); });
    const writing = manager.flushPendingSaves();
    await waiting;
    const pending = manager.getProviderStateBacklog();
    release(); await writing;
    expect(pending.pendingTypes).toBeGreaterThan(0);
    expect(config.usageCount).toBe(7);
});
test('public final flush rejects a failed atomic write and retains its backlog', async () => {
    const { manager } = setup();
    jest.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('synthetic durable failure'), { code: 'EIO' }));
    await expect(manager.flushPendingSaves({ waitForAck: true })).rejects.toThrow('synthetic durable failure');
    expect(manager.getProviderStateBacklog().pendingTypes).toBeGreaterThan(0);
});
test.each([
    ['negative contribution', event => { event.contribution = -1; }],
    ['wrong provider UUID', event => { event.uuid = 'different-provider'; }],
    ['non-scalar health message', event => { event.state.lastErrorMessage = { unexpected: true }; }],
    ['fractional contribution', event => { event.contribution = 0.5; }],
    ['unsafe contribution', event => { event.contribution = Number.MAX_SAFE_INTEGER + 1; }],
    ['malformed quota path', event => { event.quotaChanges = { broken: { stamp: [1, 'a'] } }; }],
    ['future health recovery', event => { event.healthCausal.recovered.a = 8; }],
    ['missing causal structure', event => { event.healthCausal = { schema: 1 }; }],
    ['invalid field stamp', event => { event.versions.lastUsed = [-1, 'a']; }]
])('%s is rejected atomically before any contribution changes', (_name, corrupt) => {
    const { config } = setup(), worker = structuredClone(config);
    const baseline = runtimeSnapshot(worker); worker.usageCount++;
    const event = recordRuntimeChange(type, worker, baseline, 'a', 0);
    corrupt(event); const before = JSON.stringify(config);
    expect(mergeRuntimeEvent(config, event, 0)).toBe(false);
    expect(JSON.stringify(config)).toBe(before);
});
test.each(['usageBase','sources','healthCausal','versions','quotaChanges'])('checkpoint missing %s is rejected without repairing it', key => {
    const { config } = setup(); delete config._runtimeState[key];
    const before = JSON.stringify(config);
    expect(() => ensureRuntimeState(type, config)).toThrow('Unproved provider runtime state');
    expect(JSON.stringify(config)).toBe(before);
    expect(() => validateRuntimePools({ [type]: [config] })).toThrow();
});
test('cumulative rollback and cross-source overflow never mutate the target', () => {
    const { config } = setup(), worker = structuredClone(config);
    let baseline = runtimeSnapshot(worker); worker.usageCount++;
    const first = recordRuntimeChange(type, worker, baseline, 'a', 0);
    expect(mergeRuntimeEvent(config, first, 0)).toBe(true);
    const before = JSON.stringify(config);
    expect(mergeRuntimeEvent(config, { ...first, sequence: 2, contribution: 0 }, 0)).toBe(false);
    expect(mergeRuntimeEvent(config, { ...first, source: 'b', contribution: Number.MAX_SAFE_INTEGER }, 0)).toBe(false);
    expect(JSON.stringify(config)).toBe(before);
});
test('forged ACK cannot clear an unacknowledged cumulative contribution', () => {
    const { config } = setup();
    const execution = new ProviderPoolManager({ [type]: [structuredClone(config)] }, { persistenceEnabled: false, logLevel: 'error' });
    managers.push(execution);
    execution.markProviderRequestSucceeded(type, execution.captureProviderConfig(execution._findProvider(type, config.uuid).config));
    const event = execution.pendingStateEvents.get(type).get(config.uuid);
    const metadata = structuredClone(config._runtimeState);
    metadata.sources[event.source] = { seq: event.sequence, usage: 0 };
    expect(execution.applyRemoteProviderState({ authority: true, providerType: type, uuid: config.uuid, generation: event.generation,
        configRevision: 0, state: runtimeSnapshot(config), metadata })).toBe(false);
    expect(execution.getProviderStateBacklog().pending).toBe(1);
});
test('local scheduling overflow is atomic, quarantined and fails close without throwing through independent accounting', async () => {
    const { manager, config } = setup();
    config.usageCount = Number.MAX_SAFE_INTEGER; config._runtimeState.usageBase = Number.MAX_SAFE_INTEGER;
    const before = JSON.stringify(config);
    expect(manager.markProviderRequestSucceeded(type, manager.captureProviderConfig(config))).toBe(false);
    expect(JSON.stringify(config)).toBe(before);
    expect(manager.getProviderStateBacklog().failed).toBe(true);
    manager.persistenceEnabled = false;
    await expect(manager.flushPendingSaves({ waitForAck: true })).rejects.toMatchObject({ code: 'PROVIDER_STATE_COUNTER_OVERFLOW' });
});
test('missing ACK times out and keeps the same event pending', async () => {
    const { config } = setup();
    const execution = new ProviderPoolManager({ [type]: [structuredClone(config)] }, { persistenceEnabled: false, logLevel: 'error', stateEventSink: () => {} });
    managers.push(execution);
    execution.markProviderRequestSucceeded(type, execution.captureProviderConfig(execution._findProvider(type, config.uuid).config));
    await expect(execution.flushPendingSaves({ waitForAck: true, timeoutMs: 30 })).rejects.toMatchObject({ code: 'PROVIDER_STATE_ACK_TIMEOUT' });
    expect(execution.getProviderStateBacklog().pending).toBe(1);
});
test('new principal discards old health and quotas while same-principal refresh preserves restrictions and scope', () => {
    const { config } = setup();
    Object.assign(config, { codexAccountKey: 'principal-a', codexQuotaHealth: { blocked: true }, needsRefresh: true, unknownPriorRecoveryRecord: { owner: 'old' } });
    const same = mergeProviderPolicy(type, config, { ...config, OPENAI_API_KEY: 'new-synthetic', needsRefresh: false }, { action: 'reauthorize' });
    expect(same.codexQuotaHealth).toEqual({ blocked: true }); expect(same.needsRefresh).toBe(true);
    expect(same._runtimeState.stateScope).toBe(config._runtimeState.stateScope);
    const fresh = mergeProviderPolicy(type, config, { ...config, codexAccountKey: 'principal-b' }, { action: 'reauthorize' });
    expect(fresh.usageCount).toBe(7); expect(fresh.codexQuotaHealth).toBeUndefined(); expect(fresh.needsRefresh).toBeUndefined();
    expect(fresh.unknownPriorRecoveryRecord).toBeUndefined();
    expect(fresh._runtimeState.stateScope).not.toBe(config._runtimeState.stateScope);
});
test('an overslept elastic queue deadline is terminal even when all models recovered during the pause', async () => {
    let clock = Date.now(); jest.spyOn(Date, 'now').mockImplementation(() => clock);
    const models = ['gemini-2.5-flash-lite','gemini-3.1-flash-lite','gemini-2.5-flash'];
    const coordination = { acquire: jest.fn(async candidates => ({ leaseId: 'synthetic-lease', providerType: candidates[0].providerType, uuid: candidates[0].uuid })),
        acquireGeminiQueueSlot: jest.fn(async () => ({ leaseId: 'synthetic-queue' })), releaseGeminiQueueSlot: jest.fn(async () => true), release: jest.fn(async () => true) };
    const manager = new ProviderPoolManager({ 'gemini-antigravity': [{ uuid: 'synthetic-elastic', isHealthy: true, lastKnownAntigravityPlan: 'pro', supportedModels: models,
        antigravityQuotaHealth: { families: {}, models: Object.fromEntries(models.map(model => [model, { isHealthy: false, reason: 'upstream_429', scheduledRecoveryTime: new Date(clock + 1500).toISOString() }])) } }] },
        { persistenceEnabled: false, coordination, logLevel: 'error', saveDebounceTime: 100000,
            globalConfig: { antigravityElasticRouting: { enabled: true, maxQueueWaitMs: 1400, preferOriginalWaitMs: 0, fallbackModels: models.slice(1),
                globalQueueLimit: 512, perKeyModelQueueLimit: 256, globalQueuedBytesLimit: 67108864, recoveryJitterMinMs: 0, recoveryJitterMaxMs: 0 } } });
    managers.push(manager);
    jest.spyOn(manager, '_waitForGeminiElasticWakeTracked').mockImplementation(async () => { clock += 2000; });
    await expect(manager.acquireSlotWithFallback('gemini-antigravity', models[0], { queueKey: 'synthetic-key' }))
        .rejects.toMatchObject({ status: 429, code: 'QUEUE_WAIT_TIMEOUT', terminalProviderQueue: true });
    expect(coordination.acquire).not.toHaveBeenCalled();
    expect(coordination.releaseGeminiQueueSlot).toHaveBeenCalledTimes(1);
});

import { providerPolicyProof } from '../src/runtime/runtime-safety-proof.js';
import { providerHeld, tryHoldProviders, endProviderHold, providerTransitionRelay } from '../src/runtime/provider-transition.js';

test('same count in a later failure window is still a new failure; an older success cannot reset it',()=>{
    const {manager,config}=setup();
    manager.markProviderUnhealthy(type,manager.captureProviderConfig(config),'first');
    const captured=manager.captureProviderConfig(config);
    const first=config._runtimeState.healthCausal.failures[manager.runtimeSource].seq;
    const real=Date.now();jest.spyOn(Date,'now').mockImplementation(()=>real+21000);
    manager.markProviderUnhealthy(type,manager.captureProviderConfig(config),'second');
    expect(config.errorCount).toBe(1);
    expect(config._runtimeState.healthCausal.failures[manager.runtimeSource].seq).toBe(first+1);
    manager.markProviderRequestSucceeded(type,captured);
    expect(config.usageCount).toBe(8);
    expect(config.errorCount).toBe(1);
});
test('a later immediate authentication failure does not inherit a prior automatic recovery timer',()=>{
    const {manager,config}=setup();
    const until=Date.now()+30000;
    manager.markProviderUnhealthyWithRecoveryTime(type,manager.captureProviderConfig(config),'limit',new Date(until));
    expect(config.scheduledRecoveryTime).toBeTruthy();
    manager.markProviderUnhealthyImmediately(type,manager.captureProviderConfig(config),'401 unauthorized');
    expect(config.scheduledRecoveryTime).toBeNull();
    jest.spyOn(Date,'now').mockReturnValue(until+1000);
    manager._checkAndRecoverScheduledProviders(type);
    expect(config.isHealthy).toBe(false);
});
test('local selection metadata and probed models cannot split policy but real policy changes can',()=>{
    const {manager,config}=setup(),original=providerPolicyProof({[type]:[config]});
    manager.markProviderRequestSucceeded(type,manager.captureProviderConfig(config));
    expect(providerPolicyProof({[type]:[config]})).toEqual(original);
    const key='gemini-antigravity';
    expect(providerPolicyProof({[key]:[config]})).toEqual(providerPolicyProof({[key]:[{...config,availableModels:['probe']}]}));
    expect(providerPolicyProof({[type]:[{...config,rpmLimit:25}]})).not.toEqual(original);
    expect(providerPolicyProof({[type]:[{...config,notSupportedModels:['gpt-6.3-astra']}]})).not.toEqual(original);
});
test('control final capture without a prior save timer must persist, read back and clear the pending event',async()=>{
    const {manager,config,file}=setup();
    await manager.flushPendingSaves({waitForAck:true}); // Complete the constructor's initial save.
    config.usageCount=8;
    expect(manager.pendingSaves.size).toBe(0);
    await manager.flushPendingSaves({waitForAck:true});
    expect(JSON.parse(fs.readFileSync(file))[type][0].usageCount).toBe(8);
    expect(manager.getProviderStateBacklog()).toMatchObject({pending:0,pendingTypes:0,activeWrites:0,failed:false});
});
test('a lease, an unsent event, or an unacknowledged contribution prevents identity handoff',async()=>{
    const {manager,config}=setup();
    const record={id:'barrier',providerType:type,uuids:[config.uuid]};
    manager.coordination={activeLeases:new Map([['busy',{providerKey:type+':'+config.uuid}]]),ready:true,recovering:false};
    expect(tryHoldProviders(manager,record)).toBe(false);
    manager.coordination.activeLeases.clear();
    config.usageCount=8;
    expect(tryHoldProviders(manager,record)).toBe(false);
    expect(manager.pendingStateEvents.get(type).get(config.uuid).contribution).toBe(1);
    await manager.flushPendingSaves({waitForAck:true});
    expect(tryHoldProviders(manager,record)).toBe(true);
    expect(providerHeld(manager,type,config.uuid)).toBe(true);
    expect(manager.isSelectableRuntime(type,config.uuid)).toBe(false);
    endProviderHold(manager,'incorrect');expect(providerHeld(manager,type,config.uuid)).toBe(true);
    endProviderHold(manager,record.id);expect(manager.isSelectableRuntime(type,config.uuid)).toBe(true);
});
test('master requires all execution acknowledgements and releases a rejected hold',()=>{
    const sent=[],workers=new Map(['control-1','execution-1','execution-2','execution-3'].map(id=>[id,
        {id,role:id.startsWith('control')?'control':'execution',child:{connected:true,send:message=>sent.push([id,message])}}]));
    const relay=providerTransitionRelay(workers,3,new Set(workers.keys()));
    const prepare={type:'provider_transition_begin',id:'transition',providerType:type,uuids:['only']};
    relay.receive('control-1','control',prepare);
    const approve=(n,ok=true)=>relay.receive('execution-'+n,'execution',{type:'provider_transition_ack',id:prepare.id,ok});
    approve(1);approve(2);approve(2);expect(sent).toHaveLength(3);
    approve(3,false);
    expect(sent[3][1]).toMatchObject({type:'provider_transition_ready',ok:false});
    expect(sent.filter(x=>x[1].type==='provider_transition_end')).toHaveLength(3);
    sent.length=0;relay.receive('control-1','control',prepare);approve(1);approve(2);approve(3);
    expect(sent.at(-1)[1]).toMatchObject({type:'provider_transition_ready',ok:true});
    relay.exit('control-1');expect(sent.filter(x=>x[1].type==='provider_transition_end')).toHaveLength(3);
});
test.each(['GROK_COOKIE_TOKEN','GEMINI_OAUTH_CREDS_BASE64','KIRO_OAUTH_CREDS_BASE64','CODEX_EMAIL'])('changed %s rotates old callback generation',field=>{
    const {config}=setup();config[field]='synthetic-before';
    const next=mergeProviderPolicy(type,config,{...config,[field]:'synthetic-after'});
    expect(next._runtimeState.generation).not.toBe(config._runtimeState.generation);
});
