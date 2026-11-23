import { registerAuditCapture } from '../src/plugins/request-audit/capture-runtime.js';
jest.mock('../src/plugins/request-audit/capture-runtime.js', () => ({ registerAuditCapture: jest.fn(() => null) }));
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn(async () => false) }));
import { EventEmitter } from 'events';
import { createRequestHandler } from '../src/handlers/request-handler.js';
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
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({
    isPluginStaticPath: () => false, getPluginByStaticPath: () => null,
    executeRoutes: async () => false, executeAuth: async () => ({ authorized: true }),
    executeMiddleware: async () => ({ handled: false }), executeHook: async () => {}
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

async function send(edgeHeaders) {
    const req = new EventEmitter();
    Object.assign(req, { method: 'POST', url: '/v1/responses', headers: { host: 'localhost', 'x-api-key': KEY, ...edgeHeaders }, socket: { remoteAddress: '127.0.0.1' } });
    const res = new Response();
    await createRequestHandler({ MODEL_PROVIDER: 'openai-codex-oauth', UI_ENABLED: false }, null)(req, res);
    await new Promise(resolve => setImmediate(resolve));
    return res;
}

const leaseHeaders = { 'x-edge-key-hash': hashKeyId(KEY), 'x-edge-lease-id': 'lease-1', 'x-edge-lease-mode': 'enforce', 'x-edge-request-id': 'req-1' };
const fetchedPaths = () => global.fetch.mock.calls.map(([url]) => new URL(url).pathname);

describe('Edge Admission lease handling in the API', () => {
    const env = { ...process.env };
    beforeEach(() => {
        process.env.EDGE_ADMISSION_ENABLED = 'true';
        process.env.EDGE_AUTH_INTERNAL_URL = 'http://edge-auth.test:18081';
        global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ status: 'active' }) }));
        handleAPIRequests.mockReset().mockImplementation(async (_method, _path, _req, res) => { res.end('{}'); return true; });
        getKeyEdgeAdmissionMode.mockReset().mockReturnValue('disabled');
    });
    afterEach(() => { process.env = { ...env }; delete global.fetch; });

    test('releases enforce leases when admission is not required', async () => {
        process.env.EDGE_ADMISSION_REQUIRED = 'false';
        const res = await send(leaseHeaders);
        expect(res.statusCode).toBe(200);
        expect(handleAPIRequests).toHaveBeenCalledTimes(1);
        expect(fetchedPaths()).toEqual(['/release']);
        expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ keyHash: leaseHeaders['x-edge-key-hash'], leaseId: 'lease-1', requestId: 'req-1' });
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
});
