import { projectGenerationMetrics, categories } from './dashboard-metrics.js';
import { captureStatus } from './capture-status.js';
import { withChannelCost } from './channel-cost.js';

// Persisted bit positions. New categories must be appended, never reordered.
export const metricNames = ['requests','success','failed','rateLimited','admission429','key429',
    'pool429','cooldown429','upstream429','other429','retried','recovered','switched',
    'serverErrors','cancelled','streamErrors','timeouts'];
export const usageFields = ['promptTokens','cachedTokens','completionTokens','reasoningTokens','totalTokens'];
export const costFields = ['usd','actualUsd','estimatedUsd','estimatedPriceTokens','missingPriceTokens'];
const numeric = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const day = 86400000;

export function generationRequest(request = {}) {
    if (!request) return false;
    const path = String(request.normalizedPath || request.path || '').split('?')[0];
    if (request.method && request.method !== 'POST') return false;
    if (!path) return !!(request.toProvider || request.model || request.requestedModel);
    // request-handler handles token counters before api-manager dispatches
    // Gemini actions, whose match may be embedded in a longer path.
    if (path.includes('/count_tokens')) return false;
    return /\/v1\/(?:chat\/completions|completions|responses(?:\/compact)?|messages|images\/(?:generations|edits|variations))\/?$/.test(path)
        || /\/v1beta\/models\/.+?:(?:streamGenerateContent|generateContent)/.test(path);
}

// The writer uses the original metrics before Luna sampling drops attempt evidence.
// No raw bodies, account names, error messages or complete attempts enter this table.
function values(event, eventId) {
    const row = projectGenerationMetrics(event);
    const {cost, usage} = withChannelCost(event);
    return [
        eventId, row.requestId, row.recorded, row.at, row.keyHash, event.account?.providerUuidHash || null,
        row.provider, row.models.join('\n'), row.outcome, row.httpStatus, row.errorClass,
        event.network?.clientIp || null, event.request?.path || null, event.routing?.providerQueueOutcome || null,
        event.routing?.keyQueueOutcome || null, Number(!!event.request?.modelMismatch),
        Number(row.captureFailed || captureStatus(event).status === 'failed'), Number(row.fallback),
        metricNames.reduce((mask,name,i)=>categories[name](row) ? mask | (1<<i) : mask,0),
        row.retries,row.switches,row.upstream429Attempts,row.durationMs,row.firstOutputMs,
        ...usageFields.map(k=>numeric(usage?.[k])), ...costFields.map(k=>numeric(cost?.[k])),
        !cost ? null : cost.pricingSource === 'missing' || cost.missingPriceTokens > 0 ? 'missing' :
            cost.estimatedUsd > 0 ? 'estimated' : 'priced'
    ];
}

export class AuditProjection {
    constructor(db, now) {
        this.db = db;
        db.exec(`
            CREATE TABLE IF NOT EXISTS audit_metrics (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE, request_id TEXT UNIQUE,
                recorded INTEGER, at INTEGER, key_hash TEXT, credential TEXT, provider TEXT, models TEXT,
                outcome TEXT, http_status INTEGER, error_class TEXT, client_ip TEXT, path TEXT,
                provider_queue TEXT, key_queue TEXT, mismatch INTEGER, capture INTEGER, fallback INTEGER,
                flags INTEGER, retries INTEGER, switches INTEGER, upstream INTEGER, duration REAL, first_output REAL,
                ${[...usageFields,...costFields].map(k=>k+' REAL').join(',')}, price TEXT
            );
            CREATE INDEX IF NOT EXISTS audit_metrics_time ON audit_metrics(at);
            CREATE INDEX IF NOT EXISTS audit_metrics_key ON audit_metrics(key_hash,at);
            CREATE TABLE IF NOT EXISTS audit_extended(event_id TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS audit_progress(id INTEGER PRIMARY KEY, start INTEGER, cursor INTEGER, high INTEGER, skipped INTEGER);
            CREATE TABLE IF NOT EXISTS audit_dirty(request_id TEXT PRIMARY KEY);
            -- An older writer may run during rollback. Record its changes without relying on any JS function.
            -- REPLACE does not reliably fire the delete trigger. Invalidate the winner
            -- only when its own source is overwritten, never for a later duplicate.
            CREATE TRIGGER IF NOT EXISTS audit_replaced BEFORE INSERT ON gpt_requests
            WHEN EXISTS (SELECT 1 FROM gpt_requests WHERE event_id=new.event_id AND
                (request_id<>new.request_id OR timestamp<>new.timestamp OR payload_json<>new.payload_json))
            BEGIN
                INSERT OR REPLACE INTO audit_dirty SELECT request_id FROM gpt_requests WHERE event_id=new.event_id;
                DELETE FROM audit_metrics WHERE event_id=new.event_id;
                DELETE FROM audit_extended WHERE event_id=new.event_id;
            END;
            CREATE TRIGGER IF NOT EXISTS audit_changed AFTER INSERT ON gpt_requests BEGIN
                INSERT OR REPLACE INTO audit_dirty VALUES(new.request_id);
            END;
            CREATE TRIGGER IF NOT EXISTS audit_removed AFTER DELETE ON gpt_requests BEGIN
                INSERT OR REPLACE INTO audit_dirty VALUES(old.request_id);
                DELETE FROM audit_metrics WHERE event_id=old.event_id;
                DELETE FROM audit_extended WHERE event_id=old.event_id;
            END;
        `);
        db.prepare('INSERT OR IGNORE INTO audit_progress SELECT 1,?,0,coalesce(max(rowid),0),0 FROM gpt_requests').run(now);
        this.extended = db.prepare('INSERT OR REPLACE INTO audit_extended VALUES(?)');
        this.unmark = db.prepare('DELETE FROM audit_extended WHERE event_id=?');
        this.clean = db.prepare('DELETE FROM audit_dirty WHERE request_id=?');
        this.first = db.prepare('SELECT event_id FROM gpt_requests WHERE request_id=? ORDER BY timestamp,rowid LIMIT 1');
        this.projected = db.prepare('SELECT event_id FROM audit_metrics WHERE request_id=?').pluck();
        this.detail = db.prepare('SELECT payload_json FROM gpt_requests WHERE event_id=?').pluck();
        this.forget = db.prepare('DELETE FROM audit_metrics WHERE request_id=?');
        const columns = db.pragma('table_info(audit_metrics)').length - 1;
        this.insert = db.prepare('INSERT OR REPLACE INTO audit_metrics VALUES (NULL,'+Array(columns).fill('?').join(',')+')');
        this.skip = db.prepare('UPDATE audit_progress SET skipped=skipped+1');
        this.progress = db.prepare('SELECT * FROM audit_progress').get();
        const dirty = db.prepare('SELECT request_id FROM audit_dirty LIMIT 128');
        const page = db.prepare('SELECT rowid,request_id,timestamp FROM gpt_requests WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 128');
        const advance = db.prepare('UPDATE audit_progress SET cursor=?');
        const batch = db.transaction(()=>{
            const repair = dirty.all();
            for (const {request_id} of repair) this.refresh(request_id);
            if (repair.length) db.prepare('UPDATE audit_progress SET start=?').run(now);
            const {cursor,high} = this.progress;
            if (cursor >= high) return repair.length===128;
            const rows = page.all(cursor,high);
            for (const row of rows) {
                if (Date.parse(row.timestamp)>=now-day) this.refresh(row.request_id);
            }
            const next = rows.length===128 ? rows.at(-1).rowid : high;
            advance.run(next);
            return next<high || repair.length===128;
        });
        const run = () => {
            try {
                const more = batch.immediate();
                this.progress = db.prepare('SELECT * FROM audit_progress').get();
                if (!more) return;
            } catch (error) {
                if (error.code !== 'SQLITE_BUSY') {
                    console.warn('[Request Audit] Metrics backfill paused',error.code || error.name);
                    return;
                }
            }
            this.timer = setTimeout(run,10).unref();
        };
        if (this.progress.cursor<this.progress.high || dirty.get()) this.timer = setTimeout(run,10).unref();
    }

    refresh(requestId, id, original) {
        const first = this.first.get(requestId);
        this.clean.run(requestId);
        if (!first) return this.forget.run(requestId);
        // Keep a single earliest terminal record, as in the JSONL dashboard.
        let event = original;
        if (first.event_id !== id) {
            // Late duplicates, removal of a non-winning row and historical backfill
            // cannot recover the original IP/attempts from a sampled receipt.
            if (this.projected.get(requestId) === first.event_id) return;
            const json = this.detail.get(first.event_id);
            try { event = JSON.parse(json); }
            catch { this.skip.run(); return this.forget.run(requestId); }
        }
        let data;
        try {
            if (generationRequest(event.request)) data = values(event, first.event_id);
        } catch {
            this.skip.run();
        }
        if (data) this.insert.run(...data);
        else this.forget.run(requestId);
    }

    close() { clearTimeout(this.timer); }
}
