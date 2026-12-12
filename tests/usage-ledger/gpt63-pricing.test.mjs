import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateAuditEvents, PRICING_VERSION } from '../../scripts/usage-ledger/daily-usage-ledger.mjs';
import { createLedgerRangeAggregator } from '../../src/plugins/api-potluck/ledger-range-stats.js';
import { estimateUsageCost } from '../../src/plugins/api-potluck/cost-estimator.js';

const model = 'gpt-6.3-astra';
const event = (input, cached, index = 0, suffix = '') => ({
    timestamp: '2026-12-12T08:00:00Z', beijingDate: '2026-12-12', beijingHour: '16', requestId: `synthetic-${index}`,
    request: { toProvider: 'openai-codex-oauth', actualModel: model, billingModel: model + suffix },
    account: { providerUuidHash: 'synthetic' },
    usage: { promptTokens: input, cachedTokens: cached, completionTokens: 1000, totalTokens: input + 1000 }
});
for (const suffix of ['', '-fast']) {
    test(`ledger and estimator share exact boundary/cache rates ${suffix}`, () => {
        for (const input of [272000, 272001]) {
            const entry = event(input, 260000, 0, suffix);
            const result = aggregateAuditEvents([entry], { from: '2026-12-12', to: '2026-12-12' });
            const expected = estimateUsageCost(entry.usage, model + suffix).actualUsd;
            assert.ok(Math.abs(result.dailyRows[0].cost.actualUsd - expected) < 1e-12);
            assert.ok(Math.abs(result.hourlyRows[0].cost.actualUsd - expected) < 1e-12);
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
