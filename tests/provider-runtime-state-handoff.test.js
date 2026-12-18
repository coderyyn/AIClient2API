import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { handleUpdateProvider, handleResetProviderHealth, handleRefreshProviderUuid, handleRefreshUnhealthyUuids } from '../src/ui-modules/provider-api.js';
import { ensureRuntimeState, rotateRuntimeState, runtimeSnapshot, recordRuntimeChange, mergeRuntimeEvent, mergeProviderPolicy } from '../src/runtime/provider-runtime-state.js';
import requestContext from '../src/utils/context.js';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [], invalidateServiceAdapter: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
const type = 'openaiResponses-custom';
const seed = () => ({ uuid: 'Test-2', OPENAI_API_KEY: 'synthetic-key', supportedModels: ['gpt-6.3-astra'],
    notSupportedModels: ['gpt-6-luna'], usageCount: 7, isHealthy: true, errorCount: 0, scheduledRecoveryTime: null });
const managed = () => { const config = seed(); ensureRuntimeState(type, config); return config; };
const change = (config, source, usage = 1, revision = 0) => {
    const baseline = runtimeSnapshot(config); config.usageCount += usage;
    config.isHealthy = false; config.errorCount = 1; config.scheduledRecoveryTime = '2027-01-01T00:00:00Z';
    return recordRuntimeChange(type, config, baseline, source, revision);
};
const managers = [], dirs = [];
function manager(pools, opts = {}) {
    const m = new ProviderPoolManager(structuredClone(pools), { logLevel: 'error', saveDebounceTime: 100000,
        globalConfig: {}, persistenceEnabled: false, ...opts });
    managers.push(m); return m;
}
afterEach(() => {
    for (const m of managers.splice(0)) { clearTimeout(m.saveTimer); clearTimeout(m.stateEventTimer); }
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true });
    jest.restoreAllMocks();
});

test('two process-instance contributions, duplicate/out-of-order cumulative delivery and restart preserve 7 + 2 = 9', () => {
    const target = managed(), a = structuredClone(target), b = structuredClone(target);
    const first = change(a, 'worker-a'); const second = change(b, 'worker-b');
    expect(mergeRuntimeEvent(target, second, 0)).toBe(true);
    expect(mergeRuntimeEvent(target, first, 0)).toBe(true);
    expect(target.usageCount).toBe(9);
    const saved = JSON.parse(JSON.stringify(target));
    expect(mergeRuntimeEvent(saved, first, 0)).toBe(false);
    const later = change(a, 'worker-a');
    expect(mergeRuntimeEvent(saved, later, 0)).toBe(true);
    expect(saved.usageCount).toBe(10);
    const newer = change(a, 'worker-a'); const newest = change(a, 'worker-a');
    mergeRuntimeEvent(saved, newest, 0); mergeRuntimeEvent(saved, newer, 0);
    expect(saved.usageCount).toBe(12);
    const replacementProcess = structuredClone(saved);
    mergeRuntimeEvent(saved, change(replacementProcess, 'new-process-same-worker-slot'), 0);
    expect(saved.usageCount).toBe(13);
});

test.each(['same-account-policy', 'other-account', 'other-type'])('delayed proved event survives %s revision and cannot reverse new policy', kind => {
    const target = managed(), old = structuredClone(target), event = change(old, 'late');
    const proposed = { ...target, providerWeight: 4 };
    const next = mergeProviderPolicy(type, target, proposed, { revision: 9, changed: kind === 'same-account-policy' });
    expect(mergeRuntimeEvent(next, event, 9)).toBe(true);
    expect(next).toMatchObject({ usageCount: 8, isHealthy: false, providerWeight: 4 });
});

test.each(['credential', 'reauthorize', 'delete-recreate', 'archive', 'reset'])('%s fences old results while unknown future and unproved packets fail closed', action => {
    const target = managed(), event = change(structuredClone(target), 'late');
    const proposed = { ...target, ...(action === 'credential' ? { OPENAI_API_KEY: 'synthetic-replacement' } : {}),
        ...(action === 'archive' ? { isArchived: true } : {}) };
    const next = mergeProviderPolicy(type, action === 'delete-recreate' ? null : target, proposed, { action, revision: 2 });
    expect(mergeRuntimeEvent(next, event, 2)).toBe(false);
    expect(mergeRuntimeEvent(target, { ...event, configRevision: 3 }, 2)).toBe(false);
    expect(mergeRuntimeEvent(target, { ...event, generation: undefined }, 2)).toBe(false);
});

test('newer healthy state and cooldown clearing are accepted; late health cannot resurrect old cooldown', () => {
    const target = managed(), worker = structuredClone(target), bad = change(worker, 'worker');
    mergeRuntimeEvent(target, bad, 0);
    const base = runtimeSnapshot(worker); Object.assign(worker, { isHealthy: true, errorCount: 0, scheduledRecoveryTime: null });
    const recovered = recordRuntimeChange(type, worker, base, 'worker', 0);
    mergeRuntimeEvent(target, recovered, 0); mergeRuntimeEvent(target, bad, 0);
    expect(target).toMatchObject({ usageCount: 8, isHealthy: true, scheduledRecoveryTime: null });
});

test.each(['memory-before-put', 'late-after-put', 'persisted-before-put'])('real management PUT preserves %s runtime and explicit disabled models', async order => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-put-synthetic-')); dirs.push(dir);
    const file = path.join(dir, 'pools.json'); const config = { PROVIDER_POOLS_FILE_PATH: file };
    const pools = { [type]: [{ ...managed(), uuid: 'Test-1' }, managed()] };
    fs.writeFileSync(file, JSON.stringify(pools));
    const m = manager(pools, { persistenceEnabled: true, globalConfig: config });
    const event = change(structuredClone(m._findProvider(type, 'Test-2').config), 'execution-process');
    if (order !== 'late-after-put') m.applyRemoteProviderState(event);
    if (order === 'persisted-before-put') await m.flushPendingSaves();
    const req = Readable.from([JSON.stringify({ providerConfig: { customName: 'new-policy', supportedModels: ['gpt-6.3-astra'] } })]);
    const res = { writeHead: jest.fn(), end: jest.fn() };
    await handleUpdateProvider(req, res, config, m, type, 'Test-1');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    if (order === 'late-after-put') expect(m.applyRemoteProviderState(event)).toBe(true);
    await m.flushPendingSaves();
    const disk = JSON.parse(fs.readFileSync(file));
    expect(disk[type][1]).toMatchObject({ usageCount: 8, isHealthy: false });
    expect(disk[type][0]).toMatchObject({ customName: 'new-policy', notSupportedModels: ['gpt-6-luna'] });
    const restarted = manager(disk);
    expect(restarted._findProvider(type, 'Test-2').config.usageCount).toBe(8);
});

test('new state arriving during atomic write remains pending and persists in the following batch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-write-synthetic-')); dirs.push(dir);
    const file = path.join(dir, 'pools.json'); const pools = { [type]: [managed()] }; fs.writeFileSync(file, JSON.stringify(pools));
    const m = manager(pools, { persistenceEnabled: true, globalConfig: { PROVIDER_POOLS_FILE_PATH: file } });
    m.markProviderRequestSucceeded(type, m.captureProviderConfig(m._findProvider(type, 'Test-2').config));
    const original = fs.promises.rename; let injected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (...args) => {
        if (!injected) { injected = true; m.markProviderRequestSucceeded(type, m.captureProviderConfig(m._findProvider(type, 'Test-2').config)); }
        return original(...args);
    });
    await m.flushPendingSaves(); expect(m.pendingSaves.has(type)).toBe(true);
    await m.flushPendingSaves(); expect(JSON.parse(fs.readFileSync(file))[type][0].usageCount).toBe(9);
});

test('captured request identity fences late success, failure and health without blocking the old lease release', async () => requestContext.run({}, async () => {
    const m = manager({ [type]: [managed()] });
    const old = m.captureProviderConfig(m._findProvider(type, 'Test-2').config, type);
    m.publishProviderConfig(type, [{ ...old, OPENAI_API_KEY: 'replacement-synthetic' }], { action: 'reauthorize' });
    m.markProviderRequestSucceeded(type, { uuid: old.uuid });
    m.markProviderUnhealthyWithRecoveryTime(type, old, 'old failure', new Date());
    m.markProviderHealthCheckSucceeded(type, old, 'gpt-6.3-astra');
    expect(m._findProvider(type, old.uuid).config).toMatchObject({ usageCount: 7, isHealthy: true });
}));

test('a concurrent success keeps its consumption but cannot recover a cooldown it never observed', () => {
    const target = managed(), stale = structuredClone(target), cooling = structuredClone(target);
    const bad = change(cooling, 'cooldown-owner'); mergeRuntimeEvent(target, bad, 0);
    // An unrelated local field can advance the logical clock without observing
    // the cooldown. A larger clock alone is not a recovery authorization.
    stale._runtimeState.clock = 100;
    const baseline = runtimeSnapshot(stale); stale.usageCount++; stale.lastHealthStateTime = new Date().toISOString();
    const success = recordRuntimeChange(type, stale, baseline, 'old-request', 0);
    mergeRuntimeEvent(target, success, 0);
    expect(target).toMatchObject({ usageCount: 9, isHealthy: false, scheduledRecoveryTime: '2027-01-01T00:00:00Z' });
});

test('explicit reset is non-monotonic and rejects the old generation without reintroducing its count', () => {
    const m = manager({ [type]: [managed()] }, { persistenceEnabled: true });
    const captured = m.captureProviderConfig(m._findProvider(type, 'Test-2').config);
    const delayed = change(structuredClone(captured), 'old-execution');
    m.resetProviderCounters(type, captured);
    const fresh = m._findProvider(type, captured.uuid).config;
    expect(fresh.usageCount).toBe(0);
    expect(m.applyRemoteProviderState(delayed)).toBe(false);
    m.markProviderRequestSucceeded(type, m.captureProviderConfig(fresh));
    expect(fresh.usageCount).toBe(1);
});

test('identity completion is explicitly durable on control, keeps the generation and fences discovery from old credentials', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-identity-synthetic-')); dirs.push(dir);
    const file = path.join(dir, 'pools.json'), codex = 'openai-codex-oauth';
    const pools = { [codex]: [{ uuid: 'identity-only', CODEX_OAUTH_CREDS_FILE_PATH: 'synthetic-never-read.json', isHealthy: true, usageCount: 7 }] };
    fs.writeFileSync(file, JSON.stringify(pools));
    const m = manager(pools, { persistenceEnabled: true, globalConfig: { PROVIDER_POOLS_FILE_PATH: file } });
    const generation = m._findProvider(codex, 'identity-only').config._runtimeState.generation;
    expect(await m.reconcileProviderIdentity(codex, 'identity-only', { codexAccountKey: 'synthetic-account-hash', codexAccountId: 'synthetic-id' }, { generation })).toMatchObject({ status: 'updated' });
    const disk = JSON.parse(fs.readFileSync(file))[codex][0];
    expect(disk.codexAccountKey).toBe('synthetic-account-hash'); expect(disk._runtimeState.generation).toBe(generation);
    m.publishProviderConfig(codex, [{ ...disk, CODEX_OAUTH_CREDS_FILE_PATH: 'different-synthetic-never-read.json' }], { action: 'reauthorize' });
    expect(await m.reconcileProviderIdentity(codex, 'identity-only', { codexAccountKey: 'old-discovery' }, { generation })).toMatchObject({ status: 'stale-identity' });
});

test('a refresh spanning a pure policy update completes into the same live incarnation', async () => {
    let complete;
    const pending = new Promise(resolve => { complete = resolve; });
    const m = manager({ test: [{ uuid: 'refresh', usageCount: 7, isHealthy: true }] }, {
        serviceAdapterFactory: () => ({ refreshToken: () => pending, forceRefreshToken: () => pending }), stateEventSink: () => {}
    });
    const refresh = m._refreshNodeToken('test', m._findProvider('test', 'refresh'), true);
    m.publishProviderConfig('test', [{ ...m._findProvider('test', 'refresh').config, providerWeight: 4 }], { action: 'update' });
    complete(true); await refresh;
    expect(m._findProvider('test', 'refresh').config).toMatchObject({ usageCount: 7, providerWeight: 4, needsRefresh: false, refreshCount: 0 });
    expect(m._findProvider('test', 'refresh').config.lastRefreshTime).toBeGreaterThan(0);
});

test('a preserved checkpoint repairs an old-writer counter reset; a lost checkpoint cannot prove an old generation', () => {
    const target = managed(), event = change(structuredClone(target), 'old-process');
    mergeRuntimeEvent(target, event, 0);
    const oldWriter = structuredClone(target); oldWriter.usageCount = 0;
    const restored = manager({ [type]: [oldWriter] }, { persistenceEnabled: true });
    expect(restored._findProvider(type, target.uuid).config.usageCount).toBe(8);
    expect(restored.applyRemoteProviderState(event)).toBe(false);
    delete oldWriter._runtimeState;
    const unproved = manager({ [type]: [oldWriter] }, { persistenceEnabled: true });
    expect(unproved.applyRemoteProviderState(event)).toBe(false);
    expect(unproved._findProvider(type, target.uuid).config.usageCount).toBe(0);
});

test('legacy execution state is fenced until the control bootstrap is durable and synchronized', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-bootstrap-synthetic-')); dirs.push(dir);
    const file = path.join(dir, 'pools.json'), pools = { [type]: [seed()] }; fs.writeFileSync(file, JSON.stringify(pools));
    const role = process.env.RUNTIME_WORKER_ROLE;
    let worker;
    try {
        process.env.RUNTIME_WORKER_ROLE = 'execution'; worker = manager(pools, { stateEventSink: () => {} });
    } finally {
        if (role === undefined) delete process.env.RUNTIME_WORKER_ROLE; else process.env.RUNTIME_WORKER_ROLE = role;
    }
    expect(worker.unprovenRuntimeProviders.has(`${type}/Test-2`)).toBe(true);
    const events = [];
    const control = manager(pools, { persistenceEnabled: true, configEventSink: event => events.push(event), globalConfig: { PROVIDER_POOLS_FILE_PATH: file } });
    await control.bootstrapRuntimeState();
    const disk = JSON.parse(fs.readFileSync(file))[type][0];
    expect(events).toHaveLength(1); expect(events[0].providers[0]._runtimeState.generation).toBe(disk._runtimeState.generation);
    worker.applyProviderConfigSync(events[0]);
    expect(worker.unprovenRuntimeProviders.size).toBe(0);
    expect(worker._findProvider(type, 'Test-2').config._runtimeState.generation).toBe(disk._runtimeState.generation);
});

test('quota buckets merge independently and a stale recovery cannot clear a newer cooldown even with a larger clock', () => {
    const target = managed(); target.codexQuotaHealth = { general: { isHealthy: false, version: 'old-quota', scheduledRecoveryTime: '2026-01-01T00:00:00Z' } };
    const recovery = structuredClone(target), otherBucket = structuredClone(target), staleRecovery = structuredClone(target);
    const baseline = runtimeSnapshot(recovery);
    recovery.codexQuotaHealth.general = { isHealthy: true, version: 'recovered', scheduledRecoveryTime: null };
    mergeRuntimeEvent(target, recordRuntimeChange(type, recovery, baseline, 'recovery', 0), 0);
    const otherBaseline = runtimeSnapshot(otherBucket);
    otherBucket.codexQuotaHealth.premium = { isHealthy: false, version: 'premium', scheduledRecoveryTime: '2027-01-01T00:00:00Z' };
    mergeRuntimeEvent(target, recordRuntimeChange(type, otherBucket, otherBaseline, 'other-bucket', 0), 0);
    expect(target.codexQuotaHealth.general.isHealthy).toBe(true);
    expect(target.codexQuotaHealth.premium.isHealthy).toBe(false);
    const fresh = structuredClone(target), freshBaseline = runtimeSnapshot(fresh);
    fresh.codexQuotaHealth.general = { isHealthy: false, version: 'new-quota', scheduledRecoveryTime: '2028-01-01T00:00:00Z' };
    mergeRuntimeEvent(target, recordRuntimeChange(type, fresh, freshBaseline, 'new-429', 0), 0);
    const staleBaseline = runtimeSnapshot(staleRecovery); staleRecovery._runtimeState.clock = 100;
    staleRecovery.codexQuotaHealth.general = { isHealthy: true, version: 'stale-recovery', scheduledRecoveryTime: null };
    mergeRuntimeEvent(target, recordRuntimeChange(type, staleRecovery, staleBaseline, 'late-recovery', 0), 0);
    expect(target.codexQuotaHealth.general).toMatchObject({ isHealthy: false, version: 'new-quota' });
});

test('cooldown deletion is a versioned tombstone; a later non-quota event cannot resurrect its old snapshot', () => {
    const target = managed(), worker = structuredClone(target), before = runtimeSnapshot(worker);
    worker.codexRateLimitCooldown = { general: { isCoolingDown: true, version: 'cooldown-1', updatedAt: '2026-12-01T00:00:00Z' } };
    const cooling = recordRuntimeChange(type, worker, before, 'source-a', 0); mergeRuntimeEvent(target, cooling, 0);
    const recovery = structuredClone(target), baseline = runtimeSnapshot(recovery);
    delete recovery.codexRateLimitCooldown.general;
    mergeRuntimeEvent(target, recordRuntimeChange(type, recovery, baseline, 'source-b', 0), 0);
    expect(target.codexRateLimitCooldown.general).toBeUndefined();
    const lateBaseline = runtimeSnapshot(worker); worker.usageCount++;
    mergeRuntimeEvent(target, recordRuntimeChange(type, worker, lateBaseline, 'source-a', 0), 0);
    expect(target.codexRateLimitCooldown.general).toBeUndefined(); expect(target.usageCount).toBe(8);
});

test('a runtime-only management save never invents a future policy revision for a restarted worker', () => {
    const control = manager({ [type]: [managed()] }, { persistenceEnabled: true });
    const disk = structuredClone(control.providerPools);
    control.mergeProviderPoolsForWrite(disk, { action: 'sync', runtimeOnly: true });
    expect(disk[type][0]._runtimeState.policyRevision).toBe(control.providerConfigRevision);
    const restarted = manager(disk, { stateEventSink: () => {} });
    restarted.markProviderRequestSucceeded(type, restarted.captureProviderConfig(restarted._findProvider(type, 'Test-2').config));
    const event = restarted.pendingStateEvents.get(type).get('Test-2');
    expect(control.applyRemoteProviderState(event)).toBe(true);
    expect(control._findProvider(type, 'Test-2').config.usageCount).toBe(8);
});

import { admitProviderFile } from '../src/runtime/provider-runtime-admission.js';
import { runtimeStateScope } from '../src/runtime/provider-runtime-state.js';

async function protectedManager(seedPools) {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(), 'protected-pool-')); dirs.push(dir);
    const file=path.join(dir,'pools.json'),cfg={ PROVIDER_POOLS_FILE_PATH:file };
    fs.writeFileSync(file,JSON.stringify(seedPools));
    const open=async()=>{
        const {pools,proof}=await admitProviderFile({file,role:'control'});
        const env=process.env.RUNTIME_MULTI_WORKER_ENABLED;
        try {
            process.env.RUNTIME_MULTI_WORKER_ENABLED='true';
            const m=manager(pools,{globalConfig:cfg,persistenceEnabled:true,runtimeAdmission:proof});
            expect(m.protectedRuntime).toBe(true);return m;
        } finally {
            if (env===undefined)delete process.env.RUNTIME_MULTI_WORKER_ENABLED;
            else process.env.RUNTIME_MULTI_WORKER_ENABLED=env;
        }
    };
    return {file,cfg,open,m:await open()};
}
test.each(['memory','delay','persisted'])('protected boot and PUT preserve pending events and remain restartable (%s)', async order=>{
    const {file,cfg,m,open}=await protectedManager({[type]:[{...seed(),uuid:'Test-1'},seed()]});
    const event=change(structuredClone(m._findProvider(type,'Test-2').config),'synthetic-execution');
    if(order!=='delay')expect(m.applyRemoteProviderState(event)).toBe(true);
    if(order==='persisted') await m.flushPendingSaves({throwOnError:true});
    const req=Readable.from([JSON.stringify({providerConfig:{customName:'after',supportedModels:['gpt-6.3-astra'],_runtimeState:{generation:'untrusted'}}})]);
    const res={writeHead:jest.fn(),end:jest.fn()};
    await handleUpdateProvider(req,res,cfg,m,type,'Test-1');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(res.end.mock.calls[0][0]).provider).not.toHaveProperty('_runtimeState');
    if(order==='delay')expect(m.applyRemoteProviderState(event)).toBe(true);
    await m.flushPendingSaves({throwOnError:true});
    const disk=JSON.parse(fs.readFileSync(file));
    expect(disk[type][1]).toMatchObject({usageCount:8,isHealthy:false});
    expect(disk[type][0]._runtimeState.generation).not.toBe('untrusted');
    expect((await open())._findProvider(type,'Test-2').config.usageCount).toBe(8);
});
test('protected controls admit an explicit addition, isolate archive and restoration, and reject an old refresh',async()=>{
    const {file,m,open}=await protectedManager({[type]:[seed()]});
    const captured=m.captureProviderConfig(m._findProvider(type,'Test-2').config);
    const firstScope=runtimeStateScope(captured);
    const publish=(rows,action,changedUuids)=>{
        const merged=m.mergeProviderPoolsForWrite({[type]:rows},{providerType:type,action,changedUuids});
        fs.writeFileSync(file,JSON.stringify(merged));
        return m.publishProviderConfig(type,merged[type],{action,changedUuids});
    };
    expect(publish([...JSON.parse(fs.readFileSync(file))[type],{...seed(),uuid:'new-id'}],'add',['new-id']).applied).toBe(true);
    const archive=JSON.parse(fs.readFileSync(file))[type];
    Object.assign(archive[0],{isArchived:true,isDisabled:true});
    expect(publish(archive,'archive',['Test-2']).applied).toBe(true);
    const restore=JSON.parse(fs.readFileSync(file))[type];
    Object.assign(restore[0],{isArchived:false,needsRefresh:true});
    expect(publish(restore,'restore',['Test-2']).applied).toBe(true);
    const current=m._findProvider(type,'Test-2').config;
    expect(current._runtimeState.generation).not.toBe(captured._runtimeState.generation);
    expect(runtimeStateScope(current)).toBe(firstScope);
    current.needsRefresh=true;
    m.resetProviderRefreshStatus(type,'Test-2',captured);expect(current.needsRefresh).toBe(true);
    const fresh=m.captureProviderConfig(current);
    m.resetProviderRefreshStatus(type,'Test-2',fresh);
    expect(current.needsRefresh).toBe(false);
    expect(current._runtimeState.generation).toBe(fresh._runtimeState.generation);
    await m.flushPendingSaves({throwOnError:true});
    expect((await open())._findProvider(type,'Test-2').config.usageCount).toBe(7);
});

test('a policy save in one type never advances a different type on disk or on a single-worker restart',async()=>{
    const other='openai-codex-oauth';
    const {file,cfg,m,open}=await protectedManager({[type]:[seed()],[other]:[{uuid:'other',usageCount:7,errorCount:0,isHealthy:true}]});
    const request=Readable.from([JSON.stringify({providerConfig:{customName:'changed'}})]);
    const res={writeHead:jest.fn(),end:jest.fn()};
    await handleUpdateProvider(request,res,cfg,m,type,'Test-2');
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    await m.flushPendingSaves({waitForAck:true});
    const disk=JSON.parse(fs.readFileSync(file));
    expect(disk[other][0]._runtimeState.policyRevision).toBe(0);
    expect(disk[type][0]._runtimeState.policyRevision).toBe(1);
    const resumed=await open();expect(resumed.providerConfigRevision).toBe(1);
    expect(resumed.providerPools[other][0]._runtimeState.policyRevision).toBe(0);
});
test('same principal keeps both newly received consumption and a new error during reauthorization',async()=>{
    const key='openai-codex-oauth',uuid='principal';
    const {file,m}=await protectedManager({[key]:[{uuid,codexAccountKey:'synthetic',usageCount:7,isHealthy:true,errorCount:0}]});
    const live=m._findProvider(key,uuid).config;
    const pending={...change(structuredClone(live),'delayed-worker'), providerType:key};
    const options={action:'reauthorize',providerType:key,changedUuids:[uuid]};
    const next=JSON.parse(fs.readFileSync(file));
    next[key][0].CODEX_OAUTH_CREDS_FILE_PATH='synthetic-path';
    m.mergeProviderPoolsForWrite(next,options);
    expect(m.applyRemoteProviderState(pending)).toBe(true);
    m.publishProviderConfig(key,next[key],options);
    const final=m._findProvider(key,uuid).config;
    expect(final.usageCount).toBe(8);expect(final.isHealthy).toBe(false);
    expect(final._runtimeState.generation).not.toBe(live._runtimeState.generation);
});

test('explicit protected health reset preserves current consumption, quota and other identities across restart', async()=>{
    const key='openai-codex-oauth';
    const quota={remaining:0,resetAt:'2027-01-01T00:00:00Z'};
    const first={uuid:'bad',codexAccountKey:'same',isHealthy:false,needsRefresh:true,refreshCount:3,
        usageCount:7,errorCount:3,scheduledRecoveryTime:'2027-01-01T00:00:00Z',codexQuotaHealth:quota};
    const other={uuid:'good',usageCount:5,isHealthy:true,errorCount:0};
    const archived={...first,uuid:'archive',isArchived:true};
    const {file,cfg,m,open}=await protectedManager({[key]:[first,other,archived]});
    const captures=m.providerPools[key].map(c=>m.captureProviderConfig(c));
    const pending={...change(structuredClone(captures[0]),'completed-worker'),providerType:key};
    expect(m.applyRemoteProviderState(pending)).toBe(true);
    const response={writeHead:jest.fn(),end:jest.fn()};
    await handleResetProviderHealth({},response,cfg,m,key);
    expect(response.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(response.end.mock.calls[0][0])).toMatchObject({success:true,resetCount:1,totalCount:3});
    await m.flushPendingSaves({waitForAck:true});
    const [after,good,cold]=JSON.parse(fs.readFileSync(file))[key];
    expect(after).toMatchObject({isHealthy:true,needsRefresh:false,usageCount:8,errorCount:0,
        refreshCount:0,scheduledRecoveryTime:null,codexQuotaHealth:quota});
    expect(after._runtimeState.generation).not.toBe(captures[0]._runtimeState.generation);
    expect(runtimeStateScope(after)).toBe(runtimeStateScope(captures[0]));
    expect(good._runtimeState.generation).toBe(captures[1]._runtimeState.generation);
    expect(cold._runtimeState.generation).toBe(captures[2]._runtimeState.generation);
    expect(cold).toMatchObject(archived);
    const boot=await open();
    expect(boot._findProvider(key,'bad').config).toMatchObject({isHealthy:true,errorCount:0,usageCount:8});
    expect(boot.applyRemoteProviderState(pending)).toBe(false);
});
test('protected full-file management cannot drop a different type or silently remove the last busy row',async()=>{
    const other='openai-codex-oauth';
    const {file,m}=await protectedManager({[type]:[seed()],[other]:[{uuid:'other',usageCount:7,errorCount:0,isHealthy:true}]});
    const disk=JSON.parse(fs.readFileSync(file));
    expect(()=>m.mergeProviderPoolsForWrite({[type]:disk[type]},{action:'update',providerType:type})).toThrow();
    expect(()=>m.mergeProviderPoolsForWrite({[type]:disk[type]},{action:'delete',providerType:type,changedUuids:['Test-2']})).toThrow();
    m.coordination={instance:'synthetic'};
    expect(()=>m.mergeProviderPoolsForWrite({[type]:disk[type]},{action:'delete',providerType:other,changedUuids:['other']})).toThrow();
    expect(()=>m.mergeProviderPoolsForWrite(disk,{action:'reset_health',providerType:type,changedUuids:['Test-2']})).toThrow();
});
test('protected manual UUID change explains the conflict without opening a new scope', async()=>{
    const {file,cfg,m}=await protectedManager({[type]:[{...seed(),isHealthy:false}]});
    const before=fs.readFileSync(file);
    for(const handler of [handleRefreshProviderUuid,handleRefreshUnhealthyUuids]){
        const response={writeHead:jest.fn(),end:jest.fn()};
        await handler({},response,cfg,m,type,'Test-2');
        expect(response.writeHead.mock.calls[0][0]).toBe(409);
        expect(fs.readFileSync(file)).toEqual(before);
    }
});

test('new verified Codex principal keeps the scheduling manifest and leaves the old health and cooldown behind',async()=>{
    const type='openai-codex-oauth',uuid='codex-account';
    const policy={identity:'legacy',identityVersion:'0.175.0',retryPolicy:'legacy',session:null,timeContext:'proxy',
        providerWeight:2,nonLunaWeight:9,concurrencyLimit:0,rpmLimit:180,codexAllowNonLuna:false,
        nonLunaConcurrencyLimit:null,nonLunaRpmLimit:null,lunaConcurrencyLimit:5,lunaRpmLimit:55,
        notSupportedModels:['gpt-example']};
    const seed={uuid,...policy,codexAccountKey:'old-principal',usageCount:7,isHealthy:false,errorCount:1,
        codexQuotaHealth:{blocked:true},codexRateLimitCooldown:{until:123456}};
    const {file,m,open}=await protectedManager({[type]:[seed]});
    const pools=JSON.parse(fs.readFileSync(file));
    const before=m.captureProviderConfig(m._findProvider(type,uuid).config);
    pools[type][0].codexAccountKey='new-principal';
    const options={action:'reauthorize',providerType:type,changedUuids:[uuid]};
    m.mergeProviderPoolsForWrite(pools,options);
    fs.writeFileSync(file,JSON.stringify(pools));
    m.publishProviderConfig(type,pools[type],options);
    await m.flushPendingSaves({waitForAck:true});
    const after=(await open())._findProvider(type,uuid).config;
    expect(after).toMatchObject({...policy,usageCount:7,isHealthy:true,errorCount:0,codexAccountKey:'new-principal'});
    expect(after.codexQuotaHealth).toBeUndefined();
    expect(after.codexRateLimitCooldown).toBeUndefined();
    expect(runtimeStateScope(after)).not.toBe(runtimeStateScope(before));
});
test('group overrides may explicitly select inheritance but never invalid capacity',async()=>{
    const key='openai-codex-oauth',uuid='one';
    const {m,file}=await protectedManager({[key]:[{uuid,isHealthy:true,errorCount:0,usageCount:7}]});
    const merge=fields=>{
        const pools=JSON.parse(fs.readFileSync(file));
        Object.assign(pools[key][0],fields);
        return m.mergeProviderPoolsForWrite(pools,{action:'update',providerType:key,changedUuids:[uuid]});
    };
    for(const field of ['lunaRpmLimit','lunaConcurrencyLimit','nonLunaRpmLimit','nonLunaConcurrencyLimit']){
        expect(merge({[field]:null})[key][0][field]).toBeNull();
        expect(merge({[field]:2})[key][0][field]).toBe(2);
        for(const value of [-1,1.5,Number.MAX_SAFE_INTEGER+1])expect(()=>merge({[field]:value})).toThrow();
    }
});

import { tryHoldProviders, endProviderHold } from '../src/runtime/provider-transition.js';
test.each(['openai-codex-oauth','gemini-antigravity'])('held %s cannot recover quota or start a token refresh', async key=>{
    const elapsed = '2020-01-01T00:00:00Z';
    const quota = key === 'openai-codex-oauth'
        ? { codexQuotaHealth: { bucket: { isHealthy: false, scheduledRecoveryTime: elapsed } },
            codexRateLimitCooldown: { bucket: { isCoolingDown: true, scheduledRecoveryTime: elapsed } } }
        : { antigravityQuotaHealth: { families: { family: { isHealthy:false, scheduledRecoveryTime:elapsed } },
            models: { model: { isHealthy:false, scheduledRecoveryTime:elapsed } } } };
    const {m} = await protectedManager({[key]:[{ uuid:'held',usageCount:7,isHealthy:true,errorCount:0,...quota }]});
    m.coordination = { instance:'test',ready:true,activeLeases:new Map() };
    const row=m._findProvider(key,'held');
    const before=structuredClone(row.config);
    const factory=m.serviceAdapterFactory=jest.fn(()=>({refreshToken:jest.fn(async()=>{})}));
    const gate={id:'one',providerType:key,uuids:['held']};
    expect(tryHoldProviders(m,gate)).toBe(true);
    try {
        m._checkAndRecoverScheduledProviders(key);
        expect(await m.refreshNode(key,'held')).toBe(false);
        m._enqueueRefreshImmediate(key,row,true);
        expect(await m._refreshNodeToken(key,row,true)).toBe(false);
        expect(factory).not.toHaveBeenCalled();
        expect(row.config).toEqual(before);
        expect(m.getProviderStateBacklog().pending).toBe(0);
    } finally {endProviderHold(m,gate.id);}
});
test('an unexpected cross-generation event retains its pending contribution and quarantines the stale account',async()=>{
    const {m}=await protectedManager({[type]:[seed()]});
    m.persistenceEnabled=false;
    const before=m.captureProviderConfig(m._findProvider(type,'Test-2').config);
    m.markProviderRequestSucceeded(type,before);
    expect(m.getProviderStateBacklog().pending).toBe(1);
    const fresh=mergeProviderPolicy(type,before,{...before,isArchived:true,isDisabled:true},{action:'archive',revision:1});
    const sync={type:'provider_config_sync',revision:1,providerType:type,providers:[fresh]};
    expect(m.applyProviderConfigSync(sync).applied).toBe(false);
    expect(m.getProviderStateBacklog()).toMatchObject({pending:1,failed:true});
    expect(m.isSelectableRuntime(type,'Test-2')).toBe(false);
    expect(await m._getHealthyProvidersForType(type,null)).toEqual([]);
    expect(m._findProvider(type,'Test-2').config.usageCount).toBe(8);
});
