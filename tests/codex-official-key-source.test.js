import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanOfficialKeyDatabase } from '../src/services/codex-official-key-scan.js';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { getOfficialKeyTodaySummary } from '../src/plugins/request-audit/api-routes.js';
import { summarizeOfficialKeyRows, officialKeyDayWindow } from '../src/services/codex-official-key-summary.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import auditPlugin from '../src/plugins/request-audit/index.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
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

const rejected = (id, extra = {}) => buildRequestAuditEvent({ requestId: id, eventId: id,
    timestamp: new Date(now).toISOString(), model: 'gpt-6-sol',
    outcome: 'admission_rejected', response: { httpStatus: 429, completed: true }, ...extra });

test('an unmetered refusal before dispatch survives the runtime bridge without hiding official charges', async () => {
    const records = [];
    await auditPlugin.init({ _requestAuditExecutionLocalOnly: true,
        _requestAuditStore: { append: async row => records.push(row) },
        _requestAuditRawCaptureStore: {}, GPT_REQUEST_AUDIT_DB_PATH: path.join(directory, 'hook.sqlite') });
    try {
        const messages = [];
        const bridge = new RuntimeHookBridge({ send: message => messages.push(JSON.parse(JSON.stringify(message))) });
        const base = { model: 'gpt-6-sol', _requestAuditLifecycle: true };
        const charged = { ...base, requestId: 'charged', toProvider: 'openaiResponses-custom',
            response: { httpStatus: 200, completed: true } };
        await bridge.handle('onUnaryResponse', { ...charged,
            nativeResponse: { usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } } });
        await bridge.handle('onContentGenerated', charged);
        await bridge.handle('onRequestCompleted', charged);
        await bridge.handle('onRequestCompleted', { ...base, requestId: 'refused', outcome: 'admission_rejected',
            response: { httpStatus: 429, completed: true } });
        for (const wire of messages) {
            await auditPlugin.hooks[wire.hookName]({ ...wire.args[0], _runtimeEventId: wire.eventId });
        }
        expect(records).toHaveLength(2);
        expect(records[0].usage).toMatchObject({ known: true, totalTokens: 1100 });
        expect(records[1]).toMatchObject({ usage: { known: false, totalTokens: 0 },
            account: { attribution: 'none-before-selection' }, attempts: [] });
        const rows = records.map(record => ({ ...record, timestamp: new Date(now).toISOString() }));
        store.appendBatch([rows[0]]);
        const before = await summary();
        expect(before).toMatchObject({ available: true, requestCount: 1, missingCostCount: 0 });
        expect(before.estimatedUsd).toBeGreaterThan(0);
        store.appendBatch([rows[1]]);
        expect(await summary()).toMatchObject({ available: true, requestCount: 1,
            estimatedUsd: before.estimatedUsd, missingCostCount: 0 });
    } finally {
        await auditPlugin.destroy();
    }
});

test.each([{}, { _codexRouting: { selectedProviderUuid: 'synthetic-selected' } },
    { toProvider: 'openaiResponses-custom', requestAttempts: [{ status: 'not_sent', providerType: 'openaiResponses-custom', providerUuid: 'synthetic-selected' }] }
])('real audit pre-send rejection does not poison official cost: %p', async extra => {
    store.appendBatch([event('billed'), rejected('rejected', extra)]);
    expect(await summary()).toMatchObject({ available: true, requestCount: 1, missingCostCount: 0 });
    expect((await summary()).estimatedUsd).toBeGreaterThan(0);
});

test.each(['failed', 'client_aborted', 'geo_rejected', 'local_rate_limit'])('real v7 %s before provider selection does not hide cost', async outcome => {
    const empty = rejected('rejected', { outcome });
    expect(empty).toMatchObject({ schemaVersion: 7, request: { toProvider: null },
        account: { attribution: 'none-before-selection' }, attempts: [], status: { outcome } });
    store.appendBatch([event('billed'), empty]);
    expect(await summary()).toMatchObject({ available: true, requestCount: 1, missingCostCount: 0 });
});

test.each([0, 1000])('late empty rejection cannot supersede billing before dedup (offset %i)', async offset => {
    const billed = event('duplicate', { eventId: 'duplicate-billed', timestamp: new Date(now - offset).toISOString() });
    store.appendBatch([billed, rejected('duplicate', { eventId: 'duplicate-empty' })]);
    expect(await summary()).toMatchObject({ available: true, requestCount: 1, missingCostCount: 0 });
    expect((await summary()).estimatedUsd).toBeCloseTo(estimateUsageCost(billed.usage, 'gpt-6-sol',
        { at: billed.timestamp, trackDiagnostics: false }).usd, 12);
});

test.each([
    ['sent attempt', e => { e.attempts = [{ attemptId: 'sent', sequence: 1, status: 'error' }]; }],
    ['earlier sent attempt', e => { e.attempts = [{ attemptId: 'sent', sequence: 1, status: 'error' }, { attemptId: 'blocked', sequence: 2, status: 'not_sent' }]; }],
    ['top-level usage', e => { e.usage.totalTokens = 1; }],
    ['cost', e => { e.cost.actualUsd = 0.01; }],
    ['unrecognized metering field', e => { e.usage.input_tokens = 1; }],
    ['invalid metering field', e => { e.usage.totalTokens = '0'; }],
    ['observed usage', e => { e.usage.known = true; }],
    ['non-boolean known', e => { e.usage.known = 0; }],
    ['unknown with real usage', e => { e.usage.known = false; e.usage.promptTokens = 1; }],
    ['unknown with upstream evidence', e => { e.usage.known = false; e.response.upstreamTerminal = 'completed'; }],
    ['attempt usage', e => { e.attempts = [{ attemptId: 'blocked', sequence: 1, status: 'not_sent', usage: { totalTokens: 1 } }]; }],
    ['missing attribution', e => { delete e.account.attribution; }],
    ['missing usage', e => { delete e.usage; }],
    ['missing cost', e => { delete e.cost; }],
    ['missing token field', e => { delete e.usage.promptTokens; }],
    ['missing attempts', e => { delete e.attempts; }],
    ['malformed attempts', e => { e.attempts = {}; }],
    ['capped attempt trace', e => { e.attempts = Array.from({ length: 50 }, (_, i) => ({ attemptId: 'blocked-' + i, sequence: i + 1, status: 'not_sent' })); }],
    ['failed capture', e => { e.capture = { status: 'failed' }; }],
    ['missing capture', e => { delete e.capture; }],
    ['successful delivery', e => { e.status.outcome = 'success'; }],
    ['missing terminal outcome', e => { delete e.status; }],
    ['upstream response', e => { e.response.upstreamOutcome = 'failed'; }],
    ['upstream failure', e => { e.failure = { source: 'upstream' }; }],
    ['upstream stage', e => { e.runtime = { stages: { upstreamRequestStarted: 1 } }; }]
])('unproven pre-send row stays unknown: %s', async (_name, mutate) => {
    const empty = rejected('unknown');
    mutate(empty);
    // Direct insert also exercises malformed imported payloads without invoking writer assumptions.
    store.db.prepare('INSERT INTO gpt_requests(event_id,request_id,timestamp,provider,outcome,payload_json) VALUES (?,?,?,?,?,?)')
        .run(empty.eventId, empty.requestId, empty.timestamp, null, empty.status?.outcome || null, JSON.stringify(empty));
    expect(await summary()).toMatchObject({ available: false, requestCount: null, estimatedUsd: null });
});

test('a late sent/unknown record still supersedes earlier billing rather than silently keeping a known cost', async () => {
    store.appendBatch([event('duplicate', { eventId: 'billed', timestamp: new Date(now - 1).toISOString() }),
        rejected('duplicate', { eventId: 'unknown', requestAttempts: [{ status: 'error', providerType: 'openaiResponses-custom' }] })]);
    expect(await summary()).toMatchObject({ available: true, requestCount: 1, estimatedUsd: null, missingCostCount: 1 });
});

test('only observed Gemini traffic means known zero; absent data stays unknown', async () => {
    expect(await summary()).toMatchObject({ available: false, estimatedUsd: null });
    const gemini = buildRequestAuditEvent({ requestId: 'gemini', eventId: 'gemini', timestamp: new Date(now).toISOString(),
        model: 'gemini-3-pro', toProvider: 'gemini-antigravity', usage: { promptTokens: 100, completionTokens: 10 },
        response: { httpStatus: 200, completed: true } });
    // The main batch expands the writer to all generation requests without a schema change.
    store.db.prepare('INSERT INTO gpt_requests(event_id,request_id,timestamp,provider,payload_json) VALUES (?,?,?,?,?)')
        .run(gemini.eventId, gemini.requestId, gemini.timestamp, gemini.request.toProvider, JSON.stringify(gemini));
    expect(await summary()).toMatchObject({ available: true, requestCount: 0, estimatedUsd: 0 });
});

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
