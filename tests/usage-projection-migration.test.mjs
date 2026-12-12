import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    usageProjectionDigest, usageCounterBaseline, prepareUsageProjectionManifest,
    initializeUsageProjectionCompatibility, assertUsageProjectionCompatibility,
    assertUsageProjectionEvent, markUsageProjectionExported, inspectUsageProjectionExport
} from '../src/runtime/usage-projection-migration.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { UsageEventStore } from '../src/runtime/usage-event-store.js';
import { migrationCommand } from '../scripts/usage-projection/prepare-migration.mjs';
import { usageProjectionChildEnvironment } from '../src/runtime/usage-projection-authority.js';

const digest = usageProjectionDigest({ synthetic: true });
const epoch = 'synthetic-new-epoch';
const cutoff = '2026-12-12T00:00:02.000Z';
function evidence() {
    return {
        producerEpoch: epoch, previousEpoch: 'synthetic-old-epoch', cutoff, baselineHash: digest,
        sourceFence: {
            streamHash: digest, spoolHash: digest, bridgeHash: digest,
            admissionStopped: true, oldProducersStopped: true
        },
        samples: [0, 1].map(second => ({
            at: `2026-12-12T00:00:0${second}.000Z`, writerStopped: true, flushComplete: true,
            baselineHash: digest, inFlight: 0, pendingProjections: 0, durablePending: 0,
            spooled: 0, unacked: 0, redisPending: 0, persistenceBacklog: 0, runtimeSpooled: 0
        }))
    };
}
function fixture(t) {
    const dir = mkdtempSync(path.join(tmpdir(), 'usage-migration-'));
    const file = path.join(dir, 'usage.sqlite');
    const db = new Database(file);
    t.after(() => { if (db.open) db.close(); rmSync(dir, { recursive: true }); });
    return { db, file };
}
const requiresMigration = error => error.code === 'USAGE_PROJECTION_MIGRATION_REQUIRED';

test('fresh initializes once; same epoch restart keeps manifest; changed epoch rejects', t => {
    const { db, file } = fixture(t);
    const row = initializeUsageProjectionCompatibility(db, { producerEpoch: epoch, baselineHash: digest });
    assert.equal(row.manifest.kind, 'fresh');
    const reopened = new Database(file);
    try {
        assert.equal(initializeUsageProjectionCompatibility(reopened, {
            producerEpoch: epoch, baselineHash: digest
        }).manifest_hash, row.manifest_hash);
        assert.throws(() => assertUsageProjectionCompatibility(reopened, 'another'), requiresMigration);
    } finally { reopened.close(); }
});

test('explicit fresh initialization generates one persisted epoch; missing env never regenerates it', t => {
    const { db, file } = fixture(t);
    const first = initializeUsageProjectionCompatibility(db, { baselineHash: digest });
    assert.match(first.producer_epoch, /^usage-[0-9a-f-]+$/);
    const second = initializeUsageProjectionCompatibility(db, { baselineHash: digest });
    assert.equal(second.producer_epoch, first.producer_epoch);
    assert.equal(usageProjectionChildEnvironment({ USAGE_PROJECTION_ENABLED: 'true', USAGE_EVENT_DB_PATH: file })
        .USAGE_PROJECTION_PRODUCER_EPOCH, first.producer_epoch);
});

test('existing SQL and JSON state require manifest before any schema mutation', t => {
    const { db } = fixture(t);
    db.exec('CREATE TABLE potluck_usage_history (key_ref TEXT, n INTEGER); INSERT INTO potluck_usage_history VALUES (\'synthetic\',3)');
    const before = db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all();
    assert.throws(() => initializeUsageProjectionCompatibility(db, {
        producerEpoch: epoch, baselineHash: digest
    }), requiresMigration);
    assert.deepEqual(db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), before);
    db.exec('DELETE FROM potluck_usage_history');
    assert.throws(() => initializeUsageProjectionCompatibility(db, {
        producerEpoch: epoch, baselineHash: digest, hasLegacyState: true
    }), requiresMigration);
});

test('every nonzero drain dimension, unstable flush and missing source fence reject', () => {
    for (const field of ['inFlight','pendingProjections','durablePending','spooled','unacked','redisPending','persistenceBacklog','runtimeSpooled']) {
        const input = evidence(); input.samples[1][field] = 1;
        assert.throws(() => prepareUsageProjectionManifest(input), requiresMigration);
    }
    for (const mutate of [
        input => { input.samples[1].baselineHash = '0'.repeat(64); },
        input => { input.samples[1].flushComplete = false; },
        input => { input.sourceFence.oldProducersStopped = false; },
        input => { input.samples[1].at = input.samples[0].at; },
        input => { input.samples = input.samples.slice(0, 1); }
    ]) {
        const input = evidence(); mutate(input);
        assert.throws(() => prepareUsageProjectionManifest(input), requiresMigration);
    }
});

test('durable pending overrides supplied drained evidence without changing schema', t => {
    const { db } = fixture(t);
    db.exec("CREATE TABLE runtime_usage_projections(status TEXT); INSERT INTO runtime_usage_projections VALUES ('pending')");
    assert.throws(() => initializeUsageProjectionCompatibility(db, {
        producerEpoch: epoch, baselineHash: digest, manifest: evidence(), hasLegacyState: true
    }), requiresMigration);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='usage_projection_compat'").get(), undefined);
});

test('existing cumulative baseline preserved; old, unidentified and pre-cutoff events stay rejected', t => {
    const { db } = fixture(t);
    db.exec("CREATE TABLE potluck_usage_history(key_ref TEXT, n INTEGER); INSERT INTO potluck_usage_history VALUES ('synthetic',3)");
    initializeUsageProjectionCompatibility(db, {
        producerEpoch: epoch, baselineHash: digest, manifest: evidence()
    });
    const event = { usageProducerEpoch: epoch, sourceWorkerId: 'synthetic-worker', createdAt: cutoff };
    assertUsageProjectionEvent(db, event, epoch);
    for (const update of [{ usageProducerEpoch: 'old' }, { usageProducerEpoch: null }, { createdAt: '2026-12-11T00:00:00Z' }, { sourceWorkerId: null }]) {
        assert.throws(() => assertUsageProjectionEvent(db, { ...event, ...update }, epoch), requiresMigration);
    }
    assert.equal(db.prepare('SELECT n FROM potluck_usage_history').get().n, 3);
});

test('exported rejects even dirty zero; old writes mark dirty and dropped triggers are detected', t => {
    const { db } = fixture(t);
    db.exec("CREATE TABLE potluck_usage_history(key_ref TEXT,n INTEGER); INSERT INTO potluck_usage_history VALUES ('synthetic',3)");
    initializeUsageProjectionCompatibility(db, { producerEpoch: epoch, baselineHash: digest, manifest: evidence() });
    markUsageProjectionExported(db, { producerEpoch: epoch, manifestHash: digest });
    assert.deepEqual(inspectUsageProjectionExport(db), {
        mode: 'exported', legacyWriteRevision: 0, schemaIntact: true, requiresExplicitImport: true
    });
    assert.throws(() => assertUsageProjectionCompatibility(db, epoch), requiresMigration);
    db.exec('UPDATE potluck_usage_history SET n=8');
    assert.equal(inspectUsageProjectionExport(db).legacyWriteRevision, 1);
    assert.throws(() => initializeUsageProjectionCompatibility(db, { producerEpoch: epoch, baselineHash: digest }), requiresMigration);
    assert.equal(db.prepare('SELECT n FROM potluck_usage_history').get().n, 8);
    db.exec('DROP TRIGGER usage_compat_potluck_usage_history_update');
    assert.equal(inspectUsageProjectionExport(db).schemaIntact, false);
});

test('manifest rejects unknown fields; baseline is whitelisted and canonical hash ignores object order', () => {
    const input = evidence(); input.secret = 'synthetic-secret'; input.samples[0].cookie = 'synthetic-cookie';
    assert.throws(() => prepareUsageProjectionManifest(input), requiresMigration);
    delete input.secret;
    assert.throws(() => prepareUsageProjectionManifest(input), requiresMigration);
    const baseline = usageCounterBaseline({ 'synthetic-key': { totalTokens: 3, name: 'synthetic-private', secret: 'synthetic-secret' } });
    assert.deepEqual(Object.values(baseline), [{ totalTokens: 3 }]);
    assert.ok(!JSON.stringify(baseline).includes('synthetic-key'));
    assert.equal(usageProjectionDigest({ a: 1, b: 2 }), usageProjectionDigest({ b: 2, a: 1 }));
});

test('real bridge durably stores producer epoch; absent epoch never upgrades old envelope identity', async () => {
    const previous = process.env.USAGE_PROJECTION_PRODUCER_EPOCH;
    const deployment = process.env.RUNTIME_DEPLOYMENT_EPOCH;
    const worker = process.env.RUNTIME_WORKER_ID;
    const events = [];
    const bridge = new RuntimeHookBridge({ durableTransport: {
        async publish(event) { events.push(event); return { acknowledged: true }; },
        async acknowledge() {}
    } });
    try {
        process.env.USAGE_PROJECTION_PRODUCER_EPOCH = epoch;
        process.env.RUNTIME_DEPLOYMENT_EPOCH = 'deployment-A';
        process.env.RUNTIME_WORKER_ID = 'synthetic-worker';
        await bridge.handle('onContentGenerated', { requestId: 'synthetic-request', usageProducerEpoch: 'forged' });
        assert.equal(events[0].usageProducerEpoch, epoch);
        process.env.RUNTIME_DEPLOYMENT_EPOCH = 'deployment-B';
        await bridge.handle('onContentGenerated', { requestId: 'synthetic-request-next-deployment' });
        assert.equal(events[1].usageProducerEpoch, epoch);
        delete process.env.USAGE_PROJECTION_PRODUCER_EPOCH;
        await bridge.handle('onContentGenerated', { requestId: 'synthetic-request-two' });
        assert.equal(events[2].usageProducerEpoch, null);
    } finally {
        if (previous === undefined) delete process.env.USAGE_PROJECTION_PRODUCER_EPOCH; else process.env.USAGE_PROJECTION_PRODUCER_EPOCH = previous;
        if (deployment === undefined) delete process.env.RUNTIME_DEPLOYMENT_EPOCH; else process.env.RUNTIME_DEPLOYMENT_EPOCH = deployment;
        if (worker === undefined) delete process.env.RUNTIME_WORKER_ID; else process.env.RUNTIME_WORKER_ID = worker;
    }
});

test('real ledger restart retains epoch identity; old events stay pending and unidentified', async t => {
    const { db, file } = fixture(t);
    db.close();
    let store = new UsageEventStore({ dbPath: file });
    try {
        await store.appendBatch([
            { eventId: 'synthetic-current', hookName: 'onContentGenerated', usageProducerEpoch: epoch, sourceWorkerId: 'synthetic-worker', createdAt: cutoff, args: [{}] },
            { eventId: 'synthetic-old', hookName: 'onContentGenerated', args: [{}] }
        ]);
        await store.close();
        store = new UsageEventStore({ dbPath: file });
        const items = await store.listPendingProjections();
        assert.equal(items.filter(item => item.eventId === 'synthetic-current').length, 3);
        for (const item of items) {
            if (item.eventId === 'synthetic-current') {
                assert.equal(item.usageProducerEpoch, epoch);
                assert.equal(item.sourceWorkerId, 'synthetic-worker');
                assert.equal(item.createdAt, cutoff);
            } else {
                assert.equal(item.usageProducerEpoch, null);
                assert.equal(item.createdAt, null);
            }
        }
        assert.equal((await store.snapshot()).pending, 2);
    } finally { await store.close(); }
});

test('offline prepare/import works on synthetic files and refuses changed cumulative baseline', t => {
    const { db, file } = fixture(t);
    const keys = path.join(path.dirname(file), 'synthetic-keys.json');
    const evidenceFile = path.join(path.dirname(file), 'synthetic-evidence.json');
    const output = path.join(path.dirname(file), 'synthetic-manifest.json');
    writeFileSync(keys, JSON.stringify({ keys: { 'synthetic-key': { totalTokens: 3 } } }));
    const { baselineHash } = migrationCommand(['baseline', '--db', file, '--keys', keys]);
    const input = evidence(); input.baselineHash = baselineHash;
    for (const sample of input.samples) sample.baselineHash = baselineHash;
    writeFileSync(evidenceFile, JSON.stringify(input));
    const prepared = migrationCommand(['prepare', '--db', file, '--keys', keys, '--evidence', evidenceFile, '--out', output]);
    assert.equal(prepared.prepared, true);
    assert.ok(!readFileSync(output, 'utf8').includes('synthetic-key'));
    writeFileSync(keys, JSON.stringify({ keys: { 'synthetic-key': { totalTokens: 8 } } }));
    assert.throws(() => migrationCommand(['import', '--db', file, '--keys', keys, '--manifest', output]), requiresMigration);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='usage_projection_compat'").get(), undefined);
    writeFileSync(keys, JSON.stringify({ keys: { 'synthetic-key': { totalTokens: 3 } } }));
    assert.equal(migrationCommand(['import', '--db', file, '--keys', keys, '--manifest', output]).imported, true);
    assert.equal(assertUsageProjectionCompatibility(db, epoch).manifest.baselineHash, baselineHash);
    assert.deepEqual(JSON.parse(db.prepare('SELECT counters_json FROM potluck_usage_counters').get().counters_json), {totalTokens:3});
    assert.deepEqual(db.prepare('SELECT producer_epoch,revision,origin FROM potluck_counter_baselines').get(),
        {producer_epoch:epoch,revision:0,origin:'manifest'});
    // Retrying import never patches a missing counter from later JSON.
    db.exec('DELETE FROM potluck_usage_counters');
    assert.equal(migrationCommand(['import', '--db', file, '--keys', keys, '--manifest', output]).imported, true);
    assert.equal(db.prepare('SELECT count(*) n FROM potluck_usage_counters').get().n,0);
});

test('master/worker authority survives deployment changes and refuses explicit mismatched epoch', t => {
    const { db, file } = fixture(t);
    initializeUsageProjectionCompatibility(db, { producerEpoch: epoch, baselineHash: digest });
    const env = { USAGE_PROJECTION_ENABLED: 'true', USAGE_EVENT_DB_PATH: file, RUNTIME_DEPLOYMENT_EPOCH: 'A' };
    const first = usageProjectionChildEnvironment(env);
    assert.equal(first.USAGE_PROJECTION_PRODUCER_EPOCH, epoch);
    assert.equal(env.USAGE_PROJECTION_PRODUCER_EPOCH, undefined);
    const second = usageProjectionChildEnvironment({ ...first, RUNTIME_DEPLOYMENT_EPOCH: 'B' });
    assert.equal(second.USAGE_PROJECTION_PRODUCER_EPOCH, epoch);
    assert.throws(() => usageProjectionChildEnvironment({ ...env, USAGE_PROJECTION_PRODUCER_EPOCH: 'wrong' }), requiresMigration);
    markUsageProjectionExported(db, { producerEpoch: epoch, manifestHash: digest });
    assert.throws(() => usageProjectionChildEnvironment(env), requiresMigration);
});
