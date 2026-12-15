// Synthetic business-state probe. Docker lifecycle is deliberately external.
// Never uses REDIS_URL, application configuration, or an arbitrary host/port.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RedisRespClient } from '../../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../../src/runtime/redis-lease-coordinator.js';
import { EdgeAdmissionCoordinator } from '../../src/edge-auth/edge-admission.js';

export const PURPOSE = 'redis-aof-rehearsal';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function validateTarget(info, owner, name, imageId) {
    assert.match(owner, UUID, 'explicit drill UUID required');
    assert.ok(['volatile', 'persistent', 'restored'].some(suffix => name === `d-luna-${owner}-${suffix}`), 'not a drill container');
    assert.equal(info.Name, `/${name}`);
    assert.equal(info.Config?.Labels?.['com.aiclient.d-luna.owner'], owner);
    assert.equal(info.Config?.Labels?.['com.aiclient.d-luna.purpose'], PURPOSE);
    assert.equal(info.Image, imageId, 'must use the existing local Redis 7 image');
    assert.equal(info.State?.Running, true);
    assert.equal(info.HostConfig?.RestartPolicy?.Name, 'no');
    const ports = info.NetworkSettings?.Ports;
    assert.equal(Object.keys(ports || {}).length, 1, 'exactly one published Redis port');
    assert.equal(ports['6379/tcp']?.length, 1);
    assert.equal(ports['6379/tcp'][0].HostIp, '127.0.0.1');
    const port = Number(ports['6379/tcp'][0].HostPort);
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535);
    // Never permit a borrowed application volume, even if its name looks like a drill.
    const root = path.resolve(os.tmpdir(), `d-luna-${owner}`);
    const mounts = info.Mounts || [];
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].Type, 'bind');
    assert.equal(mounts[0].Destination, '/data');
    // Docker Desktop reports Windows bind paths with forward slashes.
    const source = path.resolve(mounts[0].Source.replaceAll('/', path.sep));
    const relative = path.relative(root, source);
    assert.ok(['volatile', 'persistent', 'restored'].includes(relative), 'data must belong to this temporary drill');
    return { port, root };
}

export function parseInfo(text) {
    return Object.fromEntries(String(text).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon), line.slice(colon + 1)];
    }));
}

const dockerJson = args => JSON.parse(execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 }));
const policy = { edgeAdmissionConcurrencyLimit: 1, edgeAdmissionQueueLimit: 1, edgeAdmissionQueueTimeoutMs: 1000 };
const dateKey = '20991215';
const fixtureKey = 'synthetic-d-luna-key';

export async function probe(mode, owner, name) {
    assert.ok(['seed', 'lost', 'enable-aof', 'ready', 'memory', 'recovered', 'settle', 'settled'].includes(mode), 'unknown probe mode');
    const info = dockerJson(['inspect', '--type', 'container', name])[0];
    const imageId = dockerJson(['image', 'inspect', 'redis:7-alpine'])[0].Id;
    const { port, root } = validateTarget(info, owner, name, imageId);
    const stateFile = path.join(root, 'state.json');
    const redis = new RedisRespClient({ host: '127.0.0.1', port });
    const coordination = new RedisLeaseCoordinator({ redis, epoch: `d-luna-${owner}`, providerRpmNamespace: `d-luna:${owner}:rpm` });
    const edge = new EdgeAdmissionCoordinator({ redis, namespace: `d-luna:${owner}:edge`, leaseTtlMs: 600000, claimGraceMs: 600000, redisTimeoutMs: 3000 });
    const expiredEdge = new EdgeAdmissionCoordinator({ redis, namespace: `d-luna:${owner}:expired-edge`, leaseTtlMs: 1000, redisTimeoutMs: 3000 });
    const output = { mode, owner, container: name, port };
    const quota = () => coordination.getPotluckDailyQuota(fixtureKey, dateKey);
    const reserve = requestId => coordination.reservePotluckDailyQuota(fixtureKey, 2, dateKey, requestId);
    try {
        assert.equal(await redis.command(['PING']), 'PONG');
        if (mode === 'seed') {
            assert.equal(await redis.command(['DBSIZE']), 0, 'seed requires a new empty drill database');
            const done = await reserve('synthetic-done');
            assert.equal(done.acquired, true);
            assert.equal((await coordination.settlePotluckDailyQuota(done.reservationId)).settled, true);
            const pending = await reserve('synthetic-pending');
            assert.equal(pending.acquired, true);
            assert.equal((await reserve('synthetic-denied')).acquired, false);
            const lease = await edge.tryAcquire('synthetic-key', policy, 'synthetic-active');
            assert.equal(lease.acquired, true);
            const expiredLease = await expiredEdge.tryAcquire('synthetic-key', policy, 'synthetic-expired');
            assert.equal(expiredLease.acquired, true);
            const state = { owner, done: done.reservationId, pending: pending.reservationId, edgeLeaseId: lease.leaseId, expiredLeaseId: expiredLease.leaseId };
            fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n', { flag: 'w' });
            assert.deepEqual(await quota(), { admitted: 1, reserved: 1 });
            output.keys = await redis.command(['DBSIZE']);
            output.quota = await quota();
        } else if (mode === 'enable-aof') {
            // Safe only because target ownership, bind mount and empty-instance
            // provenance are enforced above. Existing deployments use the runbook.
            assert.equal(await redis.command(['CONFIG', 'SET', 'appendfsync', 'everysec']), 'OK');
            assert.equal(await redis.command(['CONFIG', 'SET', 'appendonly', 'yes']), 'OK');
            output.requested = 'online AOF conversion; run ready separately';
        } else if (mode === 'memory') {
            const memory = parseInfo(await redis.command(['INFO', 'memory']));
            const persistence = parseInfo(await redis.command(['INFO', 'persistence']));
            // This is an opt-in cgroup-v2 local drill sample, not a production collector.
            const usageBytes = Number(execFileSync('docker', ['exec', name, 'cat', '/sys/fs/cgroup/memory.current'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
            assert.ok(Number.isFinite(usageBytes) && usageBytes >= 0);
            output.memorySample = { timestamp: new Date().toISOString(), provenance: 'local-drill', series: 'redis-cgroup-v2',
                container: { usageBytes, limitBytes: Number(info.HostConfig.Memory), oomKilled: info.State.OOMKilled, restartCount: info.RestartCount },
                redis: { usedMemoryBytes: Number(memory.used_memory), usedMemoryRssBytes: Number(memory.used_memory_rss), maxmemoryBytes: Number(memory.maxmemory),
                    memNotCountedForEvictBytes: Number(memory.mem_not_counted_for_evict), aofBufferBytes: Number(memory.mem_aof_buffer),
                    currentCowBytes: Number(persistence.current_cow_size), aofCurrentSizeBytes: Number(persistence.aof_current_size), aofBaseSizeBytes: Number(persistence.aof_base_size) } };
        } else if (mode === 'ready') {
            const config = Object.fromEntries((await redis.command(['CONFIG', 'GET', 'appendonly', 'appendfsync', 'dir', 'appenddirname', 'maxmemory-policy'])).reduce((pairs, value, i, all) => i % 2 ? pairs : [...pairs, [value, all[i + 1]]], []));
            assert.deepEqual(config, { appendonly: 'yes', appendfsync: 'everysec', dir: '/data', appenddirname: 'appendonlydir', 'maxmemory-policy': 'noeviction' });
            const persistence = parseInfo(await redis.command(['INFO', 'persistence']));
            assert.equal(persistence.aof_enabled, '1');
            assert.equal(persistence.aof_rewrite_in_progress, '0');
            assert.equal(persistence.aof_rewrite_scheduled, '0');
            assert.equal(persistence.aof_last_bgrewrite_status, 'ok');
            assert.equal(persistence.aof_last_write_status, 'ok');
            assert.equal(persistence.aof_pending_bio_fsync, '0');
            assert.ok(Number(persistence.aof_current_size) > 0);
            output.persistence = Object.fromEntries(['aof_enabled', 'aof_current_size', 'aof_last_bgrewrite_status', 'aof_last_write_status', 'aof_pending_bio_fsync'].map(key => [key, persistence[key]]));
        } else {
            const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            assert.equal(state.owner, owner);
            if (mode === 'lost') {
                assert.equal(await redis.command(['DBSIZE']), 0);
                assert.deepEqual(await quota(), { admitted: 0, reserved: 0 });
                assert.equal((await coordination.settlePotluckDailyQuota(state.pending)).status, 'missing');
                assert.equal(await edge.renew('synthetic-key', state.edgeLeaseId), false);
                const duplicate = await reserve('synthetic-done');
                assert.equal(duplicate.acquired, true);
                assert.equal(duplicate.idempotent, false, 'old dedupe was lost and same request is admitted again');
                output.observed = 'old quota, reservation, dedupe and lease state lost; duplicate re-admitted';
            } else {
                const settled = mode === 'settled';
                assert.deepEqual(await quota(), settled ? { admitted: 2, reserved: 0 } : { admitted: 1, reserved: 1 });
                const duplicate = await reserve('synthetic-pending');
                assert.equal(duplicate.idempotent, true);
                assert.equal(duplicate.reservationId, state.pending);
                const repeatedDone = await coordination.settlePotluckDailyQuota(state.done);
                assert.equal(repeatedDone.idempotent, true);
                assert.equal((await reserve('synthetic-denied')).acquired, false);
                if (!settled) {
                    const repeatedLease = await edge.tryAcquire('synthetic-key', policy, 'synthetic-active');
                    assert.equal(repeatedLease.leaseId, state.edgeLeaseId, 'restored request mapping must reference original lease');
                    assert.equal(await edge.renew('synthetic-key', state.edgeLeaseId), true);
                }
                // Wait by Redis time/TTL, not by the Windows host's wall clock.
                assert.equal(await redis.command(['EXISTS', `d-luna:${owner}:expired-edge:lease:${state.expiredLeaseId}`]), 0, 'call after the short lease expires');
                assert.equal(await expiredEdge.renew('synthetic-key', state.expiredLeaseId), false);
                const replacement = await expiredEdge.tryAcquire('synthetic-key', policy, 'synthetic-replacement');
                assert.equal(replacement.acquired, true);
                await replacement.release();
                if (mode === 'settle') {
                    const otherClients = Array.from({ length: 3 }, () => new RedisRespClient({ host: '127.0.0.1', port }));
                    let results;
                    try {
                        const workers = [coordination, ...otherClients.map(client => new RedisLeaseCoordinator({ redis: client, epoch: `d-luna-${owner}`, providerRpmNamespace: `d-luna:${owner}:rpm` }))];
                        results = await Promise.all(Array.from({ length: 8 }, (_, index) => workers[index % workers.length].settlePotluckDailyQuota(state.pending)));
                    } finally { await Promise.all(otherClients.map(client => client.close())); }
                    assert.equal(results.filter(item => item.settled).length, 1);
                    assert.equal(results.filter(item => item.idempotent).length, 7);
                    assert.equal((await coordination.releasePotluckDailyQuota(state.pending)).status, 'already-settled');
                    assert.deepEqual(await quota(), { admitted: 2, reserved: 0 });
                    await edge.release('synthetic-key', state.edgeLeaseId, 'synthetic-active');
                    output.concurrentSettlements = { effective: 1, idempotent: 7 };
                }
                if (settled) {
                    assert.equal((await coordination.settlePotluckDailyQuota(state.pending)).idempotent, true);
                    assert.equal((await coordination.releasePotluckDailyQuota(state.pending)).status, 'already-settled');
                    assert.deepEqual(await edge.status('synthetic-key'), { redis: true, active: 0, waiting: 0 });
                }
                output.quota = await quota();
                output.dedupePreserved = true;
                output.expiredLeaseRejected = true;
            }
        }
        return output;
    } finally {
        await redis.close();
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        assert.equal(process.argv.length, 5, 'usage: node scripts/ops/redis-aof-probe.mjs MODE OWNER_UUID CONTAINER');
        console.log(JSON.stringify(await probe(...process.argv.slice(2)), null, 2));
    } catch (error) {
        console.error(`Redis drill failed: ${error.message}`);
        process.exitCode = 1;
    }
}
