import { handleGetUsage, handleGetProviderUsage, handleGetOfficialKeyToday } from '../src/ui-modules/usage-api.js';
import { usageService } from '../src/services/usage-service.js';
import { readUsageDisplayCache, readProviderUsageCache } from '../src/ui-modules/usage-cache.js';
import { serviceInstances } from '../src/providers/adapter.js';
import fs from 'fs';
import { getOfficialKeyTodaySummary, getOfficialKeyTodaySnapshot } from '../src/services/codex-official-key-scan.js';
jest.mock('../src/services/codex-official-key-scan.js', () => ({
    getOfficialKeyTodaySummary: jest.fn(), getOfficialKeyTodaySnapshot: jest.fn(), setOfficialKeyRequestStore: jest.fn()
}));
let mockHistory = {};
jest.mock('fs', () => ({ ...jest.requireActual('fs'),
    existsSync: jest.fn(value => String(value).endsWith('codex-weekly-estimate-snapshots.json')),
    readFileSync: (value, ...args) => String(value).endsWith('codex-weekly-estimate-snapshots.json')
        ? JSON.stringify({ version: 1, accounts: {}, depletionAccounts: mockHistory }) : jest.requireActual('fs').readFileSync(value, ...args),
    writeFileSync: jest.fn((value, contents) => {
        if (String(value).endsWith('codex-weekly-estimate-snapshots.json')) mockHistory = JSON.parse(contents).depletionAccounts || {};
    })
}));
jest.mock('../src/providers/adapter.js', () => ({ serviceInstances: {}, getServiceAdapter: jest.fn() }));
jest.mock('../src/services/usage-service.js', () => ({ usageService: { getFormattedUsage: jest.fn(), formatUsage: jest.fn() } }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({ getAccountUsageSummary: jest.fn(async () => ({ accounts: [] })) }));
jest.mock('../src/ui-modules/usage-cache.js', () => ({ ...jest.requireActual('../src/ui-modules/usage-cache.js'),
    readUsageDisplayCache: jest.fn(), readProviderUsageCache: jest.fn(), readUsageCache: jest.fn(), writeUsageCache: jest.fn(), updateProviderUsageCache: jest.fn() }));
const type = 'openai-codex-oauth', now = Date.parse('2026-12-10T06:00:00Z'), resetAt = '2026-12-10T12:00:00Z';
const usage = () => ({ summary: { usedPercent: 80, resetAt, windowKind: 'weekly', durationSeconds: 604800, unit: 'percent' }, items: [] });
beforeEach(() => {
    jest.clearAllMocks(); jest.useFakeTimers(); jest.setSystemTime(now);
    getOfficialKeyTodaySummary.mockResolvedValue({ available: false, requestCount: null, estimatedUsd: null });
    getOfficialKeyTodaySnapshot.mockReturnValue({ available: false, requestCount: null, estimatedUsd: null, pending: true });
    mockHistory = { 'Test-1:weekly:604800': [60, 70, 80].map((usedPercent, index) => ({ usedPercent, resetAt, observedAt: new Date(now - (2 - index) * 1800000).toISOString() })) };
    readUsageDisplayCache.mockResolvedValue({ timestamp: new Date(now).toISOString(), providers: { [type]: { providerType: type,
        instances: [{ uuid: 'Test-1', success: true, usageObservedAt: new Date(now).toISOString(), usage: usage() }] } } });
    readProviderUsageCache.mockResolvedValue({ providerType: type,
        instances: [{ uuid: 'Test-1', success: true, usageObservedAt: new Date(now).toISOString(), usage: usage() }] });
});
afterEach(() => { delete serviceInstances[`${type}Test-1`]; jest.useRealTimers(); });
function response() { return { writeHead: jest.fn(), end: jest.fn() }; }
const config = () => ({ providerPools: { [type]: [{ uuid: 'Test-1' }] } });
test('cache-only page reads attach fresh forecasts and official Key statistics without upstream calls or sample writes', async () => {
    getOfficialKeyTodaySnapshot.mockReturnValueOnce({ available: true, requestCount: 1, estimatedUsd: 0.001 });
    const res = response();
    await handleGetUsage({ url: '/api/usage', headers: { host: 'localhost' } }, res, config(), null);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const data = JSON.parse(res.end.mock.calls[0][0]);
    expect(data.providers[type].instances[0].codexDepletion.status).toBe('before-reset');
    expect(data.providers[type].officialKeyToday.requestCount).toBe(1);
    expect(getOfficialKeyTodaySnapshot).toHaveBeenCalledTimes(1);
    expect(getOfficialKeyTodaySummary).not.toHaveBeenCalled();
    expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
});

test.each(['all', 'codex'])('%s usage response completes while official Key scan stays pending', async mode => {
    getOfficialKeyTodaySummary.mockImplementation(() => new Promise(() => {}));
    const res = response();
    const request = { url: mode === 'all' ? '/api/usage' : `/api/usage/${type}`, headers: { host: 'localhost' } };
    const run = mode === 'all' ? handleGetUsage(request, res, config(), null)
        : handleGetProviderUsage(request, res, config(), null, type);
    await Promise.race([run, new Promise((_, reject) => jest.requireActual('timers').setTimeout(() => reject(new Error('usage blocked by scan')), 100))]);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const result = JSON.parse(res.end.mock.calls[0][0]);
    expect((mode === 'all' ? result.providers[type] : result).officialKeyToday).toMatchObject({ pending: true, requestCount: null });
    expect(getOfficialKeyTodaySummary).not.toHaveBeenCalled();
    expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
});

test('dedicated statistics route waits only for its scan and never refreshes quota or writes samples', async () => {
    let finish;
    getOfficialKeyTodaySummary.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const res = response();
    const run = handleGetOfficialKeyToday({}, res, config());
    await Promise.resolve();
    expect(res.end).not.toHaveBeenCalled();
    getOfficialKeyTodaySnapshot.mockReturnValue({ available: true, requestCount: 7, estimatedUsd: 0.02, pending: false });
    finish(); await run;
    expect(JSON.parse(res.end.mock.calls[0][0]).officialKeyToday.requestCount).toBe(7);
    expect(usageService.getFormattedUsage).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
});
test('stale official usage never gets a prediction', async () => {
    const cache = await readUsageDisplayCache(); cache.providers[type].instances[0].staleUsage = true;
    const res = response();
    await handleGetUsage({ url: '/api/usage', headers: { host: 'localhost' } }, res, { ...config(), REQUEST_AUDIT_ENABLED: false }, null);
    expect(JSON.parse(res.end.mock.calls[0][0]).providers[type].instances[0].codexDepletion.status).toBe('unavailable');
});
test('fresh official usage collects a separate, cost-independent prediction sample', async () => {
    mockHistory = {};
    serviceInstances[`${type}Test-1`] = {};
    usageService.getFormattedUsage.mockResolvedValue(usage());
    const res = response();
    await handleGetProviderUsage({ url: `/api/usage/${type}?refresh=true`, headers: { host: 'localhost' } }, res,
        { ...config(), REQUEST_AUDIT_ENABLED: false }, null, type);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const result = JSON.parse(res.end.mock.calls[0][0]);
    expect(result.instances[0].usageObservedAt).toBe(new Date(now).toISOString());
    const saved = JSON.parse(fs.writeFileSync.mock.calls.at(-1)[1]);
    expect(saved.depletionAccounts['Test-1:weekly:604800']).toHaveLength(1);
});
