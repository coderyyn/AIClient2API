import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(options => options), getRequiredProxyConfigForProvider: jest.fn(() => null),
    isTLSSidecarEnabledForProvider: jest.fn(() => false)
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ handleGeminiAntigravityOAuth: jest.fn() }));
const mockRoute = jest.fn();
jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null), getApiServiceWithFallback: (...args) => mockRoute(...args)
}));
const mockHook = jest.fn();
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: (...args) => mockHook(...args) }) }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({
    ...jest.requireActual('../src/plugins/api-potluck/key-manager.js'), incrementUsage: jest.fn()
}));
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';
import { handleStreamRequest } from '../src/utils/common.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { GeminiConverter } from '../src/converters/strategies/GeminiConverter.js';
import auditPlugin from '../src/plugins/request-audit/index.js';
import potluckPlugin from '../src/plugins/api-potluck/index.js';
import { incrementUsage } from '../src/plugins/api-potluck/key-manager.js';
import { STREAM_USAGE_STATE } from '../src/utils/usage-normalizer.js';
import { RPM_ERROR } from '../src/runtime/provider-rpm.js';
import requestContext from '../src/utils/context.js';
import '../src/converters/register-converters.js';

const originalCwd = process.cwd();
let tempDir;
let accountPlugin, resetStats, getStats, shutdownStatsPersistence, closeModelUsageStore;
beforeAll(async () => {
    fs.mkdirSync(path.join(originalCwd, 'outputs/gemini-stream-usage-fix'), { recursive: true });
    tempDir = fs.mkdtempSync(path.join(originalCwd, 'outputs/gemini-stream-usage-fix/account-fixture-'));
    process.chdir(tempDir);
    accountPlugin = (await import('../src/plugins/model-usage-stats/index.js')).default;
    ({ resetStats, getStats, shutdownStatsPersistence } = await import('../src/plugins/model-usage-stats/stats-manager.js'));
    ({ closeModelUsageStore } = await import('../src/plugins/model-usage-stats/sqlite-store.js'));
});
afterAll(async () => {
    await shutdownStatsPersistence();
    closeModelUsageStore();
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true });
});

const tokens = total => ({ promptTokenCount: 10, candidatesTokenCount: total - 10, totalTokenCount: total });
function service(frames) {
    const svc = Object.create(AntigravityApiService.prototype);
    Object.assign(svc, {
        isInitialized: true, config: {}, availableModels: ['gemini-3-flash'],
        authClient: { credentials: { expiry_date: Date.now() + 60000 } },
        prepareRequestMetadata() {}, buildAntigravityPayload: () => ({ payload: {} }),
        async *streamApi() { yield* frames; }
    });
    return svc;
}
function response() {
    return Object.assign(new EventEmitter(), {
        body: '', headersSent: false, writableEnded: false,
        writeHead() { this.headersSent = true; },
        write(chunk) { this.body += String(chunk); return true; },
        end(chunk = '') { this.body += String(chunk); this.writableEnded = true; }
    });
}
const stop = (parts = [], finishReason = 'STOP', usageMetadata) => ({
    candidates: [{ content: { parts }, finishReason }], ...(usageMetadata ? { usageMetadata } : {})
});

test.each(['local', 'runtime', 'cli'].flatMap(mode => [
    ['retry-success', 15, 20, true], ['all-failed', 15, 20, false],
    ['single-success', null, 20, true], ['smaller-success', 25, 20, true],
    ['smaller-last-failure', 25, 10, false], ['last-zero', 15, 0, false]
].map(row => [mode, ...row])))('%s %s bills the selected attempt and attributes all attempts to accounts', async (mode, scenario, firstTotal, lastTotal, succeeds) => {
    resetStats();
    incrementUsage.mockClear();
    mockRoute.mockReset();
    const requestId = `${mode}-${scenario}`;
    const provider = mode === 'cli' ? 'gemini-cli-oauth' : 'gemini-antigravity';
    const published = [];
    const bridge = new RuntimeHookBridge({ send: event => published.push(event) });
    const store = { append: jest.fn(), cleanup: jest.fn() };
    await auditPlugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, _requestAuditStore: store });
    mockHook.mockImplementation(async (name, context) => {
        if (mode === 'runtime') await bridge.handle(name, context);
        else {
            await potluckPlugin.hooks[name]?.(context);
            await auditPlugin.hooks[name]?.(context);
            await accountPlugin.hooks[name]?.(context);
        }
    });
    const lastUsage = lastTotal ? tokens(lastTotal) : null;
    const lastFrames = [...(lastUsage ? [{ usageMetadata: lastUsage }, { usageMetadata: lastUsage }] : [])];
    if (succeeds) lastFrames.push(stop([{ text: 'synthetic result' }]));
    const makeService = frames => mode !== 'cli' ? service(frames) : {
        async *generateContentStream() {
            yield* frames;
            if (!frames.some(frame => frame.candidates?.some(candidate => candidate.finishReason))) {
                throw Object.assign(new Error('synthetic incomplete stream'), {
                    shouldSwitchCredential: true, skipErrorCount: true, isGeminiMalformedFunctionCall: true
                });
            }
        }
    };
    const last = makeService(lastFrames);
    const first = firstTotal == null ? last : makeService([{ usageMetadata: tokens(firstTotal) }, { usageMetadata: tokens(firstTotal) }]);
    mockRoute.mockResolvedValueOnce({ service: last, uuid: 'account-B', actualModel: 'gemini-3-flash', actualProviderType: provider, serviceConfig: { accountEmail: 'b@example.invalid' } });
    const pool = { releaseSlot: jest.fn(), markProviderUnhealthy: jest.fn(), markProviderHealthy: jest.fn() };
    const requestBody = {};
    const audit = {};
    const res = response();
    await requestContext.run({ requestAudit: audit }, () => handleStreamRequest(
        res, first, 'gemini-3-flash', requestBody, 'claude', provider, 'none', null,
        pool, firstTotal == null ? 'account-B' : 'account-A', firstTotal == null ? 'Fixture B' : 'Fixture A',
        { CONFIG: { _monitorRequestId: requestId }, maxRetries: firstTotal == null ? 0 : 1 },
        firstTotal == null ? 'account-B' : 'account-A', firstTotal == null ? 'b@example.invalid' : 'a@example.invalid'
    ));
    expect(mockRoute).toHaveBeenCalledTimes(firstTotal == null ? 0 : 1);
    expect(requestBody[STREAM_USAGE_STATE]).toBeUndefined();
    if (succeeds) {
        const events = res.body.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
        expect(events.filter(event => event.type === 'message_stop')).toHaveLength(1);
        expect(events.at(-1).type).toBe('message_stop');
    }
    const context = {
        requestId, _monitorRequestId: requestId, model: 'gemini-3-flash', toProvider: provider,
        potluckApiKey: 'test-fixture-key', _requestAuditLifecycle: true,
        processedRequestBody: requestBody, requestAttempts: audit.attempts,
        response: { httpStatus: succeeds ? 200 : 502, completed: true }
    };
    await mockHook('onContentGenerated', context);
    await mockHook('onRequestCompleted', context);
    if (mode === 'runtime') {
        expect(published).toHaveLength(2);
        expect(published[1].args[0]._runtimeUsage.total_tokens).toBe(lastTotal);
        expect(published[1].args[0].model).toBe('gemini-3-flash');
        expect(published[1].args[0]._runtimeUsageAttempts.map(a => a.usage.totalTokens))
            .toEqual(firstTotal == null ? [lastTotal] : [firstTotal, lastTotal]);
        // Replay serialized wire payloads through the actual control-side hooks.
        for (const event of JSON.parse(JSON.stringify(published))) {
            for (const plugin of [potluckPlugin, auditPlugin, accountPlugin]) {
                await plugin.hooks[event.hookName]?.(event.args[0]);
            }
        }
    }
    await auditPlugin.destroy();
    expect(incrementUsage).toHaveBeenCalledTimes(1);
    expect(incrementUsage.mock.calls[0][3].totalTokens).toBe(lastTotal);
    expect(incrementUsage.mock.calls[0][2]).toBe('gemini-3-flash');
    expect(incrementUsage.mock.calls[0][5].providerUuid).toBe('account-B');
    expect(incrementUsage.mock.calls[0][5].accountEmail).toBe('b@example.invalid');
    expect(incrementUsage.mock.calls[0][5].providerName).toBe(firstTotal == null ? 'Fixture B' : null);
    expect(store.append).toHaveBeenCalledTimes(1);
    const event = store.append.mock.calls[0][0];
    expect(event.usage.totalTokens).toBe(lastTotal);
    expect(event.request.billingModel).toBe('gemini-3-flash');
    expect(event.attempts.map(a => a.usage.totalTokens)).toEqual(firstTotal == null ? [lastTotal] : [firstTotal, lastTotal]);
    expect(new Set(event.attempts.map(a => a.attemptId)).size).toBe(event.attempts.length);
    expect(event.attempts.at(-1).status).toBe(succeeds ? 'success' : 'error');
    const stats = await getStats();
    expect(stats.summary.totalTokens).toBe((firstTotal || 0) + lastTotal);
    expect(stats.summary.requestCount).toBe(1);
    if (lastTotal || succeeds) {
        expect(stats.accounts[`${provider}:account-B`].summary.totalTokens).toBe(lastTotal);
        expect(stats.accounts[`${provider}:account-B`].accountEmail).toBe('b@example.invalid');
    } else expect(stats.accounts[`${provider}:account-B`]).toBeUndefined();
    if (firstTotal != null) expect(stats.accounts[`${provider}:account-A`].summary.totalTokens).toBe(firstTotal);
});

test.each([
    ['text', [{ text: 'final' }], 'STOP', 'end_turn'],
    ['thinking', [{ text: 'thought', thought: true }], 'MAX_TOKENS', 'max_tokens'],
    ['tool', [{ functionCall: { name: 'tool', args: {} } }], 'STOP', 'tool_use'],
    ['empty', [], 'STOP', 'end_turn']
])('Claude actual handler buffers %s terminal events through repeated STOP and a usage-only tail', async (_kind, parts, finishReason, expectedReason) => {
    mockHook.mockResolvedValue(undefined);
    const res = response();
    await handleStreamRequest(res, service([
        stop(parts, finishReason, tokens(15)), stop([], finishReason), { usageMetadata: tokens(20) }
    ]), 'gemini-3-flash', {}, 'claude', 'gemini-antigravity', 'none', null, null, null, null, { CONFIG: {}, maxRetries: 0 });
    const events = res.body.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)));
    expect(events.filter(e => e.type === 'message_delta')).toHaveLength(1);
    expect(events.filter(e => e.type === 'message_stop')).toHaveLength(1);
    expect(events.at(-1).type).toBe('message_stop');
    expect(events.at(-2)).toMatchObject({ type: 'message_delta', delta: { stop_reason: expectedReason }, usage: { total_tokens: 20, output_tokens: 10 } });
});

test('Claude stream states isolate concurrent IDs, take max snapshots, and ignore post-flush frames', () => {
    const converter = new GeminiConverter();
    converter.toClaudeStreamChunk(stop([{ text: 'a' }], 'STOP', tokens(20)), 'test', 'A');
    converter.toClaudeStreamChunk(stop([], 'STOP', tokens(15)), 'test', 'B');
    converter.toClaudeStreamChunk({ usageMetadata: tokens(10) }, 'test', 'A');
    expect(converter.toClaudeStreamChunk(null, 'test', 'A')[0].usage.total_tokens).toBe(20);
    expect(converter.toClaudeStreamChunk(null, 'test', 'B')[0].usage.total_tokens).toBe(15);
    expect(converter.toClaudeStreamChunk(stop(), 'test', 'A')).toBeNull();
    expect(converter.toClaudeStreamChunk(null, 'test', 'A')).toBeNull();
    converter.releaseOpenAIStreamState('A');
    converter.releaseOpenAIStreamState('B');
    expect(converter.claudeStreamStates.size).toBe(0);
});

test('runtime account projection adds different attempts on the same account and deduplicates terminal replay', async () => {
    resetStats();
    // Windows lacks the native SQLite binding. Stub only the durable receipt
    // boundary while exercising the actual account aggregation and plugin hooks.
    const store = await import('../src/plugins/model-usage-stats/sqlite-store.js');
    const applied = new Set();
    const seen = jest.spyOn(store, 'hasAppliedModelUsageEvent').mockImplementation(id => applied.has(id));
    const persist = jest.spyOn(store, 'persistModelUsageEvent').mockImplementation(id => applied.add(id));
    try {
        const context = {
            requestId: 'same-account-replay', _requestAuditLifecycle: true, _runtimeEventId: 'completion-event',
            _runtimeUsageAttempts: [15, 20].map((total, i) => ({
                attemptId: `same-account-${i}`, sequence: i + 1, status: i === 0 ? 'error' : 'success',
                toProvider: 'gemini-antigravity', providerUuid: 'same-account', model: 'gemini-3-flash',
                usage: { promptTokens: 10, completionTokens: total - 10, totalTokens: total }
            }))
        };
        await accountPlugin.hooks.onRequestCompleted(context);
        await accountPlugin.hooks.onRequestCompleted(context);
        await accountPlugin.hooks.onContentGenerated({ ...context, _runtimeEventId: 'late-generation-event' });
        const stats = await getStats();
        expect(stats.accounts['gemini-antigravity:same-account'].summary).toMatchObject({ totalTokens: 35, requestCount: 1 });
        expect(persist).toHaveBeenCalledTimes(2);
    } finally {
        seen.mockRestore();
        persist.mockRestore();
    }
});

test.each(['local', 'runtime'].flatMap(mode => [
    'gemini-codex-fallback', 'codex-single', 'codex-retry', 'rpm-first-rejected', 'rpm-last-rejected', 'rpm-middle-rejected', 'rpm-all-rejected'
].map(scenario => [mode, scenario])))('%s %s meters actual upstream accounts through routing changes', async (mode, scenario) => {
    resetStats();
    incrementUsage.mockClear();
    mockRoute.mockReset();
    const requestId = `${mode}-${scenario}`;
    const provider = scenario === 'gemini-codex-fallback' ? 'gemini-antigravity' : 'openai-codex-oauth';
    const codex = 'openai-codex-oauth';
    const published = [];
    const bridge = new RuntimeHookBridge({ send: event => published.push(event) });
    const store = { append: jest.fn(), cleanup: jest.fn() };
    await auditPlugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, _requestAuditStore: store });
    mockHook.mockImplementation(async (name, context) => {
        if (mode === 'runtime') await bridge.handle(name, context);
        else for (const plugin of [potluckPlugin, auditPlugin, accountPlugin]) await plugin.hooks[name]?.(context);
    });
    const failed = () => Object.assign(new Error('synthetic upstream failure'), {
        shouldSwitchCredential: true, skipErrorCount: true, isGeminiMalformedFunctionCall: true
    });
    const rejected = () => Object.assign(new Error('synthetic RPM rejection'), {
        origin: 'local_provider_rpm', code: RPM_ERROR, status: 429
    });
    const success = { async *generateContentStream() {
        yield { type: 'response.output_text.delta', delta: 'Codex synthetic body', output_index: 0, content_index: 0 };
        yield { type: 'response.completed', response: { id: 'fixture', status: 'completed', model: 'gpt-6-sol',
            usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } };
    } };
    const failure = (error, withUsage) => ({ async *generateContentStream(_model, requestBody) {
        // Usage observed internally before any client-visible frame.
        if (withUsage) requestBody[STREAM_USAGE_STATE].usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
        throw error();
    } });
    const allRejected = scenario === 'rpm-all-rejected';
    const lastRejected = scenario === 'rpm-last-rejected';
    const middleRejected = scenario === 'rpm-middle-rejected';
    const firstRejected = scenario === 'rpm-first-rejected' || allRejected;
    const retry = scenario !== 'codex-single';
    const first = scenario === 'codex-single' ? success : failure(firstRejected ? rejected : failed, lastRejected || middleRejected);
    const last = allRejected || lastRejected || middleRejected ? failure(rejected, false) : success;
    if (retry) mockRoute.mockResolvedValueOnce({ service: last, uuid: 'actual-B', actualModel: 'gpt-6-sol', actualProviderType: codex,
        serviceConfig: { codexEmail: 'b@example.invalid', codexAccountKey: 'actual-B' } });
    if (middleRejected) mockRoute.mockResolvedValueOnce({ service: failure(failed, true), uuid: 'actual-C', actualModel: 'gpt-6-sol',
        actualProviderType: codex, serviceConfig: { codexEmail: 'c@example.invalid', codexAccountKey: 'actual-C' } });
    const res = response();
    const audit = {};
    const body = {};
    const config = { _monitorRequestId: requestId };
    const seen = [];
    const onStream = mockHook.getMockImplementation();
    mockHook.mockImplementation(async (name, context) => {
        if (name === 'onStreamChunk') seen.push(context.usageAttempt);
        return onStream(name, context);
    });
    const pool = { releaseSlot: jest.fn(), markProviderUnhealthy: jest.fn(), markProviderHealthy: jest.fn() };
    await requestContext.run({ requestAudit: audit }, () => handleStreamRequest(res, first, 'gpt-6-sol', body,
        'openaiResponses', provider, 'none', null, pool, 'actual-A', 'A', {
            CONFIG: config, maxRetries: retry ? 1 : 0
        }, 'actual-A', 'a@example.invalid'));
    const expectedTotal = allRejected ? 0 : lastRejected || middleRejected ? 15 : 20;
    const expectedAccount = middleRejected ? 'actual-C' : scenario === 'codex-single' || lastRejected ? 'actual-A' : 'actual-B';
    const context = { requestId, _monitorRequestId: requestId, _requestAuditLifecycle: true, model: 'gpt-6-sol',
        toProvider: provider, potluckApiKey: 'test-fixture-key', processedRequestBody: body, requestAttempts: audit.attempts,
        response: { httpStatus: lastRejected || allRejected || middleRejected ? 429 : 200, completed: true } };
    await mockHook('onContentGenerated', context);
    await mockHook('onRequestCompleted', context);
    if (mode === 'runtime') {
        expect(published[1].args[0]._runtimeUsage.total_tokens).toBe(expectedTotal);
        if (!allRejected) expect(published[1].args[0].providerUuid).toBe(expectedAccount);
        for (const event of JSON.parse(JSON.stringify(published))) {
            for (const plugin of [potluckPlugin, auditPlugin, accountPlugin]) await plugin.hooks[event.hookName]?.(event.args[0]);
        }
    }
    await auditPlugin.destroy();
    expect(incrementUsage.mock.calls[0]?.[3]?.totalTokens || 0).toBe(expectedTotal);
    const event = store.append.mock.calls[0][0];
    expect(event.usage.totalTokens).toBe(expectedTotal);
    const stats = await getStats();
    expect(stats.summary.totalTokens).toBe(middleRejected ? 30 : expectedTotal);
    expect(stats.summary.requestCount).toBe(allRejected ? 0 : 1);
    if (!allRejected) {
        expect(incrementUsage.mock.calls[0][5].providerUuid).toBe(expectedAccount);
        expect(event.request.toProvider).toBe(codex);
        const email = `${expectedAccount.slice(-1).toLowerCase()}@example.invalid`;
        expect(event.account.accountEmail).toBe(email);
        expect(stats.accounts[`${codex}:${email}`].summary).toMatchObject({ totalTokens: expectedTotal, requestCount: 1 });
    }
    const sent = seen.filter(attempt => attempt && attempt.status !== 'not_sent');
    if (firstRejected) expect(sent.every(attempt => attempt.sequence === 2)).toBe(true);
    if (lastRejected) expect(sent.every(attempt => attempt.sequence === 1)).toBe(true);
    if (allRejected) expect(sent).toHaveLength(0);
    if (retry) expect(mockRoute).toHaveBeenCalledTimes(middleRejected || allRejected || lastRejected ? 2 : 1);
    if (middleRejected) expect([...new Set(sent.map(attempt => attempt.sequence))].sort()).toEqual([1, 3]);
    if (!allRejected && !lastRejected && !middleRejected) expect(res.body).toContain('Codex synthetic body');
    if (scenario === 'gemini-codex-fallback') expect(mockRoute).toHaveBeenCalledTimes(1);
});

test('orphaned model usage attempts expire after ten minutes', async () => {
    resetStats();
    jest.useFakeTimers();
    try {
        await accountPlugin.hooks.onStreamChunk({ requestId: 'orphaned-fixture',
            nativeChunk: { usage: { total_tokens: 20 } },
            usageAttempt: { attemptId: 'orphaned', sequence: 1, status: 'success', toProvider: 'gemini-antigravity', model: 'test' } });
        jest.advanceTimersByTime(10 * 60_000);
        await accountPlugin.hooks.onRequestCompleted({ requestId: 'orphaned-fixture' });
        expect((await getStats()).summary.requestCount).toBe(0);
    } finally { jest.useRealTimers(); }
});


test.each([['direct',15],['runtime',15],['direct',null],['runtime',null]])('Codex unary %s usage=%s keeps failed usage and bills only the successful attempt',async (mode,lastTotal)=>{
    resetStats();incrementUsage.mockClear();
    const requestId=`codex-unary-${mode}`,provider='openai-codex-oauth';
    const store={append:jest.fn(),cleanup:jest.fn()};
    await auditPlugin.init({REQUEST_AUDIT_ENABLED:true,REQUEST_AUDIT_ANALYZER_ENABLED:false,_requestAuditStore:store});
    const published=[],bridge=new RuntimeHookBridge({send:event=>published.push(event)});
    const invoke=async(name,context)=>{
        if(mode==='runtime')await bridge.handle(name,context);
        else for(const plugin of [potluckPlugin,auditPlugin,accountPlugin])await plugin.hooks[name]?.(context);
    };
    const attempt=(id,status,sequence)=>({attemptId:id,status,sequence,isStream:false,toProvider:provider,fromProvider:provider,providerUuid:`account-${id}`,accountIdentity:`account-${id}`,accountEmail:`${id.toLowerCase()}@example.invalid`,model:'gpt-6-sol'});
    const first=attempt('A','error',1),last={...attempt('B','success',2),usageKnown:lastTotal!=null};
    await invoke('onStreamChunk',{requestId,nativeChunk:{usage:{input_tokens:6,output_tokens:3,total_tokens:9}},usageAttempt:first});
    await invoke('onUnaryResponse',{requestId,nativeResponse:lastTotal==null?{}:{usage:{input_tokens:10,output_tokens:5,total_tokens:15}},usageAttempt:last});
    const context={requestId,_monitorRequestId:requestId,_requestAuditLifecycle:true,model:'gpt-6-sol',toProvider:provider,providerUuid:'account-B',accountIdentity:'account-B',accountEmail:'b@example.invalid',potluckApiKey:'test-fixture-key',isStream:false,processedRequestBody:{model:'gpt-6-sol'},requestAttempts:[{...first,providerType:provider,stream:false},{...last,providerType:provider,stream:false}],response:{httpStatus:200,completed:true}};
    await invoke('onContentGenerated',context);await invoke('onRequestCompleted',context);
    if(mode==='runtime')for(const event of JSON.parse(JSON.stringify(published)))for(const plugin of [potluckPlugin,auditPlugin,accountPlugin])await plugin.hooks[event.hookName]?.(event.args[0]);
    await auditPlugin.destroy();
    expect(incrementUsage).toHaveBeenCalledTimes(1);expect(incrementUsage.mock.calls[0][3]?.totalTokens || 0).toBe(lastTotal||0);
    expect(incrementUsage.mock.calls[0][5].providerUuid).toBe('account-B');
    expect(store.append.mock.calls[0][0].attempts[0].usage.totalTokens).toBe(9);
    if(lastTotal==null)expect(store.append.mock.calls[0][0].attempts[1]).not.toHaveProperty('usage');
    else expect(store.append.mock.calls[0][0].attempts[1].usage.totalTokens).toBe(lastTotal);
    const stats=await getStats();expect(stats.summary.totalTokens).toBe(9+(lastTotal||0));expect(stats.summary.requestCount).toBe(1);
    expect(stats.accounts[`${provider}:a@example.invalid`].summary.totalTokens).toBe(9);
    expect(stats.accounts[`${provider}:b@example.invalid`].summary.totalTokens).toBe(lastTotal||0);
});

test.each(['direct', 'runtime'].flatMap(mode => ['invalid', 'zero', 'mixed'].map(kind => [mode, kind])))(
    '%s billing, audit and statistics isolate %s usage', async (mode, kind) => {
        resetStats();
        incrementUsage.mockClear();
        const requestId = 'integrity-' + mode + '-' + kind, provider = 'openai-codex-oauth';
        const store = { append: jest.fn(), cleanup: jest.fn() };
        await auditPlugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, _requestAuditStore: store });
        const events = [], bridge = new RuntimeHookBridge({ send: event => events.push(event) });
        const deliver = async (name, args) => {
            for (const plugin of [potluckPlugin, auditPlugin, accountPlugin]) await plugin.hooks[name]?.(args);
        };
        const invoke = (name, args) => mode === 'runtime' ? bridge.handle(name, args) : deliver(name, args);
        const context = { requestId, _monitorRequestId: requestId, _requestAuditLifecycle: true,
            model: 'gpt-6-sol', toProvider: provider, providerUuid: 'fixture', accountIdentity: 'fixture',
            potluckApiKey: 'test-fixture-key', isStream: true, response: { httpStatus: 200, completed: true } };
        const valid = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
        const damaged = { input_tokens: 300000, output_tokens: 3.5, total_tokens: 12 };
        const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
        const frames = kind === 'mixed' ? [valid, damaged, valid, damaged] : [kind === 'zero' ? zero : damaged];
        for (const usage of frames) {
            await invoke('onStreamChunk', { requestId, nativeChunk: { response: { usage } },
                chunkToSend: usage === damaged ? { usage: valid } : null,
                usageAttempt: { ...context, attemptId: requestId, status: 'success', sequence: 1 } });
        }
        await invoke('onContentGenerated', context);
        await invoke('onRequestCompleted', context);
        for (const event of JSON.parse(JSON.stringify(events))) await deliver(event.hookName, event.args[0]);
        await auditPlugin.destroy();
        const total = kind === 'mixed' ? 15 : 0;
        expect(incrementUsage).toHaveBeenCalledTimes(1);
        expect(incrementUsage.mock.calls[0][3].totalTokens).toBe(total);
        expect(store.append).toHaveBeenCalledTimes(1);
        const audit = store.append.mock.calls[0][0];
        expect(audit.usage).toMatchObject({ totalTokens: total, known: kind !== 'invalid' });
        if (!total) expect(audit.cost.usd).toBe(0);
        expect((await getStats()).summary).toMatchObject({ totalTokens: total, requestCount: 1 });
    });
