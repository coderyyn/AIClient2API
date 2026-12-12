import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { estimateUsageCost, usesPerRequestPricing } from '../src/plugins/api-potluck/cost-estimator.js';
import { codex63ConfigRejection, codex63OutboundRejection, normalizeGpt63Reasoning, prepareGpt63ApiRequest } from '../src/providers/openai/codex-model-capabilities.js';
import { REQUEST_ABORT_SIGNAL } from '../src/runtime/request-abort.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';

jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

const model = 'gpt-6.3-astra';
test('API normalization retains abort and attempt identity on the original body', () => {
    const body = { model: `${model}-fast` };
    const signal = new AbortController().signal;
    const attempts = [];
    Object.defineProperty(body, REQUEST_ABORT_SIGNAL, { value: signal });
    Object.defineProperty(body, '_requestAuditAttempts', { value: attempts });
    expect(prepareGpt63ApiRequest(body)).toBe(body);
    expect(body[REQUEST_ABORT_SIGNAL]).toBe(signal);
    expect(body._requestAuditAttempts).toBe(attempts);
});
test('both converters and actual adapter default to low independently of Fast', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
    try {
        const converter = new CodexConverter();
        for (const convert of [data => converter.toOpenAIRequestToCodexRequest(data, 'chat'),
            data => converter.toOpenAIResponsesToCodexRequest(data, 'responses')]) {
            const body = await service.prepareRequestBody(model, convert({ model, input: 'synthetic', messages: [] }), true);
            expect(body.reasoning.effort).toBe('low');
        }
        service.config.codexModelRemap = { 'gpt-6.1-sol': model };
        const remapped = converter.toOpenAIRequestToCodexRequest({ model: 'gpt-6.1-sol', messages: [] });
        expect((await service.prepareRequestBody('gpt-6.1-sol', remapped, true)).reasoning.effort).toBe('low');
        expect((await service.prepareRequestBody(`${model}-fast`, { input: [], reasoning: { effort: 'high' } }, true)).reasoning.effort).toBe('high');
    } finally { service.stopCacheCleanup(); }
});
test('long price uses total input and strict 272000 boundary including Fast', () => {
    for (const input of [272000, 272001]) {
        const usage = { promptTokens: input, cachedTokens: 260000, completionTokens: 1000 };
        const expected = input === 272000 ? (12000 * 8 + 260000 * 0.4 + 1000 * 40) / 1e6
            : (12001 * 16 + 260000 * 0.8 + 1000 * 60) / 1e6;
        expect(estimateUsageCost(usage, model).usd).toBeCloseTo(expected, 10);
        expect(estimateUsageCost(usage, `${model}-fast`).usd).toBeCloseTo(expected * 2, 10);
    }
    expect(usesPerRequestPricing(`${model}-fast`)).toBe(true);
});

test('advertises base/Fast only and preserves all supported efforts including Ultra/Persistent', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
    try {
        const listed = (await service.listModels()).data.map(item => item.id);
        expect(listed).toEqual(expect.arrayContaining([model, `${model}-fast`]));
        expect(listed).not.toContain(`${model}-ultrafast`);
        for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'disabled']) {
            const body = await service.prepareRequestBody(`${model}-fast`, { reasoning: { effort } }, true);
            expect(body.reasoning.effort).toBe(effort === 'ultra' ? 'xhigh' : effort === 'persistent' ? 'disabled' : effort);
            expect(body.service_tier).toBe('priority');
        }
        for (const effort of ['none', 'minimal', 'unknown']) {
            await expect(service.prepareRequestBody(model, { reasoning: { effort } }, true)).rejects.toMatchObject({ status: 400 });
        }
        for (const config of [{}, { codexModelRemap: { [model]: 'gpt-6.1-sol' } },
            { codexModelRemap: { 'gpt-6.1-sol': model } }]) {
            service.config = { MODEL_PROVIDER: 'openai-codex-oauth', ...config };
            await expect(service.prepareRequestBody(model, { service_tier: 'ultrafast' }, true)).rejects.toMatchObject({ status: 400 });
            await expect(service.prepareRequestBody('gpt-6.1-sol', { service_tier: 'ultrafast' }, true))
                [config.codexModelRemap?.['gpt-6.1-sol'] ? 'rejects' : 'resolves'].toBeDefined();
        }
    } finally { service.stopCacheCleanup(); }
});

test('explicit API Persistent retains clock/deadline and omits effort through converter and adapter', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
    const request = { model, input: 'synthetic', reasoning: { experimental: { persistent: { deadline: '24h' } } }, tools: [{ type: 'clock' }] };
    try {
        const body = await service.prepareRequestBody(model, new CodexConverter().toOpenAIResponsesToCodexRequest(request), true);
        expect(body.reasoning).toMatchObject(request.reasoning);
        expect(body.reasoning).not.toHaveProperty('effort');
        expect(body.tools).toContainEqual({ type: 'clock' });
        expect(() => normalizeGpt63Reasoning({ reasoning: { effort: 'disabled' } }, { oauth: false })).toThrow();
        for (const bad of [{ ...request, tools: [] }, { ...request, reasoning: { ...request.reasoning, effort: 'low' } },
            { ...request, reasoning: { experimental: { persistent: { deadline: '1h' } } } }]) {
            await expect(service.prepareRequestBody(model, bad, true)).rejects.toMatchObject({ status: 400 });
        }
    } finally { service.stopCacheCleanup(); }
});

test('identity compatibility follows final remap target and preserves explicit older identity', async () => {
    for (const version of ['0.169.0', '0.175.0']) {
        const config = { MODEL_PROVIDER: 'openai-codex-oauth', identity: 'fixed', identityVersion: version, uuid: 'synthetic-identity' };
        expect(codex63ConfigRejection(model, config)).toBe('CODEX_CLIENT_VERSION_UNSUPPORTED');
        expect(codex63ConfigRejection('gpt-6.1-sol', { ...config, codexModelRemap: { 'gpt-6.1-sol': model } })).toBe('CODEX_CLIENT_VERSION_UNSUPPORTED');
        expect(codex63ConfigRejection(model, { ...config, codexModelRemap: { [model]: 'gpt-6.1-sol' } })).toBeNull();
        const service = new CodexApiService(config);
        try {
            await expect(service.prepareRequestBody(model, {}, true)).rejects.toMatchObject({ code: 'CODEX_CLIENT_VERSION_UNSUPPORTED' });
            expect(service.buildHeaders('', true, null, 'gpt-6.1-sol').version).toBe(version);
        } finally { service.stopCacheCleanup(); }
    }
    expect(codex63ConfigRejection(model, { CODEX_VERSION: '0.177.0' })).toBeNull();
    expect(codex63ConfigRejection(model, { CODEX_VERSION: '0.177.3', CODEX_USER_AGENT: 'codex-tui/0.175.0 (test)' })).toBe('CODEX_CLIENT_IDENTITY_MISMATCH');
});

test('unknown fixed package resolves like actual policy and image helper checks final model exactly once', async () => {
    for (const version of ['0.177.0', '0.177.1', '0.180.0']) {
        expect(codex63ConfigRejection(model, { identity: 'fixed', identityVersion: version })).toBe('CODEX_CLIENT_VERSION_UNSUPPORTED');
    }
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'synthetic-image', identity: 'fixed',
        identityVersion: '0.175.0', CODEX_IMAGE_HELPER_MODEL: model });
    try {
        await expect(service.prepareRequestBody('gpt-image-2.5-flare', {}, true)).rejects.toMatchObject({ code: 'CODEX_CLIENT_VERSION_UNSUPPORTED' });
    } finally { service.stopCacheCleanup(); }
});

test('outbound identity admission never traverses the provider pool', () => {
    const ownKeys = jest.fn(() => { throw new Error('providerPools must not be traversed'); });
    const providerPools = new Proxy({}, { ownKeys });
    expect(codex63OutboundRejection(model, { identity: 'fixed', identityVersion: '0.177.3', providerPools })).toBeNull();
    expect(codex63OutboundRejection(model, { identity: 'fixed', identityVersion: '0.177.0', providerPools })).toBe('CODEX_CLIENT_VERSION_UNSUPPORTED');
    expect(codex63OutboundRejection(model, { CODEX_VERSION: '0.177.0', providerPools })).toBeNull();
    expect(ownKeys).not.toHaveBeenCalled();
});

test('audit follows actual outgoing Fast tier and recognizes stable fixed policy', () => {
    const processedRequestBody = { model };
    Object.defineProperty(processedRequestBody, '_requestAuditAttempts', { value: [{ outboundModel: model,
        serviceTier: 'priority', status: 'success', startedAt: '2026-12-12T08:00:00Z' }] });
    const event = buildRequestAuditEvent({ model, processedRequestBody,
        usage: { promptTokens: 1000000, completionTokens: 0, totalTokens: 1000000 },
        runtime: { metadata: { codexPolicy: { identity: 'fixed', identityVersion: '0.177.3' } } },
        response: { httpStatus: 200, completed: true } });
    expect(event.request.billingModel).toBe(`${model}-fast`);
    expect(event.cost.usd).toBe(32);
    expect(event.runtime.codexPolicy.identityVersion).toBe('0.177.3');
});
