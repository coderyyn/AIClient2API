import { createHash, randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';

const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
suite('Codex grouped limits on isolated real Redis', () => {
    let clients, workers, namespace;
    const type = 'openai-codex-oauth';
    const candidate = (limitGroup, extra = {}) => ({ providerType: type, uuid: 'Test-1', concurrencyLimit: 3,
        limitGroup, groupConcurrencyLimit: 2, ...extra });
    beforeEach(async () => {
        const epoch = `codex-group-${randomUUID()}`;
        clients = [0, 1].map(() => new RedisRespClient({ port: Number(process.env.RPM_TEST_REDIS_PORT) }));
        workers = clients.map((redis, i) => new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace: `aiclient2api:${epoch}:rpm-shared`, workerId: `test-${i}` }));
        await Promise.all(workers.map(worker => worker.synchronize()));
        namespace = workers[0].namespace;
        await clients[0].command(['SET', `${workers[0].providerRpmNamespace}:epoch`, '0']);
    });
    afterEach(async () => {
        for (const worker of workers) for (const timer of worker.renewTimers.values()) clearInterval(timer);
        const keys = await clients[0].command(['KEYS', `${namespace}:*`]);
        if (keys.length) await clients[0].command(['DEL', ...keys]);
        await Promise.all(clients.map(client => client.close()));
    });

    test('concurrent workers respect group and total limits; release/renew keep both sets consistent', async () => {
        const attempts = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => workers[i % 2].acquire([candidate('luna')])));
        const leases = attempts.filter(result => result.status === 'fulfilled').map(result => result.value);
        expect(leases).toHaveLength(2);
        expect(attempts.filter(result => result.status === 'rejected').every(result => result.reason.status === 429)).toBe(true);
        const other = await workers[0].acquire([candidate('nonLuna')]);
        await expect(workers[1].acquire([candidate('nonLuna')])).rejects.toMatchObject({ status: 429 });
        const totalKey = `${namespace}:active:${type}:Test-1`;
        expect(Number(await clients[0].command(['ZCARD', totalKey]))).toBe(3);
        expect(Number(await clients[0].command(['ZCARD', `${totalKey}:luna`]))).toBe(2);
        await workers[0].renew(other.leaseId);
        expect(await clients[0].command(['ZSCORE', totalKey, other.leaseId])).toBe(await clients[0].command(['ZSCORE', `${totalKey}:nonLuna`, other.leaseId]));
        await workers[0].release(other.leaseId);
        expect(Number(await clients[0].command(['ZCARD', totalKey]))).toBe(2);
        expect(Number(await clients[0].command(['ZCARD', `${totalKey}:nonLuna`]))).toBe(0);
        expect((await workers[0].listProviderLeases()).total).toBe(2);
    });

    test('expired members are pruned from total and group sets; zero total remains unlimited', async () => {
        const first = await workers[0].acquire([candidate('luna', { concurrencyLimit: 0, groupConcurrencyLimit: 1 })]);
        const totalKey = `${namespace}:active:${type}:Test-1`;
        for (const key of [totalKey, `${totalKey}:luna`]) await clients[0].command(['ZADD', key, '1', first.leaseId]);
        const next = await workers[1].acquire([candidate('luna', { concurrencyLimit: 0, groupConcurrencyLimit: 1 })]);
        expect(next.leaseId).not.toBe(first.leaseId);
        expect(Number(await clients[0].command(['ZCARD', totalKey]))).toBe(1);
        expect(Number(await clients[0].command(['ZCARD', `${totalKey}:luna`]))).toBe(1);
        await expect(workers[0].acquire([candidate('luna', { concurrencyLimit: 0, groupConcurrencyLimit: 1 })])).rejects.toMatchObject({ status: 429 });
        await workers[0].acquire([candidate('nonLuna', { concurrencyLimit: 0, groupConcurrencyLimit: 1 })]);
    });

    test('RPM consumes total/group atomically; peeks and rejected sends do not deduct permits', async () => {
        const state = (group, consume = true, total = 3) => providerRpmState(workers[0], type, 'Test-1', total, consume, { group, limit: 2 });
        expect((await state('luna', false)).used).toBe(0);
        await Promise.all([state('luna'), state('luna')]);
        expect(await state('luna')).toMatchObject({ allowed: false, used: 2, groupUsed: 2, blockedGroup: 'luna' });
        expect((await state('nonLuna')).allowed).toBe(true);
        expect(await state('nonLuna')).toMatchObject({ allowed: false, used: 3, groupUsed: 1 });
        const unlimited = await providerRpmState(workers[1], type, 'Test-2', 0, true, { group: 'nonLuna', limit: 1 });
        expect(unlimited.allowed).toBe(true);
        expect((await providerRpmState(workers[0], type, 'Test-2', 0, true, { group: 'nonLuna', limit: 1 })).allowed).toBe(false);
    });

    test('lost group RPM data triggers the full 60-second recovery guard', async () => {
        const group = { group: 'luna', limit: 2 };
        await providerRpmState(workers[0], type, 'Test-1', 3, true, group);
        const hash = createHash('sha256').update(`${type}:Test-1`).digest('hex');
        await clients[0].command(['DEL', `${workers[0].providerRpmNamespace}:${hash}:luna:window`]);
        expect(await providerRpmState(workers[1], type, 'Test-1', 3, false, group)).toMatchObject({ allowed: false, recovering: true });
    });

    test('worker synchronization restores the same total/group lease membership', async () => {
        const lease = await workers[0].acquire([candidate('luna')]);
        await workers[0].synchronize();
        const totalKey = `${namespace}:active:${type}:Test-1`;
        expect(await clients[0].command(['ZSCORE', totalKey, lease.leaseId])).toBe(await clients[0].command(['ZSCORE', `${totalKey}:luna`, lease.leaseId]));
        await workers[0].release(lease.leaseId);
        expect(Number(await clients[0].command(['ZCARD', `${totalKey}:luna`]))).toBe(0);
    });

    test('expiry cleanup also prunes the other group when selecting a different model group', async () => {
        const lease = await workers[0].acquire([candidate('luna')]);
        clearInterval(workers[0].renewTimers.get(lease.leaseId));
        const totalKey = `${namespace}:active:${type}:Test-1`;
        for (const key of [totalKey, `${totalKey}:luna`]) await clients[0].command(['ZADD', key, '1', lease.leaseId]);
        await workers[1].acquire([candidate('nonLuna')]);
        expect(Number(await clients[0].command(['ZCARD', `${totalKey}:luna`]))).toBe(0);
        expect(Number(await clients[0].command(['ZCARD', totalKey]))).toBe(1);
    });

    test('management group status reads live leases and RPM without consuming permits', async () => {
        await workers[0].acquire([candidate('luna')]);
        await providerRpmState(workers[0], type, 'Test-1', 3, true, { group: 'luna', limit: 2 });
        const provider = { uuid: 'Test-1', rpmLimit: 3, lunaRpmLimit: 2, nonLunaRpmLimit: 1 };
        for (let i = 0; i < 2; i++) expect(await workers[1].getCodexGroupRuntime(provider)).toMatchObject({
            available: true, luna: { active: 1, rpm: { used: 1, available: true } }, nonLuna: { active: 0, rpm: { used: 0 } }
        });
    });

    test('deployment changes preserve group RPM and status while group concurrency leases remain epoch-scoped', async () => {
        const first = workers[0];
        const next = new RedisLeaseCoordinator({ redis: clients[1], epoch: `${first.epoch}:next`,
            providerRpmNamespace: first.providerRpmNamespace, workerId: 'next-release' });
        workers.push(next);
        const group = { group: 'luna', limit: 2 };
        expect((await providerRpmState(first, type, 'Test-1', 3, true, group)).groupUsed).toBe(1);
        const limit = candidate('luna', { rpmLimit: 3, groupRpmLimit: 2 });
        const oldLease = await first.acquire([limit]);
        await next.synchronize();
        expect(next.namespace).not.toBe(first.namespace);
        expect(await clients[0].command(['GET', `${first.providerRpmNamespace}:epoch`])).toBe('0');
        const newLease = await next.acquire([limit]);
        expect(await providerRpmState(next, type, 'Test-1', 3, true, group))
            .toMatchObject({ allowed: true, recovering: false, used: 2, groupUsed: 2 });
        await expect(next.acquire([limit])).rejects.toMatchObject({ code: 'PROVIDER_RPM_LIMIT_EXCEEDED', details: { blockedGroup: 'luna' } });
        for (const worker of [first, next]) expect(await worker.getCodexGroupRuntime({ uuid: 'Test-1', rpmLimit: 3, lunaRpmLimit: 2 }))
            .toMatchObject({ luna: { active: 1, rpm: { available: true, used: 2, limit: 2 } } });
        await first.release(oldLease.leaseId);
        await next.release(newLease.leaseId);
    });
});
