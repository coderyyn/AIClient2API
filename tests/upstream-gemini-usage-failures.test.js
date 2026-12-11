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
import { STREAM_USAGE_STATE } from '../src/utils/usage-normalizer.js';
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
