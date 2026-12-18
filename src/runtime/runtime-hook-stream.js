import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { RedisRespClient } from './redis-resp-client.js';
import { usageProjectionChildEnvironment } from './usage-projection-authority.js';

const COMMIT_SCRIPT = `
local acknowledged = redis.call('XACK', KEYS[1], ARGV[2], ARGV[1])
if acknowledged > 0 then
    redis.call('XDEL', KEYS[1], ARGV[1])
end
return acknowledged
`;

const COMMIT_BATCH_SCRIPT = `
local committed = 0
for index = 2, #ARGV do
    local acknowledged = redis.call('XACK', KEYS[1], ARGV[1], ARGV[index])
    if acknowledged > 0 then
        redis.call('XDEL', KEYS[1], ARGV[index])
        committed = committed + acknowledged
    end
end
return { committed, #ARGV - 1 }
`;

function safeFileName(eventId) {
    return `${createHash('sha256').update(String(eventId)).digest('hex')}.json`;
}

function decodeSpoolRecord(raw) {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.wal === 1 && parsed.event && typeof parsed.event === 'object') {
        return {
            event: parsed.event,
            streamId: parsed.streamId || null,
            publishedAt: parsed.publishedAt || null
        };
    }
    return { event: parsed, streamId: null, publishedAt: null };
}

function encodeSpoolRecord(event, streamId = null, publishedAt = null) {
    return `${JSON.stringify({
        wal: 1,
        streamId,
        publishedAt,
        event
    })}\n`;
}

function fieldsToObject(fields = []) {
    const result = {};
    for (let index = 0; index < fields.length; index += 2) result[fields[index]] = fields[index + 1];
    return result;
}

const REDIS_MEMORY_SNAPSHOT_TTL_MS = 5000;
const REDIS_MEMORY_FORCE_TTL_MS = 1000;
const REPLAY_MAX_EVENTS = 128;
const REPLAY_MAX_BYTES = 1024 * 1024;

function isMissingConsumerGroup(error) {
    return /NOGROUP/i.test(error?.message || '');
}

function parseRedisInfo(value = '') {
    const result = {};
    for (const line of String(value || '').split(/\r?\n/)) {
        if (!line || line.startsWith('#')) continue;
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        result[line.slice(0, separator)] = line.slice(separator + 1);
    }
    return result;
}

export function decodeRuntimeHookStreamResponse(response) {
    const events = [];
    for (const stream of response || []) {
        for (const entry of stream?.[1] || []) {
            const streamId = entry?.[0];
            const fields = fieldsToObject(entry?.[1]);
            if (!streamId || !fields.payload) continue;
            try {
                const payload = JSON.parse(fields.payload);
                if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
                if (!fields.eventId || payload.eventId !== fields.eventId) continue;
                events.push({ ...payload, streamId });
            } catch {
                // Corrupt stream entries are left pending for diagnostics.
            }
        }
    }
    return events;
}

export class RuntimeHookStream {
    constructor({
        redis,
        blockingRedis = redis,
        createBlockingRedis = null,
        epoch = 'default',
        workerId = `worker-${process.pid}`,
        group = 'control',
        spoolDir = path.join(process.cwd(), 'configs', 'runtime-hook-spool', workerId),
        spoolMaxBytes = 256 * 1024 * 1024,
        publishedSpoolTtlMs = 60_000,
        retentionSeconds = 45 * 24 * 60 * 60,
        redisCommandTimeoutMs = 10000,
        pendingClaimIdleMs = 30_000
    } = {}) {
        if (!redis?.command) throw new TypeError('Redis executor with command() is required');
        if (!blockingRedis?.command) throw new TypeError('Blocking Redis executor with command() is required');
        this.redis = redis;
        this.blockingRedis = blockingRedis;
        this.createBlockingRedis = createBlockingRedis;
        this.workerId = workerId;
        this.group = group;
        this.streamKey = `aiclient2api:${epoch}:runtime-hooks`;
        this.processedKey = `${this.streamKey}:processed`;
        this.spoolDir = spoolDir;
        this.spoolMaxBytes = Math.max(1, Number(spoolMaxBytes) || 1);
        this.publishedSpoolTtlMs = Math.max(1, Number(publishedSpoolTtlMs) || 60_000);
        this.spoolFull = false;
        this.retentionSeconds = retentionSeconds;
        this.redisCommandTimeoutMs = redisCommandTimeoutMs;
        this.pendingClaimIdleMs = pendingClaimIdleMs;
        this.claimCursor = '0-0';
        this.inFlightStreamIds = new Set();
        this.groupReady = false;
        this.closed = false;
        this.publications = new Map();
        this.flushPromise = null;
        this.closePromise = null;
        this.transportClosed = false;
        this.lastPublishedAt = null;
        this.lastCommittedAt = null;
        this.lastError = null;
        this.oomCommandErrors = 0;
        this.memorySnapshot = null;
        this.memorySnapshotAt = 0;
        this.spoolEntries = null;
        this.spoolBytes = 0;
        this.spoolMutationTail = Promise.resolve();
        this.cleanupFailed = false;
    }

    _initializeSpoolIndex() {
        if (this.spoolEntries) return;
        this.spoolEntries = new Map();
        this.spoolBytes = 0;
        if (!fs.existsSync(this.spoolDir)) return;
        for (const name of fs.readdirSync(this.spoolDir).filter(item => item.endsWith('.json'))) {
            const file = path.join(this.spoolDir, name);
            const stat = fs.statSync(file);
            let streamId = null;
            try {
                streamId = decodeSpoolRecord(fs.readFileSync(file, 'utf8')).streamId;
            } catch {
                // Keep the file indexed so a later flush/ack can drop or repair it.
            }
            if (streamId) {
                try {
                    fs.rmSync(file, { force: true });
                    continue;
                } catch {
                    // A published record still occupies disk when unlink fails.
                    // Account for it until cleanup succeeds, without replaying
                    // the XADD or inferring a control ACK from its stream ID.
                    this.cleanupFailed = true;
                }
            }
            this.spoolEntries.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, streamId, reclaim: Boolean(streamId) });
            this.spoolBytes += stat.size;
        }
    }

    _forgetSpoolEntry(name) {
        const existing = this.spoolEntries?.get(name);
        if (!existing) return;
        this.spoolEntries.delete(name);
        this.spoolBytes = Math.max(0, this.spoolBytes - existing.size);
    }

    async _removeSpoolEntry(name) {
        await fsp.rm(path.join(this.spoolDir, name), { force: true });
        this._forgetSpoolEntry(name);
    }

    _enqueueSpoolMutation(operation) {
        const result = this.spoolMutationTail.then(operation);
        this.spoolMutationTail = result.catch(() => {});
        return result;
    }

    _writeSpool(event) {
        return this._enqueueSpoolMutation(() => this._writeSpoolNow(event));
    }

    async _writeSpoolNow(event) {
        await fsp.mkdir(this.spoolDir, { recursive: true });
        this._initializeSpoolIndex();
        const serialized = encodeSpoolRecord(event);
        const target = path.join(this.spoolDir, safeFileName(event.eventId));
        const name = path.basename(target);
        const existingBytes = this.spoolEntries.get(name)?.size || 0;
        const serializedBytes = Buffer.byteLength(serialized, 'utf8');
        const nextBytes = this.spoolBytes - existingBytes + serializedBytes;
        if (nextBytes > this.spoolMaxBytes) {
            this.spoolFull = true;
            const error = new Error(`Runtime hook spool limit exceeded (${this.spoolMaxBytes} bytes)`);
            error.code = 'RUNTIME_HOOK_SPOOL_FULL';
            throw error;
        }
        const temp = `${target}.${process.pid}.tmp`;
        await fsp.writeFile(temp, serialized, { encoding: 'utf8', mode: 0o600 });
        await fsp.rename(temp, target);
        this.spoolEntries.set(name, { size: serializedBytes, mtimeMs: Date.now(), streamId: null });
        this.spoolBytes = nextBytes;
        this.spoolFull = false;
        return target;
    }

    async publish(event) {
        const [result] = await this.publishBatch([event]);
        return result;
    }

    async publishBatch(events = []) {
        if (!Array.isArray(events) || events.length === 0) return [];
        if (this.closed) throw new Error('Runtime hook stream is closed');
        const owned = new Map();
        const items = events.map(event => {
            const name = safeFileName(event.eventId);
            const existing = this.publications.get(name) || owned.get(name);
            if (existing) return existing;
            const item = { name, event, acked: this.spoolEntries?.get(name)?.acked === true };
            owned.set(name, item);
            return item;
        });
        if (owned.size) this._startPublications([...owned.values()], false);
        return Promise.all(items.map(item => item.operation.then(results => {
            // A control ACK can precede the XADD reply (or its loss). Every
            // caller sharing this reservation must observe that real ACK,
            // including a duplicate that re-registered bridge outbound state.
            // Only an explicit ACK is evidence. Never infer it from an XADD
            // ID or the absence of a WAL file.
            return item.acked
                ? { ...results[item.index], spooled: false, acknowledged: true }
                : results[item.index];
        })));
    }

    // Reserve before the first asynchronous write/read, and release only after
    // the Redis reply AND its WAL marker have settled. A different event can
    // still be published while an older replay is waiting on the network.
    _startPublications(items, replay) {
        const operation = Promise.resolve().then(() => this._publishItems(items, replay)).finally(() => {
            for (const item of items) {
                // A write or marker can replace the indexed entry while the
                // publication is active. Retain its ACK until the unlink ends.
                const meta = this.spoolEntries?.get(item.name);
                if (item.acked && meta) meta.acked = true;
                this.publications.delete(item.name);
            }
        });
        items.forEach((item, index) => {
            item.operation = operation;
            item.index = index;
            this.publications.set(item.name, item);
        });
        return operation;
    }

    async _preparePublication(item, replay) {
        const { name } = item;
        if (item.acked) return;
        this._initializeSpoolIndex();
        if (replay) {
            if (this.spoolEntries.get(name) !== item.meta) return;
            const file = path.join(this.spoolDir, name);
            const record = decodeSpoolRecord(await fsp.readFile(file, 'utf8'));
            if (this.spoolEntries.get(name) !== item.meta) return;
            if (record.streamId) {
                item.meta.streamId = record.streamId;
                return;
            }
            if (!record.event?.eventId || safeFileName(record.event.eventId) !== name) {
                throw new Error('Invalid runtime hook spool event');
            }
            item.event = record.event;
        } else {
            // An ID left by a previous process cannot acknowledge a new
            // bridge waiter. Finish reclaiming it before a fresh live write.
            const previous = this.spoolEntries.get(name);
            if (previous?.reclaim) {
                await this._enqueueSpoolMutation(async () => {
                    if (this.spoolEntries.get(name) === previous && !item.acked) {
                        await this._removeSpoolEntry(name);
                    }
                });
                if (item.acked) return;
            }
            if (!this.spoolEntries.get(name)?.streamId) await this._writeSpool(item.event);
            item.meta = this.spoolEntries.get(name);
        }
    }

    _recordPublishError(error) {
        if (/\bOOM\b|maxmemory/i.test(error.message || '')) this.oomCommandErrors++;
        this.lastError = error.message;
    }

    async _publishItems(items, replay) {
        const results = items.map(() => ({ persisted: true, spooled: true, streamId: null }));
        for (const item of items) {
            try {
                await this._preparePublication(item, replay);
            } catch (error) {
                // Live callers must see a failed disk write. Earlier files
                // remain durable and will be eligible on the next pass.
                if (!replay) throw error;
                if (error.code === 'ENOENT') {
                    if (this.spoolEntries.get(item.name) === item.meta) this._forgetSpoolEntry(item.name);
                } else {
                    this._recordPublishError(error);
                    item.readFailed = true;
                }
            }
        }
        try {
            if (items.every(item => item.acked)) {
                return results.map(result => ({ ...result, spooled: false, acknowledged: true }));
            }
            if (this.transportClosed) return results;
            const memory = await this._getRedisMemorySnapshot();
            if (memory.critical) throw new Error(`Redis memory pressure is critical (${Math.round(memory.ratio * 100)}%)`);
            if (this.transportClosed) return results;
            // An ACK may have removed a file during disk I/O or INFO MEMORY.
            const ready = items.filter(item => {
                if (item.readFailed) return false;
                const meta = this.spoolEntries.get(item.name);
                if (!item.acked && meta && meta === item.meta && !meta.streamId) return true;
                results[item.index] = { persisted: true, spooled: false, streamId: meta?.streamId || null };
                return false;
            });
            if (!ready.length) return results;
            const commands = ready.map(({ event }) => ([
                'XADD', this.streamKey, '*', 'eventId', event.eventId,
                'sourceWorkerId', event.sourceWorkerId || this.workerId,
                'createdAt', event.createdAt || new Date().toISOString(),
                'payload', JSON.stringify(event)
            ]));
            const options = { timeoutMs: this.redisCommandTimeoutMs, returnErrors: true };
            const replies = typeof this.redis.commandPipeline === 'function'
                ? await this.redis.commandPipeline(commands, options)
                : await Promise.all(commands.map(async command => {
                    try { return await this.redis.command(command, options); }
                    catch (error) { return error; }
                }));
            const publishedAt = new Date().toISOString();
            await Promise.all(ready.map(async (item, i) => {
                try {
                    const streamId = replies[i];
                    if (streamId instanceof Error) throw streamId;
                    if (!streamId || typeof streamId !== 'string') throw new Error('Missing runtime hook XADD receipt');
                    await this._markPublished(item.event.eventId, streamId, publishedAt);
                    this.lastPublishedAt = publishedAt;
                    results[item.index] = { persisted: true, spooled: false, streamId };
                } catch (error) {
                    this._recordPublishError(error);
                }
            }));
            if (results.every(result => !result.spooled)) this.lastError = null;
        } catch (error) {
            this._recordPublishError(error);
        }
        return results;
    }

    async _markPublished(eventId, streamId, publishedAt) {
        if (!eventId || !streamId) return;
        await this._enqueueSpoolMutation(() => this._markPublishedNow(eventId, streamId, publishedAt));
    }

    async _markPublishedNow(eventId, streamId, publishedAt) {
        this._initializeSpoolIndex();
        const name = safeFileName(eventId);
        const existing = this.spoolEntries.get(name);
        const file = path.join(this.spoolDir, name);
        let record;
        try {
            record = decodeSpoolRecord(await fsp.readFile(file, 'utf8'));
        } catch (error) {
            if (error?.code === 'ENOENT') {
                this._forgetSpoolEntry(name);
                return;
            }
            throw error;
        }
        const serialized = encodeSpoolRecord(record.event, streamId, publishedAt);
        const serializedBytes = Buffer.byteLength(serialized, 'utf8');
        const temp = `${file}.${process.pid}.tmp`;
        await fsp.writeFile(temp, serialized, { encoding: 'utf8', mode: 0o600 });
        await fsp.rename(temp, file);
        const previousBytes = existing?.size || 0;
        this.spoolBytes = Math.max(0, this.spoolBytes - previousBytes + serializedBytes);
        this.spoolEntries.set(name, {
            size: serializedBytes,
            mtimeMs: Date.now(),
            streamId
        });
    }

    async acknowledge(eventId) {
        if (!eventId) return;
        const name = safeFileName(eventId);
        const item = this.publications.get(name);
        if (item) item.acked = true;
        // Publish the receipt synchronously, before queueing the disk mutation.
        // A duplicate after XADD can otherwise reuse the old stream ID after
        // the bridge has already removed its only pending ACK.
        this._initializeSpoolIndex();
        const meta = this.spoolEntries.get(name);
        if (meta) meta.acked = true;
        await this._enqueueSpoolMutation(async () => {
            const current = this.spoolEntries.get(name);
            if (current) current.acked = true;
            await this._removeSpoolEntry(name);
        });
    }

    flushSpool() {
        if (!this.flushPromise) {
            this.flushPromise = this._flushSpool().finally(() => { this.flushPromise = null; });
        }
        return this.flushPromise;
    }

    async _flushSpool() {
        this._initializeSpoolIndex();
        await this.spoolMutationTail;
        const now = Date.now();
        const candidates = [];
        let cleanupFailed = false;
        for (const [name, meta] of [...this.spoolEntries]) {
            if (this.publications.has(name)) continue;
            if (meta.acked || meta.reclaim || (meta.streamId && now - meta.mtimeMs >= this.publishedSpoolTtlMs)) {
                try {
                    await this._enqueueSpoolMutation(async () => {
                        if (this.spoolEntries.get(name) === meta) await this._removeSpoolEntry(name);
                    });
                } catch {
                    // Keep the failed row in the drain count. A blocked unlink
                    // must not prevent independent, unsent events from replaying.
                    cleanupFailed = true;
                }
            } else if (!meta.streamId) candidates.push({ name, meta });
        }
        this.cleanupFailed = cleanupFailed;
        // Startup recovery relies on the *total* number replayed. Bound each
        // pipeline, not the whole pass. An oversized event travels on its own.
        let sent = 0;
        for (let cursor = 0; cursor < candidates.length && !this.transportClosed;) {
            const batch = [];
            let bytes = 0;
            while (cursor < candidates.length && batch.length < REPLAY_MAX_EVENTS) {
                const item = candidates[cursor];
                if (batch.length && bytes + item.meta.size > REPLAY_MAX_BYTES) break;
                cursor++;
                if (item.meta.acked || this.publications.has(item.name) || this.spoolEntries.get(item.name) !== item.meta) continue;
                batch.push(item);
                bytes += item.meta.size;
            }
            if (!batch.length) continue;
            const results = await this._startPublications(batch, true);
            sent += results.filter(result => result.streamId).length;
            if (results.some((result, index) => result.spooled && !batch[index].acked)) break;
        }
        return sent;
    }

    async ensureGroup() {
        if (this.groupReady) return;
        try {
            await this.redis.command(['XGROUP', 'CREATE', this.streamKey, this.group, '0', 'MKSTREAM'], { timeoutMs: this.redisCommandTimeoutMs });
        } catch (error) {
            if (!/BUSYGROUP/i.test(error.message)) throw error;
        }
        this.groupReady = true;
    }

    async _blockingCommand(parts, options) {
        try {
            return await this.blockingRedis.command(parts, options);
        } catch (error) {
            if (!isMissingConsumerGroup(error)) {
                await this.blockingRedis.close?.().catch(() => {});
                if (this.createBlockingRedis) this.blockingRedis = this.createBlockingRedis();
            }
            throw error;
        }
    }

    async readBatch({ count = 100, blockMs = 1000, claim = true } = {}) {
        await this.ensureGroup();
        if (claim !== false) {
            const claimCommand = [
                'XAUTOCLAIM', this.streamKey, this.group, this.workerId,
                String(this.pendingClaimIdleMs), this.claimCursor, 'COUNT', count
            ];
            let claimed;
            try {
                claimed = await this._blockingCommand(claimCommand, { timeoutMs: this.redisCommandTimeoutMs });
            } catch (error) {
                if (!isMissingConsumerGroup(error)) throw error;
                this.groupReady = false;
                this.claimCursor = '0-0';
                await this.ensureGroup();
                claimCommand[5] = '0-0';
                claimed = await this._blockingCommand(claimCommand, { timeoutMs: this.redisCommandTimeoutMs });
            }
            this.claimCursor = claimed?.[0] || '0-0';
            const claimedEvents = decodeRuntimeHookStreamResponse([[
                this.streamKey,
                claimed?.[1] || []
            ]]).filter(event => !this.inFlightStreamIds.has(event.streamId));
            if (claimedEvents.length > 0) return claimedEvents;
        }
        const command = [
            'XREADGROUP', 'GROUP', this.group, this.workerId,
            'COUNT', count, 'BLOCK', blockMs,
            'STREAMS', this.streamKey, '>'
        ];
        let response;
        try {
            response = await this._blockingCommand(command, { timeoutMs: Math.max(this.redisCommandTimeoutMs, blockMs + 5000, 10000) });
        } catch (error) {
            if (!isMissingConsumerGroup(error)) throw error;
            this.groupReady = false;
            await this.ensureGroup();
            response = await this._blockingCommand(command, { timeoutMs: Math.max(this.redisCommandTimeoutMs, blockMs + 5000, 10000) });
        }
        return decodeRuntimeHookStreamResponse(response);
    }

    async hasApplied(event) {
        return false;
    }

    async commit(event) {
        if (!event?.eventId || !event?.streamId) return;
        await this.redis.evalScript('commit-runtime-hook', COMMIT_SCRIPT, [this.streamKey], [
            event.streamId,
            this.group
        ]);
        this.lastCommittedAt = new Date().toISOString();
    }

    async commitBatch(events = []) {
        const committed = events.filter(event => event?.eventId && event?.streamId);
        if (committed.length === 0) return 0;
        const args = [this.group, ...committed.map(event => event.streamId)];
        const commitResult = await this.redis.evalScript(
            'commit-runtime-hook-batch',
            COMMIT_BATCH_SCRIPT,
            [this.streamKey],
            args
        );
        const acknowledged = Array.isArray(commitResult)
            ? Number(commitResult[0] || 0)
            : Number(commitResult || 0);
        const requested = Array.isArray(commitResult)
            ? Number(commitResult[1] || 0)
            : committed.length;
        if (requested !== committed.length) {
            const error = new Error(`Runtime hook commit mismatch: expected=${committed.length} requested=${requested}`);
            error.code = 'RUNTIME_HOOK_COMMIT_MISMATCH';
            throw error;
        }
        this.lastCommittedAt = new Date().toISOString();
        return committed.length;
    }

    markInFlight(events = []) {
        for (const event of events) {
            if (event?.streamId) this.inFlightStreamIds.add(event.streamId);
        }
    }

    unmarkInFlight(events = []) {
        for (const event of events) {
            if (event?.streamId) this.inFlightStreamIds.delete(event.streamId);
        }
    }

    async pendingSnapshot() {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await this.ensureGroup();
                const pending = await this.redis.command(['XPENDING', this.streamKey, this.group], { timeoutMs: this.redisCommandTimeoutMs });
                const pendingCount = Number(pending?.[0] || 0);
                let consumerLag = pendingCount;
                try {
                    const groups = await this.redis.command(['XINFO', 'GROUPS', this.streamKey], { timeoutMs: this.redisCommandTimeoutMs });
                    const group = (groups || [])
                        .map(fieldsToObject)
                        .find(item => item.name === this.group);
                    if (group && Number.isFinite(Number(group.lag))) consumerLag = Number(group.lag);
                } catch (error) {
                    if (isMissingConsumerGroup(error)) throw error;
                }
                const [streamLength, memory, statsText] = await Promise.all([
                    this.redis.command(['XLEN', this.streamKey], { timeoutMs: this.redisCommandTimeoutMs }),
                    this._getRedisMemorySnapshot(true),
                    this.redis.command(['INFO', 'STATS'], { timeoutMs: this.redisCommandTimeoutMs })
                ]);
                const stats = parseRedisInfo(statsText);
                this.lastError = null;
                return {
                    pending: pendingCount,
                    consumerLag,
                    streamLength: Number(streamLength || 0),
                    memory,
                    totalErrorReplies: Number(stats.total_error_replies || 0),
                    oomCommandErrors: this.oomCommandErrors,
                    available: memory.critical !== true,
                    degraded: memory.degraded === true,
                    error: null
                };
            } catch (error) {
                if (attempt === 0 && isMissingConsumerGroup(error)) {
                    this.groupReady = false;
                    continue;
                }
                this.lastError = error.message;
                return {
                    pending: 0,
                    consumerLag: 0,
                    available: false,
                    error: error.message
                };
            }
        }
    }

    async _getRedisMemorySnapshot(force = false) {
        const now = Date.now();
        // Every publish consulted this snapshot, which turned INFO MEMORY into one
        // of the busiest Redis commands in production. Memory pressure moves slowly
        // enough that a 5s view is still a usable guard.
        const ttlMs = force ? REDIS_MEMORY_FORCE_TTL_MS : REDIS_MEMORY_SNAPSHOT_TTL_MS;
        if (this.memorySnapshot && now - this.memorySnapshotAt < ttlMs) return this.memorySnapshot;
        const info = parseRedisInfo(await this.redis.command(['INFO', 'MEMORY'], { timeoutMs: this.redisCommandTimeoutMs }));
        const usedBytes = Number(info.used_memory || 0);
        const peakBytes = Number(info.used_memory_peak || 0);
        const maxBytes = Number(info.maxmemory || 0);
        const ratio = maxBytes > 0 ? usedBytes / maxBytes : 0;
        this.memorySnapshot = {
            usedBytes,
            peakBytes,
            maxBytes,
            ratio,
            fragmentationRatio: Number(info.mem_fragmentation_ratio || 0),
            degraded: ratio >= 0.8,
            critical: ratio >= 0.9
        };
        this.memorySnapshotAt = now;
        return this.memorySnapshot;
    }

    snapshot() {
        this._initializeSpoolIndex();
        let oldestPendingAgeMs = 0;
        const now = Date.now();
        for (const entry of this.spoolEntries.values()) {
            oldestPendingAgeMs = Math.max(oldestPendingAgeMs, now - entry.mtimeMs);
        }
        return {
            spooled: this.spoolEntries.size,
            spoolBytes: this.spoolBytes,
            oldestPendingAgeMs,
            lastPublishedAt: this.lastPublishedAt,
            lastCommittedAt: this.lastCommittedAt,
            lastError: this.lastError || (this.cleanupFailed ? 'Runtime hook spool cleanup pending' : null),
            spoolMaxBytes: this.spoolMaxBytes,
            spoolFull: this.spoolFull
            ,oomCommandErrors: this.oomCommandErrors
        };
    }

    close() {
        this.closed = true;
        this.closePromise ||= this._close();
        return this.closePromise;
    }

    async _close() {
        const active = new Set([...this.publications.values()].map(item => item.operation));
        if (this.flushPromise) active.add(this.flushPromise);
        let timer;
        try {
            await Promise.race([
                (async () => {
                    await Promise.allSettled(active);
                    await this.spoolMutationTail;
                    if (!this.transportClosed) await this.flushSpool();
                })(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Runtime hook stream close timed out')),
                        Math.max(1000, 2 * this.redisCommandTimeoutMs));
                })
            ]);
        } finally {
            clearTimeout(timer);
            this.transportClosed = true;
            await this.redis.close?.();
            if (this.blockingRedis !== this.redis) await this.blockingRedis.close?.();
        }
    }
}

export function createRuntimeHookStreamFromEnv({ env = process.env, workerId } = {}) {
    env = usageProjectionChildEnvironment(env);
    if (!env.REDIS_URL) return null;
    const url = new URL(env.REDIS_URL);
    const redisOptions = {
        host: url.hostname,
        port: Number(url.port || (url.protocol === 'rediss:' ? 6380 : 6379)),
        password: url.password ? decodeURIComponent(url.password) : null,
        database: Number(url.pathname.replace(/^\//, '') || 0),
        tls: url.protocol === 'rediss:'
    };
    const redis = new RedisRespClient(redisOptions);
    const createBlockingRedis = () => new RedisRespClient(redisOptions);
    const blockingRedis = createBlockingRedis();
    return new RuntimeHookStream({
        redis,
        blockingRedis,
        createBlockingRedis,
        epoch: env.RUNTIME_DEPLOYMENT_EPOCH || 'default',
        workerId: workerId || env.RUNTIME_WORKER_ID || `worker-${process.pid}`,
        spoolDir: env.RUNTIME_HOOK_SPOOL_DIR || path.join(process.cwd(), 'configs', 'runtime-hook-spool', workerId || env.RUNTIME_WORKER_ID || `worker-${process.pid}`),
        spoolMaxBytes: Number(env.RUNTIME_HOOK_SPOOL_MAX_BYTES || 256 * 1024 * 1024),
        redisCommandTimeoutMs: Number(env.RUNTIME_HOOK_REDIS_COMMAND_TIMEOUT_MS || 10000)
    });
}
