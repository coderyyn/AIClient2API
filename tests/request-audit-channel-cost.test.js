import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { buildAuditSummary, handleRequestAuditRoutes, setGptRequestStore } from '../src/plugins/request-audit/api-routes.js';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';

const subscription = 'openai-codex-oauth', official = 'openaiResponses-custom';
const usage = { promptTokens: 300000, cachedTokens: 100000, completionTokens: 1000, totalTokens: 301000 };
const oldCost = { usd: 3.34, actualUsd: 3.34, estimatedUsd: 0, estimatedPriceTokens: 0, missingPriceTokens: 0, pricingSource: 'legacy', pricingVersion: 'old', priceMultiplier: 1 };
const historical = (id, provider = subscription, model = 'gpt-6.3-astra') => ({
  requestId: id, timestamp: '2026-12-16T02:00:00.000Z',
  request: { model, requestedModel: model, billingModel: model, toProvider: provider, path: '/v1/responses' },
  account: { accountEmail: 'synthetic@example.invalid' }, status: { outcome: 'success' },
  usage: { ...usage }, cost: { ...oldCost }, attempts: []
});
async function route(url, events) {
  let payload;
  const res = { writeHead() {}, end(value) { payload = JSON.parse(value); } };
  await handleRequestAuditRoutes('GET', url.split('?')[0], { url }, res, {
    _requestAuditSkipAuth: true, _requestAuditStore: { query: async () => events },
    _requestAuditAnalysisStore: { readDiagnostics: async () => ({}), readFreshness: async () => ({}) }
  });
  return payload.data;
}

describe('request audit actual channel costs', () => {
  test.each([[subscription, official, 3.34], [official, subscription, 1.68]])(
    'failed %s cannot determine successful %s price', (failed, success, usd) => {
      const event = buildRequestAuditEvent({ model: 'gpt-6.3-astra', toProvider: failed,
        requestAttempts: [
          { providerType: failed, outboundModel: 'gpt-6.3-astra', status: 'error', serviceTier: 'priority' },
          { providerType: success, outboundModel: 'gpt-6.3-astra', status: 'success', serviceTier: 'default' }
        ], usage, response: { httpStatus: 200, completed: true } });
      expect(event.request.toProvider).toBe(success);
      expect(event.cost.usd).toBeCloseTo(usd, 9);
    });

  test('trailing failure and stale mixed selection cannot replace successful billing model', () => {
    const event = buildRequestAuditEvent({ model: 'gpt-6.3-astra', toProvider: official,
      usagePricingModel: 'gpt-6.3-astra-fast', _modelRouting: { gptMixed: { selectedProviderType: official } },
      requestAttempts: [
        { providerType: subscription, outboundModel: 'gpt-6.3-astra', status: 'success', serviceTier: 'default' },
        { providerType: official, outboundModel: 'gpt-6.2-sol', status: 'error', serviceTier: 'priority' }
      ], usage });
    expect(event.request).toMatchObject({ toProvider: subscription, billingModel: 'gpt-6.3-astra', outboundModel: 'gpt-6.3-astra' });
    expect(event.cost.usd).toBeCloseTo(1.68, 9);
  });

  test.each([[subscription, 3.36], [official, 6.68], ['openai-custom', 6.68]])('Fast uses actual model for %s', (provider, usd) => {
    const event = buildRequestAuditEvent({ model: 'gpt-6.3-astra', toProvider: provider,
      requestAttempts: [{ providerType: provider, outboundModel: 'gpt-6.3-astra', serviceTier: 'priority', status: 'success' }], usage });
    expect(event.request.billingModel).toBe('gpt-6.3-astra-fast');
    expect(event.cost.usd).toBeCloseTo(usd, 9);
  });

  test('bounded attempt storage cannot hide the actual final success', () => {
    const requestAttempts = Array.from({ length: 50 }, () => ({ providerType: official, outboundModel: 'gpt-6.3-astra', status: 'error' }));
    requestAttempts.push({ providerType: subscription, outboundModel: 'gpt-6.3-astra', status: 'success' });
    const event = buildRequestAuditEvent({ model: 'gpt-6.3-astra', toProvider: official, requestAttempts, usage });
    expect(event.attempts).toHaveLength(50);
    expect(event.request.toProvider).toBe(subscription);
    expect(event.cost.usd).toBeCloseTo(1.68, 9);
  });

  test('JSONL list, detail and summary reprice eligible history without mutation', async () => {
    const rows = [historical('sub'), historical('api', official), historical('fast', subscription, 'gpt-6.3-astra-fast')];
    const original = JSON.stringify(rows);
    setGptRequestStore(null);
    expect(buildAuditSummary(rows).cost.usd).toBeCloseTo(8.38, 9);
    const list = await route('/api/request-audit/requests', rows);
    list.requests.forEach((row, index) => expect(row.cost.usd).toBeCloseTo([1.68, 3.34, 3.36][index], 9));
    expect((await route('/api/request-audit/requests/sub', [rows[0]])).request.cost.usd).toBeCloseTo(1.68, 9);
    expect(JSON.stringify(rows)).toBe(original);
  });

  test('non-target or incomplete historical fields remain unchanged', () => {
    const rows = [historical('other', 'openai-custom'), historical('model', subscription, 'gpt-6.2-sol'),
      { ...historical('missing'), usage: { totalTokens: 301000 } },
      { ...historical('aggregate'), usage: { ...usage, requestCount: 2 } },
      { ...historical('no-model'), request: { toProvider: subscription, model: 'gpt-6.3-astra' } }];
    expect(buildAuditSummary(rows).cost.usd).toBeCloseTo(3.34 * rows.length, 9);
  });

  test.each([[subscription, official, 3.34], [official, subscription, 1.68]])(
    'historical JSONL and SQLite use the last successful attempt after %s switches to %s', async (initial, final, expected) => {
      const row = historical('historical-retry', initial);
      row.attempts = [initial, final, initial].map((providerType, i) => ({
        attemptId: 'test-' + i, sequence: i + 1, status: i === 1 ? 'success' : 'error', providerType
      }));
      const store = await new GptRequestStore({ dbPath: ':memory:' }).init();
      try {
        store.append(row);
        expect(buildAuditSummary([row]).cost.usd).toBeCloseTo(expected, 10);
        expect(store.querySummary().cost.usd).toBeCloseTo(expected, 10);
        expect(store.query().requests[0].cost.usd).toBeCloseTo(expected, 10);
        expect(store.get(row.requestId).cost.usd).toBeCloseTo(expected, 10);
      } finally { store.close(); }
    });

  test('SQLite filtered aggregate equals JSONL and details without full-event scan or history writes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'audit-channel-cost-'));
    let store;
    try {
      store = await new GptRequestStore({ dbPath: path.join(dir, 'audit.sqlite') }).init();
      const rows = [historical('sub'), historical('api', official), historical('fast', subscription, 'gpt-6.3-astra-fast'),
        historical('sub-variant', subscription + '-team'),
        historical('other', 'openai-custom'), historical('model', subscription, 'gpt-6.2-sol'),
        { ...historical('missing'), usage: { totalTokens: 301000 } },
        { ...historical('aggregate'), usage: { ...usage, requestCount: 2 } },
        { ...historical('scalar'), usage: 'legacy-no-usage' },
        { ...historical('no-model'), request: { toProvider: subscription, model: 'gpt-6.3-astra' } }];
      store.appendBatch(rows);
      const before = store.db.prepare('SELECT payload_json FROM gpt_requests ORDER BY request_id').all();
      store.queryAll = () => { throw new Error('full-event scan'); };
      for (const filters of [{}, { provider: subscription }, { requestId: 'sub' }, { since: '2099-01-01' }]) {
        const selected = rows.filter(row => (!filters.provider || row.request.toProvider === filters.provider)
          && (!filters.requestId || row.requestId === filters.requestId) && !filters.since);
        expect(store.querySummary(filters).cost.usd).toBeCloseTo(buildAuditSummary(selected).cost.usd, 9);
      }
      expect(store.get('sub').cost.usd).toBeCloseTo(1.68, 9);
      expect(store.get('fast').cost.usd).toBeCloseTo(3.36, 9);
      expect(store.query({ requestId: 'sub' }).requests[0].cost.usd).toBeCloseTo(1.68, 9);
      expect(store.db.prepare('SELECT payload_json FROM gpt_requests ORDER BY request_id').all()).toEqual(before);
    } finally { store?.close(); await rm(dir, { recursive: true }); }
  });
});
