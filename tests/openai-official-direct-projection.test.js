const originalRuntimeRole=process.env.RUNTIME_WORKER_ROLE; const originalProjection=process.env.USAGE_PROJECTION_ENABLED;
import http from 'node:http';
import axios from 'axios';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { initApiService, getProviderPoolManager, getApiServiceWithFallback } from '../src/services/service-manager.js';
import { captureOfficialDirectEntry, prepareOfficialDirectRequest } from '../src/services/openai-official-direct.js';
import requestContext from '../src/utils/context.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import '../src/converters/register-converters.js';
jest.mock('../src/services/ui-manager.js', () => ({
  handleUIApiRequests: async () => false,
  serveStaticFiles: async () => false
}));
jest.mock('../src/providers/gemini/gemini-core.js', () => ({
  GeminiApiService: class {}
}));
jest.mock('../src/providers/gemini/antigravity-core.js', () => ({
  AntigravityApiService: class {}
}));
jest.mock('../src/providers/claude/claude-core.js', () => ({
  ClaudeApiService: class {}
}));
jest.mock('../src/providers/claude/claude-kiro.js', () => ({
  KiroApiService: class {}
}));
jest.mock('../src/providers/openai/qwen-core.js', () => ({
  QwenApiService: class {}
}));
jest.mock('../src/providers/openai/iflow-core.js', () => ({
  IFlowApiService: class {}
}));
jest.mock('../src/providers/openai/codex-core.js', () => ({
  CodexApiService: class {}
}));
jest.mock('../src/providers/forward/forward-core.js', () => ({
  ForwardApiService: class {}
}));
jest.mock('../src/providers/grok/grok-core.js', () => ({
  GrokApiService: class {}
}));
jest.mock('../src/providers/grok/grok-cli-core.js', () => ({
  GrokCliApiService: class {}
}));
jest.mock('../src/utils/logger.js', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    runWithContext: (_id, fn) => fn()
  }
}));
jest.mock('../src/utils/proxy-utils.js', () => ({
  configureTLSSidecar: c => { if(mockProgress==='policy')c.url='https://compatible.invalid/v1/responses';return c; },
  configureAxiosProxy: c => c,
  getRequiredProxyConfigForProvider: () => null,
  getProxyConfigForProvider: () => null,
  isProxyEnabledForProvider: () => false,
  isTLSSidecarEnabledForProvider: () => false
}));
const mockHooks = [];
const mockPlugin = {
  isPublicRoute: () => false,
  isPluginStaticPath: () => false,
  executeRoutes: async () => false,
  executeAuth: async (req, res, url, cfg) => {
    if (req.headers.authorization !== 'Bearer fixture-caller') {
      res.writeHead(401);
      res.end('{}');
      return {
        handled: true,
        authorized: false
      };
    }
    const { getKeyConfigSyncState } = await import('../src/plugins/api-potluck/key-manager.js');
    const authVersion = getKeyConfigSyncState();
    cfg.potluckApiKey = 'maki_synthetic_test';cfg.potluckQuotaReservationId='synthetic-id';cfg.potluckQuotaMode='distributed-strict';
    cfg.potluckKeyData = {
      id: 'fixture-client',
      enabled: true,
      routingMode: req.headers['fixture-routing'] || 'pool',
      configSyncEpoch: authVersion.epoch,
      configSyncRevision: req.headers['fixture-stale-auth'] ? authVersion.revision - 1 : authVersion.revision
    };
    return {
      handled: false,
      authorized: true
    };
  },
  executeMiddleware: async () => ({
    handled: false
  }),
  executeHook: async (name, data) => {
    mockHooks.push({
      name,
      data
    });
  }
};
jest.mock('../src/core/plugin-manager.js', () => ({
  getPluginManager: () => mockPlugin
}));
let upstream, server, manager, config, wire, replyStatus, catalogReply, delayCatalog, replyTier, replyErrorCode, mockProgress;
const types = ['openaiResponses-custom', 'openai-custom'];
const nativeResponse = model => ({
  id: 'resp_fixture',
  object: 'response',
  status: 'completed',
  model,
  service_tier: replyTier,
  output: [{
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{
      type: 'output_text',
      text: 'OK',
      annotations: []
    }]
  }],
  usage: {
    input_tokens: 5,
    output_tokens: 2,
    total_tokens: 7
  }
});
const nativeChat = model => ({
  id: 'chatcmpl_fixture',
  object: 'chat.completion',
  model,
  service_tier: replyTier,
  choices: [{
    index: 0,
    message: {
      role: 'assistant',
      content: 'OK'
    },
    finish_reason: 'stop'
  }],
  usage: {
    prompt_tokens: 5,
    completion_tokens: 2,
    total_tokens: 7
  }
});
let oldAdapter;
let fixtureVersion = 0;
beforeEach(async () => {
  fixtureVersion++;
  const {setKeyStoreSyncPublisher} = await import('../src/plugins/api-potluck/key-manager.js');
  setKeyStoreSyncPublisher(null, {epoch:`fixture-epoch-${fixtureVersion}`});
  wire = [];
  replyStatus = 200;
  replyTier = 'default';
  replyErrorCode = 'fixture_error';mockProgress=null;
  catalogReply = ['gpt-future-fixture', 'gpt-6.3-astra'];
  delayCatalog = 0;
  mockHooks.length = 0;
  upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    wire.push({
      url: req.url,
      model: body?.model,
      tier: body?.service_tier,
      body
    });
    if (req.method === 'GET') {
      if (delayCatalog) await new Promise(r => setTimeout(r, delayCatalog));
      res.writeHead(replyStatus, {
        'Content-Type': 'application/json',
        ...(replyStatus === 302 ? {
          location: '/v1/redirected'
        } : {})
      });
      res.end(JSON.stringify(replyStatus === 200 ? {
        data: catalogReply.map(id => ({
          id,
          created: 1
        }))
      } : {
        error: {
          message: 'fixture-private-upstream-message'
        }
      }));
      return;
    }
    if (mockProgress) {
      const item = mockProgress === 'tool' ? {type:'function_call',id:'fixture-tool',call_id:'fixture-call',name:'fixture',arguments:'{}'}
        : {type:'message',role:'assistant',content:[{type:'output_text',text:'partial fixture'}]};
      if (body.stream) {
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const first = mockProgress === 'text' ? {type:'response.output_text.delta',delta:'partial fixture',output_index:0,content_index:0}
          : mockProgress === 'tool' ? {type:'response.output_item.added',item}
          : {type:'response.created',response:{id:'fixture-created',output:[]}};
        res.end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify({type:'response.failed',response:{error:{code:'server_error'}}})}\n\n`);
      } else {
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({status:'incomplete',output:mockProgress==='empty'?[]:[item],error:{code:'server_error'}}));
      }
      return;
    }
    if (replyStatus !== 200) {
      res.writeHead(replyStatus, {
        'Content-Type': 'application/json'
      });
      res.end(JSON.stringify({
        error: {
          code: replyErrorCode,
          message: 'fixture failure'
        }
      }));
      return;
    }
    const responses = req.url.endsWith('/responses');
    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream'
      });
      if (responses) {
        res.end(`data: ${JSON.stringify({
          type: 'response.output_text.delta',
          delta: 'OK',
          output_index: 0,
          content_index: 0
        })}\n\ndata: ${JSON.stringify({
          type: 'response.completed',
          response: nativeResponse(body.model)
        })}\n\n`);
      } else {
        res.end(`data: ${JSON.stringify({
          ...nativeChat(body.model),
          object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: {
              role: 'assistant',
              content: 'OK'
            },
            finish_reason: null
          }]
        })}\n\ndata: ${JSON.stringify({
          ...nativeChat(body.model),
          object: 'chat.completion.chunk',
          choices: [{
            index: 0,
            delta: {},
            finish_reason: 'stop'
          }]
        })}\n\ndata: [DONE]\n\n`);
      }
    } else {
      res.writeHead(200, {
        'Content-Type': 'application/json'
      });
      res.end(JSON.stringify(responses ? nativeResponse(body.model) : nativeChat(body.model)));
    }
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  oldAdapter = axios.defaults.adapter;
  const httpAdapter = axios.getAdapter('http');
  axios.defaults.adapter = cfg => {
    const full = new URL(/^https?:/.test(cfg.url) ? cfg.url : `${cfg.baseURL.replace(/\/$/, '')}/${cfg.url.replace(/^\//, '')}`);
    if (full.origin !== 'https://api.openai.com') throw new Error('Unexpected external destination in fixture');
    return httpAdapter({
      ...cfg,
      baseURL: undefined,
      url: `http://127.0.0.1:${upstream.address().port}${full.pathname}`,
      proxy: false
    });
  };
  config = {
    MODEL_PROVIDER: 'openaiResponses-custom',
    UI_ENABLED: false,
    PROMPT_LOG_MODE: 'none',
    MAX_ERROR_COUNT: 50,
    REQUEST_MAX_RETRIES: 2,
    REQUEST_BASE_DELAY: 1,
    providerPools: Object.fromEntries(types.map((type, i) => [type, [{
      uuid: `fixture-official-${fixtureVersion}-${i}`,
      OPENAI_API_KEY: `fixture-upstream-${fixtureVersion}-${i}`,
      OPENAI_BASE_URL: 'https://api.openai.com/v1',
      supportedModels: ['old-model'],
      isHealthy: true
    }]]))
  };
  await initApiService(config, false, {
    persistenceEnabled: false
  });
  manager = getProviderPoolManager();
  manager.coordination = null;
  server = http.createServer(createRequestHandler(config, manager));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
});
afterEach(async () => {
  jest.restoreAllMocks();
  axios.defaults.adapter = oldAdapter;
  clearTimeout(manager?.saveTimer);
  manager?.pendingSaves?.clear();
  for (const s of [server, upstream]) {
    s?.closeAllConnections();
    if (s) await new Promise(r => s.close(r));
  }
  await (await import('../src/utils/provider-strategy.js')).flushSystemPromptPersistence();
  if(originalRuntimeRole===undefined)delete process.env.RUNTIME_WORKER_ROLE;else process.env.RUNTIME_WORKER_ROLE=originalRuntimeRole;
  if(originalProjection===undefined)delete process.env.USAGE_PROJECTION_ENABLED;else process.env.USAGE_PROJECTION_ENABLED=originalProjection;
});
const send = async (type, endpoint, model = 'gpt-future-fixture', stream = false, headers = {}, extra = {}) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer fixture-caller',
      'content-type': 'application/json',
      'model-provider': type,
      ...headers
    },
    body: JSON.stringify({
      model,
      stream,
      ...(endpoint.endsWith('/responses') ? {
        input: 'fixture'
      } : {
        messages: [{
          role: 'user',
          content: 'fixture'
        }]
      }),
      ...extra
    })
  });
  return {
    status: response.status,
    text: await response.text(),
    headers: response.headers
  };
};


jest.mock('../src/plugins/api-potluck/usage-history-store.js',()=>({
 getPotluckProjectionStore:()=>({db:{}}),loadPotluckQuotaReceipt:()=>null,
 loadPotluckCounters:()=>({counters:{todayUsage:0,totalUsage:0},revision:1}),
 loadUsageHistory:()=>({}),loadUsageTotals:()=>({}),hasAppliedUsageEvent:()=>false,
 loadPotluckWatermark:()=>null,loadRequestRateSnapshot:()=>[]
}));
jest.mock('../src/runtime/usage-projection-migration.js',()=>({assertUsageProjectionEvent:()=>true}));
test.each(types.flatMap(type=>[false,true].flatMap(stream=>['404','500','empty','policy','text','tool','listed404'].filter(mode=>type!=='openai-custom'||stream||!['empty','text','tool'].includes(mode)).map(mode=>[type,stream,mode]))))('official failure projection %s stream=%s mode=%s',async(type,stream,mode)=>{
 const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
 const events=[];const id='maki_synthetic_test';
 const plugin=(await import('../src/plugins/api-potluck/index.js')).default;
 process.env.RUNTIME_WORKER_ROLE='execution';
 const applied=plugin.applyKeyConfigSync({epoch:'coordinator-'+fixtureVersion,revision:1,records:[{keyId:id,name:'synth',enabled:true,routingMode:'pool',dailyLimit:10,monthlyUsdLimit:0,schedulingWeight:1}]});
 expect(applied.applied).toBe(true);
 const bridge=new RuntimeHookBridge({durableTransport:{publish:async e=>{events.push(e);return {acknowledged:true}}}});
 const billable=['text','tool','listed404'].includes(mode);
 replyStatus=mode==='500'?500:404;replyErrorCode=mode==='500'?'server_error':'model_not_found';
 if(['empty','policy','text','tool'].includes(mode))mockProgress=mode;
 const r=await send(type,'/v1/responses',mode==='listed404'?'old-model':'gpt-future-fixture',stream);
 for(let n=0;n<100 && !mockHooks.find(h=>h.name==='onRequestCompleted');n++)await new Promise(r=>setTimeout(r,2));
 for(const h of mockHooks) await bridge.handle(h.name,h.data);
 const actions=[];let settled=false;
 manager.coordination={settlePotluckDailyQuota:async()=>{actions.push('settle');settled=true;return {status:'settled'}},releasePotluckDailyQuota:async()=>{actions.push('release');return {status:settled?'already-settled':'released'}}};
 process.env.RUNTIME_WORKER_ROLE='control';process.env.USAGE_PROJECTION_ENABLED='true';
 await plugin.init({});
 const projection=plugin.usageProjection;
 const prepared=await projection.prepare(events,{});
 try{
 const draft=projection.buildDraft(events,prepared);
 const key=draft.keys.get(id).key;
 const completed=events.find(e=>e.hookName==='onRequestCompleted').args[0];
 expect(completed.requestAttempts.length).toBeGreaterThanOrEqual(1);
 if(billable){
   expect(events.some(e=>e.hookName==='onContentGenerated')).toBe(true);expect(actions[0]).toBe('settle');expect(key.todayUsage).toBe(1);
   expect(completed.response.errorClass).toBeUndefined();
 }else{
   expect(events.map(e=>e.hookName)).toEqual(['onRequestCompleted']);expect(actions).toEqual(['release']);
   expect(wire).toHaveLength(mode==='policy'?0:1);expect(completed.response.errorClass).toBe('official_direct_no_output_failure');expect(key.todayUsage).toBe(0);
 }

 }finally{projection.finish(prepared);manager.coordination=null;process.env.USAGE_PROJECTION_ENABLED='false';}
});

test('plain JSON fixed-error enum cannot forge the trusted bridge marker',async()=>{
 const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');const events=[];
 const bridge=new RuntimeHookBridge({durableTransport:{publish:async e=>{events.push(e);return {acknowledged:true}}}});
 await bridge.handle('onRequestCompleted',{requestId:'fixture-forged',errorClass:'specific-audit-error',response:{httpStatus:200,errorClass:'official_direct_no_output_failure',_officialDirectNoOutputFailure:true}});
 expect(events[0].args[0].response.errorClass).toBeUndefined();expect(events[0].args[0].errorClass).toBe('specific-audit-error');
});

test.each([false, true].flatMap(stream => ['500', 'empty', 'text'].map(mode => [stream, mode])))(
 'dynamic official mixed projection stream=%s mode=%s keeps output billing and releases zero-output failure', async (stream, mode) => {
  const {RuntimeHookBridge} = await import('../src/runtime/runtime-hook-bridge.js');
  const events = [], id = 'maki_synthetic_test';
  const plugin = (await import('../src/plugins/api-potluck/index.js')).default;
  process.env.RUNTIME_WORKER_ROLE = 'execution';
  const applied = plugin.applyKeyConfigSync({epoch:'mixed-coordinator-'+fixtureVersion, revision:1,
    records:[{keyId:id,name:'synthetic',enabled:true,routingMode:'pool',dailyLimit:10,monthlyUsdLimit:0,schedulingWeight:1}]});
  expect(applied.applied).toBe(true);
  const bridge = new RuntimeHookBridge({durableTransport:{publish:async event => {events.push(event);return {acknowledged:true};}}});
  config.MODEL_PROVIDER = 'openai-codex-oauth'; config.GPT_MIXED_ROUTING_ENABLED = true;
  manager.coordination = {
    acquire:async candidates => ({...candidates[0],leaseId:'synthetic-mixed-lease'}), release:async()=>true,
    getMixedResponseBinding:async()=>null,setMixedResponseBinding:async()=>{},getOpenAIQuotaState:async()=>null
  };
  replyStatus = 500; if(mode !== '500') mockProgress = mode;
  // The raw model directory succeeds independently of the generation failure.
  const transport = axios.defaults.adapter;
  axios.defaults.adapter = async request => {
    if (String(request.method).toLowerCase() !== 'get') return transport(request);
    const generationStatus = replyStatus; replyStatus = 200;
    try { return await transport(request); } finally { replyStatus = generationStatus; }
  };
  await send('openai-codex-oauth','/v1/responses','gpt-6.3-astra',stream);
  for(let n=0;n<100 && !mockHooks.find(hook=>hook.name==='onRequestCompleted');n++) await new Promise(resolve=>setTimeout(resolve,2));
  for(const hook of mockHooks) await bridge.handle(hook.name,hook.data);
  const actions = []; let settled = false;
  manager.coordination = {settlePotluckDailyQuota:async()=>{actions.push('settle');settled=true;return {status:'settled'};},
    releasePotluckDailyQuota:async()=>{actions.push('release');return {status:settled?'already-settled':'released'};}};
  process.env.RUNTIME_WORKER_ROLE='control';process.env.USAGE_PROJECTION_ENABLED='true';await plugin.init({});
  const projection=plugin.usageProjection, prepared=await projection.prepare(events,{});
  try {
    const draft=projection.buildDraft(events,prepared), key=draft.keys.get(id).key;
    const completed=events.find(event=>event.hookName==='onRequestCompleted').args[0];
    expect(completed.requestAttempts.length).toBeGreaterThanOrEqual(1);
    // A supplemental paid grant is single-use even on 500 before output.
    expect(wire.filter(request=>request.body)).toHaveLength(1);
    expect(completed.requestAttempts.filter(attempt => attempt.status !== 'not_sent')).toHaveLength(1);
    if(mode==='text') {
      expect(events.some(event=>event.hookName==='onContentGenerated')).toBe(true);expect(actions[0]).toBe('settle');expect(key.todayUsage).toBe(1);
    } else {
      expect(events.map(event=>event.hookName)).toEqual(['onRequestCompleted']);expect(actions).toEqual(['release']);expect(key.todayUsage).toBe(0);
      expect(completed.response.errorClass).toBe('official_direct_no_output_failure');
    }
  } finally {projection.finish(prepared);manager.coordination=null;process.env.USAGE_PROJECTION_ENABLED='false';}
 });

test('a newly catalog-qualified base GPT model with explicit priority uses the shared speed price in usage and audit', async () => {
 const {buildRequestAuditEvent}=await import('../src/plugins/request-audit/audit-event.js');
 const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
 const {estimateUsageCost}=await import('../src/plugins/api-potluck/cost-estimator.js');
 const plugin=(await import('../src/plugins/api-potluck/index.js')).default;
 const id='maki_synthetic_test',events=[];
 process.env.RUNTIME_WORKER_ROLE='execution';
 const applied=plugin.applyKeyConfigSync({epoch:'catalog-priority-'+fixtureVersion,revision:1,
  records:[{keyId:id,name:'synthetic',enabled:true,routingMode:'pool',dailyLimit:10,monthlyUsdLimit:0,schedulingWeight:1}]});
 expect(applied.applied).toBe(true);
 const bridge=new RuntimeHookBridge({durableTransport:{publish:async event=>{events.push(event);return {acknowledged:true};}}});
 config.MODEL_PROVIDER='openai-codex-oauth';config.GPT_MIXED_ROUTING_ENABLED=true;
 catalogReply=['gpt-6.1-sol'];replyTier='priority';
 manager.coordination={acquire:async candidates=>({...candidates[0],leaseId:'synthetic-priority-lease'}),release:async()=>true,
  getMixedResponseBinding:async()=>null,setMixedResponseBinding:async()=>{},getOpenAIQuotaState:async()=>null};
 const response=await send('openai-codex-oauth','/v1/responses','gpt-6.1-sol',false,{}, {service_tier:'priority'});
 expect(response.status).toBe(200);
 const generated=mockHooks.find(hook=>hook.name==='onContentGenerated')?.data;
 expect(generated).toMatchObject({usagePricingModel:'gpt-6.1-sol-fast'});
 const completed=mockHooks.find(hook=>hook.name==='onRequestCompleted')?.data;
 const audit=buildRequestAuditEvent({...generated,requestAttempts:completed.requestAttempts});
 expect(audit.request.billingModel).toBe('gpt-6.1-sol-fast');expect(audit.cost.priceMultiplier).toBe(2);
 expect(wire.find(request=>request.body)?.body).toMatchObject({model:'gpt-6.1-sol',service_tier:'priority'});
 for (const h of mockHooks) await bridge.handle(h.name,h.data);
 const generatedEvent=events.find(x=>x.hookName==='onContentGenerated').args[0];
 expect(generatedEvent._modelRouting?.gptMixed?.selectedProviderType).toBe('openaiResponses-custom');
 manager.coordination={settlePotluckDailyQuota:async()=>({status:'settled'}),releasePotluckDailyQuota:async()=>({status:'already-settled'})};
 process.env.RUNTIME_WORKER_ROLE='control';process.env.USAGE_PROJECTION_ENABLED='true';
 await plugin.init({});
 const projection=plugin.usageProjection,prepared=await projection.prepare(events,{});
 try{
  const draft=projection.buildDraft(events,prepared),key=draft.keys.get(id).key;
  expect(key.todayUsage).toBe(1);
  expect(key.totalModels['gpt-6.1-sol-fast']).toBeDefined();
  expect(key.totalModels['gpt-6.1-sol']).toBeUndefined();
  const usage=key.totalModels['gpt-6.1-sol-fast'];
  expect(usage.totalTokens).toBe(7);
  expect(estimateUsageCost(usage,'gpt-6.1-sol-fast').usd).toBeCloseTo(2*estimateUsageCost(usage,'gpt-6.1-sol').usd,10);
 } finally {projection.finish(prepared);manager.coordination=null;process.env.USAGE_PROJECTION_ENABLED='false';}
});

test('catalog-qualified Fast with default response uses base price in audit and actual Potluck draft', async () => {
 const {buildRequestAuditEvent}=await import('../src/plugins/request-audit/audit-event.js');
 const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
 const {estimateUsageCost}=await import('../src/plugins/api-potluck/cost-estimator.js');
 const plugin=(await import('../src/plugins/api-potluck/index.js')).default;
 const id='maki_synthetic_test',events=[];
 process.env.RUNTIME_WORKER_ROLE='execution';
 const applied=plugin.applyKeyConfigSync({epoch:'catalog-priority-'+fixtureVersion,revision:1,
  records:[{keyId:id,name:'synthetic',enabled:true,routingMode:'pool',dailyLimit:10,monthlyUsdLimit:0,schedulingWeight:1}]});
 expect(applied.applied).toBe(true);
 const bridge=new RuntimeHookBridge({durableTransport:{publish:async event=>{events.push(event);return {acknowledged:true};}}});
 config.MODEL_PROVIDER='openai-codex-oauth';config.GPT_MIXED_ROUTING_ENABLED=true;
 catalogReply=['gpt-6.1-sol'];replyTier='default';
 manager.coordination={acquire:async candidates=>({...candidates[0],leaseId:'synthetic-priority-lease'}),release:async()=>true,
  getMixedResponseBinding:async()=>null,setMixedResponseBinding:async()=>{},getOpenAIQuotaState:async()=>null};
 const response=await send('openai-codex-oauth','/v1/responses','gpt-6.1-sol-fast',false,{}, {});
 expect(response.status).toBe(200);
 const generated=mockHooks.find(hook=>hook.name==='onContentGenerated')?.data;
 expect(generated).toMatchObject({usagePricingModel:'gpt-6.1-sol'});
 const completed=mockHooks.find(hook=>hook.name==='onRequestCompleted')?.data;
 const audit=buildRequestAuditEvent({...generated,requestAttempts:completed.requestAttempts});
 expect(audit.request.billingModel).toBe('gpt-6.1-sol');expect(audit.cost.priceMultiplier).toBe(1);
 expect(wire.find(request=>request.body)?.body).toMatchObject({model:'gpt-6.1-sol',service_tier:'priority'});
 for (const h of mockHooks) await bridge.handle(h.name,h.data);
 const generatedEvent=events.find(x=>x.hookName==='onContentGenerated').args[0];
 expect(generatedEvent._modelRouting?.gptMixed?.selectedProviderType).toBe('openaiResponses-custom');
 manager.coordination={settlePotluckDailyQuota:async()=>({status:'settled'}),releasePotluckDailyQuota:async()=>({status:'already-settled'})};
 process.env.RUNTIME_WORKER_ROLE='control';process.env.USAGE_PROJECTION_ENABLED='true';
 await plugin.init({});
 const projection=plugin.usageProjection,prepared=await projection.prepare(events,{});
 try{
  const draft=projection.buildDraft(events,prepared),key=draft.keys.get(id).key;
  expect(key.todayUsage).toBe(1);
  expect(key.totalModels['gpt-6.1-sol']).toBeDefined();
  expect(key.totalModels['gpt-6.1-sol-fast']).toBeUndefined();
  const usage=key.totalModels['gpt-6.1-sol'];
  expect(usage.totalTokens).toBe(7);
  expect(estimateUsageCost(usage,'gpt-6.1-sol-fast').usd).toBeCloseTo(2*estimateUsageCost(usage,'gpt-6.1-sol').usd,10);
 } finally {projection.finish(prepared);manager.coordination=null;process.env.USAGE_PROJECTION_ENABLED='false';}
});
