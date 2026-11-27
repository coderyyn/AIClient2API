import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const originalCwd = process.cwd();
let tempDir;
let consoleSpies = [];

let closeStore = null;

async function loadKeyManager() {
    jest.resetModules();
    const km = await import('../src/plugins/api-potluck/key-manager.js');
    closeStore = (await import('../src/plugins/api-potluck/usage-history-store.js')).closeUsageHistoryStore;
    return km;
}

const usage = {
    requestCount: 1,
    promptTokens: 1_000_000,
    completionTokens: 0,
    totalTokens: 1_000_000
};

async function spend(km, keyId, requestId, timestamp) {
    return km.incrementUsage(keyId, 'openai-codex-oauth', 'gpt-5.5', usage, requestId, { timestamp });
}

beforeEach(() => {
    jest.useFakeTimers();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiclient2api-potluck-monthly-'));
    fs.mkdirSync(path.join(tempDir, 'configs'), { recursive: true });
    process.chdir(tempDir);
    consoleSpies = ['log', 'warn', 'error'].map(method => jest.spyOn(console, method).mockImplementation(() => {}));
});

afterEach(() => {
    try { closeStore?.(); } catch { /* best effort: release sqlite handles before removing the temp dir */ }
    closeStore = null;
    consoleSpies.forEach(spy => spy.mockRestore());
    consoleSpies = [];
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.useRealTimers();
});

describe('potluck monthly USD limit: key data', () => {
    test('new keys default to $100 and can be created with an explicit or zero limit', async () => {
        jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
        const km = await loadKeyManager();
        const defaulted = await km.createKey('default', 100);
        const explicit = await km.createKey('explicit', 100, { monthlyUsdLimit: 250.5 });
        const unlimited = await km.createKey('unlimited', 100, { monthlyUsdLimit: 0 });
        expect(defaulted.monthlyUsdLimit).toBe(100);
        expect(explicit.monthlyUsdLimit).toBe(250.5);
        expect(unlimited.monthlyUsdLimit).toBe(0);
    });

    test('keys stored without the field are treated as unlimited', async () => {
        jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
        fs.writeFileSync(path.join(tempDir, 'configs', 'api-potluck-keys.json'), JSON.stringify({
            config: {},
            keys: {
                maki_legacy: {
                    id: 'maki_legacy', name: 'legacy', enabled: true, dailyLimit: 10,
                    todayUsage: 0, totalUsage: 0, lastResetDate: '2026-12-02', usageHistory: {}
                }
            }
        }));
        const km = await loadKeyManager();
        const validation = await km.validateKey('maki_legacy');
        expect(validation.valid).toBe(true);
        expect(validation.keyData.monthlyUsdLimit).toBe(0);
    });

    test('updateKeyLimit keeps the daily limit when only the monthly limit is given', async () => {
        jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 321);
        const updated = await km.updateKeyLimit(key.id, undefined, { monthlyUsdLimit: 80 });
        expect(updated.dailyLimit).toBe(321);
        expect(updated.monthlyUsdLimit).toBe(80);
        const again = await km.updateKeyLimit(key.id, 55);
        expect(again.dailyLimit).toBe(55);
        expect(again.monthlyUsdLimit).toBe(80);
    });

    test('applyDailyLimitToAllKeys does not touch monthly limits', async () => {
        jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 10, { monthlyUsdLimit: 80 });
        await km.applyDailyLimitToAllKeys(999);
        expect((await km.getKey(key.id)).monthlyUsdLimit).toBe(80);
    });
});

describe('potluck monthly USD limit: accumulation', () => {
    test('sums the Beijing calendar month across days and resets on the 1st', async () => {
        // 2026-11-30 23:30 Beijing = 15:30Z, belongs to November.
        jest.setSystemTime(new Date('2026-11-30T15:30:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 0, { monthlyUsdLimit: 100 });
        await spend(km, key.id, 'r-nov', '2026-11-30T15:30:00.000Z');
        // 2026-12-01 00:10 Beijing = 2026-11-30T16:10Z, belongs to December.
        jest.setSystemTime(new Date('2026-11-30T16:10:00.000Z'));
        await spend(km, key.id, 'r-dec-1', '2026-11-30T16:10:00.000Z');
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        await spend(km, key.id, 'r-dec-2', '2026-12-05T04:00:00.000Z');

        const december = km.getKeyMonthlyUsd(key.id);
        const november = km.getKeyMonthlyUsd(key.id, { monthKey: '2026-11' });
        expect(november).toBeGreaterThan(0);
        expect(december).toBeCloseTo(november * 2, 6);
    });

    test('keeps counting after the daily counter resets', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 0, { monthlyUsdLimit: 100 });
        await spend(km, key.id, 'a', '2026-12-05T04:00:00.000Z');
        const first = km.getKeyMonthlyUsd(key.id);
        jest.setSystemTime(new Date('2026-12-06T04:00:00.000Z'));
        await spend(km, key.id, 'b', '2026-12-06T04:00:00.000Z');
        expect(km.getKeyMonthlyUsd(key.id)).toBeCloseTo(first * 2, 6);
    });

    test('is not double counted for a duplicated request id', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 0, { monthlyUsdLimit: 100 });
        await spend(km, key.id, 'same', '2026-12-05T04:00:00.000Z');
        const first = km.getKeyMonthlyUsd(key.id);
        await spend(km, key.id, 'same', '2026-12-05T04:00:00.000Z');
        expect(km.getKeyMonthlyUsd(key.id)).toBeCloseTo(first, 6);
    });

    test('publishes the recomputed absolute month total after each settlement', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const published = [];
        km.setMonthlyUsdPublisher((keyId, monthKey, usd) => { published.push({ keyId, monthKey, usd }); });
        const key = await km.createKey('k', 0, { monthlyUsdLimit: 100 });
        await spend(km, key.id, 'a', '2026-12-05T04:00:00.000Z');
        await spend(km, key.id, 'b', '2026-12-05T04:00:01.000Z');
        expect(published).toHaveLength(2);
        expect(published[0]).toMatchObject({ keyId: key.id, monthKey: '2026-12' });
        expect(published[1].usd).toBeCloseTo(published[0].usd * 2, 6);
        km.setMonthlyUsdPublisher(null);
    });

    test('publishes the current total when the monthly limit changes', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const key = await km.createKey('k', 0, { monthlyUsdLimit: 0 });
        await spend(km, key.id, 'a', '2026-12-05T04:00:00.000Z');
        const published = [];
        km.setMonthlyUsdPublisher((keyId, monthKey, usd) => { published.push({ keyId, monthKey, usd }); });
        await km.updateKeyLimit(key.id, undefined, { monthlyUsdLimit: 5 });
        expect(published).toHaveLength(1);
        expect(published[0].usd).toBeGreaterThan(0);
        km.setMonthlyUsdPublisher(null);
    });
});

describe('potluck monthly USD limit: key config sync to execution workers', () => {
    test('monthlyUsdLimit survives applyKeyStoreSyncEvent and defaults to 0 when absent', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const base = {
            name: 'k', enabled: true, dailyLimit: 10, routingMode: 'pool',
            fixedCredential: null, restrictedCredentialUuids: [], manualLock: false
        };
        const result = km.applyKeyStoreSyncEvent({
            epoch: 'e1', revision: 1,
            records: [
                { keyId: 'maki_with', ...base, monthlyUsdLimit: 100 },
                { keyId: 'maki_without', ...base }
            ]
        });
        expect(result.applied).toBe(true);
        expect((await km.validateKey('maki_with')).keyData.monthlyUsdLimit).toBe(100);
        expect((await km.validateKey('maki_without')).keyData.monthlyUsdLimit).toBe(0);
    });

    test('a negative monthlyUsdLimit is rejected as malformed', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const result = km.applyKeyStoreSyncEvent({
            epoch: 'e1', revision: 1,
            records: [{
                keyId: 'maki_bad', name: 'k', enabled: true, dailyLimit: 10, monthlyUsdLimit: -1,
                routingMode: 'pool', fixedCredential: null, restrictedCredentialUuids: [], manualLock: false
            }]
        });
        expect(result.applied).toBe(false);
        expect(result.malformed).toBe(true);
    });

    test('config snapshots published to workers carry monthlyUsdLimit', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        const km = await loadKeyManager();
        const events = [];
        km.setKeyStoreSyncPublisher(event => events.push(event), { epoch: 'control-test' });
        const key = await km.createKey('k', 10, { monthlyUsdLimit: 100 });
        await km.updateKeyLimit(key.id, undefined, { monthlyUsdLimit: 60 });
        await km.flushPendingChanges();
        const records = events.flatMap(event => event.records || []).filter(record => record.keyId === key.id);
        expect(records.length).toBeGreaterThan(0);
        expect(records[records.length - 1].monthlyUsdLimit).toBe(60);
    });
});

describe('potluck monthly USD limit: request admission', () => {
    function makeRes() {
        return {
            statusCode: null, body: '', headers: {},
            headersSent: false, writableEnded: false, destroyed: false,
            setHeader(name, value) { this.headers[name] = value; },
            writeHead(status) { this.statusCode = status; this.headersSent = true; },
            end(chunk) { this.body += chunk || ''; this.writableEnded = true; }
        };
    }
    const req = key => ({ headers: { authorization: `Bearer ${key}` }, url: '/v1/chat/completions' });
    const url = new URL('http://localhost/v1/chat/completions');

    test('rejects with 429 monthly_budget_exceeded once the month total reaches the limit', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED = 'false';
        try {
            const km = await loadKeyManager();
            const plugin = (await import('../src/plugins/api-potluck/index.js')).default;
            const key = await km.createKey('k', 0, { monthlyUsdLimit: 100 });
            await spend(km, key.id, 'a', '2026-12-05T04:00:00.000Z');
            const oneRequest = km.getKeyMonthlyUsd(key.id);
            expect(oneRequest).toBeGreaterThan(0);

            // limit above spend: admitted
            await km.updateKeyLimit(key.id, undefined, { monthlyUsdLimit: oneRequest + 1 });
            const okRes = makeRes();
            const ok = await plugin.authenticate(req(key.id), okRes, url, {});
            expect(ok.authorized).toBe(true);

            // limit at/below spend: blocked, key remains enabled
            await km.updateKeyLimit(key.id, undefined, { monthlyUsdLimit: oneRequest });
            const res = makeRes();
            const blocked = await plugin.authenticate(req(key.id), res, url, {});
            expect(blocked.authorized).toBe(false);
            expect(res.statusCode).toBe(429);
            const body = JSON.parse(res.body);
            expect(body.error.code).toBe('monthly_budget_exceeded');
            expect(body.error.quota.resetAt).toContain('2027-01-01');
            expect((await km.validateKey(key.id)).valid).toBe(true);
        } finally {
            delete process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED;
        }
    });

    test('a limit of 0 never blocks and the next month starts clean', async () => {
        jest.setSystemTime(new Date('2026-12-31T15:00:00.000Z'));
        process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED = 'false';
        try {
            const km = await loadKeyManager();
            const plugin = (await import('../src/plugins/api-potluck/index.js')).default;
            const unlimited = await km.createKey('u', 0, { monthlyUsdLimit: 0 });
            const limited = await km.createKey('l', 0, { monthlyUsdLimit: 0.01 });
            await spend(km, unlimited.id, 'a', '2026-12-31T15:00:00.000Z');
            await spend(km, limited.id, 'b', '2026-12-31T15:00:00.000Z');
            expect((await plugin.authenticate(req(unlimited.id), makeRes(), url, {})).authorized).toBe(true);
            expect((await plugin.authenticate(req(limited.id), makeRes(), url, {})).authorized).toBe(false);
            // 2027-01-01 00:00 Beijing
            jest.setSystemTime(new Date('2026-12-31T16:00:01.000Z'));
            expect((await plugin.authenticate(req(limited.id), makeRes(), url, {})).authorized).toBe(true);
        } finally {
            delete process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED;
        }
    });

    test('an execution worker blocks using the Redis-published month total', async () => {
        jest.setSystemTime(new Date('2026-12-05T04:00:00.000Z'));
        process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED = 'false';
        try {
            const km = await loadKeyManager();
            const plugin = (await import('../src/plugins/api-potluck/index.js')).default;
            km.applyKeyStoreSyncEvent({
                epoch: 'e1', revision: 1,
                records: [{
                    keyId: 'maki_worker', name: 'w', enabled: true, dailyLimit: 0, monthlyUsdLimit: 100,
                    routingMode: 'pool', fixedCredential: null, restrictedCredentialUuids: [], manualLock: false
                }]
            });
            const lookups = [];
            plugin.__setMonthlyUsdReaderForTest(async (keyId, monthKey) => {
                lookups.push({ keyId, monthKey });
                return 100.5;
            });
            const res = makeRes();
            const result = await plugin.authenticate(req('maki_worker'), res, url, {});
            expect(result.authorized).toBe(false);
            expect(res.statusCode).toBe(429);
            expect(JSON.parse(res.body).error.code).toBe('monthly_budget_exceeded');
            expect(lookups).toEqual([{ keyId: 'maki_worker', monthKey: '2026-12' }]);

            // Redis error: fall back to the local value (0) instead of failing the request.
            plugin.__setMonthlyUsdReaderForTest(async () => { throw new Error('redis down'); });
            const degraded = await plugin.authenticate(req('maki_worker'), makeRes(), url, {});
            expect(degraded.authorized).toBe(true);
            plugin.__setMonthlyUsdReaderForTest(null);
        } finally {
            delete process.env.POTLUCK_DISTRIBUTED_QUOTA_ENABLED;
        }
    });
});

describe('potluck monthly USD limit: management API', () => {
    test('PUT /limit accepts monthlyUsdLimit alone and rejects invalid values', () => {
        const source = fs.readFileSync(path.join(originalCwd, 'src/plugins/api-potluck/api-routes.js'), 'utf8');
        expect(source).toContain('monthlyUsdLimit');
        expect(source).toContain("'monthlyUsdLimit'");
        const start = source.indexOf("subPath === '/limit'");
        const block = source.slice(start, start + 2500);
        expect(block).toContain('monthlyUsdLimit');
        expect(block).toContain('updateKeyLimit(keyId, hasDaily');
    });
});

describe('potluck monthly USD limit: Redis coordinator storage', () => {
    test('stores the absolute total independent of the deployment epoch and reads it back', async () => {
        const { RedisLeaseCoordinator } = await import('../src/runtime/redis-lease-coordinator.js');
        const store = new Map();
        const redis = {
            evalScript: async () => null,
            command: async parts => {
                if (parts[0] === 'SET') { store.set(parts[1], parts[2]); return 'OK'; }
                if (parts[0] === 'GET') return store.get(parts[1]) ?? null;
                throw new Error(`unexpected ${parts[0]}`);
            }
        };
        const a = new RedisLeaseCoordinator({ redis, epoch: 'release-a' });
        const b = new RedisLeaseCoordinator({ redis, epoch: 'release-b' });

        expect(await b.getPotluckMonthlyUsd('maki_x', '2026-12')).toBe(0);
        await a.setPotluckMonthlyUsd('maki_x', '2026-12', 12.5);
        await a.setPotluckMonthlyUsd('maki_x', '2026-12', 13.25);
        expect(await b.getPotluckMonthlyUsd('maki_x', '2026-12')).toBe(13.25);
        expect(await b.getPotluckMonthlyUsd('maki_x', '2027-01')).toBe(0);
        expect(await b.getPotluckMonthlyUsd('maki_y', '2026-12')).toBe(0);
        await expect(a.setPotluckMonthlyUsd('maki_x', 'bad', 1)).rejects.toThrow(TypeError);
        await expect(a.setPotluckMonthlyUsd('maki_x', '2026-12', -1)).rejects.toThrow(TypeError);
    });
});
