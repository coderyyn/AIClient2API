import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateAuditEvents, buildDailyRowsFromSqliteRows, buildDailyRowsFromPotluck, buildHourlyRowsFromPotluck, PRICING_VERSION } from '../../scripts/usage-ledger/daily-usage-ledger.mjs';
import { createLedgerRangeAggregator } from '../../src/plugins/api-potluck/ledger-range-stats.js';
import { estimateUsageCost } from '../../src/plugins/api-potluck/cost-estimator.js';

const model = 'gpt-6.3-astra';
const event = (input, cached, index = 0, suffix = '') => ({
    timestamp: '2026-12-12T08:00:00Z', beijingDate: '2026-12-12', beijingHour: '16', requestId: `synthetic-${index}`,
    request: { toProvider: 'openai-codex-oauth', actualModel: model, billingModel: model + suffix },
    account: { providerUuidHash: 'synthetic' },
    usage: { promptTokens: input, cachedTokens: cached, completionTokens: 1000, totalTokens: input + 1000 }
});

test('same email on both channels stays separate, even with a retry and stale stored subscription prices', () => {
    const events = [event(300000, 260000, 1), event(300000, 260000, 2), event(1000, 0, 3)];
    for (const item of events) item.account.accountEmail = 'same@example.invalid';
    for (const item of events.slice(1)) item.request.toProvider = 'openaiResponses-custom';
    events[0].request.toProvider = 'openaiResponses-custom';
    events[0].attempts = [
        { providerType: 'openaiResponses-custom', status: 'error' },
        { providerType: 'openai-codex-oauth', status: 'success' }
    ];
    const { dailyRows } = aggregateAuditEvents(events);
    assert.equal(dailyRows.length, 2);
    const sub = dailyRows.find(row => row.provider === 'openai-codex-oauth');
    const api = dailyRows.find(row => row.provider === 'openaiResponses-custom');
    assert.ok(Math.abs(sub.cost.actualUsd - 0.464) < 1e-12);
    assert.ok(Math.abs(api.cost.actualUsd - 0.956) < 1e-12);
    // An older ledger entry can have the same model price version but the wrong channel policy.
    delete sub.usage.contextPricing;
    sub.cost.usd = sub.cost.actualUsd = 0.908;
    api.pricingVersion = 'prior';
    const agg = createLedgerRangeAggregator();
    dailyRows.forEach(row => agg.addRow(row));
    const { summary, providers, accounts, models } = agg.result();
    assert.equal(Object.keys(accounts).length, 2);
    assert.equal(summary.requestCount, 3);
    assert.ok(Math.abs(providers['openai-codex-oauth'].cost.usd - 0.464) < 1e-12);
    assert.ok(Math.abs(summary.cost.actualUsd - 1.42) < 1e-12);
    assert.equal(models[model].cost.usd, summary.cost.usd);
    assert.equal(sub.cost.usd, 0.908);
});

test('legacy aggregate mixed with new detail keeps the new API premium and labels only the unknown remainder', () => {
    const [row] = aggregateAuditEvents([{
        ...event(300000, 260000), request: { actualModel: model, toProvider: 'openaiResponses-custom' }
    }]).dailyRows;
    const usage = { ...row.usage, requestCount: 3, promptTokens: 600000, completionTokens: 3000, totalTokens: 603000 };
    const day = { models: { [model]: usage }, accounts: { api: { provider: row.provider, providerUuid: 'api', models: { [model]: usage } } } };
    const [result] = buildDailyRowsFromSqliteRows([{ key_ref: 'synthetic', usage_date: row.date, day_json: day }]);
    assert.ok(Math.abs(result.cost.actualUsd - 0.908) < 1e-12);
    assert.ok(Math.abs(result.cost.estimatedUsd - 2.48) < 1e-12);
    assert.equal(result.cost.estimatedPriceTokens, 302000);
    assert.ok(Math.abs(result.cost.usd - 3.388) < 1e-12);
});
test('daily and hourly audit rows honor the billed model after a 6.3 remap', () => {
    for (const actualModel of [model, model + '-fast']) {
        const entry = event(1000, 200);
        entry.request.actualModel = actualModel;
        entry.request.billingModel = 'gpt-5.6-sol';
        const { dailyRows, hourlyRows } = aggregateAuditEvents([entry]);
        for (const row of [dailyRows[0], hourlyRows[0]]) {
            assert.equal(row.model, 'gpt-5.6-sol');
            assert.ok(Math.abs(row.cost.actualUsd - (800 * 4 + 200 * 0.4 + 1000 * 20) / 1e6) < 1e-12);
        }
    }
});
for (const suffix of ['', '-fast']) {
    test(`ledger uses actual upstream for the 272k boundary, including cache ${suffix}`, () => {
        for (const input of [272000, 272001]) {
          for (const provider of ['openai-codex-oauth', 'openaiResponses-custom']) {
            const entry = event(input, 260000, 0, suffix);
            entry.request.toProvider = provider;
            entry.request.fromProvider = provider === 'openai-codex-oauth' ? 'openaiResponses-custom' : 'openai-codex-oauth';
            const result = aggregateAuditEvents([entry], { from: '2026-12-12', to: '2026-12-12' });
            const expected = (input === 272000 ? 0.24 : provider === 'openai-codex-oauth' ? 0.240008 : 0.460016) * (suffix ? 2 : 1);
            assert.ok(Math.abs(estimateUsageCost(entry.usage, model + suffix, { provider }).actualUsd - expected) < 1e-12);
            assert.ok(Math.abs(result.dailyRows[0].cost.actualUsd - expected) < 1e-12);
            assert.ok(Math.abs(result.hourlyRows[0].cost.actualUsd - expected) < 1e-12);
          }
        }
    });
    test(`two 150k requests never become a long request in range aggregation ${suffix}`, () => {
        const entries = [event(150000, 0, 0, suffix), event(150000, 0, 1, suffix)];
        const { dailyRows } = aggregateAuditEvents(entries, { from: '2026-12-12', to: '2026-12-12' });
        assert.equal(dailyRows[0].usage.requestCount, 2);
        assert.equal(dailyRows[0].pricingVersion, PRICING_VERSION);
        const aggregator = createLedgerRangeAggregator();
        dailyRows.forEach(row => aggregator.addRow(row));
        const expected = entries.reduce((sum, entry) => sum + estimateUsageCost(entry.usage, model + suffix).actualUsd, 0);
        assert.ok(Math.abs(aggregator.result().summary.cost.actualUsd - expected) < 1e-12);
        const unknown = estimateUsageCost({ requestCount: 2, promptTokens: 300000, completionTokens: 2000 }, model + suffix);
        assert.equal(unknown.actualUsd, 0);
        assert.equal(unknown.estimationMethod, 'standard-rate-without-request-lengths');
    });
}
