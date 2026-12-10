import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const root = process.cwd();
const moduleUrl = relative => pathToFileURL(path.join(root, relative)).href;

describe('Potluck scheduling migration under production security hardening', () => {
    test.each(['success', 'write-failure', 'backup-failure', 'execution', 'publish-failure'])('%s keeps the key store usable and respects durable configuration ordering', mode => {
        const temp = fs.mkdtempSync(path.join(root, 'configs', '.scheduling-hardening-'));
        fs.mkdirSync(path.join(temp, 'configs'));
        const script = `
            import assert from 'node:assert/strict';
            import fs from 'node:fs';
            import crypto from 'node:crypto';
            import { syncBuiltinESMExports } from 'node:module';
            const mode = ${JSON.stringify(mode)};
            const file = './configs/api-potluck-keys.json';
            const fixture = { keys: { maki_fixture: { id: 'maki_fixture', name: 'fixture', enabled: true, dailyLimit: 100,
                edgeAdmissionMode: 'disabled', edgeAdmissionConcurrencyLimit: 3, edgeAdmissionQueueTimeoutMs: 300000 } } };
            const original = JSON.stringify(fixture);
            fs.writeFileSync(file, original);
            process.env.RUNTIME_WORKER_ROLE = mode === 'execution' ? 'execution' : 'control';
            // Load the native binding before installing hooks, as the host does at bootstrap.
            const { default: Database } = await import(${JSON.stringify(moduleUrl('node_modules/better-sqlite3/lib/index.js'))});
            new Database(':memory:').close();
            if (mode === 'backup-failure') {
                const digest = crypto.createHash('sha256').update(original).digest('hex').slice(0,12);
                fs.mkdirSync(file + '.pre-scheduling-' + digest + '.bak');
            }
            if (mode === 'write-failure') {
                const rename = fs.renameSync;
                fs.renameSync = (source, target) => {
                    if (String(target).endsWith('api-potluck-keys.json')) throw new Error('injected migration write failure');
                    return rename(source, target);
                };
                syncBuiltinESMExports();
            }
            const manager = await import(${JSON.stringify(moduleUrl('src/plugins/api-potluck/key-manager.js'))});
            const executionManager = mode === 'success'
                ? await import(${JSON.stringify(moduleUrl('src/plugins/api-potluck/key-manager.js') + '?execution-fixture')}) : null;
            await import(${JSON.stringify(moduleUrl('src/core/security-hardening.js'))});
            if (executionManager) {
                process.env.RUNTIME_WORKER_ROLE = 'execution';
                assert.equal((await executionManager.listKeys())[0].edgeAdmissionConcurrencyLimit, 3);
                assert.deepEqual(JSON.parse(fs.readFileSync(file)), fixture);
                process.env.RUNTIME_WORKER_ROLE = 'control';
            }
            const events = [];
            manager.setKeyStoreSyncPublisher(event => {
                assert.equal(JSON.parse(fs.readFileSync(file)).keys.maki_fixture.schedulingWeight, 1);
                events.push(event);
                if (mode === 'publish-failure') throw new Error('injected publisher failure');
            }, {epoch: 'hardening-test'});
            const keys = await manager.listKeys();
            assert.equal(keys.length, 1, 'migration failure must never discard loaded keys');
            const disk = JSON.parse(fs.readFileSync(file));
            if (['success', 'publish-failure'].includes(mode)) {
                assert.equal(disk.keys.maki_fixture.schedulingWeight, 1);
                assert.equal(disk.keys.maki_fixture.edgeAdmissionConcurrencyLimit, 0);
                assert.equal(disk.keys.maki_fixture.edgeAdmissionQueueTimeoutMs, 60000);
                assert.equal(keys[0].edgeAdmissionConcurrencyLimit, 0);
                assert.equal(events.length, 1);
                assert.equal(events[0].records[0].schedulingWeight, 1);
                assert.equal(events[0].records[0].edgeAdmissionQueueTimeoutMs, 60000);
                const backup = fs.readdirSync('./configs').find(name => name.includes('.pre-scheduling-'));
                assert.equal(fs.readFileSync('./configs/' + backup, 'utf8'), original);
                if (executionManager) {
                    process.env.RUNTIME_WORKER_ROLE = 'execution';
                    assert.equal(executionManager.applyKeyStoreSyncEvent(events[0]).applied, true);
                    const executionKey = (await executionManager.listKeys())[0];
                    assert.equal(executionKey.schedulingWeight, 1);
                    assert.equal(executionKey.edgeAdmissionConcurrencyLimit, 0);
                    assert.equal(executionKey.edgeAdmissionQueueTimeoutMs, 60000);
                    assert.deepEqual(JSON.parse(fs.readFileSync(file)), disk);
                    const { loadPoliciesFromFile } = await import(${JSON.stringify(moduleUrl('src/edge-auth/edge-auth-service.js'))});
                    const policy = loadPoliciesFromFile(file).policies[0];
                    assert.equal(policy.edgeAdmissionConcurrencyLimit, 0);
                    assert.equal(policy.edgeAdmissionQueueTimeoutMs, 60000);
                    process.env.RUNTIME_WORKER_ROLE = 'control';
                    // Exercise the same async FileHandle writer used by periodic persistence.
                    const updated = await manager.updateKeyName('maki_fixture', 'persisted fixture');
                    assert.equal(updated.persistencePending, false);
                    assert.equal(JSON.parse(fs.readFileSync(file)).keys.maki_fixture.name, 'persisted fixture');
                }
            } else {
                assert.deepEqual(disk, fixture);
                assert.equal(keys[0].edgeAdmissionConcurrencyLimit, 3);
                assert.equal(keys[0].edgeAdmissionQueueTimeoutMs, 300000);
                assert.equal(events.length, 0);
            }
            const usage = await import(${JSON.stringify(moduleUrl('src/plugins/api-potluck/usage-history-store.js'))});
            usage.closeUsageHistoryStore();
            console.log('hardening-migration-ok');
        `;
        try {
            const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {cwd: temp, encoding: 'utf8', timeout: 20000});
            const output = `${result.stdout}\n${result.stderr}`;
            expect({status: result.status, output}).toEqual({status: 0, output: expect.stringContaining('hardening-migration-ok')});
            expect(output).not.toContain('Permission Denied');
            expect(output).not.toContain('Failed to load key store');
            if (['write-failure', 'backup-failure'].includes(mode)) expect(output).toContain('Scheduling migration failed');
        } finally {
            fs.rmSync(temp, {recursive: true});
        }
    });
});

