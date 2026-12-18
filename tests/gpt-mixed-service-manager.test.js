import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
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

afterEach(async () => {
    await (await import('../src/utils/provider-strategy.js')).flushSystemPromptPersistence();
    clearTimeout(manager?.saveTimer);
    manager?.pendingSaves?.clear();
    jest.clearAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
});

test('reserving a Codex slot counts no success until completion and then counts exactly once', async () => {
    config.GPT_MIXED_ROUTING_ENABLED = false;
    const active = manager.providerStatus[MIXED_CODEX][0].config;
    const initial = active.usageCount;
    const store = {};
    await requestContext.run(store, async () => {
        try {
            const result = await getApiServiceWithFallback(config, 'gpt-6-luna', { acquireSlot: true });
            expect(result.actualProviderType).toBe(MIXED_CODEX);
            expect(active.usageCount).toBe(initial);
            manager.markProviderRequestSucceeded(MIXED_CODEX, result.serviceConfig);
            expect(active.usageCount).toBe(initial + 1);
        } finally {
            await closeProviderLeaseScope(store);
        }
    });
    expect(manager.coordination.release).toHaveBeenCalledTimes(1);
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

test.each(['PROVIDER_CONCURRENCY_EXHAUSTED', 'PROVIDER_RPM_LIMIT_EXCEEDED'])('Luna retains capacity 429 without official Key fallback (%s)', async code => {
    await requestContext.run({}, async () => {
        const requested = 'gpt-6-luna';
        manager.providerStatus[MIXED_KEY][0].config.supportedModels = [requested];
        manager.providerStatus[MIXED_CODEX][0].config.lunaConcurrencyLimit = 1;
        const full = Object.assign(new Error('synthetic group full'), { status: 429, code });
        jest.spyOn(manager, 'acquireSlotWithFallback').mockRejectedValue(full);
        manager.coordination.acquire.mockImplementation(async candidates => {
            if (candidates[0].providerType === MIXED_CODEX) throw full;
            return { ...candidates[0], leaseId: 'synthetic-key-lease' };
        });
        prepareMixedRequest(config, requested, {}, '/v1/responses');
        await expect(getApiServiceWithFallback(config, requested, { acquireSlot: true })).rejects.toBe(full);
        expect(manager.acquireSlotWithFallback).toHaveBeenCalledTimes(1);
        expect(manager.coordination.acquire).not.toHaveBeenCalled();
        expect(getServiceAdapter).not.toHaveBeenCalled();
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
    Object.assign(manager.providerStatus[MIXED_KEY][0].config, { OPENAI_BASE_URL: `http://127.0.0.1:${upstream.address().port}/v1`, OPENAI_API_KEY: 'fixture' });
    getServiceAdapter.mockImplementationOnce(cfg => new OpenAIResponsesApiService(cfg));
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


const chatSchema = {
    type: 'object', properties: { requiredField: { type: 'string' } },
    required: ['requiredField'], additionalProperties: false
};
const legacyChatSettings = {
    CODEX_CHAT_SCHEMA_STRICT_ENABLED: false,
    CODEX_CHAT_SCHEMA_PHASE_ENABLED: false,
    CODEX_CHAT_SCHEMA_KEY_HASHES: [],
    CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES: []
};
const chatCases = [
    { name: 'strict true accepts valid JSON with schema mismatch', strict: true },
    { name: 'strict false preserves schema and final phase', strict: false },
    { name: 'strict omitted preserves schema and absence', strict: undefined },
    { name: 'legacy switches cannot disable strict or phases', strict: true, settings: legacyChatSettings },
    { name: 'legacy switches cannot disable non-strict schema', strict: false, settings: legacyChatSettings },
    { name: 'legacy switches cannot change omitted strict', strict: undefined, settings: legacyChatSettings },
    { name: 'plain text delivers only explicit final phase', plain: true, finalText: 'synthetic final text' },
    { name: 'legacy switches cannot change plain text phases', plain: true, finalText: 'synthetic final text', settings: legacyChatSettings },
    { name: 'null output cannot trigger replay', strict:true, invalidOutput: [null], status:502 },
    { name: 'null text part cannot trigger replay', strict:true,
      invalidOutput:[{type:'message',role:'assistant',content:[null]}], status:502 },
    { name: 'completed with truncation is not a complete JSON answer', strict:true, truncated:true, status:502 },
    { name: 'strict true rejects malformed JSON without replay', strict: true, finalText: '{"answer":', status: 502 },
    { name: 'legacy switches cannot allow malformed JSON', strict: true, finalText: '{"answer":', status: 502, settings: legacyChatSettings }
];

test.each(['mixed fallback', 'direct Key'].flatMap(route => chatCases.map(testCase => [route, testCase.name, testCase])))(
    'HTTP Chat %s: %s', async (route, _name, testCase) => {
    Object.assign(config, testCase.settings);
    if (route === 'direct Key') {
        config.MODEL_PROVIDER = MIXED_KEY;
        config.GPT_MIXED_ROUTING_ENABLED = false;
    } else {
        manager.providerStatus[MIXED_CODEX][0].config.isDisabled = true;
    }
    const finalText = testCase.finalText ?? '{"answer":true}';
    const output = [
        {id:'c', type:'message', role:'assistant', phase:'commentary', content:[{type:'output_text', text:'synthetic preface'}]},
        {id:'f', type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:finalText}]}
    ];
    const wires = [];
    const mixedStates = [];
    const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        wires.push({ path: req.url, body });
        res.writeHead(200, {'content-type':'application/json'});
        res.end(JSON.stringify({object:'response', id:'synthetic', status:'completed', model,
            ...(testCase.truncated ? {incomplete_details:{reason:'max_output_tokens'}} : {}),
            output: testCase.invalidOutput ?? output, usage:{input_tokens:10, output_tokens:5, total_tokens:15}}));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    Object.assign(manager.providerStatus[MIXED_KEY][0].config, {
        OPENAI_BASE_URL:`http://127.0.0.1:${upstream.address().port}/v1`, OPENAI_API_KEY:'fixture'
    });
    getServiceAdapter.mockImplementationOnce(cfg => new OpenAIResponsesApiService(cfg));
    const server = http.createServer((req, res) => requestContext.run({}, async () => {
        try {
            mixedStates.push(requestContext.get('gptMixedState'));
            await handleAPIRequests(req.method, req.url, req, res, {...config}, null, manager, null);
        } catch (error) {
            res.writeHead(500);
            res.end(error.message);
        } finally {
            mixedStates.push(requestContext.get('gptMixedState'));
            await closeProviderLeaseScope(requestContext.getStore());
        }
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const jsonSchema = {name:'answer', schema:chatSchema,
            ...(testCase.strict === undefined ? {} : {strict:testCase.strict})};
        const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
            method:'POST', headers:{'content-type':'application/json'},
            body:JSON.stringify({model, stream:false, messages:[{role:'user', content:'synthetic'}],
                ...(testCase.plain ? {} : {response_format:{type:'json_schema', json_schema:jsonSchema}})})
        });
        const result = await response.json();
        // Verify real dispatch and one upstream request even on delivery errors.
        expect(wires).toHaveLength(1);
        expect(wires[0].path).toBe('/v1/responses');
        expect(wires[0].body.model).toBe(model);
        expect(getServiceAdapter.mock.calls.at(-1)[0].MODEL_PROVIDER).toBe(MIXED_KEY);
        if (route === 'direct Key') expect(mixedStates).toEqual([undefined, undefined]);
        else expect(mixedStates[1]?.selection?.providerType).toBe(MIXED_KEY);
        if (!testCase.plain) {
            expect(wires[0].body.text?.format).toEqual({type:'json_schema', ...jsonSchema});
            expect(Object.hasOwn(wires[0].body.text.format, 'strict')).toBe(testCase.strict !== undefined);
        }
        expect(response.status).toBe(testCase.status ?? 200);
        if (testCase.status === 502) {
            expect(result.error).toMatchObject({code:'invalid_structured_output'});
            expect(result.choices).toBeUndefined();
        } else {
            expect(result.choices[0].message.content).toBe(finalText);
            expect(result.usage).toMatchObject({prompt_tokens:10, completion_tokens:5, total_tokens:15});
        }
    } finally {
        upstream.closeAllConnections();
        server.closeAllConnections();
        await Promise.all([
            new Promise(resolve => upstream.close(resolve)),
            new Promise(resolve => server.close(resolve))
        ]);
    }
});

test.each(['pool','fixed','restricted'])('Key concurrency is acquired before %s routing and held across channels',async routingMode=>{
    config.potluckKeyData={id:'cross-channel-'+routingMode,routingMode:'pool',concurrencyLimit:1,queueLimit:0,queueTimeoutMs:60000};
    const firstStore={};
    try {
        await requestContext.run(firstStore,async()=>{
            prepareMixedRequest(config,model,{},'/v1/responses');
            await getApiServiceWithFallback({...config},model,{acquireSlot:true});
        });
        const calls=manager.coordination.acquire.mock.calls.length;
        await requestContext.run({},async()=>{
            const second={...config,MODEL_PROVIDER:MIXED_KEY,potluckKeyData:{...config.potluckKeyData,routingMode}};
            prepareMixedRequest(second,model,{},'/v1/responses');
            await expect(getApiServiceWithFallback(second,model,{acquireSlot:true})).rejects.toMatchObject({status:429,code:'POTLUCK_KEY_CONCURRENCY_LIMIT'});
        });
        expect(manager.coordination.acquire).toHaveBeenCalledTimes(calls);
    } finally {await closeProviderLeaseScope(firstStore);}
});

test.each([0,1])('expired budget permits immediate Key admission with limit %s',async limit=>{
    config.potluckKeyData={id:'expired-key-'+limit,routingMode:'pool',concurrencyLimit:limit,queueLimit:0,queueTimeoutMs:20};
    const store={providerQueueDeadlineAt:Date.now()-100};
    await requestContext.run(store,async()=>{
        const deadline=store.providerQueueDeadlineAt;
        await getApiServiceWithFallback(config,model,{acquireSlot:true});
        expect(store.providerQueueDeadlineAt).toBe(deadline);
        await closeProviderLeaseScope(store);
    });
});

test.each([true, false])('expired credential retry cannot select or construct another adapter (mixed=%s)', async mixed => {
    config.GPT_MIXED_ROUTING_ENABLED = mixed;
    config.potluckKeyData.queueTimeoutMs = 60000;
    const store = {};
    await requestContext.run(store, async () => {
        prepareMixedRequest(config, model, {}, '/v1/responses');
        await getApiServiceWithFallback(config, model, { acquireSlot: true });
        const acquired = manager.coordination.acquire.mock.calls.length;
        const adapters = getServiceAdapter.mock.calls.length;
        store.providerQueueDeadlineAt = Date.now() - 1;
        const deadline = store.providerQueueDeadlineAt;
        await expect(getApiServiceWithFallback(config, model, {
            acquireSlot: true, excludeProviderUuids: ['same-id'], retryableProviderUuids: ['same-id'],
            allowExcludedProviderFallback: true, allowExpiredImmediateSelection: true
        })).rejects.toMatchObject({ status: 429, providerQueueOutcome: 'timeout' });
        expect(store.providerQueueDeadlineAt).toBe(deadline);
        expect(manager.coordination.acquire).toHaveBeenCalledTimes(acquired);
        expect(getServiceAdapter).toHaveBeenCalledTimes(adapters);
        await closeProviderLeaseScope(store);
    });
});

test('luna provider timeout traverses service fallback without selecting official Key',async()=>{
    config.providerFallbackChain={'openai-codex-oauth':['openaiResponses-custom']};
    manager.coordination.acquireWeighted=jest.fn(async()=>{throw Object.assign(new Error('queue timeout'),{
        status:429,statusCode:429,code:'PROVIDER_CONCURRENCY_EXHAUSTED',terminalProviderQueue:true,providerQueueOutcome:'timeout'
    });});
    const store={};
    await requestContext.run(store,async()=>{
        const luna='gpt-6-luna';
        prepareMixedRequest(config,luna,{},'/v1/responses');
        await expect(getApiServiceWithFallback(config,luna,{acquireSlot:true})).rejects.toMatchObject({status:429,code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
        expect(manager.coordination.acquireWeighted).toHaveBeenCalled();
        expect(getServiceAdapter).not.toHaveBeenCalled();
        expect(manager.coordination.acquire).not.toHaveBeenCalled();
        await closeProviderLeaseScope(store);
    });
});

test('real HTTP requests share one Key limit across Codex and official channels',async()=>{
    const key={id:'http-cross-channel-fixture',routingMode:'pool',concurrencyLimit:1,queueLimit:0};
    const stores=[];
    const server=http.createServer((req,res)=>requestContext.run({},async()=>{
        const store=requestContext.getStore();stores.push(store);
        const current={...config,potluckKeyData:key,MODEL_PROVIDER:req.url==='/codex'?MIXED_CODEX:MIXED_KEY};
        try {
            prepareMixedRequest(current,model,{},'/v1/responses');
            await getApiServiceWithFallback(current,model,{acquireSlot:true});
            res.writeHead(200,{'Content-Type':'text/plain'});res.flushHeaders();
        } catch(error) {res.writeHead(error.status||500);res.end(error.code);await closeProviderLeaseScope(store);}
    }));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
        const root=`http://127.0.0.1:${server.address().port}`;
        const first=await fetch(root+'/codex');expect(first.status).toBe(200);
        const second=await fetch(root+'/official');expect(second.status).toBe(429);
        expect(await second.text()).toBe('POTLUCK_KEY_CONCURRENCY_LIMIT');
        await first.body.cancel();
    } finally {
        await Promise.all(stores.map(store=>closeProviderLeaseScope(store)));
        server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    }
});

(process.env.RPM_TEST_REDIS_PORT?test:test.skip)('real Redis luna queue timeout releases Key through complete service fallback',async()=>{
    const redis=new RedisRespClient({port:Number(process.env.RPM_TEST_REDIS_PORT)});
    const coordinator=new RedisLeaseCoordinator({redis,epoch:'service-timeout-'+Date.now(),workerId:'service-test'});
    let hold;
    const store={};
    try {
        await coordinator.synchronize();manager.coordination=coordinator;
        manager.providerStatus[MIXED_CODEX][0].config.concurrencyLimit=1;
        manager.providerStatus[MIXED_KEY][0].config.supportedModels=['gpt-6-luna'];
        config.potluckKeyData={id:'real-timeout-key',routingMode:'pool',concurrencyLimit:1,queueTimeoutMs:100};
        config.providerFallbackChain={[MIXED_CODEX]:[MIXED_KEY]};
        hold=await coordinator.acquire([{providerType:MIXED_CODEX,uuid:'same-id',concurrencyLimit:1}]);
        await requestContext.run(store,async()=>{
            prepareMixedRequest(config,'gpt-6-luna',{},'/v1/responses');
            await expect(getApiServiceWithFallback(config,'gpt-6-luna',{acquireSlot:true})).rejects.toMatchObject({status:429,code:'PROVIDER_CONCURRENCY_EXHAUSTED'});
            expect(getServiceAdapter).not.toHaveBeenCalled();
            expect(store.potluckKeyConcurrencyLease).toBeNull();
            expect((await coordinator.providerQueueSnapshot()).total).toBe(0);
            const lease=await coordinator.acquirePotluckKeyLease('real-timeout-key',{maxConcurrency:1});
            expect(lease.acquired).toBe(true);await lease.release();
        });
    } finally {
        await closeProviderLeaseScope(store);
        if(hold)await coordinator.release(hold.leaseId);
        coordinator.providerQueue?.close();for(const timer of coordinator.renewTimers.values())clearInterval(timer);
        const keys=await redis.command(['KEYS',coordinator.namespace+':*']);if(keys.length)await redis.command(['DEL',...keys]);
        await redis.close();
    }
});
