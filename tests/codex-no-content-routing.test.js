import http from 'node:http';
import { EventEmitter } from 'node:events';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import requestContext from '../src/utils/context.js';
import { activeNoContentPolicy, getNoContentPolicy, NO_CONTENT_POLICY, noContentError } from '../src/runtime/codex-no-content.js';
import { handleUnaryRequest, mixedRetryBody } from '../src/utils/common.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { getProviderLeaseScope, registerProviderLease, closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import { flushSystemPromptPersistence } from '../src/utils/provider-strategy.js';
import '../src/converters/register-converters.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), getCurrentRequestId:()=>null } }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
// The real service-manager rejection occurs before adapter construction. Avoid
// loading unrelated Gemini CLI ESM dependencies in this CommonJS Jest fixture.
jest.mock('../src/providers/adapter.js', () => ({ getServiceAdapter: jest.fn(), getRegisteredProviders: () => [],
    invalidateServiceAdapter: jest.fn(), serviceInstances: {} }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null, getApiServiceWithFallback: jest.fn(), getCodexNoContentAlternative: jest.fn() }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: jest.fn() }) }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c, configureAxiosProxy: c => c,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

const codex = 'openai-codex-oauth', key = 'openaiResponses-custom', model = 'gpt-6-sol';
const baseConfig = { MODEL_PROVIDER: codex, potluckKeyData: { routingMode: 'pool', queueTimeoutMs: 40000 }, CODEX_NO_CONTENT_TIMEOUT_MS: 500 };
afterEach(async () => { jest.restoreAllMocks(); getApiServiceWithFallback.mockReset(); getCodexNoContentAlternative.mockReset(); await flushSystemPromptPersistence(); });

async function loopback(handler, run) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try { await run(`http://127.0.0.1:${server.address().port}`); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test.each([503, 429, 401])('activated policy keeps HTTP %i and never enters candidate Key internal retries', async status => {
    const sends = [];
    await loopback((req, res) => {
        sends.push(req.url);
        res.writeHead(req.url.startsWith('/codex') ? status : 503, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ error: { code: status === 401 ? 'token_invalidated' : 'offline_failure', message: 'offline' } }));
    }, async url => requestContext.run({ requestAudit: {} }, async () => {
        const config = { ...baseConfig, uuid: 'oauth', CODEX_BASE_URL: url + '/codex' };
        const service = new CodexApiService(config);
        service.isInitialized = true; service.accessToken = 'offline'; service.isExpiryDateNear = () => false;
        service._applySidecar = c => { c.proxy = false; return c; }; service.triggerBackgroundRefresh = jest.fn();
        const candidate = new OpenAIResponsesApiService({ MODEL_PROVIDER: key, OPENAI_API_KEY: 'offline',
            OPENAI_BASE_URL: url + '/key', REQUEST_MAX_RETRIES: 1, REQUEST_BASE_DELAY: 1 });
        candidate._applySidecar = c => { c.proxy = false; return c; };
        getApiServiceWithFallback.mockResolvedValue({ service: candidate, uuid: 'key', actualProviderType: key, actualModel: model });
        const body = { input: 'offline' };
        const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false, setHeader() {},
            writeHead(s) { this.status = s; }, end(value) { this.body = value; this.writableEnded = true; } });
        const manager = { releaseAccountSlot: jest.fn(), markProviderUnhealthy: jest.fn(), markProviderUnhealthyImmediately: jest.fn(), markProviderUnhealthyWithRecoveryTime: jest.fn() };
        requestContext.set('gptMixedState', { selection: { model } });
        try {
            await handleUnaryRequest(res, service, model, body, codex, codex, 'none', null, manager, 'oauth', null,
                { CONFIG: config, mixedRequestSource: { provider: 'openaiResponses', body: { input: 'offline', model } } });
            expect(sends).toEqual(['/codex/responses']);
            expect(res.status).toBe(status);
            expect(getApiServiceWithFallback).not.toHaveBeenCalled();
            expect(getRequestAttempts(body)).toHaveLength(1);
            expect(requestContext.get('requestAudit').attempts).toEqual(getRequestAttempts(body));
            expect(requestContext.get('requestAudit').attempts[0]).toMatchObject({
                status: 'error', httpStatus: status, providerType: codex, providerUuid: 'oauth',
                noContentReason: null, errorCode: status === 401 ? 'token_invalidated' : 'offline_failure'
            });
            const policy = activeNoContentPolicy();
            expect(policy.sends).toBe(1);
            await expect(mixedRetryBody({ input: 'replacement' }, codex, key, {})).rejects.toBe(policy.lastError);
            // Also prove a bypass cannot enter Key.callApi's 5xx retry loop.
            await expect(candidate.callApi('/responses', { input: 'replacement' })).rejects.toBe(policy.lastError);
            expect(sends).toHaveLength(1);
        } finally { service.stopCacheCleanup(); }
    }));
});

test('replacement body retains authoritative policy, send count, content and remaining-budget start', async () => requestContext.run({}, async () => {
    const first = { input: 'offline' }, replacement = { input: 'replacement' };
    const policy = getNoContentPolicy(first, baseConfig);
    policy.sends = 2; policy.hasContent = true; policy.startedAt -= 109000;
    expect(replacement[NO_CONTENT_POLICY]).toBeUndefined();
    expect(getNoContentPolicy(replacement, baseConfig)).toBe(policy);
    expect(replacement[NO_CONTENT_POLICY]).toBe(policy);
    expect(activeNoContentPolicy({})).toBe(policy);
    await expect(mixedRetryBody(replacement, codex, key, {})).rejects.toMatchObject({ code: 'CODEX_NO_CONTENT_ROUTE_LOCKED' });
    expect(policy.sends).toBe(2); expect(policy.hasContent).toBe(true);
}));

test('inactive real common conversion still permits Key internal 5xx retry', async () => {
    let sends = 0;
    await loopback((req, res) => { sends++; res.writeHead(sends === 1 ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(sends === 1 ? { error: { message: 'offline' } } : { object: 'response', status: 'completed', output: [] }));
    }, async url => requestContext.run({ gptMixedState: { selection: { model } } }, async () => {
        const source = { input: 'offline', model };
        expect(getNoContentPolicy(source, { ...baseConfig, MODEL_PROVIDER: key })).toBeNull();
        const converted = await mixedRetryBody({}, codex, key, { CONFIG: {}, mixedRequestSource: { provider: 'openaiResponses', body: source } });
        expect(converted).not.toBe(source); expect(converted.input).toBe('offline');
        const candidate = new OpenAIResponsesApiService({ MODEL_PROVIDER: key, OPENAI_API_KEY: 'offline',
            OPENAI_BASE_URL: url, REQUEST_MAX_RETRIES: 1, REQUEST_BASE_DELAY: 1 });
        candidate._applySidecar = c => { c.proxy = false; return c; };
        await expect(candidate.callApi('/responses', converted)).resolves.toMatchObject({ status: 'completed' });
        expect(sends).toBe(2); expect(activeNoContentPolicy(converted)).toBeUndefined();
    }));
});

test.each(['getApiService', 'getApiServiceWithFallback'])('activated real %s rejects before acquiring any lease and retains existing ownership', async name => {
    const real = jest.requireActual('../src/services/service-manager.js');
    const store = {};
    await requestContext.run(store, async () => {
        const release = jest.fn(async () => true), releaseKey = jest.fn(async () => true);
        const scope = getProviderLeaseScope(store);
        await registerProviderLease(scope, { release }, { leaseId: 'existing', providerType: codex, uuid: 'oauth' }, model);
        store.potluckKeyConcurrencyLease = { release: releaseKey };
        const policy = getNoContentPolicy({ input: 'offline' }, baseConfig);
        const original = Object.assign(new Error('original HTTP failure'), { response: { status: 503 }, code: 'OFFLINE_503' });
        policy.lastError = original;
        try {
            await expect(real[name]({ ...baseConfig, MODEL_PROVIDER: key }, model, { acquireSlot: true })).rejects.toBe(original);
            expect(scope.leases.size).toBe(1); expect(scope.pending.size).toBe(0);
            expect(store.providerSelectionStarted).toBeUndefined();
            expect(release).not.toHaveBeenCalled(); expect(releaseKey).not.toHaveBeenCalled();
            const controller = new AbortController(); controller.abort();
            await expect(real[name](baseConfig, model, { abortSignal: controller.signal })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
        } finally { await closeProviderLeaseScope(store); }
        expect(scope.leases.size).toBe(0); expect(scope.pending.size).toBe(0);
        expect(release).toHaveBeenCalledTimes(1); expect(releaseKey).toHaveBeenCalledTimes(1);
    });
});

test.each([{ hasContent: true }, { replayDisabled: true }, { sends: 2 }])('common no-content guard rejects replay after %j', async boundary => requestContext.run({}, async () => {
    const body = { input: 'offline' }, policy = getNoContentPolicy(body, baseConfig);
    Object.assign(policy, boundary);
    const error = noContentError('completed_empty');
    const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false, setHeader() {},
        writeHead(s) { this.status = s; }, end() { this.writableEnded = true; } });
    await handleUnaryRequest(res, { generateContent: async () => { throw error; } }, model, body, codex, codex,
        'none', null, null, null, null, { CONFIG: baseConfig });
    expect(error).toMatchObject({ skipRetry: true, shouldSwitchCredential: false });
    expect(getCodexNoContentAlternative).not.toHaveBeenCalled(); expect(getApiServiceWithFallback).not.toHaveBeenCalled();
    expect(res.status).toBe(504);
}));

test('inactive Codex503 goes through common conversion then real Key503 internal retry to success', async () => {
    const wire = [];
    jest.spyOn(Math, 'random').mockReturnValue(0);
    await loopback(async (req, res) => {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        wire.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
        const failure = wire.length < 3;
        res.writeHead(failure ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(failure ? { error: { code: 'offline_error', message: 'offline' } }
            : { object: 'response', status: 'completed', model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }] }));
    }, async url => requestContext.run({ gptMixedState: { selection: { model } }, requestAudit: {} }, async () => {
        const config = { ...baseConfig, uuid: 'oauth', CODEX_BASE_URL: url + '/codex' };
        const service = new CodexApiService(config);
        service.isInitialized = true; service.accessToken = 'offline'; service.isExpiryDateNear = () => false;
        service._applySidecar = c => { c.proxy = false; return c; };
        const candidate = new OpenAIResponsesApiService({ MODEL_PROVIDER: key, uuid: 'key', OPENAI_API_KEY: 'offline',
            OPENAI_BASE_URL: url + '/key', REQUEST_MAX_RETRIES: 1, REQUEST_BASE_DELAY: 1 });
        candidate._applySidecar = c => { c.proxy = false; return c; };
        getApiServiceWithFallback.mockResolvedValue({ service: candidate, uuid: 'key', actualProviderType: key, actualModel: model });
        // tools (including []) deliberately excludes the no-content policy.
        const body = { input: 'processed', tools: [] };
        const res = Object.assign(new EventEmitter(), { writableEnded: false, headersSent: false, setHeader() {},
            writeHead(s) { this.status = s; }, end(value) { this.body = value; this.writableEnded = true; } });
        const manager = { releaseAccountSlot: jest.fn(), markProviderUnhealthy: jest.fn(), markProviderRequestSucceeded: jest.fn() };
        try {
            await handleUnaryRequest(res, service, model, body, 'openaiResponses', codex, 'none', null, manager, 'oauth', null,
                { CONFIG: config, mixedRequestSource: { provider: 'openaiResponses', body: { model, input: 'original', tools: [] } } });
            expect(wire.map(x => x.url)).toEqual(['/codex/responses', '/key/responses', '/key/responses']);
            expect(wire[0].body.input).not.toBe('original');
            expect(wire[1].body.input).toBe('original'); expect(wire[2].body.input).toBe('original');
            expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
            expect(activeNoContentPolicy()).toBeUndefined(); expect(res.status).toBe(200);
            expect(requestContext.get('requestAudit').attempts.map(a => [a.providerType, a.status, a.httpStatus]))
                .toEqual([[codex, 'error', 503], [key, 'error', 503], [key, 'success', 200]]);
            expect(manager.releaseAccountSlot.mock.calls.map(x => x[1])).toEqual(['oauth', 'key']);
        } finally { service.stopCacheCleanup(); }
    }));
});
