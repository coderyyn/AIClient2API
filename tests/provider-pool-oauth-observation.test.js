import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

const mockRequest = jest.fn();
const mockGetManager = jest.fn();
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('axios', () => ({
    __esModule: true,
    default: { request: (...args) => mockRequest(...args), create: jest.fn(() => ({ request: (...args) => mockRequest(...args) })) }
}));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => mockGetManager() }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/utils/tls-sidecar.js', () => ({
    getTLSSidecar: jest.fn(() => ({ isReady: () => false, wrapAxiosConfig: config => config }))
}));

import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { CodexApiServiceAdapter, serviceInstances } from '../src/providers/adapter.js';
import { UsageService } from '../src/services/usage-service.js';
import { admitProviderFile } from '../src/runtime/provider-runtime-admission.js';
import { rotateRuntimeState } from '../src/runtime/provider-runtime-state.js';
import requestContext from '../src/utils/context.js';
import '../src/converters/register-converters.js';

const TYPE = 'openai-codex-oauth';
const UUID = 'synthetic-observation';
const endpoints = ['usage', 'profiles/me', 'rate-limit-reset-credits'];
const unauthorized = () => Object.assign(new Error('synthetic unauthorized'), { response: { status: 401, data: { error: 'unauthorized' } } });
function credentials(version = 1, account = 'synthetic-account-a') {
    return { access_token: `synthetic-access-${version}`, refresh_token: `synthetic-refresh-${version}`,
        account_id: account, email: `${account}@example.invalid`, expired: `2099-01-0${version}T00:00:00.000Z`,
        last_refresh: `2026-12-0${version}T00:00:00.000Z` };
}

let directory, credentialPath, manager, adapter, usage, enqueue, originalEnv;
beforeEach(async () => {
    originalEnv = process.env.RUNTIME_MULTI_WORKER_ENABLED;
    process.env.RUNTIME_MULTI_WORKER_ENABLED = 'true';
    mockRequest.mockReset();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-observation-'));
    credentialPath = path.join(directory, 'synthetic.json');
    await fs.writeFile(credentialPath, JSON.stringify(credentials()));
    const poolsPath = path.join(directory, 'providers.json');
    await fs.writeFile(poolsPath, JSON.stringify({ [TYPE]: [{ uuid: UUID, isHealthy: true, usageCount: 0,
        errorCount: 0, CODEX_OAUTH_CREDS_FILE_PATH: credentialPath, MODEL_PROVIDER: TYPE,
        TLS_SIDECAR_ENABLED: false, checkModelName: 'gpt-6-luna' }] }));
    const admitted = await admitProviderFile({ file: poolsPath, role: 'control' });
    manager = new ProviderPoolManager(admitted.pools, { runtimeAdmission: admitted.proof, persistenceEnabled: false,
        logLevel: 'error', globalConfig: { PROVIDER_POOLS_FILE_PATH: poolsPath,
            SCHEDULED_HEALTH_CHECK: { enabled: true, interval: 1, providerTypes: [TYPE] } },
        serviceAdapterFactory: () => adapter });
    mockGetManager.mockReturnValue(manager);
    enqueue = jest.spyOn(manager, '_enqueueRefresh').mockImplementation((type, provider) => {
        manager.refreshingUuids.add(provider.uuid);
    });
    adapter = new CodexApiServiceAdapter(manager.captureProviderConfig(manager.providerStatus[TYPE][0].config));
    clearInterval(adapter.codexApiService.cleanupInterval);
    await adapter.codexApiService.initialize();
    serviceInstances[TYPE + UUID] = adapter;
    usage = new UsageService();
    mockRequest.mockResolvedValue({ data: { plan_type: 'plus' } });
});

afterEach(async () => {
    delete serviceInstances[TYPE + UUID];
    if (adapter) clearInterval(adapter.codexApiService.cleanupInterval);
    if (manager) {
        await manager.shutdownRefreshQueue();
        clearTimeout(manager.saveTimer);
        clearTimeout(manager.stateEventTimer);
    }
    jest.restoreAllMocks();
    mockGetManager.mockReset();
    if (originalEnv === undefined) delete process.env.RUNTIME_MULTI_WORKER_ENABLED;
    else process.env.RUNTIME_MULTI_WORKER_ENABLED = originalEnv;
    if (directory) await fs.rm(directory, { recursive: true });
});

async function replaceAccount() {
    await fs.writeFile(credentialPath, JSON.stringify(credentials(2, 'synthetic-account-b')));
    const next = structuredClone(manager.providerStatus[TYPE][0].config);
    next.codexAccountId = 'synthetic-account-b';
    rotateRuntimeState(next, { preserveScope: false });
    manager.providerStatus[TYPE][0].config = next;
    manager.providerPools[TYPE][0] = next;
}

describe('protected-runtime Codex OAuth observations without a request context', () => {
    test('current-generation usage 401 enqueues refresh exactly once across repeated observations', async () => {
        expect(manager.protectedRuntime).toBe(true);
        expect(requestContext.storage.getStore()).toBeUndefined();
        mockRequest.mockRejectedValue(unauthorized());
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(2);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(manager.providerStatus[TYPE][0].config.needsRefresh).toBe(true);
    });

    test('late usage 401 from a replaced generation cannot enqueue the new account', async () => {
        mockRequest.mockImplementationOnce(async () => { await replaceAccount(); throw unauthorized(); });
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(enqueue).not.toHaveBeenCalled();
        expect(manager.providerStatus[TYPE][0].config.needsRefresh).not.toBe(true);
        expect(adapter.codexApiService.accountId).toBe('synthetic-account-a');
    });

    test('a cached adapter from a prior account may not borrow the generation of its replacement', async () => {
        const other = path.join(directory, 'other-credential.json');
        await fs.writeFile(other, JSON.stringify(credentials(2, 'synthetic-account-b')));
        const next = structuredClone(manager.providerStatus[TYPE][0].config);
        next.CODEX_OAUTH_CREDS_FILE_PATH = other;
        rotateRuntimeState(next, { preserveScope: false });
        manager.providerStatus[TYPE][0].config = next;
        manager.providerPools[TYPE][0] = next;
        mockRequest.mockRejectedValue(unauthorized());
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(mockRequest).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
    });

    test('same-account update cannot replay a quota redemption POST', async () => {
        mockRequest.mockImplementationOnce(async () => {
            await fs.writeFile(credentialPath, JSON.stringify(credentials(2)));
            throw unauthorized();
        });
        await expect(adapter.codexApiService.resetUsageQuota()).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRequest.mock.calls[0][0].method).toBe('post');
        expect(enqueue).not.toHaveBeenCalled();
    });

    test.each(endpoints)('401 at %s retries once with newly persisted same-account credentials', async endpoint => {
        let failed = false;
        mockRequest.mockImplementation(async config => {
            if (config.url.endsWith('/' + endpoint) && !failed) {
                failed = true;
                await fs.writeFile(credentialPath, JSON.stringify(credentials(2)));
                throw unauthorized();
            }
            return { data: { plan_type: 'plus' } };
        });
        await expect(usage.getUsage(TYPE, UUID)).resolves.toMatchObject({ plan_type: 'plus' });
        const attempts = mockRequest.mock.calls.map(([config]) => config).filter(config => config.url.endsWith('/' + endpoint));
        expect(attempts).toHaveLength(2);
        expect(attempts.map(config => config.headers.authorization)).toEqual(['Bearer synthetic-access-1', 'Bearer synthetic-access-2']);
        expect(adapter.codexApiService.refreshToken).toBe('synthetic-refresh-2');
        expect(adapter.codexApiService.last_refresh).toBe(credentials(2).last_refresh);
        expect(adapter.codexApiService.expiresAt.toISOString()).toBe(credentials(2).expired);
        expect(enqueue).not.toHaveBeenCalled();
    });

    test.each([true, false])('second 401 stops, and only the current version can refresh (changed again: %s)', async changedAgain => {
        mockRequest.mockImplementation(async () => {
            if (changedAgain || mockRequest.mock.calls.length === 1) {
                await fs.writeFile(credentialPath, JSON.stringify(credentials(mockRequest.mock.calls.length + 1)));
            }
            throw unauthorized();
        });
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(2);
        expect(enqueue).toHaveBeenCalledTimes(changedAgain ? 0 : 1);
    });

    test('unchanged disk credentials do not cause a blind retry', async () => {
        mockRequest.mockRejectedValue(unauthorized());
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    test('after the scheduled account deadline a late 401 cannot start an extra query', async () => {
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
        mockRequest.mockImplementationOnce(async () => {
            await fs.writeFile(credentialPath, JSON.stringify(credentials(2)));
            clock.mockReturnValue(now + 20000);
            throw unauthorized();
        });
        await expect(requestContext.run({ usageAccountDeadline: now + 15000 }, () => usage.getUsage(TYPE, UUID)))
            .rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(enqueue).not.toHaveBeenCalled();
    });

    test.each(['different account', 'broken JSON'])('%s on disk cannot retry or refresh the wrong account', async kind => {
        mockRequest.mockImplementationOnce(async () => {
            await fs.writeFile(credentialPath, kind === 'broken JSON' ? '{broken' : JSON.stringify(credentials(2, 'synthetic-account-b')));
            throw unauthorized();
        });
        await expect(usage.getUsage(TYPE, UUID)).rejects.toMatchObject({ response: { status: 401 } });
        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(enqueue).not.toHaveBeenCalled();
        expect(adapter.codexApiService.accountId).toBe('synthetic-account-a');
        expect(adapter.codexApiService.accessToken).toBe('synthetic-access-1');
    });

    test('management health probe retries a 401 with the new credential at the HTTP boundary', async () => {
        const completed = { type: 'response.completed', response: { status: 'completed',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] } };
        mockRequest.mockImplementationOnce(async () => {
            await fs.writeFile(credentialPath, JSON.stringify(credentials(2)));
            throw unauthorized();
        }).mockResolvedValueOnce({ status: 200, data: 'data: ' + JSON.stringify(completed) + '\n\n' });
        const check = jest.spyOn(manager, '_checkProviderHealth');
        await manager.performHealthChecks();
        expect(check).toHaveBeenCalledTimes(1);
        expect(await check.mock.results[0].value).toMatchObject({ success: true });
        expect(mockRequest.mock.calls.map(([cfg]) => cfg.headers.authorization))
            .toEqual(['Bearer synthetic-access-1', 'Bearer synthetic-access-2']);
        expect(manager.providerStatus[TYPE][0].config.isHealthy).toBe(true);
        expect(manager.providerStatus[TYPE][0].config.errorCount).toBe(0);
        expect(enqueue).not.toHaveBeenCalled();
    });

    test('ordinary generation does not replay a 401 even if a newer credential just landed', async () => {
        mockRequest.mockImplementationOnce(async () => {
            await fs.writeFile(credentialPath, JSON.stringify(credentials(2)));
            throw unauthorized();
        });
        await requestContext.run({}, async () => {
            manager.captureProviderConfig(manager.providerStatus[TYPE][0].config, TYPE);
            await expect(adapter.generateContent('gpt-6-luna', { input: [] })).rejects.toMatchObject({ response: { status: 401 } });
        });
        expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    test('management health 401 without a disk update is not blindly retried', async () => {
        const generate = jest.spyOn(adapter, 'generateContent').mockRejectedValue(unauthorized());
        const result = await manager._checkProviderHealth(TYPE, manager.providerStatus[TYPE][0].config);
        expect(result.success).toBe(false);
        expect(generate).toHaveBeenCalledTimes(1);
    });

    test('a second superseded health 401 cannot be applied to the third credential', async () => {
        const generate = jest.spyOn(adapter, 'generateContent').mockImplementation(async () => {
            await fs.writeFile(credentialPath, JSON.stringify(credentials(generate.mock.calls.length + 1)));
            throw unauthorized();
        });
        await manager.performHealthChecks();
        expect(generate).toHaveBeenCalledTimes(2);
        expect(manager.providerStatus[TYPE][0].config).toMatchObject({ isHealthy: true, errorCount: 0 });
        expect(enqueue).not.toHaveBeenCalled();
    });

    test('a late failing health check cannot mark the replacement account unhealthy', async () => {
        const generate = jest.spyOn(adapter, 'generateContent').mockImplementation(async () => {
            await replaceAccount();
            throw unauthorized();
        });
        const check = jest.spyOn(manager, '_checkProviderHealth');
        await manager.performHealthChecks();
        expect(check).toHaveBeenCalledTimes(1);
        expect(generate).toHaveBeenCalledTimes(1);
        const current = manager.providerStatus[TYPE][0].config;
        expect(current.codexAccountId).toBe('synthetic-account-b');
        expect(current.isHealthy).toBe(true);
        expect(current.errorCount).toBe(0);
        expect(current.needsRefresh).not.toBe(true);
        expect(enqueue).not.toHaveBeenCalled();
    });
});
