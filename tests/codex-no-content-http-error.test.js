import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import axios from 'axios';
import { jest } from '@jest/globals';
import { readObservedCodexResponse } from '../src/runtime/codex-no-content.js';
import { applyProviderRateLimitCooldown, captureSafeUpstreamErrorDiagnostic, getRetryAfterMs, isDefinitiveProviderAuthFailure } from '../src/utils/common.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { REQUEST_ABORT_SIGNAL } from '../src/runtime/request-abort.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import requestContext from '../src/utils/context.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
} }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

// Real loopback HTTP, no credentials or external upstream requests.
async function withUpstream(handler, run) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try { await run(`http://127.0.0.1:${server.address().port}`); }
    finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

async function observeError(url, { timeoutMs = 100, requestSignal, onHeaders, beforeSendMs = 0, startedAgo = 0 } = {}) {
    const policy = { startedAt: performance.now() - startedAgo, timeoutMs, sends: 0 }, attempt = {};
    let transport, body, original, watchdogFired = false;
    const watchdog = setTimeout(() => { watchdogFired = true; body?.destroy(); }, 700);
    const started = performance.now();
    try {
        const error = await readObservedCodexResponse(async config => {
            transport = config.signal;
            if (beforeSendMs) await new Promise(resolve => setTimeout(resolve, beforeSendMs));
            try { return await axios.request({ ...config, url, proxy: false }); }
            catch (error) {
                original = error; body = error.response?.data;
                onHeaders?.();
                throw error;
            }
        }, {}, policy, attempt, requestSignal).catch(error => error);
        const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
        return { error, original, diagnostic, transport, body, attempt, policy,
            elapsed: performance.now() - started, watchdogFired };
    } finally { clearTimeout(watchdog); }
}

test.each([503,529].flatMap(status=>['strict','legacy'].flatMap(policy=>
    ['complete','broken','incomplete-http','limit','exact-limit'].map(kind=>[status,policy,kind]))))(
    'pooled HTTP %i %s only trusts complete authentication evidence (%s)', async(status,retryPolicy,kind)=>{
        const payload = JSON.stringify({response:{error:{code:'token_invalidated'}}});
        const data = Readable.from((async function*(){
            yield Buffer.from(kind.includes('limit') ? payload.padEnd(65536,' ') : payload);
            if(kind==='limit') yield Buffer.from('not part of a JSON document');
            if(kind==='broken') throw new Error('synthetic interruption');
        })());
        const original=Object.assign(new Error('upstream'),{response:{
            status, data, headers:{},request:{res:{complete:kind!=='incomplete-http'}}
        }});
        const policy={startedAt:performance.now(),timeoutMs:500,sends:0};
        const error=await readObservedCodexResponse(async()=>{throw original;},{},policy,{}).catch(e=>e);
        expect(error).toBe(original);
        await captureSafeUpstreamErrorDiagnostic(error);
        const service=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth'});
        try {
            service.applyRequestRetryPolicy(error,{retryPolicy});
            const complete=['complete','exact-limit'].includes(kind);
            expect(isDefinitiveProviderAuthFailure(error)).toBe(complete);
            if(!complete) {
                expect(policy.transportInterrupted).toBe(true);
                expect(error.skipRetry).toBe(true);
            }
        } finally {service.stopCacheCleanup();}
    });

test.each([503,529].flatMap(status=>['legacy','strict'].map(mode=>[status,mode])))(
    'an interrupted %i %s quota-looking prefix never changes account availability',async(status,retryPolicy)=>{
        const data=Readable.from((async function*(){
            yield JSON.stringify({error:{type:'insufficient_quota',code:'insufficient_quota',resets_in_seconds:3600}});
            throw new Error('synthetic interruption');
        })());
        const original=Object.assign(new Error('upstream'),{response:{status,data,headers:{}}});
        const error=await readObservedCodexResponse(async()=>{throw original;},{},{startedAt:performance.now(),timeoutMs:500,sends:0},{}).catch(e=>e);
        const service=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth'});
        const pool={markCodexQuotaBucketUnhealthy:jest.fn()};
        try {
            service.applyRequestRetryPolicy(error,{retryPolicy});
            expect(applyProviderRateLimitCooldown({error, providerPoolManager:pool,providerUuid:'fixture',
                providerType:'openai-codex-oauth',requestedModel:'gpt-6-luna',
                config:{potluckKeyData:{routingMode:'pool',queueTimeoutMs:2000}}})).toBe(false);
            expect(pool.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
        } finally {service.stopCacheCleanup();}
    });

test('synthetic rejected 503 stream is destroyed even when send ignores transport abort', async () => {
    const stream = new PassThrough();
    const original = Object.assign(new Error('offline 503'), { response: { status: 503, data: stream } });
    let transport;
    const result = await readObservedCodexResponse(async config => {
        transport = config.signal; throw original;
    }, {}, { startedAt: performance.now(), timeoutMs: 20, sends: 0 }, {}).catch(error => error);
    expect(result).toBe(original);
    expect(transport.aborted).toBe(true);
    expect(stream.destroyed).toBe(true);
    expect(result.response.data).toBe('');
    expect(result.isCodexNoContent).toBeUndefined();
});

test.each(['stall', 'drip'])('503 headers then %s retains HTTP classification within the attempt deadline', async mode => {
    await withUpstream((req, res) => {
        res.writeHead(503, { 'x-request-id': 'offline-503', 'retry-after': '3' });
        res.flushHeaders();
        if (mode === 'drip') {
            const timer = setInterval(() => res.write(' '), 15);
            res.on('close', () => clearInterval(timer));
        }
    }, async url => {
        const result = await observeError(url);
        expect(result.watchdogFired).toBe(false);
        expect(result.elapsed).toBeLessThan(500);
        expect(result.error).toBe(result.original);
        expect(result.error.isCodexNoContent).toBeUndefined();
        expect(result.diagnostic).toMatchObject({ status: 503, requestId: 'offline-503', retryAfter: '3' });
        expect(result.transport.aborted).toBe(true);
        expect(result.body.destroyed).toBe(true);
        expect(result.attempt.noContentReason).toBeNull();
        expect(result.policy.sends).toBe(1);
    });
});

test.each([
    { timeoutMs: 250, beforeSendMs: 200 },
    { timeoutMs: 1000, startedAgo: 109750, beforeSendMs: 100 }
])('non-2xx body uses the remaining attempt/overall budget: %j', async options => {
    await withUpstream((req, res) => { res.writeHead(503); res.flushHeaders(); }, async url => {
        const result = await observeError(url, options);
        expect(result.watchdogFired).toBe(false);
        expect(result.elapsed).toBeLessThan(380);
        expect(result.transport.aborted).toBe(true);
        expect(result.error.response.status).toBe(503);
    });
});

test.each([
    [503, {}, { error: { code: 'server_error', message: 'offline unavailable' } }, null],
    [429, {}, { error: { code: 'insufficient_quota', message: 'offline quota' }, retry_after: 7 }, 7000],
    [429, { 'retry-after': '3' }, { error: { code: 'rate_limit_exceeded' }, retry_after: 7 }, 3000],
    [401, {}, { error: { code: 'token_invalidated', message: 'offline invalid token' } }, null]
])('immediate short %s body preserves JSON, auth/quota and RetryAfter semantics', async (status, headers, payload, retryMs) => {
    await withUpstream((req, res) => {
        res.writeHead(status, headers); res.end(JSON.stringify(payload));
    }, async url => {
        const result = await observeError(url);
        expect(result.error).toBe(result.original);
        expect(result.error.response.data).toEqual(payload);
        expect(result.diagnostic).toMatchObject({ status, code: payload.error.code });
        expect(result.error.isCodexNoContent).toBeUndefined();
        expect(result.transport.aborted).toBe(false);
        expect(result.attempt.noContentReason).toBeNull();
        if (retryMs !== null) expect(getRetryAfterMs(result.error)).toBe(retryMs);
        if (status === 401) expect(isDefinitiveProviderAuthFailure(result.error)).toBe(true);
    });
});

test('error body cumulative bytes are bounded even when delivered in many chunks', async () => {
    await withUpstream((req, res) => {
        res.writeHead(503); res.flushHeaders();
        const timer = setInterval(() => res.write('x'.repeat(8192)), 2);
        res.on('close', () => clearInterval(timer));
    }, async url => {
        const result = await observeError(url, { timeoutMs: 500 });
        expect(result.watchdogFired).toBe(false);
        expect(typeof result.error.response.data).toBe('string');
        expect(Buffer.byteLength(result.error.response.data)).toBe(64 * 1024);
        expect(result.body.destroyed).toBe(true);
        expect(result.diagnostic).toMatchObject({ status: 503, truncated: true });
    });
});

test.each([0, 15, 100])('request cancel race at %sms destroys the error body and retains upstream status', async delay => {
    const controller = new AbortController();
    let cancel;
    await withUpstream((req, res) => { res.writeHead(429, { 'retry-after': '2' }); res.flushHeaders(); }, async url => {
        try {
            const result = await observeError(url, { requestSignal: controller.signal,
                onHeaders: () => { if (delay === 0) controller.abort(); else cancel = setTimeout(() => controller.abort(), delay); } });
            expect(result.watchdogFired).toBe(false);
            expect(result.body.destroyed).toBe(true);
            expect(result.error.response.status).toBe(429);
            expect(getRetryAfterMs(result.error)).toBe(2000);
            expect(result.error.isCodexNoContent).toBeUndefined();
        } finally { clearTimeout(cancel); }
    });
});

test.each(['timeout', 'cancel', 'quota', 'auth'])('real HTTP adapter preserves final attempt classification for %s', async mode => requestContext.run({}, async () => {
    const controller = new AbortController();
    let cancel, sends = 0;
    await withUpstream((req, res) => {
        sends++;
        const status = mode === 'auth' ? 401 : mode === 'timeout' ? 503 : 429;
        res.writeHead(status, { 'retry-after': '2' });
        res.flushHeaders();
        if (mode === 'cancel') cancel = setTimeout(() => controller.abort(), 10);
        if (mode === 'auth' || mode === 'quota') res.end(JSON.stringify({ error: {
            code: mode === 'auth' ? 'token_invalidated' : 'insufficient_quota', message: 'offline failure'
        } }));
    }, async url => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', CODEX_BASE_URL: url,
            potluckKeyData: { routingMode: 'pool', queueTimeoutMs: 40000 }, CODEX_NO_CONTENT_TIMEOUT_MS: 100 });
        service.isInitialized = true; service.accessToken = 'offline'; service.isExpiryDateNear = () => false;
        service._applySidecar = config => { config.proxy = false; return config; };
        service.triggerBackgroundRefresh = jest.fn();
        const body = { input: 'offline', [REQUEST_ABORT_SIGNAL]: controller.signal };
        try {
            const error = await service.generateContent('gpt-6-sol', body).catch(error => error);
            expect(sends).toBe(1);
            expect(error.isCodexNoContent).toBeUndefined();
            expect(getRequestAttempts(body)[0]).toMatchObject({ status: mode === 'cancel' ? 'client_aborted' : 'error' });
            if (mode === 'cancel') {
                expect(error.code).toBe('REQUEST_ABORTED');
                expect(error.providerFailure.response.status).toBe(429);
            } else {
                expect(controller.signal.aborted).toBe(false);
                expect(getRequestAttempts(body)[0].noContentReason).toBeNull();
                if (mode === 'quota') expect(error).toMatchObject({ isCodexRateLimit: true, details: { reason: 'UPSTREAM_RATE_LIMIT' } });
                if (mode === 'auth') {
                    expect(error).toMatchObject({ shouldSwitchCredential: true, skipErrorCount: true });
                    expect(service.triggerBackgroundRefresh).toHaveBeenCalledTimes(1);
                }
            }
        } finally { clearTimeout(cancel); service.stopCacheCleanup(); }
    });
}));
