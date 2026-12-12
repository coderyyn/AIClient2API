import requestContext from '../src/utils/context.js';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { initApiService, getProviderPoolManager, getApiServiceWithFallback } from '../src/services/service-manager.js';
import { mixedCandidateRejection, MIXED_CODEX, MIXED_KEY, prepareMixedRequest, validateMixedSend } from '../src/services/gpt-mixed-routing.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { handleModelListRequest, ENDPOINT_TYPE } from '../src/utils/common.js';
import '../src/converters/register-converters.js';

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(() => ({ codexApiService: { supportsConfiguredModel: () => true } })),
    getRegisteredProviders: () => ['openai-codex-oauth', 'openaiResponses-custom'],
    invalidateServiceAdapter: jest.fn(), serviceInstances: {}
}));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config, configureAxiosProxy: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

const model = 'gpt-6.3-astra';
let config;
let manager;
beforeEach(async () => {
    config = { MODEL_PROVIDER: MIXED_CODEX, providerPools: { [MIXED_CODEX]: [
        { uuid: 'synthetic-old', identity: 'fixed', identityVersion: '0.175.0', codexAccountKey: 'synthetic-old', isHealthy: true, lastKnownCodexPlan: 'pro' },
        { uuid: 'synthetic-new', identity: 'fixed', identityVersion: '0.177.3', codexAccountKey: 'synthetic-new', isHealthy: true, lastKnownCodexPlan: 'pro' }
    ] } };
    await initApiService(config, false, { persistenceEnabled: false });
    manager = getProviderPoolManager();
});
afterEach(() => { clearTimeout(manager?.saveTimer); manager?.pendingSaves?.clear(); manager?.shutdownRefreshQueue(); });

test.each(['pool', 'restricted', 'fixed'])('%s selection excludes old fixed identity without modifying it', async routingMode => {
    await requestContext.run({}, async () => {
        const key = routingMode === 'fixed' ? { routingMode, fixedCredential: { providerType: MIXED_CODEX, uuid: 'synthetic-new' } }
            : { routingMode, restrictedCredentialUuids: ['synthetic-old', 'synthetic-new'] };
        const selected = await getApiServiceWithFallback({ ...config, potluckKeyData: key }, model);
        expect(selected.uuid).toBe('synthetic-new');
        expect(manager.providerStatus[MIXED_CODEX].find(item => item.config.uuid === 'synthetic-old').config.identityVersion).toBe('0.175.0');
    });
});
test('fixed old account and invalid speed fail locally; explicit remap remains scoped', async () => {
    await requestContext.run({}, async () => {
        await expect(getApiServiceWithFallback({ ...config, potluckKeyData: { routingMode: 'fixed',
            fixedCredential: { providerType: MIXED_CODEX, uuid: 'synthetic-old' } } }, model)).rejects.toMatchObject({ status: 404 });
        await expect(getApiServiceWithFallback({ ...config, _codexRequestedServiceTier: 'ultrafast' }, model)).rejects.toMatchObject({ status: 400 });
        const old = manager.providerStatus[MIXED_CODEX][0].config;
        old.codexModelRemap = { [model]: 'gpt-6.1-sol' };
        expect(await manager.filterCodex62UltrafastProviders(MIXED_CODEX, [manager.providerStatus[MIXED_CODEX][0]], model)).toHaveLength(1);
        expect(mixedCandidateRejection(MIXED_CODEX, old, model)).toBe('MODEL_REMAP_CONFLICT');
    });
});
test('mixed only uses actually supported Key models and excludes version-incompatible OAuth', () => {
    expect(mixedCandidateRejection(MIXED_CODEX, manager.providerStatus[MIXED_CODEX][0].config, model)).toBe('CODEX_CLIENT_VERSION_UNSUPPORTED');
    expect(mixedCandidateRejection(MIXED_KEY, { supportedModels: ['gpt-6.1-sol'] }, model)).toBe('MODEL_CATALOG_UNAVAILABLE');
    expect(mixedCandidateRejection(MIXED_KEY, { supportedModels: [model] }, model)).toBeNull();
    expect(getServiceAdapter).toBeDefined();
    const remapped = { ...manager.providerStatus[MIXED_CODEX][1].config, codexModelRemap: { [model]: 'gpt-6-luna' } };
    expect(mixedCandidateRejection(MIXED_CODEX, remapped, `${model}-fast`)).toBe('MODEL_REMAP_CONFLICT');
});

test('real mixed entry selects OAuth Fast and validates send without opening Key catalog', async () => {
    config.GPT_MIXED_ROUTING_ENABLED = true;
    manager.globalConfig.GPT_MIXED_ROUTING_ENABLED = true;
    manager.coordination = { acquire: jest.fn(async candidates => ({ ...candidates[0], leaseId: 'synthetic-lease' })),
        release: jest.fn(async () => true), getMixedResponseBinding: jest.fn(async () => null), getOpenAIQuotaState: async () => null };
    const fast = `${model}-fast`;
    await requestContext.run({}, async () => {
        try {
            prepareMixedRequest(config, fast, {}, '/v1/responses');
            const selected = await getApiServiceWithFallback({ ...config }, fast);
            expect(selected.actualProviderType).toBe(MIXED_CODEX);
            expect(selected.uuid).toBe('synthetic-new');
            await expect(validateMixedSend(MIXED_CODEX, 'synthetic-new')).resolves.toBeUndefined();
            const credential = manager.providerStatus[MIXED_CODEX][1].config;
            for (const blocked of [model, fast]) {
                credential.notSupportedModels = [blocked];
                await expect(validateMixedSend(MIXED_CODEX, 'synthetic-new')).rejects.toMatchObject({ code: 'PROVIDER_POLICY_CHANGED' });
            }
        } finally { await closeProviderLeaseScope(requestContext.getStore()); }
    });
});

test('real model-list handler uses eligible pool union instead of its randomly selected service', async () => {
    async function listed() {
        let body;
        await handleModelListRequest({}, { writeHead: jest.fn(), end: value => { body = JSON.parse(value); } },
            { listModels: async () => ({ object: 'list', data: [] }) }, ENDPOINT_TYPE.OPENAI_MODEL_LIST, config, manager);
        expect(body.error).toBeUndefined();
        return body.data.map(item => item.id);
    }
    expect(await listed()).toEqual(expect.arrayContaining([model, `${model}-fast`]));
    manager.providerStatus[MIXED_CODEX][1].config.codexAllowNonLuna = false;
    expect(await listed()).not.toContain(model);
    manager.providerStatus[MIXED_CODEX][1].config.codexAllowNonLuna = true;
    getServiceAdapter.mockReturnValue({ codexApiService: { supportsConfiguredModel: () => false } });
    expect(await listed()).not.toContain(model);
    getServiceAdapter.mockReturnValue({ codexApiService: { supportsConfiguredModel: () => true } });
    config.potluckKeyData = { routingMode: 'fixed', fixedCredential: { providerType: MIXED_CODEX, uuid: 'synthetic-old' } };
    expect(await listed()).not.toContain(model);
});
