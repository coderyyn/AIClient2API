import { Readable } from 'node:stream';
import axios from 'axios';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../src/providers/openai/codex-fingerprint.js';

let mockPool;
jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => mockPool }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

beforeEach(() => {
    axios.request.mockReset();
    mockPool = { markCodexQuotaBucketUnhealthy: jest.fn() };
});

function service(policy = 'strict', extra = {}) {
    const result = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', retryPolicy: policy, ...extra });
    result.isInitialized = true;
    return result;
}

function failedStream(type, partial, newline) {
    const payload = { code: 'subscription_sharing_usage_limit_exceeded', type: 'usage_limit_reached',
        message: 'synthetic quota', resets_at: Math.floor(Date.now() / 1000) + 7200, resets_in_seconds: 7200 };
    const terminal = type === 'error' ? { type, error: payload } : { type, response: { error: payload } };
    const chunks = partial ? ['data: {"type":"image_generation.partial_image","b64_json":"AA==","partial_image_index":0}\n\n'] : [];
    chunks.push(`data: ${JSON.stringify(terminal)}${newline ? '\n\n' : ''}`);
    const stream = Readable.from(chunks);
    axios.request.mockResolvedValue({ status: 200, data: stream });
    return { payload, stream };
}

const strictCases = ['error', 'response.failed'].flatMap(type => [false, true].flatMap(partial => [false, true].map(newline => [type, partial, newline])));
test.each(strictCases)('native strict %s partial=%s newline=%s retains quota/reset and cools without replay', async (type, partial, newline) => {
    const api = service();
    const { payload, stream } = failedStream(type, partial, newline);
    const seen = [];
    let failure;
    try {
        try { for await (const event of api.generateContentStream('gpt-image-2.6', { input: 'synthetic' })) seen.push(event); }
        catch (error) { failure = error; }
        expect(failure).toMatchObject({ response: { status: 429, data: { error: payload } },
            codexErrorClass: 'quota_exhausted', isCodexUsageLimit: true, shouldSwitchCredential: !partial, skipRetry: partial });
        expect(failure.retryAfterMs).toBeGreaterThan(7198000);
        expect(mockPool.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
        expect(mockPool.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()).toBeGreaterThan(Date.now() + 7198000);
        expect(seen).toHaveLength(partial ? 1 : 0);
        expect(axios.request).toHaveBeenCalledTimes(1);
        expect(stream.destroyed).toBe(true);
    } finally { api.stopCacheCleanup(); }
});

const legacyCases = [
    ['error', true, 502, 'synthetic quota'],
    ['error', false, undefined, 'incomplete terminal event'],
    ['response.failed', true, undefined, 'ended before completion'],
    ['response.failed', false, undefined, 'incomplete terminal event']
].flatMap(args => [false, true].map(partial => [...args, partial]));
test.each(legacyCases)('native legacy %s newline=%s retains old status=%s/message=%s partial=%s', async (type, newline, status, message, partial) => {
    const api = service('legacy');
    failedStream(type, partial, newline);
    let failure;
    try {
        try { for await (const _event of api.generateContentStream('gpt-image-2.6', { input: 'synthetic' })) { /* consume */ } }
        catch (error) { failure = error; }
        expect(failure.message).toContain(message);
        expect(failure.status).toBe(status);
        expect(failure.response).toBeUndefined();
        expect(failure).toMatchObject({ skipRetry: true, shouldSwitchCredential: false });
        expect(failure.codexErrorClass).toBeUndefined();
        expect(mockPool.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
        expect(axios.request).toHaveBeenCalledTimes(1);
    } finally { api.stopCacheCleanup(); }
});

test.each([false, true])('mapped native images map headers but never inject prompt_cache_key (stream=%s)', async stream => {
    const api = service('strict', { identity: 'fixed', session: 'mapped' });
    const body = { input: 'synthetic', prompt_cache_key: 'synthetic-cache', [CODEX_FINGERPRINT_CONTEXT_KEY]: {
        originalClientSessionId: 'synthetic-session', callerKeyHash: 'synthetic-key-hash', inboundCodexHeaders: { 'session-id': 'synthetic-session' }
    } };
    axios.request.mockResolvedValue({ status: 200, data: stream
        ? Readable.from(['data: {"type":"image_generation.completed","b64_json":"AA=="}\n\n']) : { data: [{ b64_json: 'AA==' }] } });
    try {
        if (stream) for await (const _event of api.generateContentStream('gpt-image-2.6', body)) { /* consume */ }
        else await api.generateContent('gpt-image-2.6', body);
        const outbound = axios.request.mock.calls[0][0];
        // /images/* has no prompt_cache_key field; mapped guarantees apply to the session headers here.
        expect(outbound.data).not.toHaveProperty('prompt_cache_key');
        expect(outbound.headers['session-id']).not.toBe('synthetic-session');
        expect(outbound.headers['session-id']).toBe(outbound.headers['thread-id']);
        expect(outbound.headers['x-client-request-id']).toBe(outbound.headers['thread-id']);
    } finally { api.stopCacheCleanup(); }
});
