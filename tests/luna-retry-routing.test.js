import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import requestContext from '../src/utils/context.js';
import logger from '../src/utils/logger.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { beginRequestAttempt, finishRequestAttempt } from '../src/utils/request-attempts.js';
import { LunaRetryGuard, lunaEgressGroup, reserveLunaInternalRetry } from '../src/runtime/luna-retry-guard.js';

jest.mock('../src/utils/logger.js', () => ({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null}}));
jest.mock('../src/providers/adapter.js', () => ({getServiceAdapter:jest.fn(c=>({providerUuid:c.uuid,config:c})),getRegisteredProviders:()=>['openai-codex-oauth'],invalidateServiceAdapter:jest.fn(),serviceInstances:{}}));
jest.mock('../src/utils/proxy-pool-store.js', () => ({assertCodexProxyBinding:jest.fn(),assertVerifiedCodexProxy:jest.fn()}));
import { initApiService, getProviderPoolManager, getCodexNoContentAlternative, getApiServiceWithFallback, getCodexRpmAlternative } from '../src/services/service-manager.js';

const type='openai-codex-oauth', model='gpt-6-luna';
const p=(uuid,proxy,extra={})=>({uuid,codexAccountKey:`account-${uuid}`,PROXY_ID:proxy,lastKnownCodexPlan:'pro',supportedModels:[model,'gpt-6-sol'],...extra});
let temp, manager, config, guard;
beforeEach(async()=>{
    temp=fs.mkdtempSync(path.join(os.tmpdir(),'luna-retry-routing-'));
    config={MODEL_PROVIDER:type,PROVIDER_POOLS_FILE_PATH:path.join(temp,'pools.json'),CODEX_RETRY_AUDIT_DIR:path.join(temp,'retry'),
        potluckApiKey:'synthetic-test-only',potluckKeyData:{id:'synthetic-key',routingMode:'pool',queueTimeoutMs:10000},
        _codexCacheAffinityScope:{sessionId:'luna-fixture'},
        providerPools:{[type]:[p('a','exit-a'),p('b','exit-a'),p('c','exit-b')]},
        lunaRetry:{egressMode:'enforce',budgetMode:'off'}};
    await initApiService(config,false,{persistenceEnabled:false});
    manager=getProviderPoolManager(); manager.coordination=null;
    for(const entry of manager.providerStatus[type])Object.assign(entry.state,{activeCount:0,waitingCount:0,queue:[],groupActiveCounts:{}});
    guard=manager.getLunaRetryGuard();
    jest.spyOn(guard,'call').mockImplementation(async(op,payload)=>{
        if(op==='snapshot')return {candidates:Object.fromEntries(payload.candidates.map(c=>[c.uuid,{level:'healthy',free:10,probeBusy:false}]))};
        if(op==='reserve')return {allowed:true,reserved:true,reason:'retry_budget_available',budgetRemaining:2};
        return {ok:true};
    });
});
afterEach(()=>{
    jest.restoreAllMocks();
    if(manager?.saveTimer)clearTimeout(manager.saveTimer);
    manager?.pendingSaves?.clear();
    fs.rmSync(temp,{recursive:true,force:true});
});
const alternative=(extra={})=>getCodexNoContentAlternative(config,model,{providerType:type,providerUuid:'a',retryCause:'timeout',allowExpiredDeadline:true,...extra});

test.each(['rebind','remove','earlier-source-removed','during-await'])(
 'sent identity survives asynchronous retry source mutation (%s)',async mode=>{
 await scoped(async store=>{
  store.providerRpmExcludedUuids=['a'];store.providerRpmExcludedAccounts=new Set(['account-a']);
  const providers=manager.providerStatus[type], b=providers.find(p=>p.uuid==='b'),c=providers.find(p=>p.uuid==='c');
  // b has already sent as account-b. The pool can now move that identity to c.
  c.config.codexAccountKey='ACCOUNT-B';
  if(mode==='during-await'){
   b.config.codexAccountKey='account-b';
   queueMicrotask(()=>{b.config.codexAccountKey='new-b';});
  }else if(mode==='remove')manager.providerStatus[type]=providers.filter(p=>p!==b);
  else b.config.codexAccountKey='new-b';
  if(mode==='earlier-source-removed')manager.providerStatus[type]=providers.filter(p=>p.uuid!=='a');
  const result=await alternative({providerUuid:'b',accountIdentity:'account-b'}).catch(error=>error.noContentReason);
  expect(result).toEqual(expect.any(String));
  expect(store.providerRpmExcludedAccounts.has('account-b')).toBe(true);
  expect(providers.every(p=>p.state.activeCount===0)).toBe(true);
 });
});

test.each([
 ['gpt-5.6-luna-fast','gpt-5.6-luna'],
 ['gpt-5.6-luna','gpt-5.6-luna'],
 ['gpt-6-luna','gpt-6-luna']
])('post-send validation binds the wire model of %s and rejects changed bindings',async (requested,wire)=>{
 await scoped(async store=>{
  jest.spyOn(guard,'enabled').mockReturnValue(false);
  const providers=manager.providerStatus[type];
  for (const {config:p} of providers) p.supportedModels=[...new Set([...p.supportedModels,requested,wire])];
  store.providerRpmExcludedUuids=['a'];
  store.providerRpmExcludedAccounts=new Set(['account-a']);
  const selected=await getCodexNoContentAlternative(config,requested,{
   providerType:type,providerUuid:'b',accountIdentity:'account-b',allowExpiredDeadline:true
  });
  try {
   expect(selected.uuid).toBe('c');
   expect(selected.validTarget(selected.serviceConfig,wire)).toBe(true);
   expect(selected.validTarget(selected.serviceConfig,'wrong-wire-model')).toBe(false);
   manager._findProvider(type,'c').config.codexAccountKey='other-identity';
   expect(selected.validTarget(selected.serviceConfig,wire)).toBe(false);
  } finally {await manager.releaseAccountSlot(type,selected.uuid);}
 });
});

test.each(['grant-rebind','permit-rebind','ordinary'])(
 'post-send alternative retains its destination snapshot (%s)',async mode=>{
 await scoped(async()=>{
  jest.spyOn(guard,'enabled').mockReturnValue(false);
  const providers=manager.providerStatus[type];
  const acquire=manager.acquireSlotWithFallback.bind(manager);
  if(mode==='grant-rebind')jest.spyOn(manager,'acquireSlotWithFallback').mockImplementationOnce(async(...args)=>{
   const result=await acquire(...args);
   manager.providerStatus[type]=providers.map(p=>p.uuid===result.config.uuid?{...p,config:{...p.config,codexAccountKey:'account-a'}}:p);
   return result;
  });
  const pending=alternative({accountIdentity:'account-a'});
  if(mode==='grant-rebind'){
   await expect(pending).rejects.toMatchObject({noContentReason:'no_immediate_account'});
   expect(providers.every(p=>p.state.activeCount===0)).toBe(true);return;
  }
  const result=await pending;
  expect(result.validTarget()).toBe(true);
  if(mode==='permit-rebind'){
   manager.providerStatus[type]=providers.map(p=>p.uuid===result.uuid?{...p,config:{...p.config,codexAccountKey:'account-a'}}:p);
   expect(result.validTarget()).toBe(false);
  }
  await manager.releaseAccountSlot(type,result.uuid);
 });
});

test('late telemetry and release failures emit only the two fixed warnings once after request audit', async () => {
    const store={requestAudit:{}};
    logger.warn.mockClear();
    const err = new Error('synthetic-private-diagnostic');
    await guard.track(Promise.reject(err),store);
    await guard.track(Promise.reject(err),store);
    guard.call.mockRejectedValueOnce(err);
    const permit=guard.resource('release',{token:'synthetic-private-reservation'},null,store);
    await Promise.all([permit.release(),permit.release()]);
    expect(store).toMatchObject({lunaRetryTelemetryFailed:true,lunaRetryReleaseUncertain:true});
    expect(logger.warn.mock.calls).toEqual([['[LunaRetry] lunaRetryTelemetryFailed'],['[LunaRetry] lunaRetryReleaseUncertain']]);
    expect(store.providerLeaseScope.pending.size).toBe(0);
});
async function scoped(fn,store={requestAudit:{}}){return requestContext.run(store,async()=>{try{return await fn(store);}finally{await closeProviderLeaseScope(store);}});}

describe('Luna primary RPM admission',()=>{
    const select=()=>getCodexRpmAlternative(config,model,{providerType:type,providerUuid:'a',accountIdentity:'account-a',deniedAccountKey:'ACCOUNT-A',excludeProviderUuids:['a']});
    function primary(fn) {
        return scoped(async store=>{
            store.lunaDeadline={startedAt:performance.now(),controller:new AbortController()};
            store.codexNoContentPolicy={startedAt:performance.now(),sends:0,retried:false};
            store.providerQueueDeadlineAt=Date.now()+10000;
            config._codexRouteResult={routingMode:'pool',selectedProviderUuid:'a',actualProviderType:type};
            config.GPT_MIXED_ROUTING_ENABLED=true;
            return fn(store);
        });
    }
    test.each([undefined,'other'])('identity missing or changed at source (%s) does not hand off',async deniedAccountKey=>{
        const acquire=jest.spyOn(manager,'acquireSlotWithFallback');
        await primary(async()=>{
            expect(await getCodexRpmAlternative(config,model,{providerType:type,providerUuid:'a',
                accountIdentity:'account-a',deniedAccountKey})).toBeNull();
            expect(acquire).not.toHaveBeenCalled();
        });
    });
    test.each(['fixed','restricted','continuation','sent','mixed'])('does not widen %s routes',async mode=>{
        const acquire=jest.spyOn(manager,'acquireSlotWithFallback');
        await primary(async store=>{
            if(mode==='sent') store.codexNoContentPolicy.sends=1;
            else if(mode==='mixed') store.gptMixedState={selection:{providerType:'openaiResponses-custom'}};
            else if(mode==='continuation') store.gptRequestPolicy={previousResponseId:'synthetic'};
            else config.potluckKeyData.routingMode=mode;
            expect(await select()).toBeNull();
            expect(acquire).not.toHaveBeenCalled();
        });
    });
    test('a second UUID for the old account is ineligible',async()=>{
        manager.providerStatus[type].find(x=>x.uuid==='b').config.codexAccountKey='ACCOUNT-A';
        const c=manager.providerStatus[type].find(x=>x.uuid==='c');
        await primary(async store=>{
            const result=await select();
            expect(result.uuid).toBe('c');
            expect(store.lunaRetryIsRetry).not.toBe(true);
            expect(config._codexRouteResult).toMatchObject({selectedProviderUuid:'c',accountIdentity:'account-c',
                actualProviderType:type,actualModel:model,consistencyStatus:'consistent'});
            expect(guard.call.mock.calls.filter(([op])=>op==='reserve')).toHaveLength(0);
            await manager.releaseAccountSlot(type,result.uuid);
            expect(c.state.activeCount).toBe(0);
        });
    });
    test.each(['unknown','remapped','expired','saturated'])('no usable alternate (%s) cannot escape to mixed routing',async kind=>{
        const b=manager.providerStatus[type].find(x=>x.uuid==='b');
        const c=manager.providerStatus[type].find(x=>x.uuid==='c');
        c.config.codexAccountKey='ACCOUNT-A';
        if(kind==='unknown') delete b.config.codexAccountKey;
        if(kind==='remapped') b.config.codexModelRemap={[model]:'gpt-5.6-luna'};
        if(kind==='saturated') {
            Object.assign(b.config,{concurrencyLimit:1,queueLimit:10});
            b.state.activeCount=1;
        }
        await primary(async store=>{
            if(kind==='expired') store.providerQueueDeadlineAt=Date.now()-1;
            const deadline=store.providerQueueDeadlineAt;
            await expect(select()).rejects.toBeDefined();
            expect(config._codexRouteResult.selectedProviderUuid).toBe('a');
            expect(config.MODEL_PROVIDER).toBe(type);
            expect(store.providerQueueDeadlineAt).toBe(deadline);
            expect(b.state.waitingCount).toBe(0);
            expect(b.state.activeCount).toBe(kind==='saturated'?1:0);
            expect(c.state.activeCount).toBe(0);
        });
    });
    test.each(['remove','replace'])('keeps a rejected identity across a second selection after %s',async mode=>{
        const providers=manager.providerStatus[type];
        providers.find(p=>p.uuid==='c').config.codexAccountKey='ACCOUNT-A';
        await primary(async()=>{
            const first=await select();
            expect(first.uuid).toBe('b');
            await manager.releaseAccountSlot(type,first.uuid);
            const original=providers.find(p=>p.uuid==='a');
            if(mode==='remove') manager.providerStatus[type]=providers.filter(p=>p!==original);
            else original.config.codexAccountKey='new-a';
            const second=await getCodexRpmAlternative(config,model,{providerType:type,providerUuid:'b',
                accountIdentity:'account-b',deniedAccountKey:'account-b',excludeProviderUuids:['a','b']}).catch(error=>error.noContentReason);
            expect(second).toBe('no_different_account');
            expect(providers.every(p=>p.state.activeCount===0)).toBe(true);
        });
    });
    test.each(['identity','generation','model','adapter'])('a stale %s during selection releases the new slot',async change=>{
        manager.providerStatus[type].find(p=>p.uuid==='c').config.codexAccountKey='account-a';
        const acquire=manager.acquireSlotWithFallback.bind(manager);
        const original=manager.providerStatus[type];
        const release=jest.spyOn(manager,'_releaseLocalAccountSlot');
        await primary(async()=>{
            jest.spyOn(manager,'acquireSlotWithFallback').mockImplementationOnce(async(...args)=>{
                const result=await acquire(...args);
                const updated={...result.config};
                if(change==='identity') updated.codexAccountKey='account-a';
                if(change==='model') updated.codexModelRemap={[model]:'gpt-5.6-luna'};
                if(change==='generation') updated._runtimeState={...updated._runtimeState,generation:'changed'};
                if(change==='adapter') jest.requireMock('../src/providers/adapter.js').getServiceAdapter.mockImplementationOnce(c=>({
                    config:c,codexApiService:{config:{...c,codexAccountKey:'account-a'}}
                }));
                manager.providerStatus[type]=original.map(p=>p.uuid==='b'?{...p,config:updated}:p);
                return result;
            });
            await expect(select()).rejects.toMatchObject({noContentReason:'no_different_account'});
            expect(release).toHaveBeenCalledTimes(1);
            expect(original.every(p=>p.state.activeCount===0)).toBe(true);
            expect(config._codexRouteResult.selectedProviderUuid).toBe('a');
        });
    });
    test('a late local grant is returned once, preserving the original route and deadline',async()=>{
        const acquire=manager.acquireSlotWithFallback.bind(manager);
        const release=jest.spyOn(manager,'_releaseLocalAccountSlot');
        await primary(async store=>{
            jest.spyOn(manager,'acquireSlotWithFallback').mockImplementationOnce(async(...args)=>{
                const result=await acquire(...args);
                store.lunaDeadline.controller.abort();
                return result;
            });
            await expect(select()).rejects.toMatchObject({code:'REQUEST_ABORTED'});
            expect(config._codexRouteResult.selectedProviderUuid).toBe('a');
            expect(manager.providerStatus[type].every(p=>p.state.activeCount===0)).toBe(true);
            expect(release).toHaveBeenCalledTimes(1);
        });
    });
});

test('prefers a different actual account and fixed exit while retaining the original queue deadline',async()=>{
    // Force the legacy local selection to choose b if both b and c are exposed.
    jest.spyOn(manager,'_selectCodexHotShardProvider').mockImplementation(async candidates=>candidates.find(x=>x.uuid==='b')||candidates[0]);
    await scoped(async store=>{
        store.providerQueueDeadlineAt=Date.now()-5000;
        const deadline=store.providerQueueDeadlineAt, result=await alternative();
        expect(result.uuid).toBe('c'); expect(store.providerQueueDeadlineAt).toBe(deadline);
        expect(store.requestAudit.lunaRouting).toMatchObject({sourceGroup:lunaEgressGroup({PROXY_ID:'exit-a'}),targetGroup:lunaEgressGroup({PROXY_ID:'exit-b'}),crossGroup:true,reason:'cross_egress_retry'});
        expect(JSON.stringify(store.requestAudit.lunaRouting)).not.toMatch(/exit-a|exit-b|account-/);
        await manager.releaseAccountSlot(type,result.uuid);
    });
});

test('same-exit healthy account is an immediate fallback when another exit has no capacity',async()=>{
    const c=manager.providerStatus[type].find(x=>x.uuid==='c');c.config.concurrencyLimit=1;c.state.activeCount=1;
    await scoped(async store=>{
        const start=Date.now(), result=await alternative();
        expect(result.uuid).toBe('b');expect(Date.now()-start).toBeLessThan(750);
        expect(store.requestAudit.lunaRouting).toMatchObject({crossGroup:false,reason:'same_egress_capacity_fallback'});
        expect(c.state.activeCount).toBe(1); await manager.releaseAccountSlot(type,result.uuid);
    });
});

test('an open exit group is avoided and a busy healthy exit never starts an alternate queue',async()=>{
    const c=manager.providerStatus[type].find(x=>x.uuid==='c');c.config.concurrencyLimit=1;c.config.queueLimit=10;c.state.activeCount=1;
    guard.call.mockImplementation(async(op,payload)=>op==='snapshot'?{candidates:Object.fromEntries(payload.candidates.map(c=>[c.uuid,{level:c.uuid==='b'?'open':'healthy',free:1}]))}:{ok:true});
    await scoped(async store=>{
        await expect(alternative()).rejects.toMatchObject({noContentReason:'no_immediate_account'});
        expect(c.state.waitingCount).toBe(0);expect(c.state.queue).toHaveLength(0);
        expect(store.requestAudit.lunaRouting.reason).toBe('retry_no_immediate_capacity');
    });
});

test('all UUID aliases of the same canonical account are excluded across exits',async()=>{
    manager.providerStatus[type].find(x=>x.uuid==='c').config.codexAccountKey='ACCOUNT-A';
    await scoped(async()=>{const result=await alternative();expect(result.uuid).toBe('b');await manager.releaseAccountSlot(type,'b');});
});

test.each(['shadow','off'])('egress %s with retry preference off keeps the existing account selection',async mode=>{
    Object.assign(config.lunaRetry,{egressMode:mode,retryEgressMode:'off'});
    jest.spyOn(manager,'_selectCodexHotShardProvider').mockImplementation(async candidates=>candidates.find(x=>x.uuid==='b')||candidates[0]);
    await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe('b');await manager.releaseAccountSlot(type,r.uuid);});
});

describe('retryEgressMode prefer with observed-only egress health',()=>{
    const levels=map=>guard.call.mockImplementation(async(op,payload)=>op==='snapshot'
        ?{candidates:Object.fromEntries(payload.candidates.map(c=>[c.uuid,{level:map[c.uuid]||'healthy',free:10}]))}
        :op==='reserve'?{allowed:true,reserved:true,reason:'retry_budget_available',budgetRemaining:2}:{ok:true});
    const preferB=()=>jest.spyOn(manager,'_selectCodexHotShardProvider').mockImplementation(async c=>c.find(x=>x.uuid==='b')||c[0]);
    beforeEach(()=>{config.lunaRetry={egressMode:'shadow',budgetMode:'shadow',retryEgressMode:'prefer'};});
    test('picks an account on another exit and reports an actual cross-exit switch',async()=>{
        preferB();
        await scoped(async store=>{const r=await alternative();expect(r.uuid).toBe('c');
            expect(store.requestAudit.lunaRouting.crossGroup).toBe(true);await manager.releaseAccountSlot(type,r.uuid);});
    });
    test('falls back to the source exit when every other exit is full',async()=>{
        const c=manager.providerStatus[type].find(x=>x.uuid==='c');c.config.concurrencyLimit=1;c.state.activeCount=1;
        await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe('b');expect(c.state.activeCount).toBe(1);await manager.releaseAccountSlot(type,r.uuid);});
    });
    test.each(['suspect','open','half_open'])('tries a healthy exit before another %s exit',async level=>{
        const d=manager.providerStatus[type].find(x=>x.uuid==='b');d.config.PROXY_ID='exit-c';levels({b:level});preferB();
        await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe('c');await manager.releaseAccountSlot(type,r.uuid);});
    });
    test('still prefers another exit when health observation is unavailable',async()=>{
        guard.call.mockImplementation(async op=>{if(op==='snapshot')throw new Error('synthetic');return {allowed:true,reserved:true,ok:true};});preferB();
        await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe('c');await manager.releaseAccountSlot(type,r.uuid);});
    });
    test.each([['prefer','c'],['off','b']])('with enforced health and retryEgressMode %s a suspect other exit versus the healthy source exit picks %p',async(retryEgressMode,expected)=>{
        config.lunaRetry={egressMode:'enforce',budgetMode:'off',retryEgressMode};levels({c:'suspect'});
        await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe(expected);await manager.releaseAccountSlot(type,r.uuid);});
    });
    test('enforced health still excludes an open exit under prefer',async()=>{
        config.lunaRetry={egressMode:'enforce',budgetMode:'off',retryEgressMode:'prefer'};levels({c:'open'});
        await scoped(async()=>{const r=await alternative();expect(r.uuid).toBe('b');await manager.releaseAccountSlot(type,r.uuid);});
    });
    test('works with both other policies off and never ranks first dispatch',async()=>{
        config.lunaRetry={retryEgressMode:'prefer'};preferB();
        await scoped(async store=>{
            const providers=manager.providerStatus[type];expect(await guard.filterPrimary(providers)).toBe(providers);
            expect(store.lunaPrimaryHealthRanks).toBeUndefined();
            const r=await alternative();expect(r.uuid).toBe('c');await manager.releaseAccountSlot(type,r.uuid);
        });
    });
    test('is the default when no policy is configured',async()=>{
        delete config.lunaRetry;preferB();
        await scoped(async store=>{const r=await alternative();expect(r.uuid).toBe('c');
            expect(store.requestAudit.lunaRouting.crossGroup).toBe(true);await manager.releaseAccountSlot(type,r.uuid);});
    });
    test.each(['timeout','ECONNRESET'])('default preference never waits for shared telemetry on first dispatch or %s retry',async retryCause=>{
        delete config.lunaRetry;
        guard.call.mockImplementation(()=>new Promise(()=>{}));
        await scoped(async store=>{
            const providers=manager.providerStatus[type];
            expect(await guard.filterPrimary(providers)).toBe(providers);expect(store.lunaRetryObserver).toBeUndefined();
            const pending=store.lunaRetryPending=new Set([new Promise(()=>{})]);
            const r=await alternative({retryCause});expect(r.uuid).toBe('c');await manager.releaseAccountSlot(type,r.uuid);
            expect(guard.call).not.toHaveBeenCalled();pending.clear();
        });
    });
    test('suspect source exit does not change first dispatch in shadow',async()=>{
        levels({a:'open'});
        await scoped(async store=>{const providers=manager.providerStatus[type];
            expect(await guard.filterPrimary(providers)).toBe(providers);expect(store.lunaPrimaryHealthRanks).toBeUndefined();});
    });
});

test('budget denial keeps a deterministic failure reason and does not acquire an account',async()=>{
    config.lunaRetry.budgetMode='enforce';
    guard.call.mockImplementation(async(op,payload)=>{
        if(op==='snapshot')return {candidates:Object.fromEntries(payload.candidates.map(c=>[c.uuid,{level:'healthy',free:10}]))};
        if(op==='reserve')return {allowed:false,reason:'retry_amplification_budget',budgetRemaining:0};
        return {ok:true};
    });
    const acquire=jest.spyOn(manager,'acquireSlot');
    await scoped(async store=>{
        await expect(alternative()).rejects.toMatchObject({noContentReason:'no_immediate_account'});
        expect(store.requestAudit.lunaRouting).toMatchObject({reason:'retry_amplification_budget',budgetRemaining:0});
        expect(acquire).not.toHaveBeenCalled();
    });
});

test('cancel after a budget grant releases it and leaves account slots untouched',async()=>{
    config.lunaRetry.budgetMode='enforce';const controller=new AbortController();
    const original=guard.call.getMockImplementation();
    guard.call.mockImplementation(async(op,payload)=>{const result=await original(op,payload);if(op==='reserve')controller.abort();return result;});
    await scoped(async()=>{
        await expect(alternative({signal:controller.signal})).rejects.toMatchObject({code:'REQUEST_ABORTED'});
        expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
        expect(manager.providerStatus[type].every(p=>p.state.activeCount===0)).toBe(true);
    });
});

test('non-Luna and legacy no-cause calls keep the original behavior',async()=>{
    await scoped(async()=>{
        const r=await getCodexNoContentAlternative(config,'gpt-6-sol',{providerType:type,providerUuid:'a',retryCause:'timeout'});
        expect(r).toBeDefined();expect(guard.call).not.toHaveBeenCalled();await manager.releaseAccountSlot(type,r.uuid);
    });
});

test('ordinary tools-classified nonstream Luna uses deadline marker; stream/unknown markers skip it',async()=>{
    const filter=jest.spyOn(guard,'filterPrimary').mockImplementation(async providers=>providers.filter(p=>p.uuid==='c'));
    for(const deadline of [undefined,{startedAt:performance.now(),controller:new AbortController()}]){
        await scoped(async()=>{
            const r=await getApiServiceWithFallback(config,model,{acquireSlot:true});
            if(deadline)expect(r.uuid).toBe('c');
            await manager.releaseAccountSlot(type,r.uuid);
        },{requestAudit:{},lunaDeadline:deadline,codexClientTextIntent:{replayable:false,reason:'tools'}});
    }
    expect(filter).toHaveBeenCalledTimes(1);
});

test('attempt observation counts one normal business send and settles retry resources once',async()=>{
    config.lunaRetry.budgetMode='enforce';
    await scoped(async store=>{
        guard.observe();
        const attempt=beginRequestAttempt({}, {providerType:type,providerUuid:'a',plannedModel:model,stream:false});
        finishRequestAttempt(attempt,{status:'error',errorCode:'ECONNRESET'});
        await Promise.all([...store.lunaRetryPending]);
        const r=await alternative({retryCause:'ECONNRESET'});
        const retry=beginRequestAttempt({}, {providerType:type,providerUuid:r.uuid,plannedModel:model,stream:false});
        finishRequestAttempt(retry,{status:'success'});
        await Promise.all([...store.lunaRetryPending]);
        expect(guard.call.mock.calls.filter(([op,p])=>op==='event'&&p.normal)).toHaveLength(1);
        expect(guard.call.mock.calls.filter(([op])=>op==='sent')).toHaveLength(1);
        expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
        await manager.releaseAccountSlot(type,r.uuid);
    });
});

test.each(['primary','event-timeout','event-ECONNRESET','snapshot','probe','reserve'])(
    'a temporary %s failure still warns exactly once after later routing succeeds',async phase=>{
        config.lunaRetry.budgetMode='enforce';
        logger.warn.mockClear();
        const original=guard.call.getMockImplementation();
        const failedOp=phase.startsWith('event-')?'event':phase==='primary'?'snapshot':phase;
        let faults=0;
        guard.call.mockImplementation(async(op,payload)=>{
            if (op===failedOp && !faults) { faults++; throw new Error('private-test-message'); }
            if (phase==='probe' && !faults && op==='snapshot') {
                return {candidates:{b:{level:'half_open',free:1}}};
            }
            return original(op,payload);
        });
        await scoped(async store=>{
            const source=p('a','exit-a'), providers=[p('b','exit-b')];
            const opts={retryCause:phase==='event-ECONNRESET'?'ECONNRESET':'timeout'};
            if (phase==='primary' || phase==='probe') expect(await guard.filterPrimary(providers)).toBe(providers);
            if (phase==='snapshot') expect(await guard.retryGroups(providers,source,opts)).toEqual([]);
            if (phase==='reserve') expect(await guard.reserve(providers)).toMatchObject({allowed:false});
            expect(await guard.retryGroups(providers,source,opts)).toHaveLength(1);
            expect(store.requestAudit.lunaRouting.reason).toMatch(/^retry_(timeout|reset)_eligible$/);
            expect(faults).toBe(1);
            expect(store.lunaRetryTelemetryFailed).toBe(true);
            expect(logger.warn.mock.calls).toEqual([['[LunaRetry] lunaRetryTelemetryFailed']]);
        });
    });

test.each(['granted','denied','redis-error','release-error'])(
    'cancellation during a half-open claim keeps %s distinct from a telemetry error',async outcome=>{
        const ctl=new AbortController();
        const failure=new Error('synthetic-private-coordination');
        logger.warn.mockClear();
        guard.call.mockImplementation(async op=>{
            if(op==='snapshot') return {candidates:{b:{level:'half_open',free:1}}};
            if(op==='probe') {
                ctl.abort();
                if(outcome==='redis-error') throw failure;
                return {allowed:outcome!=='denied'};
            }
            if(op==='release_probe' && outcome==='release-error') throw failure;
            return {ok:true};
        });
        await scoped(async store=>{
            const attempt=guard.filterPrimary([p('b','exit-b')],{signal:ctl.signal});
            if(outcome==='redis-error') await expect(attempt).rejects.toBe(failure);
            else await expect(attempt).rejects.toMatchObject({name:'AbortError',code:'REQUEST_ABORTED'});
            await Promise.all([...store.lunaRetryPending||[]]);
            const granted=outcome==='granted'||outcome==='release-error';
            expect(guard.call.mock.calls.filter(([op])=>op==='release_probe')).toHaveLength(granted?1:0);
            expect(store.lunaRetryTelemetryFailed===true).toBe(outcome==='redis-error');
            expect(store.lunaRetryReleaseUncertain===true).toBe(outcome==='release-error');
            expect(logger.warn.mock.calls).toEqual(outcome==='redis-error'?[['[LunaRetry] lunaRetryTelemetryFailed']]
                :outcome==='release-error'?[['[LunaRetry] lunaRetryReleaseUncertain']]:[]);
        });
    });

test('primary telemetry failure passes normal candidates through; enforced retry fails closed',async()=>{
    guard.call.mockRejectedValue(new Error('synthetic redis outage'));
    await scoped(async store=>{
        const providers=manager.providerStatus[type];
        expect(await guard.filterPrimary(providers)).toBe(providers);
        await expect(alternative()).rejects.toMatchObject({noContentReason:'no_immediate_account'});
        expect(store.requestAudit.lunaRouting.reason).toBe('retry_coordination_unavailable');
    });
});

test('primary deweights a suspect exit only while healthy capacity exists; all-affected business fails open',async()=>{
    guard.call.mockImplementation(async(op,payload)=>op==='snapshot'?{candidates:Object.fromEntries(payload.candidates.map(p=>[p.uuid,{level:p.uuid==='c'?'healthy':'suspect',free:3}]))}:{ok:true});
    await scoped(async store=>{
        const providers=manager.providerStatus[type];
        expect(await guard.filterPrimary(providers)).toBe(providers);
        expect(store.lunaPrimaryHealthRanks.get('c')).toBe(0);expect(store.lunaPrimaryHealthRanks.get('a')).toBe(1);
        expect(await guard.filterPrimary(providers.filter(p=>p.uuid!=='c'))).toHaveLength(2);
    });
});

test('existing marked Luna safe replays enter the same budget but do not report a transport failure',async()=>{
    config.lunaRetry.budgetMode='enforce';
    await scoped(async()=>{
        const result=await alternative({retryCause:undefined});
        expect(guard.call.mock.calls.some(([op])=>op==='reserve')).toBe(true);
        expect(guard.call.mock.calls.some(([op,payload])=>op==='event'&&payload.failure)).toBe(false);
        await manager.releaseAccountSlot(type,result.uuid);
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});

test('shadow budget charges the actual selected exit, observes would-deny, and releases on request close',async()=>{
    config.lunaRetry={egressMode:'shadow',budgetMode:'shadow'};
    const original=guard.call.getMockImplementation();
    guard.call.mockImplementation(async(op,payload)=>op==='reserve'?{allowed:false,reserved:true,reason:'retry_amplification_budget',budgetRemaining:0}:original(op,payload));
    const store={requestAudit:{}};
    await scoped(async()=>{
        const r=await alternative(),payload=guard.call.mock.calls.find(([op])=>op==='reserve')[1];
        expect(payload.group).toBe(lunaEgressGroup(manager.providerStatus[type].find(p=>p.uuid===r.uuid).config));
        expect(payload.candidates).toHaveLength(1);
        expect(store.requestAudit.lunaRouting.reason).toBe('shadow_retry_amplification_budget');
        await manager.releaseAccountSlot(type,r.uuid);
    },store);
    expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
});

test('budget resources keep their original coordinator namespace and policy after a pool reload',async()=>{
    const oldRedis={evalScript:jest.fn(async(_name,_script,_keys,[raw])=>JSON.parse(raw).op==='reserve'
        ?JSON.stringify({allowed:true,reserved:true,reason:'retry_budget_available',budgetRemaining:2}):JSON.stringify({ok:true}))};
    const newRedis={evalScript:jest.fn(async()=>JSON.stringify({ok:true}))};
    const pool={globalConfig:{lunaRetry:{budgetMode:'enforce'}},coordination:{redis:oldRedis,namespace:'synthetic-old'}};
    const isolated=new LunaRetryGuard(pool),store={};
    await requestContext.run(store,async()=>{
        const permit=await isolated.reserve([p('account','exit-a')],lunaEgressGroup({PROXY_ID:'exit-a'}));
        expect(permit.allowed).toBe(true);
        pool.coordination={redis:newRedis,namespace:'synthetic-new'};
        pool.globalConfig.lunaRetry.budgetMode='off';
        expect(isolated.settings().budgetMode).toBe('enforce');
    });
    await closeProviderLeaseScope(store);
    expect(oldRedis.evalScript.mock.calls.at(-1)[2]).toEqual(['synthetic-old:luna-retry:v1','synthetic-old']);
    expect(JSON.parse(oldRedis.evalScript.mock.calls.at(-1)[3][0]).op).toBe('release');
    expect(newRedis.evalScript).not.toHaveBeenCalled();
});

test('a slow sent marker settles before releasing its reservation so sent history cannot be refunded',async()=>{
    config.lunaRetry.budgetMode='enforce';
    let finishMarker;const sent=new Promise(resolve=>{finishMarker=resolve;});
    const original=guard.call.getMockImplementation();
    guard.call.mockImplementation(async(op,payload)=>op==='sent'?sent:original(op,payload));
    await scoped(async store=>{
        const r=await alternative();
        const attempt=beginRequestAttempt({}, {providerType:type,providerUuid:r.uuid,plannedModel:model,stream:false});
        finishRequestAttempt(attempt,{status:'success'});
        await Promise.resolve();expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(0);
        finishMarker({ok:true});await Promise.all([...store.lunaRetryPending]);
        expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
        await manager.releaseAccountSlot(type,r.uuid);
    });
});

test('feature timeout leaves the shared Redis client untouched and a late grant releases only its original epoch',async()=>{
    jest.useFakeTimers();
    try {
        let deliver;
        const grant=new Promise(resolve=>{deliver=resolve;});
        const redis={evalScript:jest.fn().mockImplementationOnce(()=>grant).mockResolvedValue({ok:true}),close:jest.fn()};
        const pool={globalConfig:{lunaRetry:{budgetMode:'enforce',redisTimeoutMs:20}},
            coordination:{redis,namespace:'original-epoch',pendingOperations:new Set()}};
        const isolated=new LunaRetryGuard(pool),store={requestAudit:{}};
        await requestContext.run(store,async()=>{
            const pending=isolated.reserve([p('target','exit-b')],lunaEgressGroup({PROXY_ID:'exit-b'}));
            await jest.advanceTimersByTimeAsync(21);
            expect(await pending).toMatchObject({allowed:false,reason:'retry_coordination_unavailable'});
            expect(pool.coordination.pendingOperations.size).toBe(1);
            expect(redis.evalScript.mock.calls[0]).toHaveLength(4);
            pool.coordination={redis:{evalScript:jest.fn()},namespace:'new-epoch'};
            deliver({allowed:true,reserved:true});
            for(let i=0;i<10;i++)await Promise.resolve();
            expect(redis.evalScript.mock.calls.at(-1)[2]).toEqual(['original-epoch:luna-retry:v1','original-epoch']);
            expect(JSON.parse(redis.evalScript.mock.calls.at(-1)[3][0]).op).toBe('release');
            expect(redis.close).not.toHaveBeenCalled();
        });
        await closeProviderLeaseScope(store);
    } finally {jest.useRealTimers();}
});

test('a lost sent marker cannot cause a locally started retry to refund amplification history',async()=>{
    config.lunaRetry.budgetMode='enforce';
    const original=guard.call.getMockImplementation();
    guard.call.mockImplementation(async(op,payload)=>{if(op==='sent')throw new Error('synthetic lost reply');return original(op,payload);});
    await scoped(async store=>{
        const r=await alternative();
        const attempt=beginRequestAttempt({}, {providerType:type,providerUuid:r.uuid,plannedModel:model,stream:false});
        finishRequestAttempt(attempt,{status:'success'});await Promise.all([...store.lunaRetryPending]);
        expect(guard.call.mock.calls.find(([op])=>op==='release')[1].sent).toBe(true);
        await manager.releaseAccountSlot(type,r.uuid);
    });
});

test('a cached canonical identity participates in exit failure statistics without reading a credential',async()=>{
    delete manager.providerStatus[type].find(p=>p.uuid==='a').config.codexAccountKey;
    jest.spyOn(manager,'getProviderIdentity').mockImplementation((_type,uuid)=>uuid==='a'?{codexAccountKey:'cached-canonical-a'}:null);
    await scoped(async()=>{
        const r=await alternative();
        const failure=guard.call.mock.calls.find(([op,payload])=>op==='event'&&payload.failure);
        expect(failure).toBeDefined();expect(failure[1].account).toMatch(/^[a-f0-9]{24}$/);
        expect(JSON.stringify(failure)).not.toContain('cached-canonical-a');
        await manager.releaseAccountSlot(type,r.uuid);
    });
});

test.each(['suspect','half_open'])('primary retains sendable suspect A when %s-priority healthy/probe B is RPM exhausted',async level=>{
    manager.providerStatus[type].find(p=>p.uuid==='c').config.rpmLimit=1;
    manager.getCodexLocalRpmState(manager.providerStatus[type].find(p=>p.uuid==='c').config,model,true);
    guard.call.mockImplementation(async(op,payload)=>op==='snapshot'?{candidates:Object.fromEntries(payload.candidates.map(c=>[c.uuid,
        {level:c.uuid==='c'?(level==='half_open'?'half_open':'healthy'):'suspect',free:10,probeBusy:false}]))}:op==='probe'?{allowed:true}:{ok:true});
    await scoped(async store=>{
        const result=await getApiServiceWithFallback(config,model,{acquireSlot:true,allowedProviderUuids:['a','c']});
        expect(result.uuid).toBe('a');expect(manager.providerStatus[type].find(p=>p.uuid==='c').state.waitingCount).toBe(0);
        if(level==='half_open'){
            expect(store.lunaRetryProbe).toBeUndefined();
            expect(guard.call.mock.calls.some(([op])=>op==='probe')).toBe(false);
        }
        await manager.releaseAccountSlot(type,result.uuid);
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});

test('internal same-account retry reuses one budget grant, keeps the original slot, and observer owns its send',async()=>{
    config.lunaRetry.budgetMode='enforce';
    await scoped(async store=>{
        const first=await getApiServiceWithFallback(config,model,{acquireSlot:true,allowedProviderUuids:['a']});
        const attempt=beginRequestAttempt({}, {providerType:type,providerUuid:'a',plannedModel:model,stream:false});
        finishRequestAttempt(attempt,{status:'error',httpStatus:503});
        const [one,two]=await Promise.all([reserveLunaInternalRetry({providerUuid:'a'}),reserveLunaInternalRetry({providerUuid:'a'})]);
        expect(one).toBe(two);expect(one.allowed).toBe(true);
        const reserves=guard.call.mock.calls.filter(([op])=>op==='reserve');expect(reserves).toHaveLength(1);
        expect(reserves[0][1]).toMatchObject({internalRetry:true,slotHeldProviderUuid:'a'});
        expect(manager.providerStatus[type].find(p=>p.uuid==='a').state.activeCount).toBe(1);
        const retry=beginRequestAttempt({}, {providerType:type,providerUuid:'a',plannedModel:model,stream:false});
        finishRequestAttempt(retry,{status:'success'});await Promise.all([...store.lunaRetryPending]);
        await one.release();await two.release();expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
        expect(guard.call.mock.calls.filter(([op])=>op==='sent')).toHaveLength(1);
        await manager.releaseAccountSlot(type,first.uuid);
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});

test('internal retry denial retains the source slot and never creates a second attempt',async()=>{
    config.lunaRetry={budgetMode:'enforce',maxRetryRatio:0,retryBurst:0};
    guard.call.mockImplementation(async(op)=>op==='reserve'?{allowed:false,reason:'retry_amplification_budget',budgetRemaining:0}:{ok:true});
    await scoped(async()=>{
        await manager.acquireSlot(type,model,{allowedProviderUuids:['a']});guard.observe();
        const decision=await reserveLunaInternalRetry({providerUuid:'a'});
        expect(decision).toMatchObject({allowed:false,reason:'retry_amplification_budget'});
        expect(manager.providerStatus[type].find(p=>p.uuid==='a').state.activeCount).toBe(1);
        expect(guard.call.mock.calls.filter(([op])=>op==='sent')).toHaveLength(0);
        await manager.releaseAccountSlot(type,'a');
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});

test('shadow budget includes siblings and credits the account lease already acquired',async()=>{
    config.lunaRetry={budgetMode:'shadow'};
    jest.spyOn(manager,'_selectCodexHotShardProvider').mockImplementation(async candidates=>candidates.find(p=>p.uuid==='b')||candidates[0]);
    manager.providerStatus[type].find(p=>p.uuid==='c').config.PROXY_ID='exit-a';
    await scoped(async()=>{
        const r=await alternative(),payload=guard.call.mock.calls.find(([op])=>op==='reserve')[1];
        expect(payload.candidates.map(p=>p.uuid).sort()).toEqual(['b','c']);
        expect(payload.slotHeldProviderUuid).toBe(r.uuid);expect(payload.internalRetry).toBe(false);
        await manager.releaseAccountSlot(type,r.uuid);
    });
});

test('internal shadow observes a zero budget without adding another slot and records the following attempt',async()=>{
    config.lunaRetry={budgetMode:'shadow',maxRetryRatio:0,retryBurst:0};
    guard.call.mockImplementation(async(op)=>op==='reserve'?{allowed:false,reserved:true,reason:'retry_amplification_budget',budgetRemaining:0}:{ok:true});
    await scoped(async store=>{
        await manager.acquireSlot(type,model,{allowedProviderUuids:['a']});guard.observe();
        const permit=await reserveLunaInternalRetry({providerUuid:'a'});expect(permit.allowed).toBe(true);
        expect(permit.shadowReason).toBe('retry_amplification_budget');
        const retry=beginRequestAttempt({}, {providerType:type,providerUuid:'a',plannedModel:model,stream:false});
        finishRequestAttempt(retry,{status:'success'});await Promise.all([...store.lunaRetryPending]);
        expect(guard.call.mock.calls.filter(([op])=>op==='sent')).toHaveLength(1);
        expect(manager.providerStatus[type].find(p=>p.uuid==='a').state.activeCount).toBe(1);
        await permit.release();await manager.releaseAccountSlot(type,'a');
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});

test('cancel racing an internal budget grant releases only the retry permit, keeping the original account owner',async()=>{
    config.lunaRetry={budgetMode:'enforce'};const controller=new AbortController();
    const original=guard.call.getMockImplementation();
    guard.call.mockImplementation(async(op,payload)=>{const value=await original(op,payload);if(op==='reserve')controller.abort();return value;});
    await scoped(async()=>{
        await manager.acquireSlot(type,model,{allowedProviderUuids:['a']});guard.observe();
        await expect(reserveLunaInternalRetry({providerUuid:'a',signal:controller.signal})).rejects.toMatchObject({code:'REQUEST_ABORTED'});
        expect(guard.call.mock.calls.filter(([op])=>op==='release')).toHaveLength(1);
        expect(manager.providerStatus[type].find(p=>p.uuid==='a').state.activeCount).toBe(1);
        await manager.releaseAccountSlot(type,'a');
    },{requestAudit:{},lunaDeadline:{startedAt:performance.now(),controller:new AbortController()}});
});
