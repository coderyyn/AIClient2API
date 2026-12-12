import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { initializeUsageProjectionCompatibility, usageProjectionDigest as digest } from '../src/runtime/usage-projection-migration.js';
const file = fileURLToPath(import.meta.url);
async function scenario(name, dir) {
    process.chdir(dir); fs.mkdirSync('configs');
    Object.assign(process.env, { USAGE_EVENT_DB_PATH: path.join(dir, 'usage.sqlite'),
        USAGE_PROJECTION_ENABLED: name === 'legacy' ? 'false' : 'true',
        USAGE_PROJECTION_PRODUCER_EPOCH: 'synthetic-create', RUNTIME_WORKER_ROLE: 'control' });
    const initial = new Database(process.env.USAGE_EVENT_DB_PATH);
    initializeUsageProjectionCompatibility(initial, { producerEpoch: 'synthetic-create', baselineHash: digest({}) }); initial.close();
    const pot = (await import('../src/plugins/api-potluck/index.js')).default;
    const keys = await import('../src/plugins/api-potluck/key-manager.js');
    const sql = await import('../src/plugins/api-potluck/usage-history-store.js');
    await pot.init({});
    const db = sql.getPotluckProjectionStore().db;
    if (name === 'sql-failure') {
        const before = fs.readFileSync('configs/api-potluck-keys.json', 'utf8');
        db.exec("CREATE TRIGGER synthetic_fail BEFORE INSERT ON potluck_counter_baselines BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
        await assert.rejects(keys.createKey('synthetic-fail'), /synthetic failure/);
        assert.equal(keys.listKeyOptions().length, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM potluck_usage_counters').get().n, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM potluck_counter_baselines').get().n, 0);
        await keys.flushPendingChanges(); assert.equal(fs.readFileSync('configs/api-potluck-keys.json', 'utf8'), before);
    } else {
        const key = await keys.createKey('synthetic-created');
        if (name === 'legacy') assert.equal(sql.loadPotluckCounters(key.id), null);
        else {
            assert.equal(sql.loadPotluckCounters(key.id).revision, 0);
            assert.equal(sql.loadPotluckCounters(key.id).counters.totalTokens, 0);
            assert.equal(db.prepare('SELECT producer_epoch FROM potluck_counter_baselines').get().producer_epoch, 'synthetic-create');
            const release = await keys.potluckMutationQueue.acquire();
            const created = keys.createKey('synthetic-queued');
            const flushed = keys.flushPendingChanges();
            await Promise.resolve(); assert.equal(keys.listKeyOptions().length, 1);
            const entries = [{ apiKey: key.id, eventId: 'synthetic-event', requestId: 'synthetic-request',
                timestamp: new Date().toISOString(), content: true, successful: true, pName: 'synthetic', mName: 'synthetic',
                usage: { promptTokens: 5, totalTokens: 5, requestCount: 1 }, context: {} }];
            sql.getPotluckProjectionStore().runProjectionWrite({
                buildDraft: () => keys.buildPotluckProjectionDraft(entries),
                applySql: keys.applyPotluckProjectionSql, publish: keys.publishPotluckProjection
            });
            release(); await Promise.all([created, flushed]); await keys.flushPendingChanges();
            assert.equal(sql.loadPotluckCounters(key.id).counters.totalTokens, 5);
            assert.equal(sql.loadPotluckCounters(key.id).revision, 1);
            assert.equal(JSON.parse(fs.readFileSync('configs/api-potluck-keys.json')).keys[key.id].totalTokens, 5);
            const rotated = await keys.regenerateKey(key.id);
            assert.equal(sql.loadPotluckCounters(rotated.newKey).counters.totalTokens, 5);
            assert.equal(sql.loadPotluckCounters(rotated.newKey).revision, 1);
            assert.equal(sql.loadUsageTotals(rotated.newKey).synthetic.totalTokens, 5);
            assert.equal(db.prepare('SELECT origin FROM potluck_counter_baselines WHERE origin=?').get('regenerated').origin, 'regenerated');
            await keys.resetAllTokenStats(); await keys.flushPendingChanges();
            assert.equal(sql.loadPotluckCounters(rotated.newKey).counters.totalTokens, 0);
            assert.equal(sql.loadPotluckWatermark(key.id, 'synthetic-request').totalTokens, 5);
            assert.equal(sql.hasAppliedUsageEvent('synthetic-event'), true);
        }
    }
    await pot.destroy(); sql.closeUsageHistoryStore();
}
if (process.argv[2] === 'scenario') await scenario(process.argv[3], process.argv[4]);
else for (const name of ['sql-failure', 'create-project-persist-rotate-reset', 'legacy']) test(`key baseline ${name}`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-baseline-'));
    try {
        const result = spawnSync(process.execPath, [file, 'scenario', name, dir], { encoding: 'utf8', timeout: 20000 });
        assert.equal(result.status, 0, result.stderr + result.stdout);
    } finally { fs.rmSync(dir, { recursive: true }); }
});
