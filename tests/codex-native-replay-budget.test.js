import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import axios from 'axios';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { handleUnaryRequest, handleStreamRequest } from '../src/utils/common.js';
import requestContext from '../src/utils/context.js';
import { getApiServiceWithFallback } from '../src/services/service-manager.js';

let mockPool;
jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => mockPool, getApiServiceWithFallback: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), getCurrentRequestId: () => null } }));

const type = 'openai-codex-oauth';
const services = [];
beforeEach(() => {
    jest.clearAllMocks();
    getApiServiceWithFallback.mockResolvedValue(null);
    axios.request.mockReset();
    mockPool = Object.fromEntries(['markCodexQuotaBucketUnhealthy', 'markCodexRateLimitCooldown', 'markProviderUnhealthy',
        'markProviderUnhealthyImmediately', 'markProviderRequestSucceeded', 'releaseSlot'].map(k => [k, jest.fn()]));
});
afterEach(() => { for (const a of services.splice(0)) a.codexApiService.stopCacheCleanup(); });
function adapter(policy, limit = 4, uuid = 'synthetic-1') {
    const a = new CodexApiServiceAdapter({ MODEL_PROVIDER: type, uuid, retryPolicy: policy, MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: limit });
    a.codexApiService.isInitialized = true;
    a.codexApiService.isExpiryDateNear = () => false;
    services.push(a); return a;
}
function response() {
    return Object.assign(new EventEmitter(), { body: '', writableEnded: false, headersSent: false,
        writeHead(status) { this.statusCode = status; this.headersSent = true; }, setHeader() {},
        write(v) { this.body += String(v); return true; }, end(v = '') { this.body += String(v); this.writableEnded = true; } });
}
async function run(a, stream = false, limit = 4, model = 'gpt-image-2.6') {
    const res = response(), store = {};
    await requestContext.run(store, () => (stream ? handleStreamRequest : handleUnaryRequest)(res, a, model,
        { input: 'synthetic' }, type, type, 'none', null, mockPool, a.codexApiService.config.uuid, null,
        { CONFIG: { MODEL_PROVIDER: type, MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: limit }, maxRetries: 2 }));
    expect(res.listenerCount('close')).toBe(0);
    expect(res.listenerCount('error')).toBe(0);
    return { res, store };
}
test.each(['legacy', 'strict'].flatMap(policy => ['ECONNRESET', 'ECONNABORTED', 'cancel'].map(kind => [policy, kind])))
('native unary %s %s never replays and releases its lease', async (policy, kind) => {
    const a = adapter(policy);
    const error = Object.assign(new Error(`synthetic ${kind}`), { code: kind === 'cancel' ? 'ERR_CANCELED' : kind });
    axios.request.mockImplementation(async () => { if (kind === 'cancel') error.name = 'CanceledError'; throw error; });
    let captured;
    const original = a.generateContent.bind(a);
    a.generateContent = async (...args) => { try { return await original(...args); } catch (e) { captured = e; throw e; } };
    await run(a);
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(getApiServiceWithFallback).not.toHaveBeenCalled();
    expect(mockPool.releaseSlot).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ skipRetry: true, shouldSwitchCredential: false });
    if (policy === 'strict' && kind !== 'cancel') expect(error).toMatchObject({ codexRetryPolicy: 'strict', codexErrorClass: 'other' });
    if (kind === 'cancel') expect(captured).toMatchObject({ status: 499, code: 'REQUEST_ABORTED', skipRetry: true, shouldSwitchCredential: false });
});
test.each([false, true])('strict native stream=%s stops at unified attempt cap before selecting again', async stream => {
    const a = adapter('strict', 1);
    axios.request.mockRejectedValue(Object.assign(new Error('synthetic quota'), { response: { status: 429, data: { error: { code: 'usage_limit_reached' } } } }));
    const { store } = await run(a, stream, 1);
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(getApiServiceWithFallback).not.toHaveBeenCalled();
    expect(store.upstreamAttempts).toBe(1);
    expect(mockPool.releaseSlot).toHaveBeenCalledTimes(1);
});
test.each([false, true])('strict native stream=%s legal credential switch counts each send once', async stream => {
    const a = adapter('strict', 2), b = adapter('strict', 2, 'synthetic-2');
    getApiServiceWithFallback.mockResolvedValue({ service: b, actualProviderType: type, uuid: 'synthetic-2' });
    axios.request.mockRejectedValueOnce(Object.assign(new Error('synthetic quota'), { response: { status: 429, data: { error: { code: 'usage_limit_reached' } } } }))
        .mockResolvedValue({ status: 200, data: stream ? Readable.from(['data: {"type":"image_generation.completed","b64_json":"AA=="}\n\n']) : { data: [{ b64_json: 'AA==' }] } });
    const { store } = await run(a, stream, 2);
    expect(axios.request).toHaveBeenCalledTimes(2);
    expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
    expect(store.upstreamAttempts).toBe(2);
});
test.each([false, true])('strict text stream=%s has one owner for attempt counting', async stream => {
    const a = adapter('strict', 1);
    axios.request.mockRejectedValue(Object.assign(new Error('synthetic reset'), { code: 'ECONNRESET' }));
    const { store } = await run(a, stream, 1, 'gpt-6-sol');
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(store.upstreamAttempts).toBe(1);
    expect(getApiServiceWithFallback).not.toHaveBeenCalled();
});
test.each(['legacy', 'strict'])('native %s cancellation retains known provider failure without replay', async policy => {
    const a = adapter(policy), abort = new AbortController();
    const failure = Object.assign(new Error('synthetic quota at cancellation'), { response: { status: 429,
        data: { error: { code: 'usage_limit_reached' } } } });
    axios.request.mockImplementation(async () => { abort.abort(); throw failure; });
    await expect(a.generateContent('gpt-image-2.6', { input: 'synthetic', signal: abort.signal })).rejects.toMatchObject({
        status: 499, code: 'REQUEST_ABORTED', skipRetry: true, shouldSwitchCredential: false,
        providerFailure: { response: { status: 429 }, skipRetry: true, shouldSwitchCredential: false }
    });
    expect(axios.request).toHaveBeenCalledTimes(1);
    expect(getApiServiceWithFallback).not.toHaveBeenCalled();
});
test.each(['gpt-image-2', 'gpt-image-2.6'].flatMap(model => [1, 2].map(limit => [model, limit])))
('strict %s edit 520 replay shares total attempt budget=%s and preserves edit gates', async (model, limit) => {
    const a = adapter('strict', limit), api = a.codexApiService;
    const onSend = jest.fn(), rpm = jest.spyOn(api, 'consumeProviderRpm').mockResolvedValue();
    const edit = { signal: new AbortController().signal, responseStarted: () => false, deadline: Date.now() + 120000,
        minRemainingMs: 60000, onSend, on520: jest.fn(), hasSeen520: () => true };
    const failure = Object.assign(new Error('synthetic 520'), { response: { status: 520 } });
    axios.request.mockRejectedValueOnce(failure).mockResolvedValue({ status: 200, data: model === 'gpt-image-2.6'
        ? { data: [{ b64_json: 'AA==' }] } : 'data: {"type":"response.completed","response":{"output":[]}}\n\n' });
    await requestContext.run({}, async () => {
        await expect(a.generateContent(model, { input: 'synthetic' }, edit)).rejects.toBe(failure);
        expect(edit.on520).toHaveBeenCalledTimes(1);
        const replay = a.generateContent(model, { input: 'synthetic' }, { ...edit, isReplay: true });
        if (limit === 1) await expect(replay).rejects.toMatchObject({ code: 'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED' });
        else await replay;
        expect(axios.request).toHaveBeenCalledTimes(limit);
        expect(onSend).toHaveBeenCalledTimes(limit);
        expect(rpm).toHaveBeenCalledTimes(limit);
        expect(requestContext.get('upstreamAttempts')).toBe(limit);
    });
});
