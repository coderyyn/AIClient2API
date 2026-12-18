import { jest } from '@jest/globals';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import axios from 'axios';
import sharp from 'sharp';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { runtimeImageCapacity } from '../src/runtime/runtime-image-capacity.js';
import '../src/converters/register-converters.js';

jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/tls-sidecar.js', () => ({ getTLSSidecar: jest.fn(() => ({ isReady: () => false })) }));
jest.mock('../src/providers/adapter.js', () => ({
    getRegisteredProviders: () => ['openai-codex-oauth'],
    isRegisteredProvider: provider => provider === 'openai-codex-oauth'
}));
jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null), getApiService: jest.fn(), getProviderStatus: jest.fn(),
    getApiServiceWithFallback: jest.fn(), getCodexNoContentAlternative: jest.fn()
}));
jest.mock('../src/services/ui-manager.js', () => ({
    handleUIApiRequests: jest.fn(async () => false), serveStaticFiles: jest.fn(async () => false)
}));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
    runWithContext: (_id, callback) => callback()
} }));
const mockHooks = jest.fn(async () => {});
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({
    isPublicRoute: (method, path) => method === 'GET' && path === '/api/potluckuser/usage',
    isPluginStaticPath: () => false, executeRoutes: async () => false,
    executeAuth: async () => ({ handled: false, authorized: true }),
    executeMiddleware: async () => ({ handled: false }), executeHook: mockHooks
}) }));

const urls = ['https://images.example/first.png', 'http://images.example/second.png'];
const body = (model = 'gpt-image-2', images = urls) => ({
    model, prompt: 'mock recolor', images: images.map(image_url => ({ image_url })),
    n: 1, size: '1024x1024', response_format: 'b64_json'
});
let service, transport, png;
beforeEach(async () => {
    jest.clearAllMocks();
    service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
    service.isInitialized = true;
    service.accessToken = 'mock-token';
    service.accountId = 'mock-account';
    jest.spyOn(service, 'consumeProviderRpm').mockResolvedValue();
    transport = jest.spyOn(axios, 'request');
    getApiServiceWithFallback.mockResolvedValue({ service, actualProviderType: 'openai-codex-oauth', uuid: 'mock-provider' });
    png = (await sharp({ create: { width: 1024, height: 1024, channels: 3, background: 'green' } }).png().toBuffer()).toString('base64');
});
afterEach(() => { service.stopCacheCleanup(); jest.restoreAllMocks(); });

async function request(payload, { path = '/v1/images/edits', contentType = 'application/json', raw = false, config = {} } = {}) {
    const req = Readable.from(Buffer.from(raw ? payload : JSON.stringify(payload)));
    req.complete = true;
    req.method = 'POST'; req.url = path;
    req.headers = { host: 'localhost', ...(contentType === null ? {} : { 'content-type': contentType }) };
    req.socket = { remoteAddress: '127.0.0.1' };
    const res = Object.assign(new EventEmitter(), {
        headers: {}, statusCode: 200, writableEnded: false, body: '',
        setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
        getHeader(key) { return this.headers[key.toLowerCase()]; },
        writeHead(status, headers = {}) { this.statusCode = status; Object.entries(headers).forEach(([k,v]) => this.setHeader(k,v)); },
        end(value = '') { this.body = value; this.writableEnded = true; this.writableFinished = true; this.emit('finish'); }
    });
    const pool = { releaseSlot: jest.fn(), markProviderUnhealthy: jest.fn(), markProviderUnhealthyImmediately:jest.fn() };
    await createRequestHandler({ UI_ENABLED: false, MODEL_PROVIDER: 'openai-codex-oauth', providerPools: {}, ...config }, pool)(req, res);
    return { res, pool };
}

function succeed(model) {
    transport.mockResolvedValue(model === 'gpt-image-2.6'
        ? { status: 200, data: { data: [{ b64_json: png }] } }
        : { status: 200, data: 'data: ' + JSON.stringify({ type: 'response.completed', response: {
            output: [{ type: 'image_generation_call', result: png, output_format: 'png' }]
        } }) + '\n\n' });
}

describe('JSON edits through the public request handler and real Codex transport', () => {
    test.each(['/v1/images/edits','/v1/images/generations'])('native pool %s retries a revoked credential without replaying a successful sibling', async path => {
        const other = new CodexApiService({ ...service.config, uuid: 'other' });
        other.isInitialized = true;
        other.accountId = 'other-account';
        other.accessToken = 'offline';
        jest.spyOn(other, 'consumeProviderRpm').mockResolvedValue();
        getCodexNoContentAlternative.mockResolvedValue({service:other,uuid:'other',serviceConfig:{codexAccountKey:'other-account'}});
        service.config.uuid = 'mock-provider';
        const ok = {status:200,data:{data:[{b64_json:png}],usage:{input_tokens:5,total_tokens:5}}};
        transport.mockResolvedValueOnce(ok).mockRejectedValueOnce(Object.assign(new Error('unauthorized'),{
            response:{status:401,data:{error:{code:'token_revoked'}}}
        })).mockResolvedValueOnce({...ok,data:{...ok.data,usage:{input_tokens:8,total_tokens:8}}});
        try {
            const payload = {...body('gpt-image-2.6'),n:2};
            if(path.endsWith('generations'))delete payload.images;
            const {res,pool} = await request(payload,{path,config:{potluckKeyData:{routingMode:'pool'}}});
            expect(res.statusCode).toBe(200);
            expect(JSON.parse(res.body).data).toHaveLength(2);
            expect(transport.mock.calls.map(([c])=>c.headers['chatgpt-account-id'])).toEqual(['mock-account','mock-account','other-account']);
            expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
            expect(pool.releaseSlot).toHaveBeenCalledTimes(2);
            expect(pool.markProviderUnhealthyImmediately).toHaveBeenCalledTimes(1);
            expect(mockHooks.mock.calls.filter(([n])=>n==='onStreamChunk').map(([,v])=>
                [v.usageAttempt.providerUuid,v.nativeChunk.usage.total_tokens])).toEqual([['mock-provider',5],['other',8]]);
            expect(mockHooks.mock.calls.filter(([name])=>name==='onUnaryResponse')).toHaveLength(1);
            expect(mockHooks.mock.calls.filter(([name])=>name==='onContentGenerated')).toHaveLength(1);
        } finally {other.stopCacheCleanup();}
    });
    test.each(['veto','legacy-veto','legacy-unknown','unknown','mixed','second401','no-slot','expired','disabled','fixed','late','selection-expired'])(
        'native edit 401 stops safely on %s', async kind => {
        const other = new CodexApiService({...service.config, uuid:'other'});
        other.isInitialized=true;other.accountId='synthetic';other.accessToken='offline';
        const fake = jest.spyOn(Date,'now');
        jest.spyOn(other,'consumeProviderRpm').mockImplementation(async()=>{
            if(kind==='late')fake.mockReturnValue(Date.now()+70000);
        });
        service.config.uuid='mock-provider';
        const denied=()=>Object.assign(new Error('synthetic'),{response:{status:401,
            headers:kind.endsWith('veto')?{'x-should-retry':'false'}:{},
            data:{error:{code:kind.endsWith('unknown')?'unknown':'token_revoked'}}}});
        transport.mockImplementation(async()=>{throw denied();});
        if(kind==='mixed')transport.mockRejectedValueOnce(Object.assign(new Error('bad gateway'),{response:{status:502}}));
        getCodexNoContentAlternative.mockImplementation(async()=>{
            if(kind==='no-slot')throw new Error('capacity');
            if(kind==='selection-expired')fake.mockReturnValue(Date.now()+70000);
            return {service:other,uuid:'other',serviceConfig:{}};
        });
        try{
            const {res,pool}=await request({...body(kind.startsWith('legacy-')?'gpt-image-2':'gpt-image-2.6'),n:kind==='mixed'?2:1},{config:{
                potluckKeyData:{routingMode:kind==='fixed'?'fixed':'pool'},REQUEST_MAX_RETRIES:kind==='disabled'?0:3,
                CODEX_RETRY_MAX_DURATION_MS:kind==='expired'?50:120000
            }});
            expect(res.statusCode).toBe(kind==='late'?504:401);
            expect(transport).toHaveBeenCalledTimes(['second401','mixed'].includes(kind)?2:1);
            expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(['second401','late','no-slot','selection-expired'].includes(kind)?1:0);
            expect(pool.releaseSlot).toHaveBeenCalledTimes(['second401','late','selection-expired'].includes(kind)?2:1);
            if(kind==='selection-expired')expect(pool.markProviderUnhealthyImmediately).toHaveBeenCalledTimes(1);
            if(kind==='second401')expect(pool.markProviderUnhealthyImmediately).toHaveBeenCalledTimes(2);
            expect(mockHooks.mock.calls.filter(([name])=>name==='onContentGenerated')).toHaveLength(0);
        }finally{fake.mockRestore();other.stopCacheCleanup();}
    });
    test('strict policy refusal is returned without switching credentials', async () => {
        service.config.retryPolicy = 'strict';
        transport.mockResolvedValue({ status: 200, data: 'data: ' + JSON.stringify({ type: 'response.completed', response: {
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Synthetic safety refusal' }] }]
        } }) + '\n\n' });
        const { res } = await request(body());
        expect(res.statusCode).toBe(400);
        expect(transport).toHaveBeenCalledTimes(1);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
    });

    test.each(['gpt-image-2','gpt-image-2.6'].flatMap(model=>[false,true].flatMap(first=>
        ['direct','replayed','incomplete','unknown'].map(mode=>[model,first,mode]))))
    ('%s tool throttle and independent revocation (tool first=%s, %s)',async(model,first,mode)=>{
        service.config.uuid='mock-provider';
        const failure=(status,code)=>Object.assign(new Error('synthetic'),{response:{status,data:{error:{code}}}});
        const tool=failure(429,'tool_rate_limit_exceeded'), revoked=failure(401,mode==='unknown'?'unknown':'token_revoked');
        if(mode==='incomplete')revoked.response.request={res:{complete:false}};
        const other=mode==='direct'?revoked:failure(520,'gateway_error');
        transport.mockRejectedValueOnce(first?tool:other).mockRejectedValueOnce(first?other:tool);
        if(mode!=='direct')transport.mockRejectedValueOnce(revoked);
        const {res,pool}=await request({...body(model),n:2},{config:{potluckKeyData:{routingMode:'pool'},REQUEST_MAX_RETRIES:3}});
        expect(res.statusCode).toBe(429);
        expect(transport).toHaveBeenCalledTimes(mode==='direct'?2:3);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(pool.markProviderUnhealthyImmediately).toHaveBeenCalledTimes(['direct','replayed'].includes(mode)?1:0);
    });
    test.each(['gpt-image-2','gpt-image-2.6'].flatMap(model=>['520','ordinary','tool-first'].map(first=>[model,first])))
    ('%s edit keeps tool throttle across %s failures',async(model,first)=>{
        service.config.retryPolicy='strict';
        const code='tool_rate_limit_exceeded';
        const failure=(status,errorCode)=>Object.assign(new Error('synthetic'),{code:'ERR_BAD_REQUEST',
            response:{status,headers:{'retry-after':'4'},data:JSON.stringify({error:{code:errorCode}})}});
        const limited=failure(429,code);
        const other=failure(first==='520'?520:429,'rate_limit_exceeded');
        transport.mockRejectedValueOnce(first==='tool-first'?limited:other)
            .mockRejectedValueOnce(first==='tool-first'?other:limited);
        const {res,pool}=await request({...body(model),n:first==='520'?1:2});
        expect(transport).toHaveBeenCalledTimes(2);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        expect(pool.markProviderUnhealthy).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(429);
        expect(res.getHeader('retry-after')).toBe('4');
        expect(JSON.parse(res.body).error).toMatchObject({code,retry_after_ms:4000});
        expect(limited).toMatchObject({skipRetry:true,shouldSwitchCredential:false});
    });
    test.each(['gpt-image-2', 'gpt-image-2.6'])('strict keeps the single 520 replay for %s', async model => {
        service.config.retryPolicy = 'strict';
        succeed(model);
        transport.mockRejectedValueOnce(Object.assign(new Error('synthetic upstream'), { response: { status: 520 } }));
        const { res } = await request(body(model));
        expect(res.statusCode).toBe(200);
        expect(transport).toHaveBeenCalledTimes(2);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
    });
    test.each(['/v1/images/edits', '/openai-codex-oauth/v1/images/edits'].flatMap(path =>
        ['gpt-image-2', 'gpt-image-2.6'].flatMap(model => [1, 2].map(count => [path, model, count]))
    ))('%s preserves %s reference order (%i images)', async (path, model, count) => {
        succeed(model);
        const images = urls.slice(0, count);
        const { res } = await request(body(model, images), { path, contentType: 'Application/JSON; charset=utf-8' });
        expect({ status: res.statusCode, error: JSON.parse(res.body).error }).toEqual({ status: 200, error: undefined });
        expect(transport).toHaveBeenCalledTimes(1);
        const outbound = transport.mock.calls[0][0];
        if (model === 'gpt-image-2.6') {
            expect(outbound.url).toMatch(/\/images\/edits$/);
            expect(outbound.data.images).toEqual(images.map(image_url => ({ image_url })));
        } else {
            expect(outbound.data.input.flatMap(item => item.content || []).filter(part => part.type === 'input_image').map(part => part.image_url)).toEqual(images);
        }
        expect((await sharp(Buffer.from(JSON.parse(res.body).data[0].b64_json, 'base64')).metadata()).width).toBe(1024);
        expect(res.headers['x-request-id']).toBeTruthy();
        expect(getApiServiceWithFallback).toHaveBeenCalledWith(expect.anything(), model, expect.objectContaining({ acquireSlot: true }));
    });

    test.each([
        [null, 'JSON object'], [[], 'JSON object'], ['text', 'JSON object'],
        [{}, 'images'], [{ images: [] }, 'images'], [{ images: {} }, 'images'],
        ...[null, {}, 'https://images.example/x.png', { image_url: '' }, { image_url: 1 },
            { image_url: '/image.png' }, { image_url: 'ftp://images.example/a' },
            { image_url: 'data:image/png;base64,AA==' }, { image_url: 'https://user:pass@images.example/a' },
            { image_url: 'https://' }, { image_url: 'https://images.example/a b' }
        ].map(value => [{ images: [{ image_url: urls[0] }, value] }, 'images[1].image_url'])
    ])('rejects invalid input %j before selection', async (input, message) => {
        const capacity = jest.spyOn(runtimeImageCapacity, 'acquire');
        const { res, pool } = await request(input);
        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res.body).error).toMatchObject({ type: 'invalid_request_error', message: expect.stringContaining(message) });
        expect(getApiServiceWithFallback).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
        expect(capacity).not.toHaveBeenCalled();
        expect(pool.markProviderUnhealthy).not.toHaveBeenCalled();
    });

    test.each([
        ['{', 'application/json', 400], ['{}', null, 415], ['{}', 'text/plain', 415],
        ['{}', 'application/json-patch+json', 415]
    ])('rejects raw %s with content type %s as %i', async (payload, contentType, status) => {
        const { res } = await request(payload, { raw: true, contentType });
        expect(res.statusCode).toBe(status);
        expect(getApiServiceWithFallback).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    test('preserves request body size limit', async () => {
        const { res } = await request(body(), { config: { REQUEST_BODY_MAX_BYTES: 8 } });
        expect(res.statusCode).toBe(413);
        expect(getApiServiceWithFallback).not.toHaveBeenCalled();
        expect(transport).not.toHaveBeenCalled();
    });

    test.each(['gpt-image-2', 'gpt-image-2.6'])('preserves JSON references on a 520 replay for %s', async model => {
        succeed(model);
        transport.mockRejectedValueOnce(Object.assign(new Error('mock upstream'), { response: { status: 520 } }));
        const { res } = await request(body(model));
        expect({ status: res.statusCode, error: JSON.parse(res.body).error }).toEqual({ status: 200, error: undefined });
        expect(transport).toHaveBeenCalledTimes(2);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        const images = transport.mock.calls.map(([outbound]) => model === 'gpt-image-2.6'
            ? outbound.data.images.map(image => image.image_url)
            : outbound.data.input.flatMap(item => item.content || []).filter(part => part.type === 'input_image').map(part => part.image_url));
        expect(images).toEqual([urls, urls]);
    });

    test.each(['gpt-image-2', 'gpt-image-2.6'].flatMap(model =>
        [['image'], ['image', 'image'], ['image[]', 'image[]'], ['image[]', 'image']].map(names => [model, names])
    ))('preserves multipart %s files %j and mask behavior', async (model, names) => {
        succeed(model);
        const boundary = 'test-image-edits';
        const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
        const file = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="mock.png"\r\nContent-Type: image/png\r\n\r\n${value}\r\n`;
        const payload = field('model', model) + field('prompt', 'mock recolor') +
            names.map((name, index) => file(name, `mock-image-${index}`)).join('') + file('mask', 'mock-mask') + `--${boundary}--\r\n`;
        const { res } = await request(payload, { raw: true, contentType: `multipart/form-data; boundary=${boundary}`,
            path: '/openai-codex-oauth/v1/images/edits' });
        expect({ status: res.statusCode, error: JSON.parse(res.body).error }).toEqual({ status: 200, error: undefined });
        const outbound = transport.mock.calls[0][0].data;
        const expected = names.map((_, index) => 'data:image/png;base64,' + Buffer.from(`mock-image-${index}`).toString('base64'));
        if (model === 'gpt-image-2.6') {
            expect(outbound.images.map(image => image.image_url)).toEqual(expected);
            expect(outbound.mask).toEqual({ image_url: 'data:image/png;base64,' + Buffer.from('mock-mask').toString('base64') });
        } else {
            expect(outbound.input.flatMap(item => item.content || []).filter(part => part.type === 'input_image').map(part => part.image_url)).toEqual(expected);
            expect(outbound.tools.every(tool => !tool.mask)).toBe(true);
        }
    });
});
