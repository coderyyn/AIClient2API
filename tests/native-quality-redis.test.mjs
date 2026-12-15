import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';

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
test('C3 global business waiters have priority, no queue or debit for monitor', async () => {
    await resetRpm();
    const waiting = `${coordinator.namespace}:weighted:${coordinator.bootId}:openai-codex-oauth:waiting`;
    await client.command(['ZADD', waiting, Date.now() + 60000, 'synthetic-business-waiter']);
    assert.equal(await coordinator.acquireNativeQuality(candidate), null);
    assert.deepEqual(await coordinator.acquireNativeQuality(candidate, { reportBusy: true }), { busy: true });
    assert.equal(Number(await client.command(['ZCARD', rpmWindow])), 0);
    await client.command(['DEL', waiting]);
});
const lunaBusiness = { ...candidate, rpmLimit: 0, groupRpmLimit: 0, limitGroup: 'luna', groupConcurrencyLimit: 0 };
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
