import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import { handleAPIRequests } from '../src/services/api-manager.js';
import '../src/converters/register-converters.js';
import path from 'node:path';
import requestContext from '../src/utils/context.js';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { initApiService, getProviderPoolManager, getApiServiceWithFallback } from '../src/services/service-manager.js';
import { prepareMixedRequest, MIXED_CODEX, MIXED_KEY } from '../src/services/gpt-mixed-routing.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';

jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: config => config, configureAxiosProxy: config => config,
    isTLSSidecarEnabledForProvider: () => false
}));

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(config => ({ generateContent: async () => ({ object: 'response', id: 'fixture-response', model: 'gpt-6-sol' }) })),
    getRegisteredProviders: () => ['openai-codex-oauth', 'openaiResponses-custom'],
    invalidateServiceAdapter: jest.fn(), serviceInstances: {}
}));

let directory;
let config;
let manager;
const model = 'gpt-6-sol';

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-mixed-entry-'));
    config = {
        MODEL_PROVIDER: MIXED_CODEX, GPT_MIXED_ROUTING_ENABLED: true,
        PROVIDER_POOLS_FILE_PATH: path.join(directory, 'providers.json'),
        potluckKeyData: { id: 'fixture-client', routingMode: 'pool' },
        providerPools: {
            [MIXED_CODEX]: [{ uuid: 'same-id', codexAccountKey: 'fixture-codex', codexEmail: 'codex@example.invalid', lastKnownCodexPlan: 'pro', isHealthy: true }],
            [MIXED_KEY]: [{ uuid: 'same-id', customName: 'key@example.invalid', isHealthy: true, supportedModels: [model] }]
        }
    };
    await initApiService(config, false, { persistenceEnabled: false });
    manager = getProviderPoolManager();
    manager.coordination = {
        acquire: jest.fn(async candidates => ({ ...candidates[0], leaseId: 'fixture-' + candidates[0].providerType })),
        release: jest.fn(async () => true),
        getOpenAIQuotaState: jest.fn(async () => null),
        getMixedResponseBinding: jest.fn(async () => null),
        setMixedResponseBinding: jest.fn(async () => {})
    };
    getServiceAdapter.mockClear();
});

afterEach(() => {
    clearTimeout(manager?.saveTimer);
    manager?.pendingSaves?.clear();
    jest.clearAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

test('normal selection constructs the actual adapter and retries across types without identity leakage or lease leakage', async () => {
    const store = {};
    await requestContext.run(store, async () => {
        prepareMixedRequest(config, model, {}, '/v1/responses');
        const first = await getApiServiceWithFallback(config, model, { acquireSlot: true });
        expect(first.actualProviderType).toBe(MIXED_CODEX);
        const second = await getApiServiceWithFallback(config, model, { acquireSlot: true, excludeProviderUuids: ['same-id'] });
        expect(second.actualProviderType).toBe(MIXED_KEY);
        expect(second.serviceConfig.codexEmail).toBeUndefined();
        expect(config._codexRouteResult.accountEmail).toBeNull();
        expect(getServiceAdapter.mock.calls.at(-1)[0].MODEL_PROVIDER).toBe(MIXED_KEY);
        await second.service.generateContent(model, {});
        expect(manager.coordination.setMixedResponseBinding).toHaveBeenCalledWith(expect.any(String), 'fixture-response', {
            providerType: MIXED_KEY, uuid: 'same-id', model
        });
        await closeProviderLeaseScope(store);
        expect(manager.coordination.release).toHaveBeenCalledTimes(2);
    });
});

test('adapter construction failure rolls back its provider lease', async () => {
    await requestContext.run({}, async () => {
        prepareMixedRequest(config, model, {}, '/v1/chat/completions');
        getServiceAdapter.mockImplementationOnce(() => { throw new Error('fixture adapter failure'); });
        await expect(getApiServiceWithFallback(config, model, { acquireSlot: true })).rejects.toThrow('fixture adapter failure');
        expect(manager.coordination.release).toHaveBeenCalledTimes(1);
    });
});

test('an exhausted Codex pool still permits an eligible Key credential', async () => {
    await requestContext.run({}, async () => {
        prepareMixedRequest(config, model, {}, '/v1/responses');
        const filter = manager._getHealthyProvidersForType.bind(manager);
        jest.spyOn(manager, '_getHealthyProvidersForType').mockImplementation((type, ...args) => {
            if (type === MIXED_CODEX) throw Object.assign(new Error('fixture quota exhausted'), { status: 429, filterReasons: { quota: 1 } });
            return filter(type, ...args);
        });
        const selected = await getApiServiceWithFallback(config, model, { acquireSlot: true });
        expect(selected.actualProviderType).toBe(MIXED_KEY);
        await closeProviderLeaseScope(requestContext.getStore());
        jest.restoreAllMocks();
    });
});

test('pool affinity permits official fallback when OAuth is exhausted',async()=>{
 config.potluckApiKey='fixture';config.CODEX_POTLUCK_STICKY_PROVIDER_ENABLED=true;config._codexCacheAffinityScope={threadId:'fixture-thread'};
 await requestContext.run({},async()=>{
  prepareMixedRequest(config,model,{},'/v1/responses');
  const first=await getApiServiceWithFallback(config,model,{acquireSlot:true});expect(first.actualProviderType).toBe(MIXED_CODEX);
  manager.providerStatus[MIXED_CODEX][0].config.isDisabled=true;
  const next = await getApiServiceWithFallback(config,model,{acquireSlot:true});
  expect(next.actualProviderType).toBe(MIXED_KEY);
  await closeProviderLeaseScope(requestContext.getStore());
 });
});

test('HTTP Responses entry serves 6.2 Sol via the official adapter when all eight OAuth accounts are Luna-only', async () => {
    const requested = 'gpt-6.2-sol';
    config.providerPools[MIXED_CODEX] = Array.from({ length: 8 }, (_, index) => ({
        uuid: 'oauth-' + index, isHealthy: true, codexAllowNonLuna: false
    }));
    config.providerPools[MIXED_KEY][0].supportedModels = [requested];
    await initApiService(config, false, { persistenceEnabled: false });
    const wire = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        wire.push({ path: req.url, model: body.model });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'response', id: 'resp_mock', status: 'completed', model: body.model,
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }] }));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    getServiceAdapter.mockImplementationOnce(cfg => new OpenAIResponsesApiService({
        ...cfg, OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`, OPENAI_API_KEY: 'fixture'
    }));
    const server = http.createServer((req, res) => requestContext.run({}, async () => {
        try {
            await handleAPIRequests(req.method, req.url, req, res, { ...config }, null, manager, null);
        } catch (err) {
            res.writeHead(500);
            res.end(err.message);
        } finally {
            await closeProviderLeaseScope(requestContext.getStore());
        }
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/responses`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: requested, input: 'Reply OK.', stream: false })
        });
        const body = await response.text();
        expect({ status: response.status, body }).toMatchObject({ status: 200 });
        expect(JSON.parse(body)).toMatchObject({ model: requested, output: [{ content: [{ text: 'OK' }] }] });
        expect(wire).toEqual([{ path: '/v1/responses', model: requested }]);
        expect(getServiceAdapter.mock.calls.at(-1)[0].MODEL_PROVIDER).toBe(MIXED_KEY);
    } finally {
        upstream.closeAllConnections();
        await new Promise(resolve => upstream.close(resolve));
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
