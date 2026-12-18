import { extractUsage, mergeUsage, normalizeUsageCandidate, mergeAttemptUsage, emptyUsage } from '../src/utils/usage-normalizer.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
import auditPlugin from '../src/plugins/request-audit/index.js';

const valid = { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 4 } };
const native = usage => ({ response: { usage } });
const good = extractUsage(native(valid));
const invalid = { ...valid, input_tokens: 300000, output_tokens: 3.5, total_tokens: 300003 };
const attempt = { attemptId: 'one', sequence: 1, status: 'success' };

async function withAudit(run) {
    const records = [];
    await auditPlugin.init({ _requestAuditExecutionLocalOnly: true,
        _requestAuditStore: { append: async event => records.push(event) },
        _requestAuditRawCaptureStore: {},
        GPT_REQUEST_AUDIT_DB_PATH: 'nonexistent-synthetic-usage-test.sqlite' });
    try { await run(records); } finally { await auditPlugin.destroy(); }
}

async function deliver(message) {
    const wire = JSON.parse(JSON.stringify(message));
    await auditPlugin.hooks[wire.hookName]({ ...wire.args[0], _runtimeEventId: wire.eventId });
    return wire.args[0];
}

test.each([
    ['unary absent', 'onUnaryResponse', {}],
    ['unary null', 'onUnaryResponse', { usage: null }],
    ['stream absent', 'onStreamChunk', { type: 'response.created', response: { usage: null } }],
    ['prepared only', 'onUpstreamRequestPrepared', undefined],
    ['no pending', null, undefined],
    ['unary invalid', 'onUnaryResponse', { usage: invalid }],
])('%s remains unknown through worker serialization and audit completion', async (name, hook, response) => {
    await withAudit(async records => {
        const events = [];
        const bridge = new RuntimeHookBridge({ send: event => events.push(event) });
        const context = { requestId: name, model: 'gpt-6-luna', _requestAuditLifecycle: true,
            response: { httpStatus: 502, completed: true } };
        if (hook) await bridge.handle(hook, { ...context, nativeResponse: response, nativeChunk: response });
        await bridge.handle('onContentGenerated', context);
        await bridge.handle('onRequestCompleted', context);
        const transported = [];
        for (const event of events) transported.push(await deliver(event));
        expect(records).toHaveLength(1);
        expect(records[0].usage).toMatchObject({ known: false, totalTokens: 0 });
        expect(records[0].cost.usd).toBe(0);
        for (const metadata of transported) expect(metadata._runtimeUsageKnown).toBe(false);
    });
});

test.each(['onUnaryResponse', 'onStreamChunk'])('%s preserves observed zero and valid usage across missing/damaged frames', async hook => {
    await withAudit(async records => {
        for (const [suffix, usage, total] of [['zero', { input_tokens: 0, output_tokens: 0, total_tokens: 0 }, 0], ['valid', valid, 13]]) {
            const events = [];
            const bridge = new RuntimeHookBridge({ send: event => events.push(event) });
            const context = { requestId: hook + suffix, model: 'gpt-6-luna', _requestAuditLifecycle: true };
            for (const snapshot of [usage, null, invalid, undefined]) {
                const response = snapshot === undefined ? {} : { usage: snapshot };
                await bridge.handle(hook, { ...context, nativeResponse: response, nativeChunk: response });
            }
            await bridge.handle('onContentGenerated', context);
            await bridge.handle('onRequestCompleted', context);
            for (const event of events) expect((await deliver(event))._runtimeUsageKnown).toBe(true);
            expect(records.at(-1).usage).toMatchObject({ known: true, totalTokens: total });
        }
    });
});

test('audit rejects explicitly unknown/malformed wire snapshots and keeps prior observed usage', async () => {
    await withAudit(async records => {
        for (const hook of ['onContentGenerated', 'onRequestCompleted']) {
            const requestId = 'wire-' + hook;
            await auditPlugin.hooks.onUnaryResponse({ requestId, nativeResponse: { usage: valid } });
            await auditPlugin.hooks[hook]({ requestId, _runtimeEventId: requestId,
                _runtimeUsage: { prompt_tokens: 90000, completion_tokens: 3, total_tokens: 90003 }, _runtimeUsageKnown: false });
            expect(records.at(-1).usage).toMatchObject({ known: true, totalTokens: 13 });
        }
        for (const [suffix, wire, known] of [
            ['unknown', { prompt_tokens: 90000, completion_tokens: 3, total_tokens: 90003 }, false],
            ['malformed', { prompt_tokens: 1, completion_tokens: -1, total_tokens: 0 }, true],
            ['legacy', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, undefined],
        ]) {
            await auditPlugin.hooks.onRequestCompleted(JSON.parse(JSON.stringify({ requestId: suffix, _runtimeEventId: suffix,
                _runtimeUsage: wire, _runtimeUsageKnown: known })));
            expect(records.at(-1).usage).toMatchObject({ known: suffix === 'legacy', totalTokens: 0 });
        }
    });
});

test('completion without earlier hooks explicitly publishes unknown', async () => {
    const events = [];
    const bridge = new RuntimeHookBridge({ send: event => events.push(event) });
    await bridge.handle('onRequestCompleted', { requestId: 'no-hooks' });
    expect(JSON.parse(JSON.stringify(events[0])).args[0]._runtimeUsageKnown).toBe(false);
});

test.each([false, true])('failure before a response stays unknown without a content hook (prepared=%s)', async prepared => {
    await withAudit(async records => {
        const events = [];
        const bridge = new RuntimeHookBridge({ send: event => events.push(event) });
        const context = { requestId: 'failed-before-response', model: 'gpt-6-luna',
            _requestAuditLifecycle: true, response: { httpStatus: 502, completed: true } };
        if (prepared) await bridge.handle('onUpstreamRequestPrepared', context);
        await bridge.handle('onRequestCompleted', context);
        await deliver(events[0]);
        expect(records).toHaveLength(1);
        expect(records[0].usage).toMatchObject({ known: false, totalTokens: 0 });
    });
});

test.each([-1, 3.5, Infinity, NaN, true, [7], '0x10', '10', Number.MAX_SAFE_INTEGER + 1])(
    'reject complete malformed snapshot %j even when conversion drops the defect', value => {
        const bad = native({ ...valid, output_tokens_details: { reasoning_tokens: value } });
        expect(normalizeUsageCandidate(bad)).toBeNull();
        expect(extractUsage(bad, { usage: valid })).toEqual(emptyUsage());
        expect(mergeUsage(good, bad)).toEqual(good);
    });

test.each([
    { input_tokens_details: { cached_tokens: 11 } }, { output_tokens_details: { reasoning_tokens: 4 } },
    { total_tokens: 12 }, { total_tokens: 0 }, { input_tokens: Number.MAX_SAFE_INTEGER, total_tokens: undefined },
    { input_tokens_details: [] }, { input_tokens: -1 }
])('reject inconsistent Responses usage %j', patch => {
    expect(normalizeUsageCandidate(native({ ...valid, ...patch }))).toBeNull();
});

test('Claude split frames and Gemini extra tokens keep protocol-specific semantics', () => {
    const start = { message: { usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 120 } } };
    const delta = { usage: { output_tokens: 50 } };
    for (const frames of [[start, delta], [delta, start, delta]]) {
        expect(frames.reduce((acc, frame) => mergeUsage(acc, frame), emptyUsage()))
            .toMatchObject({ totalTokens: 150, cachedTokens: 120 });
    }
    expect(extractUsage({ usageMetadata: { promptTokenCount: 8, thoughtsTokenCount: 11, totalTokenCount: 19 } }))
        .toMatchObject({ totalTokens: 19, reasoningTokens: 11 });
});

test('duplicate, damaged and late snapshots cannot change successful attribution or cost', () => {
    let state = mergeAttemptUsage({}, good, attempt);
    state = mergeAttemptUsage(state, extractUsage(native(invalid)), attempt);
    state = mergeAttemptUsage(state, extractUsage({ input_tokens: 200 }), { attemptId: 'two', sequence: 2, status: 'error' });
    state = mergeAttemptUsage(state, good, { ...attempt, status: 'started' });
    expect(state.usage).toEqual(good);
    expect(state.usageAttempts).toHaveLength(2);
    const model = 'gpt-6-luna';
    const audit = buildRequestAuditEvent({ requestId: 'usage-test', model, usage: state.usage });
    expect(audit.usage.totalTokens).toBe(13);
    expect(audit.cost.usd).toBe(estimateUsageCost(good, model).usd);
});

test.each([[invalid, false], [{ input_tokens: 0, output_tokens: 0, total_tokens: 0 }, true]])(
    'bridge distinguishes unknown from measured zero %j', async (usage, known) => {
        const events = [];
        const bridge = new RuntimeHookBridge({ send: event => events.push(event) });
        const requestId = 'meter';
        await bridge.handle('onStreamChunk', { requestId, nativeChunk: native(usage), usageAttempt: attempt });
        await bridge.handle('onContentGenerated', { requestId });
        const result = events.at(-1).args[0];
        expect(result._runtimeUsageKnown).toBe(known);
        expect(result._runtimeUsage.total_tokens).toBe(0);
        expect(result._runtimeUsageAttempts[0].usageKnown).toBe(known);
    });


test.each([[], [{input_tokens: 3}], [null]].map(value => [value]))('an array is never a raw usage record %#', items => {
    expect(normalizeUsageCandidate(items)).toBeNull();
});

test('a converted Claude start placeholder cannot turn missing native usage into known zero', () => {
    const start = extractUsage(native(null), [{ type: 'message_start', message: { usage: { input_tokens: 0, output_tokens: 0 } } }]);
    let state = mergeAttemptUsage({}, start, { ...attempt, status: 'started' });
    state = mergeAttemptUsage(state, extractUsage(native(invalid)), { ...attempt, status: 'started' });
    state = mergeAttemptUsage(state, emptyUsage(), { ...attempt, usageKnown: false, isStream: true });
    expect(state.usageKnown).toBe(false);
});
