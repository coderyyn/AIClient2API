import { buildAuditSummary, handleRequestAuditRoutes, setGptDiagnosticsRunner, setGptRequestStore, setRawCaptureController } from '../src/plugins/request-audit/api-routes.js';

describe('request audit api aggregation', () => {
  test('optimized SQLite summary never reads full events and diagnostics use only filtered IDs', async () => {
    const aggregate = buildAuditSummary([{ requestId: 'only', response: { durationMs: 120 }, usage: { promptTokens: 100 } }]);
    const querySummary = jest.fn(() => aggregate), queryAll = jest.fn(() => { throw new Error('full event scan'); });
    const readDiagnostics = jest.fn(async () => ({ only: { primaryReason: 'fixture' } }));
    const queryRequestIds = jest.fn(() => ['only']);
    setGptRequestStore({ querySummary, queryAll, queryRequestIds });
    try {
      const payload = await callRoute('/api/request-audit/summary?keyHash=test&limit=20&cursor=ignored&includeDiagnostics=true', {
        _requestAuditSkipAuth: true,
        _requestAuditStore: {},
        _requestAuditAnalysisStore: { readDiagnostics, readFreshness: async () => ({ status: 'fresh' }) }
      });
      expect(queryAll).not.toHaveBeenCalled();
      expect(querySummary.mock.calls[0][0]).not.toHaveProperty('cursor');
      expect(querySummary.mock.calls[0][0]).not.toHaveProperty('limit');
      expect(queryRequestIds).toHaveBeenCalledWith(querySummary.mock.calls[0][0]);
      expect(readDiagnostics).toHaveBeenCalledWith({ requestIds: ['only'] });
      expect(payload.data.summary).toEqual(aggregate.summary);
      expect(payload.data.diagnosticsSummary).toEqual({ fixture: 1 });
      expect(payload.data.meta.complete).toBe(true);
    } finally { setGptRequestStore(null); }
  });

  test('summary skips request IDs and diagnostics unless explicitly requested', async () => {
    const queryRequestIds = jest.fn(() => { throw new Error('unexpected ID scan'); });
    const readDiagnostics = jest.fn(() => { throw new Error('unexpected diagnostics'); });
    setGptRequestStore({ querySummary: () => buildAuditSummary([]), queryRequestIds });
    try {
      const payload = await callRoute('/api/request-audit/summary', {
        _requestAuditSkipAuth: true, _requestAuditStore: {},
        _requestAuditAnalysisStore: { readDiagnostics, readFreshness: async () => ({status:'missing'}) }
      });
      expect(queryRequestIds).not.toHaveBeenCalled(); expect(readDiagnostics).not.toHaveBeenCalled();
      expect(payload.data.diagnosticsSummary).toEqual({});
    } finally { setGptRequestStore(null); }
  });

  test('cursor pages skip capture failure scan and pass the additional filters', async () => {
    const query = jest.fn(() => ({requests:[],nextCursor:null})), queryCaptureFailures = jest.fn();
    setGptRequestStore({ query, queryCaptureFailures });
    try {
      await callRoute('/api/request-audit/requests?cursor=page2&httpStatus=429&errorClass=LIMIT&queueOutcome=timeout', {
        _requestAuditSkipAuth:true, _requestAuditStore:{},
        _requestAuditAnalysisStore:{readDiagnostics:async()=>({})}
      });
      expect(queryCaptureFailures).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledWith(expect.objectContaining({httpStatus:'429',errorClass:'LIMIT',queueOutcome:'timeout'}));
    } finally { setGptRequestStore(null); }
  });

  test('single request uses JSONL fallback without time bounds', async () => {
    const query = jest.fn(async () => [{requestId:'legacy',detailLevel:'compact'}]);
    const payload = await callRoute('/api/request-audit/requests/legacy?since=2099-01-01', {
      _requestAuditSkipAuth:true, _requestAuditStore:{query},
      _requestAuditAnalysisStore:{readDiagnostics:async()=>({})}
    });
    expect(query).toHaveBeenCalledWith({requestId:'legacy',limit:1});
    expect(payload.data.request.requestId).toBe('legacy');
  });

  test('summarizes usage models accounts and context sections', () => {
    const summary = buildAuditSummary([
      {
        request: { model: 'gpt-5.5', toProvider: 'openai-codex-oauth' },
        account: { providerNameDisplay: 'A' },
        usage: { promptTokens: 1000, cachedTokens: 100, completionTokens: 20, reasoningTokens: 5, totalTokens: 1025 },
        contextBreakdown: { sections: [{ id: 'conversation', calibratedTokens: 800 }, { id: 'tools', calibratedTokens: 200 }] }
      },
      {
        request: { model: 'gpt-5.4-mini', toProvider: 'openai-codex-oauth' },
        account: { providerNameDisplay: 'B' },
        usage: { promptTokens: 500, cachedTokens: 50, completionTokens: 10, reasoningTokens: 0, totalTokens: 510 },
        contextBreakdown: { sections: [{ id: 'conversation', calibratedTokens: 450 }] }
      }
    ]);

    expect(summary.summary).toMatchObject({
      requestCount: 2,
      promptTokens: 1500,
      cachedTokens: 150,
      completionTokens: 30,
      reasoningTokens: 5,
      totalTokens: 1535,
      cacheHitRatio: 0.1
    });
    expect(summary.models['gpt-5.5'].requestCount).toBe(1);
    expect(summary.accounts.A.promptTokens).toBe(1000);
    expect(summary.contextSections.conversation.tokens).toBe(1250);
    expect(summary.outcomeCounts.unknown).toBe(2);
  });

  test('SQLite summary covers the full filtered window without inheriting list limit', async () => {
    const projected = [
      { requestId: 'req-1', status: { outcome: 'success' }, usage: { promptTokens: 100, cachedTokens: 50 } },
      { requestId: 'req-2', status: { outcome: 'http_error' }, usage: { promptTokens: 200, cachedTokens: 0 } }
    ];
    const queryAll = jest.fn(() => projected);
    setGptRequestStore({ queryAll });
    const config = {
      _requestAuditSkipAuth: true,
      GPT_REQUEST_AUDIT_RETENTION_DAYS: 7,
      _requestAuditStore: { query: jest.fn(async () => []) },
      _requestAuditAnalysisStore: {
        readFreshness: jest.fn(async () => ({ status: 'fresh' })),
        readDiagnostics: jest.fn(async () => ({}))
      }
    };
    try {
      const payload = await callRoute('/api/request-audit/summary?since=2026-09-20T00%3A00%3A00.000Z&until=2026-09-21T00%3A00%3A00.000Z&limit=1', config);
      expect(queryAll).toHaveBeenCalledWith(expect.objectContaining({
        since: '2026-09-20T00:00:00.000Z',
        until: '2026-09-21T00:00:00.000Z'
      }));
      expect(queryAll.mock.calls[0][0]).not.toHaveProperty('limit');
      expect(payload.data.summary).toMatchObject({ requestCount: 2, promptTokens: 300, cachedTokens: 50 });
      expect(payload.data.outcomeCounts).toEqual({ success: 1, http_error: 1 });
      expect(payload.data.meta).toEqual({ source: 'gpt_requests_sqlite', retentionDays: 7, complete: true });
    } finally {
      setGptRequestStore(null);
    }
  });

  test('summary reports an incomplete JSONL fallback when SQLite is unavailable', async () => {
    setGptRequestStore(null);
    const query = jest.fn(async () => []);
    const payload = await callRoute('/api/request-audit/summary?limit=1', {
      _requestAuditSkipAuth: true,
      _requestAuditStore: { query },
      _requestAuditAnalysisStore: {
        readFreshness: jest.fn(async () => ({ status: 'missing' })),
        readDiagnostics: jest.fn(async () => ({}))
      }
    });
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ limit: 2000 }));
    expect(payload.data.meta).toMatchObject({ source: 'jsonl_fallback', complete: false });
  });

  test('summarizes priced estimated and missing request costs without repricing legacy events', () => {
    const summary = buildAuditSummary([
      { request: { model: 'gpt-5.5' }, usage: {}, cost: { usd: 0.01, actualUsd: 0.01, estimatedUsd: 0, missingPriceTokens: 0, pricingSource: 'official' } },
      { request: { model: 'gpt-private' }, usage: {}, cost: { usd: 0.02, actualUsd: 0, estimatedUsd: 0.02, estimatedPriceTokens: 500, missingPriceTokens: 0, pricingSource: 'estimated-average' } },
      { request: { model: 'gpt-missing' }, usage: {}, cost: { usd: 0, actualUsd: 0, estimatedUsd: 0, missingPriceTokens: 700, pricingSource: 'missing' } },
      { request: { model: 'legacy' }, usage: {} }
    ]);
    expect(summary.cost).toEqual({
      usd: 0.03, actualUsd: 0.01, estimatedUsd: 0.02,
      pricedRequestCount: 1, estimatedRequestCount: 1, missingPriceRequestCount: 1,
      estimatedPriceTokens: 500, missingPriceTokens: 700
    });
  });

  test('summarizes request durations while ignoring legacy records without timing', () => {
    const summary = buildAuditSummary([
      { request: { model: 'gpt-5.5' }, response: { durationMs: 100 }, usage: {} },
      { request: { model: 'gpt-5.5' }, response: { durationMs: 300 }, usage: {} },
      { request: { model: 'gpt-5.5' }, response: {}, usage: {} }
    ]);

    expect(summary.timing).toEqual({
      count: 2,
      p50: 100,
      p95: 300,
      p99: 300,
      max: 300,
      average: 200
    });
  });

  test('summary includes analysis freshness and diagnostic counts', async () => {
    const payload = await callRoute('/api/request-audit/summary?includeDiagnostics=true', {
      _requestAuditSkipAuth: true,
      _requestAuditStore: {
        query: jest.fn(async () => [{ requestId: 'req-1', usage: { promptTokens: 1000, cachedTokens: 10 } }])
      },
      _requestAuditAnalysisStore: {
        readFreshness: jest.fn(async () => ({ status: 'fresh', generatedAt: '2026-06-24T06:10:00.000Z', staleSeconds: 60 })),
        readDiagnostics: jest.fn(async () => ({
          'req-1': { requestId: 'req-1', primaryReason: 'prefix_changed' }
        }))
      }
    });

    expect(payload.success).toBe(true);
    expect(payload.data.analysisFreshness.status).toBe('fresh');
    expect(payload.data.diagnosticsSummary.prefix_changed).toBe(1);
  });

  test('requests attach materialized diagnosis when available', async () => {
    const payload = await callRoute('/api/request-audit/requests', {
      _requestAuditSkipAuth: true,
      _requestAuditStore: {
        query: jest.fn(async () => [{ requestId: 'req-1', usage: { promptTokens: 1000, cachedTokens: 10 } }])
      },
      _requestAuditAnalysisStore: {
        readFreshness: jest.fn(async () => ({ status: 'fresh', generatedAt: '2026-06-24T06:10:00.000Z', staleSeconds: 60 })),
        readDiagnostics: jest.fn(async () => ({
          'req-1': { requestId: 'req-1', primaryReason: 'tools_changed' }
        }))
      }
    });

    expect(payload.data.requests[0].diagnosis.primaryReason).toBe('tools_changed');
  });

  test('SQLite projection response exposes cursor and request detail with attempts', async () => {
    const projected = {
      requestId: 'req-sqlite', timestamp: '2026-09-20T00:00:00.000Z',
      request: { requestedModel: 'gpt-5.5', outboundModel: 'gpt-5.5', upstreamResponseModel: 'gpt-5.4', modelMismatch: true },
      attempts: [{ attemptId: 'attempt-1', sequence: 1 }]
    };
    setGptRequestStore({
      query: jest.fn(() => ({ requests: [projected], nextCursor: 'next-page' })),
      get: jest.fn(() => projected)
    });
    const config = {
      _requestAuditSkipAuth: true,
      _requestAuditStore: { query: jest.fn(async () => []) },
      _requestAuditAnalysisStore: { readDiagnostics: jest.fn(async () => ({})) }
    };
    try {
      const list = await callRoute('/api/request-audit/requests?modelMismatch=true&credential=sha256%3Aabc', config);
      expect(list.data.nextCursor).toBe('next-page');
      expect(list.data.requests[0].request.modelMismatch).toBe(true);
      const detail = await callRoute('/api/request-audit/requests/req-sqlite', config);
      expect(detail.data.request.attempts[0].attemptId).toBe('attempt-1');
    } finally {
      setGptRequestStore(null);
    }
  });

  test('diagnostic routes create list inspect and cancel runs', async () => {
    const run = { runId: 'run-1', status: 'queued' };
    setGptDiagnosticsRunner({
      capabilities: () => ({ testVersion: 'gpt-diagnostics-v4', maxTargets: 10, models: ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'],
        defaultTests: ['modeltrace'], perCredential: { requestCount: 9, maxOutputTokens: 73728 } }),
      create: jest.fn(async () => run), list: jest.fn(() => [run]), get: jest.fn(() => run), cancel: jest.fn(async () => ({ ...run, status: 'cancelled' }))
    });
    const config = { _requestAuditSkipAuth: true };
    try {
      expect((await callRoute('/api/gpt-diagnostics/capabilities', config)).data).toMatchObject({
        testVersion: 'gpt-diagnostics-v4', maxTargets: 10, models: ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'],
        defaultTests: ['modeltrace'], perCredential: { requestCount: 9, maxOutputTokens: 73728 }
      });
      const retired = await callRoute('/api/gpt-diagnostics/runs/run-1/score', config, 'POST', { score: 3 }, 410);
      expect(retired.error.message).toContain('retired');
      const created = await callRoute('/api/gpt-diagnostics/runs', config, 'POST', { targets: [{ providerUuid: 'p1', model: 'gpt-5.5' }] }, 202);
      expect(created.data.run.runId).toBe('run-1');
      expect((await callRoute('/api/gpt-diagnostics/runs', config)).data.runs).toHaveLength(1);
      expect((await callRoute('/api/gpt-diagnostics/runs/run-1', config)).data.run.status).toBe('queued');
      expect((await callRoute('/api/gpt-diagnostics/runs/run-1/cancel', config, 'POST', {})).data.run.status).toBe('cancelled');
    } finally {
      setGptDiagnosticsRunner(null);
    }
  });

  test('passes client ip and original path filters to the audit store', async () => {
    const query = jest.fn(async () => []);
    await callRoute('/api/request-audit/requests?clientIp=119.123.77.234&path=%2Fopenai-codex-oauth%2Fv1%2Fchat%2Fcompletions', {
      _requestAuditSkipAuth: true,
      _requestAuditStore: { query },
      _requestAuditAnalysisStore: {
        readDiagnostics: jest.fn(async () => ({}))
      }
    });

    expect(query).toHaveBeenCalledWith(expect.objectContaining({
      clientIp: '119.123.77.234',
      path: '/openai-codex-oauth/v1/chat/completions'
    }));
  });

  test('raw capture status exposes scoped capture settings and file count', async () => {
    const controller = {
      getStatus: jest.fn(() => ({
        enabled: true,
        keyHashes: ['sha256:abcdef1234567890'],
        ttlMinutes: 30,
        maxBytes: 2097152,
        dir: 'configs/request-audit-raw',
        fileCount: 2
      })),
      updateOptions: jest.fn()
    };
    setRawCaptureController(controller);

    const payload = await callRoute('/api/request-audit/raw-capture', { _requestAuditSkipAuth: true });

    expect(payload.success).toBe(true);
    expect(payload.data).toMatchObject({
      enabled: true,
      keyHashes: ['sha256:abcdef1234567890'],
      ttlMinutes: 30,
      maxBytes: 2097152,
      fileCount: 2
    });
  });

  test('raw capture update validates key hashes and updates runtime config', async () => {
    const controller = {
      getStatus: jest.fn(() => ({ enabled: false, keyHashes: [], ttlMinutes: 60, maxBytes: 1048576 })),
      updateOptions: jest.fn()
    };
    const config = {
      _requestAuditSkipConfigPersist: true,
      _requestAuditSkipAuth: true,
      REQUEST_AUDIT_RAW_CAPTURE_ENABLED: false,
      REQUEST_AUDIT_RAW_CAPTURE_KEY_HASHES: []
    };
    setRawCaptureController(controller);

    const payload = await callRoute('/api/request-audit/raw-capture', config, 'POST', {
      enabled: true,
      keyHashes: ['sha256:abcdef1234567890'],
      durationMinutes: 15,
      maxBytes: 2097152,
      maxFiles: 100,
      maxTotalBytes: 100 * 1024 * 1024
    });

    expect(payload.success).toBe(true);
    expect(config.REQUEST_AUDIT_RAW_CAPTURE_ENABLED).toBe(true);
    expect(config.REQUEST_AUDIT_RAW_CAPTURE_KEY_HASHES).toEqual(['sha256:abcdef1234567890']);
    expect(controller.updateOptions).toHaveBeenCalledWith({
      enabled: true,
      keyHashes: ['sha256:abcdef1234567890'],
      ttlMinutes: 15,
      durationMinutes: 15,
      expiresAt: expect.any(String),
      maxBytes: 2097152,
      maxFiles: 100,
      maxTotalBytes: 100 * 1024 * 1024
    }, { publish: true });
  });

  test('raw capture update limits scope to two keys and sixty minutes', async () => {
    setRawCaptureController({ getStatus: jest.fn(), updateOptions: jest.fn() });
    const payload = await callRoute('/api/request-audit/raw-capture', {
      _requestAuditSkipConfigPersist: true,
      _requestAuditSkipAuth: true
    }, 'POST', {
      enabled: true,
      keyHashes: [
        'sha256:aaaaaaaaaaaaaaaa',
        'sha256:bbbbbbbbbbbbbbbb',
        'sha256:cccccccccccccccc'
      ],
      durationMinutes: 120
    }, 400);

    expect(payload.success).toBe(false);
    expect(payload.error.message).toContain('two');
  });

  test('raw capture update rejects invalid key hash', async () => {
    setRawCaptureController({ getStatus: jest.fn(), updateOptions: jest.fn() });

    const payload = await callRoute('/api/request-audit/raw-capture', { _requestAuditSkipConfigPersist: true, _requestAuditSkipAuth: true }, 'POST', {
      enabled: true,
      keyHashes: ['maki_secret_key']
    }, 400);

    expect(payload.success).toBe(false);
    expect(payload.error.message).toContain('key hash');
  });

  test('raw capture endpoint requires admin auth by default', async () => {
    setRawCaptureController({ getStatus: jest.fn(), updateOptions: jest.fn() });

    const payload = await callRoute('/api/request-audit/raw-capture', {}, 'GET', null, 401);

    expect(payload.success).toBe(false);
    expect(payload.error.code).toBe('UNAUTHORIZED');
  });

  test.each([
    '/api/request-audit/summary',
    '/api/request-audit/requests'
  ])('%s requires admin auth by default', async path => {
    const payload = await callRoute(path, {}, 'GET', null, 401);

    expect(payload.success).toBe(false);
    expect(payload.error.code).toBe('UNAUTHORIZED');
  });
});

async function callRoute(path, config, method = 'GET', requestBody = null, expectedStatus = 200) {
  let statusCode = null;
  let responseBody = '';
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    end(value) {
      responseBody = value;
    }
  };
  const req = {
    url: path,
    headers: {},
    on(event, callback) {
      if (event === 'data' && requestBody !== null) {
        process.nextTick(() => callback(Buffer.from(JSON.stringify(requestBody))));
      }
      if (event === 'end') {
        process.nextTick(callback);
      }
      return this;
    },
    resume() {},
    destroy() {}
  };

  const routePath = new URL(path, 'http://localhost').pathname;
  await handleRequestAuditRoutes(method, routePath, req, res, config);
  expect(statusCode).toBe(expectedStatus);
  return JSON.parse(responseBody);
}
