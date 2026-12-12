import { usageProjectionDigest as digest } from './usage-projection-migration.js';

const HASH = /^[a-f0-9]{64}$/;
export const SOURCE_PATTERN = 'aiclient2api:*:runtime-hooks';
const fail = reason => {
    const error = new Error(`Usage source scope refused: ${reason}`);
    error.code = 'USAGE_PROJECTION_MIGRATION_REQUIRED';
    throw error;
};
export function strictFields(value, allowed, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !allowed.includes(key))) fail(`unknown or invalid ${label} field`);
}
const hash = value => { if (!HASH.test(value || '')) fail('invalid source digest'); };
const count = value => { if (!Number.isSafeInteger(value) || value < 0) fail('unknown source count'); };
const date = value => { if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail('invalid source time'); };
const unique = values => new Set(values).size === values.length;
const identity = source => digest([source.streamHash, source.groupHash]);
export function sourceSnapshotHash(source) {
    return digest({ ...source, snapshotHash: undefined,
        consumers: source.consumers.map(({ consumerHash, pending }) => ({ consumerHash, pending })) });
}

/** The trust anchor is an independently reviewed CLI digest, never a field accepted from evidence. */
export function validateUsageSourceScope(scope, { approval, approvalHash }, input) {
    strictFields(scope, ['version', 'patternHash', 'routing', 'snapshots'], 'scope');
    strictFields(approval, ['version', 'kind', 'baselineHash', 'collectorHash', 'routingHash', 'retentionMs', 'approvedSources', 'offlineFence'], 'approval');
    hash(approvalHash);
    if (digest(approval) !== approvalHash || approval.version !== 1
        || approval.kind !== 'offline-source-quarantine-approval' || approval.baselineHash !== input.baselineHash
        || approval.collectorHash !== digest(scope) || approval.routingHash !== digest(scope.routing)) fail('offline approval anchor mismatch');
    strictFields(approval.offlineFence, ['allProducersStopped', 'recoveryRestrictedToRouting'], 'offline fence');
    if (approval.offlineFence.allProducersStopped !== true || approval.offlineFence.recoveryRestrictedToRouting !== true) fail('offline recovery fence missing');
    count(approval.retentionMs);
    if (approval.retentionMs < 45 * 86400000 || scope.version !== 1 || scope.patternHash !== digest(SOURCE_PATTERN)) fail('retention or SCAN scope invalid');
    const routing = scope.routing;
    strictFields(routing, ['activeEpochHash', 'nextEpochHash', 'producerEpochHashes', 'recoveryEpochHashes', 'configHash'], 'routing');
    for (const field of ['activeEpochHash', 'nextEpochHash', 'configHash']) hash(routing[field]);
    if (!Array.isArray(routing.producerEpochHashes) || !Array.isArray(routing.recoveryEpochHashes)
        || routing.activeEpochHash === routing.nextEpochHash
        || digest(routing.producerEpochHashes) !== digest([routing.activeEpochHash])
        || digest([...routing.recoveryEpochHashes].sort()) !== digest([routing.activeEpochHash, routing.nextEpochHash].sort())) fail('routing does not restrict active producers/recovery');
    if (!Array.isArray(approval.approvedSources) || !approval.approvedSources.length || !Array.isArray(scope.snapshots)
        || scope.snapshots.length !== input.samples.length) fail('source approval/samples missing');
    const approved = new Map();
    for (const source of approval.approvedSources) {
        strictFields(source, ['streamHash', 'groupHash', 'epochHash', 'snapshotHash', 'reason'], 'approved source');
        for (const field of ['streamHash', 'groupHash', 'epochHash', 'snapshotHash']) hash(source[field]);
        if (source.reason !== 'unknown-accounting-beyond-retention' || routing.recoveryEpochHashes.includes(source.epochHash)
            || approved.has(identity(source))) fail('active, duplicate or invalid quarantine');
        approved.set(identity(source), source);
    }
    let stableHash;
    let previousAt = -Infinity;
    for (const [index, snapshot] of scope.snapshots.entries()) {
        strictFields(snapshot, ['at', 'baselineHash', 'scanComplete', 'streamCount', 'sources', 'observedPending', 'managedPending', 'quarantinedPending'], 'snapshot');
        date(snapshot.at); count(snapshot.streamCount);
        if (snapshot.at !== input.samples[index].at || Date.parse(snapshot.at) <= previousAt
            || snapshot.baselineHash !== input.baselineHash || snapshot.scanComplete !== true || !Array.isArray(snapshot.sources)) fail('incomplete or unordered source scan');
        previousAt = Date.parse(snapshot.at);
        const seen = new Set(); const streams = new Map(); const found = new Set();
        let managed = 0; let quarantined = 0;
        for (const source of snapshot.sources) {
            strictFields(source, ['streamHash', 'groupHash', 'epochHash', 'pending', 'lag', 'entryCount', 'entries', 'consumers', 'snapshotHash'], 'source');
            for (const field of ['streamHash', 'groupHash', 'epochHash', 'snapshotHash']) hash(source[field]);
            for (const field of ['pending', 'lag', 'entryCount']) count(source[field]);
            const id = identity(source);
            if (seen.has(id) || !Array.isArray(source.entries) || !Array.isArray(source.consumers)
                || source.entryCount !== source.entries.length || source.snapshotHash !== sourceSnapshotHash(source)) fail('source count, duplicate or hash mismatch');
            if (streams.has(source.streamHash) && streams.get(source.streamHash) !== source.epochHash) fail('stream deployment identity mismatch');
            seen.add(id); streams.set(source.streamHash, source.epochHash);
            for (const consumer of source.consumers) {
                strictFields(consumer, ['consumerHash', 'pending', 'idleMs'], 'consumer');
                hash(consumer.consumerHash); count(consumer.pending); count(consumer.idleMs);
            }
            if (!unique(source.consumers.map(c => c.consumerHash))
                || source.consumers.reduce((sum, c) => sum + c.pending, 0) !== source.pending) fail('consumer pending mismatch');
            for (const entry of source.entries) {
                strictFields(entry, ['entryIdHash', 'eventIdHash', 'payloadHash', 'createdAt', 'streamAt', 'pending'], 'entry');
                for (const field of ['entryIdHash', 'eventIdHash', 'payloadHash']) hash(entry[field]);
                date(entry.createdAt); date(entry.streamAt);
                if (typeof entry.pending !== 'boolean') fail('entry pending unknown');
            }
            if (!unique(source.entries.map(e => e.entryIdHash))
                || source.entries.filter(e => e.pending).length !== source.pending) fail('missing PEL entry');
            const excluded = approved.get(id);
            if (excluded) {
                if (excluded.epochHash !== source.epochHash
                    || source.epochHash === routing.activeEpochHash || source.epochHash === routing.nextEpochHash
                    || routing.producerEpochHashes.includes(source.epochHash) || routing.recoveryEpochHashes.includes(source.epochHash)
                    || excluded.snapshotHash !== source.snapshotHash || !source.pending || source.lag !== 0
                    || source.consumers.some(c => c.idleMs < 30000)
                    || source.entries.some(e => Math.max(Date.parse(e.createdAt), Date.parse(e.streamAt)) >= Date.parse(input.cutoff) - approval.retentionMs)) fail('quarantine changed, recent or active');
                found.add(id); quarantined += source.pending;
            } else {
                if (source.epochHash !== routing.activeEpochHash && source.epochHash !== routing.nextEpochHash) {
                    // Fully empty historical groups are inventoried, never silently excluded with pending work.
                    if (source.pending || source.lag || source.entryCount) fail('unknown historical source has work');
                }
                if (source.pending || source.lag || source.entryCount) fail('managed source not drained');
                managed += source.pending;
            }
        }
        if (found.size !== approved.size || streams.size !== snapshot.streamCount) fail('source coverage mismatch');
        for (const field of ['observedPending', 'managedPending', 'quarantinedPending']) count(snapshot[field]);
        const sample = input.samples[index];
        if (snapshot.observedPending !== managed + quarantined || snapshot.managedPending !== managed
            || snapshot.quarantinedPending !== quarantined || sample.redisPending !== snapshot.observedPending
            || sample.managedPending !== managed || sample.quarantinedPending !== quarantined) fail('pending total mismatch');
        const currentHash = digest(snapshot.sources.map(s => [identity(s), s.snapshotHash]).sort());
        if (stableHash && stableHash !== currentHash) fail('source snapshots not stable');
        stableHash = currentHash;
    }
    return { scope, approval, approvalHash };
}

const fields = values => Object.fromEntries(Array.from({ length: values.length / 2 }, (_, i) => [values[i * 2], values[i * 2 + 1]]));

/** Only read commands. SCAN is exhausted; every matching stream/group/PEL and entry is inspected. */
export async function collectUsageSourceSnapshot(redis, { at = new Date().toISOString(), baselineHash, routing }) {
    hash(baselineHash); date(at);
    let cursor = '0'; const keys = new Set(); let pages = 0;
    do {
        const result = await redis.command(['SCAN', cursor, 'MATCH', SOURCE_PATTERN, 'COUNT', 500]);
        if (!Array.isArray(result) || !Array.isArray(result[1]) || ++pages > 10000) fail('SCAN incomplete');
        cursor = String(result[0]); for (const key of result[1]) keys.add(key);
    } while (cursor !== '0');
    const sources = [];
    for (const key of [...keys].sort()) {
        const epoch = key.slice('aiclient2api:'.length, -':runtime-hooks'.length);
        const entries = []; let start = '-';
        while (true) {
            const batch = await redis.command(['XRANGE', key, start, '+', 'COUNT', 500]);
            if (!batch.length) break;
            entries.push(...batch); if (entries.length > 100000) fail('entry scan budget exceeded');
            start = `(${batch.at(-1)[0]}`;
        }
        const groups = await redis.command(['XINFO', 'GROUPS', key]);
        if (!groups.length) fail('stream without known consumer group');
        for (const rawGroup of groups) {
            const group = fields(rawGroup); count(Number(group.pending)); count(Number(group.lag));
            if (group.lag === null || group.lag === undefined) fail('unknown group lag');
            const pel = []; let from = '-';
            while (true) {
                const batch = await redis.command(['XPENDING', key, group.name, from, '+', 500]);
                if (!batch.length) break;
                pel.push(...batch); if (pel.length > 100000) fail('PEL scan budget exceeded');
                from = `(${batch.at(-1)[0]}`;
            }
            const pendingIds = new Set(pel.map(p => p[0]));
            if (pel.length !== Number(group.pending) || pendingIds.size !== pel.length) fail('PEL changed during scan');
            const source = {
                streamHash: digest(key), groupHash: digest(group.name), epochHash: digest(epoch),
                pending: pel.length, lag: Number(group.lag), entryCount: entries.length,
                entries: entries.map(([id, raw]) => {
                    const value = fields(raw); let payload;
                    try { payload = JSON.parse(value.payload); } catch { fail('entry payload unavailable'); }
                    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
                        || !value.eventId || payload.eventId !== value.eventId) fail('entry identity unavailable');
                    date(payload.createdAt);
                    return { entryIdHash: digest(id), eventIdHash: digest(value.eventId), payloadHash: digest(raw),
                        createdAt: payload.createdAt, streamAt: new Date(Number(id.split('-')[0])).toISOString(), pending: pendingIds.has(id) };
                }),
                consumers: (await redis.command(['XINFO', 'CONSUMERS', key, group.name])).map(raw => {
                    const c = fields(raw); return { consumerHash: digest(c.name), pending: Number(c.pending), idleMs: Number(c.idle) };
                }).sort((a, b) => a.consumerHash.localeCompare(b.consumerHash))
            };
            if (source.entries.filter(e => e.pending).length !== pel.length) fail('PEL entry missing');
            source.snapshotHash = sourceSnapshotHash(source); sources.push(source);
        }
    }
    sources.sort((a, b) => identity(a).localeCompare(identity(b)));
    const observedPending = sources.reduce((n, s) => n + s.pending, 0);
    const managedPending = sources.filter(s => routing.recoveryEpochHashes.includes(s.epochHash)).reduce((n, s) => n + s.pending, 0);
    return { at, baselineHash, scanComplete: true, streamCount: keys.size, sources,
        observedPending, managedPending, quarantinedPending: observedPending - managedPending };
}
