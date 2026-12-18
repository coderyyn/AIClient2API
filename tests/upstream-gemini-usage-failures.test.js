import { EventEmitter } from 'node:events';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(options => options), getRequiredProxyConfigForProvider: jest.fn(() => null),
    isTLSSidecarEnabledForProvider: jest.fn(() => false)
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ handleGeminiAntigravityOAuth: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: jest.fn(() => null) }));
const mockHook = jest.fn();
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: (...args) => mockHook(...args) }) }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({
    ...jest.requireActual('../src/plugins/api-potluck/key-manager.js'), incrementUsage: jest.fn()
}));
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';
import { handleStreamRequest } from '../src/utils/common.js';
import { GeminiConverter } from '../src/converters/strategies/GeminiConverter.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import auditPlugin from '../src/plugins/request-audit/index.js';
import potluckPlugin from '../src/plugins/api-potluck/index.js';
import { incrementUsage } from '../src/plugins/api-potluck/key-manager.js';
import { STREAM_USAGE_STATE, extractUsage, mergeAttemptUsage } from '../src/utils/usage-normalizer.js';
import '../src/converters/register-converters.js';

const usage = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15, cachedContentTokenCount: 2 };
const text = (value, finishReason, tokens) => ({
    candidates: [{ content: { parts: [{ text: value }] }, ...(finishReason ? { finishReason } : {}) }],
    ...(tokens ? { usageMetadata: tokens } : {})
});
function makeService(frames, beforeFrame = () => {}) {
    const service = Object.create(AntigravityApiService.prototype);
    Object.assign(service, {
        isInitialized: true, config: {}, availableModels: ['gemini-3-flash'],
        authClient: { credentials: { expiry_date: Date.now() + 60000 } },
        prepareRequestMetadata() {}, buildAntigravityPayload: () => ({ payload: {} }),
        async *streamApi() {
            try {
                for (let i = 0; i < frames.length; i++) {
                    beforeFrame(i);
                    const frame = frames[i];
                    if (frame instanceof Error) throw frame;
                    yield frame;
                }
            } finally { service.closed = true; }
        }
    });
    return service;
}
const protocols = ['gemini', 'openai', 'claude', 'openaiResponses'];
const scenarios = ['success', 'IMAGE_SAFETY', 'NO_IMAGE', 'EOF', 'ECONNRESET', 'cancel', 'terminal-only-safety', 'usage-only-EOF', 'cancel-latest-usage'];

test.each(protocols.flatMap(protocol => scenarios.map(scenario => [protocol, scenario])))('%s / %s retains cumulative usage in hooks and exactly one audit event', async (protocol, scenario) => {
    const requestId = `usage-${protocol}-${scenario}`;
    const published = [];
    const bridge = new RuntimeHookBridge({ send: event => published.push(event) });
    const store = { append: jest.fn(), cleanup: jest.fn() };
    await auditPlugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, _requestAuditStore: store });
    mockHook.mockImplementation(async (name, context) => {
        await bridge.handle(name, context);
        await auditPlugin.hooks[name]?.(context);
        await potluckPlugin.hooks[name]?.(context);
    });
    incrementUsage.mockClear();
    const res = new EventEmitter();
    Object.assign(res, {
        body: '', headersSent: false, writableEnded: false,
        writeHead() { this.headersSent = true; },
        write(chunk) { this.body += String(chunk); return true; },
        end(chunk = '') { this.body += String(chunk); this.writableEnded = true; }
    });
    let frames = [text('partial', null, usage)];
    if (scenario === 'success') frames.push(text('final', 'STOP'));
    if (['IMAGE_SAFETY', 'NO_IMAGE'].includes(scenario)) frames.push(text('', scenario));
    if (scenario === 'ECONNRESET') frames.push(Object.assign(new Error('test connection reset'), { code: 'ECONNRESET' }));
    if (scenario === 'terminal-only-safety') frames = [text('', 'IMAGE_SAFETY', usage)];
    if (scenario === 'usage-only-EOF') frames = [{ usageMetadata: usage }];
    if (scenario === 'cancel') frames.push(text('cancelled'));
    if (scenario === 'cancel-latest-usage') frames = [text('partial', null, { ...usage, candidatesTokenCount: 1, totalTokenCount: 11 }), text('cancelled', null, usage)];
    const service = makeService(frames, i => { if (scenario.startsWith('cancel') && i === 1) res.emit('close'); });
    const requestBody = {};
    await handleStreamRequest(res, service, 'gemini-3-flash', requestBody, protocol, 'gemini-antigravity', 'none', null, null, null, null, {
        CONFIG: { _monitorRequestId: requestId }, maxRetries: 0
    });
    expect(service.closed).toBe(true);
    expect(requestBody[STREAM_USAGE_STATE]).toBeUndefined();
    const context = { requestId, _monitorRequestId: requestId, model: 'gemini-3-flash', toProvider: 'gemini-antigravity', potluckApiKey: 'test-fixture-key', _requestAuditLifecycle: true };
    await potluckPlugin.hooks.onContentGenerated(context);
    expect(incrementUsage).toHaveBeenCalledTimes(1);
    expect(incrementUsage.mock.calls[0][3]).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 2 });
    await bridge.handle('onRequestCompleted', context);
    expect(published).toHaveLength(1);
    expect(published[0].args[0]._runtimeUsage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 2 });
    await auditPlugin.hooks.onRequestCompleted(context);
    await auditPlugin.hooks.onRequestCompleted(context);
    await auditPlugin.destroy();
    expect(store.append).toHaveBeenCalledTimes(1);
    expect(store.append.mock.calls[0][0].usage).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 2 });
    const chunks = res.body.split('\n').filter(line => line.startsWith('data:') && !line.includes('[DONE]')).map(line => JSON.parse(line.slice(5)));
    const withUsage = chunks.filter(chunk => chunk.usageMetadata || chunk.usage || chunk.response?.usage);
    if (scenario === 'success') {
        expect(withUsage).toHaveLength(1);
        if (protocol === 'claude') {
            expect(chunks.slice(-2)).toMatchObject([{ type: 'message_delta', usage: { input_tokens: 10, output_tokens: 5 } }, { type: 'message_stop' }]);
        }
    } else {
        expect(withUsage).toHaveLength(0);
    }
});

test.each(['EOF', 'ECONNRESET'])('native %s error carries accumulated usage', async scenario => {
    const frames = [text('partial', null, usage)];
    if (scenario === 'ECONNRESET') frames.push(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    await expect((async () => { for await (const _ of makeService(frames).generateContentStream('gemini-3-flash', {})) {} })())
        .rejects.toMatchObject({ responseFailureCode: 'INCOMPLETE_UPSTREAM_STREAM', usageMetadata: usage });
});

test.each([
    ['text', [{ text: 'final' }], 'STOP', 'end_turn'],
    ['thinking', [{ text: 'thought', thought: true }], 'MAX_TOKENS', 'max_tokens'],
    ['tool', [{ functionCall: { name: 'tool', args: {} } }], 'STOP', 'tool_use'],
    ['empty', [], 'STOP', 'end_turn']
])('Claude %s terminal content is followed by usage and message_stop', (_kind, parts, finishReason, stopReason) => {
    const events = new GeminiConverter().toClaudeStreamChunk({ candidates: [{ content: { parts }, finishReason }], usageMetadata: usage }, 'test');
    expect(events.slice(-2)).toMatchObject([{ type: 'message_delta', delta: { stop_reason: stopReason }, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }, { type: 'message_stop' }]);
    expect(events.filter(event => event.type === 'message_delta')).toHaveLength(1);
    expect(events.filter(event => event.type === 'message_stop')).toHaveLength(1);
});

test('invalid partial Gemini tail does not displace the last valid totals', async () => {
    const frames = [text('ok', 'STOP', usage), { usageMetadata: { cachedContentTokenCount: 99 } }];
    const delivered = [];
    for await (const chunk of makeService(frames).generateContentStream('gemini-3-flash', {})) delivered.push(chunk);
    expect(delivered.at(-1).usageMetadata).toEqual(usage);
});

test('a malformed cache prefix cannot poison later aggregate Gemini usage', async () => {
    const frames = [{ usageMetadata: { cachedContentTokenCount: 99 } }, text('ok', 'STOP', usage)];
    const result = await makeService(frames).executeClaudeNonStream({});
    expect(result.usageMetadata).toEqual(usage);
});

test.each([true, false])('Gemini invalid-only usage is unknown, including aggregation (inline=%s)', async inline => {
    const bad = { cachedContentTokenCount: 99 };
    const frames = () => inline ? [text('ok', 'STOP', bad)] : [text('ok', 'STOP'), { usageMetadata: bad }];
    const delivered = [];
    for await (const chunk of makeService(frames()).generateContentStream('gemini-3-flash', {})) delivered.push(chunk);
    expect(delivered.at(-1)).not.toHaveProperty('usageMetadata');
    const aggregate = await makeService(frames()).executeClaudeNonStream({});
    expect(aggregate).not.toHaveProperty('usageMetadata');
    expect(aggregate.candidates[0].finishReason).toBe('STOP');
});

test('a valid cache-only tail is checked against the accumulated prompt', async () => {
    const frames = [text('ok', 'STOP', usage), { usageMetadata: { cachedContentTokenCount: 7 } }];
    const aggregate = await makeService(frames).executeClaudeNonStream({});
    expect(aggregate.usageMetadata).toEqual({ ...usage, cachedContentTokenCount: 7 });
});

test.each(['claude', 'openai', 'openaiResponses', 'gemini'].flatMap(protocol =>
    ['inline', 'tail', 'zero', 'valid'].map(kind => [protocol, kind])))(
    '%s preserves native observation status through EOF conversion (%s)', async (protocol, kind) => {
        const requestId = 'native-' + protocol + '-' + kind;
        const published = [];
        const bridge = new RuntimeHookBridge({ send: event => published.push(event) });
        mockHook.mockImplementation((name, args) => bridge.handle(name, args));
        const res = Object.assign(new EventEmitter(), {
            headersSent: false, writableEnded: false,
            writeHead() { this.headersSent = true; }, write() { return true; }, end() { this.writableEnded = true; }
        });
        const raw = kind === 'valid' ? usage : kind === 'zero' ? { totalTokenCount: 0 } : { cachedContentTokenCount: 99 };
        const frames = kind === 'tail' ? [text('ok', 'STOP'), { usageMetadata: raw }] : [text('ok', 'STOP', raw)];
        await handleStreamRequest(res, makeService(frames), 'gemini-3-flash', {}, protocol, 'gemini-antigravity',
            'none', null, null, null, null, { CONFIG: { _monitorRequestId: requestId }, maxRetries: 0 });
        await bridge.handle('onRequestCompleted', { requestId });
        const metadata = published.at(-1).args[0];
        expect(metadata._runtimeUsageKnown).toBe(['zero', 'valid'].includes(kind));
        expect(metadata._runtimeUsage.total_tokens).toBe(kind === 'valid' ? 15 : 0);
    });


test.each(['stream', 'aggregate'])('partial counters advance beyond a previous total (%s)', async mode => {
    const frames = [
        text('ok', 'STOP', { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 }),
        { usageMetadata: { candidatesTokenCount: 5 } },
        { usageMetadata: { totalTokenCount: 15 } }
    ];
    let result;
    if (mode === 'aggregate') result = await makeService(frames).executeClaudeNonStream({});
    else for await (const chunk of makeService(frames).generateContentStream('gemini-3-flash', {})) result = chunk;
    expect(result.usageMetadata).toEqual({ promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });
});


const firstSnapshot = { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 };
const splitSnapshotCases = [
    ['inferred total without a total tail', [{ candidatesTokenCount: 5 }],
        { ...firstSnapshot, candidatesTokenCount: 5, totalTokenCount: 15 }],
    ['duplicate and stale snapshots', [{ candidatesTokenCount: 5 }, { candidatesTokenCount: 5 },
        { candidatesTokenCount: 2 }, { totalTokenCount: 15 }, firstSnapshot],
        { ...firstSnapshot, candidatesTokenCount: 5, totalTokenCount: 15 }],
    ['total arrives before output', [{ totalTokenCount: 15 }, { candidatesTokenCount: 5 }],
        { ...firstSnapshot, candidatesTokenCount: 5, totalTokenCount: 15 }],
    ['prompt advances separately', [{ promptTokenCount: 14 }, { totalTokenCount: 15 }],
        { ...firstSnapshot, promptTokenCount: 14, totalTokenCount: 15 }],
    ['explicit inconsistent total', [{ candidatesTokenCount: 5, totalTokenCount: 11 }, { totalTokenCount: 15 }],
        { ...firstSnapshot, totalTokenCount: 15 }],
    ['explicit inconsistent prompt total', [{ promptTokenCount: 20, totalTokenCount: 11 }], firstSnapshot],
    ['invalid cache rejects the entire frame', [{ candidatesTokenCount: 5, cachedContentTokenCount: 99 }], firstSnapshot],
    ['invalid output rejects the entire frame', [{ candidatesTokenCount: -1 }, { candidatesTokenCount: 1.5 },
        { candidatesTokenCount: Number.MAX_SAFE_INTEGER + 1 }], firstSnapshot],
    ['cache and thoughts remain independent counters', [{ candidatesTokenCount: 5 },
        { thoughtsTokenCount: 7 }, { cachedContentTokenCount: 4 }, { totalTokenCount: 22 },
        { thoughtsTokenCount: 3 }, { cachedContentTokenCount: 2 }],
        { ...firstSnapshot, candidatesTokenCount: 5, totalTokenCount: 22,
            thoughtsTokenCount: 7, cachedContentTokenCount: 4 }]
];
test.each(['stream', 'aggregate'].flatMap(mode => splitSnapshotCases.map(row => [mode, ...row])))(
    'split Gemini snapshot %s: %s', async (mode, _name, tails, expected) => {
        const frames = [text('ok', 'STOP', firstSnapshot), ...tails.map(usageMetadata => ({ usageMetadata }))];
        let result;
        if (mode === 'aggregate') result = await makeService(frames).executeClaudeNonStream({});
        else for await (const chunk of makeService(frames).generateContentStream('gemini-3-flash', {})) result = chunk;
        expect(result.usageMetadata).toEqual(expected);
    });

test('split Gemini snapshots remain isolated across failed and successful attempts and terminal replay', async () => {
    const readAttempt = async (prompt, output, complete) => {
        const body = { [STREAM_USAGE_STATE]: {} };
        const frames = [text('synthetic', complete ? 'STOP' : null,
            { promptTokenCount: prompt, candidatesTokenCount: 1, totalTokenCount: prompt + 1 }),
            { usageMetadata: { candidatesTokenCount: output } },
            { usageMetadata: { totalTokenCount: prompt + output } }];
        try {
            for await (const _ of makeService(frames).generateContentStream('gemini-3-flash', body)) {}
            expect(complete).toBe(true);
        } catch (error) {
            expect(complete).toBe(false);
            expect(error).toMatchObject({ responseFailureCode: 'INCOMPLETE_UPSTREAM_STREAM',
                usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: output, totalTokenCount: prompt + output } });
        }
        return extractUsage({ usageMetadata: body[STREAM_USAGE_STATE].usageMetadata });
    };
    const failed = await readAttempt(20, 8, false);
    const success = await readAttempt(10, 5, true);
    expect(failed).toMatchObject({ promptTokens: 20, completionTokens: 8, totalTokens: 28 });
    expect(success).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    const first = { attemptId: 'split-A', sequence: 1, status: 'error' };
    const second = { attemptId: 'split-B', sequence: 2, status: 'success' };
    // A recursive retry can finish before its failed parent publishes usage.
    let state = mergeAttemptUsage({}, success, second);
    state = mergeAttemptUsage(state, failed, first);
    state = mergeAttemptUsage(state, success, second);
    expect(state.usageAttempts.map(attempt => attempt.usage.totalTokens)).toEqual([28, 15]);
    expect(state.selectedUsageAttempt.attemptId).toBe('split-B');
    expect(state.usage).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
});
