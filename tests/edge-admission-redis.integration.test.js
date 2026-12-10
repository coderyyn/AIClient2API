import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { EdgeAdmissionCoordinator } from '../src/edge-auth/edge-admission.js';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';

// Opt-in only: never discovers or touches an application's configured Redis.
const describeRedis = process.env.EDGE_ADMISSION_TEST_REDIS_PORT ? describe : describe.skip;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

describeRedis('Edge Admission Lua with real Redis', () => {
    let clients;
    let coordinators;
    let namespace;
    const policy = { edgeAdmissionConcurrencyLimit: 1, edgeAdmissionQueueLimit: 10, edgeAdmissionQueueTimeoutMs: 1000 };
    beforeEach(() => {
        namespace = `test:edge-admission:${randomUUID()}`;
        clients = Array.from({ length: 3 }, () => new RedisRespClient({ host: '127.0.0.1', port: Number(process.env.EDGE_ADMISSION_TEST_REDIS_PORT) }));
        coordinators = clients.map(redis => new EdgeAdmissionCoordinator({ redis, namespace, leaseTtlMs: 1000, pollMs: 10 }));
    });
    afterEach(async () => {
        const keys = await clients[0].command(['KEYS', `${namespace}:*`]);
        if (keys.length) await clients[0].command(['DEL', ...keys]);
        await Promise.all(clients.map(client => client.close()));
    });
    test.each([-60000, 60000])('summary uses Redis expiry with a local clock offset of %i ms', async offsetMs => {
        const [one] = coordinators;
        const active = await one.tryAcquire('clock', policy, 'active');
        const waiting = await one.tryAcquire('clock', policy, 'waiting');
        const activeKey = `${namespace}:clock:active`;
        const waitingKey = `${namespace}:clock:waiting`;
        const membership = async () => Promise.all([activeKey, waitingKey].map(key => clients[0].command(['ZRANGE', key, 0, -1, 'WITHSCORES'])));
        const readSummary = async () => {
            const [seconds, micros] = await clients[0].command(['TIME']);
            const redisNow = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
            const clock = jest.spyOn(Date, 'now').mockReturnValue(redisNow + offsetMs);
            try { return await one.status('clock'); } finally { clock.mockRestore(); }
        };

        const initialMembership = await membership();
        await expect(readSummary()).resolves.toEqual({ redis: true, active: 1, waiting: 1 });
        expect(await membership()).toEqual(initialMembership);
        expect(await clients[0].command(['ZSCORE', `${namespace}:clock:unclaimed`, active.leaseId])).not.toBeNull();

        // Host timers can advance at a different rate from the Redis VM clock.
        const expiryAt = Math.max(...initialMembership.map(entries => Number(entries[1])));
        let redisNow = 0;
        for (let attempt = 0; attempt < 200; attempt++) {
            const [seconds, micros] = await clients[0].command(['TIME']);
            redisNow = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
            if (redisNow > expiryAt) break;
            await delay(25);
        }
        expect(redisNow).toBeGreaterThan(expiryAt);
        expect(await clients[0].command(['EXISTS', `${namespace}:lease:${active.leaseId}`])).toBe(0);
        await expect(active.release()).resolves.toBe(false);
        // Waiting metadata retains its grace TTL, but its queue deadline is past.
        expect(await clients[0].command(['EXISTS', `${namespace}:lease:${waiting.leaseId}`])).toBe(1);
        await expect(readSummary()).resolves.toEqual({ redis: true, active: 0, waiting: 0 });
        expect(await membership()).toEqual(initialMembership);
    });

    test('direct admission reports zero wait; promoted waitedMs is stable across await and status',async()=>{
        const [one,two]=coordinators;
        const first=await one.tryAcquire('budget',policy,'first');
        expect((await one.status('budget',first.leaseId,'first')).waitedMs).toBe(0);
        const queued=await one.tryAcquire('budget',policy,'second');
        await delay(70);await first.release();
        const grant=await two.awaitLease('budget',queued.leaseId,'second',policy);
        expect(grant.waitedMs).toBeGreaterThan(0);
        expect((await one.status('budget',queued.leaseId,'second')).waitedMs).toBe(grant.waitedMs);
        await two.release('budget',queued.leaseId,'second');
    });

    test('concurrent admission shares active and queue counts across coordinators', async () => {
        const results = await Promise.allSettled(Array.from({ length: 20 }, (_, index) => coordinators[index % 3].tryAcquire('shared', {
            ...policy, edgeAdmissionConcurrencyLimit: 2, edgeAdmissionQueueLimit: 3
        }, `request-${index}`)));
        const admitted = results.filter(result => result.status === 'fulfilled').map(result => result.value);
        const active = admitted.filter(lease => lease.acquired);
        const queued = admitted.filter(lease => lease.queued);
        expect(active).toHaveLength(2);
        expect(queued).toHaveLength(3);
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(15);
        await Promise.all(active.map(lease => lease.release()));
        await Promise.all(queued.map(async lease => {
            const granted = await coordinators[1].awaitLease('shared', lease.leaseId, lease.requestId, { ...policy, edgeAdmissionConcurrencyLimit: 2 });
            expect(granted.ok).toBe(true);
            expect((await coordinators[2].status('shared')).active).toBeLessThanOrEqual(2);
            await coordinators[2].release('shared', lease.leaseId, lease.requestId);
        }));
        await expect(coordinators[0].status('shared')).resolves.toMatchObject({ active: 0, waiting: 0 });
    });

    test('timeout retains grace metadata, refunds RPM once and never promotes late', async () => {
        const [coordinator] = coordinators;
        await coordinator.tryAcquire('key', policy, 'active');
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const lease = await coordinator.tryAcquire('key', { ...policy, edgeAdmissionQueueTimeoutMs: 20 }, 'waiting', { rpmBucketKey: bucket });
        expect(Number(await clients[0].command(['PTTL', `${namespace}:lease:${lease.leaseId}`]))).toBeGreaterThan(29000);
        await delay(35);
        await expect(coordinator.awaitLease('key', lease.leaseId, 'waiting', policy)).rejects.toMatchObject({ code: 'EDGE_ADMISSION_QUEUE_TIMEOUT', status: 429 });
        await expect(coordinator.cancel('key', lease.leaseId, 'waiting')).resolves.toEqual({ ok: true, alreadyFinalized: true });
        expect(await clients[0].command(['GET', bucket])).toBe('0');
        await expect(coordinator.status('key')).resolves.toMatchObject({ active: 1, waiting: 0 });
    });

    test('abort cancels a waiting lease and refunds once even with concurrent release', async () => {
        const [coordinator] = coordinators;
        await coordinator.tryAcquire('key', policy, 'active');
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const lease = await coordinator.tryAcquire('key', policy, 'waiting', { rpmBucketKey: bucket });
        const controller = new AbortController();
        const pending = coordinator.awaitLease('key', lease.leaseId, 'waiting', policy, { signal: controller.signal });
        const rejected = expect(pending).rejects.toMatchObject({ code: 'EDGE_ADMISSION_CANCELLED', status: 499 });
        controller.abort();
        await rejected;
        await Promise.all(coordinators.map(c => c.release('key', lease.leaseId, 'waiting')));
        expect(await clients[0].command(['GET', bucket])).toBe('0');
        await expect(coordinator.status('key')).resolves.toMatchObject({ active: 1, waiting: 0 });
    });

    test('cross-key and request identity cannot finalize, renew or await another lease', async () => {
        const [coordinator] = coordinators;
        const lease = await coordinator.tryAcquire('key-a', policy, 'request-a');
        await expect(coordinator.release('key-b', lease.leaseId, 'request-a')).resolves.toBe(false);
        await expect(coordinator.release('key-a', lease.leaseId, 'request-b')).resolves.toBe(false);
        await expect(coordinator.renew('key-b', lease.leaseId)).resolves.toBe(false);
        await expect(coordinator.awaitLease('key-b', lease.leaseId, 'request-a', policy)).rejects.toMatchObject({ status: 403 });
        await expect(coordinator.awaitLease('key-a', lease.leaseId, 'request-b', policy)).rejects.toMatchObject({ status: 403 });
        await expect(coordinator.status('key-a')).resolves.toMatchObject({ active: 1 });
        await expect(coordinator.renew('key-a', lease.leaseId)).resolves.toBe(true);
    });

    test('finalize is idempotent, preserves newer request mapping and does not refund active completion', async () => {
        const [coordinator] = coordinators;
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const lease = await coordinator.tryAcquire('key', policy, 'request', { rpmBucketKey: bucket });
        await clients[0].command(['SET', `${namespace}:request:key:request`, 'newer-lease']);
        const released = await Promise.all(coordinators.map(c => c.release('key', lease.leaseId, 'request')));
        expect(released.filter(result => result === true)).toHaveLength(1);
        expect(released.filter(result => result?.alreadyFinalized)).toHaveLength(2);
        expect(await clients[0].command(['GET', `${namespace}:request:key:request`])).toBe('newer-lease');
        expect(await clients[0].command(['GET', bucket])).toBe('1');
        await expect(coordinator.status('key')).resolves.toMatchObject({ active: 0 });
    });

    test('request mappings are isolated by key even when request IDs match', async () => {
        const [coordinator] = coordinators;
        const a = await coordinator.tryAcquire('a', policy, 'same');
        const b = await coordinator.tryAcquire('b', policy, 'same');
        expect(a.leaseId).not.toBe(b.leaseId);
        const repeated = await coordinator.tryAcquire('a', policy, 'same');
        expect(repeated.leaseId).toBe(a.leaseId);
        await expect(coordinator.release('a', a.leaseId, 'same')).resolves.toBe(true);
        await expect(coordinator.status('b')).resolves.toMatchObject({ active: 1 });
    });

    test('a different instance uses the current limit and already promoted leases survive queue deadline', async () => {
        const [one, two] = coordinators;
        await one.tryAcquire('key', policy, 'active');
        const waiting = await one.tryAcquire('key', { ...policy, edgeAdmissionQueueTimeoutMs: 100 }, 'waiting');
        await expect(two.awaitLease('key', waiting.leaseId, 'waiting', { ...policy, edgeAdmissionConcurrencyLimit: 2 })).resolves.toMatchObject({ ok: true });
        await delay(120);
        await expect(one.awaitLease('key', waiting.leaseId, 'waiting', policy)).resolves.toMatchObject({ ok: true });
    });
    test('ghost waiting lease expires while another await heartbeats, then never takes the released slot', async () => {
        const [one, two] = coordinators;
        one.claimGraceMs = two.claimGraceMs = 100;
        const active = await one.tryAcquire('key', policy, 'active');
        await one.status('key', active.leaseId, 'active');
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const ghost = await one.tryAcquire('key', policy, 'ghost', { rpmBucketKey: bucket });
        const waiting = await two.tryAcquire('key', policy, 'live');
        const pending = two.awaitLease('key', waiting.leaseId, 'live', policy);
        await delay(180);
        await active.release();
        await expect(pending).resolves.toMatchObject({ status: 'active' });
        expect(await clients[0].command(['HGET', `${namespace}:lease:${ghost.leaseId}`, 'status'])).toBeNull();
        expect(await clients[0].command(['GET', `${namespace}:request:key:ghost`])).toBeNull();
        expect(await clients[0].command(['ZSCORE', `${namespace}:waiting`, ghost.leaseId])).toBeNull();
        expect(await clients[0].command(['GET', bucket])).toBe('0');
        expect(two.metrics.unclaimedReaped).toBe(1);
        await expect(one.status('key')).resolves.toMatchObject({ active: 1, waiting: 0 });
        await expect(one.release('key', ghost.leaseId, 'ghost')).resolves.toEqual({ ok: true, alreadyFinalized: true });
        expect(await clients[0].command(['GET', bucket])).toBe('0');
    });

    test('acquire reaps an unclaimed active lease and refunds its RPM once', async () => {
        const [one] = coordinators;
        one.claimGraceMs = 30;
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const ghost = await one.tryAcquire('key', policy, 'ghost', { rpmBucketKey: bucket });
        await delay(60);
        const live = await one.tryAcquire('key', policy, 'live');
        expect(live.acquired).toBe(true);
        expect(one.metrics.unclaimedReaped).toBe(1);
        expect(await clients[0].command(['GET', bucket])).toBe('0');
        expect(await clients[0].command(['EXISTS', `${namespace}:lease:${ghost.leaseId}`])).toBe(0);
        expect(await clients[0].command(['GET', `${namespace}:request:key:ghost`])).toBeNull();
    });

    test.each(['status', 'await'])('a lease claimed through %s survives claim grace', async claim => {
        const [one] = coordinators;
        one.claimGraceMs = 50;
        const lease = await one.tryAcquire('key', policy, 'claimed');
        if (claim === 'status') {
            await expect(one.status('wrong', lease.leaseId, 'claimed')).resolves.toMatchObject({ status: 'invalid' });
            await expect(one.status('key', lease.leaseId, 'wrong')).resolves.toMatchObject({ status: 'invalid' });
            expect(await clients[0].command(['ZSCORE', `${namespace}:key:unclaimed`, lease.leaseId])).not.toBeNull();
            await one.status('key', lease.leaseId, 'claimed');
        } else await one.awaitLease('key', lease.leaseId, 'claimed', policy);
        expect(await clients[0].command(['ZSCORE', `${namespace}:key:unclaimed`, lease.leaseId])).toBeNull();
        await delay(90);
        expect((await one.tryAcquire('key', policy, 'next')).queued).toBe(true);
        expect(one.metrics.unclaimedReaped).toBe(0);
        await expect(one.status('key', lease.leaseId)).resolves.toMatchObject({ status: 'active' });
    });

    test('status inspection without request identity never claims an active lease', async () => {
        const [one] = coordinators;
        one.claimGraceMs = 30;
        const lease = await one.tryAcquire('key', policy, 'ghost');
        await one.status('key', lease.leaseId);
        await delay(60);
        await expect(one.status('key', lease.leaseId, 'ghost')).resolves.toMatchObject({ status: 'invalid' });
        expect((await one.tryAcquire('key', policy, 'next')).acquired).toBe(true);
    });

    test.each(['policy_missing', 'disabled'])('policy changing to %s while waiting finalizes/refunds without promotion', async reason => {
        const [one] = coordinators;
        const active = await one.tryAcquire('key', policy, 'active');
        const bucket = `${namespace}:rpm`;
        await clients[0].command(['SET', bucket, 1, 'PX', 60000]);
        const waiting = await one.tryAcquire('key', policy, 'waiting', { rpmBucketKey: bucket });
        let currentPolicy = policy;
        const pending = one.awaitLease('key', waiting.leaseId, 'waiting', () => currentPolicy);
        const rejected = expect(pending).rejects.toMatchObject({ code: reason, status: 403 });
        await delay(30);
        currentPolicy = reason === 'policy_missing' ? undefined : { ...policy, status: 'disabled' };
        await active.release();
        await rejected;
        await expect(one.status('key')).resolves.toMatchObject({ active: 0, waiting: 0 });
        expect(await clients[0].command(['GET', bucket])).toBe('0');
        await expect(one.release('key', waiting.leaseId, 'waiting')).resolves.toEqual({ ok: true, alreadyFinalized: true });
        expect(await clients[0].command(['GET', bucket])).toBe('0');
    });

    test('promotion grants a fresh claim grace to another waiting lease and reaps it if never claimed', async () => {
        const [one, two] = coordinators;
        one.claimGraceMs = two.claimGraceMs = 120;
        const active = await one.tryAcquire('key', policy, 'active');
        await one.status('key', active.leaseId, 'active');
        const ghost = await one.tryAcquire('key', { ...policy, edgeAdmissionQueueTimeoutMs: 800 }, 'ghost');
        const live = await one.tryAcquire('key', policy, 'live');
        const oldDeadline = Number(await clients[0].command(['ZSCORE', `${namespace}:key:unclaimed`, ghost.leaseId]));
        await delay(30);
        // Compare against Redis TIME: deadlines are written with the Redis clock, not the host clock.
        const redisTimeMs = async () => {
            const [seconds, micros] = await clients[0].command(['TIME']);
            return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
        };
        const beforePromotion = await redisTimeMs();
        await two.awaitLease('key', live.leaseId, 'live', { ...policy, edgeAdmissionConcurrencyLimit: 3 });
        const freshDeadline = Number(await clients[0].command(['ZSCORE', `${namespace}:key:unclaimed`, ghost.leaseId]));
        expect(freshDeadline).toBeGreaterThan(oldDeadline);
        expect(freshDeadline).toBeGreaterThanOrEqual(beforePromotion + 120);
        expect(await clients[0].command(['HGET', `${namespace}:lease:${ghost.leaseId}`, 'status'])).toBe('active');
        while (await redisTimeMs() <= freshDeadline) await delay(20);
        await one.tryAcquire('key', { ...policy, edgeAdmissionConcurrencyLimit: 3 }, 'next');
        expect(await clients[0].command(['EXISTS', `${namespace}:lease:${ghost.leaseId}`])).toBe(0);
        expect(one.metrics.unclaimedReaped).toBe(1);
        await expect(one.status('key')).resolves.toMatchObject({ active: 3, waiting: 0 });
    });

    test('finalized ownership tombstones do not permit cross-key or cross-request releases', async () => {
        const [one] = coordinators;
        const lease = await one.tryAcquire('key', policy, 'request');
        await lease.release();
        await expect(one.release('other', lease.leaseId, 'request')).resolves.toBe(false);
        await expect(one.release('key', lease.leaseId, 'other')).resolves.toBe(false);
        await expect(one.release('key', lease.leaseId, 'request')).resolves.toEqual({ ok: true, alreadyFinalized: true });
    });

});
