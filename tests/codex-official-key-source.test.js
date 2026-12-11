import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanOfficialKeyDatabase } from '../src/services/codex-official-key-scan.js';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { getOfficialKeyTodaySummary } from '../src/plugins/request-audit/api-routes.js';
import { summarizeOfficialKeyRows, officialKeyDayWindow } from '../src/services/codex-official-key-summary.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
const now = Date.parse('2027-03-01T10:00:00Z');
const event = (id, extra = {}) => ({ requestId: id, eventId: id, timestamp: new Date(now).toISOString(),
    request: { toProvider: 'openaiResponses-custom', model: 'gpt-6-sol', billingModel: 'gpt-6-sol' },
    usage: { promptTokens: 1000, cachedTokens: 20, completionTokens: 100, totalTokens: 1100 }, ...extra });
let store, directory;
beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sql-worker-'));
    store = await new GptRequestStore({ dbPath: path.join(directory, 'audit.sqlite') }).init();
});
afterEach(() => { store.close(); fs.rmSync(directory, { recursive: true }); });
const summary = () => scanOfficialKeyDatabase(store.dbPath, now);

test('production SQLite selects only final official Key GPT requests, including direct routes and timestamp ties', async () => {
    store.appendBatch([event('Test-1', { eventId: 'Test-1-old', timestamp: new Date(now - 1000).toISOString() }),
        event('Test-1', { eventId: 'Test-1-new', request: { toProvider: 'openai-codex-oauth' } }),
        event('Test-2'), event('Test-3', { timestamp: '2027-02-28T15:59:59.000Z' }),
        event('Test-4', { request: { toProvider: 'openai-custom', model: 'gpt-image-2' } }),
        event('Test-5', { eventId: 'Test-5-old' }),
        event('Test-5', { eventId: 'Test-5-new', request: { toProvider: 'openai-codex-oauth' } }),
        event('Test-6', { request: { toProvider: 'openai-custom-variant', requestedModel: 'gpt-6-sol', billingModel: 'gpt-6-sol' } })]);
    expect(await summary()).toMatchObject({ available: true, requestCount: 2 });
    expect((await summary()).estimatedUsd).toBeCloseTo(2 * estimateUsageCost(event('x').usage, 'gpt-6-sol', { at: new Date(now).toISOString(), trackDiagnostics: false }).usd, 12);
});

test('production projection keeps complete attempt pricing timestamps across promotion cutoff', async () => {
    const model = 'gpt-6.2-sol-ultrafast';
    const times = ['2027-03-01T07:59:59.999Z', '2027-03-01T08:00:00.000Z', '2027-03-01T08:59:59.999Z', '2027-03-01T09:00:00.001Z'];
    store.appendBatch(times.map((startedAt, i) => event('Test-' + i, {
        request: { toProvider: 'openaiResponses-custom', model, billingModel: model },
        attempts: [{ startedAt, attemptId: 'synthetic-attempt-' + i, sequence: 1 }] })));
    const rows = [...store.queryFinalOfficialKeyEvents(officialKeyDayWindow(now)).rows];
    expect(rows.map(row => row.pricedAt).sort()).toEqual(times);
    expect(rows[0]).not.toHaveProperty('payload_json');
    const expected = times.reduce((sum, at) => sum + estimateUsageCost(event('x').usage, model, { at, trackDiagnostics: false }).usd, 0);
    expect((await summary()).estimatedUsd).toBeCloseTo(expected, 12);
});

test('SQLite scalar projection preserves nested image/cache token fallbacks and per-request normalization', async () => {
    const model = 'gpt-image-2.6-flare';
    const usages = [{ promptTokens: 1000, cachedTokens: 2000, completionTokens: 400, imageOutputTokens: 200,
        totalTokens: 1400, input_tokens_details: { image_tokens: 500, cached_tokens_details: { image_tokens: 300 }, cache_creation_tokens: 20 } },
        { promptTokens: 2000, cachedTokens: 100, completionTokens: 800, imageOutputTokens: 300, imageInputTokens: 400,
            cachedImageInputTokens: 50, totalTokens: 2800, cache_write_tokens: 100 }];
    store.appendBatch(usages.map((usage, i) => event('Test-' + i, { usage,
        request: { toProvider: 'openai-custom', requestedModel: 'gpt-6-sol', billingModel: model } })));
    const expected = usages.reduce((sum, usage) => sum + estimateUsageCost(usage, model, { at: new Date(now).toISOString(), trackDiagnostics: false }).usd, 0);
    expect((await summary()).estimatedUsd).toBeCloseTo(expected, 12);
});

test('missing SQLite data, identity and usage remain unknown rather than fake zeros', async () => {
    expect(await summary()).toMatchObject({ available: false, requestCount: null });
    store.append(event('Test-1', { usage: null }));
    expect(await summary()).toMatchObject({ requestCount: 1, estimatedUsd: null });
    store.append(event('Test-2', { request: { toProvider: null, requestedModel: 'gpt-6-sol' } }));
    expect(await getOfficialKeyTodaySummary({ _gptRequestStore: store }, now)).toMatchObject({ available: false, requestCount: null, estimatedUsd: null });
});
