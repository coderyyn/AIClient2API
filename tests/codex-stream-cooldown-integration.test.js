import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import axios from 'axios';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { handleStreamRequest } from '../src/utils/common.js';
import requestContext from '../src/utils/context.js';
import { getApiServiceWithFallback } from '../src/services/service-manager.js';

let mockPool;
jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => mockPool,
    getApiServiceWithFallback: jest.fn(async () => { throw new Error('Unexpected credential replay'); }) }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), getCurrentRequestId: () => null
} }));

beforeEach(() => {
    jest.clearAllMocks();
    mockPool = { markCodexQuotaBucketUnhealthy: jest.fn(), markCodexRateLimitCooldown: jest.fn(),
        markProviderUnhealthy: jest.fn(), markProviderUnhealthyImmediately: jest.fn(),
        markProviderRequestSucceeded: jest.fn(), releaseSlot: jest.fn() };
});

async function runStream(policy, kind, mode) {
    const type = 'openai-codex-oauth';
    const adapter = new CodexApiServiceAdapter({ MODEL_PROVIDER: type, uuid: 'Test-1', retryPolicy: policy,
        CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS: 0 });
    const api = adapter.codexApiService;
    api.isInitialized = true;
    const classify = jest.spyOn(api, 'applyRequestRetryPolicy');
    let capturedError;
    const originalStream = adapter.generateContentStream.bind(adapter);
    adapter.generateContentStream = async function* (...args) {
        try { yield* originalStream(...args); } catch (error) { capturedError = error; throw error; }
    };
    let partialSent = false;
    let releasePartial;
    const partialReady = new Promise(resolve => { releasePartial = resolve; });
    const disconnect = !['partial', 'before-output'].includes(mode);
    const partial = !['disconnected-before-output', 'before-output'].includes(mode);
    const nativeImage = kind === 'nativeSharing';
    const res = Object.assign(new EventEmitter(), { body: '', headersSent: false, writableEnded: false, destroyed: false,
        writeHead() { this.headersSent = true; },
        write(chunk) {
            if (this.destroyed) throw new Error('Unexpected write after disconnect');
            this.body += String(chunk);
            if (String(chunk).includes('synthetic-partial') || String(chunk).includes('partial_image_b64')) {
                partialSent = true;
                if (disconnect) {
                    this.destroyed = true;
                    this.emit(mode === 'error-after-output' ? 'error' : 'close', new Error('Synthetic disconnect'));
                }
                releasePartial();
            }
            return true;
        },
        end(chunk = '') { this.body += chunk; this.writableEnded = true; }
    });
    const payload = ['slow_down','rate_limit_exceeded'].includes(kind)
        ? {code:kind, type:'server_error',message:'synthetic safety usage limit has been reached; please retry',
            headers:{'retry-after-ms':'12000'}}
        : ['sharing', 'nativeSharing'].includes(kind)
        ? { code: 'subscription_sharing_usage_limit_exceeded', type: 'invalid_request_error', message: 'synthetic quota', resets_in_seconds: 7200 }
        : { code: 'usage_limit_reached', type: 'usage_limit_reached', message: 'synthetic quota', resets_in_seconds: 7200 };
    axios.request.mockImplementation(async () => {
        if (!partial && disconnect) { res.destroyed = true; res.emit('close'); }
        return { status: 200, data: Readable.from((async function* () {
            if (partial) {
                yield Buffer.from(nativeImage
                    ? 'data: {"type":"image_generation.partial_image","b64_json":"AA==","partial_image_index":0}\n\n'
                    : 'data: {"type":"response.output_text.delta","delta":"synthetic-partial"}\n\n');
                await partialReady;
            }
            if (kind === 'cancel') throw Object.assign(new Error('Synthetic cancellation'), { name: 'AbortError', code: 'ABORT_ERR' });
            if (kind === 'ordinary429') throw Object.assign(new Error('Synthetic upstream rate limit'), { response: {
                status: 429, headers: { 'retry-after': '7200' }, data: { error: { code: 'rate_limit_exceeded' } }
            } });
            yield Buffer.from(`data: ${JSON.stringify({ type: 'response.failed', response: { error: payload } })}\n\n`);
        })()) };
    });
    try {
        await requestContext.run({}, () => handleStreamRequest(res, adapter, nativeImage ? 'gpt-image-2.6' : 'gpt-6-sol', { input: 'synthetic' }, type, type,
            'none', null, mockPool, 'Test-1', null, { CONFIG: { MODEL_PROVIDER: type,
                RATE_LIMIT_COOLDOWN_ENABLED:['slow_down','rate_limit_exceeded'].includes(kind) }, maxRetries: mode === 'before-output' ? 0 : 2 }));
        expect(axios.request).toHaveBeenCalledTimes(1);
        expect(getApiServiceWithFallback).not.toHaveBeenCalled();
        expect(partialSent).toBe(partial);
        expect(mockPool.releaseSlot).toHaveBeenCalledTimes(1);
        expect(res.listenerCount('close')).toBe(0);
        expect(res.listenerCount('error')).toBe(0);
        return { error: classify.mock.calls[0]?.[0] || capturedError, capturedError, res };
    } finally { releasePartial(); classify.mockRestore(); api.stopCacheCleanup(); }
}

test.each(['sharing', 'usage', 'ordinary429', 'nativeSharing'].flatMap(kind =>
    ['partial', 'disconnected-before-output', 'close-after-output', 'error-after-output'].map(mode => [kind, mode])))
('real strict adapter + outer stream cools %s once before %s early return, without replay', async (kind, mode) => {
    const before = Date.now();
    const { error } = await runStream('strict', kind, mode);
    expect(error).toMatchObject({ response: { status: 429 }, retryAfterMs: 7200000 });
    const quota = mockPool.markCodexQuotaBucketUnhealthy;
    const rate = mockPool.markCodexRateLimitCooldown;
    expect(quota.mock.calls.length + rate.mock.calls.length).toBe(1);
    const selected = kind === 'ordinary429' ? rate : quota;
    expect(selected).toHaveBeenCalledTimes(1);
    expect(selected.mock.calls[0][4].getTime()).toBeGreaterThanOrEqual(before + 7200000);
});

test.each(['sharing', 'usage', 'ordinary429'])('strict %s does not cool twice when the normal pre-output catch continues', async kind => {
    await runStream('strict', kind, 'before-output');
    expect(mockPool.markCodexQuotaBucketUnhealthy.mock.calls.length + mockPool.markCodexRateLimitCooldown.mock.calls.length).toBe(1);
});

test.each(['sharing', 'usage', 'ordinary429'].flatMap(kind =>
    ['partial', 'close-after-output'].map(mode => [kind, mode])))
('legacy 222 contract: %s on %s preserves upstream failure state without replay', async (kind, mode) => {
    const { error } = await runStream('legacy', kind, mode);
    expect(error.codexRetryPolicy).toBeUndefined();
    if (kind === 'sharing' || (kind === 'usage' && mode === 'close-after-output')) {
        expect(mockPool.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
        expect(mockPool.markCodexQuotaBucketUnhealthy.mock.calls[0][2]).toBe('general');
        expect(mockPool.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()).toBeGreaterThanOrEqual(Date.now() + 7199000);
    } else {
        expect(mockPool.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
    }
    expect(mockPool.markCodexRateLimitCooldown).not.toHaveBeenCalled();
});

test.each(['strict','legacy'].flatMap(policy=>['slow_down','rate_limit_exceeded'].flatMap(code=>
    ['partial','close-after-output','disconnected-before-output'].map(mode=>[policy,code,mode]))))(
    '%s %s after %s applies one ordinary cooldown, never a quota penalty', async (policy,code,mode)=>{
        const now=Date.now();
        const {error}=await runStream(policy,code,mode);
        expect(error.response.status).toBe(429);
        expect(mockPool.markCodexRateLimitCooldown).toHaveBeenCalledTimes(1);
        expect(mockPool.markCodexRateLimitCooldown.mock.calls[0][4].getTime()).toBeGreaterThanOrEqual(now+12000);
        expect(mockPool.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
        expect(mockPool.markProviderUnhealthyImmediately).not.toHaveBeenCalled();
    });

test.each(['legacy', 'strict'])('%s pure cancellation without a known upstream error does not cool or replay', async policy => {
    const { capturedError } = await runStream(policy, 'cancel', 'close-after-output');
    expect(capturedError).toMatchObject({ status: 499, code: 'REQUEST_ABORTED' });
    expect(mockPool.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
    expect(mockPool.markCodexRateLimitCooldown).not.toHaveBeenCalled();
});
