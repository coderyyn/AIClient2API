import { afterEach, expect, jest, test } from '@jest/globals';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import requestContext from '../src/utils/context.js';

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(), getRegisteredProviders: jest.fn(() => ['openai-codex-oauth']),
    invalidateServiceAdapter: jest.fn()
}));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));

const CODEX = 'openai-codex-oauth';
const managers = [];
function pool(type = CODEX, extra = {}) {
    const manager = new ProviderPoolManager({ [type]: [
        { uuid: 'a', providerWeight: 1, ...extra.a },
        { uuid: 'b', providerWeight: 9, ...extra.b }
    ] }, { logLevel: 'error', globalConfig: {} });
    manager._debouncedSave = jest.fn();
    manager._hydrateCodexPoolSnapshot = jest.fn();
    manager._filterCodexProvidersByTokenQuota = (_type, candidates) => candidates;
    managers.push(manager);
    return manager;
}
afterEach(() => { for (const manager of managers.splice(0)) clearTimeout(manager.saveTimer); });

test('named Codex groups use independent text weights without changing Luna', async () => {
    const type = CODEX + '-team';
    const options = {routingMode:'pool', poolKeyId:'team'};
    const manager = pool(type, {a:{nonLunaWeight:3}});
    expect(await counts(pool(type),'gpt-5.5',options,20,type)).toEqual({a:10,b:10});
    expect(await counts(manager,'gpt-5.5',options,20,type)).toEqual({a:15,b:5});
    expect(await counts(manager,'gpt-6-luna',options,20,type)).toEqual({a:2,b:18});
});

async function counts(manager, model, options = {}, count = 20, type = CODEX) {
    const result = { a: 0, b: 0 };
    for (let i = 0; i < count; i++) result[(await manager.selectProvider(type, model, options)).uuid]++;
    return result;
}

test('native pool defaults non-Luna text to equal weight despite providerWeight', async () => {
    expect(await counts(pool(), 'gpt-5.5', { routingMode: 'pool', poolKeyId: 'key' })).toEqual({ a: 10, b: 10 });
});

test('native pool uses independent nonLunaWeight and preserves SWRR', async () => {
    const manager = pool(CODEX, { a: { nonLunaWeight: 3 }, b: { nonLunaWeight: 1 } });
    expect(await counts(manager, 'gpt-5.5', { routingMode: 'pool', poolKeyId: 'key' })).toEqual({ a: 15, b: 5 });
});

test('ordinary native scheduling ignores providerWeight for non-Luna text', async () => {
    expect(await counts(pool(), 'gpt-5.5')).toEqual({ a: 10, b: 10 });
});

test('ordinary native scheduling honors independent non-Luna weight', async () => {
    const result = await counts(pool(CODEX, { a: { nonLunaWeight: 3 } }), 'gpt-5.5');
    expect(result.a).toBeGreaterThan(result.b);
});

test.each([
    ['gpt-5.6-luna', {}, CODEX],
    ['gpt-image-1', {}, CODEX],
    ['gpt-5.5', { routingStrategy: 'image-round-robin' }, CODEX],
    ['gpt-5.5', {}, 'openaiResponses-custom']
])('retains existing routing for %s %j %s', async (model, options, type) => {
    const result = await counts(pool(type), model, { routingMode: 'pool', poolKeyId: 'key', ...options }, 20, type);
    expect(result).toEqual(options.routingStrategy ? { a: 10, b: 10 } : { a: 2, b: 18 });
});

test('image auxiliary text keeps providerWeight even with round robin disabled', async () => {
    await requestContext.run({ gptImageRequest: true }, async () => {
        expect(await counts(pool(), 'gpt-5.5', { routingMode: 'pool', poolKeyId: 'key' })).toEqual({ a: 2, b: 18 });
    });
});

test('text and image auxiliary pool requests retain independent SWRR state', async () => {
    const manager = pool(CODEX, { a: { nonLunaWeight: 3 } });
    const options = { routingMode: 'pool', poolKeyId: 'same-key' };
    expect((await manager.selectProvider(CODEX, 'gpt-5.5', options)).uuid).toBe('a');
    await requestContext.run({ gptImageRequest: true }, async () => {
        expect((await manager.selectProvider(CODEX, 'gpt-5.5', options)).uuid).toBe('b');
    });
    expect(manager._poolKeySchedulers.size).toBe(2);
});

test('coordinated multi-pool ordering uses independent weights per candidate type', () => {
    const manager = pool();
    const candidates = manager.providerStatus[CODEX];
    candidates[0].config.usageCount = 2;
    candidates[1].config.usageCount = 4;
    expect(manager._orderCoordinatedCandidates(candidates, CODEX, 'gpt-5.5')[0].uuid).toBe('a');
    candidates[1].config.nonLunaWeight = 4;
    expect(manager._orderCoordinatedCandidates(candidates, CODEX, 'gpt-5.5')[0].uuid).toBe('b');
});

test('sticky native and mixed-pool selection ignore providerWeight for non-Luna text', async () => {
    const manager = pool();
    const candidates = manager.providerStatus[CODEX];
    const before = [];
    for (let i = 0; i < 30; i++) before.push((await manager.selectProvider(CODEX, 'gpt-5.5', { stickyProviderKey: `key-${i}` })).uuid);
    candidates[0].config.providerWeight = 99;
    candidates[1].config.providerWeight = 1;
    const after = [];
    for (let i = 0; i < 30; i++) after.push((await manager.selectProvider(CODEX, 'gpt-5.5', { stickyProviderKey: `key-${i}` })).uuid);
    expect(after).toEqual(before);
    const first = manager._selectFromMixedCandidates(candidates, 'gpt-5.5', { stickyProviderKey: 'multi-pool' }).uuid;
    candidates[0].config.providerWeight = 1;
    candidates[1].config.providerWeight = 99;
    expect(manager._selectFromMixedCandidates(candidates, 'gpt-5.5', { stickyProviderKey: 'multi-pool' }).uuid).toBe(first);
});

test('hot shard ranking uses non-Luna weight while Luna keeps providerWeight', () => {
    const manager = pool();
    const candidates = manager.providerStatus[CODEX];
    candidates[0].config.usageCount = 2;
    candidates[1].config.usageCount = 4;
    expect(manager._rankCodexShardProviders(candidates, CODEX, 'gpt-5.5', {}, Date.now())[0].uuid).toBe('a');
    expect(manager._rankCodexShardProviders(candidates, CODEX, 'gpt-5.6-luna', {}, Date.now())[0].uuid).toBe('b');
    requestContext.run({ gptImageRequest: true }, () => {
        expect(manager._rankCodexShardProviders(candidates, CODEX, 'gpt-5.5', {}, Date.now())[0].uuid).toBe('b');
    });
});

test('multi-pool mixed comparison keeps official providerWeight and Codex nonLunaWeight', () => {
    const manager = pool();
    const codex = manager.providerStatus[CODEX][0];
    codex.config.usageCount = 2;
    const official = {
        type: 'openaiResponses-custom', uuid: 'official', state: {},
        config: { uuid: 'official', usageCount: 3, providerWeight: 3, nonLunaWeight: 99 }
    };
    expect(manager._selectFromMixedCandidates([codex, official], 'gpt-5.5').uuid).toBe('official');
    codex.config.nonLunaWeight = 10;
    expect(manager._selectFromMixedCandidates([codex, official], 'gpt-5.5').uuid).toBe('a');
});
