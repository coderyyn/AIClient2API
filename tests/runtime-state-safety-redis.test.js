import { randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
const suite = process.env.QUOTA_TEST_REDIS_PORT ? describe : describe.skip;
suite('state safety against task-owned Redis', () => {
    let redis, clients, coordinators, epoch;
    beforeEach(() => {
        epoch = `state-safety-${randomUUID()}`;
        clients = Array.from({ length: 4 }, () => new RedisRespClient({ host: '127.0.0.1', port: Number(process.env.QUOTA_TEST_REDIS_PORT) }));
        redis = clients[0]; coordinators = [];
    });
    afterEach(async () => {
        for (const coordinator of coordinators) for (const lease of [...coordinator.activeLeases.keys()]) await coordinator.release(lease);
        const keys = await redis.command(['KEYS', `aiclient2api:${epoch}:*`]); if (keys.length) await redis.command(['DEL', ...keys]);
        await Promise.all(clients.map(client => client.close()));
    });
    function fleet() {
        const members = Object.fromEntries([1,2,3,4].map(n => [`slot-${n}`, `instance-${n}`]));
        coordinators = clients.map((client, index) => new RedisLeaseCoordinator({ redis: client, epoch, workerId: `slot-${index + 1}`,
            expectedWorkers: 4, instance: `instance-${index + 1}`, fleetId: 'synthetic-fleet' }));
        for (const coordinator of coordinators) coordinator.setRoster({ members, revision: 1, fleetId: 'synthetic-fleet' });
        return members;
    }
    test('real Redis reconciles a lost empty heartbeat and group-status replies but not an unconfirmed write',async () => {
        fleet();
        const [control]=coordinators;
        for(const worker of coordinators)await worker.synchronize();
        expect((await control.synchronize()).ready).toBe(true);
        const original=redis.evalScript.bind(redis);
        const lost=jest.spyOn(redis,'evalScript').mockImplementation(async (...args)=>{
            await original(...args);
            throw new Error('synthetic response loss');
        });
        try{
            const reports=await Promise.allSettled([control.synchronize(),
                ...Array.from({length:35},(_,index)=>control.getCodexGroupRuntime({uuid:epoch+'-'+index,rpmLimit:180}))]);
            expect(reports.filter(v=>v.status==='rejected')).toHaveLength(36);
            expect(control.getStatus()).toMatchObject({failedOperations:36,failedReads:35,failedSamples:1,unresolvedOperations:1});
            await expect(control.drainPending()).rejects.toThrow();
        }finally{lost.mockRestore();}
        expect((await control.synchronize()).ready).toBe(true);
        await control.drainPending();
        expect(control.getStatus()).toMatchObject({failedOperations:36,unresolvedOperations:0,uncertainReleases:0});
        jest.spyOn(redis,'evalScript').mockImplementationOnce(async (...args)=>{
            await original(...args);
            throw new Error('synthetic mutation response loss');
        });
        try{
            await expect(control.setRuntimeSnapshot('example',{version:1})).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
        }finally{redis.evalScript.mockRestore();}
        await control.synchronize();
        expect(control.getStatus().unresolvedOperations).toBe(1);
        await expect(control.drainPending()).rejects.toThrow();
    });
    test('same epoch stale slot, prior roster and invalid owner cannot manufacture current fleet readiness', async () => {
        const members = fleet();
        expect((await coordinators[0].synchronize()).ready).toBe(false);
        for (const coordinator of coordinators.slice(1)) await coordinator.synchronize();
        expect((await coordinators[0].synchronize()).ready).toBe(true);
        const next = new RedisLeaseCoordinator({ redis: clients[3], epoch, workerId: 'slot-4', expectedWorkers: 4, instance: 'replacement', fleetId: 'synthetic-fleet' });
        const updated = { ...members, 'slot-4': 'replacement' };
        for (const coordinator of [...coordinators.slice(0,3), next]) coordinator.setRoster({ members: updated, revision: 2, fleetId: 'synthetic-fleet' });
        expect((await coordinators[0].synchronize()).ready).toBe(false);
        expect((await coordinators[3].synchronize()).ready).toBe(false);
        await next.synchronize(); expect((await coordinators[0].synchronize()).ready).toBe(true);
        const unapproved = new RedisLeaseCoordinator({ redis: clients[3], epoch, workerId: 'slot-4', expectedWorkers: 4, instance: 'replacement', fleetId: 'different-master' });
        unapproved.setRoster({ members: updated, revision: 3, fleetId: 'different-master' });
        expect((await unapproved.synchronize()).ready).toBe(false);
    });
    test('expired/reacquired probe owner cannot commit a stale recovery or delete the current owner', async () => {
        const coordinator = new RedisLeaseCoordinator({ redis, epoch }); coordinators.push(coordinator);
        const model = 'gemini-synthetic', scope = 'synthetic-scope';
        await coordinator.setProviderModelCooldown('gemini-antigravity', 'synthetic', model, { retryAfterMs: 30000, version: 'failure', updatedAt: new Date().toISOString(), generation: scope });
        const snapshot = await coordinator.getProviderModelCooldown('gemini-antigravity', 'synthetic', model, scope);
        const owner = await coordinator.acquireProviderModelProbe('gemini-antigravity', 'synthetic', model, { generation: scope });
        expect(await coordinator.releaseProviderModelProbe('gemini-antigravity', 'synthetic', model, owner, scope)).toBe(true);
        const next = await coordinator.acquireProviderModelProbe('gemini-antigravity', 'synthetic', model, { generation: scope });
        const recovered = { isHealthy: true, version: 'recovery', updatedAt: new Date().toISOString() };
        expect(await coordinator.compareProviderModelCooldown('gemini-antigravity', 'synthetic', model, snapshot, recovered, scope, owner)).toBe(false);
        expect(await coordinator.releaseProviderModelProbe('gemini-antigravity', 'synthetic', model, owner, scope)).toBe(false);
        expect(await coordinator.compareProviderModelCooldown('gemini-antigravity', 'synthetic', model, snapshot, recovered, scope, next)).toBe(true);
        expect(await coordinator.releaseProviderModelProbe('gemini-antigravity', 'synthetic', model, next, scope)).toBe(true);
    });
    test('protected quota CAS requires monotonic safe revisions and malformed shared states stay unknown', async () => {
        const coordinator = new RedisLeaseCoordinator({ redis, epoch, instance: 'synthetic-instance', fleetId: 'synthetic-fleet' }); coordinators.push(coordinator);
        const waiting = { phase: 'waiting', version: 'waiting', revision: 1, recoveryAt: Date.now() + 60000 };
        expect(await coordinator.compareOpenAIQuotaState('synthetic-scope', null, waiting)).toBe(true);
        expect(await coordinator.compareOpenAIQuotaState('synthetic-scope', 'waiting', { phase: 'normal', version: 'bad', revision: 1, recoveryAt: null })).toBe(false);
        expect((await coordinator.getOpenAIQuotaState('synthetic-scope')).phase).toBe('waiting');
        await expect(coordinator.compareOpenAIQuotaState('synthetic-scope', 'waiting', { ...waiting, revision: -1 })).rejects.toThrow('quota state');
        expect(await coordinator.compareOpenAIQuotaState('synthetic-scope', 'waiting', { phase: 'normal', version: 'recovered', revision: 2, recoveryAt: null })).toBe(true);
        expect((await coordinator.getOpenAIQuotaState('synthetic-scope')).revision).toBe(2);
    });
});
