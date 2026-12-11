import path from 'node:path';
import { PluginManager } from '../src/core/plugin-manager.js';
import { checkAuth } from '../src/ui-modules/auth.js';
import { isSafePluginRequestPath, validatePluginExport } from '../src/core/plugin-security.js';
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn(async () => false) }));

function setup({ publicRoute = false, builtin = true, enabled = true } = {}) {
    const manager = new PluginManager();
    const handler = jest.fn(async () => true);
    const plugin = { name: 'api-potluck', _enabled: enabled,
        _baseDir: path.join(process.cwd(), 'src', builtin ? 'plugins' : 'plugins-user', 'api-potluck'),
        routes: [{ method: '*', path: '/api/potluckuser', public: publicRoute, handler }] };
    manager.plugins.set(plugin.name, plugin);
    const res = { writeHead: jest.fn(), end: jest.fn() };
    return { manager, handler, res };
}
beforeEach(() => { jest.clearAllMocks(); checkAuth.mockResolvedValue(false); });
test('private plugin route rejects anonymous access before handler execution', async () => {
    const { manager, handler, res } = setup();
    expect(await manager.executeRoutes('GET', '/api/potluckuser/usage', { headers: {} }, res, {})).toBe(true);
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.anything());
    expect(handler).not.toHaveBeenCalled();
});
test('authenticated management route reaches its handler', async () => {
    checkAuth.mockResolvedValue(true);
    const { manager, handler, res } = setup();
    await manager.executeRoutes('GET', '/api/potluckuser/usage', { headers: {} }, res, {});
    expect(handler).toHaveBeenCalledTimes(1);
});
test('reviewed builtin public route retains its independent API key contract', async () => {
    const { manager, handler, res } = setup({ publicRoute: true });
    expect(manager.isPublicRoute('GET', '/api/potluckuser/usage')).toBe(true);
    expect(manager.isPublicRoute('GET', '/api/potluck/keys')).toBe(false);
    await manager.executeRoutes('GET', '/api/potluckuser/usage', { headers: {} }, res, {});
    expect(handler).toHaveBeenCalledTimes(1);
    expect(checkAuth).not.toHaveBeenCalled();
});
test('user plugins cannot opt out of management authentication', async () => {
    const { manager, handler, res } = setup({ publicRoute: true, builtin: false });
    expect(manager.isPublicRoute('GET', '/api/potluckuser/usage')).toBe(false);
    await manager.executeRoutes('GET', '/api/potluckuser/usage', { headers: {} }, res, {});
    expect(handler).not.toHaveBeenCalled();
});
test.each(['/api/potluckuser/../potluck/keys', '/api/potluckuser/%2e%2e/potluck/keys', '/api/potluckuser/%252e%252e/potluck/keys', '/api/potluckuser/%2f../keys',
    '/api/potluckuser/..%5Ckeys', '/api/potluckuser/%2e%2e\\keys', '/api/potluckuser/..\\keys',
    '/api/potluckuser/%255c%252e%252e%2fkeys', '/api/potluckuser/%2525252e%2525252e%2525255ckeys'
])('dispatch rejects traversal %s', async routePath => {
    const { manager, handler, res } = setup({ publicRoute: true });
    await manager.executeRoutes('GET', routePath, { headers: {} }, res, {});
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.anything());
    expect(handler).not.toHaveBeenCalled();
});

test.each([
    '/api/upload-configs/download/configs%5Cprovider.json',
    '/api/upload-configs/download/configs%2Fquota-100%25.json',
    '/api/potluckuser/usage?file=..%5Cconfig&name=100%25.json'
])('pathname guard accepts legitimate download paths and ignores query %s', routePath => {
    expect(isSafePluginRequestPath(routePath)).toBe(true);
});
test.each(['/api/test/%', '/api/test/%ZZ', '/api/test/%00', '/api/test/%25%2500', '/api/test/%25/%252e%252e%255ckeys'])('pathname guard retains malformed encoding and NUL defenses: %s', routePath => {
    expect(isSafePluginRequestPath(routePath)).toBe(false);
});
test.each(['/api/test/../config', '/api/test/%2e%2e/config', '/api/test//other'])('registration rejects unsafe route %s', routePath => {
    expect(() => validatePluginExport({ name: 'test', routes: [{ method: 'GET', path: routePath, handler() {} }] }, 'test', true)).toThrow();
});
test.each(['/api/help', '/api/grok/assets', '/api/health'])('plugin cannot claim a reserved public route %s', routePath => {
    expect(() => validatePluginExport({ name: 'test', routes: [{ method: 'GET', path: routePath, handler() {} }] }, 'test', true)).toThrow();
});
test('public declarations cannot claim another plugin namespace', () => {
    expect(() => validatePluginExport({ name: 'test', routes: [{ method: 'GET', path: '/api/other', public: true, handler() {} }] }, 'test', true)).toThrow();
});


test('pathname length is bounded before decoding, independently of query length', async () => {
    const boundary = '/' + 'a'.repeat(8191);
    expect(isSafePluginRequestPath(boundary)).toBe(true);
    expect(isSafePluginRequestPath(boundary + 'a')).toBe(false);
    expect(isSafePluginRequestPath(boundary + '?value=' + 'b'.repeat(4096))).toBe(true);
    expect(isSafePluginRequestPath('/' + '%61'.repeat(2731))).toBe(false);
    const longStaticPath = '/assets/' + 'segment/'.repeat(266) + 'file.js';
    expect(longStaticPath).toHaveLength(2143);
    expect(isSafePluginRequestPath(longStaticPath)).toBe(true);
    const { manager, handler, res } = setup({ publicRoute: true });
    await manager.executeRoutes('GET', '/api/potluckuser/' + 'a'.repeat(8192), { headers: {} }, res, {});
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.anything());
    expect(handler).not.toHaveBeenCalled();
});

test('raw backslashes are rejected before WHATWG route normalization', () => {
    const raw = '/v1\\chat\\completions';
    expect(new URL(raw, 'http://localhost').pathname).toBe('/v1/chat/completions');
    expect(isSafePluginRequestPath(raw)).toBe(false);
});

test.each(['/v1%5Cchat%5Ccompletions', '/v1%255Cchat%255Ccompletions'])('encoded backslashes remain route data: %s', raw => {
    const pathname = new URL(raw, 'http://localhost').pathname;
    expect(isSafePluginRequestPath(raw)).toBe(true);
    expect(pathname).toBe(raw);
    expect(pathname).not.toBe('/v1/chat/completions');
    expect(pathname.startsWith('/v1/chat/completions')).toBe(false);
});
