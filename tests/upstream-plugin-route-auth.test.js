import path from 'node:path';
import { PluginManager } from '../src/core/plugin-manager.js';
import { checkAuth } from '../src/ui-modules/auth.js';
import { validatePluginExport } from '../src/core/plugin-security.js';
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
test.each(['/api/potluckuser/../potluck/keys', '/api/potluckuser/%2e%2e/potluck/keys', '/api/potluckuser/%252e%252e/potluck/keys', '/api/potluckuser/%2f../keys'])('dispatch rejects traversal %s', async routePath => {
    const { manager, handler, res } = setup({ publicRoute: true });
    await manager.executeRoutes('GET', routePath, { headers: {} }, res, {});
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.anything());
    expect(handler).not.toHaveBeenCalled();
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
