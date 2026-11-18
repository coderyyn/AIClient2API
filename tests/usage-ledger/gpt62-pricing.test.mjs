import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateAuditEvents } from '../../scripts/usage-ledger/daily-usage-ledger.mjs';

for (const [model, rate] of [['gpt-6.2-astra', 8], ['gpt-6.2-sol', 2]]) {
  test(`${model} aggregates separate Ultrafast rates on the same Beijing day`, () => {
    const timestamps = ['2027-03-01T07:59:59.999Z', '2027-03-01T08:00:00Z'];
    const events = timestamps.map((startedAt, index) => ({
      timestamp: '2027-03-01T08:00:01Z',
      beijingDate: '2027-03-01',
      beijingHour: '16',
      requestId: `test-${index}`,
      request: { toProvider: 'openai-codex-oauth', actualModel: model, billingModel: `${model}-ultrafast` },
      account: { providerUuidHash: 'test-account' },
      attempts: [{ startedAt }],
      usage: { promptTokens: 1_000_000, totalTokens: 1_000_000 },
    }));
    const { dailyRows, hourlyRows } = aggregateAuditEvents(events, { from: '2027-03-01', to: '2027-03-01' });
    for (const rows of [dailyRows, hourlyRows]) {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].model, `${model}-ultrafast`);
      assert.equal(rows[0].cost.actualUsd, rate * (3 + 6));
    }
  });
}
