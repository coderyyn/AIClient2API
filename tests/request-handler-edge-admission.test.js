import http from 'node:http';
import { PotluckKeyConcurrencyLimiter } from '../src/plugins/api-potluck/key-concurrency-limiter.js';
import { registerProviderLease } from '../src/runtime/provider-lease-scope.js';
import { getProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { registerAuditCapture } from '../src/plugins/request-audit/capture-runtime.js';
jest.mock('../src/plugins/request-audit/capture-runtime.js', () => ({ registerAuditCapture: jest.fn(() => null) }));
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn(async () => false) }));
import { EventEmitter } from 'events';
import { runtimeMetrics } from '../src/runtime/runtime-metrics.js';
import requestContext from '../src/utils/context.js';
import logger from '../src/utils/logger.js';
import { getRequestBody } from '../src/utils/common.js';
import { createRequestHandler, isEdgeAdmissionProtectedRequest, releaseEdgeAdmissionLease } from '../src/handlers/request-handler.js';
import { handleAPIRequests } from '../src/services/api-manager.js';
import { hashKeyId } from '../src/edge-auth/edge-auth-service.js';
import { getKeyEdgeAdmissionMode } from '../src/plugins/api-potluck/key-manager.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
    runWithContext: (_id, callback) => callback()
} }));
jest.mock('../src/utils/common.js', () => ({
    getClientIp: () => ({ clientIp: '127.0.0.1', peerIp: '127.0.0.1' }),
    getRequestBody: jest.fn(),
    handleError: (res, error) => { res.statusCode = error.status || 500; res.end('{}'); }
}));
jest.mock('../src/services/ui-manager.js', () => ({ handleUIApiRequests: async () => false, serveStaticFiles: async () => false }));
jest.mock('../src/services/api-manager.js', () => ({ handleAPIRequests: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getApiService: jest.fn(), getProviderStatus: jest.fn(), getProviderPoolManager: () => null }));
jest.mock('../src/providers/adapter.js', () => ({ getRegisteredProviders: () => ['openai-codex-oauth'], isRegisteredProvider: type => type === 'openai-codex-oauth' }));
jest.mock('../src/utils/grok-assets-proxy.js', () => ({ handleGrokAssetsProxy: jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ PROMPT_LOG_FILENAME: null }));
const mockAuditHook = jest.fn();
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({
    isPublicRoute: (method, path) => method === 'GET' && path === '/api/potluckuser/usage',
    isPluginStaticPath: () => false, getPluginByStaticPath: () => null,
    executeRoutes: async () => false, executeAuth: async () => ({ authorized: true }),
    executeMiddleware: async () => ({ handled: false }), executeHook: (...args) => mockAuditHook(...args)
}) }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({
    ...jest.requireActual('../src/plugins/api-potluck/key-manager.js'),
    getKeyEdgeAdmissionMode: jest.fn(() => 'disabled')
}));

const KEY = 'maki_edge_admission_test_key';

class Response extends EventEmitter {
    constructor() { super(); this.statusCode = 200; this.headers = {}; this.body = ''; }
    setHeader(name, value) { this.headers[name] = value; }
    writeHead(status) { this.statusCode = status; }
    write() { return true; }
    end(chunk) { if (chunk) this.body += chunk; this.writableEnded = this.writableFinished = true; this.emit('finish'); }
}

async function send(edgeHeaders, url = '/v1/responses', onSetup = () => {}) {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url, headers: { host: 'localhost', 'x-api-key': KEY, ...edgeHeaders }, socket: { remoteAddress: '127.0.0.1' } });
    const res = new Response();
    onSetup(req, res);
    await createRequestHandler({ MODEL_PROVIDER: 'openai-codex-oauth', UI_ENABLED: false }, null)(req, res);
    await new Promise(resolve => setImmediate(resolve));
    return res;
}

const leaseHeaders = { 'x-edge-key-hash': hashKeyId(KEY), 'x-edge-lease-id': 'lease-1', 'x-edge-lease-mode': 'enforce', 'x-edge-request-id': 'req-1' };
const fetchedPaths = () => global.fetch.mock.calls.map(([url]) => new URL(url).pathname);

describe('Edge Admission lease handling in the API', () => {
    const env = { ...process.env };
    test.each(['deadline-flag', 'deadline-code', 'coordination'])('server termination %s survives close without client cancellation', async kind => {
        const clearDeadline = jest.fn();
        handleAPIRequests.mockImplementation(async (_method, _path, _req, res) => {
            const store = requestContext.getStore();
            store.clearLunaDeadline = clearDeadline;
            if (kind === 'deadline-flag') store.lunaDeadlineExpired = true;
            else store.requestAudit.terminal = { outcome: 'failed', errorClass: kind === 'deadline-code' ? 'LUNA_DEADLINE_EXCEEDED' : 'COORDINATION_UNAVAILABLE' };
            res.headersSent = true; res.statusCode = 200; res.emit('close'); return true;
        });
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(200);
        expect(clearDeadline).toHaveBeenCalledTimes(1);
        expect(mockAuditHook).toHaveBeenCalledWith('onRequestCompleted', expect.objectContaining({
            outcome: kind === 'coordination' ? 'failed' : 'deadline_exceeded',
            errorClass: kind === 'coordination' ? 'COORDINATION_UNAVAILABLE' : 'LUNA_DEADLINE_EXCEEDED',
            response: expect.objectContaining({ httpStatus: 200, serverHttpStatus: kind === 'coordination' ? 503 : 504, clientAborted: false })
        }));
    });
    test('finish clears deadline and carries admission/body milestones plus safe diagnostics', async () => {
        const clearDeadline = jest.fn();
        handleAPIRequests.mockImplementation(async (_method, _path, _req, res) => {
            const store = requestContext.getStore(); store.clearLunaDeadline = clearDeadline;
            for (const name of ['bodyReadStart', 'bodyFirstChunk', 'bodyReadEnd', 'bodyParseStart', 'bodyParsed']) store.runtimeRequest.mark(name);
            store.requestAudit.luna = { elapsedMs: 100, remainingMs: 1000, attemptCount: 1, raw: 'private-marker' };
            store.requestAudit.lunaRouting = { sourceGroup: 'private-source-group', targetGroup: 'private-target-group', crossGroup: true, eligibleCount: 12, raw: 'private-marker' };
            res.end('{}'); return true;
        });
        const completed = await send(leaseHeaders);
        completed.emit('close');
        expect(clearDeadline).toHaveBeenCalledTimes(1);
        const context = mockAuditHook.mock.calls.find(([hook]) => hook === 'onRequestCompleted')[1];
        expect(context.correlation).toMatchObject({ edgeRequestId: 'req-1', ingressTimingKnown: false });
        expect(context.runtime.stages).toMatchObject({ admissionStart: expect.any(Number), admissionEnd: expect.any(Number), bodyReadStart: expect.any(Number), bodyFirstChunk: expect.any(Number), bodyReadEnd: expect.any(Number), bodyParseStart: expect.any(Number), bodyParsed: expect.any(Number) });
        expect(context.luna).toEqual({ elapsedMs: 100, remainingMs: 1000, attemptCount: 1 });
        expect(context.lunaRouting.sourceGroup).toMatch(/^sha256:/);
        expect(JSON.stringify(context.lunaRouting)).not.toContain('private-');
    });
    test('await is already inside application elapsed; lease waitedMs never backdates the budget', async () => {
        global.fetch.mockImplementation(async url => ({ ok: true, status: 200, json: async () => new URL(url).pathname === '/await'
            ? { ok: true, status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseId: 'lease-1', waitedMs: 60000 } : { ok: true } }));
        let elapsed;
        handleAPIRequests.mockImplementation(async (_method, _path, _req, res) => {
            elapsed = performance.now() - requestContext.get('requestEnteredAt'); res.end('{}'); return true;
        });
        await send({ ...leaseHeaders, 'x-edge-lease-mode': 'queued' });
        expect(elapsed).toBeLessThan(1000);
        expect(elapsed).toBeGreaterThanOrEqual(0);
    });
    test('end queued for delivery does not count as finish when the transport closes first', async () => {
        handleAPIRequests.mockImplementation(async (_method, _path, _req, res) => {
            res.headersSent = true; res.writableEnded = true; res.writableFinished = false;
            setImmediate(() => res.emit('close')); return true;
        });
        await send(leaseHeaders);
        expect(mockAuditHook).toHaveBeenCalledWith('onRequestCompleted', expect.objectContaining({
            outcome: 'client_aborted', response: expect.objectContaining({ httpStatus: 200, completed: false, clientAborted: true })
        }));
    });
    test.each([undefined,123])('edge mixed version waitedMs %s is normalized for provider budget',async waitedMs=>{
        global.fetch=jest.fn(async url=>({ok:true,json:async()=>new URL(url).pathname==='/status'
            ? {status:'active',keyHash:hashKeyId(KEY),requestId:'req-1',...(waitedMs===undefined?{}:{waitedMs})}:{ok:true}}));
        let seen,recorded;
        handleAPIRequests.mockImplementation(async(_m,_p,_req,res)=>{seen=requestContext.get('edgeAdmissionLease')?.waitedMs;recorded=requestContext.get('routingWaits')?.keyQueueWaitMs||0;res.end('{}');return true;});
        await send(leaseHeaders);expect(seen).toBe(waitedMs||0);expect(recorded).toBe(waitedMs||0);
    });
    beforeEach(() => {
        process.env.EDGE_ADMISSION_ENABLED = 'true';
        process.env.EDGE_AUTH_INTERNAL_URL = 'http://edge-auth.test:18081';
        global.fetch = jest.fn(async url => ({ ok: true, status: 200, json: async () => new URL(url).pathname === '/status'
            ? { status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseId: 'lease-1' } : { ok: true } }));
        mockAuditHook.mockClear();
        getRequestBody.mockClear();
        handleAPIRequests.mockReset().mockImplementation(async (_method, _path, _req, res) => { res.end('{}'); return true; });
        getKeyEdgeAdmissionMode.mockReset().mockReturnValue('disabled');
    });
    afterEach(() => { process.env = { ...env }; delete global.fetch; });

    test('releases enforce leases when admission is not required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'false';
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(200);
        expect(new URL(global.fetch.mock.calls[0][0]).searchParams.get('requestId')).toBe('req-1');
        expect(handleAPIRequests).toHaveBeenCalledTimes(1);
        expect(fetchedPaths()).toEqual(['/status', '/release']);
        expect(JSON.parse(global.fetch.mock.calls[1][1].body)).toEqual({ keyHash: leaseHeaders['x-edge-key-hash'], leaseId: 'lease-1', requestId: 'req-1' });
    });

    test('ignores lease headers that do not belong to the key when not required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'false';
        const res = await send({ ...leaseHeaders, 'x-edge-key-hash': 'a'.repeat(32) });
        expect(res.statusCode).toBe(200);
        expect(global.fetch).not.toHaveBeenCalled();
    });

    test('lets keys without Edge Admission through when required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        const res = await send({ 'x-edge-key-hash': hashKeyId(KEY), 'x-edge-lease-id': '', 'x-edge-lease-mode': 'disabled', 'x-edge-request-id': 'req-2' });
        expect(res.statusCode).toBe(200);
        expect(handleAPIRequests).toHaveBeenCalledTimes(1);
        expect(getKeyEdgeAdmissionMode).toHaveBeenCalledWith(KEY);
    });

    test('rejects an enforce key that claims disabled mode when required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        getKeyEdgeAdmissionMode.mockReturnValue('enforce');
        const res = await send({ 'x-edge-lease-mode': 'disabled' });
        expect(res.statusCode).toBe(403);
        expect(JSON.parse(res.body).error.code).toBe('EDGE_LEASE_REQUIRED');
        expect(handleAPIRequests).not.toHaveBeenCalled();
    });

    test('an early admission response is captured only for the matching key and stays bound to its response ID', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        getKeyEdgeAdmissionMode.mockReturnValue('enforce');
        const finish = jest.fn();
        registerAuditCapture.mockImplementation((_config, event) =>
            event.keyHash === 'sha256:' + hashKeyId(KEY).slice(0, 16)
                ? { store: {finish}, handle: {requestId:event.requestId, maxBytes:2048} } : null
        );
        try {
            const captured = await send({ 'x-edge-lease-mode':'disabled' });
            await send({ 'x-api-key':'maki_outside_allowlist', 'x-edge-lease-mode':'disabled' });
            expect(finish).toHaveBeenCalledTimes(1);
            expect(finish).toHaveBeenCalledWith(expect.objectContaining({requestId:captured.headers['X-Request-ID']}),
                expect.objectContaining({httpStatus:403, parts:expect.objectContaining({
                    clientInput:expect.objectContaining({reason:'input_not_read'}),
                    clientOutput:expect.objectContaining({body:JSON.parse(captured.body)}), attempts:[]
                })}));
        } finally { registerAuditCapture.mockReset(); }
    });

    test('still validates and releases enforce leases when required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(200);
        expect(fetchedPaths()).toEqual(['/status', '/release']);
    });
    test.each([
        '/v1/responses/', '/openai-codex-oauth/v1/responses/',
        '/v1/messages/', '/v1/images/edits/',
        '/gemini-antigravity/v1beta/models/foo:generateContent',
        '/embedded/prefix/v1beta/models/foo:streamGenerateContent/suffix'
    ])('protects the dispatcher path %s', path => {
        expect(isEdgeAdmissionProtectedRequest('POST', path)).toBe(true);
        expect(isEdgeAdmissionProtectedRequest('GET', path)).toBe(false);
    });

    test.each(['true', 'false'])('queued leases await even when required=%s', async required => {
        process.env.EDGE_ADMISSION_REQUIRED = required;
        global.fetch.mockImplementation(async url => ({ ok: true, status: 200, json: async () => new URL(url).pathname === '/await'
            ? { ok: true, status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseId: 'lease-1' } : { ok: true } }));
        handleAPIRequests.mockImplementation(async (_method, _path, _req, res) => {
            expect(requestContext.get('edgeAdmissionLease')).toMatchObject({ verified: true, mode: 'enforce' });
            res.end('{}'); return true;
        });
        const res = await send({ ...leaseHeaders, 'x-edge-lease-mode': 'queued' });
        expect(res.statusCode).toBe(200);
        expect(fetchedPaths()).toEqual(['/await', '/release']);
        expect(getRequestBody).not.toHaveBeenCalled();
    });

    test.each([
        [429, 'EDGE_ADMISSION_QUEUE_TIMEOUT', 429, 'EDGE_ADMISSION_QUEUE_TIMEOUT'],
        [503, 'edge_admission_unavailable', 503, 'EDGE_LEASE_UNAVAILABLE'],
        [403, 'lease_invalid', 403, 'EDGE_LEASE_INVALID'],
        [403, 'policy_missing', 403, 'policy_missing']
    ])('await rejection %s never calls business or reads the body and still releases', async (status, error, expected, code) => {
        global.fetch.mockImplementation(async url => ({ ok: new URL(url).pathname === '/release', status, json: async () => ({ error, ok: true }) }));
        const res = await send({ ...leaseHeaders, 'x-edge-lease-mode': 'queued' });
        expect(res.statusCode).toBe(expected);
        expect(JSON.parse(res.body).error.code).toBe(code);
        expect(handleAPIRequests).not.toHaveBeenCalled();
        expect(getRequestBody).not.toHaveBeenCalled();
        expect(fetchedPaths()).toEqual(['/await', '/release']);
        expect(mockAuditHook).toHaveBeenCalledWith('onRequestCompleted', expect.objectContaining({ outcome: 'admission_rejected', errorClass: code }));
    });

    test('invalid active lease headers never enter the limiter bypass context', async () => {
        handleAPIRequests.mockImplementation(async (_m, _p, _req, res) => {
            expect(requestContext.get('edgeAdmissionLease')).toBeNull();
            res.end('{}'); return true;
        });
        process.env.EDGE_ADMISSION_REQUIRED = 'false';
        global.fetch.mockImplementation(async url => ({ ok: true, status: 200, json: async () => new URL(url).pathname === '/release'
            ? { ok: true } : { status: 'active', keyHash: 'another', requestId: 'req-1' } }));
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(200);
        expect(handleAPIRequests).toHaveBeenCalledTimes(1);
        expect(fetchedPaths()).toEqual(['/status', '/release']);
    });

    test('client close aborts await, audits 499 and releases without entering business', async () => {
        let close;
        global.fetch.mockImplementation(async (url, options) => {
            if (new URL(url).pathname === '/await') {
                setImmediate(close);
                return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
            }
            return { ok: true, json: async () => ({ ok: true }) };
        });
        const res = await send({ ...leaseHeaders, 'x-edge-lease-mode': 'queued' }, '/v1/responses', (_req, res) => { close = () => res.emit('close'); });
        expect(res.statusCode).toBe(499);
        expect(handleAPIRequests).not.toHaveBeenCalled();
        expect(fetchedPaths()).toEqual(['/await', '/release']);
        expect(mockAuditHook).toHaveBeenCalledWith('onRequestCompleted', expect.objectContaining({ response: expect.objectContaining({ httpStatus: 499, clientAborted: true }) }));
    });

    test('promotion that completes as the client closes still releases its lease', async () => {
        let close;
        global.fetch.mockImplementation(async url => {
            if (new URL(url).pathname === '/await') close();
            return { ok: true, json: async () => ({ ok: true, status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseId: 'lease-1' }) };
        });
        const res = await send({ ...leaseHeaders, 'x-edge-lease-mode': 'queued' }, '/v1/responses', (_req, res) => { close = () => res.emit('close'); });
        expect(res.statusCode).toBe(499);
        expect(handleAPIRequests).not.toHaveBeenCalled();
        expect(fetchedPaths()).toEqual(['/await', '/release']);
    });

    test('renew requests do not overlap', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        let finish;
        let resolveRenew;
        handleAPIRequests.mockImplementation(async (_m, _p, _req, res) => {
            await new Promise(resolve => { finish = () => { res.end('{}'); resolve(); }; }); return true;
        });
        global.fetch.mockImplementation(async url => {
            const path = new URL(url).pathname;
            if (path === '/renew') return new Promise(resolve => { resolveRenew = resolve; });
            return { ok: true, json: async () => path === '/status' ? { status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseTtlMs: 300 } : { ok: true } };
        });
        try {
            const pending = send(leaseHeaders);
            await jest.advanceTimersByTimeAsync(550);
            expect(fetchedPaths().filter(path => path === '/renew')).toHaveLength(1);
            resolveRenew({ ok: true, json: async () => ({ ok: true }) });
            finish();
            await pending;
        } finally { jest.useRealTimers(); }
    });

    test('renew ok=false warns and lets an in-flight response complete', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        let finish;
        handleAPIRequests.mockImplementation(async (_m, _p, _req, res) => {
            await new Promise(resolve => { finish = () => { res.end('{}'); resolve(); }; }); return true;
        });
        global.fetch.mockImplementation(async url => ({ ok: true, json: async () => new URL(url).pathname === '/status'
            ? { status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseTtlMs: 300 } : { ok: new URL(url).pathname === '/release' } }));
        logger.warn.mockClear();
        try {
            const pending = send(leaseHeaders);
            await jest.advanceTimersByTimeAsync(450);
            expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('edge_lease_renew_failed'));
            finish();
            expect((await pending).statusCode).toBe(200);
        } finally { jest.useRealTimers(); }
    });

    test.each(['transient','invalid','ttl'])('edge renewal %s only cancels confirmed lost provider queue',async kind=>{
        jest.useFakeTimers({doNotFake:['setImmediate','nextTick']});
        let finish,scope;
        handleAPIRequests.mockImplementation(async()=>{
            scope=getProviderLeaseScope(requestContext.getStore());scope.providerQueueWaiting=1;
            await new Promise(resolve=>{finish=resolve;});return true;
        });
        let checks=0;
        global.fetch.mockImplementation(async url=>({ok:true,json:async()=>{
            if(new URL(url).pathname==='/status') {
                checks++;
                return {status:checks>1&&kind==='invalid'?'invalid':'active',keyHash:hashKeyId(KEY),requestId:'req-1',leaseTtlMs:600};
            }
            return {ok:new URL(url).pathname==='/release'};
        }}));
        try {
            const pending=send(leaseHeaders);
            await jest.advanceTimersByTimeAsync(kind==='ttl'?650:250);
            expect(scope.abortController.signal.aborted).toBe(kind!=='transient');
            finish();await pending;
        } finally {jest.useRealTimers();}
    });

    test('coordination loss after SSE headers never appends error JSON',async()=>{
        handleAPIRequests.mockImplementation(async(_m,_p,_req,res)=>{
            res.headersSent=true;
            const destroy=jest.fn();res.destroy=destroy;
            getProviderLeaseScope(requestContext.getStore()).abortController.abort(Object.assign(new Error('lost'),{code:'COORDINATION_UNAVAILABLE'}));
            expect(destroy).toHaveBeenCalledTimes(1);
            expect(res.body).toBe('');return true;
        });
        const res=await send({});expect(res.body).toBe('');
    });

    test('accepts a legacy fail-open status only when its generated lease ID also binds the key', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        global.fetch.mockImplementation(async url => ({ ok: true, json: async () => new URL(url).pathname === '/status'
            ? { status: 'active', failOpen: true, keyHash: hashKeyId(KEY) } : { ok: true } }));
        const legacy = { ...leaseHeaders, 'x-edge-lease-mode': 'fail-open', 'x-edge-lease-id': `fail-open:${hashKeyId(KEY)}:legacy` };
        expect((await send(legacy)).statusCode).toBe(200);
        handleAPIRequests.mockClear();
        expect((await send({ ...legacy, 'x-edge-lease-id': 'fail-open:other-key:legacy' })).statusCode).toBe(403);
        expect(handleAPIRequests).not.toHaveBeenCalled();
    });

    test.each(['false', 'true'])('non-queued status unavailable with required=%s retains cleanup and appropriate admission', async required => {
        process.env.EDGE_ADMISSION_REQUIRED = required;
        global.fetch.mockImplementation(async url => {
            if (new URL(url).pathname === '/status') throw new Error('offline');
            return { ok: true, json: async () => ({ ok: true, alreadyFinalized: true }) };
        });
        handleAPIRequests.mockImplementation(async (_m, _p, _req, res) => {
            expect(requestContext.get('edgeAdmissionLease')).toBeNull();
            res.end('{}'); return true;
        });
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(required === 'true' ? 503 : 200);
        expect(handleAPIRequests).toHaveBeenCalledTimes(required === 'true' ? 0 : 1);
        expect(fetchedPaths()).toEqual(['/status', '/release']);
    });

    test('already finalized cleanup is successful and does not record release failures', async () => {
        const stage = jest.spyOn(runtimeMetrics, 'recordStage');
        global.fetch.mockImplementation(async url => ({ ok: true, json: async () => new URL(url).pathname === '/status'
            ? { status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1' } : { ok: true, alreadyFinalized: true } }));
        try {
            await send(leaseHeaders);
            expect(fetchedPaths()).toEqual(['/status', '/release']);
            expect(stage.mock.calls.filter(([name]) => name === 'edgeReleaseFailures')).toHaveLength(0);
        } finally { stage.mockRestore(); }
    });

    test('release retries transient failures with backoff, and every attempt has an abort timeout', async () => {
        jest.useFakeTimers();
        global.fetch.mockImplementationOnce(async (_url, options) => new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        })).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true, json: async () => ({ ok: true, alreadyFinalized: true }) });
        const lease = { keyHash: hashKeyId(KEY), leaseId: 'lease-1', requestId: 'req-1' };
        try {
            const pending = releaseEdgeAdmissionLease(lease);
            await jest.advanceTimersByTimeAsync(1999);
            expect(global.fetch).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(101);
            expect(global.fetch).toHaveBeenCalledTimes(2);
            await jest.advanceTimersByTimeAsync(300);
            await expect(pending).resolves.toBe(true);
            expect(global.fetch).toHaveBeenCalledTimes(3);
            expect(new Set(global.fetch.mock.calls.map(([, options]) => options.signal)).size).toBe(3);
        } finally { jest.useRealTimers(); }
    });

    test('release records a single failure only after all three attempts fail', async () => {
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        const stage = jest.spyOn(runtimeMetrics, 'recordStage');
        global.fetch.mockImplementation(async url => ({ ok: true, json: async () => new URL(url).pathname === '/status'
            ? { status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1' } : { ok: false } }));
        try {
            await send(leaseHeaders);
            expect(stage.mock.calls.filter(([name]) => name === 'edgeReleaseFailures')).toHaveLength(0);
            await jest.advanceTimersByTimeAsync(400);
            expect(fetchedPaths()).toEqual(['/status', '/release', '/release', '/release']);
            expect(stage.mock.calls.filter(([name]) => name === 'edgeReleaseFailures')).toHaveLength(1);
            await jest.advanceTimersByTimeAsync(5000);
            expect(fetchedPaths()).toHaveLength(4);
        } finally { stage.mockRestore(); jest.useRealTimers(); }
    });

    test.each(['enforce', 'queued'])('normalizes a supported sha256 prefix before %s validation/claim', async mode => {
        process.env.EDGE_ADMISSION_REQUIRED = 'true';
        global.fetch.mockImplementation(async (url, options) => {
            const path = new URL(url).pathname;
            if (path === '/status') expect(new URL(url).searchParams.get('keyHash')).toBe(hashKeyId(KEY));
            if (path === '/await' || path === '/release') expect(JSON.parse(options.body).keyHash).toBe(hashKeyId(KEY));
            return { ok: true, json: async () => ({ ok: true, status: 'active', keyHash: hashKeyId(KEY), requestId: 'req-1', leaseId: 'lease-1' }) };
        });
        const res = await send({ ...leaseHeaders, 'x-edge-key-hash': `sha256:${hashKeyId(KEY)}`, 'x-edge-lease-mode': mode });
        expect(res.statusCode).toBe(200);
        expect(handleAPIRequests).toHaveBeenCalledTimes(1);
    });

});


test('local Key lease loss also fails an active HTTP request with 503',async()=>{
    process.env.EDGE_ADMISSION_ENABLED='false';
    handleAPIRequests.mockImplementation(async(_method,_path,_req,_res)=>{
        getProviderLeaseScope().abortController.abort(Object.assign(new Error('fixture lease lost'),{code:'COORDINATION_UNAVAILABLE',status:503}));
        return true;
    });
    try {
        const response=await send({});
        expect(response.statusCode).toBe(503);
        expect(JSON.parse(response.body)).toMatchObject({error:{code:'COORDINATION_UNAVAILABLE'}});
    } finally {delete process.env.EDGE_ADMISSION_ENABLED;}
});

test('HTTP client disconnect releases both Key admission count and provider slots',async()=>{
    const limiter=new PotluckKeyConcurrencyLimiter();
    let slots=0, finish, ready;
    const started=new Promise(resolve=>{ready=resolve;});
    handleAPIRequests.mockImplementation(async()=>{
        const store=requestContext.getStore();
        store.potluckKeyConcurrencyLease=await limiter.acquire('http-disconnect',{maxConcurrency:1});
        slots++;
        await registerProviderLease(getProviderLeaseScope(store),{release:async()=>{slots--;return true;}},
            {leaseId:'http-slot',providerType:'openai-codex-oauth',uuid:'http-provider'},'fixture',store);
        ready();await new Promise(resolve=>{finish=resolve;});return true;
    });
    let response;
    const pending=send({},'/v1/responses',(_req,res)=>{response=res;});
    await started;
    expect(limiter.states.get('http-disconnect').active).toBe(1);expect(slots).toBe(1);
    response.emit('close');
    await new Promise(resolve=>setImmediate(resolve));
    expect(limiter.states.get('http-disconnect').active).toBe(0);expect(slots).toBe(0);
    finish();await pending;
});

test('real HTTP socket disconnect returns Key and provider counts to zero',async()=>{
    const limiter=new PotluckKeyConcurrencyLimiter();
    let slots=0,finish,ready,closed;
    const started=new Promise(resolve=>{ready=resolve;});
    const disconnected=new Promise(resolve=>{closed=resolve;});
    handleAPIRequests.mockImplementation(async(_m,_p,_req,res)=>{
        const store=requestContext.getStore();
        store.potluckKeyConcurrencyLease=await limiter.acquire('socket-disconnect',{maxConcurrency:1});
        slots++;
        await registerProviderLease(getProviderLeaseScope(store),{release:async()=>{slots--;closed();return true;}},
            {leaseId:'socket-slot',providerType:'openai-codex-oauth',uuid:'socket-provider'},'fixture',store);
        res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();ready();
        await new Promise(resolve=>{finish=resolve;});return true;
    });
    const server=http.createServer(createRequestHandler({MODEL_PROVIDER:'openai-codex-oauth',UI_ENABLED:false},null));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
        const response=await new Promise((resolve,reject)=>{
            const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/v1/responses',method:'POST',headers:{'x-api-key':KEY}},resolve);
            req.on('error',reject);req.end();
        });
        await started;expect(slots).toBe(1);expect(limiter.states.get('socket-disconnect').active).toBe(1);
        response.destroy();await disconnected;await new Promise(resolve=>setImmediate(resolve));
        expect(slots).toBe(0);expect(limiter.states.get('socket-disconnect').active).toBe(0);
    } finally {
        finish?.();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    }
});
