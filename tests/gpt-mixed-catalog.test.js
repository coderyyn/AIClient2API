import http from 'node:http';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import { captureOfficialDirectEntry } from '../src/services/openai-official-direct.js';
import { prepareMixedRequest, selectMixedRoute, validateMixedSend, MIXED_CODEX, MIXED_KEY } from '../src/services/gpt-mixed-routing.js';
import { prepareMixedCatalogCandidates, allowsMixedCatalogModel } from '../src/services/gpt-mixed-catalog.js';
import { getExactTextRoutingPrice } from '../src/plugins/api-potluck/cost-estimator.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';

jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [], invalidateServiceAdapter: jest.fn() }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: c => c, configureAxiosProxy: c => c,
    getRequiredProxyConfigForProvider: () => null, getProxyConfigForProvider: () => null,
    isProxyEnabledForProvider: () => false, isTLSSidecarEnabledForProvider: () => false
}));
let server, oldAdapter, hits, models, failCatalog, failSend, onSend, onCatalog, managers, serial = 0;
const makeProvider = (uuid, extra = {}) => ({ uuid, OPENAI_API_KEY: `synthetic-${serial}-${uuid}`,
    OPENAI_BASE_URL: 'https://api.openai.com/v1', supportedModels: ['gpt-5.4'], isHealthy: true, ...extra });
function setup(keys = [makeProvider('key')], oauth = []) {
    const config = { MODEL_PROVIDER: MIXED_CODEX, GPT_MIXED_ROUTING_ENABLED: true, potluckApiKey: 'synthetic-caller',
        potluckKeyData: { id: 'synthetic-caller-id', enabled: true, routingMode: 'pool' } };
    const coordination = { getOpenAIQuotaState: jest.fn(async () => null), compareOpenAIQuotaState: jest.fn(async () => true), getMixedResponseBinding: jest.fn(async () => null), setMixedResponseBinding: jest.fn(async () => {}),
        acquire: jest.fn(async cs => ({ providerType: cs[0].providerType, uuid: cs[0].uuid, leaseId: `lease-${serial}` })), release: jest.fn(async () => {}) };
    const manager = new ProviderPoolManager({ [MIXED_KEY]: keys, [MIXED_CODEX]: oauth }, { globalConfig: config, coordination,
        persistenceEnabled: false, logLevel: 'error' });
    manager._hydrateCodexPoolSnapshot = async () => {};
    manager.filterCodex62UltrafastProviders = async (_type, providers) => providers;
    manager._filterCodexProvidersByTokenQuota = (_type, providers) => providers;
    managers.push(manager);
    return { config, manager, coordination };
}
function authenticated(config, authorized = () => true) {
    captureOfficialDirectEntry(config, { normalizedPath: '/v1/responses' }, authorized);
}
beforeEach(async () => {
    serial++; managers = []; hits = []; models = ['gpt-6.3-astra', 'gpt-6.1-sol']; failCatalog = false; failSend = false; onSend = null; onCatalog = null;
    server = http.createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : null;
        hits.push({ path: req.url, authorization: req.headers.authorization, body });
        if (req.url === '/v1/models') {
            if (onCatalog) await onCatalog();
            res.writeHead(failCatalog ? 503 : 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
        } else {
            if (onSend) await onSend();
            if (body.stream && !failSend) {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.end(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'OK' })}\n\ndata: ${JSON.stringify({ type: 'response.completed', response: {
                    id: 'resp_synthetic_stream', status: 'completed', model: body.model, service_tier: body.service_tier || 'default', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 }
                } })}\n\n`);
                return;
            }
            res.writeHead(Number.isInteger(failSend) ? failSend : failSend ? 503 : 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(failSend ? { error: { code: 'server_error' } } : { id: 'resp_synthetic', status: 'completed',
                model: body.model, service_tier: body.service_tier || 'default', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
                usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } }));
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    oldAdapter = axios.defaults.adapter; const transport = axios.getAdapter('http');
    axios.defaults.adapter = config => {
        const full = new URL(config.url, config.baseURL ? `${config.baseURL.replace(/\/$/, '')}/` : undefined);
        if (full.origin !== 'https://api.openai.com') throw new Error('Only the synthetic official origin is allowed');
        return transport({ ...config, baseURL: undefined, url: `http://127.0.0.1:${server.address().port}${full.pathname}`, proxy: false });
    };
});
afterEach(async () => {
    axios.defaults.adapter = oldAdapter; jest.restoreAllMocks();
    for (const m of managers) { clearTimeout(m.saveTimer); clearTimeout(m.stateEventTimer); }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
});

test.each(['gpt-6.3-astra', 'gpt-6.3-astra-fast'])('native adapter sends dynamically qualified %s only after a per-account raw catalog', async model => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config); prepareMixedRequest(config, model, {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, model);
    expect(picked.selection.providerType).toBe(MIXED_KEY);
    expect(manager._findProvider(MIXED_KEY, 'key').config.supportedModels).toEqual(['gpt-5.4']);
    const serviceConfig = { ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY, REQUEST_MAX_RETRIES: 0 };
    const service = new OpenAIResponsesApiService(serviceConfig);
    const body = { model, input: 'synthetic' };
    await expect(service.callApi('/responses', body)).resolves.toMatchObject({ status: 'completed', model: 'gpt-6.3-astra' });
    expect(hits.map(hit => hit.path)).toEqual(['/v1/models', '/responses']);
    expect(hits[1].body.model).toBe('gpt-6.3-astra');
    expect(hits[1].body.service_tier).toBe(model.endsWith('-fast') ? 'priority' : undefined);
    expect(getRequestAttempts(body)[0]).toMatchObject({ plannedModel: model, outboundModel: 'gpt-6.3-astra', status: 'success' });
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('base model with explicit priority requires the reviewed speed multiplier and sends priority', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config); prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra', { serviceTier: 'priority' });
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY });
    await service.callApi('/responses', { model: 'gpt-6.3-astra', input: 'synthetic', service_tier: 'priority' });
    expect(hits.at(-1).body.service_tier).toBe('priority');
    expect(getExactTextRoutingPrice('gpt-6.3-astra', 'priority').multiplier).toBe(2);
    await closeProviderLeaseScope(requestContext.getStore());
}));

test.each(['gpt-6-luna', 'gpt-5.3-codex-spark', 'gpt-5.1', 'gpt-5', 'gpt-image-2', 'gpt-unpriced-future', 'gpt-6.3-astra-ultrafast'])('%s never acquires dynamic paid eligibility', async model => requestContext.run({}, async () => {
    models.push(model); const { config, manager } = setup(); authenticated(config);
    const options = await prepareMixedCatalogCandidates(manager, config, model, 'default');
    expect(allowsMixedCatalogModel(MIXED_KEY, manager._findProvider(MIXED_KEY, 'key').config, model, options)).toBe(false);
    expect(hits).toHaveLength(0);
}));

test.each([['original', ['gpt-6.3-astra-fast']], ['base', ['gpt-6.3-astra']]])('explicit %s deny wins over static allow and directory', async (_label, denied) => requestContext.run({}, async () => {
    const { config, manager } = setup([makeProvider('key', { supportedModels: ['gpt-6.3-astra-fast'], notSupportedModels: denied })]);
    authenticated(config); prepareMixedRequest(config, 'gpt-6.3-astra-fast', {}, '/v1/responses');
    await expect(selectMixedRoute(manager, config, 'gpt-6.3-astra-fast')).rejects.toBeDefined();
    expect(hits).toHaveLength(0);
}));

test('catalog failures fail closed, and two credentials never share granted IDs', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config); failCatalog = true;
    prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses');
    await expect(selectMixedRoute(manager, config, 'gpt-6.3-astra')).rejects.toBeDefined();
    failCatalog = false;
    const other = setup([makeProvider('other')]); authenticated(other.config); models = ['gpt-5.4'];
    prepareMixedRequest(other.config, 'gpt-6.3-astra', {}, '/v1/responses');
    await expect(selectMixedRoute(other.manager, other.config, 'gpt-6.3-astra')).rejects.toBeDefined();
    expect(hits.filter(hit => hit.path === '/v1/models')).toHaveLength(2);
}));

test('directory query is deferred until Codex capacity fails; terminal queue failure never queries it', async () => requestContext.run({}, async () => {
    const { config, manager, coordination } = setup(undefined, [{ uuid: 'oauth', isHealthy: true }]);
    authenticated(config); prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra'); expect(picked.selection.providerType).toBe(MIXED_CODEX); expect(hits).toHaveLength(0);
    await closeProviderLeaseScope(requestContext.getStore()); delete requestContext.getStore().providerLeaseScope; requestContext.set('gptMixedState', null);
    coordination.acquire.mockRejectedValueOnce(Object.assign(new Error('queue deadline'), { status: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED', terminalProviderQueue: true }));
    await expect(selectMixedRoute(manager, config, 'gpt-6.3-astra')).rejects.toMatchObject({ terminalProviderQueue: true });
    expect(hits).toHaveLength(0);
}));

test.each(['credential', 'deny', 'business-key', 'expired', 'proxy'])('send-time %s change sends no generation request', async reason => requestContext.run({}, async () => {
    const { config, manager } = setup(); let allowed = true; authenticated(config, () => allowed);
    prepareMixedRequest(config, 'gpt-6.3-astra-fast', {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra-fast');
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY });
    const live = manager._findProvider(MIXED_KEY, 'key').config;
    if (reason === 'credential') live.OPENAI_API_KEY = 'synthetic-replacement';
    if (reason === 'deny') live.notSupportedModels = ['gpt-6.3-astra'];
    if (reason === 'business-key') allowed = false;
    if (reason === 'proxy') live.PROXY_ID = 'removed-synthetic-proxy';
    if (reason === 'expired') requestContext.get('gptMixedState').catalog.expires = Date.now() - 1;
    await expect(service.callApi('/responses', { model: 'gpt-6.3-astra-fast', input: 'synthetic' })).rejects.toBeDefined();
    expect(hits.map(hit => hit.path)).toEqual(['/v1/models']);
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('revocation during adapter internal retry prevents a second native send', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); let allowed = true; authenticated(config, () => allowed); failSend = true; onSend = () => { allowed = false; };
    prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses'); const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra');
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY, REQUEST_MAX_RETRIES: 1, REQUEST_BASE_DELAY: 1 });
    await expect(service.callApi('/responses', { model: 'gpt-6.3-astra', input: 'synthetic' })).rejects.toBeDefined();
    expect(hits.filter(hit => hit.path === '/responses')).toHaveLength(1);
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('both pool filters honor the capability while explicit direct/fixed/restricted and non-native paths gain none', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config);
    const options = await prepareMixedCatalogCandidates(manager, config, 'gpt-6.3-astra', 'default');
    expect((await manager._getHealthyProvidersForType(MIXED_KEY, 'gpt-6.3-astra', options)).map(p => p.uuid)).toEqual(['key']);
    expect((await manager.selectProvider(MIXED_KEY, 'gpt-6.3-astra', { ...options, skipUsageCount: true })).uuid).toBe('key');
    for (const routingMode of ['fixed', 'restricted']) {
        config.potluckKeyData.routingMode = routingMode; prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses');
        expect(await selectMixedRoute(manager, config, 'gpt-6.3-astra')).toBeNull();
    }
    expect(hits).toHaveLength(1);
}));

test('native streaming Fast sends the base model and preserves priority audit and output', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config); prepareMixedRequest(config, 'gpt-6.3-astra-fast', {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra-fast');
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY });
    const body = { model: 'gpt-6.3-astra-fast', input: 'synthetic' }, output = [];
    for await (const event of service.streamApi('/responses', body)) output.push(event);
    expect(output.map(event => event.type)).toEqual(['response.output_text.delta', 'response.completed']);
    expect(hits.at(-1).body).toMatchObject({ model: 'gpt-6.3-astra', service_tier: 'priority', stream: true });
    expect(getRequestAttempts(body)[0]).toMatchObject({ status: 'success', serviceTier: 'priority', stream: true });
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('a valid quota trial can send while its own CAS marks the credential attempting', async () => requestContext.run({}, async () => {
    const waiting = { phase: 'waiting', version: 'synthetic-wait', recoveryAt: Date.now() - 1000, updatedAt: new Date().toISOString() };
    const { config, manager, coordination } = setup([makeProvider('key', { openaiQuotaRecovery: waiting })]);
    let quota = waiting;
    coordination.getOpenAIQuotaState = async () => quota;
    coordination.compareOpenAIQuotaState = async (_uuid, version, next) => { if ((quota?.version || null) !== version) return false; quota = next; return true; };
    authenticated(config); prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses');
    const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra');
    requestContext.getStore().providerLeaseScope.keyRef = 'synthetic-business-key';
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY });
    await expect(service.callApi('/responses', { model: 'gpt-6.3-astra', input: 'synthetic' })).resolves.toMatchObject({ status: 'completed' });
    expect(quota.phase).toBe('normal'); expect(hits.filter(hit => hit.path === '/responses')).toHaveLength(1);
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('the final synchronous send guard prevents revocation by a capture hook after async gates', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); let allowed = true; authenticated(config, () => allowed);
    prepareMixedRequest(config, 'gpt-6.3-astra', {}, '/v1/responses'); const picked = await selectMixedRoute(manager, config, 'gpt-6.3-astra');
    const service = new OpenAIResponsesApiService({ ...config, ...picked.provider, MODEL_PROVIDER: MIXED_KEY });
    requestContext.set('ioCapture', { attempt: () => { allowed = false; return { output: {} }; } });
    await expect(service.callApi('/responses', { model: 'gpt-6.3-astra', input: 'synthetic' })).rejects.toMatchObject({ code: 'PROVIDER_POLICY_CHANGED' });
    expect(hits.map(hit => hit.path)).toEqual(['/v1/models']);
    await closeProviderLeaseScope(requestContext.getStore());
}));

test('short TTL expiration re-queries the original credential and does not retain removed grants', async () => requestContext.run({}, async () => {
    const { config, manager } = setup(); authenticated(config);
    const first = await prepareMixedCatalogCandidates(manager, config, 'gpt-6.3-astra', 'default');
    const provider = manager._findProvider(MIXED_KEY, 'key').config;
    expect(allowsMixedCatalogModel(MIXED_KEY, provider, 'gpt-6.3-astra', first)).toBe(true);
    const realNow = Date.now, offset = realNow() + 6000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => offset);
    try {
        models = ['gpt-5.4'];
        const second = await prepareMixedCatalogCandidates(manager, config, 'gpt-6.3-astra', 'default');
        expect(allowsMixedCatalogModel(MIXED_KEY, provider, 'gpt-6.3-astra', second)).toBe(false);
        expect(hits.filter(hit => hit.path === '/v1/models')).toHaveLength(2);
    } finally { clock.mockRestore(); }
}));

test('concurrent lookups coalesce for one effective credential and never exceed four directory requests in flight', async () => {
    const { config, manager } = setup();
    const results = await Promise.all(Array.from({ length: 12 }, () => requestContext.run({}, async () => {
        authenticated(config);
        const options = await prepareMixedCatalogCandidates(manager, config, 'gpt-6.3-astra', 'default');
        return allowsMixedCatalogModel(MIXED_KEY, manager._findProvider(MIXED_KEY, 'key').config, 'gpt-6.3-astra', options);
    })));
    expect(results.every(Boolean)).toBe(true); expect(hits).toHaveLength(1);
    const many = setup(Array.from({ length: 12 }, (_, index) => makeProvider(`parallel-${index}`)));
    let active = 0, peak = 0;
    onCatalog = async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; };
    await requestContext.run({}, async () => {
        authenticated(many.config);
        const options = await prepareMixedCatalogCandidates(many.manager, many.config, 'gpt-6.3-astra', 'default');
        expect(many.manager.providerStatus[MIXED_KEY].every(item => allowsMixedCatalogModel(MIXED_KEY, item.config, 'gpt-6.3-astra', options))).toBe(true);
    });
    expect(peak).toBeGreaterThan(1); expect(peak).toBeLessThanOrEqual(4); expect(hits).toHaveLength(13);
});

test('revocation during directory transport preparation prevents even the raw model-list request', async () => requestContext.run({}, async () => {
    const {config, manager} = setup(); let checks = 0;
    authenticated(config, () => ++checks < 3);
    const options = await prepareMixedCatalogCandidates(manager, config, 'gpt-6.3-astra', 'default');
    expect(allowsMixedCatalogModel(MIXED_KEY, manager._findProvider(MIXED_KEY, 'key').config, 'gpt-6.3-astra', options)).toBe(false);
    expect(hits).toHaveLength(0);
}));

import { REQUEST_ABORT_SIGNAL } from '../src/runtime/request-abort.js';
test.each([false, true].flatMap(stream=>[429,503].map(status=>[stream,status])))(
    'new official catalog permission sends only once for stream=%s HTTP %i, even with a second healthy key',async(stream,status)=>requestContext.run({},async()=>{
        const {config,manager}=setup([makeProvider('first'),makeProvider('second')]);authenticated(config);
        failSend=status;
        prepareMixedRequest(config,'gpt-6.3-astra',{},'/v1/responses');
        const picked=await selectMixedRoute(manager,config,'gpt-6.3-astra');
        const service=new OpenAIResponsesApiService({...config,...picked.provider,MODEL_PROVIDER:MIXED_KEY,
            REQUEST_MAX_RETRIES:1,REQUEST_BASE_DELAY:2});
        const body={model:'gpt-6.3-astra',input:'synthetic'};
        const invoke=async()=>{if(stream){for await (const _ of service.streamApi('/responses',body)){}}
            else await service.callApi('/responses',body);};
        try {
            const error=await invoke().then(()=>null,e=>e);
            expect(hits.filter(hit=>hit.path==='/responses')).toHaveLength(1);
            expect(error).toMatchObject({skipRetry:true,shouldSwitchCredential:false});
        } finally {await closeProviderLeaseScope(requestContext.getStore());}
}));
test.each([false,true])('cancellation reaches the native wire and cannot replay a paid request (stream=%s)',async stream=>requestContext.run({},async()=>{
    const controller=new AbortController();const {config,manager}=setup();authenticated(config);
    prepareMixedRequest(config,'gpt-6.3-astra',{},'/v1/responses');
    const picked=await selectMixedRoute(manager,config,'gpt-6.3-astra');
    const service=new OpenAIResponsesApiService({...config,...picked.provider,MODEL_PROVIDER:MIXED_KEY,REQUEST_MAX_RETRIES:1,REQUEST_BASE_DELAY:2});
    const body={model:'gpt-6.3-astra',input:'synthetic'};
    Object.defineProperty(body,REQUEST_ABORT_SIGNAL,{value:controller.signal,enumerable:false});
    let sent=0,wire;
    service.axiosInstance.request=jest.fn(async args=>{
        wire=args;sent++;controller.abort();
        throw Object.assign(new Error('synthetic cancelled'),{response:{status:503,data:{error:{code:'server_error'}}}});
    });
    const invoke=async()=>{if(stream){for await (const _ of service.streamApi('/responses',body)){}}
        else await service.callApi('/responses',body);};
    try {
        const error=await invoke().then(()=>null,e=>e);
        expect(sent).toBe(1);expect(wire.signal.aborted).toBe(true);expect(error).toMatchObject({skipRetry:true,code:'REQUEST_ABORTED'});
    }finally{await closeProviderLeaseScope(requestContext.getStore());}
}));

test.each([
    {input:[{type:'function_call_output',call_id:'mock',output:'done'}]},
    {input:[{role:'user',content:[{type:'input_image',image_url:'synthetic'}]}]},
    {messages:[{role:'tool',tool_call_id:'x',content:'done'}]},
    {messages:[{role:'user',content:[{type:'image_url',image_url:{url:'synthetic'}}]}]},
    {tools:[{type:'function',name:'toy'}]},
    {input:[{type:'input_file',file_id:'x'}]},
    {input:'text',functions:[{name:'toy'}]}
])('catalog never qualifies tool or multimodal input %#',async body=>requestContext.run({},async()=>{
    const {config,manager}=setup();authenticated(config);
    prepareMixedRequest(config,'gpt-6.3-astra',body,'/v1/responses');
    try{
        await expect(selectMixedRoute(manager,config,'gpt-6.3-astra')).rejects.toBeDefined();
        expect(hits).toHaveLength(0);
    }finally{await closeProviderLeaseScope(requestContext.getStore());}
}));
test.each(['directory','acquire','send'])('queue deadline expires during %s: zero paid requests',async phase=>requestContext.run({},async()=>{
    const {config,manager}=setup();authenticated(config);
    const start=Date.now();let time=start;
    const timer=jest.spyOn(Date,'now').mockImplementation(()=>time);
    requestContext.set('providerQueueDeadlineAt',start+200);
    prepareMixedRequest(config,'gpt-6.3-astra',{input:'synthetic'},'/v1/responses');
    if(phase==='directory')onCatalog=()=>{time+=201};
    if(phase==='acquire')manager.coordination.acquire.mockImplementation(async candidates=>{
        time+=201;return {providerType:MIXED_KEY,uuid:candidates[0].uuid,leaseId:'delayed-lease'};
    });
    try{
        const pick=selectMixedRoute(manager,config,'gpt-6.3-astra');
        if(phase!=='send'){
            await expect(pick).rejects.toMatchObject({terminalProviderQueue:true,skipRetry:true});
            if(phase==='acquire')expect(manager.coordination.release).toHaveBeenCalledWith('delayed-lease');
        }else{
            const selection=await pick;time+=201;
            const service=new OpenAIResponsesApiService({...config,...selection.provider,MODEL_PROVIDER:MIXED_KEY});
            await expect(service.callApi('/responses',{model:'gpt-6.3-astra',input:'synthetic'})).rejects.toMatchObject({terminalProviderQueue:true});
        }
        expect(hits.filter(x=>x.body)).toHaveLength(0);
    }finally{timer.mockRestore();await closeProviderLeaseScope(requestContext.getStore());}
}));
test('late conversion adding an image cannot spend a text-only grant',async()=>requestContext.run({},async()=>{
    const {config,manager}=setup();authenticated(config);
    prepareMixedRequest(config,'gpt-6.3-astra',{input:'synthetic'},'/v1/responses');
    try {
        const picked=await selectMixedRoute(manager,config,'gpt-6.3-astra');
        const service=new OpenAIResponsesApiService({...config,...picked.provider,MODEL_PROVIDER:MIXED_KEY});
        await expect(service.callApi('/responses',{model:'gpt-6.3-astra',input:[{type:'input_image',image_url:'synthetic'}]}))
            .rejects.toMatchObject({skipRetry:true});
        expect(hits.filter(h=>h.body)).toHaveLength(0);
    }finally{await closeProviderLeaseScope(requestContext.getStore());}
}));
test('explicit unavailable quota blocks catalog discovery and selection',async()=>requestContext.run({},async()=>{
    const {config,manager}=setup([makeProvider('off',{quotaAvailable:false})]);authenticated(config);
    prepareMixedRequest(config,'gpt-6.3-astra',{input:'synthetic'},'/v1/responses');
    try{
        await expect(selectMixedRoute(manager,config,'gpt-6.3-astra')).rejects.toBeDefined();
        expect(hits).toHaveLength(0);
    }finally{await closeProviderLeaseScope(requestContext.getStore());}
}));

test.each([false,true])('a quota settlement fault cannot reopen a timed out paid send (stream=%s)', async stream => requestContext.run({}, async () => {
    const model = 'gpt-6.3-astra';
    const waiting = { phase:'waiting', version:'synthetic-trial', recoveryAt: Date.now()-500, updatedAt: new Date().toISOString() };
    const { config, manager, coordination } = setup([makeProvider('first',{openaiQuotaRecovery:waiting}),makeProvider('second')]);
    let quota = waiting, writes=0;
    coordination.getOpenAIQuotaState = async uuid => String(uuid).startsWith('first') ? quota : null;
    coordination.compareOpenAIQuotaState = async (_uuid,version,next) => {
        writes++;
        if (writes===2) throw Object.assign(new Error('synthetic lost acknowledgement'), {
            status:503,code:'COORDINATION_UNAVAILABLE',shouldSwitchCredential:true
        });
        if (quota.version!==version) return false;
        quota=next;return true;
    };
    authenticated(config);prepareMixedRequest(config,model,{},'/v1/responses');
    const picked = await selectMixedRoute(manager,config,model);
    expect(picked.selection.uuid).toBe('first');
    requestContext.getStore().providerLeaseScope.keyRef = 'synthetic-business-key';
    const service=new OpenAIResponsesApiService({...config,...picked.provider,MODEL_PROVIDER:MIXED_KEY,REQUEST_MAX_RETRIES:2,REQUEST_BASE_DELAY:1});
    service.axiosInstance.request=jest.fn(async()=>{throw Object.assign(new Error('synthetic timeout'),{code:'ETIMEDOUT'});});
    const body={model,input:'synthetic'};
    const invoke=async()=>{if(stream){for await(const _ of service.streamApi('/responses',body)){}}
        else await service.callApi('/responses',body);};
    try {
        const err=await invoke().then(()=>null,e=>e);
        expect(writes).toBe(2);
        expect(service.axiosInstance.request).toHaveBeenCalledTimes(1);
        expect(err).toMatchObject({code:'COORDINATION_UNAVAILABLE',skipRetry:true,shouldSwitchCredential:false});
        expect(getRequestAttempts(body).at(-1)).toMatchObject({status:'error',errorCode:'ETIMEDOUT'});
        requestContext.set('gptMixedState',null);
        await expect(selectMixedRoute(manager,config,model,{excludeProviderUuids:['first']})).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false});
        expect(coordination.acquire).toHaveBeenCalledTimes(1);
    } finally { await closeProviderLeaseScope(requestContext.getStore()); }
}));

test('concurrent uses of the same supplemental grant dispatch at most one upstream request',async()=>requestContext.run({},async()=>{
    const {config,manager}=setup();authenticated(config);
    const model='gpt-6.3-astra';
    prepareMixedRequest(config,model,{},'/v1/responses');
    const picked=await selectMixedRoute(manager,config,model);
    const service=new OpenAIResponsesApiService({...config,...picked.provider,MODEL_PROVIDER:MIXED_KEY});
    try {
        const results=await Promise.allSettled([1,2].map(()=>service.callApi('/responses',{model,input:'synthetic'})));
        expect(hits.filter(item=>item.path==='/responses')).toHaveLength(1);
        expect(results.filter(item=>item.status==='fulfilled')).toHaveLength(1);
        expect(results.find(item=>item.status==='rejected')?.reason).toMatchObject({skipRetry:true,shouldSwitchCredential:false});
    } finally {await closeProviderLeaseScope(requestContext.getStore());}
}));
