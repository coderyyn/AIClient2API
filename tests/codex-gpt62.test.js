import { Readable } from 'node:stream';
import { afterEach, expect, jest, test } from '@jest/globals';
import axios from 'axios';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';

jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(),
    getRegisteredProviders: jest.fn(() => ['openai-codex-oauth']),
    invalidateServiceAdapter: jest.fn(),
    serviceInstances: {}
}));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: jest.fn(() => false),
    getProxyConfigForProvider: jest.fn(() => null)
}));

import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { getApiServiceWithFallback, getProviderPoolManager, initApiService, listCodex62UltrafastModels } from '../src/services/service-manager.js';

const services = [];
function createService(config = {}) {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', ...config });
    services.push(service);
    return service;
}
afterEach(() => {
    services.splice(0).forEach(service => service.stopCacheCleanup());
    axios.request.mockReset();
    const pool = getProviderPoolManager();
    if (pool) {
        clearTimeout(pool.saveTimer);
        pool.shutdownRefreshQueue();
    }
});


const astra = 'gpt-6.2-astra';
const sol = 'gpt-6.2-sol';
const providerType = 'openai-codex-oauth';
const catalog = (model, tier) => ({ data: { models: [{
    slug: model, additional_speed_tiers: ['fast'],
    service_tiers: [{ id: 'priority' }, ...(tier ? [{ id: tier }] : [])]
}] } });
function account(uuid) {
    const service = createService({ uuid });
    service.isInitialized = true;
    service.accessToken = `test-${uuid}`;
    service.accountId = uuid;
    return service;
}

test('advertises base and Fast and preserves 6.2 reasoning independently of speed', async () => {
    const service = createService();
    const listed = (await service.listModels()).data.map(({ id }) => id);
    expect(listed).toEqual(expect.arrayContaining([astra, sol, `${astra}-fast`, `${sol}-fast`]));
    expect(listed).not.toContain(`${astra}-ultrafast`);
    for (const model of [astra, sol]) {
        for (const effort of [undefined, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
            const body = await service.prepareRequestBody(`${model}-fast`, {
                input: 'test', reasoning: { effort }, temperature: 0.2, top_p: 0.8, top_logprobs: 1
            }, true);
            expect(body).toMatchObject({ model, service_tier: 'priority',
                reasoning: { effort: [undefined, 'none', 'minimal'].includes(effort) ? 'low' : effort } });
            for (const key of ['temperature', 'top_p', 'top_logprobs']) expect(body).not.toHaveProperty(key);
        }
    }
});

test('uses per-account capability for both request forms, retry exclusions, affinity, lists and mapping', async () => {
    const accounts = { a: account('a'), b: account('b') };
    axios.request.mockImplementation(async ({ headers }) =>
        headers['chatgpt-account-id'] === 'a' ? catalog(astra, 'ultrafast') : catalog(sol, 'ultrafast'));
    const credentials = Object.keys(accounts).map(uuid => ({
        uuid, isHealthy: true, lastKnownCodexPlan: 'pro', supportedModels: [astra, sol]
    }));
    const pool = new ProviderPoolManager({ [providerType]: credentials }, {
        serviceAdapterFactory: config => ({ codexApiService: accounts[config.uuid] })
    });
    const config = { MODEL_PROVIDER: providerType };
    expect(await pool.selectProvider(providerType, `${astra}-ultrafast`, {
        preferredProviderUuid: 'b', skipUsageCount: true
    })).toMatchObject({ uuid: 'a' });
    expect(await pool._getHealthyProvidersForType(providerType, sol, {
        serviceTier: 'ultrafast'
    })).toMatchObject([{ uuid: 'b' }]);
    expect(await pool._getHealthyProvidersForType(providerType, astra, {
        serviceTier: 'ultrafast', excludeProviderUuids: ['a']
    })).toEqual([]);
    expect(await listCodex62UltrafastModels(config, pool)).toEqual([`${astra}-ultrafast`, `${sol}-ultrafast`]);
    expect(await listCodex62UltrafastModels({
        ...config, potluckKeyData: { routingMode: 'fixed', fixedCredential: { uuid: 'a', providerType } }
    }, pool)).toEqual([`${astra}-ultrafast`]);
    accounts.b.config.codexModelRemap = { [astra]: sol };
    expect(await accounts.b.supportsCodex62Ultrafast(astra)).toBe(true);
    expect(axios.request).toHaveBeenCalledTimes(2);
    clearTimeout(pool.saveTimer);
    pool.shutdownRefreshQueue();
});

test('service selection routes Ultrafast requests and exposes a stable error when no account qualifies', async () => {
    const accounts = { a: account('a'), b: account('b') };
    getServiceAdapter.mockImplementation(config => ({ codexApiService: accounts[config.uuid] }));
    axios.request.mockImplementation(async ({ headers }) =>
        headers['chatgpt-account-id'] === 'a' ? catalog(astra, 'ultrafast') : catalog(sol, 'ultrafast'));
    const config = {
        MODEL_PROVIDER: providerType,
        providerPools: { [providerType]: Object.keys(accounts).map(uuid => ({
            uuid, isHealthy: true, lastKnownCodexPlan: 'pro', supportedModels: [astra, sol]
        })) }
    };
    await initApiService(config);
    await expect(getApiServiceWithFallback({ ...config }, `${astra}-ultrafast`))
        .resolves.toMatchObject({ uuid: 'a' });
    await expect(getApiServiceWithFallback({ ...config, _codexRequestedServiceTier: 'ultrafast' }, sol))
        .resolves.toMatchObject({ uuid: 'b' });
    await expect(getApiServiceWithFallback({ ...config }, `${astra}-ultrafast`, { excludeProviderUuids: ['a'] }))
        .rejects.toMatchObject({ code: 'CODEX_ULTRAFAST_UNAVAILABLE' });
});

test('coalesces directory reads and fails closed after expiry or credential replacement', async () => {
    const service = account('a');
    axios.request.mockResolvedValueOnce(catalog(astra, 'ultrafast'));
    expect(await Promise.all([service.supportsCodex62Ultrafast(astra), service.supportsCodex62Ultrafast(astra)]))
        .toEqual([true, true]);
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(axios.request.mock.calls[0][0]).toMatchObject({
        method: 'get', params: { client_version: '0.169.0' }, headers: { 'chatgpt-account-id': 'a' }
    });
    service.codex62Catalog.expires = 0;
    axios.request.mockRejectedValueOnce(new Error('catalog temporarily unavailable'));
    expect(await service.supportsCodex62Ultrafast(astra)).toBe(false);
    service.accessToken = 'test-replacement';
    axios.request.mockResolvedValueOnce(catalog(astra));
    await expect(service.generateContent(`${astra}-ultrafast`, { input: 'test' }))
        .rejects.toMatchObject({ code: 'CODEX_ULTRAFAST_UNAVAILABLE', skipErrorCount: true });
    expect(axios.request.mock.calls.every(([request]) => request.method === 'get')).toBe(true);
});

test.each([astra, sol])('%s preserves Chat and Responses tools, images and outgoing tiers', async model => {
    const service = account('a');
    const converter = new CodexConverter();
    const url = 'https://example.test/image.png';
    const completed = { type: 'response.completed', response: {
        id: 'resp_mock', model, status: 'completed', output: []
    } };
    const tool = { name: 'probe', parameters: { type: 'object', properties: {} } };
    const chat = converter.toOpenAIRequestToCodexRequest({
        model, tools: [{ type: 'function', function: tool }],
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }]
    });
    axios.request.mockResolvedValueOnce({ data: JSON.stringify(completed) });
    await service.generateContent(model, chat);
    expect(axios.request.mock.calls[0][0].data).toMatchObject({
        model, reasoning: { effort: 'low' }, input: [{ content: [{ type: 'input_image', image_url: url }] }],
        tools: expect.arrayContaining([expect.objectContaining({ type: 'function', name: 'probe' })])
    });
    expect(axios.request.mock.calls[0][0].data).not.toHaveProperty('service_tier');

    const responses = converter.toOpenAIResponsesToCodexRequest({
        model, service_tier: 'ultrafast', reasoning: { effort: 'ultra' },
        input: [{ role: 'user', content: [{ type: 'input_image', image_url: url }] }],
        tools: [{ type: 'function', ...tool }]
    });
    axios.request.mockResolvedValueOnce(catalog(model, 'ultrafast'));
    axios.request.mockResolvedValueOnce({ data: Readable.from([`data: ${JSON.stringify(completed)}\n\n`]) });
    const events = [];
    for await (const event of service.generateContentStream(model, responses)) events.push(event);
    expect(events.at(-1)?.type).toBe('response.completed');
    expect(axios.request.mock.calls[2][0].data).toMatchObject({
        model, service_tier: 'ultrafast', reasoning: { effort: 'ultra' },
        input: [{ content: [{ type: 'input_image', image_url: url }] }], tools: expect.arrayContaining([expect.objectContaining({ name: 'probe' })])
    });
});

test.each([[astra, 8], [sol, 2]])('%s prices each tier using the historical Pacific cutoff', (model, rate) => {
    const usage = { promptTokens: 1_000_000, totalTokens: 1_000_000 };
    expect(estimateUsageCost(usage, model).usd).toBe(rate);
    expect(estimateUsageCost(usage, `${model}-fast`).usd).toBe(rate * 2);
    expect(estimateUsageCost(usage, `${model}-ultrafast`, { at: '2027-03-01T07:59:59.999Z' }).usd).toBe(rate * 3);
    expect(estimateUsageCost(usage, `${model}-ultrafast`, { at: '2027-03-01T08:00:00Z' }).usd).toBe(rate * 6);
});
