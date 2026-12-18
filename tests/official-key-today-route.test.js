import { handleUIApiRequests } from '../src/services/ui-manager.js';
import { checkAuth } from '../src/ui-modules/auth.js';
import { handleGetOfficialKeyToday, handleGetProviderUsage } from '../src/ui-modules/usage-api.js';
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: jest.fn() }));
jest.mock('../src/ui-modules/config-api.js', () => ({}));
jest.mock('../src/ui-modules/provider-api.js', () => ({}));
jest.mock('../src/ui-modules/audit-dashboard-api.js', () => ({}));
jest.mock('../src/ui-modules/plugin-api.js', () => ({}));
jest.mock('../src/ui-modules/upload-config-api.js', () => ({}));
jest.mock('../src/ui-modules/system-api.js', () => ({}));
jest.mock('../src/ui-modules/update-api.js', () => ({}));
jest.mock('../src/ui-modules/oauth-api.js', () => ({}));
jest.mock('../src/ui-modules/custom-models-api.js', () => ({}));
jest.mock('../src/ui-modules/access-api.js', () => ({}));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({}));
jest.mock('../src/ui-modules/proxy-pool-api.js', () => ({}));
jest.mock('../src/ui-modules/usage-api.js', () => ({ handleGetOfficialKeyToday: jest.fn(async () => true), handleGetProviderUsage: jest.fn() }));

beforeEach(() => jest.clearAllMocks());
test('dedicated statistics cannot be read anonymously or reach the scanner before authentication', async () => {
    checkAuth.mockResolvedValue(false);
    const res = { writeHead: jest.fn(), end: jest.fn() };
    expect(await handleUIApiRequests('GET', '/api/usage/official-key-today', { headers: {} }, res, {}, null)).toBe(true);
    expect(res.writeHead).toHaveBeenCalledWith(401, expect.anything());
    expect(handleGetOfficialKeyToday).not.toHaveBeenCalled();
    expect(handleGetProviderUsage).not.toHaveBeenCalled();
});

test('authenticated statistics route takes precedence over the generic provider quota route', async () => {
    checkAuth.mockResolvedValue(true);
    const req = { headers: {} }, res = {}, config = {};
    expect(await handleUIApiRequests('GET', '/api/usage/official-key-today', req, res, config, null)).toBe(true);
    expect(handleGetOfficialKeyToday).toHaveBeenCalledWith(req, res, config);
    expect(handleGetProviderUsage).not.toHaveBeenCalled();
});
