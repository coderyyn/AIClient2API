import { createUsageMaintenanceBatches } from './usage-maintenance-batches.js';
import { setTimeout as maintenanceDelay } from 'node:timers/promises';
import { runMaintenanceBatch } from './sqlite-maintenance-retry.js';
import { installUsageStoreMetadata } from './usage-store-maintenance.js';
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { projectionErrorDiagnostics } from './projection-error.js';
import { assertUsageProjectionCompatibility } from './usage-projection-migration.js';

const startupStartedAt = performance.now();
const maintenanceAbort = new AbortController();
const phaseMs = {};
function timed(name, fn) {
    const started = performance.now();
    try { return fn(); } finally { phaseMs[name] = (phaseMs[name] || 0) + performance.now() - started; }
}
const dbPath = workerData.dbPath;
const PROJECTION_NAMES = ['api-potluck', 'model-usage-stats', 'request-audit'];
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
if (process.env.USAGE_PROJECTION_ENABLED === 'true') {
    assertUsageProjectionCompatibility(db, process.env.USAGE_PROJECTION_PRODUCER_EPOCH);
}
db.pragma('journal_mode = WAL');
db.pragma('synchronous = FULL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.exec(`
    CREATE TABLE IF NOT EXISTS runtime_usage_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        stream_id TEXT,
        hook_name TEXT NOT NULL,
        source_worker_id TEXT,
        created_at TEXT NOT NULL,
        billing_date TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        ingested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        projected_at TEXT
    );
    CREATE INDEX IF NOT EXISTS runtime_usage_events_billing_date_idx
        ON runtime_usage_events (billing_date, sequence);
    CREATE TABLE IF NOT EXISTS runtime_usage_event_dedupe (
        event_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runtime_usage_event_dedupe_created_at_idx
        ON runtime_usage_event_dedupe (created_at);
    CREATE TABLE IF NOT EXISTS potluck_applied_events (
        event_id TEXT PRIMARY KEY,
        key_ref TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS model_usage_applied_events (
        event_id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS usage_projection_checkpoints (
        projection_name TEXT PRIMARY KEY,
        last_sequence INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS runtime_usage_projections (
        event_id TEXT NOT NULL,
        projection_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_success_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (event_id, projection_name),
        FOREIGN KEY (event_id) REFERENCES runtime_usage_events(event_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS runtime_usage_projections_pending_idx
        ON runtime_usage_projections (status, next_attempt_at, projection_name);
`);
phaseMs.initMs = performance.now() - startupStartedAt;
const runtimeEventColumns = new Set(db.prepare('PRAGMA table_info(runtime_usage_events)').all().map(row => row.name));
if (!runtimeEventColumns.has('projected_at')) {
    db.exec('ALTER TABLE runtime_usage_events ADD COLUMN projected_at TEXT');
}

const maintenanceBatchSize = 250;
const yieldToMessages = () => new Promise(resolve => setImmediate(resolve));
const metadata = timed('metadataMs', () => installUsageStoreMetadata(db));
phaseMs.countRebuildMs = metadata.countRebuildMs;
phaseMs.startupCompactMs = 0;
let backfill;
do {
    const started = performance.now();
    backfill = await runMaintenanceBatch(db, metadata.backfillBatch, [maintenanceBatchSize], maintenanceAbort.signal);
    phaseMs.backfillMs = (phaseMs.backfillMs || 0) + performance.now() - started;
    if (!backfill.done) await yieldToMessages();
} while (!backfill.done);
// These indexes bound finding a cleanup batch and avoid scanning retained
// payloads for pending counts or the last projection status.
timed('indexesMs', () => db.exec(`
    CREATE INDEX IF NOT EXISTS runtime_usage_events_projected_sequence_idx
        ON runtime_usage_events(sequence) WHERE projected_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS runtime_usage_events_pending_sequence_idx
        ON runtime_usage_events(sequence) WHERE projected_at IS NULL;
    CREATE INDEX IF NOT EXISTS runtime_usage_projections_last_state_idx
        ON runtime_usage_projections(projection_name,updated_at DESC);
    CREATE INDEX IF NOT EXISTS runtime_usage_projections_lag_idx
        ON runtime_usage_projections(projection_name,updated_at) WHERE status != 'completed';
`));

const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO runtime_usage_events (
        event_id, stream_id, hook_name, source_worker_id, created_at, billing_date, payload_json
    ) VALUES (
        @eventId, @streamId, @hookName, @sourceWorkerId, @createdAt, @billingDate, @payloadJson
    )
`);
const insertDedupe = db.prepare(`
    INSERT OR IGNORE INTO runtime_usage_event_dedupe (event_id, created_at)
    VALUES (?, ?)
`);
const insertProjection = db.prepare(`
    INSERT OR IGNORE INTO runtime_usage_projections (event_id, projection_name)
    VALUES (?, ?)
`);
const findRawEvent = db.prepare('SELECT 1 FROM runtime_usage_events WHERE event_id = ?');
const findPendingRawEvent = db.prepare(`
    SELECT 1 FROM runtime_usage_events WHERE event_id = ? AND projected_at IS NULL
`);

const countRawEvents = db.prepare('SELECT COUNT(*) AS count FROM runtime_usage_events');
const countPendingEvents = db.prepare('SELECT COUNT(*) AS count FROM runtime_usage_events WHERE projected_at IS NULL');
const oldestPendingEvent = db.prepare(`
    SELECT created_at FROM runtime_usage_events
    WHERE projected_at IS NULL ORDER BY sequence LIMIT 1
`);
const dedupeHighRowId = db.prepare('SELECT COALESCE(MAX(rowid),0) AS high FROM runtime_usage_event_dedupe');
const maintenanceBatches = createUsageMaintenanceBatches(db, maintenanceBatchSize);
const pruneJobs = new Set();
let pruneJob = null;
let lastMaintenanceError = null;
let closing = false;
let closeJob = null;
let portCloseScheduled = false;
let compactScheduled = null;
let compactJob = null;
const maintenanceMetrics = {compactBatches:0, compactRows:0, maxCompactBatchMs:0, maxCompactBatchRows:0, pruneBatches:0, maxPruneBatchMs:0, maxPruneBatchRows:0};
// A small abortable background delay gives the other connections an opportunity
// to acquire the writer. It is throttling, not a cross-connection fairness guarantee.
const pauseMaintenance = () => maintenanceDelay(10, undefined, { signal: maintenanceAbort.signal });
function compactProjectedState() {
    if (compactJob) return compactJob;
    compactJob = runCompactBatch().finally(() => { compactJob = null; });
    return compactJob;
}
async function runCompactBatch() {
    const started = performance.now();
    maintenanceAbort.signal.throwIfAborted();
    const rows = maintenanceBatches.scanCompact();
    if (!rows.length) return 0;
    const count = await runMaintenanceBatch(db, maintenanceBatches.compact, [rows], maintenanceAbort.signal);
    const elapsed = performance.now() - started;
    maintenanceMetrics.compactBatches++;
    maintenanceMetrics.compactRows += count;
    maintenanceMetrics.maxCompactBatchRows = Math.max(maintenanceMetrics.maxCompactBatchRows,count);
    maintenanceMetrics.maxCompactBatchMs = Math.max(maintenanceMetrics.maxCompactBatchMs,elapsed);
    phaseMs.compactMs = (phaseMs.compactMs || 0) + elapsed;
    if (rows.length === maintenanceBatchSize) scheduleCompact(true);
    return rows.length;
}
function recordMaintenanceError(error) {
    if (closing && error.name === 'AbortError') return;
    lastMaintenanceError = { code: error.code || null, ...error.maintenance };
}
function scheduleCompact(writerCandidate = false) {
    if (closing || compactScheduled) return;
    const schedule = writerCandidate ? fn => setTimeout(fn, 10) : setImmediate;
    compactScheduled = schedule(() => {
        compactScheduled = null;
        if (!closing) compactProjectedState().catch(recordMaintenanceError);
    });
}
async function drainCompact() {
    while (!closing && await compactProjectedState() === maintenanceBatchSize) await pauseMaintenance();
}
scheduleCompact();
const markProjectedEvent = db.prepare(`
    UPDATE runtime_usage_events
    SET projected_at = COALESCE(projected_at, CURRENT_TIMESTAMP)
    WHERE event_id = ?
`);
const markProjectedTransaction = db.transaction(eventIds => {
    let updated = 0;
    const completeAll = db.prepare(`
        UPDATE runtime_usage_projections
        SET status = 'completed', last_error = NULL, last_success_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE event_id = ?
    `);
    for (const eventId of eventIds) {
        completeAll.run(eventId);
        updated += markProjectedEvent.run(eventId).changes;
    }
    return updated;
});
const selectProjectionPending = db.prepare(`
    SELECT p.event_id, p.projection_name, p.attempts, e.payload_json
    FROM runtime_usage_projections p
    JOIN runtime_usage_events e ON e.event_id = p.event_id
    WHERE p.status != 'completed' AND p.next_attempt_at <= ?
    ORDER BY e.sequence, p.projection_name
    LIMIT ?
`);
const completeProjectionStatement = db.prepare(`
    UPDATE runtime_usage_projections
    SET status = 'completed', last_error = NULL, last_success_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
    WHERE event_id = ? AND projection_name = ?
`);
const failProjectionStatement = db.prepare(`
    UPDATE runtime_usage_projections
    SET status = 'pending', attempts = attempts + 1, next_attempt_at = ?, last_error = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE event_id = ? AND projection_name = ?
`);
const completeProjectionsTransaction = items => {
    const eventIds = new Set();
    let updated = 0;
    for (const item of items) {
        if (!item?.eventId || !item?.projectionName) continue;
        updated += completeProjectionStatement.run(item.eventId, item.projectionName).changes;
        eventIds.add(item.eventId);
    }
    for (const eventId of eventIds) refreshProjectedAt(eventId);
    return updated;
};
const failProjectionsTransaction = items => {
    let updated = 0;
    for (const item of items) {
        if (!item?.eventId || !item?.projectionName) continue;
        updated += failProjectionStatement.run(
            Date.now() + Math.max(0, Number(item.retryDelayMs || 0)),
            String(item.error || 'projection failed').slice(0, 1000),
            item.eventId,
            item.projectionName
        ).changes;
    }
    return updated;
};
// Only a clean native BEGIN failure proves no business statement ran.
function acknowledgeProjections(write, items) {
    const clean = !db.inTransaction;
    let phase = 'begin';
    try {
        if (!clean) throw new Error('Projection ACK connection already in transaction');
        db.exec('BEGIN IMMEDIATE');
        phase = 'sql';
        const updated = write(items);
        phase = 'commit';
        db.exec('COMMIT');
        return updated;
    } catch (error) {
        error.phase = phase;
        error.safeToRetry = clean && phase === 'begin' && error.code === 'SQLITE_BUSY' && !db.inTransaction;
        if (db.inTransaction) {
            try { db.exec('ROLLBACK'); } catch (rollbackError) { error.rollbackError = rollbackError; }
            error.safeToRetry = false;
        }
        throw error;
    }
}
const countProjectionLag = db.prepare(`
    SELECT COUNT(*) AS count FROM runtime_usage_projections
    WHERE projection_name = ? AND status != 'completed'
`);
const projectionLastState = db.prepare(`
    SELECT last_error, last_success_at FROM runtime_usage_projections
    WHERE projection_name = ?
    ORDER BY updated_at DESC LIMIT 1
`);
const projectionRetryState = db.prepare(`
    SELECT COALESCE(MAX(attempts), 0) AS attempts, MIN(updated_at) AS oldest_pending_at
    FROM runtime_usage_projections
    WHERE projection_name = ? AND status != 'completed'
`);
const countEventProjectionLag = db.prepare(`
    SELECT COUNT(*) AS count FROM runtime_usage_projections
    WHERE event_id = ? AND status != 'completed'
`);
const appendTransaction = db.transaction(events => {
    const insertedEventIds = [];
    let payloadBytes = 0;
    for (const event of events) {
        const payloadJson = JSON.stringify(event);
        const createdAt = event.createdAt || new Date().toISOString();
        const dedupeResult = insertDedupe.run(event.eventId, createdAt);
        const result = dedupeResult.changes > 0 ? insertEvent.run({
            eventId: event.eventId,
            streamId: event.streamId || null,
            hookName: event.hookName || 'unknown',
            sourceWorkerId: event.sourceWorkerId || null,
            createdAt,
            billingDate: getBeijingDateKey(createdAt),
            payloadJson
        }) : { changes: 0 };
        if (result.changes > 0) {
            insertedEventIds.push(event.eventId);
            payloadBytes += Buffer.byteLength(payloadJson, 'utf8');
        }
        if (result.changes > 0 || findRawEvent.get(event.eventId)) {
            for (const projectionName of PROJECTION_NAMES) insertProjection.run(event.eventId, projectionName);
        }
    }
    return { insertedEventIds, payloadBytes };
});

const metrics = {
    commits: 0,
    bytesWritten: 0,
    lastBatchSize: 0,
    lastCommitMs: 0,
    lastCommittedAt: null,
    eventCountLoads: metadata.rebuilt ? 1 : 0,
    snapshotCount: 0,
    lastSnapshotMs: 0,
    maxSnapshotMs: 0
};
timed('countMs', () => metadata.count());
phaseMs.startupMs = performance.now() - startupStartedAt;

function getBeijingDateKey(value) {
    const date = new Date(value);
    const timestamp = Number.isNaN(date.getTime()) ? Date.now() : date.getTime();
    return new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function appendBatch(events = []) {
    const normalized = events.filter(event => event?.eventId);
    const startedAt = performance.now();
    const { insertedEventIds, payloadBytes } = appendTransaction(normalized);
    const pendingEventIds = normalized
        .filter(event => findPendingRawEvent.get(event.eventId))
        .map(event => event.eventId);
    metrics.commits += 1;
    metrics.bytesWritten += payloadBytes;
    metrics.lastBatchSize = normalized.length;
    metrics.lastCommitMs = performance.now() - startedAt;
    metrics.lastCommittedAt = new Date().toISOString();
    return {
        inserted: insertedEventIds.length,
        duplicates: normalized.length - insertedEventIds.length,
        insertedEventIds,
        pendingEventIds,
        commitMs: metrics.lastCommitMs,
        bytesWritten: payloadBytes
    };
}

function snapshot() {
    const startedAt = performance.now();
    const rawEvents = timed('snapshotRawCountMs', () => Number(countRawEvents.get()?.count || 0));
    const pending = timed('snapshotPendingCountMs', () => Number(countPendingEvents.get()?.count || 0));
    const oldestPendingAt = oldestPendingEvent.get()?.created_at || null;
    let databaseBytes = 0;
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            databaseBytes += fs.statSync(`${dbPath}${suffix}`).size;
        } catch {}
    }
    const projections = {};
    const projectionStartedAt = performance.now();
    for (const projectionName of PROJECTION_NAMES) {
        const state = projectionLastState.get(projectionName) || {};
        const retryState = projectionRetryState.get(projectionName) || {};
        projections[projectionName] = {
            lag: Number(countProjectionLag.get(projectionName)?.count || 0),
            attempts: Number(retryState.attempts || 0),
            lastError: state.last_error || null,
            lastSuccessAt: state.last_success_at || null,
            oldestPendingAgeMs: retryState.oldest_pending_at
                ? Math.max(0, Date.now() - Date.parse(`${retryState.oldest_pending_at}Z`))
                : 0
        };
    }
    phaseMs.snapshotProjectionMs = (phaseMs.snapshotProjectionMs || 0) + performance.now() - projectionStartedAt;
    phaseMs.snapshotMs = (phaseMs.snapshotMs || 0) + performance.now() - startedAt;
    metrics.snapshotCount += 1;
    metrics.lastSnapshotMs = performance.now() - startedAt;
    metrics.maxSnapshotMs = Math.max(metrics.maxSnapshotMs, metrics.lastSnapshotMs);
    return { phaseMs: { ...phaseMs }, maintenance: { ...maintenanceMetrics, lastError: lastMaintenanceError }, ...metrics, events: metadata.count(), rawEvents, pending, oldestPendingAt, projections, databaseBytes, dbPath };
}

async function prune(before) {
    try { await drainCompact(); } catch (error) {
        if (closing) return { deleted: 0, interrupted: true };
        error.maintenance = { ...error.maintenance, phase: 'compact', deleted: 0 };
        recordMaintenanceError(error); throw error;
    }
    if (closing) return { deleted: 0, interrupted: true };
    let deleted = 0;
    let cursor = Number.MIN_SAFE_INTEGER;
    const high = dedupeHighRowId.get().high;
    while (!closing) {
        const started = performance.now();
        let batch;
        try {
            maintenanceAbort.signal.throwIfAborted();
            const rows = maintenanceBatches.scanPrune(cursor, high);
            const candidates = maintenanceBatches.pruneCandidates(rows, before);
            const committed = candidates.length
                ? await runMaintenanceBatch(db, maintenanceBatches.prune, [candidates,before], maintenanceAbort.signal) : 0;
            batch = { rows, deleted: committed, writerCandidate: candidates.length > 0 };
        }
        catch (error) {
            if (closing) return { deleted, interrupted: true };
            error.maintenance = { ...error.maintenance, phase: 'prune', cursor, high, deleted };
            recordMaintenanceError(error);
            throw error;
        }
        const elapsed = performance.now() - started;
        phaseMs.pruneMs = (phaseMs.pruneMs || 0) + elapsed;
        maintenanceMetrics.pruneBatches++;
        maintenanceMetrics.maxPruneBatchRows = Math.max(maintenanceMetrics.maxPruneBatchRows,batch.rows.length);
        maintenanceMetrics.maxPruneBatchMs = Math.max(maintenanceMetrics.maxPruneBatchMs,elapsed);
        deleted += batch.deleted;
        if (batch.rows.length < maintenanceBatchSize) break;
        const last = batch.rows.at(-1);
        cursor = last.row_id;
        try { await (batch.writerCandidate ? pauseMaintenance() : yieldToMessages()); } catch (error) { if (!closing) throw error; }
    }
    return closing ? { deleted, interrupted: true } : { deleted };
}

function closeStore() {
    if (closeJob) return closeJob;
    // Message handlers can overlap while prune yields. Stop maintenance and
    // admission before awaiting those jobs, leaving the DB open for their last
    // complete batch and response. Synchronous accepted writes already committed.
    closing = true;
    maintenanceAbort.abort();
    if (compactScheduled) {
        clearTimeout(compactScheduled);
        clearImmediate(compactScheduled);
        compactScheduled = null;
    }
    closeJob = (async () => {
        await Promise.allSettled([...pruneJobs, ...(compactJob ? [compactJob] : [])]);
        // A legacy connection may still own the writer lock. Preserve SQLite's
        // checkpoint busy result, but do not block shutdown for its 5s timeout.
        db.pragma('busy_timeout = 0');
        let checkpoint;
        try { checkpoint = db.pragma('wal_checkpoint(TRUNCATE)'); }
        finally { db.pragma('busy_timeout = 5000'); }
        db.close();
        return { closed: true, checkpoint };
    })();
    return closeJob;
}

function refreshProjectedAt(eventId) {
    if (Number(countEventProjectionLag.get(eventId)?.count || 0) === 0) markProjectedEvent.run(eventId);
}

parentPort.on('message', async message => {
    const { id, action, payload } = message || {};
    try {
        if (closing && action !== 'close') throw new Error('Usage event store is closing');
        parentPort.postMessage({ id, started: true });
        let result;
        if (action === 'appendBatch') result = appendBatch(payload?.events);
        else if (action === 'listPendingProjections') {
            result = selectProjectionPending.all(Date.now(), Math.max(1, Number(payload?.limit || 100)))
                .map(row => {
                    const event = JSON.parse(row.payload_json);
                    return {
                        eventId: row.event_id,
                        projectionName: row.projection_name,
                        attempts: Number(row.attempts || 0),
                        hookName: event.hookName,
                        usageProducerEpoch: event.usageProducerEpoch || null,
                        sourceWorkerId: event.sourceWorkerId || null,
                        createdAt: event.createdAt || null,
                        args: event.args || []
                    };
                });
        }
        else if (action === 'completeProjection') {
            completeProjectionStatement.run(payload.eventId, payload.projectionName);
            refreshProjectedAt(payload.eventId);
            scheduleCompact();
            result = true;
        }
        else if (action === 'completeProjections') {
            const items = Array.isArray(payload?.items) ? payload.items : [];
            result = { updated: acknowledgeProjections(completeProjectionsTransaction, items) };
            scheduleCompact();
        }
        else if (action === 'failProjection') {
            failProjectionStatement.run(
                Date.now() + Math.max(0, Number(payload.retryDelayMs || 0)),
                String(payload.error || 'projection failed').slice(0, 1000),
                payload.eventId,
                payload.projectionName
            );
            result = true;
        }
        else if (action === 'failProjections') {
            const items = Array.isArray(payload?.items) ? payload.items : [];
            result = { updated: acknowledgeProjections(failProjectionsTransaction, items) };
        }
        else if (action === 'markProjected') {
            const eventIds = [...new Set((payload?.eventIds || []).filter(Boolean))];
            result = { updated: markProjectedTransaction(eventIds) };
            scheduleCompact();
        }
        else if (action === 'countEvents') result = metadata.count();
        else if (action === 'snapshot') result = snapshot();
        else if (action === 'prune') {
            // Shared promise prevents concurrent scans while maintenance yields.
            const job = pruneJob || (pruneJob = prune(payload.before).finally(() => { pruneJob = null; }));
            pruneJobs.add(job);
            try { result = await job; } finally { pruneJobs.delete(job); }
        }
        else if (action === 'checkpoint') {
            db.pragma('wal_checkpoint(TRUNCATE)');
            result = snapshot();
        } else if (action === 'close') {
            result = await closeStore();
        } else {
            throw new Error(`Unknown usage event store action: ${action}`);
        }
        parentPort.postMessage({ id, result });
        if (action === 'close' && !portCloseScheduled) {
            portCloseScheduled = true;
            // Flush all accepted handlers (including repeated close ACKs), then
            // let the worker exit naturally instead of forcing pending replies out.
            setImmediate(() => parentPort.close());
        }
    } catch (error) {
        parentPort.postMessage({ id, error: { ...projectionErrorDiagnostics(error), safeToRetry: error.safeToRetry === true, maintenance: error.maintenance } });
    }
});
