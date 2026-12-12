import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RedisRespClient } from '../../src/runtime/redis-resp-client.js';
import { usageProjectionDigest as digest } from '../../src/runtime/usage-projection-migration.js';
import { strictFields, collectUsageSourceSnapshot, SOURCE_PATTERN } from '../../src/runtime/usage-source-scope.js';

export function sourceRouting(config) {
    strictFields(config, ['activeEpoch', 'nextEpoch', 'producerEpochs', 'recoveryEpochs'], 'offline producer configuration');
    for (const epoch of [config.activeEpoch, config.nextEpoch, ...(config.producerEpochs || []), ...(config.recoveryEpochs || [])]) {
        if (typeof epoch !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(epoch)) throw new Error('Invalid offline epoch configuration');
    }
    return { activeEpochHash: digest(config.activeEpoch), nextEpochHash: digest(config.nextEpoch),
        producerEpochHashes: config.producerEpochs.map(digest), recoveryEpochHashes: config.recoveryEpochs.map(digest), configHash: digest(config) };
}

/** One read-only snapshot per invocation; at least two must be collected after the offline fence. */
export async function collectCommand(argv, env = process.env) {
    const options = {};
    for (let i = 0; i < argv.length; i += 2) {
        if (!/^--(routing|baseline|out)$/.test(argv[i]) || !argv[i + 1] || options[argv[i].slice(2)]) throw new Error('Invalid collector arguments');
        options[argv[i].slice(2)] = argv[i + 1];
    }
    if (!options.routing || !options.baseline || !options.out || !env.REDIS_URL) throw new Error('--routing CONFIG --baseline HASH --out SNAPSHOT and REDIS_URL required');
    const routing = sourceRouting(JSON.parse(readFileSync(path.resolve(options.routing), 'utf8')));
    const url = new URL(env.REDIS_URL);
    if (!['redis:', 'rediss:'].includes(url.protocol)) throw new Error('Invalid Redis protocol');
    const redis = new RedisRespClient({ host: url.hostname, port: Number(url.port || 6379),
        password: url.password ? decodeURIComponent(url.password) : null, database: Number(url.pathname.slice(1) || 0), tls: url.protocol === 'rediss:' });
    try {
        const snapshot = await collectUsageSourceSnapshot(redis, { baselineHash: options.baseline, routing });
        const result = { version: 1, patternHash: digest(SOURCE_PATTERN), routing, snapshots: [snapshot] };
        writeFileSync(path.resolve(options.out), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        return { collected: true, streamCount: snapshot.streamCount, observedPending: snapshot.observedPending, collectorHash: digest(result) };
    } finally { await redis.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try { console.log(JSON.stringify(await collectCommand(process.argv.slice(2)))); }
    catch (error) { console.error(`${error.code || error.name}: source collection refused`); process.exitCode = 1; }
}
