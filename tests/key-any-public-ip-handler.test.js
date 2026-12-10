import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'events';
import { compileRanges } from '../scripts/ops/update-mainland-ranges.mjs';
import { getClientIp } from '../src/utils/common.js';
import { getPluginManager } from '../src/core/plugin-manager.js';
import { getKeyAllowAnyPublicIp } from '../src/plugins/api-potluck/key-manager.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { handleAPIRequests } from '../src/services/api-manager.js';

jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn(async () => false) }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({
    getKeyEdgeAdmissionMode: () => 'disabled',
    getKeyAllowAnyPublicIp: jest.fn(() => false)
}));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
    runWithContext: (_id, callback) => callback()
} }));
jest.mock('../src/utils/common.js', () => ({
    getClientIp: jest.fn(),
    getRequestBody: jest.fn(),
    handleError: (res, error) => { res.statusCode = error.status || 500; res.end('{}'); }
}));
jest.mock('../src/services/ui-manager.js', () => ({ handleUIApiRequests: async () => false, serveStaticFiles: async () => false }));
jest.mock('../src/services/api-manager.js', () => ({ handleAPIRequests: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getApiService: jest.fn(), getProviderStatus: jest.fn(), getProviderPoolManager: () => null }));
jest.mock('../src/providers/adapter.js', () => ({ getRegisteredProviders: () => ['openai-codex-oauth'], isRegisteredProvider: type => type === 'openai-codex-oauth' }));
jest.mock('../src/utils/grok-assets-proxy.js', () => ({ handleGrokAssetsProxy: jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ PROMPT_LOG_FILENAME: null }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: jest.fn() }));

class Response extends EventEmitter {
    constructor() { super(); this.statusCode = 200; this.headers = {}; }
    setHeader(name, value) { this.headers[name] = value; }
    writeHead(status) { this.statusCode = status; }
    write() { return true; }
    end() { this.writableEnded = this.writableFinished = true; this.emit('finish'); }
}

describe('per-key any-public-IP exemption in the application layer', () => {
    let dir; let file; let plugin;
    beforeEach(() => {
        jest.clearAllMocks();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'any-ip-handler-'));
        file = path.join(dir, 'country.json');
        fs.writeFileSync(file, JSON.stringify(compileRanges(
            [['114.114.114.0', '114.114.114.255', 'CN'], ['240e::', '240e::ffff', 'CN']],
            { version: '2026-10', source: 'synthetic', sourceSha256: '0'.repeat(64) }
        )));
        plugin = {
            isPublicRoute: (method, path) => method === 'GET' && path === '/api/potluckuser/usage',
            isPluginStaticPath: () => false, getPluginByStaticPath: () => null,
            executeRoutes: jest.fn(async () => false), executeAuth: jest.fn(async () => ({ authorized: true })),
            executeMiddleware: async () => ({ handled: false }), executeHook: jest.fn(async () => {})
        };
        getPluginManager.mockReturnValue(plugin);
        handleAPIRequests.mockImplementation(async (_m, _p, _q, res) => { res.writeHead(200); res.end(); return true; });
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    async function request(clientIp, key = 'maki_synthetic', url = '/v1/responses', missingCountryFile = false) {
        getClientIp.mockReturnValue({ clientIp, peerIp: '172.21.0.1', clientIpSource: 'trusted-x-real-ip' });
        const req = new EventEmitter();
        Object.assign(req, {
            method: url.includes('potluckuser') ? 'GET' : 'POST', url,
            headers: { host: 'localhost', authorization: `Bearer ${key}` }, socket: { remoteAddress: '127.0.0.1' }
        });
        const res = new Response();
        await createRequestHandler({
            MODEL_PROVIDER: 'openai-codex-oauth', UI_ENABLED: true, MAINLAND_CLIENT_KEYS_ONLY: true,
            MAINLAND_COUNTRY_FILE_PATH: missingCountryFile ? `${file}.missing` : file,
            REQUEST_AUDIT_NETWORK_METADATA_ENABLED: true
        }, null)(req, res);
        await new Promise(r => setImmediate(r));
        return res;
    }

    test('opened key passes a foreign public IP on model and usage paths', async () => {
        getKeyAllowAnyPublicIp.mockImplementation(id => id === 'maki_open');
        expect((await request('8.8.8.8', 'maki_open')).statusCode).toBe(200);
        expect((await request('8.8.8.8', 'maki_open', '/api/potluckuser/usage')).statusCode).not.toBe(403);
        expect(getKeyAllowAnyPublicIp).toHaveBeenCalledWith('maki_open');
    });

    test('a normal key from the same foreign IP is rejected before plugin authentication', async () => {
        getKeyAllowAnyPublicIp.mockImplementation(id => id === 'maki_open');
        const res = await request('8.8.8.8', 'maki_other');
        expect(res.statusCode).toBe(403);
        expect(plugin.executeAuth).not.toHaveBeenCalled();
        expect(handleAPIRequests).not.toHaveBeenCalled();
    });

    test('opened key is still rejected from an unverifiable source', async () => {
        getKeyAllowAnyPublicIp.mockReturnValue(true);
        expect((await request('127.0.0.1', 'maki_open')).statusCode).toBe(403);
        expect((await request('invalid', 'maki_open')).statusCode).toBe(403);
    });

    test('country data outage does not block an opened key but blocks normal keys with 503', async () => {
        getKeyAllowAnyPublicIp.mockImplementation(id => id === 'maki_open');
        expect((await request('8.8.8.8', 'maki_open', '/v1/responses', true)).statusCode).toBe(200);
        expect((await request('8.8.8.8', 'maki_other', '/v1/responses', true)).statusCode).toBe(503);
    });
});
