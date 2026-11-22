import { isLunaModel } from '../../services/gpt-mixed-routing.js';
import { compactAuditRecord } from './compact-luna.js';

const batchSize = 128;
const samplesPerHour = 3;

function exceptionReason(event) {
    if (event.detailLevel === 'luna-exception-summary') return event.exceptionReason;
    if (event.capture?.status === 'failed') return 'capture-failed';
    if (event.request?.modelMismatch) return 'model-mismatch';
    if (event.attempts != null && !Array.isArray(event.attempts)) return 'usage-or-capture-anomaly';
    const attempts = event.attempts || [];
    if (event.status?.outcome === 'success' && (event.status.retryCount > 0 || attempts.length > 1)) return 'retry-success';
    const code = attempts.findLast(a => Number.isInteger(a?.httpStatus) && a.httpStatus >= 400 && a.httpStatus < 600)?.httpStatus;
    if (code) return 'upstream-' + code;
    if (event.detailLevel === 'luna-summary' || event.detailLevel === 'compact'
        || compactAuditRecord(event, false, true).detailLevel === 'luna-summary') return null;
    if (event.status?.outcome === 'success') return 'usage-or-capture-anomaly';
    return 'failure-' + (event.status?.httpStatus || 'unknown');
}

export function exceptionReceipt(event) {
    const { schemaVersion, eventId, requestId, timestamp, beijingDate, beijingHour, request,
        potluckKey, account, usage, cost, status, capture, response } = event;
    const pricingStartedAt = request.pricingStartedAt || (Array.isArray(event.attempts) && event.attempts.at(-1)?.startedAt);
    return { schemaVersion, eventId, requestId, timestamp, beijingDate, beijingHour,
        request: { ...request, ...(pricingStartedAt && { pricingStartedAt }) },
        potluckKey, account, usage, cost, status, capture, response, attempts: [],
        detailLevel: 'luna-exception-summary', exceptionReason: exceptionReason(event) };
}

// Both auxiliary tables are SQLite-only. JSONL remains the full audit/ledger source.
export class LunaRetention {
    constructor(db, remove, reduce) {
        this.remove = remove;
        this.reduce = reduce;
        db.exec(`
            CREATE TABLE IF NOT EXISTS luna_expiry(event_id TEXT PRIMARY KEY, timestamp TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS luna_expiry_time ON luna_expiry(timestamp);
            CREATE TABLE IF NOT EXISTS luna_exceptions(event_id TEXT PRIMARY KEY, timestamp TEXT NOT NULL,
                hour TEXT NOT NULL, reason TEXT NOT NULL, sample INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS luna_exception_bucket ON luna_exceptions(hour,reason,sample);
            CREATE INDEX IF NOT EXISTS luna_exception_time ON luna_exceptions(timestamp);
            CREATE TABLE IF NOT EXISTS luna_backfill(id INTEGER PRIMARY KEY, cursor INTEGER, high INTEGER);
            INSERT OR IGNORE INTO luna_backfill SELECT 1,0,coalesce(max(rowid),0) FROM gpt_requests;
            UPDATE luna_backfill SET high=coalesce((SELECT max(rowid) FROM gpt_requests),0),
                cursor=min(cursor,coalesce((SELECT max(rowid) FROM gpt_requests),0));
        `);
        this.expire = db.prepare('INSERT OR REPLACE INTO luna_expiry VALUES (?,?)');
        this.clearExpiry = db.prepare('DELETE FROM luna_expiry WHERE event_id=?');
        this.clearException = db.prepare('DELETE FROM luna_exceptions WHERE event_id=?');
        this.previous = db.prepare('SELECT hour,reason,sample FROM luna_exceptions WHERE event_id=?');
        this.samples = db.prepare('SELECT count(*) AS n FROM luna_exceptions WHERE hour=? AND reason=? AND sample=1');
        this.mark = db.prepare('INSERT OR REPLACE INTO luna_exceptions VALUES (?,?,?,?,?)');
        this.due = db.prepare(`SELECT e.event_id, e.timestamp AS recorded, r.requested_model, r.timestamp
            FROM luna_expiry e LEFT JOIN gpt_requests r ON r.event_id=e.event_id
            WHERE e.timestamp < ? ORDER BY e.timestamp LIMIT ?`);
        this.old = db.prepare('DELETE FROM luna_exceptions WHERE event_id IN (SELECT event_id FROM luna_exceptions WHERE timestamp < ? LIMIT ?)');
        this.progress = db.prepare('SELECT cursor,high FROM luna_backfill WHERE id=1');
        this.advance = db.prepare('UPDATE luna_backfill SET cursor=? WHERE id=1');
        this.page = db.prepare('SELECT rowid,event_id,requested_model FROM gpt_requests WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT ?');
        this.payload = db.prepare('SELECT payload_json FROM gpt_requests WHERE event_id=?');
        this.buckets = db.prepare(`SELECT hour, reason, count(*) AS events, sum(sample) AS samples
            FROM luna_exceptions WHERE timestamp>=? AND timestamp<? GROUP BY hour,reason ORDER BY hour,reason`);
    }

    // Called inside the same writer transaction as the request. A repeated event has one count.
    track(id, event) {
        if (!isLunaModel(event.request?.requestedModel) || !Number.isFinite(Date.parse(event.timestamp))) {
            this.clearExpiry.run(id);
            this.clearException.run(id);
            return true;
        }
        const timestamp = new Date(event.timestamp).toISOString();
        const reason = exceptionReason(event);
        if (!reason) {
            this.clearException.run(id);
            this.expire.run(id, timestamp);
            return true;
        }
        this.clearExpiry.run(id);
        const hour = timestamp.slice(0, 13);
        const prior = this.previous.get(id);
        const sample = prior?.hour === hour && prior.reason === reason
            ? prior.sample : Number(this.samples.get(hour, reason).n < samplesPerHour);
        this.mark.run(id, timestamp, hour, reason, sample);
        if (!sample) this.expire.run(id, timestamp);
        return Boolean(sample);
    }

    batch(dayCutoff, historyCutoff) {
        const { cursor, high } = this.progress.get();
        if (cursor < high) {
            const rows = this.page.all(cursor, high, batchSize);
            for (const row of rows) {
                if (!isLunaModel(row.requested_model)) continue;
                const event = JSON.parse(this.payload.get(row.event_id).payload_json);
                if (!this.track(row.event_id, event)) this.reduce(row.event_id, event);
            }
            this.advance.run(rows.length === batchSize ? rows.at(-1).rowid : high);
        }
        const due = this.due.all(dayCutoff, batchSize);
        for (const row of due) {
            if (Date.parse(row.recorded) === Date.parse(row.timestamp) && isLunaModel(row.requested_model)) this.remove(row.event_id);
            this.clearExpiry.run(row.event_id);
        }
        const removed = this.old.run(historyCutoff, batchSize).changes;
        return cursor < high || due.length === batchSize || removed === batchSize;
    }

    expiredOnArrival(id, event, now, retentionDays) {
        if (!isLunaModel(event.request?.requestedModel)) return false;
        const age = now - Date.parse(event.timestamp);
        if (age > retentionDays * 86400_000) {
            this.clearException.run(id);
            this.clearExpiry.run(id);
            return true;
        }
        return age > 86400_000 && this.clearExpiry.run(id).changes > 0;
    }
}
