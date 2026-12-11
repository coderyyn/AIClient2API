import { randomUUID } from 'node:crypto';
import { selectWithCodexPoolWait } from '../src/runtime/codex-pool-wait.js';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';

test('expired retry never invokes selection even when an idle provider would be returned', async () => {
    const select = jest.fn(async () => ({ uuid: 'idle' }));
    await expect(selectWithCodexPoolWait(select, {}, Date.now() - 1))
        .rejects.toMatchObject({ status: 429, providerQueueOutcome: 'timeout' });
    expect(select).not.toHaveBeenCalled();
});

test('expired first selection blocked by cooldown makes one non-waiting probe and cannot recover later', async () => {
    const deadline = Date.now() - 100;
    const select = jest.fn(async options => {
        expect(options.deadlineAt).toBe(deadline);
        expect(options.queueTimeout).toBe(0);
        return null;
    });
    await expect(selectWithCodexPoolWait(select, { allowExpiredImmediateSelection: true }, deadline,
        async () => {}, () => Date.now() + 1000)).rejects.toMatchObject({ status: 429, providerQueueOutcome: 'timeout' });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(select).toHaveBeenCalledTimes(1);
});

const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
suite('first expired selection delegates only atomic direct admission to real Redis', () => {
    let redis, coordinator;
    const type = 'openai-codex-oauth';
    const candidate = { providerType: type, uuid: 'direct', concurrencyLimit: 1, rpmLimit: 1 };
    beforeEach(async () => {
        redis = new RedisRespClient({ port: Number(process.env.RPM_TEST_REDIS_PORT) });
        const epoch = `deadline-${randomUUID()}`;
        coordinator = new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace: `aiclient2api:${epoch}:rpm`, workerId: 'deadline' });
        await coordinator.synchronize();
        await redis.command(['SET', `${coordinator.providerRpmNamespace}:epoch`, '0']);
    });
    afterEach(async () => {
        coordinator.providerQueue?.close();
        for (const timer of coordinator.renewTimers.values()) clearInterval(timer);
        const keys = await redis.command(['KEYS', `${coordinator.namespace}:*`]);
        if (keys.length) await redis.command(['DEL', ...keys]);
        await redis.close();
    });
    test.each(['idle', 'front', 'full', 'rpm'])('%s capacity preserves deadline and never creates a new waiter', async kind => {
        const deadline = Date.now() - 100;
        let hold;
        if (kind === 'full') hold = await coordinator.acquire([candidate]);
        if (kind === 'rpm') await providerRpmState(coordinator, type, candidate.uuid, 1, true);
        if (kind === 'front') {
            hold = await coordinator.acquire([candidate]);
            await coordinator._weightedQueueCall('enqueue', { id: 'front', keyId: 'same-key', weight: 10,
                deadlineAt: Date.now() + 10000, maxWaiters: 1000,
                args: coordinator._providerAcquireArgs([candidate], {}, 'front') });
            await coordinator.release(hold.leaseId);
            hold = null;
        }
        const select = jest.fn(options => {
            expect(options.deadlineAt).toBe(deadline);
            expect(options.queueTimeout).toBe(0);
            return coordinator.acquireWeighted([candidate], {}, { ...options, keyId: 'expired', weight: 1 });
        });
        const pending = selectWithCodexPoolWait(select, { allowExpiredImmediateSelection: true }, deadline,
            lease => coordinator.release(lease.leaseId));
        if (kind === 'idle') {
            const lease = await pending;
            expect(lease.uuid).toBe('direct');
            await coordinator.release(lease.leaseId);
        } else {
            await expect(pending).rejects.toMatchObject({ status: 429, providerQueueOutcome: 'timeout' });
        }
        expect(select).toHaveBeenCalledTimes(1);
        const queue = await coordinator.providerQueueSnapshot();
        expect(queue.total).toBe(kind === 'front' ? 1 : 0);
        if (kind === 'front') {
            expect(queue.keys).toEqual([{ keyId: 'sha256:same-key', weight: 10, waiting: 1 }]);
            await coordinator._weightedQueueCall('cancel', { id: 'front' });
        }
        if (hold) await coordinator.release(hold.leaseId);
        expect((await coordinator.listProviderLeases()).total).toBe(0);
    });
});
