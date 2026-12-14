import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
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
  configureTLSSidecar: c => c,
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
    const result = await mockRealPlugin.authenticate(req, res, url, cfg);
    if (result.data) Object.assign(cfg, result.data);
    if (mockAfterAuth) await mockAfterAuth(cfg);
    return result;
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
let axios, createRequestHandler, initApiService, getProviderPoolManager, requestContext, mockRealPlugin, mockKeyManager, mockAfterAuth;
let tempDirectory; const initialCwd=process.cwd(); const initialRole=process.env.RUNTIME_WORKER_ROLE;
const fixtureKey='maki_cold_fixture_only_1234567890';
let upstream, server, manager, config, wire, replyStatus, catalogReply, delayCatalog, replyTier, replyErrorCode;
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
  jest.resetModules();
  tempDirectory=fs.mkdtempSync(path.join(os.tmpdir(),'official-cold-fixture-'));
  process.chdir(tempDirectory);process.env.RUNTIME_WORKER_ROLE='execution';
  fs.mkdirSync(path.join(tempDirectory,'configs'));
  fs.writeFileSync(path.join(tempDirectory,'configs','api-potluck-keys.json'),JSON.stringify({keys:{[fixtureKey]:{id:fixtureKey,name:'fixture',enabled:true,routingMode:'pool',dailyLimit:0,monthlyUsdLimit:0,schedulingWeight:1,usageHistory:{},lastResetDate:'2026-12-13'}}}));
  axios=(await import('axios')).default;
  ({createRequestHandler}=await import('../src/handlers/request-handler.js'));
  ({initApiService,getProviderPoolManager}=await import('../src/services/service-manager.js'));
  requestContext=(await import('../src/utils/context.js')).default;
  await import('../src/converters/register-converters.js');
  mockKeyManager=await import('../src/plugins/api-potluck/key-manager.js');
  mockRealPlugin=(await import('../src/plugins/api-potluck/index.js')).default;
  await mockRealPlugin.init({});mockAfterAuth=null;
  wire = [];
  replyStatus = 200;
  replyTier = 'default';
  replyErrorCode = 'fixture_error';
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
  // The synthetic control checkpoint is independent of the caller key's cold
  // authorization epoch. Legacy provider bootstrap itself is covered by IPC.
  const { ensureRuntimeState } = await import('../src/runtime/provider-runtime-state.js');
  for (const [type, providers] of Object.entries(config.providerPools)) for (const provider of providers) ensureRuntimeState(type, provider);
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
  await mockKeyManager.flushPendingChanges({shutdown:true});
  (await import('../src/plugins/api-potluck/usage-history-store.js')).closeUsageHistoryStore();
  process.chdir(initialCwd);if(initialRole===undefined)delete process.env.RUNTIME_WORKER_ROLE;else process.env.RUNTIME_WORKER_ROLE=initialRole;
  fs.rmSync(tempDirectory,{recursive:true});
});
const send = async (type, endpoint, model = 'gpt-future-fixture', stream = false, headers = {}, extra = {}) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${fixtureKey}`,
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
const list=async(type)=>{const r=await fetch(`http://127.0.0.1:${server.address().port}/v1/models`,{headers:{authorization:`Bearer ${fixtureKey}`,'model-provider':type}});return {status:r.status,body:await r.json()};};

test.each(types)('real cold execution plugin authorizes listed, unlisted and GET for %s without injected epoch',async type=>{
 expect(mockKeyManager.getKeyConfigSyncState()).toEqual({epoch:null,revision:0});
 expect((await send(type,'/v1/responses','old-model')).status).toBe(200);
 expect((await send(type,'/v1/responses')).status).toBe(200);
 expect((await list(type)).status).toBe(200);expect(wire).toHaveLength(3);
 expect(mockKeyManager.getKeyConfigSyncState()).toEqual({epoch:null,revision:0});
});

test.each(['POST','GET'].flatMap(method=>['clone','forged','disabled','manualLock','fixed','policy','identity','version'].map(change=>[method,change])))('real cold plugin refuses %s after %s invalidates original validation proof',async(method,change)=>{
 mockAfterAuth=async cfg=>{
  if(change==='clone')cfg.potluckKeyData={...cfg.potluckKeyData};
  if(change==='forged')cfg.potluckKeyData={id:fixtureKey,enabled:true,routingMode:'pool',configSyncEpoch:null,configSyncRevision:0};
  if(change==='disabled')await mockKeyManager.toggleKey(fixtureKey);
  if(change==='manualLock')await mockKeyManager.updateKeyRouting(fixtureKey,{routingMode:'pool',manualLock:true});
  if(change==='fixed')await mockKeyManager.updateKeyRouting(fixtureKey,{routingMode:'fixed',fixedCredential:{providerType:'openaiResponses-custom',uuid:'fixture-official'}});
  if(change==='policy')await mockKeyManager.updateKeyLimit(fixtureKey,5);
  if(change==='identity')cfg.potluckApiKey='maki_wrong_fixture_identity';
  if(change==='version')mockKeyManager.applyKeyStoreSyncEvent({epoch:'fixture-first-sync',revision:1,records:[{keyId:fixtureKey,name:'fixture',enabled:true,routingMode:'pool',dailyLimit:0,monthlyUsdLimit:0,schedulingWeight:1}]});
 };
 const result=method==='POST'?await send(types[0],'/v1/responses'):await list(types[0]);expect(result.status).toBeGreaterThanOrEqual(400);expect(wire).toHaveLength(0);
});
test('real cold validation proofs remain valid across concurrent validation and usage counter updates',async()=>{
 const first=await mockKeyManager.validateKey(fixtureKey);const second=await mockKeyManager.validateKey(fixtureKey);
 expect(first.valid&&second.valid).toBe(true);expect(first.keyData).not.toBe(second.keyData);
 expect(mockKeyManager.isTrustedColdKeyValidation(first.keyData,fixtureKey)).toBe(true);
 await mockKeyManager.incrementUsage(fixtureKey,'openaiResponses-custom','old-model',{promptTokens:1,completionTokens:1,totalTokens:2},'fixture-usage');
 expect(mockKeyManager.isTrustedColdKeyValidation(first.keyData,fixtureKey)).toBe(true);
 expect(mockKeyManager.isTrustedColdKeyValidation(second.keyData,fixtureKey)).toBe(true);
 expect(mockKeyManager.isTrustedColdKeyValidation(JSON.parse(JSON.stringify(first.keyData)),fixtureKey)).toBe(false);
 expect(Object.getOwnPropertySymbols(first.keyData)).toHaveLength(0);
 expect((await send(types[0],'/v1/responses')).status).toBe(200);expect((await list(types[0])).status).toBe(200);
});

test.each(types)('real first synchronization keeps versioned validation working for %s',async type=>{
 const cold=await mockKeyManager.validateKey(fixtureKey);expect(mockKeyManager.isTrustedColdKeyValidation(cold.keyData,fixtureKey)).toBe(true);
 const applied=mockKeyManager.applyKeyStoreSyncEvent({epoch:'fixture-first-sync',revision:1,records:[{keyId:fixtureKey,name:'fixture',enabled:true,routingMode:'pool',dailyLimit:0,monthlyUsdLimit:0,schedulingWeight:1}]});expect(applied.applied).toBe(true);
 expect(mockKeyManager.isTrustedColdKeyValidation(cold.keyData,fixtureKey)).toBe(false);
 expect((await send(type,'/v1/responses','old-model')).status).toBe(200);expect((await send(type,'/v1/responses')).status).toBe(200);expect((await list(type)).status).toBe(200);expect(wire).toHaveLength(3);
});
