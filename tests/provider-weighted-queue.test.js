jest.mock('../src/providers/adapter.js', () => ({getServiceAdapter:jest.fn(),getRegisteredProviders:()=>[],invalidateServiceAdapter:jest.fn()}));
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import requestContext from '../src/utils/context.js';
import { getProviderLeaseScope, closeProviderLeaseScope, registerProviderLease } from '../src/runtime/provider-lease-scope.js';
import { prepareMixedRequest, selectMixedRoute } from '../src/services/gpt-mixed-routing.js';
import { fork } from 'node:child_process';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { providerRpmState } from '../src/runtime/provider-rpm.js';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';

const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
const codex = (uuid = 'fixture-account', extra = {}) => ({providerType:'openai-codex-oauth', uuid, concurrencyLimit:1, ...extra});
suite('Codex weighted queue with real Redis', () => {
    let clients, workers, namespace;
    beforeEach(async () => {
        clients = [0,1].map(() => new RedisRespClient({port:Number(process.env.RPM_TEST_REDIS_PORT)}));
        workers = clients.map((redis,i) => new RedisLeaseCoordinator({redis, epoch:`weight-${testEpoch}`, providerRpmNamespace:`aiclient2api:weight-${testEpoch}:rpm-shared`, workerId:`worker-${i}`}));
        namespace = workers[0].namespace;
        await Promise.all(workers.map(w => w.synchronize()));
    });
    let testEpoch;
    beforeEach(() => { });
    beforeAll(() => { testEpoch = randomUUID(); });
    afterEach(async () => {
        for (const w of workers) { w.providerQueue?.close(); for (const timer of w.renewTimers.values()) clearInterval(timer); }
        const keys = await clients[0].command(['KEYS',`${namespace}:*`]);
        if(keys.length) await clients[0].command(['DEL',...keys]);
        await Promise.all(clients.map(c=>c.close()));
        testEpoch=randomUUID();
    });
    const options = (keyId, extra={}) => ({keyId, weight:1, deadlineAt:Date.now()+5000, ...extra});
    test('expired queue deadline still allows an idle pool and a retry direct lease', async () => {
        for (let i=0;i<2;i++) {
            const lease=await workers[0].acquireWeighted([codex()],{},options('expired',{deadlineAt:Date.now()-100}));
            expect(lease.uuid).toBe('fixture-account');
            await workers[0].release(lease.leaseId);
        }
        const hold=await workers[0].acquire([codex()]);
        await expect(workers[1].acquireWeighted([codex()],{},options('expired-busy',{deadlineAt:Date.now()-100})))
            .rejects.toMatchObject({status:429,providerQueueOutcome:'timeout'});
        await workers[0].release(hold.leaseId);
    });
    test('live waiter whose grant claim expired terminates immediately and releases Key', async () => {
        const hold=await workers[0].acquire([codex()]);
        const store={};
        await requestContext.run(store,async()=>{
            store.potluckKeyConcurrencyLease=await workers[1].acquirePotluckKeyLease('claim-key',{maxConcurrency:1});
            const originalCall=workers[1]._weightedQueueCall.bind(workers[1]);
            let paused=true;
            workers[1]._weightedQueueCall=async(op,payload)=>op==='pump'&&paused?{grants:[]}:originalCall(op,payload);
            const pending=workers[1].acquireWeighted([codex()],{},options('claim-key',{deadlineAt:Date.now()+10000})).catch(e=>e);
            for(let i=0;i<100;i++){if((await workers[0].providerQueueSnapshot()).total===1)break;await new Promise(r=>setTimeout(r,5));}
            const queue=workers[1].providerQueue;
            while(![...queue.waiters.values()].every(w=>w.enqueued)) await new Promise(r=>setTimeout(r,5));
            await workers[0].release(hold.leaseId);
            await workers[0]._weightedQueueCall('pump',{ids:[],random:0.5});
            const id=[...queue.waiters.keys()][0];
            const meta=`${namespace}:weighted:${workers[0].bootId}:openai-codex-oauth:meta`;
            const grant=JSON.parse(await clients[0].command(['HGET',meta,id]));
            expect(grant.grant.leaseId).toBe(id);
            for(let i=0;i<70;i++){
                const time=await clients[0].command(['TIME']);
                if(Number(time[0])*1000+Math.floor(Number(time[1])/1000)>grant.claimUntil)break;
                await new Promise(r=>setTimeout(r,50));
            }
            paused=false;await queue.pump();
            expect(queue.waiters.size).toBe(0);
            expect(await pending).toMatchObject({status:429,providerQueueOutcome:'claim_expired'});
            await closeProviderLeaseScope(store);
            expect((await workers[0].listProviderLeases()).total).toBe(0);
            const key=await workers[0].acquirePotluckKeyLease('claim-key',{maxConcurrency:1});
            expect(key.acquired).toBe(true);await key.release();
        });
    });
    test('direct grant, atomic no-barging and mixed Codex exclusion across workers', async () => {
        const first=await workers[0].acquireWeighted([codex()],{},options('first'));
        const queued=workers[1].acquireWeighted([codex()],{},options('waiting'));
        await new Promise(r=>setTimeout(r,30));
        await workers[0].release(first.leaseId);
        await expect(workers[0].acquire([codex()])).rejects.toMatchObject({code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
        const granted=await queued;
        await workers[1].release(granted.leaseId);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
    });
    test('same Key FIFO across workers; abort removes waiter immediately',async()=>{
        const first=await workers[0].acquire([codex()]);
        const controller=new AbortController();
        const cancelled=workers[0].acquireWeighted([codex()],{},options('cancel',{signal:controller.signal}));
        const caught=cancelled.catch(e=>e);
        await new Promise(r=>setTimeout(r,20)); controller.abort();
        expect((await caught).providerQueueOutcome).toBe('cancelled');
        const order=[];
        const a=workers[0].acquireWeighted([codex()],{},options('same')).then(async l=>{order.push('a');await workers[0].release(l.leaseId);});
        await new Promise(r=>setTimeout(r,10));
        const b=workers[1].acquireWeighted([codex()],{},options('same')).then(async l=>{order.push('b');await workers[1].release(l.leaseId);});
        await workers[0].release(first.leaseId);await Promise.all([a,b]);expect(order).toEqual(['a','b']);
    });
    test('deadline and queue cap retain 429; heterogeneous blocked head is skipped',async()=>{
        const hold=await workers[0].acquire([codex('blocked')]);
        const blocked=workers[0].acquireWeighted([codex('blocked')],{},options('blocked',{deadlineAt:Date.now()+800,maxWaiters:1})).catch(e=>e);
        await new Promise(r=>setTimeout(r,20));
        expect(await workers[0].providerQueueSnapshot()).toMatchObject({total:1});
        await expect(workers[1].acquireWeighted([codex('free')],{},options('full',{maxWaiters:1}))).rejects.toMatchObject({code:'PROVIDER_CONCURRENCY_EXHAUSTED',providerQueueOutcome:'queue_full'});
        const error=await blocked;expect(error).toMatchObject({status:429,providerQueueOutcome:'timeout'});
        await workers[0].release(hold.leaseId);
    });
    test('two workers: 600 lottery grants remain within 20 percent of 10:1; FIFO and zero residue',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const ids=[[],[]];
        for(let i=0;i<1000;i++){
            const worker=i<900?0:1,id=`fixture-${i}`;
            ids[worker].push(id);
            await workers[worker]._weightedQueueCall('enqueue',{id,keyId:worker?'light':'heavy',weight:worker?1:10,
                deadlineAt:Date.now()+60000,maxWaiters:1000,args:workers[worker]._providerAcquireArgs([codex()],{},id)});
        }
        await workers[0].release(hold.leaseId);
        let seed=72;const random=()=>{seed=(seed*16807)%2147483647;return seed/2147483647;};
        const counts=[0,0], last=[-1,-1];
        for(let i=0;i<600;i++){
            const a=await workers[i%2]._weightedQueueCall('pump',{ids:ids[i%2],random:random()});
            const b=await workers[1-i%2]._weightedQueueCall('pump',{ids:ids[1-i%2],random:random()});
            const grants=[...(Array.isArray(a.grants)?a.grants:[]),...(Array.isArray(b.grants)?b.grants:[])];
            expect(grants).toHaveLength(1);
            const lease=grants[0];const index=Number(lease.id.split('-')[1]),worker=index<900?0:1;
            expect(index).toBeGreaterThan(last[worker]);last[worker]=index;counts[worker]++;
            await workers[worker].release(lease.leaseId);
        }
        const ratio=counts[0]/counts[1];console.log('WEIGHT_ACCEPTANCE',JSON.stringify({workers:2,allocations:600,heavy:counts[0],light:counts[1],ratio}));
        expect(ratio).toBeGreaterThanOrEqual(8);expect(ratio).toBeLessThanOrEqual(12);
        for(const id of ids.flat()) await workers[0]._weightedQueueCall('cancel',{id});
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    },30000);
    test('1000 waiters use one pump round trip per worker, independent of waiter count',async()=>{
        const hold=await workers[0].acquire([codex()]);const pending=[];
        const abort=new AbortController();
        // A shared test signal intentionally has more than ten listeners.
        const {setMaxListeners}=await import('node:events');setMaxListeners(0,abort.signal);
        for(let i=0;i<1000;i++)pending.push(workers[i%2].acquireWeighted([codex()],{},options(`fixture-${i}`,{deadlineAt:Date.now()+20000,signal:abort.signal})).catch(e=>e));
        for(let tries=0;tries<100;tries++){if((await workers[0].providerQueueSnapshot()).total===1000)break;await new Promise(r=>setTimeout(r,20));}
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1000);
        const calls=workers.reduce((n,w)=>n+w.providerQueue.metrics.redisCalls,0);
        await new Promise(r=>setTimeout(r,450));
        const pumpCalls=workers.reduce((n,w)=>n+w.providerQueue.metrics.redisCalls,0)-calls;
        console.log('QUEUE_OVERHEAD',JSON.stringify({workers:2,waiters:1000,intervalMs:450,redisCalls:pumpCalls,pollMs:75}));
        expect(pumpCalls).toBeLessThanOrEqual(18);
        abort.abort();await Promise.all(pending);await workers[0].release(hold.leaseId);
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
    },30000);
    test('unserviceable heavy Key is skipped while a different candidate can run',async()=>{
        const hold=await workers[0].acquire([codex('blocked')]);
        const abort=new AbortController();
        const blocked=workers[0].acquireWeighted([codex('blocked')],{},options('blocked',{weight:100,signal:abort.signal})).catch(e=>e);
        await new Promise(r=>setTimeout(r,25));
        const free=await workers[1].acquireWeighted([codex('free')],{},options('free'));
        expect(free.uuid).toBe('free');await workers[1].release(free.leaseId);
        abort.abort();await blocked;await workers[0].release(hold.leaseId);
    });
    test('slow enqueue racing abort releases a late direct lease',async()=>{
        const original=workers[0]._weightedQueueCall.bind(workers[0]);
        workers[0]._weightedQueueCall=async(op,payload)=>{if(op==='enqueue')await new Promise(r=>setTimeout(r,80));return original(op,payload);};
        const controller=new AbortController();const pending=workers[0].acquireWeighted([codex()],{},options('slow',{signal:controller.signal})).catch(e=>e);
        await new Promise(r=>setTimeout(r,10));controller.abort();expect((await pending).providerQueueOutcome).toBe('cancelled');
        await new Promise(r=>setTimeout(r,120));
        expect((await workers[0].listProviderLeases()).total).toBe(0);
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
    });
    test('dead worker unclaimed grant is reclaimed after claim TTL',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const id='dead-waiter',args=workers[1]._providerAcquireArgs([codex()],{},id);
        await workers[1]._weightedQueueCall('enqueue',{id,keyId:'dead',weight:1,deadlineAt:Date.now()+5000,maxWaiters:1000,args});
        await workers[0].release(hold.leaseId);
        await workers[0]._weightedQueueCall('pump',{ids:[],random:0.5});
        expect((await workers[0].listProviderLeases()).total).toBe(1);
        const raw=await clients[0].command(['HGET',`${namespace}:weighted:${workers[0].bootId}:openai-codex-oauth:meta`,id]);
        const until=JSON.parse(raw).claimUntil;
        for(let i=0;i<60;i++){const time=await clients[0].command(['TIME']);if(Number(time[0])*1000+Math.floor(Number(time[1])/1000)>until)break;await new Promise(r=>setTimeout(r,50));}
        await workers[0]._weightedQueueCall('pump',{ids:[],random:0.5});
        expect((await workers[0].listProviderLeases()).total).toBe(0);
        // Cleanup retains a bounded reason until the owning worker consumes it.
        const terminal=await workers[1]._weightedQueueCall('pump',{ids:[id],skipDispatch:true});
        expect(terminal.terminals).toEqual([{id,outcome:'claim_expired'}]);
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
    });
    test('Redis boot change rejects all pending work with existing 503',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const waiting=workers[0].acquireWeighted([codex()],{},options('restart')).catch(e=>e);
        await new Promise(r=>setTimeout(r,25));
        await clients[0].command(['DEL',`${namespace}:recovery:boot`]);
        expect(await waiting).toMatchObject({status:503,code:'COORDINATION_UNAVAILABLE'});
        await workers[0].release(hold.leaseId);
    });
    test('FIFO holds across two actual Node worker processes',async()=>{
        const children=[];
        const next=(child,type)=>new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>{child.off('message',listener);reject(new Error('worker message timeout: '+type));},12000);
            const listener=message=>{
                if(message.type==='error'||message.type===type){clearTimeout(timer);child.off('message',listener);
                    if(message.type==='error')reject(new Error(message.message));else resolve(message);}
            };
            child.on('message',listener);
        });
        const hold=await workers[0].acquire([codex()]);
        try {
            for(let i=0;i<2;i++){
                const child=fork(path.resolve('tests/fixtures/provider-weighted-worker.mjs'),
                    [String(process.env.RPM_TEST_REDIS_PORT),workers[0].epoch,'process-'+i],{stdio:['ignore','ignore','pipe','ipc']});
                children.push(child);await next(child,'ready');
                child.send({type:'acquire',candidates:[codex()]});
                for(let tries=0;tries<100;tries++){
                    if((await workers[0].providerQueueSnapshot()).total===i+1)break;
                    await new Promise(resolve=>setTimeout(resolve,10));
                }
                expect((await workers[0].providerQueueSnapshot()).total).toBe(i+1);
            }
            const first=next(children[0],'grant'),second=next(children[1],'grant');
            await workers[0].release(hold.leaseId);
            const a=await first;
            expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
            const released=next(children[0],'released');children[0].send({type:'release',leaseId:a.leaseId});await released;
            const b=await second;
            const releasedB=next(children[1],'released');children[1].send({type:'release',leaseId:b.leaseId});await releasedB;
            expect((await workers[0].listProviderLeases()).total).toBe(0);
            expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
        } finally {
            await workers[0].release(hold.leaseId);
            await Promise.all(children.map(child=>new Promise(resolve=>{child.once('exit',resolve);child.kill();})));
        }
    },30000);

    test('both mixed routing entrypoints atomically exclude queued Codex while an official slot remains free',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const abort=new AbortController();
        const pending=workers[1].acquireWeighted([codex()],{},options('queued',{signal:abort.signal})).catch(error=>error);
        for(let i=0;i<100;i++){
            if((await workers[0].providerQueueSnapshot()).total===1)break;
            await new Promise(resolve=>setTimeout(resolve,5));
        }
        workers[1].providerQueue.pump=async()=>{};
        while(workers[1].providerQueue.running)await new Promise(resolve=>setTimeout(resolve,5));
        clearTimeout(workers[1].providerQueue.timer);
        const model='gpt-6-sol';
        const providers={
            'openai-codex-oauth':[{type:'openai-codex-oauth',uuid:'fixture-account',config:{uuid:'fixture-account',isHealthy:true,concurrencyLimit:1},state:{activeCount:0}}],
            'openaiResponses-custom':[{type:'openaiResponses-custom',uuid:'official',config:{uuid:'official',isHealthy:true,supportedModels:[model]},state:{activeCount:0}}]
        };
        const manager=Object.assign(Object.create(ProviderPoolManager.prototype),{
            coordination:workers[0],providerStatus:providers,unprovenRuntimeProviders:new Set(),
            _hydrateCodexPoolSnapshot:async()=>{},_getHealthyProvidersForType:async type=>providers[type],
            _getMixedProviderPoolConfig:()=>({name:'fixture',candidateProviders:Object.keys(providers)}),
            _orderCoordinatedCandidates:candidates=>candidates,
            _findProvider:(type,uuid)=>providers[type].find(item=>item.uuid===uuid)
        });
        const store={};
        try {
            await workers[0].release(hold.leaseId);
            await requestContext.run(store,async()=>{
                const config={MODEL_PROVIDER:'openai-codex-oauth',GPT_MIXED_ROUTING_ENABLED:true};
                prepareMixedRequest(config,model,{},'/v1/responses');
                const route=await selectMixedRoute(manager,config,model);
                expect(route.selection.providerType).toBe('openaiResponses-custom');
                const mixed=await manager.acquireSlotFromMixedPool('openai-codex-oauth',model);
                expect(mixed.actualProviderType).toBe('openaiResponses-custom');
                expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
            });
        } finally {abort.abort();await pending;await closeProviderLeaseScope(store);}
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    });

    test('Key renewal loss cancels its provider queue and leaves other request scopes live',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const store={},other={};
        const original=workers[1].renewPotluckKeyLease;
        workers[1].renewPotluckKeyLease=async()=>false;
        try {
            await requestContext.run(store,async()=>{
                const keyLease=await workers[1].acquirePotluckKeyLease('renew-fixture',{
                    maxConcurrency:1,ttlMs:1000,leaseScope:getProviderLeaseScope(store)
                });
                try {
                    await expect(workers[1].acquireWeighted([codex()],{},options('renew-fixture')))
                        .rejects.toMatchObject({status:503,code:'COORDINATION_UNAVAILABLE'});
                    expect(getProviderLeaseScope(store).abortController.signal.aborted).toBe(true);
                    expect(getProviderLeaseScope(other).abortController.signal.aborted).toBe(false);
                    expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
                } finally {await keyLease.release();}
            });
        } finally {workers[1].renewPotluckKeyLease=original;await workers[0].release(hold.leaseId);}
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    });
    test('abort racing a successful atomic grant releases the already-claimed slot',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const abort=new AbortController();
        const original=workers[1]._weightedQueueCall.bind(workers[1]);
        workers[1]._weightedQueueCall=async(operation,payload)=>{
            const result=await original(operation,payload);
            if(operation==='pump'&&Array.isArray(result.grants)&&result.grants.length)abort.abort();
            return result;
        };
        const pending=workers[1].acquireWeighted([codex()],{},options('abort-grant',{signal:abort.signal})).catch(error=>error);
        for(let i=0;i<100;i++){
            if((await workers[0].providerQueueSnapshot()).total===1)break;
            await new Promise(resolve=>setTimeout(resolve,5));
        }
        await workers[0].release(hold.leaseId);
        expect(await pending).toMatchObject({providerQueueOutcome:'cancelled'});
        for(let i=0;i<100;i++){
            if((await workers[0].listProviderLeases()).total===0)break;
            await new Promise(resolve=>setTimeout(resolve,5));
        }
        expect((await workers[0].listProviderLeases()).total).toBe(0);
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
    });

    test('simultaneous two-worker arrivals atomically create one lease and one waiter',async()=>{
        const granted=[];
        let firstGranted;
        const first=new Promise(resolve=>{firstGranted=resolve;});
        const pending=workers.map((worker,index)=>worker.acquireWeighted([codex()],{},options('race-'+index)).then(lease=>{
            granted.push({lease,index});firstGranted();return {lease,index};
        }));
        await first;
        for(let i=0;i<100;i++){
            if((await workers[0].providerQueueSnapshot()).total===1)break;
            await new Promise(resolve=>setTimeout(resolve,5));
        }
        expect(granted).toHaveLength(1);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        expect((await workers[0].listProviderLeases()).total).toBe(1);
        await workers[granted[0].index].release(granted[0].lease.leaseId);
        const all=await Promise.all(pending);
        for(const {lease,index} of all)await workers[index].release(lease.leaseId);
        expect((await workers[0].listProviderLeases()).total).toBe(0);
        expect(await clients[0].command(['KEYS',`${namespace}:weighted:*`])).toEqual([]);
    });

    test.each(['group','total','reroute','other-group'])(
        'one queue pump cannot issue duplicate RPM capacity (%s)', async mode=>{
            const root=workers[0].providerRpmNamespace;
            // Stop direct admission while all requests enter the isolated test queue.
            await clients[0].command(['SET',root+':epoch',String(Date.now()+60000)]);
            const a=codex('a',{concurrencyLimit:4,groupConcurrencyLimit:4,limitGroup:'luna',
                rpmLimit:mode==='total'?2:10,groupRpmLimit:mode==='total'?10:2});
            const b={...a,uuid:'b'};
            const ids=['first','second','third'];
            const admission={requestedModel:'gpt-6-luna',affinityKey:'sticky',routedProviderKey:a.providerType+':a'};
            for (const id of ids) {
                const owner=id==='second'?workers[1]:workers[0];
                const candidates=mode==='reroute'?[a,b]:mode==='other-group'&&id==='second'
                    ?[{...a,limitGroup:'nonLuna'}]:[a];
                const args=requestContext.run({lunaDeadline:{}},()=>owner._providerAcquireArgs(candidates,admission,id));
                expect(await owner._weightedQueueCall('enqueue',{id,keyId:'same-key',weight:1,
                    deadlineAt:Date.now()+5000,maxWaiters:30,args})).toMatchObject({queued:true});
            }
            await clients[0].command(['SET',root+':epoch','0']);
            const state=consume=>providerRpmState(workers[0],a.providerType,a.uuid,a.rpmLimit,consume,
                {group:'luna',limit:a.groupRpmLimit});
            expect(await state(true)).toMatchObject({allowed:true,used:1,groupUsed:1});
            const dispatch=await workers[0]._weightedQueueCall('pump',{ids,random:0.5});
            const claim=await workers[1]._weightedQueueCall('pump',{ids:['second'],skipDispatch:true});
            const grants=[dispatch,claim].flatMap(r=>Array.isArray(r.grants)?r.grants:[]);
            const expected=mode==='reroute'?['a','b','b']:mode==='other-group'?['a','a']:['a'];
            expect(grants.map(g=>g.uuid).sort()).toEqual(expected);
            expect(grants.find(g=>g.id==='first').uuid).toBe('a');
            expect((await workers[0].providerQueueSnapshot()).total).toBe(3-expected.length);
            // A claim is not a debit. Cancellation and a fresh pump can reuse the headroom.
            expect(await state(false)).toMatchObject({allowed:true,used:1,groupUsed:1});
            for(const g of grants) await workers[g.id==='second'?1:0].release(g.leaseId);
            if(expected.length===1) {
                const fresh=await workers[1]._weightedQueueCall('pump',{ids:['second'],random:0.5});
                expect(fresh.grants.map(g=>g.id)).toEqual(['second']);
                await workers[1].release(fresh.grants[0].leaseId);
            }
            for(const id of ids) await workers[0]._weightedQueueCall('cancel',{id});
            expect((await workers[0].listProviderLeases()).total).toBe(0);
            expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
        });

    test('unclaimed worker grants occupy remaining RPM until cancellation without changing the sticky binding', async()=>{
        const [dispatcher,owner]=workers;
        const key=dispatcher.providerRpmNamespace+':epoch';
        const a=codex('a',{limitGroup:'luna',concurrencyLimit:4,rpmLimit:5,groupRpmLimit:1});
        const b={...a,uuid:'b'};
        const opts={requestedModel:'gpt-6-luna',affinityKey:'old-binding',routedProviderKey:a.providerType+':a'};
        const argsFor=(worker,list,id)=>requestContext.run({lunaDeadline:{}},()=>worker._providerAcquireArgs(list,opts,id));
        const affinity=namespace+':affinity:'+argsFor(owner,[a],'seed')[7];
        await clients[0].command(['SET',affinity,a.providerType+':a']);
        await clients[0].command(['SET',key,String(Date.now()+60000)]);
        for(const id of ['owned','wait']) {
            const args=argsFor(owner,[a],id);
            await owner._weightedQueueCall('enqueue',{id,keyId:'older',weight:1,deadlineAt:Date.now()+5000,maxWaiters:10,args});
        }
        await clients[0].command(['SET',key,'0']);
        await dispatcher._weightedQueueCall('pump',{ids:[],random:0.2});
        expect((await dispatcher.providerQueueSnapshot()).total).toBe(1);
        // Before the owner claims, a second pump must not redispatch that last permit.
        await dispatcher._weightedQueueCall('pump',{ids:[],random:0.3});
        expect((await dispatcher.providerQueueSnapshot()).total).toBe(1);
        expect(await clients[0].command(['GET',affinity])).toBe(a.providerType+':a');
        await owner._weightedQueueCall('cancel',{id:'wait'});
        // The queue is now empty but another worker still owns the outstanding grant.
        const direct=await dispatcher._weightedQueueCall('enqueue',{id:'new',keyId:'new',weight:1,
            deadlineAt:Date.now()+5000,maxWaiters:10,args:argsFor(dispatcher,[a,b],'new')});
        expect(direct.uuid).toBe('b');
        expect(await clients[0].command(['GET',affinity])).toBe(a.providerType+':a');
        await dispatcher.release(direct.leaseId);
        await owner._weightedQueueCall('cancel',{id:'owned'});
        const next=await dispatcher._weightedQueueCall('enqueue',{id:'reuse',keyId:'new',weight:1,
            deadlineAt:Date.now()+5000,maxWaiters:10,args:argsFor(dispatcher,[a,b],'reuse')});
        expect(next.uuid).toBe('a');
        await dispatcher.release(next.leaseId);
        expect((await dispatcher.listProviderLeases()).total).toBe(0);
    });

    test('RPM-full candidates queue and honor retryAfter while claims keep polling',async()=>{
        const candidate=codex('rpm-fixture',{rpmLimit:1});
        await clients[0].command(['SET',`${workers[0].providerRpmNamespace}:epoch`,'0']);
        await providerRpmState(workers[0],candidate.providerType,candidate.uuid,1,true);
        const pumps=[],original=workers[0]._weightedQueueCall.bind(workers[0]);
        workers[0]._weightedQueueCall=async(operation,payload)=>{
            const result=await original(operation,payload);
            if(operation==='pump')pumps.push({skip:payload.skipDispatch,attempts:result.dispatchAttempts||0});
            return result;
        };
        const pending=workers[0].acquireWeighted([candidate],{},options('rpm-fixture'));
        for(let i=0;i<100;i++){
            if(pumps.some(p=>p.skip&&p.attempts===0))break;
            await new Promise(resolve=>setTimeout(resolve,10));
        }
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        expect(pumps.some(p=>p.skip&&p.attempts===0)).toBe(true);
        const hash=createHash('sha256').update(`${candidate.providerType}:${candidate.uuid}`).digest('hex');
        await clients[0].command(['DEL',`${workers[0].providerRpmNamespace}:${hash}:window`,`${workers[0].providerRpmNamespace}:${hash}:last-send`]);
        workers[0].providerQueue.wake();
        const lease=await pending;expect(lease.uuid).toBe(candidate.uuid);
        await workers[0].release(lease.leaseId);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    });

    test('grant fencing permits only the owning worker to claim once',async()=>{
        const hold=await workers[0].acquire([codex()]);
        const id='fenced-fixture';
        await workers[1]._weightedQueueCall('enqueue',{id,keyId:'fenced',weight:1,deadlineAt:Date.now()+5000,maxWaiters:1000,args:workers[1]._providerAcquireArgs([codex()],{},id)});
        await workers[0].release(hold.leaseId);
        const wrongOwner=await workers[0]._weightedQueueCall('pump',{ids:[id],random:0.5});
        expect(Array.isArray(wrongOwner.grants)?wrongOwner.grants:[]).toEqual([]);
        const claimed=await workers[1]._weightedQueueCall('pump',{ids:[id],random:0.5});
        expect(claimed.grants).toHaveLength(1);expect(claimed.grants[0].fence).toEqual(expect.any(String));
        const duplicate=await workers[1]._weightedQueueCall('pump',{ids:[id],random:0.5});
        expect(Array.isArray(duplicate.grants)?duplicate.grants:[]).toEqual([]);
        expect((await workers[0].listProviderLeases()).total).toBe(1);
        await workers[1].release(claimed.grants[0].leaseId);
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    });

    test('abortSignal alias cancels Redis waiting with REQUEST_ABORTED and leaves no grant', async () => {
        const hold = await workers[0].acquire([codex()]);
        const controller = new AbortController();
        const pending = workers[1].acquireWeighted([codex()], {}, options('abort-alias', { abortSignal: controller.signal })).catch(e => e);
        await new Promise(resolve => setTimeout(resolve, 30));
        controller.abort();
        expect(await pending).toMatchObject({ status: 499, code: 'REQUEST_ABORTED', providerQueueOutcome: 'cancelled' });
        await workers[0].release(hold.leaseId);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
        expect((await workers[0].listProviderLeases()).total).toBe(0);
    });
    test('account rotation across workers retains exactly one Key lease until request scope closes', async () => {
        const store = {};
        await requestContext.run(store, async () => {
            const scope = getProviderLeaseScope();
            store.potluckKeyConcurrencyLease = await workers[0].acquirePotluckKeyLease('rotation-key', { maxConcurrency: 1, leaseScope: scope });
            const manager = new ProviderPoolManager({}, { coordination: workers[0], persistenceEnabled: false });
            const first = await workers[0].acquireWeighted([codex('a')], {}, options('rotation-key'));
            await registerProviderLease(scope, workers[0], first, 'gpt-6-sol');
            await manager.releaseAccountSlot(first.providerType, first.uuid);
            const second = await workers[0].acquireWeighted([codex('a')], {}, options('rotation-key'));
            await registerProviderLease(scope, workers[0], second, 'gpt-6-sol');
            expect((await workers[1].acquirePotluckKeyLease('rotation-key', { maxConcurrency: 1 })).acquired).toBe(false);
            expect((await workers[0].listProviderLeases()).total).toBe(1);
            await Promise.all([closeProviderLeaseScope(store, 'response_close'), closeProviderLeaseScope(store, 'handler_return')]);
            expect((await workers[0].listProviderLeases()).total).toBe(0);
            const admitted = await workers[1].acquirePotluckKeyLease('rotation-key', { maxConcurrency: 1 });
            expect(admitted.acquired).toBe(true); await admitted.release();
        });
    });

});
