import { Readable } from 'node:stream';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { initApiService, getProviderPoolManager, getApiServiceWithFallback } from '../src/services/service-manager.js';
import { prepareMixedRequest, mixedCandidateRejection, validateMixedSend, MIXED_CODEX, MIXED_KEY } from '../src/services/gpt-mixed-routing.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';

jest.mock('axios', () => ({ request: jest.fn(), create: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c, configureAxiosProxy: c => c,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(),
    getRegisteredProviders: () => ['openai-codex-oauth', 'openaiResponses-custom'],
    invalidateServiceAdapter: jest.fn(), serviceInstances: {} }));

const base = 'gpt-6.2-sol';
const fast = `${base}-fast`;
const services = [];
let config, manager, keyRequest;
const completed = { type: 'response.completed', response: { id: 'resp_synthetic', model: base,
    status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'synthetic' }] }] } };

beforeEach(async () => {
    config = { MODEL_PROVIDER: MIXED_CODEX, GPT_MIXED_ROUTING_ENABLED: true,
        potluckKeyData: { id: 'synthetic-client', routingMode: 'pool' }, providerPools: {
            [MIXED_CODEX]: [{ uuid: 'synthetic-oauth', codexAccountKey: 'synthetic-oauth',
                isHealthy: true, lastKnownCodexPlan: 'pro' }],
            [MIXED_KEY]: [{ uuid: 'synthetic-key', isHealthy: true,
                OPENAI_API_KEY: 'synthetic-only', supportedModels: [fast] }]
        } };
    await initApiService(config, false, { persistenceEnabled: false });
    manager = getProviderPoolManager();
    manager.coordination = { acquire: jest.fn(async candidates => ({ ...candidates[0], leaseId: 'synthetic-lease' })),
        release: jest.fn(async () => true), getMixedResponseBinding: jest.fn(async () => null),
        setMixedResponseBinding: jest.fn(async () => {}), getOpenAIQuotaState: async () => null };
    keyRequest = jest.fn(async () => ({ status: 200, data: completed.response }));
    axios.create.mockImplementation(defaults => ({ defaults, request: keyRequest }));
    axios.request.mockImplementation(async wire => ({ status: 200, data: wire.responseType === 'stream'
        ? Readable.from([`data: ${JSON.stringify(completed)}\n\n`]) : JSON.stringify(completed) }));
    getServiceAdapter.mockImplementation(cfg => {
        if (cfg.MODEL_PROVIDER === MIXED_KEY) return new OpenAIResponsesApiService(cfg);
        const service = new CodexApiService(cfg);
        service.isInitialized = true;
        service.accessToken = 'synthetic-only';
        service.accountId = 'synthetic-only';
        services.push(service);
        return service;
    });
});
afterEach(() => {
    services.splice(0).forEach(service => service.stopCacheCleanup());
    clearTimeout(manager?.saveTimer);
    manager?.pendingSaves?.clear();
    manager?.shutdownRefreshQueue();
    jest.clearAllMocks();
});

async function inMixed(run) {
    return requestContext.run({}, async () => {
        try {
            prepareMixedRequest(config, fast, {}, '/v1/responses');
            return await run(await getApiServiceWithFallback(config, fast, { acquireSlot: true }));
        } finally { await closeProviderLeaseScope(requestContext.getStore()); }
    });
}

test.each([false, true])('real mixed entry sends Sol base + priority through OAuth (stream=%s)', async stream => {
    await inMixed(async selected => {
        expect(selected.actualProviderType).toBe(MIXED_CODEX);
        const body = { model: fast, input: 'synthetic', reasoning: { effort: 'high' } };
        if (stream) {
            for await (const event of selected.service.generateContentStream(fast, body)) expect(event.type).toBe('response.completed');
        } else await selected.service.generateContent(fast, body);
        expect(axios.request).toHaveBeenCalledTimes(1);
        expect(axios.request.mock.calls[0][0].data).toMatchObject({ model: base, service_tier: 'priority', reasoning: { effort: 'high' } });
        expect(keyRequest).not.toHaveBeenCalled();
    });
});

test.each([
    [{ codexAllowNonLuna: false }, 'LUNA_ONLY'],
    [{ notSupportedModels: [base] }, 'MODEL_UNSUPPORTED'],
    [{ notSupportedModels: [fast] }, 'MODEL_UNSUPPORTED'],
    [{ codexModelRemap: { [base]: 'gpt-6-luna' } }, 'MODEL_REMAP_CONFLICT'],
    [{ codexGpt6OverrideEnabled: true }, 'MODEL_REMAP_CONFLICT']
])('Sol Fast retains candidate policy %j', (extra, reason) => {
    expect(mixedCandidateRejection(MIXED_CODEX, { isHealthy: true, ...extra }, fast)).toBe(reason);
});

test('same-base remap stays eligible and alias-only remap follows adapter base lookup', () => {
    expect(mixedCandidateRejection(MIXED_CODEX, { codexModelRemap: { [base]: base } }, fast)).toBeNull();
    expect(mixedCandidateRejection(MIXED_CODEX, { codexModelRemap: { [fast]: 'gpt-6-luna' } }, fast)).toBeNull();
});

test.each([
    { codexAllowNonLuna: false }, { notSupportedModels: [base] }, { notSupportedModels: [fast] },
    { codexModelRemap: { [base]: 'gpt-6-luna' } }
])('send-time policy change blocks OAuth before transport: %j', async extra => {
    await inMixed(async selected => {
        expect(selected.actualProviderType).toBe(MIXED_CODEX);
        Object.assign(manager.providerStatus[MIXED_CODEX][0].config, extra);
        await expect(selected.service.generateContent(fast, { model: fast, input: 'synthetic' }))
            .rejects.toMatchObject({ code: 'PROVIDER_POLICY_CHANGED' });
        expect(axios.request).not.toHaveBeenCalled();
    });
});

test('Luna-only OAuth retains configured official Key fallback and its existing wire contract', async () => {
    manager.providerStatus[MIXED_CODEX][0].config.codexAllowNonLuna = false;
    await inMixed(async selected => {
        expect(selected.actualProviderType).toBe(MIXED_KEY);
        await selected.service.generateContent(fast, { model: fast, input: 'synthetic', service_tier: 'priority' });
        expect(keyRequest).toHaveBeenCalledTimes(1);
        expect(keyRequest.mock.calls[0][0].data).toMatchObject({ model: fast, service_tier: 'priority' });
        expect(axios.request).not.toHaveBeenCalled();
        manager.providerStatus[MIXED_KEY][0].config.notSupportedModels = [base];
        await expect(validateMixedSend(MIXED_KEY, 'synthetic-key')).rejects.toMatchObject({ code: 'PROVIDER_POLICY_CHANGED' });
    });
});

test.each(['gpt-6.2-astra-fast', 'gpt-6.2-sol-ultrafast', 'gpt-unknown-fast'])('%s gains no new alias eligibility', model => {
    expect(mixedCandidateRejection(MIXED_CODEX, {}, model)).toBe('MODEL_UNSUPPORTED');
});
