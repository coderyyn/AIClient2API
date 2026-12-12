import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { usageProjectionDigest as digest, prepareUsageProjectionManifest, assertUsageProjectionCompatibility,
    assertUsageProjectionEvent } from '../src/runtime/usage-projection-migration.js';
import { collectUsageSourceSnapshot, sourceSnapshotHash, SOURCE_PATTERN } from '../src/runtime/usage-source-scope.js';
import { sourceRouting } from '../scripts/usage-projection/collect-sources.mjs';
import { migrationCommand } from '../scripts/usage-projection/prepare-migration.mjs';
import { usageProjectionChildEnvironment } from '../src/runtime/usage-projection-authority.js';
import { RuntimeHookStream } from '../src/runtime/runtime-hook-stream.js';
import { rollbackDrainEvidence } from '../scripts/usage-projection/export-rollback.mjs';

const rejected = error => error.code === 'USAGE_PROJECTION_MIGRATION_REQUIRED';
export function scopedFixture(baselineHash = digest('baseline')) {
    const routing = sourceRouting({ activeEpoch: 'synthetic-active', nextEpoch: 'synthetic-next', producerEpochs: ['synthetic-active'], recoveryEpochs: ['synthetic-active', 'synthetic-next'] });
    const source = (epoch, old) => {
        const result = { streamHash: digest(`aiclient2api:${epoch}:runtime-hooks`), groupHash: digest('control'), epochHash: digest(epoch),
            pending: old ? 2 : 0, lag: 0, entryCount: old ? 2 : 0,
            entries: old ? [1, 2].map(n => ({ entryIdHash: digest(`entry-${n}`), eventIdHash: digest(`event-${n}`), payloadHash: digest(`payload-${n}`),
                createdAt: '2026-01-01T00:00:00Z', streamAt: '2026-01-01T00:00:00Z', pending: true })) : [],
            consumers: old ? [{ consumerHash: digest('retired'), pending: 2, idleMs: 100 * 86400000 }] : [] };
        result.snapshotHash = sourceSnapshotHash(result); return result;
    };
    const old = source('synthetic-retired', true); const active = source('synthetic-active', false);
    const samples = [0, 1].map(second => ({ at: `2026-12-12T00:00:0${second}.000Z`, writerStopped: true, flushComplete: true, baselineHash,
        inFlight: 0, pendingProjections: 0, durablePending: 0, spooled: 0, unacked: 0, redisPending: 2,
        persistenceBacklog: 0, runtimeSpooled: 0, managedPending: 0, quarantinedPending: 2 }));
    const scope = { version: 1, patternHash: digest(SOURCE_PATTERN), routing, snapshots: samples.map(s => ({ at: s.at, baselineHash, scanComplete: true,
        streamCount: 2, sources: structuredClone([old, active]), observedPending: 2, managedPending: 0, quarantinedPending: 2 })) };
    const evidence = { version: 2, producerEpoch: 'synthetic-business-epoch', previousEpoch: 'synthetic-old-business', baselineHash,
        cutoff: '2026-12-12T00:00:02.000Z', sourceFence: { streamHash: digest('streams'), spoolHash: digest('spool'), bridgeHash: digest('bridge'),
            admissionStopped: true, oldProducersStopped: true, scope }, samples };
    const approval = { version: 1, kind: 'offline-source-quarantine-approval', baselineHash, collectorHash: digest(scope), routingHash: digest(routing),
        retentionMs: 45 * 86400000, approvedSources: [{ streamHash: old.streamHash, groupHash: old.groupHash, epochHash: old.epochHash,
            snapshotHash: old.snapshotHash, reason: 'unknown-accounting-beyond-retention' }],
        offlineFence: { allProducersStopped: true, recoveryRestrictedToRouting: true } };
    return { evidence, approval, authority: { approval, approvalHash: digest(approval) } };
}
function reapprove(f) {
    f.approval.collectorHash = digest(f.evidence.sourceFence.scope);
    f.approval.routingHash = digest(f.evidence.sourceFence.scope.routing);
    f.authority.approvalHash = digest(f.approval);
}

for (const epoch of ['synthetic-active', 'synthetic-next', 'another-retired']) {
    test(`quarantine binds approval to actual source epoch: ${epoch}`, () => {
        const f = scopedFixture();
        for (const snapshot of f.evidence.sourceFence.scope.snapshots) {
            const source = snapshot.sources[0];
            source.streamHash = digest(`aiclient2api:${epoch}:runtime-hooks`);
            source.epochHash = digest(epoch);
            source.snapshotHash = sourceSnapshotHash(source);
            // Keep a valid inventory without duplicate active streams.
            if (epoch === 'synthetic-active') {
                snapshot.sources = [source];
                snapshot.streamCount = 1;
            }
        }
        const actual = f.evidence.sourceFence.scope.snapshots[0].sources[0];
        f.approval.approvedSources[0].streamHash = actual.streamHash;
        f.approval.approvedSources[0].snapshotHash = actual.snapshotHash;
        // Re-sign internally inconsistent approval; its epoch still claims retired.
        reapprove(f);
        assert.throws(() => prepareUsageProjectionManifest(f.evidence, f.authority), rejected);
    });
}

test('v1 nonzero PEL and unknown quarantine never silently become zero', () => {
    const { evidence } = scopedFixture(); delete evidence.version; delete evidence.sourceFence.scope;
    for (const s of evidence.samples) { delete s.managedPending; delete s.quarantinedPending; }
    assert.throws(() => prepareUsageProjectionManifest(evidence), rejected);
    for (const s of evidence.samples) s.redisPending = 0;
    evidence.sourceFence.quarantinedSources = [];
    assert.throws(() => prepareUsageProjectionManifest(evidence), rejected);
});

test('v2 keeps observed historical pending, hashes and approval; client JSON alone is insufficient', () => {
    const f = scopedFixture();
    assert.throws(() => prepareUsageProjectionManifest(f.evidence), rejected);
    const manifest = prepareUsageProjectionManifest(f.evidence, f.authority);
    assert.equal(manifest.samples[0].redisPending, 2);
    assert.deepEqual(manifest.sourceFence.scope, f.evidence.sourceFence.scope);
    assert.equal(digest(manifest), digest(prepareUsageProjectionManifest(manifest, f.authority)));
    assert.ok(!JSON.stringify(manifest).includes('synthetic-retired'));
});

test('rollback evidence preserves scoped fields and cannot downgrade v2 or substitute quarantine', () => {
    const f = scopedFixture(); const manifest = prepareUsageProjectionManifest(f.evidence, f.authority);
    const compat = { producer_epoch: manifest.producerEpoch, manifest_json: JSON.stringify(manifest) };
    assert.deepEqual(rollbackDrainEvidence(manifest, compat, manifest.baselineHash, f.authority), manifest);
    assert.throws(() => rollbackDrainEvidence(manifest, compat, manifest.baselineHash), rejected);
    const v1 = structuredClone(f.evidence); v1.version = 1; delete v1.sourceFence.scope;
    for (const sample of v1.samples) { sample.redisPending = 0; delete sample.managedPending; delete sample.quarantinedPending; }
    assert.throws(() => rollbackDrainEvidence(v1, compat, manifest.baselineHash), /unchanged quarantine/);
    compat.manifest_json = JSON.stringify({ ...manifest, sourceApproval: { ...manifest.sourceApproval, approvedSources: [] } });
    assert.throws(() => rollbackDrainEvidence(manifest, compat, manifest.baselineHash, f.authority), /unchanged quarantine/);
});

test('v2 rejects current pending, total mismatch, active quarantine, overlap, tamper, missing entry, unknown fields and time reversal', () => {
    const mutations = [
        f => { f.evidence.samples[1].managedPending = 1; },
        f => { f.evidence.samples[1].redisPending = 0; },
        f => { f.evidence.sourceFence.scope.snapshots[0].quarantinedPending = 1; },
        f => { f.approval.approvedSources[0].epochHash = f.evidence.sourceFence.scope.routing.activeEpochHash; },
        f => { f.approval.approvedSources.push(f.approval.approvedSources[0]); },
        f => { f.evidence.sourceFence.scope.snapshots[0].sources[0].entries.pop(); },
        f => { f.evidence.sourceFence.scope.snapshots[0].sources[0].snapshotHash = digest('tamper'); },
        f => { f.evidence.sourceFence.scope.snapshots[0].sources[0].secret = 'never-accepted'; },
        f => { f.evidence.samples[1].at = f.evidence.samples[0].at; },
        f => { f.evidence.sourceFence.scope.snapshots[0].scanComplete = false; },
        f => { f.evidence.sourceFence.scope.snapshots[0].streamCount++; },
        f => { f.evidence.sourceFence.scope.snapshots[0].sources[0].consumers[0].idleMs = 8000; },
        f => { f.evidence.sourceFence.scope.snapshots[0].sources[0].entries[0].createdAt = f.evidence.cutoff; },
        f => { f.evidence.sourceFence.scope.routing.recoveryEpochHashes.push(f.approval.approvedSources[0].epochHash); },
        f => { f.approval.offlineFence.recoveryRestrictedToRouting = false; },
        f => { f.evidence.sourceFence.quarantinedSources = []; },
        f => { f.evidence.version = null; },
        f => {
            const duplicate = structuredClone(f.evidence.sourceFence.scope.snapshots[0].sources[0]);
            duplicate.epochHash = digest('different-epoch'); duplicate.snapshotHash = sourceSnapshotHash(duplicate);
            f.evidence.sourceFence.scope.snapshots[0].sources.push(duplicate);
        }
    ];
    for (const mutate of mutations) {
        const f = scopedFixture(); mutate(f); reapprove(f);
        assert.throws(() => prepareUsageProjectionManifest(f.evidence, f.authority), rejected);
    }
    const f = scopedFixture(); f.approval.offlineFence.extra = true;
    assert.throws(() => prepareUsageProjectionManifest(f.evidence, f.authority), rejected);
});

test('v2 offline prepare/import rereads identical quarantine and preserves cumulative baseline; retired deployment/event refuses', t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'scope-contract-'));
    const dbPath = path.join(dir, 'usage.sqlite'); const db = new Database(dbPath);
    t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
    const keys = path.join(dir, 'keys.json'); const proof = path.join(dir, 'evidence.json'); const output = path.join(dir, 'manifest.json'); const auth = path.join(dir, 'approval.json');
    writeFileSync(keys, JSON.stringify({ keys: { synthetic: { totalTokens: 17 } } }));
    const { baselineHash } = migrationCommand(['baseline', '--db', dbPath, '--keys', keys]);
    const f = scopedFixture(baselineHash);
    writeFileSync(proof, JSON.stringify(f.evidence)); writeFileSync(auth, JSON.stringify(f.approval));
    const extra = ['--approval', auth, '--approvalhash', f.authority.approvalHash];
    migrationCommand(['prepare', '--db', dbPath, '--keys', keys, '--evidence', proof, '--out', output, ...extra]);
    assert.throws(() => migrationCommand(['import', '--db', dbPath, '--keys', keys, '--manifest', output]), rejected);
    migrationCommand(['import', '--db', dbPath, '--keys', keys, '--manifest', output, ...extra]);
    const record = assertUsageProjectionCompatibility(db, f.evidence.producerEpoch);
    assert.deepEqual(record.manifest, JSON.parse(readFileSync(output, 'utf8')));
    assert.equal(JSON.parse(db.prepare('SELECT counters_json FROM potluck_usage_counters').get().counters_json).totalTokens, 17);
    const env = { USAGE_PROJECTION_ENABLED: 'true', USAGE_EVENT_DB_PATH: dbPath, RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-next' };
    assert.equal(usageProjectionChildEnvironment(env).USAGE_PROJECTION_PRODUCER_EPOCH, f.evidence.producerEpoch);
    assert.throws(() => usageProjectionChildEnvironment({ ...env, RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-retired' }), rejected);
    assert.throws(() => usageProjectionChildEnvironment({ ...env, RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-active' }), rejected);
    assert.throws(() => assertUsageProjectionEvent(db, { usageProducerEpoch: 'old', sourceWorkerId: 'old', createdAt: f.evidence.cutoff }, f.evidence.producerEpoch), rejected);
    const changed = structuredClone(f.evidence); changed.cutoff = '2026-12-12T00:00:03Z';
    writeFileSync(output, JSON.stringify(changed));
    assert.throws(() => migrationCommand(['import', '--db', dbPath, '--keys', keys, '--manifest', output, ...extra]), rejected);
});

test('collector exhausts SCAN cursor, rejects deleted PEL payload; runtime claim remains on one namespace', async () => {
    const f = scopedFixture(); const calls = [];
    const redis = { async command(parts) {
        calls.push(parts);
        if (parts[0] === 'SCAN') return parts[1] === '0' ? ['1', ['aiclient2api:synthetic-active:runtime-hooks']] : ['0', []];
        if (parts[0] === 'XRANGE') return [];
        if (parts[0] === 'XINFO' && parts[1] === 'GROUPS') return [['name', 'control', 'pending', 0, 'lag', 0]];
        if (parts[0] === 'XINFO') return [];
        if (parts[0] === 'XPENDING') return [];
        if (parts[0] === 'XGROUP') return 'OK';
        if (parts[0] === 'XAUTOCLAIM') return ['0-0', [], []];
        if (parts[0] === 'XREADGROUP') return null;
        throw new Error('Unexpected command');
    } };
    const snapshot = await collectUsageSourceSnapshot(redis, { at: f.evidence.samples[0].at, baselineHash: f.evidence.baselineHash, routing: f.evidence.sourceFence.scope.routing });
    assert.equal(snapshot.streamCount, 1); assert.equal(calls.filter(p => p[0] === 'SCAN').length, 2);
    calls.length = 0;
    const stream = new RuntimeHookStream({ redis, epoch: 'synthetic-next', workerId: 'scope-test' });
    await stream.readBatch({ blockMs: 0 }); await stream.readBatch({ blockMs: 0 });
    assert.ok(calls.some(p => p[0] === 'XAUTOCLAIM'));
    assert.ok(!calls.some(p => p[0] === 'SCAN'));
    for (const parts of calls.filter(p => ['XAUTOCLAIM', 'XGROUP'].includes(p[0]))) assert.ok(parts.includes('aiclient2api:synthetic-next:runtime-hooks'));
    const missing = { async command(p) {
        if (p[0] === 'SCAN') return ['0', ['aiclient2api:old:runtime-hooks']];
        if (p[0] === 'XRANGE') return [];
        if (p[0] === 'XINFO') return [['name', 'control', 'pending', 1, 'lag', 0]];
        return p[3] === '-' ? [['1-0', 'old', 100, 1]] : [];
    } };
    await assert.rejects(collectUsageSourceSnapshot(missing, { baselineHash: f.evidence.baselineHash, routing: f.evidence.sourceFence.scope.routing }), rejected);
});
