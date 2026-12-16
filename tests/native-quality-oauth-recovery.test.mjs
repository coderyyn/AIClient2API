import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverQualityIdentities } from '../src/services/native-quality-transport.js';

test('OAuth recovery restores discovery only after fresh same-account usage and healthy runtime evidence', async () => {
    const originalCwd = process.cwd();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'native-quality-oauth-recovery-'));
    const type = 'openai-codex-oauth';
    const now = Date.now();
    const at = ms => new Date(ms).toISOString();
    const config = { uuid: 'synthetic-recovery', codexAccountId: 'synthetic-account', isHealthy: true };
    const manager = { providerStatus: { [type]: [{ config }] } };
    const identity = { id: 'synthetic-identity', accountHash: 'synthetic-account-hash', uuid: config.uuid,
        uuids: [config.uuid], subjectHash: 'synthetic-subject', generation: 'synthetic-generation',
        credentialHash: 'synthetic-credential-hash', segment: 'synthetic-segment',
        credentials: { account_id: config.codexAccountId } };
    let identityReads = 0;
    const readIdentity = async current => { identityReads++; return { ...identity, config: current }; };
    const fresh = () => ({ uuid: config.uuid, codexAccountId: config.codexAccountId,
        usageObservedAt: at(now - 1000), success: true, usage: { items: [
            { id: 'primary_window', percent: 10 }, { id: 'secondary_window', percent: 20 }
        ] } });
    let writes = 0;
    const write = entry => {
        const file = path.join(directory, 'configs', 'usage-cache.json');
        fs.writeFileSync(file, JSON.stringify({ timestamp: at(now - 1000), providers: { [type]: { instances: [entry] } } }));
        // Invalidate the real usage-cache reader even on coarse timestamp filesystems.
        const modified = new Date(now + ++writes * 2000);
        fs.utimesSync(file, modified, modified);
    };
    const expectSkipped = async reason => {
        const before = identityReads;
        const result = await discoverQualityIdentities(manager, readIdentity);
        assert.deepEqual(result.identities, []);
        assert.deepEqual(result.skipped, [{ uuid: config.uuid, reason }]);
        assert.deepEqual(result.failures, []);
        assert.equal(identityReads, before, 'rejected accounts must not read credentials');
    };
    const expectEligible = async () => {
        const result = await discoverQualityIdentities(manager, readIdentity);
        assert.equal(result.identities.length, 1);
        assert.equal(result.identities[0].id, identity.id, 'recovery keeps the same synthetic account identity');
        assert.deepEqual(result.skipped, []);
        assert.deepEqual(result.failures, []);
    };
    try {
        fs.mkdirSync(path.join(directory, 'configs'));
        process.chdir(directory);
        write(fresh());
        await expectEligible();

        Object.assign(config, { isHealthy: false, httpStatus: 401, lastErrorMessage: 'HTTP 401 unauthorized',
            lastErrorTime: at(now - 3000), lastSuccessTime: at(now - 4000) });
        write({ ...fresh(), httpStatus: 401, success: false, staleUsage: true, lastRefreshError: 'HTTP 401 unauthorized' });
        await expectSkipped('AUTH_REQUIRED');

        Object.assign(config, { isHealthy: true, lastSuccessTime: at(now - 2000) });
        await expectSkipped('AUTH_REQUIRED'); // Health recovery alone cannot clear a failed usage refresh.
        write({ ...fresh(), success: false, staleUsage: true, lastRefreshError: 'usage refresh timed out' });
        await expectSkipped('QUOTA_STALE');
        write(fresh());
        await expectEligible(); // The old provider 401 is older than proven healthy recovery.

        const cases = [
            ['AUTH_REQUIRED', { needsRefresh: true }, fresh()],
            ['AUTH_REQUIRED', { lastErrorTime: at(now - 500) }, fresh()],
            ['UNHEALTHY', { isHealthy: false }, fresh()],
            ['UNHEALTHY', {}, fresh(), new Set([`${type}/${config.uuid}`])],
            ['QUOTA_STALE', {}, { ...fresh(), usageObservedAt: at(now - 3600001) }],
            ['QUOTA_STALE', {}, { ...fresh(), staleUsage: true }],
            ['IDENTITY_DRIFT', {}, { ...fresh(), codexAccountId: 'synthetic-other-account' }],
            ['QUOTA_EXHAUSTED', {}, { ...fresh(), usage: { items: [
                { id: 'primary_window', percent: 100 }, { id: 'secondary_window', percent: 20 }
            ] } }],
            ['COOLDOWN', { codexRateLimitCooldown: { isCoolingDown: true } }, fresh()]
        ];
        const recovered = { ...config };
        for (const [reason, patch, entry, unproven] of cases) {
            Object.keys(config).forEach(key => delete config[key]);
            Object.assign(config, recovered, patch);
            manager.unprovenRuntimeProviders = unproven;
            write(entry);
            await expectSkipped(reason);
        }
        Object.keys(config).forEach(key => delete config[key]);
        Object.assign(config, recovered);
        manager.unprovenRuntimeProviders = undefined;
        write(fresh());
        await expectEligible();
    } finally {
        process.chdir(originalCwd);
        fs.rmSync(directory, { recursive: true });
    }
});
