import { afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(),
    invalidateServiceAdapter: jest.fn(),
    getRegisteredProviders: jest.fn(() => [])
}));

jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));

const TYPE = 'openai-codex-oauth';
const UUID = 'test-provider-uuid';
const directories = [];
const managers = [];

function createManager(config = {}, options = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-hot-synthetic-')); directories.push(directory);
    const manager = new ProviderPoolManager({
        [TYPE]: [{
            uuid: UUID,
            customName: 'Codex test',
            isHealthy: true,
            ...config
        }]
    }, {
        persistenceEnabled: true,
        saveDebounceTime: 60_000,
        globalConfig: { PROVIDER_POOLS_FILE_PATH: path.join(directory, 'pools.json') },
        ...options
    });
    managers.push(manager);
    if (manager.saveTimer) clearTimeout(manager.saveTimer);
    manager.saveTimer = null;
    manager.pendingSaves.clear();
    manager._debouncedSave = jest.fn();
    return manager;
}

describe('Codex identity request hot path', () => {
    afterEach(() => {
        for (const manager of managers.splice(0)) { clearTimeout(manager.saveTimer); clearTimeout(manager.stateEventTimer); }
        for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true });
        jest.restoreAllMocks();
    });
    test('1,000 matching observations do not schedule persistence or revisions', async () => {
        const manager = createManager({
            codexAccountKey: 'account-key',
            codexAccountId: 'account-id',
            codexEmail: 'masked@example.invalid'
        });
        const saveSpy = manager._debouncedSave;
        const revision = manager.providerConfigRevision;

        for (let i = 0; i < 1000; i++) {
            await manager.reconcileProviderIdentity(TYPE, UUID, {
                codexAccountKey: 'account-key',
                codexAccountId: 'account-id',
                codexEmail: 'masked@example.invalid'
            });
        }

        expect(saveSpy).not.toHaveBeenCalled();
        expect(manager.providerConfigRevision).toBe(revision);
    });

    test('concurrent first discovery applies one complete identity update', async () => {
        const configEvents = [];
        const manager = createManager({}, { configEventSink: event => configEvents.push(event) });
        const saveSpy = manager._debouncedSave;
        const identity = {
            codexAccountKey: 'new-account-key',
            codexAccountId: 'new-account-id',
            codexEmail: 'new@example.invalid'
        };

        const results = await Promise.all(Array.from({ length: 12 }, () =>
            manager.reconcileProviderIdentity(TYPE, UUID, identity)
        ));

        expect(results.filter(result => result.status === 'updated')).toHaveLength(1);
        expect(results.filter(result => result.status === 'unchanged')).toHaveLength(11);
        expect(saveSpy).toHaveBeenCalledTimes(1);
        expect(configEvents).toHaveLength(1);
        expect(manager.getProviderIdentity(TYPE, UUID)).toEqual(identity);
    });

    test('conflicting request observation never partially overwrites identity', async () => {
        const manager = createManager({
            codexAccountKey: 'stable-key',
            codexAccountId: 'stable-id',
            codexEmail: 'stable@example.invalid'
        });

        const result = await manager.reconcileProviderIdentity(TYPE, UUID, {
            codexAccountKey: 'other-key',
            codexAccountId: 'other-id',
            codexEmail: 'other@example.invalid'
        });

        expect(result.status).toBe('conflict');
        expect(manager.getProviderIdentity(TYPE, UUID)).toEqual({
            codexAccountKey: 'stable-key',
            codexAccountId: 'stable-id',
            codexEmail: 'stable@example.invalid'
        });
    });
});
