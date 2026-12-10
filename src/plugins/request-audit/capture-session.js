import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { setImmediate as yieldWriter } from 'node:timers/promises';

const compress = promisify(gzip);
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const minute = 60_000;
const day = 24 * 60 * minute;
const states = ['processing', 'queued', 'complete', 'partial', 'failed'];
const rootFreeBytes = (dir) => {
    const stat = fs.statfsSync(path.parse(path.resolve(dir)).root);
    return stat.bavail * stat.bsize;
};

export class CaptureSessionStore {
    constructor({
        dbPath = path.resolve('configs/request-audit/gpt-requests.sqlite'),
        rawDir = path.resolve('configs/request-audit-raw'),
        clock = Date.now,
        freeBytes = rootFreeBytes,
        queueBytes = 32 * MiB,
    } = {}) {
        this.rawDir = rawDir;
        this.clock = clock;
        this.freeBytes = freeBytes;
        this.queueBytes = queueBytes;
        this.pendingBytes = 0;
        this.tail = Promise.resolve();
        this.owner = randomUUID();
        fs.mkdirSync(rawDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        this.db = new Database(dbPath);
        this.db.pragma('journal_mode = WAL');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS raw_capture_round (
                sessionId TEXT PRIMARY KEY, keyHashes TEXT NOT NULL, durationMinutes INTEGER NOT NULL,
                totalBytes INTEGER NOT NULL, maxBytes INTEGER NOT NULL, startedAt INTEGER NOT NULL,
                expiresAt INTEGER NOT NULL, endedAt INTEGER, stopReason TEXT,
                usedBytes INTEGER NOT NULL DEFAULT 0, reservedBytes INTEGER NOT NULL DEFAULT 0
            );
            CREATE UNIQUE INDEX IF NOT EXISTS raw_capture_active ON raw_capture_round((1)) WHERE endedAt IS NULL;
            CREATE TABLE IF NOT EXISTS raw_capture_record (
                sessionId TEXT NOT NULL, requestId TEXT NOT NULL, keyHash TEXT NOT NULL,
                model TEXT, httpStatus INTEGER, state TEXT NOT NULL, reason TEXT, startedAt INTEGER NOT NULL,
                expiresAt INTEGER NOT NULL, owner TEXT NOT NULL, segment TEXT, pos INTEGER,
                savedBytes INTEGER NOT NULL DEFAULT 0, reservedBytes INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(sessionId, requestId)
            );
            CREATE INDEX IF NOT EXISTS raw_capture_by_request ON raw_capture_record(requestId, startedAt DESC);
            CREATE INDEX IF NOT EXISTS raw_capture_time ON raw_capture_record(sessionId, startedAt DESC);
            CREATE INDEX IF NOT EXISTS raw_capture_expiry ON raw_capture_record(startedAt);
            CREATE INDEX IF NOT EXISTS raw_capture_segments ON raw_capture_record(segment, expiresAt);
            CREATE INDEX IF NOT EXISTS raw_capture_state ON raw_capture_record(sessionId, state, startedAt DESC);
            CREATE TABLE IF NOT EXISTS raw_capture_writer (
                owner TEXT PRIMARY KEY, host TEXT NOT NULL, pid INTEGER NOT NULL, seenAt INTEGER NOT NULL
            );
        `);
        this.sql = new Map();
        this.run(
            'INSERT INTO raw_capture_writer VALUES(?,?,?,?)',
            this.owner,
            os.hostname(),
            process.pid,
            this.clock(),
        );
        this.recover();
        this.heartbeat = setInterval(() => {
            try {
                this.run('UPDATE raw_capture_writer SET seenAt=? WHERE owner=?', this.clock(), this.owner);
                this.recover();
            } catch (error) {
                this.lastMaintenanceError = error.code || error.name;
            }
        }, minute);
        this.heartbeat.unref();
    }

    query(sql) {
        if (!this.sql.has(sql)) this.sql.set(sql, this.db.prepare(sql));
        return this.sql.get(sql);
    }
    run(sql, ...args) {
        return this.query(sql).run(...args);
    }
    one(sql, ...args) {
        return this.query(sql).get(...args);
    }
    transaction(fn) {
        return this.db.transaction(fn).immediate();
    }

    abandon(owner) {
        // A process can exit after append but before the index commit. Validate the complete gzip
        // member and recover its documented offset; never expose a partial/corrupt member.
        const pending = this.query(
            "SELECT * FROM raw_capture_record WHERE owner=? AND state='queued' AND reservedBytes>0 AND pos IS NOT NULL",
        ).all(owner);
        for (const record of pending) {
            try {
                this.readMember(record.segment, record.pos, record.reservedBytes);
            } catch {
                continue;
            }
            this.run(
                'UPDATE raw_capture_record SET state=?,savedBytes=reservedBytes WHERE sessionId=? AND requestId=?',
                record.reason ? 'partial' : 'complete',
                record.sessionId,
                record.requestId,
            );
        }
        // Reserved bytes may already have reached disk before a crash. Charge them conservatively.
        const amounts = this.query(
            'SELECT sessionId,SUM(reservedBytes) bytes FROM raw_capture_record WHERE owner=? AND reservedBytes>0 GROUP BY sessionId',
        ).all(owner);
        for (const { sessionId, bytes } of amounts)
            this.run(
                'UPDATE raw_capture_round SET reservedBytes=reservedBytes-?, usedBytes=usedBytes+? WHERE sessionId=?',
                bytes,
                bytes,
                sessionId,
            );
        this.run(
            "UPDATE raw_capture_record SET state='failed',reason='writer_restarted',reservedBytes=0 WHERE owner=? AND state IN ('queued','processing')",
            owner,
        );
        this.run('UPDATE raw_capture_record SET reservedBytes=0 WHERE owner=? AND reservedBytes>0', owner);
        this.run('DELETE FROM raw_capture_writer WHERE owner=?', owner);
    }

    recover() {
        const cutoff = this.clock() - 5 * minute;
        const writers = this.query('SELECT owner FROM raw_capture_writer WHERE owner<>? AND seenAt<?').all(this.owner, cutoff);
        for (const {owner} of writers) {
            this.transaction(() => {
                const current = this.one('SELECT seenAt FROM raw_capture_writer WHERE owner=?', owner);
                if (current && current.seenAt < cutoff) this.abandon(owner);
            });
        }
    }

    stop(row, reason, time = this.clock()) {
        const { changes } = this.run(
            'UPDATE raw_capture_round SET endedAt=?,stopReason=? WHERE sessionId=? AND endedAt IS NULL',
            time,
            reason,
            row.sessionId,
        );
        if (changes) {
            row.endedAt = time;
            row.stopReason = reason;
        } else {
            Object.assign(
                row,
                this.one('SELECT endedAt,stopReason FROM raw_capture_round WHERE sessionId=?', row.sessionId),
            );
        }
    }

    check(row) {
        if (!row || row.endedAt != null) return row;
        if (this.clock() >= row.expiresAt) this.stop(row, 'duration', row.expiresAt);
        else if (this.freeBytes(this.rawDir) < 4 * GiB) this.stop(row, 'disk');
        return row;
    }

    start({ keyHashes, durationMinutes = 10, totalBytes = 2 * GiB, maxBytes = 2 * MiB }) {
        const hashes = [...new Set(keyHashes || [])];
        if (
            !hashes.length ||
            hashes.length > 2 ||
            hashes.some((k) => !/^sha256:[a-f0-9]{16,64}$/i.test(k)) ||
            ![10, 30, 60].includes(durationMinutes) ||
            !Number.isSafeInteger(totalBytes) ||
            totalBytes <= 0 ||
            !Number.isSafeInteger(maxBytes) ||
            maxBytes <= 0 ||
            maxBytes > 10 * MiB
        )
            throw new Error('invalid_capture_settings');
        const id = randomUUID();
        this.transaction(() => {
            const active = this.check(this.one('SELECT * FROM raw_capture_round WHERE endedAt IS NULL'));
            if (active && active.endedAt == null) throw new Error('capture_already_active');
            const now = this.clock();
            this.run(
                'INSERT INTO raw_capture_round(sessionId,keyHashes,durationMinutes,totalBytes,maxBytes,startedAt,expiresAt) VALUES(?,?,?,?,?,?,?)',
                id,
                JSON.stringify(hashes),
                durationMinutes,
                totalBytes,
                maxBytes,
                now,
                now + durationMinutes * minute,
            );
        });
        return this.status(id);
    }

    status(sessionId) {
        const row = this.check(
            sessionId
                ? this.one('SELECT * FROM raw_capture_round WHERE sessionId=?', sessionId)
                : this.one('SELECT * FROM raw_capture_round ORDER BY startedAt DESC,rowid DESC LIMIT 1'),
        );
        const counts = { matched: 0, processing: 0, queued: 0, complete: 0, partial: 0, failed: 0 };
        if (!row) return { enabled: false, sessionId: null, keyHashes: [], retentionHours: 24, counts };
        for (const { state, n } of this.query(
            'SELECT state,COUNT(*) n FROM raw_capture_record WHERE sessionId=? GROUP BY state',
        ).all(row.sessionId)) {
            counts[state] = n;
            counts.matched += n;
        }
        const last = this.one(
            'SELECT MAX(startedAt) lastMatchedAt FROM raw_capture_record WHERE sessionId=?',
            row.sessionId,
        );
        return {
            ...row,
            ...last,
            lastFailure:
                this.one(
                    "SELECT requestId,startedAt,reason,httpStatus FROM raw_capture_record WHERE sessionId=? AND state='failed' ORDER BY startedAt DESC,rowid DESC LIMIT 1",
                    row.sessionId,
                ) || null,
            enabled: row.endedAt == null,
            keyHashes: JSON.parse(row.keyHashes),
            retentionHours: 24,
            counts,
        };
    }

    register({ requestId, keyHash, model = null }) {
        if (!requestId || !keyHash) return null;
        const row = this.one('SELECT * FROM raw_capture_round WHERE endedAt IS NULL');
        if (!row || !JSON.parse(row.keyHashes).includes(keyHash)) return null;
        return this.transaction(() => {
            const current = this.check(
                this.one('SELECT * FROM raw_capture_round WHERE sessionId=?', row.sessionId),
            );
            if (current.endedAt != null) return null;
            const now = this.clock();
            // A paused process can resume after another worker reclaimed its old records.
            this.run('INSERT OR IGNORE INTO raw_capture_writer VALUES(?,?,?,?)', this.owner, os.hostname(), process.pid, now);
            const result = this.run(
                "INSERT OR IGNORE INTO raw_capture_record(sessionId,requestId,keyHash,model,state,startedAt,expiresAt,owner) VALUES(?,?,?,?,'processing',?,?,?)",
                row.sessionId,
                requestId,
                keyHash,
                model,
                now,
                now + day,
                this.owner,
            );
            return result.changes ? { sessionId: row.sessionId, requestId, maxBytes: row.maxBytes } : null;
        });
    }

    finish(handle, { parts = {}, httpStatus = null, model = null, state = 'complete', reason = null } = {}) {
        if (!handle) return Promise.resolve();
        const { sessionId, requestId } = handle;
        const result = this.run(
            "UPDATE raw_capture_record SET state='queued',httpStatus=?,model=COALESCE(?,model) WHERE sessionId=? AND requestId=? AND owner=? AND state='processing'",
            httpStatus,
            model,
            sessionId,
            requestId,
            this.owner,
        );
        if (!result.changes) return Promise.resolve();
        const fail = (why) =>
            this.run(
                "UPDATE raw_capture_record SET state='failed',reason=? WHERE sessionId=? AND requestId=? AND state='queued'",
                why,
                sessionId,
                requestId,
            );
        if (state === 'failed') {
            fail(reason || 'capture_failed');
            return Promise.resolve();
        }
        let json;
        try {
            json = JSON.stringify(parts);
        } catch {
            fail('serialization_error');
            return Promise.resolve();
        }
        const size = Buffer.byteLength(json);
        if (size + this.pendingBytes > this.queueBytes) {
            fail('queue_full');
            return Promise.resolve();
        }
        this.pendingBytes += size;
        const write = async () => {
            try {
                const data = await compress(json, { level: 1, chunkSize: 64 * 1024 });
                json = null;
                const segment = this.transaction(() => {
                    const pending = this.one("SELECT 1 FROM raw_capture_record WHERE sessionId=? AND requestId=? AND owner=? AND state='queued'", sessionId, requestId, this.owner);
                    if (!pending) return null;
                    const row = this.check(
                        this.one('SELECT * FROM raw_capture_round WHERE sessionId=?', sessionId),
                    );
                    if (row.endedAt != null) {
                        fail(row.stopReason);
                        return null;
                    }
                    if (data.length > row.totalBytes - row.usedBytes - row.reservedBytes) {
                        this.stop(row, 'capacity');
                        fail('capacity');
                        return null;
                    }
                    const name = sessionId + '-' + this.owner + '-' + Math.floor(this.clock() / minute) + '.gz';
                    this.run(
                        'UPDATE raw_capture_round SET reservedBytes=reservedBytes+? WHERE sessionId=?',
                        data.length,
                        sessionId,
                    );
                    this.run(
                        'UPDATE raw_capture_record SET reservedBytes=?,segment=?,pos=?,reason=? WHERE sessionId=? AND requestId=?',
                        data.length,
                        name,
                        fs.statSync(path.join(this.rawDir, name), { throwIfNoEntry: false })?.size || 0,
                        state === 'partial' ? reason || 'incomplete' : null,
                        sessionId,
                        requestId,
                    );
                    if (data.length === row.totalBytes - row.usedBytes - row.reservedBytes)
                        this.stop(row, 'capacity');
                    return name;
                });
                if (!segment) return;
                // Each writer has its own append-only segment; each compressed member is individually seekable.
                const fd = await fs.promises.open(path.join(this.rawDir, segment), 'a', 0o600);
                let offset;
                try {
                    offset = (await fd.stat()).size;
                    await fd.writeFile(data);
                } finally {
                    await fd.close();
                }
                this.transaction(() => {
                    const updated = this.run(
                        "UPDATE raw_capture_record SET state=?,reason=?,pos=?,savedBytes=?,reservedBytes=0 WHERE sessionId=? AND requestId=? AND state='queued' AND reservedBytes=?",
                        state === 'partial' ? 'partial' : 'complete',
                        reason,
                        offset,
                        data.length,
                        sessionId,
                        requestId,
                        data.length,
                    );
                    if (!updated.changes) return;
                    this.run(
                        'UPDATE raw_capture_round SET usedBytes=usedBytes+?,reservedBytes=reservedBytes-? WHERE sessionId=?',
                        data.length,
                        data.length,
                        sessionId,
                    );
                });
            } catch (error) {
                this.transaction(() => {
                    const row = this.one(
                        'SELECT reservedBytes FROM raw_capture_record WHERE sessionId=? AND requestId=?',
                        sessionId,
                        requestId,
                    );
                    if (row?.reservedBytes) {
                        this.run(
                            'UPDATE raw_capture_round SET reservedBytes=reservedBytes-?,usedBytes=usedBytes+? WHERE sessionId=?',
                            row.reservedBytes,
                            row.reservedBytes,
                            sessionId,
                        );
                        this.run(
                            'UPDATE raw_capture_record SET reservedBytes=0 WHERE sessionId=? AND requestId=?',
                            sessionId,
                            requestId,
                        );
                    }
                    fail(error.code === 'ENOSPC' ? 'no_space' : 'write_error');
                });
            } finally {
                this.pendingBytes -= size;
            }
        };
        const task = this.tail.then(write);
        this.tail = task.catch(() => {});
        return task;
    }

    list(sessionId, { limit = 50, offset = 0, state, httpStatus } = {}) {
        const where = ['sessionId=?'],
            params = [sessionId];
        if (states.includes(state)) {
            where.push('state=?');
            params.push(state);
        }
        if (httpStatus != null && httpStatus !== '') {
            where.push('httpStatus=?');
            params.push(Number(httpStatus));
        }
        limit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
        offset = Math.max(0, Math.floor(Number(offset) || 0));
        const filter = where.join(' AND ');
        const rows = this.query(
            'SELECT sessionId,requestId,keyHash,model,httpStatus,state,reason,startedAt,savedBytes,expiresAt FROM raw_capture_record WHERE ' +
                filter +
                ' ORDER BY startedAt DESC,rowid DESC LIMIT ? OFFSET ?',
        ).all(...params, limit, offset);
        return {
            items: rows,
            total: this.one('SELECT COUNT(*) n FROM raw_capture_record WHERE ' + filter, ...params).n,
            offset,
            limit,
        };
    }

    detailByRequestId(requestId, metadataOnly = false) {
        const row = this.one(
            'SELECT sessionId,savedBytes,expiresAt FROM raw_capture_record WHERE requestId=? ORDER BY startedAt DESC,rowid DESC LIMIT 1',
            requestId,
        );
        return row ? metadataOnly ? { available: row.savedBytes > 0 && row.expiresAt > this.clock() } : this.detail(row.sessionId, requestId) : null;
    }

    detail(sessionId, requestId) {
        const row = this.one(
            'SELECT * FROM raw_capture_record WHERE sessionId=? AND requestId=?',
            sessionId,
            requestId,
        );
        if (!row) return null;
        const { segment, pos, owner, reservedBytes, ...meta } = row;
        const expired = this.clock() >= meta.expiresAt;
        if (expired || pos == null || !meta.savedBytes) return { ...meta, expired, parts: null };
        return { ...meta, expired: false, parts: this.readMember(segment, pos, meta.savedBytes) };
    }

    readMember(segment, pos, size) {
        const fd = fs.openSync(path.join(this.rawDir, segment), 'r');
        try {
            const bytes = Buffer.alloc(size);
            let read = 0;
            while (read < bytes.length) {
                const n = fs.readSync(fd, bytes, read, bytes.length - read, pos + read);
                if (n === 0) throw new Error('incomplete_segment');
                read += n;
            }
            return JSON.parse(gunzipSync(bytes, { maxOutputLength: this.queueBytes }).toString('utf8'));
        } finally {
            fs.closeSync(fd);
        }
    }

    async cleanup() {
        this.recover();
        this.check(this.one('SELECT * FROM raw_capture_round WHERE endedAt IS NULL'));
        // Members with different expiration times share a minute segment. Access expires per request.
        const segments = this.query(
            'SELECT segment FROM raw_capture_record WHERE segment IS NOT NULL GROUP BY segment HAVING MAX(expiresAt)<=? AND SUM(reservedBytes)=0',
        ).all(this.clock());
        for (const { segment } of segments) {
            fs.rmSync(path.join(this.rawDir, segment), { force: true });
            this.run('UPDATE raw_capture_record SET segment=NULL,pos=NULL WHERE segment=?', segment);
            await yieldWriter();
            if (!this.db.open) return;
        }
        const cutoff = this.clock() - 7 * day;
        let removed;
        do {
            removed = this.run(
                `DELETE FROM raw_capture_record WHERE rowid IN (
                SELECT rowid FROM raw_capture_record WHERE startedAt<=? AND segment IS NULL AND reservedBytes=0
                AND state IN ('failed','complete','partial') ORDER BY startedAt LIMIT 512)`,
                cutoff,
            ).changes;
            if (removed === 512) await yieldWriter();
            if (!this.db.open) return;
        } while (removed === 512);
        this.run(
            `DELETE FROM raw_capture_round WHERE startedAt<=? AND endedAt IS NOT NULL
                AND NOT EXISTS(SELECT 1 FROM raw_capture_record WHERE sessionId=raw_capture_round.sessionId)`,
            cutoff,
        );
    }

    close() {
        clearInterval(this.heartbeat);
        if (this.pendingBytes > 0) return this.tail.then(() => this.close());
        if (this.db.open) {
            this.transaction(() => this.abandon(this.owner));
            this.db.close();
        }
    }
}
