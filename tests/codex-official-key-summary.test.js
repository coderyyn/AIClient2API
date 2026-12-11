import { summarizeOfficialKeyRows } from '../src/services/codex-official-key-summary.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
const now = Date.parse('2027-03-01T10:00:00Z');
const row = extra => ({ provider: 'openaiResponses-custom', model: 'gpt-6-sol', pricedAt: new Date(now).toISOString(),
    usageType: 'object', promptTokens: 1000, completionTokens: 100, totalTokens: 1100, ...extra });
const summarize = rows => summarizeOfficialKeyRows({ hasData: true, rows }, now);

test('prices each request at its complete timestamp across real 08Z and reproduced 09Z promotion boundaries', () => {
    const model = 'gpt-6.2-sol-ultrafast';
    const rows = ['2027-03-01T07:59:59.999Z', '2027-03-01T08:00:00.000Z',
        '2027-03-01T08:59:59.999Z', '2027-03-01T09:00:00.001Z'].map(pricedAt => row({ model, pricedAt }));
    const costs = rows.map(value => estimateUsageCost(value, model, { at: value.pricedAt, trackDiagnostics: false }).usd);
    expect(costs[1]).toBeCloseTo(costs[0] * 2, 12);
    expect(summarize(rows)).toMatchObject({ available: true, requestCount: 4 });
    expect(summarize(rows).estimatedUsd).toBeCloseTo(costs.reduce((sum, cost) => sum + cost, 0), 12);
    expect(summarize(rows.slice(2)).estimatedUsd).toBeCloseTo(costs[2] + costs[3], 12);
});

test('preserves per-request long-context and image/cache token normalization', () => {
    const rows = [row({ model: 'gpt-6.2-sol-ultrafast', promptTokens: 100, cachedTokens: 1000, completionTokens: 10 }),
        row({ model: 'gpt-6.2-sol-ultrafast', promptTokens: 300000, cachedTokens: 125000, completionTokens: 1000 })];
    const expected = rows.reduce((sum, value) => sum + estimateUsageCost(value, value.model,
        { at: value.pricedAt, trackDiagnostics: false }).usd, 0);
    expect(summarize(rows).estimatedUsd).toBeCloseTo(expected, 12);
});

test('missing data or identity is unknown; known zero Key requests is zero', () => {
    expect(summarizeOfficialKeyRows({ hasData: false, rows: [] }, now)).toMatchObject({ available: false, requestCount: null, estimatedUsd: null });
    expect(summarizeOfficialKeyRows({ hasData: true, incomplete: true, rows: [] }, now)).toMatchObject({ available: false, requestCount: null });
    expect(summarize([])).toMatchObject({ available: true, requestCount: 0, estimatedUsd: 0 });
});

test.each([{ usageType: null }, { model: null }, { model: 'gpt-synthetic-unpriced' }, { captureStatus: 'failed' },
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 }])('unpriceable row returns unknown cost: %p', extra => {
    expect(summarize([row(extra)])).toMatchObject({ available: true, requestCount: 1, estimatedUsd: null, missingCostCount: 1 });
});
