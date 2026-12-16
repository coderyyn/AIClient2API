import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import axios from 'axios';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { CodexApiServiceAdapter, GrokCliApiServiceAdapter } from '../src/providers/adapter.js';
import { getProviderPoolManager } from '../src/services/service-manager.js';
import { refreshCodexTokensWithRetry, refreshGrokCliTokensWithRetry } from '../src/auth/oauth-handlers.js';
import requestContext from '../src/utils/context.js';
import { rotateRuntimeState } from '../src/runtime/provider-runtime-state.js';
import { initializeAPIManagement } from '../src/services/api-manager.js';

jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: jest.fn() }));
jest.mock('open', () => jest.fn());
jest.mock('../src/utils/tls-sidecar.js', () => ({ getTLSSidecar: () => ({ isReady: () => false }) }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/auth/oauth-handlers.js', () => ({
    refreshCodexTokensWithRetry: jest.fn(), refreshGrokCliTokensWithRetry: jest.fn()
}));
jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
} }));

const codex = 'openai-codex-oauth';
const grok = 'grok-cli-oauth';
const uuid = 'test-worker';
let dir, file, workers;
const later = ms => new Date(Date.now() + ms).toISOString();
const tokens = (n = 1) => ({
    account_id: 'synthetic', sub: 'synthetic', email: 'synthetic@example.invalid',
    access_token: 'access-' + n, refresh_token: 'refresh-' + n,
    last_refresh: later((n - 4) * 10000), expired: later(n * 3600000)
});
async function replace(doc) {
    await writeFile(file + '.tmp', JSON.stringify(doc));
    await rename(file + '.tmp', file);
}
beforeEach(async () => {
    workers = [];
    dir = await mkdtemp(path.join(os.tmpdir(), 'oauth-sync-'));
    file = path.join(dir, 'fixture.json');
    await replace(tokens());
    jest.spyOn(axios, 'request').mockRejectedValue(new Error('unexpected HTTP'));
});
afterEach(async () => {
    for (const { manager, service } of workers) {
        await manager.shutdownRefreshQueue();
        service.stopCacheCleanup?.();
        clearTimeout(manager.saveTimer);
    }
    jest.restoreAllMocks();
    jest.resetAllMocks();
    await rm(dir, { recursive: true, force: true });
});

async function worker(type, overrides = {}, initialize = true) {
    const cfg = { uuid, MODEL_PROVIDER: type,
        [type === codex ? 'CODEX_OAUTH_CREDS_FILE_PATH' : 'GROK_CLI_OAUTH_CREDS_FILE_PATH']: file, ...overrides };
    const manager = new ProviderPoolManager({ [type]: [cfg] }, { logLevel: 'error' });
    manager.protectedRuntime = true;
    manager._debouncedSave = jest.fn();
    getProviderPoolManager.mockReturnValue(manager);
    const row = manager.providerStatus[type][0];
    const adapter = type === codex ? new CodexApiServiceAdapter(row.config) : new GrokCliApiServiceAdapter(row.config);
    const service = adapter.codexApiService || adapter.grokCliApiService;
    const exchange = type === codex ? refreshCodexTokensWithRetry : refreshGrokCliTokensWithRetry;
    manager.serviceAdapterFactory = () => adapter;
    const result = { manager, service, adapter, row, exchange };
    workers.push(result);
    if (initialize) await service.initialize();
    return result;
}

describe.each([codex, grok])('%s shared credential file', type => {
    test('cold start checks the configured identity before any send, adoption or exchange', async () => {
        const binding = type === codex ? { codexAccountId: 'other-account' } : { GROK_CLI_EMAIL: 'other@example.invalid' };
        const { adapter, service, exchange } = await worker(type, binding, false);
        await expect(adapter.getUsageLimits()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        await expect(adapter.forceRefreshToken()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(service.accessToken).toBeNull();
        expect(axios.request).not.toHaveBeenCalled();
        expect(exchange).not.toHaveBeenCalled();
    });

    test.each(['missing', 'broken'])('cold %s file can be restored without replacing the adapter', async failure => {
        if (failure === 'missing') await rm(file);
        else await writeFile(file, '{invalid');
        const { adapter, service } = await worker(type, {}, false);
        await expect(adapter.getUsageLimits()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(service.isInitialized).toBe(false);
        expect(axios.request).not.toHaveBeenCalled();
        await replace(tokens(2));
        axios.request.mockResolvedValue({ data: { subscriptions: [], config: {} } });
        await adapter.getUsageLimits();
        expect(service.accessToken).toBe('access-2');
    });

    test.each([{ access_token: 7 }, { access_token: '  ' }, { refresh_token: 9 }, { refresh_token: '  ' }])(
        'malformed token fields block both cold and warm use: %j', async invalid => {
            const { adapter } = await worker(type);
            await replace({ ...tokens(2), ...invalid });
            const cold = await worker(type, {}, false);
            for (const candidate of [adapter, cold.adapter]) {
                await expect(candidate.getUsageLimits()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
                await expect(candidate.forceRefreshToken()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
            }
            expect(axios.request).not.toHaveBeenCalled();
            expect(cold.exchange).not.toHaveBeenCalled();
        });

    test('a refresh-only import can be refreshed without sending an absent access token', async () => {
        const doc = tokens();
        delete doc.access_token;
        await replace(doc);
        const { manager, row, service, adapter, exchange } = await worker(type);
        const model = type === codex ? 'gpt-6-luna' : 'grok-4.5';
        await expect(adapter.generateContent(model, { input: [] })).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(axios.request).not.toHaveBeenCalled();
        exchange.mockResolvedValue(tokens(2));
        await manager._refreshNodeToken(type, row, true);
        expect(exchange).toHaveBeenCalledTimes(1);
        expect(service.accessToken).toBe('access-2');
        expect(axios.request).not.toHaveBeenCalled();
    });

    test.each(['generated', 'import name'])('a verified account can replace its %s with a real email', async value => {
        const email = value === 'generated' ? (type === codex ? 'codex-synthetic' : 'xai-synthetic') : value;
        await replace({ ...tokens(), email });
        const config = type === codex ? { codexAccountId: 'synthetic', codexEmail: email } : {};
        const first = await worker(type, config);
        const peer = await worker(type, config);
        getProviderPoolManager.mockReturnValue(first.manager);
        first.exchange.mockResolvedValue(tokens(2));
        await first.manager._refreshNodeToken(type, first.row, true);
        expect(JSON.parse(await readFile(file, 'utf8')).email).toBe(tokens().email);
        getProviderPoolManager.mockReturnValue(peer.manager);
        axios.request.mockResolvedValue({ data: { subscriptions: [], config: {} } });
        await peer.adapter.getUsageLimits();
        expect(peer.service.email).toBe(tokens().email);
        expect(first.exchange).toHaveBeenCalledTimes(1);
    });

    test('real mailboxes cannot silently change even when the stable account ID matches', async () => {
        const { adapter, exchange } = await worker(type);
        await replace({ ...tokens(2), email: 'other@example.invalid' });
        await expect(adapter.getUsageLimits()).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(axios.request).not.toHaveBeenCalled();
        expect(exchange).not.toHaveBeenCalled();
    });

    test.each(['current', 'replaced', 'shutdown'])('deferred usage 401 behind a heartbeat (%s)', async mode => {
        const { manager, row, adapter, exchange } = await worker(type);
        row.config.errorCount = 2;
        let release;
        const barrier = new Promise(resolve => { release = resolve; });
        const normal = adapter.refreshToken.bind(adapter);
        jest.spyOn(adapter, 'refreshToken').mockImplementation(async options => { await barrier; return normal(options); });
        exchange.mockResolvedValue(tokens(2));
        axios.request.mockRejectedValue(Object.assign(new Error('synthetic'), { response: { status: 401 } }));
        await initializeAPIManagement({ pooled: adapter })();
        try {
            expect(manager.refreshingUuids.has(uuid)).toBe(true);
            await expect(adapter.getUsageLimits()).rejects.toMatchObject({ response: { status: 401 } });
            if (mode === 'replaced') {
                const replacement = structuredClone(row.config);
                rotateRuntimeState(replacement, { preserveScope: false });
                row.config = replacement;
                manager.providerPools[type][0] = replacement;
            }
            if (mode === 'shutdown') manager.shutdownRefreshQueue();
        } finally { release(); }
        while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
        expect(exchange).toHaveBeenCalledTimes(mode === 'current' ? 1 : 0);
        expect(manager.deferredAuthRefreshes.size).toBe(0);
        expect(row.config.needsRefresh).toBe(false);
    });

    test('ordinary heartbeat no-op preserves health evidence', async () => {
        const { manager, row, exchange } = await worker(type);
        row.config.errorCount = 2;
        await manager._refreshNodeToken(type, row, false);
        expect(exchange).not.toHaveBeenCalled();
        expect(row.config.errorCount).toBe(2);
    });

    test.each([[1, 2], [2, 1], [1, 1]])('heartbeat coalesces versions %i then %i against the current file', async (first, last) => {
        await replace(tokens(2));
        const { manager, row, service, exchange } = await worker(type);
        exchange.mockResolvedValue(tokens(3));
        manager._enqueueRefreshImmediate(type, row, false);
        requestContext.run({}, () => {
            manager.captureProviderConfig(row.config, type);
            for (const n of [first, last]) service.triggerBackgroundRefresh('auth', 'access-' + n);
        });
        while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
        expect(exchange).toHaveBeenCalledTimes(first === 2 || last === 2 ? 1 : 0);
        expect(row.config.needsRefresh).toBe(false);
    });

    test.each(['before', 'after'])('auth failure %s the heartbeat loses its fence is retained', async when => {
        const { manager, row, service, exchange } = await worker(type);
        manager.coordination = {
            acquireRefreshFence: jest.fn().mockResolvedValueOnce(null).mockResolvedValue(7),
            validateRefreshFence: async () => true, releaseRefreshFence: async () => true
        };
        exchange.mockResolvedValue(tokens(2));
        const fail = () => requestContext.run({}, () => {
            manager.captureProviderConfig(row.config, type);
            service.triggerBackgroundRefresh('auth');
            service.triggerBackgroundRefresh('auth', 'obsolete');
        });
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            manager._enqueueRefreshImmediate(type, row, false);
            if (when === 'before') fail();
            await Promise.all(manager.activeRefreshTasks);
            if (when === 'after') fail();
            expect(row.config.needsRefresh).toBe(true);
            await jest.advanceTimersByTimeAsync(3500);
            while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
            expect(exchange).toHaveBeenCalledTimes(1);
            expect(row.config.needsRefresh).toBe(false);
        } finally { jest.useRealTimers(); }
    });

    test.each(['heartbeat', 'buffered heartbeat', 'state sync', 'peer rotation', 'replacement', 'manual', 'manual waiting', 'shutdown'])(
        'a fenced authentication job survives unrelated work, and retires when resolved: %s', async action => {
            await replace({ ...tokens(), last_refresh: later(-60000), expired: later(600000) });
            const { manager, adapter, row, service, exchange } = await worker(type, { CRON_NEAR_MINUTES: 60 });
            const acquire = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(9);
            manager.coordination = {
                acquireRefreshFence: acquire, validateRefreshFence: async () => true, releaseRefreshFence: async () => true
            };
            exchange.mockResolvedValue(tokens(3));
            const drain = async () => {
                while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
            };
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
            try {
                requestContext.run({}, () => {
                    manager.captureProviderConfig(row.config, type);
                    service.triggerBackgroundRefresh('auth');
                });
                await drain();
                expect(manager.refreshRetryTimers.size).toBe(1);
                if (action === 'heartbeat') await initializeAPIManagement({ pooled: adapter })();
                if (action === 'buffered heartbeat') manager._enqueueRefreshImmediate(type, row, false);
                if (action === 'state sync') row.config.needsRefresh = false;
                if (action === 'peer rotation') await replace(tokens(2));
                if (action === 'replacement') {
                    const replacement = structuredClone(row.config);
                    rotateRuntimeState(replacement, { preserveScope: false });
                    row.config = replacement;
                    manager.providerPools[type][0] = replacement;
                }
                if (action === 'manual') await manager.refreshNode(type, uuid, true);
                if (action === 'shutdown') await manager.shutdownRefreshQueue();
                if (action === 'manual waiting') {
                    let resume;
                    const blocked = new Promise(resolve => { resume = resolve; });
                    acquire.mockReturnValueOnce(blocked);
                    await manager.refreshNode(type, uuid, true);
                    await jest.advanceTimersByTimeAsync(3500);
                    resume(null);
                }
                await drain();
                if (action.includes('heartbeat')) expect(row.config.needsRefresh).toBe(true);
                await jest.advanceTimersByTimeAsync(3500);
                await drain();
                const superseded = ['peer rotation', 'replacement', 'shutdown'].includes(action);
                expect(exchange).toHaveBeenCalledTimes(superseded ? 0 : 1);
                expect(acquire).toHaveBeenCalledTimes(superseded ? 1 : action === 'manual waiting' ? 3 : 2);
                expect(manager.refreshRetryTimers.size).toBe(0);
                if (!['replacement', 'shutdown'].includes(action)) expect(row.config.needsRefresh).toBe(false);
            } finally { jest.useRealTimers(); }
        });

    test.each(['old buffer', 'already queued', 'same generation'])(
        'an older queue owner cannot consume a current authentication job (%s)', async state => {
            const { manager, row, service, exchange } = await worker(type);
            const current = row.config;
            const old = structuredClone(current);
            if (state !== 'same generation') rotateRuntimeState(old, { preserveScope: false });
            const other = { uuid: 'blocking', type, config: { ...current, uuid: 'blocking' } };
            manager.providerStatus[type].push(other);
            let unblock;
            const busy = new Promise(resolve => { unblock = resolve; });
            const run = manager._refreshNodeToken.bind(manager);
            manager._refreshNodeToken = (key, target, force) => target.uuid === other.uuid ? busy : run(key, target, force);
            manager.coordination = {
                acquireRefreshFence: jest.fn().mockResolvedValueOnce(null).mockResolvedValue(9),
                validateRefreshFence: async () => true, releaseRefreshFence: async () => true
            };
            manager.getHealthyCount = () => 5;
            exchange.mockResolvedValue(tokens(2));
            const rejectCurrent = () => requestContext.run({}, () => {
                manager.captureProviderConfig(current, type);
                service.triggerBackgroundRefresh('auth');
            });
            jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
            try {
                row.config = old;
                manager._enqueueRefresh(type, { ...row });
                if (state === 'already queued') {
                    manager._enqueueRefreshImmediate(type, other);
                    await jest.advanceTimersByTimeAsync(5000);
                    expect(manager.refreshingUuids.has(uuid)).toBe(true);
                    row.config = current;
                    rejectCurrent();
                    unblock();
                    while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
                    await jest.advanceTimersByTimeAsync(3100);
                } else {
                    await jest.advanceTimersByTimeAsync(2500);
                    row.config = current;
                    rejectCurrent();
                    await Promise.all(manager.activeRefreshTasks);
                    expect(manager.refreshRetryTimers.size).toBe(1);
                    manager._enqueueRefreshImmediate(type, other);
                    await jest.advanceTimersByTimeAsync(2500);
                    if (state === 'old buffer') expect(manager.refreshingUuids.has(uuid)).toBe(false);
                    current.needsRefresh = false;
                    await jest.advanceTimersByTimeAsync(600);
                    unblock();
                }
                while (manager.activeRefreshTasks.size) await Promise.all(manager.activeRefreshTasks);
                expect(exchange).toHaveBeenCalledTimes(1);
                expect(manager.refreshRetryTimers.size).toBe(0);
                expect(manager.deferredAuthRefreshes.size).toBe(0);
                expect(current.needsRefresh).toBe(false);
            } finally { unblock(); jest.useRealTimers(); }
        });

    test.each([true, false])('a superseded 401 never rotates a fresh token inside the early-refresh window (coordinated: %s)', async coordinated => {
        const { manager, row, service, exchange } = await worker(type, { CRON_NEAR_MINUTES: 60 });
        if (coordinated) manager.coordination = { acquireRefreshFence: jest.fn(async () => null) };
        const replacement = { ...tokens(2), expired: later(type === codex ? 600000 : 3600000) };
        await replace(replacement);
        exchange.mockResolvedValue(tokens(3));
        requestContext.run({}, () => {
            manager.captureProviderConfig(row.config, type);
            service.triggerBackgroundRefresh('auth');
        });
        await Promise.all(manager.activeRefreshTasks);
        expect(service.accessToken).toBe('access-2');
        expect(exchange).not.toHaveBeenCalled();
        expect(row.config.needsRefresh).toBe(false);
        if (coordinated) expect(manager.coordination.acquireRefreshFence).not.toHaveBeenCalled();
    });

    test('a successful 401 recovery does not immediately exchange the newly issued short-lived token', async () => {
        const { manager, adapter, row, service, exchange } = await worker(type, { CRON_NEAR_MINUTES: 60 });
        const ttl = (type === grok ? 60 : 20) * 60000;
        const replacement = { ...tokens(2), last_refresh: later(-10), expired: later(ttl - 10) };
        axios.request.mockImplementationOnce(async () => {
            await replace(replacement);
            throw Object.assign(new Error('synthetic 401'), { response: { status: 401 } });
        }).mockResolvedValue({ data: { subscriptions: [], config: {} } });
        exchange.mockResolvedValue(tokens(3));
        await adapter.getUsageLimits();
        await Promise.all(manager.activeRefreshTasks);
        expect(service.accessToken).toBe('access-2');
        expect(row.config.needsRefresh).toBe(false);
        await manager._refreshNodeToken(type, row, false);
        expect(exchange).not.toHaveBeenCalled();
        // The same token must still be eligible for proactive renewal later.
        jest.spyOn(Date, 'now').mockReturnValue(Date.parse(replacement.expired) - 60000);
        expect(service.isExpiryDateNear()).toBe(true);
    });

    test('four cached workers noticing expiry in sequence rotate only once', async () => {
        for (let n = 0; n < 4; n++) await worker(type);
        for (const { manager, service, row, exchange } of workers) {
            getProviderPoolManager.mockReturnValue(manager);
            exchange.mockResolvedValue(tokens(2));
            service.expiresAt = new Date(0);
            requestContext.run({}, () => {
                manager.captureProviderConfig(row.config, type);
                service.triggerBackgroundRefresh();
            });
            await Promise.all(manager.activeRefreshTasks);
            expect(row.config.needsRefresh).toBe(false);
            expect(service.accessToken).toBe('access-2');
        }
        expect(workers[0].exchange).toHaveBeenCalledTimes(1);
    });

    test('manual force refresh uses the current file even when the cache is older', async () => {
        const { manager, row, exchange, service } = await worker(type);
        await replace(tokens(2));
        exchange.mockResolvedValue(tokens(3));
        await manager._refreshNodeToken(type, row, true);
        expect(exchange.mock.calls.map(args => args[0])).toEqual(['refresh-2']);
        expect(service.accessToken).toBe('access-3');
    });

    test('fence losers adopt a peer rotation without a second lock contest or resetting health errors', async () => {
        const { manager, service, exchange, row } = await worker(type);
        manager.coordination = { acquireRefreshFence: jest.fn(async () => null) };
        row.config.errorCount = 2;
        const enqueue = jest.spyOn(manager, '_enqueueRefresh');
        requestContext.run({}, () => {
            manager.captureProviderConfig(row.config, type);
            service.triggerBackgroundRefresh('auth');
        });
        await Promise.all(manager.activeRefreshTasks);
        expect(row.config.needsRefresh).toBe(true);
        await replace(tokens(2));
        const target = enqueue.mock.calls[0][1];
        await manager._refreshNodeToken(type, target, true);
        expect(row.config).toMatchObject({ needsRefresh: false, errorCount: 2 });
        expect(service.accessToken).toBe('access-2');
        expect(manager.coordination.acquireRefreshFence).toHaveBeenCalledTimes(1);
        expect(exchange).not.toHaveBeenCalled();
    });

    test('a later disk rotation wins over a slow refresh response', async () => {
        const { manager, row, exchange, service } = await worker(type);
        exchange.mockImplementation(async () => {
            await replace(tokens(3));
            return tokens(2);
        });
        await expect(manager._refreshNodeToken(type, row, true)).rejects.toMatchObject({ code: 'STALE_REFRESH_FENCE' });
        expect(exchange).toHaveBeenCalledTimes(1);
        expect(JSON.parse(await readFile(file, 'utf8')).access_token).toBe('access-3');
        expect(service.accessToken).not.toBe('access-2');
        expect(row.config.errorCount).toBe(0);
    });

    test('timeout leaves the fence held until the exchange exits, without publishing a stale result', async () => {
        const { manager, row, service, exchange } = await worker(type);
        const release = jest.fn(async () => true);
        manager.coordination = {
            acquireRefreshFence: async () => 11, validateRefreshFence: async () => true, releaseRefreshFence: release
        };
        let resume;
        const started = new Promise(resolve => {
            exchange.mockImplementation(() => new Promise(done => { resume = done; resolve(); }));
        });
        manager._awaitRefreshWithTimeout = jest.fn(async () => { await started; throw new Error('synthetic timeout'); });
        await expect(manager._refreshNodeToken(type, row, true)).rejects.toThrow('synthetic timeout');
        try {
            expect(release).not.toHaveBeenCalled();
            await replace(tokens(3));
        } finally {
            resume(tokens(2));
            await manager.shutdownRefreshQueue();
        }
        expect(release).toHaveBeenCalledWith(type, uuid, 11);
        expect(JSON.parse(await readFile(file, 'utf8')).access_token).toBe('access-3');
        expect(service.accessToken).not.toBe('access-2');
    });

    test('a fence lost during exchange prevents both disk and memory publication', async () => {
        const { manager, row, service, exchange } = await worker(type);
        let valid = true;
        manager.coordination = {
            acquireRefreshFence: async () => 12, validateRefreshFence: async () => valid, releaseRefreshFence: async () => true
        };
        exchange.mockImplementation(async () => { valid = false; return tokens(2); });
        await expect(manager._refreshNodeToken(type, row, true)).rejects.toMatchObject({ code: 'STALE_REFRESH_FENCE' });
        expect(JSON.parse(await readFile(file, 'utf8')).access_token).toBe('access-1');
        expect(service.accessToken).toBe('access-1');
        expect(row.config.lastRefreshTime).toBeFalsy();
    });

    test('never exchanges a credential after an account substitution even if token fields match', async () => {
        const { manager, row, exchange } = await worker(type);
        await replace({ ...tokens(), account_id: 'other', sub: 'other', email: 'other@example.invalid' });
        exchange.mockResolvedValue(tokens(2));
        await expect(manager._refreshNodeToken(type, row, true)).rejects.toMatchObject({ code: 'OAUTH_CREDENTIAL_UNAVAILABLE' });
        expect(exchange).not.toHaveBeenCalled();
    });

    test('ordinary calls and usage prefer the current shared file before sending', async () => {
        const { service, adapter, exchange } = await worker(type);
        await replace(tokens(2));
        const outbound = jest.spyOn(service, 'prepareRequestBody').mockRejectedValue(new Error('stop before send'));
        const model = type === codex ? 'gpt-6-luna' : 'grok-4.5';
        await expect(adapter.generateContent(model, { input: [] })).rejects.toThrow('stop before send');
        expect(outbound).toHaveBeenCalledTimes(1);
        expect(service.accessToken).toBe('access-2');
        await replace(tokens(3));
        axios.request.mockResolvedValue({ data: { subscriptions: [], config: {} } });
        await adapter.getUsageLimits();
        expect(axios.request.mock.calls[0][0].headers.authorization).toBe('Bearer access-3');
        expect(exchange).not.toHaveBeenCalled();
    });

    test('expiry scan recognizes expired and heartbeat goes through the pool', async () => {
        const { manager, adapter, service, exchange } = await worker(type);
        manager._enqueueRefresh = jest.fn();
        await manager.checkAndRefreshExpiringNodes();
        expect(manager._enqueueRefresh).not.toHaveBeenCalled();
        service.expiresAt = new Date(0);
        await initializeAPIManagement({ synthetic: adapter })();
        expect(manager._enqueueRefresh).toHaveBeenCalledWith(type, expect.objectContaining({ uuid }));
        expect(exchange).not.toHaveBeenCalled();
    });
});

test('Grok usage retries only an actual 401 with a different current access token', async () => {
    const { adapter, manager } = await worker(grok);
    manager._enqueueRefresh = jest.fn();
    axios.request.mockImplementationOnce(async () => {
        await replace(tokens(2));
        throw Object.assign(new Error('synthetic'), { response: { status: 401 } });
    }).mockResolvedValue({ data: { subscriptions: [], config: {} } });
    await adapter.getUsageLimits();
    expect(axios.request.mock.calls.slice(0, 2).map(([cfg]) => cfg.headers.authorization))
        .toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(manager._enqueueRefresh).not.toHaveBeenCalled();
    axios.request.mockClear().mockImplementationOnce(async () => {
        await replace(tokens(3));
        throw Object.assign(new Error('synthetic'), { response: { status: 403 } });
    });
    await expect(adapter.getUsageLimits()).rejects.toMatchObject({ response: { status: 403 } });
    expect(axios.request).toHaveBeenCalledTimes(1);
});

test('the same UUID on two provider types retains separate authentication waiters', async () => {
    const a = await worker(codex);
    const b = await worker(grok);
    const manager = a.manager;
    getProviderPoolManager.mockReturnValue(manager);
    manager.providerStatus[grok] = [b.row];
    manager.providerPools[grok] = [b.row.config];
    manager.serviceAdapterFactory = config => config.MODEL_PROVIDER === codex ? a.adapter : b.adapter;
    manager.coordination = { acquireRefreshFence: jest.fn(async () => null) };
    for (const [type, target] of [[codex, a], [grok, b]]) {
        requestContext.run({}, () => {
            manager.captureProviderConfig(target.row.config, type);
            target.service.triggerBackgroundRefresh('auth');
        });
        await Promise.all(manager.activeRefreshTasks);
    }
    expect(manager.refreshRetryTimers.size).toBe(2);
    expect(manager.coordination.acquireRefreshFence).toHaveBeenCalledTimes(2);
});

test.each([null, '2099-09-18T12:37:00.000Z'])('a Codex refresh retains the existing subscription window (%s)', async until => {
    await replace({ ...tokens(), subscription_active_until: until });
    const { manager, row, service, exchange } = await worker(codex);
    exchange.mockResolvedValue(tokens(2));
    await manager._refreshNodeToken(codex, row, true);
    const window = { subscription_active_start: null, subscription_active_until: until };
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject(window);
    expect(service).toMatchObject(window);
});
