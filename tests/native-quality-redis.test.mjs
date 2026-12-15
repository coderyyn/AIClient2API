import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { ProviderWeightedQueue } from '../src/runtime/provider-weighted-queue.js';
import requestContext from '../src/utils/context.js';
import { setTimeout as delay } from 'node:timers/promises';

// Run only against the task-owned network=none Redis container, from another
// task-owned container sharing its network namespace. No host/production URL.
if (process.env.NATIVE_QUALITY_ISOLATED_REDIS !== 'true') throw new Error('isolated Redis required');
const client = new RedisRespClient({ host: '127.0.0.1', port: 6379 });
const epoch = `native-quality-synthetic-${randomUUID()}`;
const coordinator = new RedisLeaseCoordinator({ redis: client, epoch, providerRpmNamespace: `${epoch}:rpm`, workerId: 'synthetic-control' });
const type = 'openai-codex-oauth';
const candidate = { providerType: type, uuid: 'synthetic-credential', concurrencyLimit: 2, groupConcurrencyLimit: 1, rpmLimit: 3, groupRpmLimit: 2, limitGroup: 'nonLuna' };
const rpmHash = createHash('sha256').update(`${type}:${candidate.uuid}`).digest('hex');
const rpmWindow = `${coordinator.providerRpmNamespace}:${rpmHash}:window`;
const groupWindow = `${coordinator.providerRpmNamespace}:${rpmHash}:nonLuna:window`;
await coordinator.synchronize();
// Simulate elapsed cold-start safety time in this private synthetic store only.
await client.command(['SET', `${coordinator.providerRpmNamespace}:epoch`, Date.now() - 60001]);
test.after(async () => {
    for (const lease of [...coordinator.activeLeases.keys()]) await coordinator.release(lease);
    await client.close();
});
async function resetRpm() {
    // Clearing only windows intentionally trips the production lost-window
    // safety guard. Reset the entire synthetic target fixture together.
    await client.command(['DEL', rpmWindow, groupWindow,
        `${coordinator.providerRpmNamespace}:${rpmHash}:last-send`, `${coordinator.providerRpmNamespace}:${rpmHash}:nonLuna:last-send`]);
    await client.command(['SET', `${coordinator.providerRpmNamespace}:epoch`, Date.now() - 60001]);
}

test('C3 100 simultaneous diagnostic claims grant one target, debit RPM once', async () => {
    const results = await Promise.all(Array.from({ length: 100 }, () => coordinator.acquireNativeQuality(candidate)));
    const leases = results.filter(Boolean);
    assert.equal(leases.length, 1);
    assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 1);
    assert.equal(Number(await client.command(['ZCARD', groupWindow])), 1);
    assert.equal(await coordinator.renewNativeQuality(leases[0].leaseId), true);
    await coordinator.release(leases[0].leaseId);
    assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 1, 'release must not refund RPM');
});
test('a diagnostic can take an idle slot despite queued business, without jumping the queue for business', async () => {
    await resetRpm();
    const waiting = `${coordinator.namespace}:weighted:${coordinator.bootId}:openai-codex-oauth:waiting`;
    await client.command(['ZADD', waiting, Date.now() + 60000, 'synthetic-business-waiter']);
    let lease;
    try {
        await assert.rejects(coordinator.acquire([candidate]), {code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
        lease = await coordinator.acquireNativeQuality(candidate);
        assert.ok(lease?.leaseId);
        assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 1);
        assert.equal(Number(await client.command(['ZCARD', waiting])), 1);
    } finally {
        if (lease) await coordinator.release(lease.leaseId);
        await client.command(['ZREM', waiting, 'synthetic-business-waiter']);
    }
});
const lunaBusiness = { ...candidate, rpmLimit: 0, groupRpmLimit: 0, limitGroup: 'luna', groupConcurrencyLimit: 0 };

const waiting = (waitId = randomUUID(), waitMs = 5000) => ({ reportBusy: true, waitId, waitMs });
const account = (params={}) => ({ ...lunaBusiness, uuid: randomUUID(), ...params });
const denied = { code:'PROVIDER_CONCURRENCY_EXHAUSTED' };
test('the next released slot goes to the waiting diagnostic before a real weighted dispatch, never revoking work', async () => {
    const target = account({concurrencyLimit:1});
    const opts = waiting();
    const peer = new RedisLeaseCoordinator({redis:client, epoch, providerRpmNamespace:coordinator.providerRpmNamespace, workerId:'queue-worker'});
    await peer.synchronize();
    const hold = await coordinator.acquire([target]);
    const queue = peer.providerQueue = new ProviderWeightedQueue(peer);
    const store = {requestAudit:{}};
    const controller = new AbortController();
    let pending, diagnostic;
    try {
        pending = requestContext.run(store, () => peer.acquireWeighted([target], {requestedModel:'gpt-6-luna'},
            {keyId:'priority-test',deadlineAt:Date.now()+5000,signal:controller.signal}));
        pending.catch(()=>{});
        for(let i=0;i<100 && !store.providerLeaseScope?.providerQueueWaiting;i++) await delay(5);
        assert.equal(store.providerLeaseScope.providerQueueWaiting,1);
        assert.deepEqual(await coordinator.acquireNativeQuality(target,opts), {busy:true});
        assert.equal((await coordinator.listProviderLeases()).total,1);
        assert.equal(await coordinator.release(hold.leaseId),true);
        // Intentionally let the business worker race ahead of the diagnostic's next poll.
        await queue.pump();
        await delay(95);
        assert.equal((await peer.providerQueueSnapshot()).total,1);
        assert.equal((await coordinator.listProviderLeases()).total,0,'a waiting intent is not an active lease');
        diagnostic=await coordinator.acquireNativeQuality(target,opts);
        assert.ok(diagnostic?.leaseId);
        assert.equal((await peer.providerQueueSnapshot()).total,1);
        assert.equal(await coordinator.release(diagnostic.leaseId),true);
        diagnostic=null;
        const business=await pending;
        assert.equal(business.uuid,target.uuid);
        assert.equal(store.requestAudit.providerQueueOutcome,'granted');
        assert.equal(await peer.release(business.leaseId),true);
    } finally {
        controller.abort();
        await pending?.catch(()=>{});
        queue.close();
        for(const c of [coordinator,peer]) for(const id of [...c.activeLeases.keys()]) await c.release(id);
        await coordinator.cancelNativeQualityWait?.(target,opts.waitId);
    }
});
test('C3 diagnostic uses a free slot beside active business work without changing the business lease', async () => {
    await resetRpm();
    const business = await coordinator.acquire([lunaBusiness], { requestedModel: 'gpt-6-sol' });
    assert.ok(business?.leaseId);
    const lease = await coordinator.acquireNativeQuality(candidate);
    assert.ok(lease?.leaseId, 'one of two slots is free');
    assert.equal(await coordinator.renew(business.leaseId), true);
    await coordinator.release(lease.leaseId);
    await coordinator.release(business.leaseId);
});
test('C3 diagnostic never exceeds the account concurrency limit', async () => {
    await resetRpm();
    const first = await coordinator.acquire([lunaBusiness], { requestedModel: 'gpt-6-sol' });
    const second = await coordinator.acquire([lunaBusiness], { requestedModel: 'gpt-6-sol' });
    assert.ok(first?.leaseId && second?.leaseId);
    assert.equal(await coordinator.acquireNativeQuality(candidate), null);
    assert.deepEqual(await coordinator.acquireNativeQuality(candidate, { reportBusy: true }), { busy: true });
    assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 0);
    await coordinator.release(first.leaseId);
    await coordinator.release(second.leaseId);
});
test('C3 nonLuna RPM is shared with business and cancellation never refunds', async () => {
    const a = await coordinator.acquireNativeQuality(candidate); assert.ok(a); await coordinator.release(a.leaseId);
    const b = await coordinator.acquireNativeQuality(candidate); assert.ok(b); await coordinator.release(b.leaseId);
    assert.equal(await coordinator.acquireNativeQuality(candidate), null);
    assert.equal(await coordinator.acquireNativeQuality(candidate, { reportBusy: true }), null);
    assert.equal(Number(await client.command(['ZCARD', groupWindow])), 2);
    assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 2);
});
test('control borrows a live execution boot without joining or advancing the business recovery quorum', async () => {
    await resetRpm();
    const observer = new RedisLeaseCoordinator({ redis: client, epoch, providerRpmNamespace: coordinator.providerRpmNamespace, workerId: 'control-only' });
    const key = coordinator.namespace + ':recovery:workers';
    const members = await client.command(['SCARD', key]);
    const params = { ...candidate, uuid: 'control-lease', qualityBoot: coordinator.bootId };
    await assert.rejects(observer.acquireNativeQuality({ ...params, qualityBoot: 'stale' }), /coordination/i);
    const lease = await observer.acquireNativeQuality(params);
    assert.ok(lease);
    try {
        assert.equal(await observer.renewNativeQuality(lease.leaseId), true);
        assert.equal(observer.bootId, null);
        assert.equal(await client.command(['SCARD', key]), members);
    } finally { assert.equal(await observer.release(lease.leaseId), true); }
});

test('C zero total/group limits remain unlimited beside business while a separate atomic marker admits only one diagnostic', async () => {
    for (const limits of [{ concurrencyLimit: 0, groupConcurrencyLimit: 0 },
        { concurrencyLimit: 0, groupConcurrencyLimit: 2 }, { concurrencyLimit: 2, groupConcurrencyLimit: 0 }]) {
        const target = { ...candidate, ...limits, uuid: 'unlimited-' + randomUUID(), rpmLimit: 0, groupRpmLimit: 0 };
        const business = await coordinator.acquire([target], { requestedModel: 'gpt-6-sol' });
        assert.ok(business?.leaseId);
        const claims = await Promise.all(Array.from({ length: 100 }, () => coordinator.acquireNativeQuality(target)));
        const leases = claims.filter(row => row?.leaseId);
        assert.equal(leases.length, 1, 'diagnostic-only mutex must not be simulated by clamping a business limit');
        const key = `${coordinator.namespace}:quality-active:${type}:${target.uuid}`;
        assert.equal(await client.command(['GET', key]), leases[0].leaseId);
        assert.equal(coordinator.renewTimers.has(leases[0].leaseId), false, 'a stopped monitor cannot reserve capacity forever');
        assert.equal(await coordinator.renewNativeQuality(leases[0].leaseId), true);
        if (limits.concurrencyLimit === 0 && limits.groupConcurrencyLimit === 0) {
            const anotherBusiness = await coordinator.acquire([target], { requestedModel: 'gpt-6-sol' });
            assert.ok(anotherBusiness?.leaseId, 'unlimited business remains unlimited while a diagnostic is active');
            await coordinator.release(anotherBusiness.leaseId);
        } else await assert.rejects(coordinator.acquire([target], { requestedModel: 'gpt-6-sol' }),
            { status: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED' }, 'positive total/group business limits still apply');
        await coordinator.release(leases[0].leaseId);
        assert.equal(await client.command(['GET', key]), null);
        assert.equal(await coordinator.renew(business.leaseId), true);
        await coordinator.release(business.leaseId);
    }
});

test('C positive account or group limits cannot be bypassed when the other limit is unlimited', async () => {
    for (const limits of [{ concurrencyLimit: 1, groupConcurrencyLimit: 0 }, { concurrencyLimit: 0, groupConcurrencyLimit: 1 }]) {
        const target = { ...candidate, ...limits, uuid: 'bounded-' + randomUUID(), rpmLimit: 0, groupRpmLimit: 0 };
        const business = await coordinator.acquire([target], { requestedModel: 'gpt-6-sol' });
        assert.ok(business?.leaseId);
        assert.deepEqual(await coordinator.acquireNativeQuality(target, { reportBusy: true }), { busy: true });
        assert.equal(await client.command(['GET', `${coordinator.namespace}:quality-active:${type}:${target.uuid}`]), null);
        await coordinator.release(business.leaseId);
    }
});

test('waiting on one account leaves other routes, spare slots and an existing affinity untouched', async () => {
    const a = account({ concurrencyLimit: 1 }), b = account({ concurrencyLimit: 1 });
    const opts = waiting();
    const affinityKey = 'affinity-' + a.uuid;
    const redisKey = coordinator.namespace + ':affinity:' + createHash('sha256').update(affinityKey).digest('hex');
    const held = await coordinator.acquire([a], { affinityKey });
    const bound = await client.command(['GET',redisKey]);
    assert.equal(bound, type + ':' + a.uuid);
    assert.deepEqual(await coordinator.acquireNativeQuality(a, opts), {busy:true});
    await coordinator.release(held.leaseId);
    try {
        for (const options of [{}, {affinityKey}, {mixedScope:'test'}, {routedProviderKey:bound}]) {
            await assert.rejects(coordinator.acquire([a],options), denied);
        }
        assert.equal(await client.command(['GET',redisKey]),bound);
        const other = await coordinator.acquire([a,b], {routedProviderKey:bound});
        assert.equal(other.uuid,b.uuid);
        await coordinator.release(other.leaseId);
        assert.equal((await coordinator.acquireNativeQuality(a)),null,'another diagnostic cannot steal the turn');
        await coordinator.cancelNativeQualityWait(a,randomUUID());
        await assert.rejects(coordinator.acquire([a]),denied);
    } finally { await coordinator.cancelNativeQualityWait(a,opts.waitId); }
    const after = await coordinator.acquire([a]);
    await coordinator.release(after.leaseId);
});

test('eligible diagnostic protects only its next total or nonLuna slot; a blocked group never idles a Luna slot', async () => {
    for (const total of [0,3]) {
        const q = account({concurrencyLimit:total,limitGroup:'nonLuna',groupConcurrencyLimit:1});
        const l = {...q,limitGroup:'luna',groupConcurrencyLimit:0};
        const hold = await coordinator.acquire([q]);
        const opts = waiting();
        assert.deepEqual(await coordinator.acquireNativeQuality(q,opts),{busy:true});
        const independent = await coordinator.acquire([l]);
        assert.ok(independent.leaseId);
        await coordinator.release(hold.leaseId);
        const spare = await coordinator.acquire([l]);
        assert.ok(spare.leaseId);
        await assert.rejects(coordinator.acquire([q]),denied);
        if (total) await assert.rejects(coordinator.acquire([l]),denied);
        const granted = await coordinator.acquireNativeQuality(q,opts);
        assert.ok(granted?.leaseId);
        for (const id of [granted.leaseId,independent.leaseId,spare.leaseId]) assert.equal(await coordinator.release(id),true);
    }
});

test('expired or cancelled priority cannot affect a new owner or a later request', async () => {
    const a=account({concurrencyLimit:1});
    const first=waiting(randomUUID(),40);
    const hold=await coordinator.acquire([a]);
    assert.deepEqual(await coordinator.acquireNativeQuality(a, first),{busy:true});
    await coordinator.release(hold.leaseId);
    await delay(75);
    const next=await coordinator.acquire([a]);
    const other=waiting();
    assert.deepEqual(await coordinator.acquireNativeQuality(a,other),{busy:true});
    await coordinator.cancelNativeQualityWait(a,first.waitId);
    await coordinator.release(next.leaseId);
    await assert.rejects(coordinator.acquire([a]),denied);
    await coordinator.cancelNativeQualityWait(a,other.waitId);
    const retry=await coordinator.acquire([a]);
    assert.equal(await coordinator.release(retry.leaseId),true);
});

test('cross-worker diagnostics cap at four; no fifth priority hold while all four are running', async () => {
    const peer=new RedisLeaseCoordinator({redis:client,epoch,providerRpmNamespace:coordinator.providerRpmNamespace,workerId:'control-test'});
    const q=account({concurrencyLimit:1}), opts=waiting();
    const held=await coordinator.acquire([q]);
    assert.deepEqual(await coordinator.acquireNativeQuality(q,opts),{busy:true});
    const claims=await Promise.all(Array.from({length:9},async(_,i)=>{
        const worker=i%2?peer:coordinator;
        const lease=await worker.acquireNativeQuality({...account(),qualityBoot:coordinator.bootId});
        return lease?{worker,lease}:null;
    }));
    const grants=claims.filter(Boolean);
    try {
        assert.equal(grants.length,4);
        await coordinator.release(held.leaseId);
        const business=await coordinator.acquire([q]);
        await coordinator.release(business.leaseId);
    } finally {
        await Promise.all(grants.map(({worker,lease})=>worker.release(lease.leaseId)));
        await coordinator.cancelNativeQualityWait(q,opts.waitId);
    }
});

test('a retry cannot move the wait deadline, and RPM or cooling makes an intent ineligible', async () => {
    const cap = account({concurrencyLimit:1,groupRpmLimit:1});
    const hash = createHash('sha256').update(type+':'+cap.uuid).digest('hex');
    const intent = coordinator.namespace+':quality-wait:'+coordinator.bootId+':'+type+':'+cap.uuid;
    const opts = waiting();
    const key = coordinator.providerRpmNamespace+':'+hash+':nonLuna:window';
    const business={...cap,groupRpmLimit:0};
    const held=await coordinator.acquire([business]);
    assert.deepEqual(await coordinator.acquireNativeQuality(cap,opts),{busy:true});
    const first=JSON.parse(await client.command(['GET',intent]));
    assert.equal(first.id,opts.waitId);
    assert.deepEqual(await coordinator.acquireNativeQuality(cap,{...opts,waitMs:60000}),{busy:true});
    assert.equal(JSON.parse(await client.command(['GET',intent])).deadline,first.deadline);
    assert.equal(Number(await client.command(['ZCARD',key])),0);
    await coordinator.release(held.leaseId);
    const cooldown = coordinator.namespace+':model-cooldown:'+first.candidate.cooldownHash;
    await client.command(['SET',cooldown,'synthetic','PX',5000]);
    const allowed=await coordinator.acquire([business],{requestedModel:'gpt-6-luna'});
    await coordinator.release(allowed.leaseId);
    await client.command(['DEL',cooldown]);
    await assert.rejects(coordinator.acquire([business]),denied);
    const now=await client.command(['TIME']);
    await client.command(['ZADD',key,Number(now[0])*1000,'already-sent']);
    const noSteal=await coordinator.acquire([business]);
    assert.equal(await coordinator.acquireNativeQuality(cap,opts),null);
    assert.equal(await client.command(['GET',intent]),null);
    assert.equal(Number(await client.command(['ZCARD',key])),1);
    await coordinator.release(noSteal.leaseId);
});

test('a weighted business request can claim a different account while a target waits',async()=>{
    const a=account({concurrencyLimit:1}),b=account({concurrencyLimit:1});
    const opts=waiting();
    const lease=await coordinator.acquire([a]);
    assert.deepEqual(await coordinator.acquireNativeQuality(a,opts),{busy:true});
    await coordinator.release(lease.leaseId);
    const grant=await requestContext.run({requestAudit:{}},()=>coordinator.acquireWeighted([a,b],
        {routedProviderKey:type+':'+a.uuid},{keyId:'another',deadlineAt:Date.now()+2000}));
    assert.equal(grant.uuid,b.uuid);
    await coordinator.release(grant.leaseId);
    await coordinator.cancelNativeQualityWait(a,opts.waitId);
});

test('C3 lost boot/coordination invalidates monitor renewal before any further send', async () => {
    // A fresh synthetic target avoids the exhausted group above.
    const lease = await coordinator.acquireNativeQuality({ ...candidate, uuid: 'synthetic-second' });
    assert.ok(lease);
    await client.command(['SET', `${coordinator.namespace}:recovery:boot`, 'synthetic-other-boot']);
    assert.equal(await coordinator.renewNativeQuality(lease.leaseId), false);
    await assert.rejects(coordinator.acquireNativeQuality({ ...candidate, uuid: 'synthetic-third' }), /coordination/i);
    assert.equal(coordinator.ready, false);
    await coordinator.release(lease.leaseId);
});
