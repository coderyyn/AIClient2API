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
    cfg.potluckApiKey = 'fixture-caller';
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
  const {setKeyStoreSyncPublisher} = await import('../src/plugins/api-potluck/key-manager.js');
  setKeyStoreSyncPublisher(null, {epoch:`fixture-epoch-${fixtureVersion}`});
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
test.each(types.flatMap(type => ['/v1/responses', '/v1/chat/completions'].flatMap(endpoint => [false, true].map(stream => [type, endpoint, stream]))))('real authenticated HTTP %s %s stream=%s sends unlisted ID exactly once', async (type, endpoint, stream) => {
  const result = await send(type, endpoint, 'gpt-future-fixture', stream);
  expect(result).toMatchObject({
    status: 200
  });
  expect(result.text).toContain('OK');
  expect(wire).toHaveLength(1);
  expect(wire[0].model).toBe('gpt-future-fixture');
  expect(wire[0].url).toBe(type === 'openai-custom' ? '/v1/chat/completions' : '/v1/responses');
  expect(manager.providerStatus[type][0].state.activeCount).toBe(0);
});
test.each(types.flatMap(type => [false, true].flatMap(stream => ['default', 'priority'].map(tier => [type, stream, tier]))))('Fast alias through %s stream=%s upstream tier=%s controls metering', async (type, stream, tier) => {
  replyTier = tier;
  const result = await send(type, '/v1/responses', 'gpt-6.3-astra-fast', stream);
  expect(result.status).toBe(200);
  expect(wire[0]).toMatchObject({
    model: 'gpt-6.3-astra',
    tier: 'priority'
  });
  const generated = mockHooks.find(entry => entry.name === 'onContentGenerated');
  expect(generated.data.usagePricingModel).toBe(tier === 'priority' ? 'gpt-6.3-astra-fast' : 'gpt-6.3-astra');
});
test.each(types.flatMap(type => [false, true].flatMap(stream => [429, 500].map(status => [type, stream, status]))))('unlisted %s stream=%s first upstream %s never recursively retries or changes account', async (type, stream, status) => {
  replyStatus = status;
  config.providerPools[type].push({
    ...config.providerPools[type][0],
    uuid: 'fixture-other'
  });
  manager.initializeProviderStatus();
  const result = await send(type, '/v1/responses', 'gpt-future-fixture', stream);
  if (stream) expect(result.text).toContain('error');
  else expect(result.status).toBe(status);
  expect(wire).toHaveLength(1);
});
test.each(['fixed', 'restricted'])('%s caller never gains bypass', async routing => {
  const result = await send('openaiResponses-custom', '/v1/responses', 'gpt-future-fixture', false, {
    'fixture-routing': routing
  });
  expect(result.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(0);
});
test('unauthenticated and forged body capability are denied', async () => {
  const a = await send('openaiResponses-custom', '/v1/responses', 'gpt-future-fixture', false, {
    authorization: 'Bearer invalid'
  });
  expect(a.status).toBe(401);
  const b = await send('openaiResponses-custom', '/v1/responses', 'gpt-future-fixture', false, {
    'model-provider': ''
  }, {
    _officialDirect: true,
    _officialDirectSelection: true
  });
  expect(b.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(0);
});
test('explicit provider prefix and path work; conflicting explicit sources do not bypass', async () => {
  const a = await send('openaiResponses-custom', '/v1/responses', 'openaiResponses-custom:gpt-future-fixture', false, {
    'model-provider': ''
  });
  expect(a.status).toBe(200);
  const b = await send('openaiResponses-custom', '/openaiResponses-custom/v1/responses');
  expect(b.status).toBe(200);
  const c = await send('openai-custom', '/openaiResponses-custom/v1/responses');
  expect(c.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(2);
});
test('negative base blocks Fast even if alias is explicitly listed', async () => {
  const node = manager.providerStatus['openaiResponses-custom'][0].config;
  node.supportedModels = ['gpt-6.3-astra-fast'];
  node.notSupportedModels = ['gpt-6.3-astra'];
  const r = await send('openaiResponses-custom', '/v1/responses', 'gpt-6.3-astra-fast');
  expect(r.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(0);
});
test.each(['key', 'address', 'disabled', 'denied', 'authorization', 'model', 'cached-adapter'])('send-time %s change invalidates selected unknown-model capability', async change => {
  const cfg = {
    ...config,
    potluckApiKey: 'fixture-caller',
    potluckKeyData: {
      id: 'fixture-client',
      enabled: true,
      routingMode: 'pool'
    }
  };
  let authorized = true;
  await requestContext.run({}, async () => {
    captureOfficialDirectEntry(cfg, {
      header: 'openaiResponses-custom',
      path: null,
      normalizedPath: '/v1/responses'
    }, () => authorized);
    prepareOfficialDirectRequest(cfg, 'gpt-future-fixture', '/v1/responses');
    const picked = await getApiServiceWithFallback(cfg, 'gpt-future-fixture', {
      acquireSlot: true
    });
    const node = manager.providerStatus['openaiResponses-custom'][0].config;
    if (change === 'key') node.OPENAI_API_KEY = 'fixture-replaced';
    if (change === 'address') node.OPENAI_BASE_URL = 'https://compatible.invalid/v1';
    if (change === 'disabled') node.isDisabled = true;
    if (change === 'denied') node.notSupportedModels = ['gpt-future-fixture'];
    if (change === 'authorization') authorized = false;
    if (change === 'cached-adapter') picked.service.openAIResponsesApiService.axiosInstance.defaults.baseURL = 'https://compatible.invalid/v1';
    await expect(picked.service.generateContent('gpt-future-fixture', {
      model: change === 'model' ? 'other-model' : 'gpt-future-fixture',
      input: 'fixture'
    })).rejects.toMatchObject({
      code: change === 'disabled' ? 'OPENAI_QUOTA_RECOVERY_WAIT' : 'OFFICIAL_OPENAI_ROUTE_CHANGED',
      skipRetry: true
    });
    await expect(getApiServiceWithFallback(cfg, 'gpt-future-fixture', {
      acquireSlot: true
    })).rejects.toMatchObject({
      code: 'OFFICIAL_OPENAI_ROUTE_CHANGED'
    });
    expect(wire).toHaveLength(0);
    await closeProviderLeaseScope(requestContext.getStore());
  });
});
const list = async (type = 'openaiResponses-custom', headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/models`, {
    headers: {
      authorization: 'Bearer fixture-caller',
      'model-provider': type,
      ...headers
    }
  });
  return {
    status: r.status,
    body: await r.json(),
    headers: r.headers
  };
};
test('official catalog coalesces per caller/credential and adds supported alias; no static stale official models', async () => {
  delayCatalog = 20;
  const results = await Promise.all(Array.from({
    length: 5
  }, () => list()));
  expect(wire).toHaveLength(1);
  expect(results[0].body.data.map(m => m.id)).toEqual(['gpt-future-fixture', 'gpt-6.3-astra', 'gpt-6.3-astra-fast']);
  expect(results[0].headers.get('x-model-catalog-scope')).toBe('selected-official-credential');
  manager.providerStatus['openaiResponses-custom'][0].config.OPENAI_API_KEY = 'fixture-rotated';
  await list();
  expect(wire).toHaveLength(2);
});
test('catalog failure is generic, not cached, no error message leaks', async () => {
  replyStatus = 500;
  const a = await list();
  expect(a.status).toBe(502);
  expect(JSON.stringify(a.body)).not.toContain('fixture-private-upstream-message');
  replyStatus = 200;
  expect((await list()).status).toBe(200);
  expect(wire).toHaveLength(2);
});
test('compatible key static capability survives selected official catalog; explicit negative filters alias', async () => {
  const node = manager.providerStatus['openaiResponses-custom'][0].config;
  node.notSupportedModels = ['gpt-6.3-astra'];
  config.providerPools['openaiResponses-custom'].push({
    uuid: 'fixture-compatible',
    OPENAI_API_KEY: 'fixture',
    OPENAI_BASE_URL: 'https://compatible.invalid/v1',
    supportedModels: ['compatible-model'],
    isHealthy: true
  });
  manager.initializeProviderStatus();
  const r = await list();
  expect(r.body.data.map(m => m.id)).toEqual(['gpt-future-fixture', 'compatible-model']);
  expect(wire).toHaveLength(1);
});
test('coordinated selection filters official candidates through the same policy and releases its lease', async () => {
  const type = 'openaiResponses-custom';
  config.providerPools[type].push({
    ...config.providerPools[type][0],
    uuid: 'fixture-compatible',
    OPENAI_BASE_URL: 'https://compatible.invalid/v1'
  });
  manager.initializeProviderStatus();
  manager.coordination = {
    acquire: jest.fn(async candidates => ({
      ...candidates[0],
      leaseId: 'fixture-lease'
    })),
    release: jest.fn(async () => true),
    getOpenAIQuotaState: async () => null
  };
  const cfg = {
    ...config,
    potluckApiKey: 'fixture-caller',
    potluckKeyData: {
      id: 'fixture-client',
      enabled: true,
      routingMode: 'pool'
    }
  };
  await requestContext.run({}, async () => {
    captureOfficialDirectEntry(cfg, {
      header: type,
      normalizedPath: '/v1/responses'
    }, () => true);
    prepareOfficialDirectRequest(cfg, 'gpt-future-fixture', '/v1/responses');
    const picked = await getApiServiceWithFallback(cfg, 'gpt-future-fixture', {
      acquireSlot: true
    });
    const candidates = manager.coordination.acquire.mock.calls[0][0];
    expect(candidates.map(p => p.uuid)).toEqual([config.providerPools[type][0].uuid]);
    await picked.service.generateContent('gpt-future-fixture', {
      model: 'gpt-future-fixture',
      input: 'fixture'
    });
    await closeProviderLeaseScope(requestContext.getStore());
    expect(manager.coordination.release).toHaveBeenCalledWith('fixture-lease');
    expect(wire).toHaveLength(1);
  });
  manager.coordination = null;
});
test('mixed pool, fallback chain and model fallback never receive unknown-model bypass', async () => {
  config.MODEL_PROVIDER = 'openai-custom';
  config.providerPools['openai-custom'][0].OPENAI_BASE_URL = 'https://compatible.invalid/v1';
  config.providerFallbackChain = {
    'openai-custom': ['openaiResponses-custom']
  };
  config.modelFallbackMapping = {
    'gpt-future-fixture': {
      targetProvider: 'openaiResponses-custom',
      targetModel: 'other-unlisted'
    }
  };
  config.mixedProviderPools = {
    fixture: {
      enabled: true,
      matchModels: ['gpt-*'],
      entryProviders: ['openai-custom'],
      candidateProviders: ['openaiResponses-custom']
    }
  };
  await initApiService(config, false, {
    persistenceEnabled: false
  });
  const r = await send('openai-custom', '/v1/responses');
  expect(r.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(0);
});
test('listed official request retains ordinary adapter retry policy', async () => {
  let sends = 0;
  const adapter = axios.defaults.adapter;
  axios.defaults.adapter = cfg => {
    if (++sends === 1) return Promise.reject(Object.assign(new Error('fixture transient'), {
      response: {
        status: 500,
        data: {
          error: {
            code: 'fixture'
          }
        }
      }
    }));
    return adapter(cfg);
  };
  const {
    invalidateServiceAdapter
  } = await import('../src/providers/adapter.js');
  invalidateServiceAdapter('openaiResponses-custom', config.providerPools['openaiResponses-custom'][0].uuid);
  const r = await send('openaiResponses-custom', '/v1/responses', 'old-model');
  expect(r.status).toBe(200);
  expect(sends).toBe(2);
  expect(wire).toHaveLength(1);
});
test('catalog isolates caller identity and does not share mutable objects', async () => {
  const {
    getOfficialDirectModelList
  } = await import('../src/services/openai-official-direct.js');
  const read = async caller => requestContext.run({}, async () => {
    const cfg = {
      ...config,
      potluckApiKey: caller,
      potluckKeyData: {
        id: caller,
        enabled: true,
        routingMode: 'pool'
      }
    };
    captureOfficialDirectEntry(cfg, {
      header: 'openaiResponses-custom',
      normalizedPath: '/v1/models'
    }, () => true);
    return getOfficialDirectModelList(cfg, manager);
  });
  const a = await read('fixture-a');
  a.data[0].id = 'mutated';
  const b = await read('fixture-a');
  expect(b.data[0].id).toBe('gpt-future-fixture');
  expect(wire).toHaveLength(1);
  await read('fixture-b');
  expect(wire).toHaveLength(2);
});
test('catalog never invents Fast without its supported base', async () => {
  catalogReply = ['gpt-future-fixture', 'gpt-6.3-astra-fast', 'gpt-6.3-astra-ultrafast'];
  const r = await list();
  expect(r.body.data.map(m => m.id)).toEqual(['gpt-future-fixture']);
});
test('coordinator-time address revocation fails closed and rolls back the acquired lease', async () => {
  const type = 'openaiResponses-custom';
  manager.coordination = {
    acquire: jest.fn(async candidates => {
      manager.providerStatus[type][0].config.OPENAI_BASE_URL = 'https://compatible.invalid/v1';
      return {
        ...candidates[0],
        leaseId: 'fixture-revoked-lease'
      };
    }),
    release: jest.fn(async () => true)
  };
  const cfg = {
    ...config,
    potluckApiKey: 'fixture-caller',
    potluckKeyData: {
      id: 'fixture-client',
      enabled: true,
      routingMode: 'pool'
    }
  };
  await requestContext.run({}, async () => {
    captureOfficialDirectEntry(cfg, {
      header: type,
      normalizedPath: '/v1/responses'
    }, () => true);
    prepareOfficialDirectRequest(cfg, 'gpt-future-fixture', '/v1/responses');
    await expect(getApiServiceWithFallback(cfg, 'gpt-future-fixture', {
      acquireSlot: true
    })).rejects.toMatchObject({
      code: 'OFFICIAL_OPENAI_ROUTE_CHANGED'
    });
    expect(manager.coordination.release).toHaveBeenCalledWith('fixture-revoked-lease');
    expect(wire).toHaveLength(0);
  });
  manager.coordination = null;
});
test('ordinary listed selection cannot acquire unknown-model bypass on a later retry', async () => {
  const type = 'openaiResponses-custom';
  config.providerPools[type].push({
    ...config.providerPools[type][0],
    uuid: 'fixture-not-listed',
    supportedModels: ['different-model']
  });
  manager.initializeProviderStatus();
  const cfg = {
    ...config,
    potluckApiKey: 'fixture-caller',
    potluckKeyData: {
      id: 'fixture-client',
      enabled: true,
      routingMode: 'pool'
    }
  };
  await requestContext.run({}, async () => {
    captureOfficialDirectEntry(cfg, {
      header: type,
      normalizedPath: '/v1/responses'
    }, () => true);
    prepareOfficialDirectRequest(cfg, 'old-model', '/v1/responses');
    const first = await getApiServiceWithFallback(cfg, 'old-model', {
      acquireSlot: true,
      allowedProviderUuids: [config.providerPools[type][0].uuid]
    });
    expect(first.uuid).toBe(config.providerPools[type][0].uuid);
    manager.providerStatus[type][0].config.isHealthy = false;
    await expect(getApiServiceWithFallback(cfg, 'old-model', {
      acquireSlot: true,
      excludeProviderUuids: [first.uuid]
    })).rejects.toMatchObject({
      code: 'PROVIDER_CREDENTIALS_UNAVAILABLE'
    });
    await closeProviderLeaseScope(requestContext.getStore());
    expect(wire).toHaveLength(0);
  });
});
test('listed busy official key cannot make another official key stale whitelist block primary selection', async () => {
  const type = 'openaiResponses-custom';
  config.providerPools[type][0].supportedModels = ['gpt-future-fixture'];
  config.providerPools[type][0].concurrencyLimit = 1;
  config.providerPools[type].push({
    ...config.providerPools[type][0],
    uuid: 'fixture-stale-list',
    supportedModels: ['old-model']
  });
  manager.initializeProviderStatus();
  manager.providerStatus[type][0].state.activeCount = 1;
  const r = await send(type, '/v1/responses');
  expect(r.status).toBe(200);
  expect(wire).toHaveLength(1);
  expect(manager.providerStatus[type][1].config.usageCount).toBe(1);
  manager.providerStatus[type][0].state.activeCount = 0;
});
test('catalog rejects redirect without issuing a second upstream request', async () => {
  replyStatus = 302;
  const r = await list();
  expect(r.status).toBe(502);
  expect(wire.map(p => p.url)).toEqual(['/v1/models']);
});
test('catalog enforces its short request timeout and can recover on a later call', async () => {
  delayCatalog = 5100;
  const r = await list();
  expect(r.status).toBe(502);
  expect(wire).toHaveLength(1);
  delayCatalog = 0;
  expect((await list()).status).toBe(200);
  expect(wire).toHaveLength(2);
}, 8000);
test('catalog cache expires instead of retaining a stale upstream directory', async () => {
  await list();
  expect(wire).toHaveLength(1);
  const now = Date.now();
  const spy = jest.spyOn(Date, 'now').mockReturnValue(now + 6000);
  try {
    await list();
    expect(wire).toHaveLength(2);
  } finally {
    spy.mockRestore();
  }
});
test('fixed directory and compatible-only pool retain prior static models without official upstream calls', async () => {
  const a = await list('openaiResponses-custom', {
    'fixture-routing': 'fixed'
  });
  expect(a.body.data.map(m => m.id)).toEqual(['old-model']);
  manager.providerStatus['openaiResponses-custom'][0].config.OPENAI_BASE_URL = 'https://compatible.invalid/v1';
  const b = await list();
  expect(b.body.data.map(m => m.id)).toEqual(['old-model']);
  expect(wire).toHaveLength(0);
});
test('custom mapping and image tool requests cannot manufacture explicit-direct eligibility', async () => {
  const {
    CONFIG
  } = await import('../src/core/config-manager.js');
  const previous = CONFIG.customModels;
  CONFIG.customModels = [{
    id: 'fixture-alias',
    provider: 'openaiResponses-custom',
    actualModel: 'gpt-future-fixture'
  }];
  try {
    const r = await send('openaiResponses-custom', '/v1/responses', 'fixture-alias');
    expect(r.status).toBeGreaterThanOrEqual(400);
  } finally {
    CONFIG.customModels = previous;
  }
  const image = await send('openaiResponses-custom', '/v1/responses', 'gpt-future-fixture', false, {}, {
    tools: [{
      type: 'image_generation'
    }]
  });
  expect(image.status).toBeGreaterThanOrEqual(400);
  expect(wire).toHaveLength(0);
});

// Permanent regressions from the independent first review.
test.each(['POST','GET'])('review: stale authentication snapshot rejects %s before any upstream request',async method=>{
 const r=method==='POST'?await send('openaiResponses-custom','/v1/responses','gpt-future-fixture',false,{'fixture-stale-auth':'1'}):await list('openaiResponses-custom',{'fixture-stale-auth':'1'});
 expect(r.status).toBeGreaterThanOrEqual(400);expect(wire).toHaveLength(0);
});
test('review: a conflicting credential provider cannot select a different adapter',async()=>{
 const type='openaiResponses-custom';manager.providerStatus[type][0].config.MODEL_PROVIDER='claude-custom';
 const cfg={...config,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-client',enabled:true,routingMode:'pool'}};
 await requestContext.run({},async()=>{
  captureOfficialDirectEntry(cfg,{header:type,normalizedPath:'/v1/responses'},()=>true);prepareOfficialDirectRequest(cfg,'gpt-future-fixture','/v1/responses');
  await expect(getApiServiceWithFallback(cfg,'gpt-future-fixture',{acquireSlot:true})).rejects.toBeDefined();
  expect(manager.providerStatus[type][0].state.activeCount).toBe(0);expect(wire).toHaveLength(0);await closeProviderLeaseScope(requestContext.getStore());
 });
});
test('review: provider prefix acquires the effective pool and cannot release another request slot',async()=>{
 const type='openaiResponses-custom';config.MODEL_PROVIDER='gemini-cli-oauth';manager.providerStatus[type][0].config.concurrencyLimit=1;manager.providerStatus[type][0].state.activeCount=1;
 const r=await send(type,'/v1/responses',type+':gpt-future-fixture',false,{'model-provider':''});
 expect(r.status).toBe(429);expect(wire).toHaveLength(0);expect(manager.providerStatus[type][0].state.activeCount).toBe(1);
 manager.providerStatus[type][0].state.activeCount=0;
});
test.each(['OPENAI_BASE_URL','OPENAI_API_KEY','isDisabled'])('review: queued %s change rejects and returns only its acquired local slot',async field=>{
 const type='openaiResponses-custom';const p=manager.providerStatus[type][0];Object.assign(p.config,{concurrencyLimit:1,queueLimit:1});p.state.activeCount=1;
 const cfg={...config,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-client',enabled:true,routingMode:'pool'}};
 await requestContext.run({},async()=>{
  captureOfficialDirectEntry(cfg,{header:type,normalizedPath:'/v1/responses'},()=>true);prepareOfficialDirectRequest(cfg,'gpt-future-fixture','/v1/responses');
  const pending=getApiServiceWithFallback(cfg,'gpt-future-fixture',{acquireSlot:true,queueTimeout:1000});const rejection=pending.then(()=>null,error=>error);
  for(let n=0;n<100 && p.state.waitingCount!==1;n++)await new Promise(setImmediate);
  expect(p.state.waitingCount).toBe(1);p.config[field]=field==='OPENAI_BASE_URL'?'https://compatible.invalid/v1':field==='OPENAI_API_KEY'?'fixture-rotated':true;
  p.state.activeCount=0;p.state.queue.shift()?.();const failure=await rejection;expect(failure).toBeTruthy();
  expect(p.state.activeCount).toBe(0);expect(p.state.waitingCount).toBe(0);expect(wire).toHaveLength(0);await closeProviderLeaseScope(requestContext.getStore());
 });
 p.state.activeCount=0;
});
test.each(types)('review: model_not_found does not poison healthy credential %s',async type=>{
 manager.maxErrorCount=2;replyStatus=404;replyErrorCode='model_not_found';
 for(let n=0;n<2;n++)expect((await send(type,'/v1/responses')).status).toBe(404);
 const node=manager.providerStatus[type][0].config;expect(node.errorCount||0).toBe(0);expect(node.isHealthy).toBe(true);
 replyStatus=200;expect((await send(type,'/v1/responses','old-model')).status).toBe(200);
});

test.each(['ft:fixture:model:version','openaiResponses-custom:ft:fixture:model:version'])('review P2: preserves colon model %s',async model=>{
 const r=await send('openaiResponses-custom','/v1/responses',model);expect(r.status).toBe(200);expect(wire[0].model).toBe('ft:fixture:model:version');
});
test('review P2: custom directory entries remain visible and separately attributed',async()=>{
 config.customModels=[{id:'fixture-local-alias',provider:'openaiResponses-custom',actualModel:'gpt-future-fixture'}];
 const r=await list();expect(r.status).toBe(200);expect(r.body.data).toEqual(expect.arrayContaining([expect.objectContaining({id:'fixture-local-alias',catalog_source:'configured_custom_model'})]));
});

test.each(types)('review: streaming model_not_found neither poisons %s nor schedules a retry selection',async type=>{
 replyStatus=404;replyErrorCode='model_not_found';const spy=jest.spyOn(manager,'acquireSlotWithFallback');
 for(let n=0;n<2;n++){const r=await send(type,'/v1/responses','gpt-future-fixture',true);expect(r.text).toContain('error');}
 expect(wire).toHaveLength(2);expect(spy).toHaveBeenCalledTimes(2);expect(manager.providerStatus[type][0].config.errorCount||0).toBe(0);expect(manager.providerStatus[type][0].config.isHealthy).toBe(true);spy.mockRestore();
});
test('review: official prefix from sticky OAuth default keeps native OAuth protection scoped to OAuth',async()=>{
 config.MODEL_PROVIDER='openai-codex-oauth';config.CODEX_POTLUCK_STICKY_PROVIDER_ENABLED=true;config.providerPools['openai-codex-oauth']=[];manager.initializeProviderStatus();
 const r=await send('openaiResponses-custom','/v1/responses','openaiResponses-custom:gpt-future-fixture',false,{'model-provider':''});expect(r.status).toBe(200);expect(wire).toHaveLength(1);expect(manager.providerStatus['openaiResponses-custom'][0].state.activeCount).toBe(0);
});
test('review: local slot ownership survives rollback, repeated release, and another request owner',async()=>{
 const type='openaiResponses-custom';const provider=manager.providerStatus[type][0];provider.config.concurrencyLimit=2;
 const first={};const second={};
 await requestContext.run(first,async()=>{await manager.acquireSlot(type,'old-model');});
 await requestContext.run(second,async()=>{await manager.acquireSlot(type,'old-model');});
 expect(provider.state.activeCount).toBe(2);
 await requestContext.run(first,async()=>{await manager.releaseAccountSlot(type,provider.config.uuid);await manager.releaseAccountSlot(type,provider.config.uuid);});
 expect(provider.state.activeCount).toBe(1);await closeProviderLeaseScope(first);expect(provider.state.activeCount).toBe(1);await closeProviderLeaseScope(second);expect(provider.state.activeCount).toBe(0);
});
test('review: genuine invalid authentication still marks the full credential unhealthy',async()=>{
 replyStatus=401;replyErrorCode='invalid_api_key';const r=await send('openaiResponses-custom','/v1/responses');expect(r.status).toBe(401);expect(wire).toHaveLength(1);expect(manager.providerStatus['openaiResponses-custom'][0].config.isHealthy).toBe(false);
});

test('review: adapter construction failure returns acquired local capacity exactly once',async()=>{
 const {registerAdapter,OpenAIResponsesApiServiceAdapter}=await import('../src/providers/adapter.js');const type='openaiResponses-custom';
 registerAdapter(type,class{constructor(){throw new Error('fixture adapter constructor failure');}});
 try{const r=await send(type,'/v1/responses');expect(r.status).toBe(500);expect(wire).toHaveLength(0);expect(manager.providerStatus[type][0].state.activeCount).toBe(0);}finally{registerAdapter(type,OpenAIResponsesApiServiceAdapter);}
});
test('review: coordinated key rotation is rejected and only its own lease is released',async()=>{
 const type='openaiResponses-custom';manager.coordination={acquire:jest.fn(async candidates=>{manager.providerStatus[type][0].config.OPENAI_API_KEY='fixture-rotated';return {...candidates[0],leaseId:'fixture-own-lease'};}),release:jest.fn(async()=>true)};
 const cfg={...config,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-client',enabled:true,routingMode:'pool'}};
 await requestContext.run({},async()=>{
  captureOfficialDirectEntry(cfg,{header:type,normalizedPath:'/v1/responses'},()=>true);prepareOfficialDirectRequest(cfg,'gpt-future-fixture','/v1/responses');
  await expect(getApiServiceWithFallback(cfg,'gpt-future-fixture',{acquireSlot:true})).rejects.toMatchObject({code:'OFFICIAL_OPENAI_ROUTE_CHANGED'});
  expect(manager.coordination.release.mock.calls).toEqual([['fixture-own-lease']]);await closeProviderLeaseScope(requestContext.getStore());expect(manager.coordination.release).toHaveBeenCalledTimes(1);expect(wire).toHaveLength(0);
 });manager.coordination=null;
});
test('review: GET revoked after entry never falls through to an empty-list adapter',async()=>{
 const {getOfficialDirectModelList}=await import('../src/services/openai-official-direct.js');const cfg={...config,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-client',enabled:true,routingMode:'pool'}};let authorized=true;manager.providerStatus['openaiResponses-custom'][0].config.supportedModels=[];
 await requestContext.run({},async()=>{captureOfficialDirectEntry(cfg,{header:'openaiResponses-custom',normalizedPath:'/v1/models'},()=>authorized);authorized=false;await expect(getOfficialDirectModelList(cfg,manager)).rejects.toMatchObject({code:'OFFICIAL_OPENAI_ROUTE_CHANGED'});expect(wire).toHaveLength(0);});
});

test('review: missing original authentication version fails closed for both protocol and catalog',async()=>{
 const {getKeyConfigSyncState}=await import('../src/plugins/api-potluck/key-manager.js');const versionSpy=jest.spyOn(await import('../src/plugins/api-potluck/key-manager.js'),'getKeyConfigSyncState');
 const actual=getKeyConfigSyncState();versionSpy.mockReturnValue({epoch:null,revision:actual.revision});
 try{const a=await send('openaiResponses-custom','/v1/responses');const b=await list();expect(a.status).toBeGreaterThanOrEqual(400);expect(b.status).toBeGreaterThanOrEqual(400);expect(wire).toHaveLength(0);}finally{versionSpy.mockRestore();}
});

test('review: valid manager-only prefix pool still enforces account acquisition',async()=>{
 const type='openaiResponses-custom';config.MODEL_PROVIDER='gemini-cli-oauth';const p=manager.providerStatus[type][0];p.config.concurrencyLimit=1;p.state.activeCount=1;delete config.providerPools[type];
 const r=await send(type,'/v1/responses',type+':gpt-future-fixture',false,{'model-provider':''});expect(r.status).toBe(429);expect(wire).toHaveLength(0);expect(p.state.activeCount).toBe(1);p.state.activeCount=0;
});

test.each([false,true].flatMap(coordinated=>[500,404].map(failure=>[coordinated,failure])))('incremental: recovered non-Map credential cannot obtain unbound unknown-model bypass coordinated=%s failure=%s',async(coordinated,failure)=>{
 const type='openaiResponses-custom';config.providerPools[type].push({...config.providerPools[type][0],uuid:'fixture-recovered-'+fixtureVersion,OPENAI_API_KEY:'fixture-recovered'});manager.initializeProviderStatus();
 const [busy,recovered]=manager.providerStatus[type];busy.config.concurrencyLimit=1;busy.state.activeCount=1;
 Object.assign(recovered.config,{isHealthy:false,scheduledRecoveryTime:new Date(Date.now()-3000).toISOString()});
 const release=jest.fn(async()=>true);
 if(coordinated)manager.coordination={getOpenAIQuotaState:async()=>null,acquire:async candidates=>{const p=candidates.find(p=>p.uuid===recovered.config.uuid);return p?{...p,leaseId:'fixture-recovered-lease'}:null;},release};
 replyStatus=failure;replyErrorCode=failure===404?'model_not_found':'server_error';const result=await send(type,'/v1/responses');expect(result.status).toBeGreaterThanOrEqual(400);expect(wire).toHaveLength(0);expect(busy.state.activeCount).toBe(1);expect(recovered.state.activeCount).toBe(0);expect(recovered.config.errorCount||0).toBe(0);expect(release).not.toHaveBeenCalled();
 manager.coordination=null;busy.state.activeCount=0;
});

test.each(['path','contents'])('incremental: queued official request cancels proxy %s changes and returns its slot',async change=>{
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'official-proxy-queue-'));const a=path.join(dir,'a.json');const b=path.join(dir,'b.json');const entry=port=>JSON.stringify([{id:'fixture-proxy',url:`http://127.0.0.1:${port}`,enabled:true}]);fs.writeFileSync(a,entry(19992));fs.writeFileSync(b,entry(19993));
 const type='openaiResponses-custom';const node=manager.providerStatus[type][0];Object.assign(node.config,{PROXY_ID:'fixture-proxy',PROXY_POOLS_FILE_PATH:a,concurrencyLimit:1,queueLimit:1});node.state.activeCount=1;
 const cfg={...config,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-client',enabled:true,routingMode:'pool'}};
 try{await requestContext.run({},async()=>{captureOfficialDirectEntry(cfg,{header:type,normalizedPath:'/v1/responses'},()=>true);prepareOfficialDirectRequest(cfg,'gpt-future-fixture','/v1/responses');const pending=getApiServiceWithFallback(cfg,'gpt-future-fixture',{acquireSlot:true,queueTimeout:1000}).then(()=>null,error=>error);for(let n=0;n<100&&node.state.waitingCount!==1;n++)await new Promise(setImmediate);expect(node.state.waitingCount).toBe(1);if(change==='path')node.config.PROXY_POOLS_FILE_PATH=b;else fs.writeFileSync(a,entry(19994));node.state.activeCount=0;node.state.queue.shift()?.();expect(await pending).toMatchObject({code:'OFFICIAL_OPENAI_ROUTE_CHANGED'});expect(node.state.activeCount).toBe(0);expect(wire).toHaveLength(0);await closeProviderLeaseScope(requestContext.getStore());});}finally{node.state.activeCount=0;fs.rmSync(a);fs.rmSync(b);fs.rmdirSync(dir);}
});
