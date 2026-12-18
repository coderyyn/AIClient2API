import { randomUUID, createHash } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';
import requestContext from '../src/utils/context.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { initApiService, getProviderPoolManager, getApiServiceWithFallback } from '../src/services/service-manager.js';
import { prepareMixedRequest } from '../src/services/gpt-mixed-routing.js';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { ProviderWeightedQueue } from '../src/runtime/provider-weighted-queue.js';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(() => ({})),
    getRegisteredProviders: () => ['openai-codex-oauth', 'openaiResponses-custom'], invalidateServiceAdapter: jest.fn(), serviceInstances: {} }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c, configureAxiosProxy: c => c, isTLSSidecarEnabledForProvider: () => false }));

const type = 'openai-codex-oauth', official = 'openaiResponses-custom';
const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
const pause = () => new Promise(resolve => setTimeout(resolve, 20));
suite('F group queue destinations on isolated Redis', () => {
    let clients, workers, manager, config, stores;
    const candidate = (group = 'luna', extra = {}) => ({ providerType: type, uuid: 'Test-1', concurrencyLimit: 3,
        limitGroup: group, groupConcurrencyLimit: 1, ...extra });
    beforeEach(async () => {
        const epoch = 'group-queue-' + randomUUID();
        clients = [0, 1].map(() => new RedisRespClient({ port: Number(process.env.RPM_TEST_REDIS_PORT) }));
        workers = clients.map((redis, i) => new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace: `aiclient2api:${epoch}:rpm-shared`, workerId: `Test-${i}` }));
        await Promise.all(workers.map(w => w.synchronize()));
        await clients[0].command(['SET', workers[0].providerRpmNamespace + ':epoch', '0']);
        stores = [];
        config = { MODEL_PROVIDER: type, GPT_MIXED_ROUTING_ENABLED: true, providerFallbackChain: { [type]: [official] },
            potluckKeyData: { id: 'Test-Key', routingMode: 'pool', queueTimeoutMs: 180 },
            providerPools: { [type]: [{ uuid: 'Test-1', isHealthy: true, lastKnownCodexPlan: 'pro', codexAllowNonLuna: true,
                concurrencyLimit: 3, lunaConcurrencyLimit: 1, nonLunaConcurrencyLimit: 1, lunaRpmLimit: 1, nonLunaRpmLimit: 1 },
                { uuid: 'Test-2', isHealthy: true, isDisabled: true, lastKnownCodexPlan: 'pro' }],
            [official]: [{ uuid: 'Test-Official', isHealthy: true, supportedModels: ['gpt-6-luna', 'gpt-6-sol'] }] } };
        await initApiService(config, false, { persistenceEnabled: false });
        manager = getProviderPoolManager(); manager.coordination = workers[0];
        jest.spyOn(manager, '_filterCodexProvidersByTokenQuota').mockImplementation((_type, providers) => providers);
        getServiceAdapter.mockClear();
    });
    afterEach(async () => {
        await Promise.all(stores.map(store => closeProviderLeaseScope(store)));
        clearTimeout(manager?.saveTimer); manager?.pendingSaves?.clear();
        for (const w of workers) { w.providerQueue?.close(); for (const timer of w.renewTimers.values()) clearInterval(timer); }
        const keys = await clients[0].command(['KEYS', workers[0].namespace + ':*']);
        if (keys.length) await clients[0].command(['DEL', ...keys]);
        await Promise.all(clients.map(client => client.close()));
        jest.restoreAllMocks();
    });
    const route = async (routingMode, model) => {
        config.potluckKeyData.routingMode = routingMode;
        if (routingMode === 'fixed') config.potluckKeyData.fixedCredential = { providerType: type, uuid: 'Test-1' };
        if (routingMode === 'restricted') config.potluckKeyData.restrictedCredentialUuids = ['Test-1', 'Test-2'];
        const store = {}; stores.push(store);
        return requestContext.run(store, async () => {
            prepareMixedRequest(config, model, {}, '/v1/responses');
            return getApiServiceWithFallback(config, model, { acquireSlot: true });
        });
    };
    const controlledQueue = worker => {
        worker.providerQueue = new ProviderWeightedQueue(worker);
        jest.spyOn(worker.providerQueue, 'wake').mockImplementation(() => {});
        return worker.providerQueue;
    };
    const enqueued = async queue => {
        for (let i = 0; i < 100 && ![...queue.waiters.values()].some(w => w.enqueued); i++) await pause();
        expect([...queue.waiters.values()].some(w => w.enqueued)).toBe(true);
    };
    const enqueue = async (id, candidates) => {
        const args = workers[1]._providerAcquireArgs(candidates, {}, id);
        expect(await workers[1]._weightedQueueCall('enqueue', {
            id, keyId: id, weight: 1, deadlineAt: Date.now() + 30000, maxWaiters: 1000, args
        })).toMatchObject({queued:true});
    };
    const mixed = (extra = {}, options = {}) => workers[0].acquire([
        candidate('nonLuna', {nonLunaWeight: 50, lunaConcurrencyLimit: 1, ...extra})
    ], {mixedScope:'sol', requestedModel:'gpt-6-sol', ...options});
    test('a full Luna group does not send mixed text to paid fallback or consume its queue position', async () => {
        const hold = await workers[0].acquire([candidate()]);
        await enqueue('luna', [candidate()]);
        expect((await route('pool', 'gpt-6-sol')).actualProviderType).toBe(type);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        await workers[0].release(hold.leaseId);
        await workers[1]._weightedQueueCall('pump', {ids:[], random:0.5});
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
        await workers[1]._weightedQueueCall('cancel',{id:'luna'});
        expect(await clients[0].command(['KEYS',workers[0].namespace + ':weighted:*'])).toEqual([]);
    });
    test('only mixed text may use spare capacity, never ahead of same-group or unclassified waiters', async () => {
        await workers[0].acquire([candidate()]);
        await enqueue('luna', [candidate()]);
        const denied = {code:'PROVIDER_CONCURRENCY_EXHAUSTED'};
        await expect(workers[0].acquire([candidate('nonLuna')])).rejects.toMatchObject(denied);
        for (const cs of [[candidate('nonLuna')], [candidate(),candidate('nonLuna')], [candidate('')]]) {
            await enqueue('other',cs);
            await expect(mixed()).rejects.toMatchObject(denied);
            await workers[1]._weightedQueueCall('cancel',{id:'other'});
        }
        const opts = {affinityKey:'keep'};
        const lease = await mixed({concurrencyLimit:2},opts);
        expect(lease.mixedReason).toBe('AFFINITY_ASSIGNED');
        await expect(mixed()).rejects.toMatchObject(denied);
        await workers[0].release(lease.leaseId);
        expect((await mixed({},opts)).mixedReason).toBe('AFFINITY_HIT');
        await workers[1]._weightedQueueCall('cancel',{id:'luna'});
    });
    test('a queued Luna request keeps the last usable total slot and RPM permit until the pump runs', async () => {
        const hold = await workers[0].acquire([candidate()]);
        await enqueue('luna',[candidate()]);
        await workers[0].release(hold.leaseId);
        const denied = {code:'PROVIDER_CONCURRENCY_EXHAUSTED'};
        await expect(mixed({concurrencyLimit:1})).rejects.toMatchObject(denied);
        await expect(mixed({rpmLimit:1})).rejects.toMatchObject(denied);
        await expect(mixed({rpmLimit:2})).resolves.toMatchObject({uuid:'Test-1'});
        await workers[1]._weightedQueueCall('pump',{ids:[],random:0.5});
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
        await workers[1]._weightedQueueCall('cancel',{id:'luna'});
    });
    test('an unclaimed Luna grant keeps its RPM permit while a second Luna request waits', async () => {
        const hold = await workers[0].acquire([candidate()]);
        await enqueue('one',[candidate()]);
        await enqueue('two',[candidate()]);
        await workers[0].release(hold.leaseId);
        await workers[1]._weightedQueueCall('pump',{ids:[],random:0.5});
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        await expect(mixed({rpmLimit:1})).rejects.toMatchObject({code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
        await expect(mixed({rpmLimit:2})).resolves.toMatchObject({uuid:'Test-1'});
        for (const id of ['one','two']) await workers[1]._weightedQueueCall('cancel',{id});
    });
    test.each([{concurrencyLimit:1}, {rpmLimit:1}])('a fixed Luna waiter cannot reserve another account’s last permit %j', async limits => {
        await workers[0].acquire([candidate()]);
        await enqueue('fixed',[candidate()]);
        const lease = await mixed({uuid:'Test-B',...limits});
        expect(lease.uuid).toBe('Test-B');
        await workers[1]._weightedQueueCall('cancel',{id:'fixed'});
    });
    test('two selected mixed leases cannot both spend the permit of a pending Luna grant', async () => {
        const hold = await workers[0].acquire([candidate()]);
        await enqueue('first',[candidate('luna',{rpmLimit:2})]);
        await enqueue('second',[candidate('luna',{rpmLimit:2})]);
        await workers[0].release(hold.leaseId);
        await workers[1]._weightedQueueCall('pump',{ids:[],random:0.5});
        const limits = {rpmLimit:2,groupConcurrencyLimit:2};
        const leases = await Promise.all([mixed(limits),mixed(limits)]);
        const send = (worker,group) => providerRpmState(worker,type,'Test-1',2,true,{group,limit:2});
        const results = await Promise.all(workers.map(w => send(w,'nonLuna')));
        expect(results.filter(r=>r.allowed)).toHaveLength(1);
        expect(results.find(r=>!r.allowed)).toMatchObject({used:1,groupUsed:1});
        const claimed = await workers[1]._weightedQueueCall('pump',{ids:['first','second'],skipDispatch:true});
        expect(claimed.grants).toHaveLength(1);
        expect(await send(workers[1],'luna')).toMatchObject({allowed:true,used:2,groupUsed:1});
        for (const lease of leases) await workers[0].release(lease.leaseId);
        await workers[1].release(claimed.grants[0].leaseId);
        for (const id of ['first','second']) await workers[1]._weightedQueueCall('cancel',{id});
    });
    test('pending RPM protection is account-local and disappears on cancellation without a debit', async () => {
        const hold = await workers[0].acquire([candidate()]);
        await enqueue('pending',[candidate()]);
        await workers[0].release(hold.leaseId);
        await workers[1]._weightedQueueCall('pump',{ids:[],random:0.5});
        const send = uuid => providerRpmState(workers[0],type,uuid,1,true,{group:'nonLuna',limit:1});
        expect(await send('Test-B')).toMatchObject({allowed:true,used:1});
        expect(await send('Test-1')).toMatchObject({allowed:false,used:0,groupUsed:0});
        await workers[1]._weightedQueueCall('cancel',{id:'pending'});
        expect(await send('Test-1')).toMatchObject({allowed:true,used:1,groupUsed:1});
    });
    test('a stale Luna marker cannot mask an old or non-Luna waiter with the same deadline', async () => {
        const key = workers[0].namespace + ':weighted:' + workers[0].bootId + ':' + type + ':waiting';
        const deadline = String(Date.now()+10000);
        await clients[0].command(['ZADD',key,deadline,'legacy']);
        await clients[0].command(['HSET',key.replace(/:waiting$/,':luna-waiters'),'orphan',
            JSON.stringify({deadline:Number(deadline),accounts:{[type+':Test-1']:true}})]);
        await expect(mixed()).rejects.toMatchObject({code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
        await clients[0].command(['ZADD',key,'1','legacy']);
        await expect(mixed()).resolves.toMatchObject({uuid:'Test-1'});
    });
    test.each(['pool', 'fixed', 'restricted'].flatMap(mode => ['concurrency', 'rpm'].map(reason => [mode, reason])))
    ('%s queues a full group (%s), times out without official Key fallback', async (mode, reason) => {
        const group = mode === 'pool' ? 'luna' : 'nonLuna';
        if (reason === 'concurrency') await workers[1].acquire([candidate(group)]);
        else await providerRpmState(workers[1], type, 'Test-1', 0, true, { group, limit: 1 });
        const queue = jest.spyOn(workers[0], 'acquireWeighted');
        await expect(route(mode, group === 'luna' ? 'gpt-6-luna' : 'gpt-6-sol')).rejects.toMatchObject({
            status: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED', terminalProviderQueue: true, providerQueueOutcome: 'timeout' });
        expect(queue).toHaveBeenCalledTimes(1);
        expect(getServiceAdapter).not.toHaveBeenCalled();
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
    });
    test.each(['concurrency', 'rpm'])('pool non-Luna group full (%s) selects official Key immediately without queueing', async reason => {
        if (reason === 'concurrency') await workers[1].acquire([candidate('nonLuna')]);
        else await providerRpmState(workers[1], type, 'Test-1', 0, true, { group: 'nonLuna', limit: 1 });
        const queue = jest.spyOn(workers[0], 'acquireWeighted');
        expect((await route('pool', 'gpt-6-sol')).actualProviderType).toBe(official);
        expect(queue).not.toHaveBeenCalled();
        expect((await workers[0].providerQueueSnapshot()).total).toBe(0);
    });
    test('a wake rechecks both group and total capacity across workers', async () => {
        const hold = await workers[0].acquire([candidate('luna', { concurrencyLimit: 1 })]);
        const queue = controlledQueue(workers[1]);
        const store = {}; stores.push(store);
        const queued = requestContext.run(store, () => workers[1].acquireWeighted([candidate('nonLuna', { concurrencyLimit: 1 })], {}, { deadlineAt: Date.now() + 5000 }));
        await enqueued(queue);
        // Another worker occupies the waiting group while its total slot remains blocked.
        const total = `${workers[0].namespace}:active:${type}:Test-1`;
        await clients[0].command(['ZADD', total + ':nonLuna', String(Date.now() + 100000), 'synthetic-group-hold']);
        await workers[0].release(hold.leaseId);
        await queue.pump(); clearTimeout(queue.timer);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        expect((await workers[0].listProviderLeases({ providerUuid: 'Test-1' })).total).toBe(0);
        await clients[0].command(['ZREM', total + ':nonLuna', 'synthetic-group-hold']);
        await queue.pump();
        const lease = await queued;
        expect(await clients[0].command(['ZSCORE', total, lease.leaseId])).toBe(await clients[0].command(['ZSCORE', total + ':nonLuna', lease.leaseId]));
        await workers[1].synchronize();
        expect(workers[1].activeLeases.get(lease.leaseId).limitGroup).toBe('nonLuna');
        expect(await clients[0].command(['ZSCORE', total, lease.leaseId])).toBe(await clients[0].command(['ZSCORE', total + ':nonLuna', lease.leaseId]));
        await workers[1].release(lease.leaseId);
    });
    test('group RPM is rechecked by each pump, without consuming another permit', async () => {
        const group = { group: 'luna', limit: 1 };
        await providerRpmState(workers[0], type, 'Test-1', 0, true, group);
        const queue = controlledQueue(workers[1]);
        const store = {}; stores.push(store);
        const queued = requestContext.run(store, () => workers[1].acquireWeighted([candidate('luna', { rpmLimit: 0, groupRpmLimit: 1 })], {}, { deadlineAt: Date.now() + 5000 }));
        await enqueued(queue);
        expect((await workers[0].providerQueueSnapshot()).total).toBe(1);
        const hash = createHash('sha256').update(type + ':Test-1').digest('hex');
        await clients[0].command(['ZREMRANGEBYRANK', `${workers[0].providerRpmNamespace}:${hash}:luna:window`, '0', '-1']);
        await clients[0].command(['SET', `${workers[0].providerRpmNamespace}:${hash}:luna:last-send`, '0']);
        await queue.pump();
        const lease = await queued;
        expect((await providerRpmState(workers[0], type, 'Test-1', 0, false, group)).groupUsed).toBe(0);
        await workers[1].release(lease.leaseId);
    });
    test('expired unclaimed grant removes the group member even after its lease hash expires', async () => {
        const hold = await workers[0].acquire([candidate()]);
        const id = 'synthetic-dead-grant';
        const args = workers[1]._providerAcquireArgs([candidate()], {}, id);
        await workers[1]._weightedQueueCall('enqueue', { id, keyId: 'Test-Dead', weight: 1, deadlineAt: Date.now() + 5000, maxWaiters: 1000, args });
        await workers[0].release(hold.leaseId);
        await workers[0]._weightedQueueCall('pump', { ids: [], random: 0.5 });
        const root = `${workers[0].namespace}:weighted:${workers[0].bootId}:${type}`;
        const total = `${workers[0].namespace}:active:${type}:Test-1`;
        const item = JSON.parse(await clients[0].command(['HGET', root + ':meta', id]));
        expect(await clients[0].command(['ZSCORE', total, id])).toBe(await clients[0].command(['ZSCORE', total + ':luna', id]));
        item.claimUntil = 1;
        await clients[0].command(['HSET', root + ':meta', id, JSON.stringify(item)]);
        await clients[0].command(['ZADD', root + ':grants', '1', id]);
        await clients[0].command(['DEL', workers[0].namespace + ':lease:' + id]);
        await workers[0]._weightedQueueCall('pump', { ids: [], random: 0.5 });
        expect(Number(await clients[0].command(['ZCARD', total]))).toBe(0);
        expect(Number(await clients[0].command(['ZCARD', total + ':luna']))).toBe(0);
        const terminal = await workers[1]._weightedQueueCall('pump', { ids: [id], skipDispatch: true });
        expect(terminal.terminals).toEqual([{ id, outcome: 'claim_expired' }]);
        expect(await clients[0].command(['KEYS', root + ':*'])).toEqual([]);
    });
});
