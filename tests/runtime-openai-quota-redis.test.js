import { randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import requestContext from '../src/utils/context.js';
import { beginOpenAIQuotaAttempt, finishOpenAIQuotaAttempt, QUOTA_RETRY_MS } from '../src/services/openai-quota-recovery.js';
import { ensureRuntimeState, rotateRuntimeState, runtimeBinding } from '../src/runtime/provider-runtime-state.js';

const suite = process.env.QUOTA_TEST_REDIS_PORT ? describe : describe.skip;
suite('OpenAI recovery against isolated real Redis', () => {
    let clients, coordinators, managers, state;
    beforeEach(() => {
        const epoch = `quota-test-${randomUUID()}`;
        clients = Array.from({ length: 4 }, () => new RedisRespClient({ port: Number(process.env.QUOTA_TEST_REDIS_PORT) }));
        coordinators = clients.map((redis, i) => new RedisLeaseCoordinator({ redis, epoch, workerId: `test-${i}` }));
        state = { phase: 'waiting', version: 'initial', recoveryAt: Date.now() - 1000, updatedAt: new Date().toISOString() };
        managers = coordinators.map(coordination => {
            const config = { uuid: 'fixture', quotaResetDay: 11, openaiQuotaRecovery: structuredClone(state) };
            return { config, coordination, _findProvider: () => ({ config }), _debouncedSave: jest.fn() };
        });
    });
    afterEach(async () => {
        const keys = await clients[0].command(['KEYS', `${coordinators[0].namespace}:*`]);
        if (keys.length) await clients[0].command(['DEL', ...keys]);
        await Promise.all(clients.map(client => client.close()));
    });
    const begin = manager => requestContext.run({ providerLeaseScope: { keyRef: 'sha256:business' } },
        () => beginOpenAIQuotaAttempt('fixture', manager));

    test('four workers, different callers and 100 simultaneous sends yield exactly one claim', async () => {
        const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => begin(managers[i % 4])));
        const allowed = results.filter(result => result.status === 'fulfilled');
        expect(allowed).toHaveLength(1);
        const shared = await coordinators[0].getOpenAIQuotaState('fixture');
        expect(shared.phase).toBe('attempting');
        expect(shared.recoveryAt - Date.parse(shared.updatedAt)).toBe(QUOTA_RETRY_MS);
        await finishOpenAIQuotaAttempt(allowed[0].value);
        expect((await coordinators[1].getOpenAIQuotaState('fixture')).phase).toBe('normal');
        // A restarted worker still carrying the old config sees the normal tombstone.
        managers[3].config.openaiQuotaRecovery = structuredClone(state);
        expect((await begin(managers[3])).trial).toBe(false);
    });

    test('expired crashed owner can be replaced; its late success cannot clear the new claim', async () => {
        const old = await begin(managers[0]);
        const current = await coordinators[0].getOpenAIQuotaState('fixture');
        const expired = { ...current, version: randomUUID(), recoveryAt: Date.now() - 1 };
        expect(await coordinators[0].compareOpenAIQuotaState('fixture', current.version, expired)).toBe(true);
        const next = await begin(managers[1]);
        await finishOpenAIQuotaAttempt(old);
        expect((await coordinators[0].getOpenAIQuotaState('fixture')).version).toBe(next.state.version);
    });

    test('credential generation isolates late recovery and an in-flight CAS from the replacement credential', async () => {
        for (const manager of managers) {
            manager.config.OPENAI_API_KEY = 'synthetic-original';
            ensureRuntimeState('openaiResponses-custom', manager.config);
        }
        const oldGeneration = runtimeBinding(managers[0].config);
        const old = await begin(managers[0]);
        const oldKey = `fixture:${oldGeneration}`;
        expect((await coordinators[0].getOpenAIQuotaState(oldKey)).phase).toBe('attempting');
        for (const manager of managers) {
            manager.config = { ...manager.config, OPENAI_API_KEY: 'synthetic-replacement', openaiQuotaRecovery: null };
            rotateRuntimeState(manager.config);
            manager._findProvider = () => ({ config: manager.config });
        }
        await finishOpenAIQuotaAttempt(old);
        expect(managers[0].config.openaiQuotaRecovery).toBeNull();
        expect(await coordinators[0].getOpenAIQuotaState(`fixture:${runtimeBinding(managers[0].config)}`)).toBeNull();
        expect((await coordinators[0].getOpenAIQuotaState(oldKey)).phase).toBe('attempting');
        const captured = structuredClone(managers[0].config);
        const compare = coordinators[0].compareOpenAIQuotaState.bind(coordinators[0]);
        managers[0].config.openaiQuotaRecovery = structuredClone(state);
        coordinators[0].compareOpenAIQuotaState = async (...args) => {
            const changed = await compare(...args);
            rotateRuntimeState(managers[0].config);
            return changed;
        };
        await expect(beginOpenAIQuotaAttempt('fixture', managers[0], captured)).rejects.toMatchObject({ code: 'OPENAI_QUOTA_RECOVERY_WAIT' });
        expect(managers[0].config.openaiQuotaRecovery.phase).toBe('waiting');
        expect(await coordinators[0].getOpenAIQuotaState(`fixture:${runtimeBinding(managers[0].config)}`)).toBeNull();
    });

    test('model cooldown, admission and recovery CAS use the same credential generation scope', async () => {
        const coordinator = coordinators[0], type = 'gemini-antigravity', uuid = 'model-fixture', model = 'gemini-2.5-flash';
        const oldGeneration = randomUUID(), newGeneration = randomUUID();
        await coordinator.setProviderModelCooldown(type, uuid, model, { generation: oldGeneration, version: 'old-cooldown', retryAfterMs: 60000 });
        const old = await coordinator.getProviderModelCooldown(type, uuid, model, oldGeneration);
        expect(JSON.parse(old.revision).version).toBe('old-cooldown');
        expect((await coordinator.getProviderModelCooldown(type, uuid, model, newGeneration)).value).toBe('');
        const lease = await coordinator.acquire([{ providerType: type, uuid, concurrencyLimit: 1, cooldownGeneration: newGeneration }], { requestedModel: model });
        expect(lease.uuid).toBe(uuid); await coordinator.release(lease.leaseId);
        await expect(coordinator.acquire([{ providerType: type, uuid, concurrencyLimit: 1, cooldownGeneration: oldGeneration }], { requestedModel: model })).rejects.toMatchObject({ status: 429 });
        await coordinator.setProviderModelCooldown(type, uuid, model, { generation: newGeneration, version: 'new-cooldown', retryAfterMs: 60000 });
        expect(await coordinator.compareProviderModelCooldown(type, uuid, model, old, {
            isHealthy: true, version: 'recovered-old', recoversVersion: 'old-cooldown', updatedAt: new Date().toISOString(), scheduledRecoveryTime: null
        }, oldGeneration)).toBe(true);
        expect(JSON.parse((await coordinator.getProviderModelCooldown(type, uuid, model, newGeneration)).revision).version).toBe('new-cooldown');
    });
});
