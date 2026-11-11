import { randomUUID } from 'node:crypto';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import requestContext from '../src/utils/context.js';
import { beginOpenAIQuotaAttempt, finishOpenAIQuotaAttempt, QUOTA_RETRY_MS } from '../src/services/openai-quota-recovery.js';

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
});
