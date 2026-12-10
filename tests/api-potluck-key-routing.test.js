import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockAtomicWriteFile = jest.fn();
const mockAtomicWriteFileSync = jest.fn();

jest.mock('sharp', () => ({ default: () => ({}) }));

jest.mock('../src/utils/file-lock.js', () => ({
    atomicWriteFile: mockAtomicWriteFile,
    atomicWriteFileSync: mockAtomicWriteFileSync
}));

jest.mock('../src/plugins/api-potluck/usage-history-store.js', () => ({
    importLegacyUsageHistories: jest.fn(() => ({ imported: true })),
    hasAppliedUsageEvent: jest.fn(() => false),
    loadUsageHistory: jest.fn(() => ({})),
    loadUsageTotals: jest.fn(() => ({})),
    persistUsageHistory: jest.fn(),
    persistUsageHistoryEvent: jest.fn(() => ({ duplicate: false })),
    deleteUsageHistory: jest.fn()
}));

const originalCwd = process.cwd();
let tempDir;
let consoleSpies = [];

function getStorePath() {
    return path.join(tempDir, 'configs', 'api-potluck-keys.json');
}

function writeStore(store) {
    fs.writeFileSync(getStorePath(), JSON.stringify(store), 'utf8');
}

function readStore() {
    return JSON.parse(fs.readFileSync(getStorePath(), 'utf8'));
}

function writeAdminToken(token = 'admin-token') {
    fs.writeFileSync(path.join(tempDir, 'configs', 'token-store.json'), JSON.stringify({
        tokens: {
            [token]: { expiryTime: Date.now() + 60_000 }
        }
    }));
    return token;
}

async function loadPotluckModules() {
    const [{ default: plugin }, keyManager, apiRoutes] = await Promise.all([
        import('../src/plugins/api-potluck/index.js'),
        import('../src/plugins/api-potluck/key-manager.js'),
        import('../src/plugins/api-potluck/api-routes.js')
    ]);
    return { plugin, keyManager, apiRoutes };
}

async function callPotluckRoute(handler, method, routePath, body, token = 'admin-token') {
    let statusCode = null;
    let responseBody = '';
    const req = {
        url: routePath,
        headers: { authorization: `Bearer ${token}`, host: 'localhost' },
        on(event, callback) {
            if (event === 'data' && body !== undefined) {
                callback(Buffer.from(JSON.stringify(body)));
            }
            if (event === 'end') callback();
            return this;
        },
        resume() {},
        destroy() {}
    };
    const res = {
        writeHead(code) {
            statusCode = code;
        },
        end(value) {
            responseBody = value;
        }
    };

    await handler(method, routePath.split('?')[0], req, res);
    return { statusCode, body: JSON.parse(responseBody) };
}

beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-13T04:00:00.000Z'));
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiclient2api-potluck-routing-'));
    fs.mkdirSync(path.join(tempDir, 'configs'), { recursive: true });
    process.chdir(tempDir);
    consoleSpies = ['log', 'warn', 'error'].map(method => jest.spyOn(console, method).mockImplementation(() => {}));
    mockAtomicWriteFile.mockImplementation(async (filePath, data, options) => {
        fs.writeFileSync(filePath, data, options);
    });
    mockAtomicWriteFileSync.mockImplementation((filePath, data, options) => {
        fs.writeFileSync(filePath, data, options);
    });
});

afterEach(() => {
    consoleSpies.forEach(spy => spy.mockRestore());
    consoleSpies = [];
    process.chdir(originalCwd);
    fs.rmSync(tempDir, { recursive: true, force: true });
    jest.useRealTimers();
});

describe('API Potluck key credential routing', () => {
    test('uses sanitized identifiers for management detail and mutation responses while allowing on-demand secret retrieval', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Public Contract', 1000);
        const publicId = `sha256:${crypto.createHash('sha256').update(created.id).digest('hex').slice(0, 16)}`;

        const detailResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/keys/${encodeURIComponent(publicId)}`,
            undefined,
            token
        );
        expect(detailResponse.statusCode).toBe(200);
        expect(detailResponse.body.data.id).toBe(publicId);
        expect(JSON.stringify(detailResponse.body)).not.toContain(created.id);

        const secretResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/keys/${encodeURIComponent(publicId)}/detail`,
            undefined,
            token
        );
        expect(secretResponse.statusCode).toBe(200);
        expect(secretResponse.body.data).toMatchObject({ id: publicId, secret: created.id });

        const limitResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(publicId)}/limit`,
            { dailyLimit: 2000 },
            token
        );
        expect(limitResponse.statusCode).toBe(200);
        expect(limitResponse.body.data.id).toBe(publicId);
        expect(JSON.stringify(limitResponse.body)).not.toContain(created.id);

        const createResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'POST',
            '/api/potluck/keys',
            { name: 'Created Public Contract', dailyLimit: 1000 },
            token
        );
        expect(createResponse.statusCode).toBe(201);
        expect(createResponse.body.data.id).toMatch(/^sha256:[a-f0-9]{16}$/);
        expect(JSON.stringify(createResponse.body)).not.toContain(created.id);
    });

    test('returns range summaries indexed by sanitized key references', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Range Contract', 1000);
        const publicId = `sha256:${crypto.createHash('sha256').update(created.id).digest('hex').slice(0, 16)}`;
        const date = '2026-08-12';
        const ledgerDir = path.join(tempDir, 'configs', 'permanent-usage-ledger', 'daily');
        fs.mkdirSync(ledgerDir, { recursive: true });
        fs.writeFileSync(path.join(ledgerDir, `usage-${date}.jsonl`), `${JSON.stringify({
            date,
            provider: 'openai-codex-oauth',
            accountKey: 'openai-codex-oauth:range@example.com',
            accountEmail: 'range@example.com',
            accountIdentity: 'range@example.com',
            keyHash: publicId,
            model: 'gpt-5.5',
            usage: { requestCount: 3, promptTokens: 80, completionTokens: 20, totalTokens: 100 }
        })}\n`, 'utf8');

        const rangeResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/range-stats?range=custom&from=${date}&to=${date}&includeKeys=1`,
            undefined,
            token
        );
        expect(rangeResponse.statusCode).toBe(200);
        expect(rangeResponse.body.data.keySummaries[publicId].summary).toMatchObject({
            requestCount: 3,
            totalTokens: 100
        });
        expect(rangeResponse.body.data.keySummaries[publicId]).not.toHaveProperty('models');
        expect(rangeResponse.body.data.keySummaries).not.toHaveProperty(created.id);
        expect(JSON.stringify(rangeResponse.body)).not.toContain(created.id);

        const keyRangeResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/keys/${encodeURIComponent(publicId)}/range-stats?from=${date}&to=${date}`,
            undefined,
            token
        );
        expect(keyRangeResponse.statusCode).toBe(200);
        expect(keyRangeResponse.body.data.keySummary.summary).toMatchObject({
            requestCount: 3,
            totalTokens: 100
        });
        expect(keyRangeResponse.body.data.keySummary.models['gpt-5.5']).toMatchObject({
            requestCount: 3,
            totalTokens: 100
        });
        expect(keyRangeResponse.body.data.keySummary).toEqual(expect.objectContaining({
            providers: expect.any(Object),
            models: expect.any(Object),
            daily: expect.any(Object)
        }));
        expect(JSON.stringify(keyRangeResponse.body)).not.toContain(created.id);

        const emptyKey = await keyManager.createKey('Empty Range', 1000);
        const emptyPublicId = `sha256:${crypto.createHash('sha256').update(emptyKey.id).digest('hex').slice(0, 16)}`;
        const emptyRangeResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/keys/${encodeURIComponent(emptyPublicId)}/range-stats?from=${date}&to=${date}`,
            undefined,
            token
        );
        expect(emptyRangeResponse.statusCode).toBe(200);
        expect(emptyRangeResponse.body.data.keySummary).toBeNull();

        const fixedRangeResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            `/api/potluck/keys/${encodeURIComponent(publicId)}/range-stats?range=30d&from=2026-07-13&to=2026-08-11`,
            undefined,
            token
        );
        expect(fixedRangeResponse.statusCode).toBe(200);
        expect(fixedRangeResponse.body.data.range).toBe('30d');
    });

    test('creates new keys with whole-pool routing by default', async () => {
        const { plugin } = await loadPotluckModules();
        const created = await plugin.exports.createKey('Default Routing', 1000);

        expect(created).toMatchObject({
            routingMode: 'pool',
            fixedCredential: null,
            manualLock: false
        });
        expect(created).not.toHaveProperty('primaryGroupId');
        expect(readStore().keys[created.id]).toMatchObject({ routingMode: 'pool', fixedCredential: null });
        expect(readStore().keys[created.id]).not.toHaveProperty('primaryGroupId');
    });

    test('normalizes legacy keys without routing fields on load as whole-pool routing', async () => {
        writeStore({
            keys: {
                maki_legacy: {
                    id: 'maki_legacy',
                    name: 'Legacy Key',
                    dailyLimit: 1000,
                    enabled: true,
                    lastResetDate: '2026-08-13'
                }
            }
        });

        const { keyManager } = await loadPotluckModules();
        expect(await keyManager.getKey('maki_legacy')).toMatchObject({
            routingMode: 'pool',
            fixedCredential: null,
            manualLock: false
        });
        expect(await keyManager.validateKey('maki_legacy')).toMatchObject({
            valid: true,
            keyData: {
                routingMode: 'pool',
                fixedCredential: null,
                manualLock: false
            }
        });
    });

    test('updates fixed and pool routing (legacy auto becomes pool) while rejecting fixed mode without a credential UUID', async () => {
        const { keyManager } = await loadPotluckModules();
        const created = await keyManager.createKey('Mutable Routing', 1000);

        await expect(keyManager.updateKeyRouting(created.id, {
            routingMode: 'fixed',
            fixedCredential: { providerType: 'openai-codex-oauth' }
        })).rejects.toMatchObject({ code: 'INVALID_KEY_ROUTING' });

        const fixed = await keyManager.updateKeyRouting(created.id, {
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                uuid: 'cred-fixed'
            },
            manualLock: true
        });
        expect(fixed).toMatchObject({
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                uuid: 'cred-fixed'
            },
            manualLock: true
        });

        const legacyAuto = await keyManager.updateKeyRouting(created.id, {
            routingMode: 'auto',
            primaryGroupId: 'group-2',
            manualLock: false
        });
        expect(legacyAuto).toMatchObject({ routingMode: 'pool', fixedCredential: null, manualLock: false });
        expect(legacyAuto).not.toHaveProperty('primaryGroupId');

        const pooled = await keyManager.updateKeyRouting(created.id, {
            routingMode: 'pool',
            primaryGroupId: 'ignored-group',
            fixedCredential: { providerType: 'openai-codex-oauth', uuid: 'ignored-credential' },
            manualLock: false
        });
        expect(pooled).toMatchObject({
            routingMode: 'pool',
            fixedCredential: null,
            manualLock: false
        });
    });

    test('returns a detached routing snapshot from key validation', async () => {
        const { keyManager } = await loadPotluckModules();
        const created = await keyManager.createKey('Validation Routing', 1000);
        await keyManager.updateKeyRouting(created.id, {
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                uuid: 'cred-validation'
            },
            manualLock: true
        });

        const validation = await keyManager.validateKey(created.id);
        expect(validation.keyData).toMatchObject({
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                uuid: 'cred-validation'
            },
            manualLock: true
        });
        expect(validation.keyData).not.toHaveProperty('usageHistory');

        validation.keyData.fixedCredential.uuid = 'mutated';
        expect((await keyManager.getKey(created.id)).fixedCredential.uuid).toBe('cred-validation');
    });

    test('keeps routing fields after persistence and module reload', async () => {
        const { keyManager } = await loadPotluckModules();
        const created = await keyManager.createKey('Reload Routing', 1000);
        await keyManager.updateKeyRouting(created.id, {
            routingMode: 'restricted',
            restrictedCredentialUuids: ['cred-r1', 'cred-r2'],
            manualLock: true
        });

        jest.resetModules();
        const reloaded = await import('../src/plugins/api-potluck/key-manager.js');
        expect(await reloaded.getKey(created.id)).toMatchObject({
            routingMode: 'restricted',
            restrictedCredentialUuids: ['cred-r1', 'cred-r2'],
            fixedCredential: null,
            manualLock: true
        });
    });

    test('updates routing through the authenticated management API', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('API Routing', 1000);

        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/routing`,
            {
                routingMode: 'fixed',
                fixedCredential: {
                    providerType: 'openai-codex-oauth',
                    uuid: 'cred-api'
                },
                manualLock: true
            },
            token
        );

        expect(response.statusCode).toBe(200);
        expect(response.body).toMatchObject({
            success: true,
            persistencePending: false,
            data: {
                routingMode: 'fixed',
                fixedCredential: {
                    providerType: 'openai-codex-oauth',
                    credentialRef: expect.any(String)
                },
                manualLock: true
            }
        });
        expect(response.body.data).not.toHaveProperty('usageHistory');
    });

    test('does not return usage history from routing and concurrency mutations', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Large History', 1000);
        const stored = readStore();
        stored.keys[created.id].usageHistory = Object.fromEntries(Array.from({ length: 35 }, (_, index) => [
            `2026-07-${String(index + 1).padStart(2, '0')}`,
            {
                summary: { requestCount: 100 },
                providers: { 'openai-codex-oauth': { requestCount: 100, totalTokens: 1000 } },
                models: { 'gpt-5': { requestCount: 100, totalTokens: 1000 } },
                providerModels: { 'openai-codex-oauth': { 'gpt-5': { requestCount: 100, totalTokens: 1000 } } },
                accounts: { account: { summary: { requestCount: 100 }, models: { 'gpt-5': { requestCount: 100 } } } },
                hours: { '12': { summary: { requestCount: 100 }, models: { 'gpt-5': { requestCount: 100 } } } }
            }
        ]));
        writeStore(stored);

        const routeResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/routing`,
            { routingMode: 'pool', fixedCredential: null, manualLock: false },
            token
        );
        const concurrencyResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/edge-admission`,
            {
                edgeAdmissionConcurrencyLimit: 10,
                edgeAdmissionQueueLimit: 20,
                edgeAdmissionQueueTimeoutMs: 300000,
                edgeAdmissionMode: 'enforce',
                edgeAuthRpmLimit: 120
            },
            token
        );

        expect(routeResponse.body.data).not.toHaveProperty('usageHistory');
        expect(concurrencyResponse.body.data).not.toHaveProperty('usageHistory');
        expect(JSON.stringify(routeResponse.body).length).toBeLessThan(100_000);
        expect(JSON.stringify(concurrencyResponse.body).length).toBeLessThan(100_000);
        expect(concurrencyResponse.body.data.edgeAuthRpmLimit).toBe(120);
    });

    test('rejects an invalid edge RPM instead of silently reverting to the default threshold', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Invalid edge rpm', 1000);

        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/edge-admission`,
            { edgeAdmissionConcurrencyLimit: 5, edgeAdmissionQueueLimit: 10, edgeAdmissionQueueTimeoutMs: 300000, edgeAdmissionMode: 'enforce', edgeAuthRpmLimit: 1.5 },
            token
        );

        expect(response.statusCode).toBe(400);
        expect(response.body.success).toBe(false);
    });

    test('reads and toggles public IP access using the management overview key', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Public IP round trip', 1000);
        const route = apiRoutes.handlePotluckApiRoutes;
        const readOverviewKey = async () => {
            const response = await callPotluckRoute(route, 'GET', '/api/potluck/overview', undefined, token);
            expect(response.statusCode).toBe(200);
            return response.body.data.keys.find(key => key.name === created.name);
        };

        let key = await readOverviewKey();
        expect(key.allowAnyPublicIp).toBe(false);
        for (const allowAnyPublicIp of [true, false]) {
            const response = await callPotluckRoute(
                route, 'PUT', `/api/potluck/keys/${encodeURIComponent(key.id)}/ip-access`, { allowAnyPublicIp }, token
            );
            expect(response.statusCode).toBe(200);
            key = await readOverviewKey();
            expect(key.allowAnyPublicIp).toBe(allowAnyPublicIp);
        }
    });

    test('round-trips edge RPM through the overview used by the management UI', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Edge RPM round trip', 1000);

        const updateResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/edge-admission`,
            {
                edgeAdmissionConcurrencyLimit: 10,
                edgeAdmissionQueueLimit: 20,
                edgeAdmissionQueueTimeoutMs: 120000,
                edgeAdmissionMode: 'enforce',
                edgeAuthRpmLimit: 120
            },
            token
        );
        expect(updateResponse.body.data.edgeAuthRpmLimit).toBe(120);

        const overviewResponse = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            '/api/potluck/overview',
            undefined,
            token
        );
        expect(overviewResponse.statusCode).toBe(200);
        expect(overviewResponse.body.data.keys).toEqual(expect.arrayContaining([
            expect.objectContaining({
                id: expect.any(String),
                edgeAuthRpmLimit: 120
            })
        ]));
    });

    test.each([120000, 900000])('updates edge admission and caps queue timeout %s', async timeout => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Edge admission API', 1000);

        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/edge-admission`,
            {
                edgeAdmissionMode: 'enforce',
                edgeAdmissionConcurrencyLimit: 10,
                edgeAdmissionQueueLimit: 20,
                edgeAdmissionQueueTimeoutMs: timeout,
                edgeAuthRpmLimit: 120
            },
            token
        );

        expect(response.statusCode).toBe(200);
        expect(response.body).toMatchObject({
            success: true,
            data: {
                schedulingWeight:1,
                edgeAdmissionConcurrencyLimit: 10,
                edgeAdmissionQueueLimit: 20,
                edgeAdmissionQueueTimeoutMs: Math.min(300000, timeout),
                edgeAuthRpmLimit: 120
            }
        });
    });

    test('removes the legacy public concurrency management route', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Legacy route removed', 1000);
        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/concurrency`,
            { concurrencyLimit: 1, queueLimit: 1, queueTimeoutMs: 1000, concurrencyMode: 'enforce' },
            token
        );
        expect(response.statusCode).toBe(404);
    });

    test('persists Key routing without touching any credential-group store', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Standalone Routing', 1000);

        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'PUT',
            `/api/potluck/keys/${encodeURIComponent(created.id)}/routing`,
            { routingMode: 'pool', fixedCredential: null, manualLock: false },
            token
        );

        expect(response.statusCode).toBe(200);
        expect(readStore().keys[created.id]).toMatchObject({ routingMode: 'pool', fixedCredential: null });
        expect(fs.existsSync(path.join(tempDir, 'configs', 'codex-credential-groups.json'))).toBe(false);
    });

    test('returns a public fixed credential reference in the Key list for editor preselection', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const created = await keyManager.createKey('Fixed Editor', 1000);
        await keyManager.updateKeyRouting(created.id, {
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                uuid: 'cred-editor-selection'
            },
            manualLock: true
        });

        const response = await callPotluckRoute(
            apiRoutes.handlePotluckApiRoutes,
            'GET',
            '/api/potluck/keys',
            undefined,
            token
        );
        const serialized = JSON.stringify(response.body);

        expect(response.statusCode).toBe(200);
        expect(response.body.data.keys).toContainEqual(expect.objectContaining({
            keyRef: expect.stringMatching(/^sha256:[a-f0-9]{16}$/),
            id: expect.stringMatching(/^sha256:[a-f0-9]{16}$/),
            routingMode: 'fixed',
            fixedCredential: {
                providerType: 'openai-codex-oauth',
                credentialRef: expect.any(String)
            }
        }));
        expect(serialized).not.toContain('cred-editor-selection');
    });

    test('publishes a versioned full key config snapshot after every auth configuration mutation', async () => {
        const keyManager = await import('../src/plugins/api-potluck/key-manager.js');
        const publish = jest.fn();
        keyManager.setKeyStoreSyncPublisher(publish, { epoch: 'control-epoch-a' });
        const created = await keyManager.createKey('Sync Routing', 1000);

        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'potluck_key_config_sync',
            epoch: 'control-epoch-a',
            revision: 1,
            reason: 'key-created',
            records: [expect.objectContaining({
                keyId: created.id,
                name: 'Sync Routing',
                enabled: true,
                dailyLimit: 1000,
                routingMode: 'pool'
            })]
        }));

        await keyManager.updateKeyLimit(created.id, 2000);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 2,
            reason: 'key-limit-updated',
            records: [expect.objectContaining({ keyId: created.id, dailyLimit: 2000 })]
        }));

        await keyManager.updateKeyName(created.id, 'Renamed');
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 3,
            reason: 'key-name-updated',
            records: [expect.objectContaining({ keyId: created.id, name: 'Renamed' })]
        }));

        await keyManager.toggleKey(created.id);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 4,
            reason: 'key-enabled-updated',
            records: [expect.objectContaining({ keyId: created.id, enabled: false })]
        }));

        await keyManager.updateKeyRouting(created.id, {
            routingMode: 'pool'
        });
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 5,
            reason: 'key-routing-updated',
            records: [expect.objectContaining({ keyId: created.id, routingMode: 'pool' })]
        }));

        await keyManager.deleteKey(created.id);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 6,
            reason: 'key-deleted',
            records: []
        }));

        const recreated = await keyManager.createKey('Batch Config', 1000);
        await keyManager.applyDailyLimitToAllKeys(3000);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 8,
            reason: 'all-key-limits-updated',
            records: [expect.objectContaining({ keyId: recreated.id, dailyLimit: 3000 })]
        }));

        const regenerated = await keyManager.regenerateKey(recreated.id);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            revision: 9,
            reason: 'key-regenerated',
            records: [expect.objectContaining({ keyId: regenerated.newKey })]
        }));
        expect(publish.mock.calls.at(-1)[0].records).not.toEqual(
            expect.arrayContaining([expect.objectContaining({ keyId: recreated.id })])
        );
    });

    test('applies a full config snapshot atomically while preserving usage state', async () => {
        const keyManager = await import('../src/plugins/api-potluck/key-manager.js');
        const retained = await keyManager.createKey('Retained', 1000);
        const removed = await keyManager.createKey('Removed', 1000);
        await keyManager.incrementUsage(retained.id, 'gemini-antigravity', 'gemini-2.5-flash', {
            requestCount: 2,
            promptTokens: 100,
            completionTokens: 20,
            totalTokens: 120
        }, 'usage-before-sync');

        expect(keyManager.applyKeyStoreSyncEvent({
            type: 'potluck_key_config_sync',
            epoch: 'control-epoch-a',
            revision: 1,
            records: [{
                keyId: retained.id,
                name: 'Retained Updated',
                enabled: true,
                dailyLimit: 2500,
                routingMode: 'fixed',
                fixedCredential: { providerType: 'gemini-antigravity', uuid: 'credential-a' },
                manualLock: true
            }, {
                keyId: 'maki_new_from_control',
                name: 'New From Control',
                enabled: true,
                dailyLimit: 0,
                routingMode: 'pool',
                fixedCredential: null,
                manualLock: false
            }]
        })).toMatchObject({ applied: true, epoch: 'control-epoch-a', revision: 1, records: 2, removed: 1 });

        expect(await keyManager.validateKey(retained.id)).toMatchObject({
            valid: true,
            keyData: {
                name: 'Retained Updated',
                dailyLimit: 2500,
                todayUsage: 2,
                routingMode: 'fixed',
                fixedCredential: { providerType: 'gemini-antigravity', uuid: 'credential-a' },
                manualLock: true,
                configSyncEpoch: 'control-epoch-a',
                configSyncRevision: 1
            }
        });
        expect(await keyManager.getKey(retained.id)).toMatchObject({ todayUsage: 2, totalTokens: 120 });
        expect(await keyManager.validateKey('maki_new_from_control')).toMatchObject({ valid: true });
        expect(await keyManager.validateKey(removed.id)).toMatchObject({ valid: false, reason: 'not_found' });
    });

    test('rejects stale and malformed snapshots but accepts revision one from a new control epoch', async () => {
        const keyManager = await import('../src/plugins/api-potluck/key-manager.js');
        const created = await keyManager.createKey('Sync Epoch', 1000);
        const record = {
            keyId: created.id,
            name: 'Epoch A',
            enabled: true,
            dailyLimit: 1000,
            routingMode: 'pool',
            fixedCredential: null,
            manualLock: false
        };

        expect(keyManager.applyKeyStoreSyncEvent({
            type: 'potluck_key_config_sync', epoch: 'epoch-a', revision: 4, records: [record]
        })).toMatchObject({ applied: true, epoch: 'epoch-a', revision: 4 });
        expect(keyManager.applyKeyStoreSyncEvent({
            type: 'potluck_key_config_sync', epoch: 'epoch-a', revision: 3, records: [{ ...record, name: 'Stale' }]
        })).toMatchObject({ applied: false, stale: true, epoch: 'epoch-a', revision: 4 });
        expect(keyManager.applyKeyStoreSyncEvent({
            type: 'potluck_key_config_sync', epoch: 'epoch-b', revision: 1,
            records: [{ ...record, name: 'Epoch B' }, { keyId: 'invalid-record' }]
        })).toMatchObject({ applied: false, malformed: true, epoch: 'epoch-a', revision: 4 });
        expect((await keyManager.getKey(created.id)).name).toBe('Epoch A');
        expect(keyManager.applyKeyStoreSyncEvent({
            type: 'potluck_key_config_sync', epoch: 'epoch-b', revision: 1,
            records: [{ ...record, name: 'Epoch B' }]
        })).toMatchObject({ applied: true, epoch: 'epoch-b', revision: 1 });
        expect((await keyManager.validateKey(created.id)).keyData).toMatchObject({
            name: 'Epoch B', configSyncEpoch: 'epoch-b', configSyncRevision: 1
        });
    });

    test('makes a key created by a running control worker available in an already-loaded execution worker', async () => {
        const executionDir = path.join(tempDir, 'execution');
        fs.mkdirSync(path.join(executionDir, 'configs'), { recursive: true });
        fs.writeFileSync(path.join(executionDir, 'configs', 'api-potluck-keys.json'), JSON.stringify({ keys: {} }));

        const control = await import('../src/plugins/api-potluck/key-manager.js');
        const publish = jest.fn();
        control.setKeyStoreSyncPublisher(publish, { epoch: 'live-control' });
        const created = await control.createKey('Live Key', 0);
        const event = publish.mock.calls.at(-1)[0];

        jest.resetModules();
        process.chdir(executionDir);
        const execution = await import('../src/plugins/api-potluck/key-manager.js');
        expect(await execution.validateKey(created.id)).toMatchObject({ valid: false, reason: 'not_found' });

        expect(execution.applyKeyStoreSyncEvent(event)).toMatchObject({ applied: true, records: 1 });
        expect(await execution.validateKey(created.id)).toMatchObject({
            valid: true,
            keyData: { name: 'Live Key', configSyncEpoch: 'live-control', configSyncRevision: 1 }
        });
        process.chdir(tempDir);
    });

    test('publishes the latest full snapshot after a failed persistence attempt later succeeds', async () => {
        const keyManager = await import('../src/plugins/api-potluck/key-manager.js');
        const publish = jest.fn();
        keyManager.setKeyStoreSyncPublisher(publish, { epoch: 'retry-control' });
        mockAtomicWriteFile
            .mockRejectedValueOnce(new Error('temporary disk failure'))
            .mockImplementation(async (filePath, data, options) => fs.writeFileSync(filePath, data, options));

        const created = await keyManager.createKey('Retry Sync', 1000);
        expect(created.persistencePending).toBe(true);
        expect(publish).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(5000);

        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'potluck_key_config_sync',
            epoch: 'retry-control',
            reason: 'key-created',
            records: [expect.objectContaining({ keyId: created.id })]
        }));
    });

    test('never publishes a newer in-memory config before that exact config is persisted', async () => {
        const keyManager = await import('../src/plugins/api-potluck/key-manager.js');
        const publish = jest.fn();
        keyManager.setKeyStoreSyncPublisher(publish, { epoch: 'concurrent-control' });

        let releaseFirstWrite;
        let releaseSecondWrite;
        let firstWriteStarted;
        let secondWriteStarted;
        const firstStarted = new Promise(resolve => { firstWriteStarted = resolve; });
        const secondStarted = new Promise(resolve => { secondWriteStarted = resolve; });
        const firstGate = new Promise(resolve => { releaseFirstWrite = resolve; });
        const secondGate = new Promise(resolve => { releaseSecondWrite = resolve; });
        mockAtomicWriteFile
            .mockImplementationOnce(async (filePath, data, options) => {
                firstWriteStarted();
                await firstGate;
                fs.writeFileSync(filePath, data, options);
            })
            .mockImplementationOnce(async (filePath, data, options) => {
                secondWriteStarted();
                await secondGate;
                fs.writeFileSync(filePath, data, options);
            });

        const createPromise = keyManager.createKey('Persisted A', 1000);
        await firstStarted;
        const [keyId] = keyManager.getAllKeyIds();
        const renamePromise = keyManager.updateKeyName(keyId, 'In Memory B');

        releaseFirstWrite();
        const created = await createPromise;
        expect(created.id).toBe(keyId);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(publish.mock.calls[0][0].records).toEqual([
            expect.objectContaining({ keyId, name: 'Persisted A' })
        ]);

        await secondStarted;
        releaseSecondWrite();
        await renamePromise;
        expect(publish).toHaveBeenCalledTimes(2);
        expect(publish.mock.calls[1][0].records).toEqual([
            expect.objectContaining({ keyId, name: 'In Memory B' })
        ]);
    });

    test('saves a restricted credential set through public refs and converts back to legacy fixed', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        const providers = ['codex-a', 'codex-b', 'codex-c'];
        fs.writeFileSync(path.join(tempDir, 'configs', 'provider_pools.json'), JSON.stringify({
            'openai-codex-oauth': providers.map(uuid => ({ uuid, isHealthy: true, isDisabled: false }))
        }));
        const ref = uuid => `sha256:${crypto.createHash('sha256').update(`openai-codex-oauth:${uuid}`).digest('hex').slice(0, 16)}`;
        const created = await keyManager.createKey('Restricted Contract', 1000);
        const keyRef = `sha256:${crypto.createHash('sha256').update(created.id).digest('hex').slice(0, 16)}`;
        const routePath = `/api/potluck/keys/${encodeURIComponent(keyRef)}/routing`;

        const invalid = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'PUT', routePath, {
            routingMode: 'restricted', credentialRefs: [ref('codex-a'), ref('codex-a')]
        }, token);
        expect(invalid.statusCode).toBe(400);
        expect((await keyManager.getKey(created.id)).routingMode).not.toBe('restricted');
        await expect(keyManager.updateKeyRouting(created.id, {
            routingMode: 'restricted', restrictedCredentialUuids: ['codex-a']
        })).rejects.toMatchObject({ code: 'INVALID_KEY_ROUTING' });
        await expect(keyManager.updateKeyRouting(created.id, {
            routingMode: 'restricted',
            restrictedCredentialUuids: ['codex-a', 'codex-b', 'codex-c', 'codex-d', 'codex-e', 'codex-f']
        })).rejects.toMatchObject({ code: 'INVALID_KEY_ROUTING' });
        const unknown = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'PUT', routePath, {
            routingMode: 'restricted', credentialRefs: [ref('codex-a'), ref('missing')]
        }, token);
        expect(unknown.statusCode).toBe(400);
        expect((await keyManager.getKey(created.id)).routingMode).not.toBe('restricted');

        const restricted = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'PUT', routePath, {
            routingMode: 'restricted', credentialRefs: [ref('codex-a'), ref('codex-c')]
        }, token);
        expect(restricted.statusCode).toBe(200);
        expect(restricted.body.data).toMatchObject({
            routingMode: 'restricted', credentialRefs: [ref('codex-a'), ref('codex-c')]
        });
        expect(await keyManager.getKey(created.id)).toMatchObject({
            routingMode: 'restricted', restrictedCredentialUuids: ['codex-a', 'codex-c'],
            fixedCredential: null, manualLock: true
        });
        expect(await keyManager.validateKey(created.id)).toMatchObject({
            valid: true,
            keyData: { routingMode: 'restricted', restrictedCredentialUuids: ['codex-a', 'codex-c'] }
        });
        const detail = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'GET',
            `/api/potluck/keys/${encodeURIComponent(keyRef)}`, undefined, token);
        expect(detail.body.data.credentialRefs).toEqual([ref('codex-a'), ref('codex-c')]);
        expect(JSON.stringify(detail.body)).not.toContain('codex-a');
        expect(JSON.stringify(detail.body)).not.toContain(created.id);
        const removedGroupView = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'GET',
            '/api/potluck/credential-groups', undefined, token);
        expect(removedGroupView.statusCode).toBe(404);

        const single = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'PUT', routePath, {
            routingMode: 'fixed', fixedCredential: { credentialRef: ref('codex-a') }
        }, token);
        expect(single.statusCode).toBe(200);
        expect(await keyManager.getKey(created.id)).toMatchObject({
            routingMode: 'fixed', fixedCredential: { uuid: 'codex-a' },
            restrictedCredentialUuids: []
        });
    });

    test('keeps routing unchanged while restricted Key persistence is pending', async () => {
        const { keyManager, apiRoutes } = await loadPotluckModules();
        const token = writeAdminToken();
        fs.writeFileSync(path.join(tempDir, 'configs', 'provider_pools.json'), JSON.stringify({
            'openai-codex-oauth': ['codex-a', 'codex-b'].map(uuid => ({ uuid, isHealthy: true }))
        }));
        const ref = uuid => `sha256:${crypto.createHash('sha256').update(`openai-codex-oauth:${uuid}`).digest('hex').slice(0, 16)}`;
        const created = await keyManager.createKey('Pending Restricted Contract', 1000);
        const keyRef = `sha256:${crypto.createHash('sha256').update(created.id).digest('hex').slice(0, 16)}`;
        mockAtomicWriteFile.mockRejectedValueOnce(new Error('disk temporarily unavailable'));
        const response = await callPotluckRoute(apiRoutes.handlePotluckApiRoutes, 'PUT',
            `/api/potluck/keys/${encodeURIComponent(keyRef)}/routing`, {
                routingMode: 'restricted', credentialRefs: [ref('codex-a'), ref('codex-b')]
            }, token);
        expect(response.statusCode).toBe(503);
        expect(response.body.error.code).toBe('KEY_ROUTING_PERSISTENCE_PENDING');
        expect((await keyManager.getKey(created.id)).routingMode).toBe(created.routingMode);
        expect(fs.existsSync(path.join(tempDir, 'configs', 'codex-credential-groups.json'))).toBe(false);
    });

    test('preserves restricted members across the multi-worker Key config snapshot', async () => {
        const { keyManager } = await loadPotluckModules();
        const created = await keyManager.createKey('Worker Restricted Contract', 1000);
        const events = [];
        keyManager.setKeyStoreSyncPublisher(event => events.push(event), { epoch: 'control-restricted' });
        try {
            await keyManager.updateKeyRouting(created.id, {
                routingMode: 'restricted',
                restrictedCredentialUuids: ['codex-a', 'codex-b']
            });
            const event = events.at(-1);
            expect(event.records.find(record => record.keyId === created.id)).toMatchObject({
                routingMode: 'restricted', restrictedCredentialUuids: ['codex-a', 'codex-b']
            });
            const applied = keyManager.applyKeyStoreSyncEvent({
                ...event, epoch: 'execution-restricted', revision: 1
            });
            expect(applied.applied).toBe(true);
            expect(await keyManager.getKey(created.id)).toMatchObject({
                routingMode: 'restricted', restrictedCredentialUuids: ['codex-a', 'codex-b']
            });
        } finally {
            keyManager.setKeyStoreSyncPublisher(null);
        }
    });
});


test('key routing writes reject archived credentials and expose only safe archive binding labels', async () => {
    const { keyManager } = await loadPotluckModules();
    const created = await keyManager.createKey('Archive binding', 100);
    const routing = { routingMode: 'fixed', fixedCredential: { providerType: 'openai-codex-oauth', uuid: 'archive-a' } };
    await keyManager.updateKeyRouting(created.id, routing);
    const bindings = keyManager.getCredentialArchiveBindings('openai-codex-oauth');
    expect(bindings).toEqual([{ uuid: 'archive-a', keyLabel: 'Archive binding' }]);
    expect(JSON.stringify(bindings)).not.toContain(created.id);
    fs.writeFileSync(path.join(tempDir, 'configs', 'provider_pools.json'), JSON.stringify({
        'openai-codex-oauth': [{ uuid: 'archive-a', isArchived: true }]
    }));
    await expect(keyManager.updateKeyRouting(created.id, routing)).rejects.toMatchObject({ code: 'CREDENTIAL_ARCHIVED' });
    await expect(keyManager.createKey('Invalid binding', 100, { defaultRouting: routing })).rejects.toMatchObject({ code: 'CREDENTIAL_ARCHIVED' });
});


test('control migrates M1/M2/M3 atomically before configuration sync, execution never migrates files',async()=>{
    const previousRole=process.env.RUNTIME_WORKER_ROLE;
    const fixture={keys:{maki_migration_fixture:{id:'maki_migration_fixture',name:'migration',enabled:false,
        edgeAdmissionMode:'disabled',concurrencyMode:'enforce',edgeAdmissionConcurrencyLimit:3,concurrencyLimit:8,
        edgeAdmissionQueueTimeoutMs:300000,queueTimeoutMs:10000}}};
    try {
        writeStore(fixture);
        process.env.RUNTIME_WORKER_ROLE='execution';
        let manager=await import('../src/plugins/api-potluck/key-manager.js');
        await manager.listKeys();
        expect(readStore()).toEqual(fixture);
        expect(mockAtomicWriteFileSync).not.toHaveBeenCalled();
        jest.resetModules();process.env.RUNTIME_WORKER_ROLE='control';
        manager=await import('../src/plugins/api-potluck/key-manager.js');
        const published=jest.fn(event=>{
            expect(readStore().keys.maki_migration_fixture).toMatchObject({schedulingWeight:1,queueTimeoutMs:60000,concurrencyLimit:0});
            expect(fs.readdirSync(path.join(tempDir,'configs')).some(name=>name.includes('.pre-scheduling-'))).toBe(true);
        });
        manager.setKeyStoreSyncPublisher(published,{epoch:'migration-control'});
        await manager.listKeys();
        expect(mockAtomicWriteFileSync).toHaveBeenCalledTimes(1);
        expect(published).toHaveBeenCalledWith(expect.objectContaining({type:'potluck_key_config_sync',records:[expect.objectContaining({schedulingWeight:1,edgeAdmissionConcurrencyLimit:0,edgeAdmissionMode:'disabled'})]}));
        const migrated=readStore();
        // Baseline normalizeKeyData spreads unknown fields during an old-version rewrite.
        migrated.keys.maki_migration_fixture={...migrated.keys.maki_migration_fixture,queueTimeoutMs:300000,edgeAdmissionQueueTimeoutMs:300000};
        writeStore(migrated);jest.resetModules();
        manager=await import('../src/plugins/api-potluck/key-manager.js');
        await manager.listKeys();
        expect(readStore().keys.maki_migration_fixture.queueTimeoutMs).toBe(300000);
        expect(mockAtomicWriteFileSync).toHaveBeenCalledTimes(1);
    } finally {if(previousRole===undefined)delete process.env.RUNTIME_WORKER_ROLE;else process.env.RUNTIME_WORKER_ROLE=previousRole;}
});

test('scheduling weight round trips through management mutation, list, overview and Redis config records',async()=>{
    const {keyManager,apiRoutes}=await loadPotluckModules();
    const publish=jest.fn();keyManager.setKeyStoreSyncPublisher(publish,{epoch:'weight-control'});
    const created=await keyManager.createKey('weight-fixture',1000);
    const token=writeAdminToken();
    const response=await callPotluckRoute(apiRoutes.handlePotluckApiRoutes,'PUT',`/api/potluck/keys/${encodeURIComponent(created.id)}/edge-admission`,{
        schedulingWeight:10,edgeAdmissionConcurrencyLimit:0,edgeAdmissionQueueLimit:0,edgeAdmissionQueueTimeoutMs:60000
    },token);
    expect(response.statusCode).toBe(200);expect(response.body.data.schedulingWeight).toBe(10);
    const list=await callPotluckRoute(apiRoutes.handlePotluckApiRoutes,'GET','/api/potluck/keys',undefined,token);
    expect(list.body.data.keys[0].schedulingWeight).toBe(10);
    const overview=await callPotluckRoute(apiRoutes.handlePotluckApiRoutes,'GET','/api/potluck/overview',undefined,token);
    expect(overview.body.data.keys[0].schedulingWeight).toBe(10);
    expect(publish.mock.calls.at(-1)[0].records[0].schedulingWeight).toBe(10);
});
