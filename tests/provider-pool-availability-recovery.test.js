import {jest} from '@jest/globals';
import {ProviderPoolManager} from '../src/providers/provider-pool-manager.js';
jest.mock('../src/providers/adapter.js',()=>({getRegisteredProviders:()=>['gemini-antigravity'],getServiceAdapter:jest.fn(),invalidateServiceAdapter:jest.fn()}));
jest.mock('../src/ui-modules/event-broadcast.js',()=>({broadcastEvent:jest.fn()}));
const type='gemini-antigravity';
const ms=['gemini-2.5-flash-lite','gemini-3.1-flash-lite','gemini-2.5-flash'];
const managers=[];const base=Date.UTC(2026,11,10);
let clock;
beforeEach(()=>{clock=base;jest.useFakeTimers({now:base,doNotFake:['nextTick','setImmediate','clearImmediate','queueMicrotask','setTimeout','clearTimeout','setInterval','clearInterval','performance','hrtime']})});
afterEach(()=>{jest.restoreAllMocks();jest.useRealTimers();for(const m of managers.splice(0)){clearTimeout(m.saveTimer);clearTimeout(m.stateEventTimer)}});
const cached=(when,rev=0)=>({version:1,configRevision:rev,model:ms[1],createdAt:base,expiresAt:base+1100,ttlMs:1100,exhausted:true,eligibleCredentialHashes:[],coolingCredentialHashes:['opaque'],nearestRecoveryTime:new Date(base+when).toISOString()});
function make(wait,at,shared=false){
 const pools={[type]:[{uuid:'synthetic',isHealthy:true,lastKnownAntigravityPlan:'pro',supportedModels:ms,antigravityQuotaHealth:{families:{},models:Object.fromEntries(ms.map((s,i)=>[s,{isHealthy:false,reason:'upstream_429',scheduledRecoveryTime:new Date(base+(i===1?at:60000)).toISOString()}]))}}]};
 const manager=new ProviderPoolManager(pools,{persistenceEnabled:false,logLevel:'error',globalConfig:{antigravityElasticRouting:{enabled:true,maxQueueWaitMs:wait,preferOriginalWaitMs:0,fallbackModels:ms.slice(1),globalQueueLimit:512,perKeyModelQueueLimit:256,globalQueuedBytesLimit:67108864,recoveryJitterMinMs:0,recoveryJitterMaxMs:0}}});
 if(shared){
 const snapshots=new Map();
 manager.coordination={acquire:jest.fn(async c=>({leaseId:'lease',providerType:type,uuid:c[0].uuid})),acquireGeminiQueueSlot:jest.fn(async()=>({leaseId:'queue'})),releaseGeminiQueueSlot:jest.fn(async()=>true),release:jest.fn(async()=>true),getRuntimeSnapshot:async key=>snapshots.get(key),setRuntimeSnapshot:async(k,v)=>snapshots.set(k,structuredClone(v)),acquireRuntimeSnapshotLock:async()=>true,releaseRuntimeSnapshotLock:async()=>true};
 }
 managers.push(manager);
 const trace=[];const previous=manager._tryAntigravityElasticModel.bind(manager);
 jest.spyOn(manager,'_tryAntigravityElasticModel').mockImplementation(async(...a)=>{trace.push([a[1],clock-base]);return previous(...a)});
 jest.spyOn(manager,'_waitForGeminiElasticWakeTracked').mockImplementation(async op=>{clock+=Math.max(1,op.timeoutMs);jest.setSystemTime(clock);if(clock>base+4000)throw Error('unbounded')});
 return {m:manager,trace,run:()=>manager.acquireSlotWithFallback(type,ms[0],{queueKey:'synthetic'})};
}
test.each([false,true])('exact known recovery, shared=%s',async shared=>{
 const {m,run,trace}=make(220,80,shared);const result=await run();
 expect(result.actualModel).toBe(ms[1]);expect(clock-base).toBeGreaterThanOrEqual(80);expect(clock-base).toBeLessThan(220);
 expect(trace.filter(r=>r[0]===ms[0])).toHaveLength(1);expect(trace.filter(r=>r[0]===ms[2])).toHaveLength(1);
 if(shared){expect(m.coordination.releaseGeminiQueueSlot).toHaveBeenCalledTimes(1);expect(m.coordination.acquire).toHaveBeenCalledTimes(1);}
});
test.each([1500,1400])('deadline is terminal before lease %d',async when=>{
 const {m,run}=make(1400,when,true);
 await expect(run()).rejects.toMatchObject({status:429,terminalProviderQueue:true});
 expect(m.coordination.acquire).not.toHaveBeenCalled();expect(m.coordination.releaseGeminiQueueSlot).toHaveBeenCalledTimes(1);
});
test('oversleep never grants quota',async()=>{
 const {m,run}=make(220,80,true);m._waitForGeminiElasticWakeTracked.mockImplementation(async()=>{clock+=300;jest.setSystemTime(clock)});
 await expect(run()).rejects.toMatchObject({status:429,terminalProviderQueue:true});
 expect(m.coordination.acquire).not.toHaveBeenCalled();
});
test('before recovery share the original bound negative evidence, never after', async()=>{
 const {m}=make(220,80);const share=cached(80,m.providerConfigRevision);
 m.coordination={getRuntimeSnapshot:async()=>share,acquireRuntimeSnapshotLock:async()=>true,releaseRuntimeSnapshotLock:async()=>true,setRuntimeSnapshot:async()=>{}};
 const refresh=jest.fn(async()=>({...share,exhausted:false,nearestRecoveryTime:null,eligibleCredentialHashes:['new']}));
 clock=base+79;jest.setSystemTime(clock);expect((await m._getOrRefreshAntigravityAvailability('scope',refresh)).exhausted).toBe(true);expect(refresh).not.toHaveBeenCalled();
 clock=base+80;jest.setSystemTime(clock);const many=await Promise.all(Array.from({length:12},()=>m._getOrRefreshAntigravityAvailability('scope',refresh)));
 expect(many.every(v=>v.exhausted===false)).toBe(true);expect(refresh).toHaveBeenCalledTimes(1);
});
test('future cooldown, revision mismatch, positive cache',async()=>{
 const {m}=make(220,80);
 const refresh=jest.fn(async()=>cached(4000,m.providerConfigRevision));
 for(let k=0;k<2;k++)expect((await m._getOrRefreshAntigravityAvailability('s',refresh)).exhausted).toBe(true);
 expect(refresh).toHaveBeenCalledTimes(1);
 m.providerConfigRevision++;await m._getOrRefreshAntigravityAvailability('s',refresh);expect(refresh).toHaveBeenCalledTimes(2);
});
test('user cancellation releases a queue permit once',async()=>{
 const {m,run}=make(220,80,true);
 m._waitForGeminiElasticWakeTracked.mockImplementation(async()=>{throw Object.assign(new Error('abort'),{status:499})});
 await expect(run()).rejects.toMatchObject({status:499});expect(m.coordination.acquire).not.toHaveBeenCalled();expect(m.coordination.releaseGeminiQueueSlot).toHaveBeenCalledTimes(1);
});
