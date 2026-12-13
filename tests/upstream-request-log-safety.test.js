import { describe, expect, jest, test } from '@jest/globals';
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn(async () => false) }));

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        runWithContext: jest.fn((_requestId, callback) => callback())
    }
}));

jest.mock('../src/utils/context.js', () => ({
    __esModule: true,
    default: {
        run: jest.fn((_context, callback) => callback()),
        set: jest.fn(),
        get: jest.fn(),
        getStore: jest.fn(() => ({}))
    }
}));

jest.mock('../src/utils/common.js', () => ({
    handleError: jest.fn(),
    getClientIp: jest.fn((req, _config, options) => options?.detailed
        ? {
            clientIp: req.headers?.['x-real-ip'] || req.socket?.remoteAddress || '127.0.0.1',
            peerIp: req.socket?.remoteAddress || '127.0.0.1',
            clientIpSource: req.headers?.['x-real-ip'] ? 'trusted-x-real-ip' : 'peer'
        }
        : (req.socket?.remoteAddress || '127.0.0.1')),
    getRequestBody: jest.fn(),
    countTokensAnthropic: jest.fn()
}));

jest.mock('../src/services/ui-manager.js', () => ({
    handleUIApiRequests: jest.fn(async () => false),
    serveStaticFiles: jest.fn(async () => false)
}));

jest.mock('../src/utils/ui-utils.js', () => ({
    isUIPath: jest.fn(() => false),
    isUIApiPath: jest.fn(() => false)
}));

jest.mock('../src/services/api-manager.js', () => ({
    handleAPIRequests: jest.fn(async () => true)
}));

jest.mock('../src/services/service-manager.js', () => ({
    getApiService: jest.fn(),
    getProviderStatus: jest.fn(),
    getProviderPoolManager: jest.fn(() => null)
}));

jest.mock('../src/providers/adapter.js', () => ({
    getRegisteredProviders: jest.fn(() => ['gemini-antigravity', 'openai-codex-oauth']),
    isRegisteredProvider: jest.fn(provider => ['gemini-antigravity', 'openai-codex-oauth'].includes(provider))
}));

jest.mock('../src/core/config-manager.js', () => ({
    PROMPT_LOG_FILENAME: null
}));

const mockPluginManager = {
    isPublicRoute: (method, path) => method === 'GET' && path === '/api/potluckuser/usage',
    isPluginStaticPath: jest.fn(() => false),
    getPluginByStaticPath: jest.fn(() => null),
    executeRoutes: jest.fn(async () => false),
    executeAuth: jest.fn(async () => ({ handled: false, authorized: true })),
    executeMiddleware: jest.fn(async () => ({ handled: false })),
    executeHook: jest.fn(async () => {})
};

jest.mock('../src/core/plugin-manager.js', () => ({
    getPluginManager: jest.fn(() => mockPluginManager)
}));

jest.mock('../src/utils/grok-assets-proxy.js', () => ({
    handleGrokAssetsProxy: jest.fn()
}));

import logger from '../src/utils/logger.js';
import defaultAuthPlugin from '../src/plugins/default-auth/index.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { handleError } from '../src/utils/common.js';
import { handleUIApiRequests } from '../src/services/ui-manager.js';
import { handleAPIRequests as mockHandleAPIRequests } from '../src/services/api-manager.js';
import { checkAuth } from '../src/ui-modules/auth.js';

function makeResponse() {
    const listeners = new Map();
    return {
        headers: {},
        statusCode: 200,
        writableEnded: false,
        writableFinished: false,
        setHeader(name, value) {
            this.headers[name] = value;
        },
        writeHead: jest.fn(function (code) {
            this.statusCode = code;
        }),
        write: jest.fn(() => true),
        end: jest.fn(function () {
            this.writableEnded = true;
            this.writableFinished = true;
            for (const callback of listeners.get('finish') || []) callback();
        }),
        on(event, callback) {
            const callbacks = listeners.get(event) || [];
            callbacks.push(callback);
            listeners.set(event, callbacks);
            return this;
        },
        off(event, callback) {
            listeners.set(event, (listeners.get(event) || []).filter(item => item !== callback));
            return this;
        }
    };
}


const fake = 'sk-test-FAKE-log-sentinel-0123456789';
beforeEach(() => {
    jest.clearAllMocks();
    checkAuth.mockResolvedValue(false);
    mockPluginManager.executeRoutes.mockResolvedValue(false);
    mockPluginManager.executeAuth.mockImplementation((req, res, url, config) => defaultAuthPlugin.authenticate(req, res, url, config));
});
test.each([
    { header: 'authorization', valid: false }, { header: 'x-api-key', valid: false },
    { header: 'x-goog-api-key', valid: false }, { header: 'query', valid: false },
    { header: 'query', valid: true }, { header: 'authorization', valid: true },
    { header: 'query', valid: false, long: true }
])('HTTP dispatch logs never contain an incoming key: %j', async ({ header, valid, long }) => {
    const key = fake + (long ? 'z'.repeat(10000) : '');
    const handler = createRequestHandler({ UI_ENABLED: false, MODEL_PROVIDER: 'gemini-antigravity', REQUIRED_API_KEY: valid ? key : 'sk-test-FAKE-different' }, null);
    const headers = { host: 'localhost:3000' };
    if (header !== 'query') headers[header] = header === 'authorization' ? `Bearer ${key}` : key;
    await handler({ method: 'GET', url: `/v1/models${header === 'query' ? `?key=${key}` : ''}`, headers, socket: { encrypted: false } }, makeResponse());
    const logs = JSON.stringify([logger.debug.mock.calls, logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]);
    for (let i = 0; i <= key.length - 8; i++) expect(logs).not.toContain(key.slice(i, i + 8));
    expect(logger.debug).toHaveBeenCalledWith('[Server] Received request: GET /v1/models');
    expect(mockHandleAPIRequests).toHaveBeenCalledTimes(valid ? 1 : 0);
});
test.each(['/api/potluckuser/../potluck/keys', '/api/potluckuser/%2e%2e/potluck/keys', '/api/potluckuser/..%5Ckeys', '/api/potluckuser/..\\keys', '/api/potluckuser/%255c%252e%252e%2fkeys'])('raw HTTP traversal is rejected before URL normalization: %s', async url => {
    const handler = createRequestHandler({ UI_ENABLED: false, MODEL_PROVIDER: 'gemini-antigravity' }, null);
    const res = makeResponse();
    await handler({ method: 'GET', url, headers: { host: 'localhost:3000' }, socket: { encrypted: false } }, res);
    expect(res.statusCode).toBe(400);
    expect(mockPluginManager.executeRoutes).not.toHaveBeenCalled();
});

test.each([
    '/api/upload-configs/download/configs%5Cprovider.json',
    '/api/upload-configs/download/configs%2Fquota-100%25.json',
    '/api/upload-configs/download/configs%5Cquota-100%25.json?filename=..%5Cconfig'
])('HTTP download dispatch accepts a legitimate encoded path: %s', async url => {
    checkAuth.mockResolvedValue(true);
    handleUIApiRequests.mockImplementationOnce(async (_method, _path, _req, res) => { res.writeHead(200); res.end(); return true; });
    const res = makeResponse();
    await createRequestHandler({ UI_ENABLED: false, MODEL_PROVIDER: 'gemini-antigravity' }, null)({
        method: 'GET', url, headers: { host: 'localhost:3000' }, socket: { encrypted: false }
    }, res);
    expect(res.statusCode).toBe(200);
    expect(handleUIApiRequests).toHaveBeenCalledWith('GET', url.split('?')[0], expect.anything(), res, expect.anything(), null);
});
