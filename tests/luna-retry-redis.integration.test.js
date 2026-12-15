import { randomUUID, createHash } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { ProviderWeightedQueue } from '../src/runtime/provider-weighted-queue.js';
import { LunaRetryGuard, lunaEgressGroup } from '../src/runtime/luna-retry-guard.js';
import requestContext from '../src/utils/context.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';

// Opt-in only. The caller must supply a newly isolated Redis instance; this
// suite never discovers or falls back to an existing application's Redis.
const suite=process.env.LUNA_RETRY_TEST_REDIS_PORT?describe:describe.skip;
suite('Luna retry guard on explicitly isolated Redis',()=>{
    let clients,workers,pools,guards,namespace,root,stores;
    const provider=(uuid,proxy='exit-a',extra={})=>({uuid,config:{uuid,PROXY_ID:proxy,codexAccountKey:`account-${uuid}`,concurrencyLimit:10,...extra}});
    const normal=async(guard,count)=>{for(let i=0;i<count;i++)await guard.call('event',{normal:true,id:randomUUID()});};
    const now=async()=>{const t=await clients[0].command(['TIME']);return Number(t[0])*1000+Math.floor(Number(t[1])/1000);};
    const reserve=(worker=0,providers=[provider('a')],extra={})=>{
        const store={requestAudit:{}};stores.push(store);
        return requestContext.run(store,()=>guards[worker].reserve(providers,lunaEgressGroup(providers[0].config),{ttlMs:10000,...extra}));
    };
    beforeEach(async()=>{
        const epoch=`luna-retry-test-${randomUUID()}`;
        clients=[0,1].map(()=>new RedisRespClient({port:Number(process.env.LUNA_RETRY_TEST_REDIS_PORT)}));
        workers=clients.map((redis,i)=>new RedisLeaseCoordinator({redis,epoch,workerId:`synthetic-${i}`,providerRpmNamespace:`aiclient2api:${epoch}:rpm`}));
        await Promise.all(workers.map(w=>w.synchronize()));
        await clients[0].command(['SET',`${workers[0].providerRpmNamespace}:epoch`,'0']);
        namespace=workers[0].namespace;root=`${namespace}:luna-retry:v1`;stores=[];
        pools=workers.map(coordination=>({coordination,globalConfig:{lunaRetry:{egressMode:'enforce',budgetMode:'enforce',retryBurst:0,maxRetryRatio:0.5,maxConcurrentRetries:4,maxConcurrentRetriesPerGroup:2}},providerStatus:{}}));
        guards=pools.map(p=>new LunaRetryGuard(p));
    });
    afterEach(async()=>{
        jest.restoreAllMocks();
        for(const store of stores)await closeProviderLeaseScope(store);
        for(const w of workers){
            w.providerQueue?.close();
            for(const timer of w.renewTimers.values())clearInterval(timer);
        }
        const keys=await clients[0].command(['KEYS',`${namespace}:*`]);
        if(keys.length)await clients[0].command(['DEL',...keys]);
        await Promise.all(clients.map(c=>c.close()));
    });

    test('parallel workers cannot exceed the atomic global or exit retry concurrency budget',async()=>{
        await normal(guards[0],40);
        const values=await Promise.all(Array.from({length:20},(_,i)=>reserve(i%2,[provider('a',`exit-${i%2}`)])));
        expect(values.filter(v=>v.allowed)).toHaveLength(4);
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(4);
        for(const exit of ['exit-0','exit-1'])expect(Number(await clients[0].command(['ZCARD',`${root}:active:${lunaEgressGroup({PROXY_ID:exit})}`]))).toBe(2);
    });

    test('unsent rollback refunds frequency while sent retries remain in amplification history',async()=>{
        await normal(guards[0],2);
        const first=await reserve();expect(first.allowed).toBe(true);
        await first.release();
        const second=await reserve(1);expect(second.allowed).toBe(true);
        await guards[1].call('sent',{token:second.token});await second.release();
        expect(await reserve()).toMatchObject({allowed:false,reason:'retry_amplification_budget'});
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(0);
        expect(Number(await clients[0].command(['ZCARD',`${root}:retries`]))).toBe(1);
    });

    test('normal weighted waiters take priority and the guard does not mutate that queue',async()=>{
        await normal(guards[0],20);
        const boot=await clients[0].command(['GET',`${namespace}:recovery:boot`]);
        const queue=`${namespace}:weighted:${boot}:openai-codex-oauth:waiting`,expiry=(await now())+60000;
        await clients[0].command(['ZADD',queue,expiry,'synthetic-normal']);
        expect(await reserve()).toMatchObject({allowed:false,reason:'normal_queue_priority'});
        expect(await clients[0].command(['ZSCORE',queue,'synthetic-normal'])).toBe(String(expiry));
    });

    test('canonical live leases and Luna sublimits reserve spare slots for normal business',async()=>{
        await normal(guards[0],20);
        const lease=await workers[0].acquire([{providerType:'openai-codex-oauth',uuid:'a',concurrencyLimit:4,limitGroup:'luna',groupConcurrencyLimit:2}]);
        const providers=[provider('a','exit-a',{concurrencyLimit:4,lunaConcurrencyLimit:2})];
        expect((await guards[1].snapshot(providers)).a.free).toBe(1);
        expect(await reserve(1,providers)).toMatchObject({allowed:false,reason:'normal_capacity_reserved'});
        await workers[0].release(lease.leaseId);
        expect((await reserve(1,providers)).allowed).toBe(true);
    });

    test('multiple account resets trip only their hashed exit; expired cooldown has a single half-open owner',async()=>{
        const group=lunaEgressGroup({PROXY_ID:'exit-a'});
        await guards[0].call('event',{failure:true,id:'one',group,account:'hashed-account-a'});
        await guards[1].call('event',{failure:true,id:'two',group,account:'hashed-account-b'});
        let state=await guards[0].snapshot([provider('a'),provider('b','exit-b')]);
        expect(state.a.level).toBe('open');expect(state.b.level).toBe('healthy');
        await clients[0].command(['HSET',`${root}:group:${group}`,'until','1']);
        const probes=await Promise.all(guards.map((g,i)=>g.call('probe',{group,token:`probe-${i}`})));
        expect(probes.filter(p=>p.allowed)).toHaveLength(1);
        const owner=probes[0].allowed?'probe-0':'probe-1';
        await guards[0].call('event',{id:'success',group,account:'hashed-account-a',success:true,probe:owner});
        state=await guards[1].snapshot([provider('a')]);expect(state.a.level).toBe('healthy');
        const keys=await clients[0].command(['KEYS',`${root}:*`]);
        expect(keys.join(' ')).not.toMatch(/exit-a|account-a|account-b/);
    });

    test('duplicate failure or one noisy account cannot create a multi-account incident',async()=>{
        const group=lunaEgressGroup({PROXY_ID:'exit-a'});
        await guards[0].call('event',{failure:true,id:'first',group,account:'same-hash'});
        await guards[1].call('event',{failure:true,id:'first',group,account:'other-hash'});
        await guards[0].call('event',{failure:true,id:'next',group,account:'same-hash'});
        expect((await guards[0].snapshot([provider('a')])).a).toMatchObject({level:'suspect',failures:1});
    });

    test('stale successful probes cannot clear a newer incident and old release cannot clear the new owner',async()=>{
        const group=lunaEgressGroup({PROXY_ID:'exit-a'});
        for(const [id,account]of [['one','a'],['two','b']])await guards[0].call('event',{id,account,group,failure:true});
        await clients[0].command(['HSET',`${root}:group:${group}`,'until','1']);
        await guards[0].call('probe',{group,token:'old'});
        await guards[1].call('event',{id:'third',account:'c',group,failure:true});
        await guards[0].call('event',{id:'late',group,success:true,probe:'old'});
        expect((await guards[0].snapshot([provider('a')])).a.level).toBe('open');
        await clients[0].command(['HSET',`${root}:group:${group}`,'until','1']);
        await guards[1].call('probe',{group,token:'new'});
        await guards[0].call('release_probe',{group,token:'old'});
        expect((await guards[0].call('probe',{group,token:'third'})).allowed).toBe(false);
    });

    test('finite failure window removes stale evidence and cooldown includes bounded jitter',async()=>{
        const group=lunaEgressGroup({PROXY_ID:'exit-a'}),before=await now();
        for(const [id,account]of [['one','a'],['two','b']])await guards[0].call('event',{id,account,group,failure:true});
        const until=Number(await clients[0].command(['HGET',`${root}:group:${group}`,'until']));
        expect(until-before).toBeGreaterThanOrEqual(7900);expect(until-before).toBeLessThanOrEqual(12500);
        await clients[0].command(['DEL',`${root}:group:${group}`]);
        await clients[0].command(['ZADD',`${root}:group:${group}:failures`,'1','a','1','b']);
        expect((await guards[0].snapshot([provider('a')])).a).toMatchObject({level:'healthy',failures:0});
    });

    test('shadow keeps counting would-denied retry concurrency and sent frequency',async()=>{
        pools.forEach(p=>{p.globalConfig.lunaRetry.budgetMode='shadow';});
        const first=await reserve(),second=await reserve(1);
        expect(first).toMatchObject({allowed:true,shadowReason:'retry_amplification_budget'});
        expect(second.allowed).toBe(true);
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(2);
        await guards[0].call('sent',{token:first.token});await first.release();
        await guards[1].call('sent',{token:second.token});await second.release();
        expect(Number(await clients[0].command(['ZCARD',`${root}:retries`]))).toBe(2);
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(0);
    });

    test('scope cancellation releases reservations even without a subsequent transport attempt',async()=>{
        await normal(guards[0],10);const controller=new AbortController();
        const permit=await reserve(0,[provider('a')],{signal:controller.signal});expect(permit.allowed).toBe(true);
        controller.abort();await Promise.all([...stores[0].providerLeaseScope.pending]);
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(0);
        expect(Number(await clients[0].command(['ZCARD',`${root}:retries`]))).toBe(0);
    });

    test('expired permits cannot consume new concurrency and host clock skew cannot bypass frequency',async()=>{
        await normal(guards[0],2);const first=await reserve();
        await guards[0].call('sent',{token:first.token});
        await clients[0].command(['ZADD',`${root}:active`,'1',first.token]);
        await clients[0].command(['ZADD',`${root}:active:${first.group}`,'1',first.token]);
        jest.spyOn(Date,'now').mockReturnValue(Date.now()+86400000);
        expect(await reserve(1)).toMatchObject({allowed:false,reason:'retry_amplification_budget'});
        await first.release();
    });

    test('Redis failures never activate a local retry-budget fallback',async()=>{
        await normal(guards[0],10);
        jest.spyOn(clients[1],'evalScript').mockRejectedValue(new Error('synthetic unavailable'));
        expect(await reserve(1)).toMatchObject({allowed:false,reason:'retry_coordination_unavailable'});
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(0);
    });

    test('a locally known send retains frequency when its Redis sent marker was lost',async()=>{
        await normal(guards[0],2);const permit=await reserve();expect(permit.allowed).toBe(true);
        await guards[0].call('release',{token:permit.token,group:permit.group,sent:true});
        expect(await reserve(1)).toMatchObject({allowed:false,reason:'retry_amplification_budget'});
        expect(Number(await clients[0].command(['ZCARD',`${root}:active`]))).toBe(0);
    });

    test('short policy windows and later short grants cannot expire a 100-second active authorization',async()=>{
        pools.forEach(pool=>Object.assign(pool.globalConfig.lunaRetry,{windowMs:1000,cooldownMs:1000,maxCooldownMs:1000,probeTtlMs:1000,retryBurst:4}));
        const first=await reserve(0,[provider('long')],{ttlMs:100000.75});expect(first.allowed).toBe(true);
        const before=Number(await clients[0].command(['PTTL',`${root}:active`]));
        const short=await reserve(1,[provider('short','exit-b')],{ttlMs:1000});expect(short.allowed).toBe(true);
        const after=Number(await clients[0].command(['PTTL',`${root}:active`]));
        expect(before).toBeGreaterThan(99000);expect(after).toBeGreaterThan(98000);
        expect(Number(await clients[0].command(['PTTL',`${root}:reservation:${first.token}`]))).toBeGreaterThan(98000);
        expect(Number(await clients[0].command(['PTTL',`${root}:pending:${first.group}`]))).toBeGreaterThan(98000);
        await new Promise(resolve=>setTimeout(resolve,2100));
        expect(Number(await clients[0].command(['EXISTS',`${root}:reservation:${first.token}`]))).toBe(1);
        expect(Number(await clients[0].command(['ZCOUNT',`${root}:active`,'('+await now(),'+inf']))).toBe(1);
        await first.release();await short.release();
    });

    test('held-slot internal retry still obeys zero amplification budget and does not require another account slot',async()=>{
        pools.forEach(pool=>Object.assign(pool.globalConfig.lunaRetry,{maxRetryRatio:0,retryBurst:0,reserveNormalSlots:1}));
        const lease=await workers[0].acquire([{providerType:'openai-codex-oauth',uuid:'a',concurrencyLimit:1,limitGroup:'luna',groupConcurrencyLimit:1}]);
        const account=[provider('a','exit-a',{concurrencyLimit:1,lunaConcurrencyLimit:1})];
        expect(await reserve(0,account,{internalRetry:true,slotHeldProviderUuid:'a'})).toMatchObject({allowed:false,reason:'retry_amplification_budget'});
        pools[1].globalConfig.lunaRetry.retryBurst=1;
        const permit=await reserve(1,account,{internalRetry:true,slotHeldProviderUuid:'a'});expect(permit.allowed).toBe(true);
        expect(Number(await clients[0].command(['ZCARD',`${namespace}:active:openai-codex-oauth:a`]))).toBe(1);
        expect(Number(await clients[0].command(['ZCARD',`${root}:pending:${permit.group}`]))).toBe(0);
        await permit.release();await workers[0].release(lease.leaseId);
    });

    test('shadow uses the complete exit group and credits its already acquired account slot exactly once',async()=>{
        pools[0].globalConfig.lunaRetry.budgetMode='shadow';await normal(guards[0],20);
        const account=[provider('a','exit-a',{concurrencyLimit:1}),provider('sibling','exit-a',{concurrencyLimit:1})];
        const lease=await workers[0].acquire([{providerType:'openai-codex-oauth',uuid:'a',concurrencyLimit:1,limitGroup:'luna'}]);
        const permit=await reserve(0,account,{slotHeldProviderUuid:'a'});
        expect(permit).toMatchObject({allowed:true,shadowReason:'retry_budget_available'});
        expect(Number(await clients[0].command(['ZCARD',`${root}:pending:${permit.group}`]))).toBe(0);
        await permit.release();await workers[0].release(lease.leaseId);
    });

    test('atomic weighted direct admission ranks only sendable exits without destroying session affinity',async()=>{
        const type='openai-codex-oauth',a={providerType:type,uuid:'suspect',concurrencyLimit:2,lunaHealthRank:1,preferred:true},
            b={providerType:type,uuid:'healthy',concurrencyLimit:2,lunaHealthRank:0,rpmLimit:1};
        const affinity='luna-rank-affinity',first=await workers[0].acquire([a],{requestedModel:'gpt-6-luna',affinityKey:affinity});
        await workers[0].release(first.leaseId);
        const store={requestAudit:{}};stores.push(store);
        await requestContext.run(store,async()=>{
            const healthy=await workers[0].acquireWeighted([a,b],{requestedModel:'gpt-6-luna',affinityKey:affinity,routedProviderKey:`${type}:suspect`},{deadlineAt:Date.now()+1000});
            expect(healthy.uuid).toBe('healthy');await workers[0].release(healthy.leaseId);
            const hash=createHash('sha256').update(affinity).digest('hex');
            expect(await clients[0].command(['GET',`${namespace}:affinity:${hash}`])).toBe(`${type}:suspect`);
            await providerRpmState(workers[0],type,'healthy',1,true);
            const fallback=await workers[1].acquireWeighted([a,{...b,lunaHealthRank:-1}],{requestedModel:'gpt-6-luna',affinityKey:affinity,routedProviderKey:`${type}:healthy`},{deadlineAt:Date.now()+1000});
            expect(fallback.uuid).toBe('suspect');expect(store.requestAudit.providerQueueOutcome).toBe('direct');
            await workers[1].release(fallback.leaseId);
        });
    });

    test('a queued grant keeps health ranks through serialization and dispatch under the existing fair queue',async()=>{
        const type='openai-codex-oauth',a={providerType:type,uuid:'queued-suspect',concurrencyLimit:1,lunaHealthRank:1,preferred:true},
            b={providerType:type,uuid:'queued-healthy',concurrencyLimit:1,lunaHealthRank:0};
        const aHold=await workers[0].acquire([a]),bHold=await workers[0].acquire([b]);
        // Trigger the real Redis pump after both leases are free. A grant made
        // between the releases would not exercise the priority comparison.
        const queue=workers[1].providerQueue=new ProviderWeightedQueue(workers[1]);
        jest.spyOn(queue,'wake').mockImplementation(()=>{});
        const store={requestAudit:{}};stores.push(store);
        await requestContext.run(store,async()=>{
            const pending=workers[1].acquireWeighted([a,b],{requestedModel:'gpt-6-luna'},{keyId:'queued-business',deadlineAt:Date.now()+3000});
            for(let i=0;i<100&&!store.providerLeaseScope?.providerQueueWaiting;i++)await new Promise(resolve=>setTimeout(resolve,5));
            expect(store.providerLeaseScope.providerQueueWaiting).toBe(1);
            await workers[0].release(aHold.leaseId);
            await workers[0].release(bHold.leaseId);
            await expect(workers[0].acquire([a,b])).rejects.toMatchObject({status:429});
            await queue.pump();
            const grant=await pending;
            try {
                expect(grant.uuid).toBe('queued-healthy');
                expect(store.requestAudit.providerQueueOutcome).toBe('granted');
                expect(store.providerLeaseScope.providerQueueWaiting).toBe(0);
            } finally { await workers[1].release(grant.leaseId); }
        });
    });
});
