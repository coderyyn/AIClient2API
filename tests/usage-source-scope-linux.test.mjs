import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { usageProjectionDigest as digest } from '../src/runtime/usage-projection-migration.js';
import { collectUsageSourceSnapshot, SOURCE_PATTERN } from '../src/runtime/usage-source-scope.js';
import { sourceRouting } from '../scripts/usage-projection/collect-sources.mjs';
import { migrationCommand } from '../scripts/usage-projection/prepare-migration.mjs';
import { usageProjectionChildEnvironment } from '../src/runtime/usage-projection-authority.js';
import { RuntimeHookStream } from '../src/runtime/runtime-hook-stream.js';

const file = fileURLToPath(import.meta.url);
async function child(stage, dir) {
    process.chdir(dir);
    Object.assign(process.env, { USAGE_EVENT_DB_PATH: path.join(dir, 'usage.sqlite'), RUNTIME_WORKER_ROLE: 'control',
        USAGE_PROJECTION_ENABLED: stage === 'old' ? 'false' : 'true', RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-scope-next', RUNTIME_MULTI_WORKER_ENABLED: 'false' });
    const src = stage === 'old' ? process.env.OLD_USAGE_SOURCE : path.resolve(path.dirname(file), '../src');
    if (stage !== 'old') Object.assign(process.env, usageProjectionChildEnvironment(process.env));
    const plugin = (await import(`${src}/plugins/api-potluck/index.js`)).default;
    const keys = await import(`${src}/plugins/api-potluck/key-manager.js`);
    await plugin.init({ API_POTLUCK_PERSIST_INTERVAL: 60000 });
    if (stage === 'old') {
        const key = await keys.createKey('synthetic-only', 0, { monthlyUsdLimit: 0 });
        await keys.incrementUsage(key.id, 'synthetic', 'synthetic', { promptTokens: 17, totalTokens: 17, requestCount: 1 }, 'synthetic-old-request');
        assert.equal((await keys.getKey(key.id)).totalTokens, 17);
    } else {
        const id = Object.keys(JSON.parse(fs.readFileSync('configs/api-potluck-keys.json')).keys)[0];
        const { PluginManager } = await import('../src/core/plugin-manager.js');
        const manager = new PluginManager(); plugin._enabled = true; manager.plugins.set(plugin.name, plugin);
        const event = { eventId: 'synthetic-scoped-new-event', hookName: 'onContentGenerated', usageProducerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH,
            sourceWorkerId: 'synthetic-new-worker', createdAt: JSON.parse(fs.readFileSync('manifest.json')).cutoff,
            args: [{ requestId: 'synthetic-new-request', potluckApiKey: id, toProvider: 'synthetic', model: 'synthetic',
                _runtimeUsage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 }, response: { httpStatus: 200 } }] };
        assert.equal((await keys.getKey(id)).totalTokens, stage === 'new' ? 17 : 20);
        const result = await manager.executeUsageProjectionBatch(plugin.name, [event]);
        assert.equal(result.failed.length, 0, result.error?.stack);
        assert.equal((await keys.getKey(id)).totalTokens, 20);
    }
    await plugin.destroy();
    console.log(JSON.stringify({ stage, tokens: stage === 'old' ? 17 : 20 }));
}

if (process.argv[2] === 'child') await child(process.argv[3], process.argv[4]);
else test('Linux f1 in-place no-backup takeover preserves real historical Redis entries and 17 -> 20 -> restart 20', {
    skip: process.platform !== 'linux' || !process.env.REDIS_URL || !process.env.OLD_USAGE_SOURCE, timeout: 100000
}, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-scope-linux-'));
    const url = new URL(process.env.REDIS_URL);
    const redis = new RedisRespClient({ host: url.hostname, port: Number(url.port || 6379) });
    const oldStream = 'aiclient2api:synthetic-scope-retired:runtime-hooks';
    const activeStream = 'aiclient2api:synthetic-scope-active:runtime-hooks';
    const run = stage => {
        const result = spawnSync(process.execPath, [file, 'child', stage, dir], { encoding: 'utf8', timeout: 20000 });
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return { stage, exit: result.status };
    };
    try {
        fs.mkdirSync(path.join(dir, 'configs'));
        const stages = [run('old')];
        for (const [n, time] of [Date.now() - 80 * 86400000, Date.now() - 79 * 86400000].entries()) {
            await redis.command(['XADD', oldStream, `${time}-0`, 'eventId', `synthetic-old-${n}`, 'payload', JSON.stringify({ eventId: `synthetic-old-${n}`, createdAt: new Date(time).toISOString() })]);
        }
        await redis.command(['XGROUP', 'CREATE', oldStream, 'control', '0']);
        await redis.command(['XREADGROUP', 'GROUP', 'control', 'synthetic-retired-consumer', 'STREAMS', oldStream, '>']);
        await redis.command(['XGROUP', 'CREATE', activeStream, 'control', '0', 'MKSTREAM']);
        await redis.command(['EXPIRE', oldStream, 200000]); // Synthetic fixture setup only, before the invariant snapshot.
        const before = { entryHash: digest(await redis.command(['XRANGE', oldStream, '-', '+'])), pending: (await redis.command(['XPENDING', oldStream, 'control']))[0],
            expireAt: await redis.command(['PEXPIRETIME', oldStream]) };
        // New consumer inactivity must be real, not forged by an evidence JSON field.
        await new Promise(resolve => setTimeout(resolve, 31000));
        const dbPath = path.join(dir, 'usage.sqlite'); const db = new Database(dbPath); db.close();
        const keys = path.join(dir, 'configs/api-potluck-keys.json');
        const { baselineHash } = migrationCommand(['baseline', '--db', dbPath, '--keys', keys]);
        const routing = sourceRouting({ activeEpoch: 'synthetic-scope-active', nextEpoch: 'synthetic-scope-next', producerEpochs: ['synthetic-scope-active'], recoveryEpochs: ['synthetic-scope-active', 'synthetic-scope-next'] });
        const snapshots = [await collectUsageSourceSnapshot(redis, { baselineHash, routing })];
        await new Promise(resolve => setTimeout(resolve, 10));
        snapshots.push(await collectUsageSourceSnapshot(redis, { baselineHash, routing }));
        const scope = { version: 1, patternHash: digest(SOURCE_PATTERN), routing, snapshots };
        const old = snapshots[0].sources.find(s => s.pending === 2);
        const approval = { version: 1, kind: 'offline-source-quarantine-approval', baselineHash, collectorHash: digest(scope), routingHash: digest(routing), retentionMs: 45 * 86400000,
            approvedSources: [{ streamHash: old.streamHash, groupHash: old.groupHash, epochHash: old.epochHash, snapshotHash: old.snapshotHash, reason: 'unknown-accounting-beyond-retention' }],
            offlineFence: { allProducersStopped: true, recoveryRestrictedToRouting: true } };
        const evidence = { version: 2, producerEpoch: 'synthetic-scope-business', previousEpoch: 'synthetic-scope-old-business', cutoff: new Date().toISOString(), baselineHash,
            sourceFence: { streamHash: digest('streams'), spoolHash: digest('empty-spool'), bridgeHash: digest('stopped-bridge'), admissionStopped: true, oldProducersStopped: true, scope },
            samples: snapshots.map(s => ({ at: s.at, baselineHash, writerStopped: true, flushComplete: true, inFlight: 0, pendingProjections: 0, durablePending: 0,
                spooled: 0, unacked: 0, redisPending: s.observedPending, managedPending: s.managedPending, quarantinedPending: s.quarantinedPending, persistenceBacklog: 0, runtimeSpooled: 0 })) };
        const proof = path.join(dir, 'evidence.json'); const auth = path.join(dir, 'approval.json'); const manifest = path.join(dir, 'manifest.json');
        fs.writeFileSync(proof, JSON.stringify(evidence)); fs.writeFileSync(auth, JSON.stringify(approval));
        const common = ['--db', dbPath, '--keys', keys, '--approval', auth, '--approvalhash', digest(approval)];
        migrationCommand(['prepare', ...common, '--evidence', proof, '--out', manifest]);
        migrationCommand(['import', ...common, '--manifest', manifest]);
        stages.push(run('new'), run('restart'));
        const trace = [];
        const tracked = { async command(parts, options) { trace.push(parts); return redis.command(parts, options); } };
        const stream = new RuntimeHookStream({ redis: tracked, epoch: 'synthetic-scope-next', workerId: 'synthetic-next-consumer' });
        await stream.readBatch({ blockMs: 1 }); await stream.readBatch({ blockMs: 1 });
        assert.ok(!trace.some(p => p.includes(oldStream) || p[0] === 'SCAN'));
        assert.equal((await stream.pendingSnapshot()).pending, 0);
        const after = { entryHash: digest(await redis.command(['XRANGE', oldStream, '-', '+'])), pending: (await redis.command(['XPENDING', oldStream, 'control']))[0],
            expireAt: await redis.command(['PEXPIRETIME', oldStream]) };
        assert.deepEqual(after, before);
        assert.ok(!fs.readdirSync(dir).some(n => /backup|before|export/.test(n)));
        console.log('SCOPE_LINUX_RESULT ' + JSON.stringify({ stages, before, after, managedPending: 0, quarantinedPending: 2, noBackup: true, externalAI: false }));
    } finally { await redis.close(); fs.rmSync(dir, { recursive: true }); }
});
