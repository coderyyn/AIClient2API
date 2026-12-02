import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'node:http';
import { compileRanges } from '../scripts/ops/update-mainland-ranges.mjs';
import { createEdgeAuthServer } from '../src/edge-auth/server.js';
import { policiesFromPotluckStore, hashKeyId } from '../src/edge-auth/edge-auth-service.js';
import { evaluateKeyIpPolicy } from '../src/utils/mainland-country-policy.js';

function writeCountryFile(dir) {
    const file = path.join(dir, 'country.json');
    fs.writeFileSync(file, JSON.stringify(compileRanges(
        [['114.114.114.0', '114.114.114.255', 'CN'], ['240e::', '240e::ffff', 'CN']],
        { version: '2026-10', source: 'synthetic', sourceSha256: '0'.repeat(64) }
    )));
    return file;
}

describe('evaluateKeyIpPolicy', () => {
    let dir; let config;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'any-ip-policy-'));
        config = { MAINLAND_CLIENT_KEYS_ONLY: true, MAINLAND_COUNTRY_FILE_PATH: writeCountryFile(dir) };
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    test('flag opens a foreign public IP with an audit code', () => {
        const decision = evaluateKeyIpPolicy(config, '8.8.8.8', true);
        expect(decision).toMatchObject({ allowed: true, status: 200, code: 'KEY_ANY_PUBLIC_IP' });
    });
    test('without the flag a foreign IP is still rejected', () => {
        expect(evaluateKeyIpPolicy(config, '8.8.8.8', false)).toMatchObject({ allowed: false, status: 403 });
    });
    test.each(['127.0.0.1', '10.0.0.5', 'invalid', ''])('flag does not open unverifiable source %p', ip => {
        expect(evaluateKeyIpPolicy(config, ip, true)).toMatchObject({ allowed: false, status: 403, code: 'CLIENT_IP_UNVERIFIABLE' });
    });
    test('flag still opens a public IP when country data is unavailable, normal keys get 503', () => {
        const broken = { ...config, MAINLAND_COUNTRY_FILE_PATH: path.join(dir, 'missing.json') };
        expect(evaluateKeyIpPolicy(broken, '8.8.8.8', true)).toMatchObject({ allowed: true, code: 'KEY_ANY_PUBLIC_IP' });
        expect(evaluateKeyIpPolicy(broken, '8.8.8.8', false)).toMatchObject({ allowed: false, status: 503 });
    });
});

describe('edge-auth policy field', () => {
    test('policiesFromPotluckStore carries allowAnyPublicIp and defaults to false', () => {
        const policies = policiesFromPotluckStore({ keys: {
            maki_on: { id: 'maki_on', enabled: true, allowAnyPublicIp: true },
            maki_off: { id: 'maki_off', enabled: true },
            maki_str: { id: 'maki_str', enabled: true, allowAnyPublicIp: 'true' }
        } });
        const byId = Object.fromEntries(policies.map(p => [p.id, p]));
        expect(byId[hashKeyId('maki_on')].allowAnyPublicIp).toBe(true);
        expect(byId[hashKeyId('maki_off')].allowAnyPublicIp).toBe(false);
        expect(byId[hashKeyId('maki_str')].allowAnyPublicIp).toBe(false);
    });
});

describe('edge-auth server admission with per-key flag', () => {
    let dir; let instance; let port; let service;
    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'any-ip-edge-'));
        fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ keys: {
            maki_open: { id: 'maki_open', enabled: true, allowAnyPublicIp: true },
            maki_closed: { id: 'maki_closed', enabled: true },
            maki_off: { id: 'maki_off', enabled: false, allowAnyPublicIp: true }
        } }));
        service = {
            authorize: jest.fn(async () => ({ allowed: true, keyHash: 'h', leaseId: 'l', leaseMode: 'enforce' })),
            replacePolicies: async () => {}, snapshot: () => ({})
        };
        instance = createEdgeAuthServer({
            service, policyFile: path.join(dir, 'keys.json'),
            config: { MAINLAND_CLIENT_KEYS_ONLY: true, MAINLAND_COUNTRY_FILE_PATH: writeCountryFile(dir) },
            trustedProxyIps: ['127.0.0.1']
        });
        await instance.reloadPolicies();
        await new Promise(r => instance.server.listen(0, '127.0.0.1', r));
        port = instance.server.address().port;
    });
    afterEach(async () => { await instance.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    const request = (key, ip) => new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/authorize', headers: {
            Authorization: `Bearer ${key}`, 'X-Edge-Client-IP': ip, 'X-Edge-Original-URI': '/v1/responses'
        } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', reject); req.end();
    });

    test('opened key passes from a foreign IP, closed and unknown keys do not', async () => {
        expect(await request('maki_open', '8.8.8.8')).toBe(204);
        expect(await request('maki_closed', '8.8.8.8')).toBe(403);
        expect(await request('maki_unknown', '8.8.8.8')).toBe(403);
    });
    test('disabled key gets no exemption', async () => {
        expect(await request('maki_off', '8.8.8.8')).toBe(403);
    });
    test('opened key from an unverifiable source is rejected', async () => {
        expect(await request('maki_open', '10.1.2.3')).toBe(403);
    });
    test('turning the flag off takes effect after reload', async () => {
        const file = path.join(dir, 'keys.json');
        fs.writeFileSync(file, JSON.stringify({ keys: { maki_open: { id: 'maki_open', enabled: true, allowAnyPublicIp: false } } }));
        const future = new Date(Date.now() + 5000); fs.utimesSync(file, future, future);
        await instance.reloadPolicies();
        expect(await request('maki_open', '8.8.8.8')).toBe(403);
    });
});

describe('key-manager field handling', () => {
    const originalCwd = process.cwd();
    let tempDir; let closeStore = null; let spies = [];
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-02T04:00:00.000Z'));
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'any-ip-km-'));
        fs.mkdirSync(path.join(tempDir, 'configs'), { recursive: true });
        process.chdir(tempDir);
        spies = ['log', 'warn', 'error'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
    });
    afterEach(() => {
        try { closeStore?.(); } catch { /* release sqlite handles */ }
        closeStore = null; spies.forEach(s => s.mockRestore());
        process.chdir(originalCwd); fs.rmSync(tempDir, { recursive: true, force: true });
        jest.useRealTimers();
    });
    async function load() {
        jest.resetModules();
        const km = await import('../src/plugins/api-potluck/key-manager.js');
        closeStore = (await import('../src/plugins/api-potluck/usage-history-store.js')).closeUsageHistoryStore;
        return km;
    }

    test('new keys default to closed; unknown keys are closed', async () => {
        const km = await load();
        const key = await km.createKey('k', 10);
        expect(key.allowAnyPublicIp).toBe(false);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(false);
        expect(km.getKeyAllowAnyPublicIp('maki_missing')).toBe(false);
    });

    test('updateKeyIpAccess toggles the flag and rejects non-boolean values', async () => {
        const km = await load();
        const key = await km.createKey('k', 10);
        const result = await km.updateKeyIpAccess(key.id, true);
        expect(result.allowAnyPublicIp).toBe(true);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(true);
        await expect(km.updateKeyIpAccess(key.id, 'true')).rejects.toThrow();
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(true);
        expect(await km.updateKeyIpAccess('maki_missing', true)).toBeNull();
        await km.updateKeyIpAccess(key.id, false);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(false);
    });

    test('disabled keys never report an exemption', async () => {
        const km = await load();
        const key = await km.createKey('k', 10);
        await km.updateKeyIpAccess(key.id, true);
        await km.toggleKey(key.id);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(false);
    });

    test('flag is persisted, survives regenerate, and reaches edge policy', async () => {
        const km = await load();
        const key = await km.createKey('k', 10);
        await km.updateKeyIpAccess(key.id, true);
        const stored = JSON.parse(fs.readFileSync(path.join(tempDir, 'configs', 'api-potluck-keys.json'), 'utf8'));
        expect(stored.keys[key.id].allowAnyPublicIp).toBe(true);
        expect(policiesFromPotluckStore(stored)[0].allowAnyPublicIp).toBe(true);
        const regenerated = await km.regenerateKey(key.id);
        const newId = regenerated.newKey;
        expect(km.getKeyAllowAnyPublicIp(newId)).toBe(true);
    });

    test('config sync event delivers the flag to workers; a missing field means closed', async () => {
        const km = await load();
        const key = await km.createKey('k', 10);
        const record = {
            keyId: key.id, name: 'k', enabled: true, dailyLimit: 10, monthlyUsdLimit: 0,
            routingMode: 'pool', allowAnyPublicIp: true
        };
        const state = km.getKeyConfigSyncState();
        const epoch = state.epoch || 'epoch-1';
        expect(km.applyKeyStoreSyncEvent({ epoch, revision: state.revision + 1, records: [record] }).applied).toBe(true);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(true);
        const { allowAnyPublicIp, ...legacy } = record;
        expect(km.applyKeyStoreSyncEvent({ epoch, revision: state.revision + 2, records: [legacy] }).applied).toBe(true);
        expect(km.getKeyAllowAnyPublicIp(key.id)).toBe(false);
    });
});
