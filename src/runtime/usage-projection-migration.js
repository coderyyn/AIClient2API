import { createHash, randomUUID } from 'node:crypto';

const COMPAT_TABLE = 'usage_projection_compat';
const LEGACY_TABLES = [
    'potluck_usage_history', 'potluck_usage_totals', 'potluck_usage_model_totals',
    'potluck_request_rate_buckets', 'model_usage_state', 'model_usage_meta',
    'model_usage_providers', 'model_usage_accounts', 'model_usage_daily',
    'model_usage_account_events', 'model_usage_account_event_rows'
];
export const USAGE_COUNTER_FIELDS = Object.freeze([
    'todayUsage', 'totalUsage', 'todayPromptTokens', 'todayCompletionTokens',
    'todayReasoningTokens', 'todayTotalTokens', 'todayCachedTokens',
    'totalPromptTokens', 'totalCompletionTokens', 'totalReasoningTokens',
    'totalTokens', 'totalCachedTokens', 'lastResetDate', 'lastUsedAt',
    'maxQps', 'maxRpm', 'maxTps'
]);
const ZERO_FIELDS = [
    'inFlight', 'pendingProjections', 'durablePending', 'spooled', 'unacked',
    'redisPending', 'persistenceBacklog', 'runtimeSpooled'
];
const DIGEST = /^[a-f0-9]{64}$/;
const EPOCH = /^[A-Za-z0-9_.:-]{1,128}$/;

function migrationError(reason) {
    const error = new Error(`Usage projection migration required: ${reason}`);
    error.code = 'USAGE_PROJECTION_MIGRATION_REQUIRED';
    return error;
}

function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}

export function usageProjectionDigest(value) {
    return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

// Deliberately excludes key id, secret, configuration and embedded histories.
export function usageCounterBaseline(keys = {}) {
    return Object.fromEntries(Object.entries(keys).map(([key, value]) => [
        `sha256:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`,
        Object.fromEntries(USAGE_COUNTER_FIELDS.filter(field => Object.hasOwn(value, field))
            .map(field => {
                const scalar = value[field];
                const date = ['lastResetDate', 'lastUsedAt'].includes(field);
                if (date ? scalar !== null && !validDate(scalar)
                    : typeof scalar !== 'number' || !Number.isFinite(scalar) || scalar < 0) {
                    throw migrationError(`invalid cumulative scalar ${field}`);
                }
                return [field, scalar];
            }))
    ]));
}

function validDate(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** Whitelist-only manifest. Evidence is supplied by an offline operator, not inferred from health. */
export function prepareUsageProjectionManifest(input) {
    if (!input || !EPOCH.test(input.producerEpoch || '') || !EPOCH.test(input.previousEpoch || '')
        || input.producerEpoch === input.previousEpoch || !validDate(input.cutoff)
        || !DIGEST.test(input.baselineHash || '')) {
        throw migrationError('invalid epoch, cutoff or baseline digest');
    }
    const fence = input.sourceFence;
    if (!fence || !DIGEST.test(fence.streamHash || '') || !DIGEST.test(fence.spoolHash || '')
        || !DIGEST.test(fence.bridgeHash || '') || fence.admissionStopped !== true
        || fence.oldProducersStopped !== true) {
        throw migrationError('all old input sources must be fenced');
    }
    if (!Array.isArray(input.samples) || input.samples.length < 2) {
        throw migrationError('two stable final drain/flush samples required');
    }
    let previousAt = -Infinity;
    const samples = input.samples.map(sample => {
        if (!validDate(sample.at) || Date.parse(sample.at) <= previousAt
            || Date.parse(sample.at) > Date.parse(input.cutoff)
            || sample.writerStopped !== true || sample.flushComplete !== true
            || sample.baselineHash !== input.baselineHash
            || ZERO_FIELDS.some(field => sample[field] !== 0)) {
            throw migrationError('fence not drained, flushed, stopped or stable');
        }
        previousAt = Date.parse(sample.at);
        return {
            at: sample.at, writerStopped: true, flushComplete: true,
            baselineHash: sample.baselineHash,
            ...Object.fromEntries(ZERO_FIELDS.map(field => [field, 0]))
        };
    });
    return {
        version: 1, kind: 'drained-epoch-fence', producerEpoch: input.producerEpoch,
        previousEpoch: input.previousEpoch, cutoff: input.cutoff, baselineHash: input.baselineHash,
        sourceFence: {
            streamHash: fence.streamHash, spoolHash: fence.spoolHash, bridgeHash: fence.bridgeHash,
            admissionStopped: true, oldProducersStopped: true
        }, samples
    };
}

function tableExists(db, table) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

export function readUsageProjectionCompatibility(db) {
    if (!tableExists(db, COMPAT_TABLE)) return null;
    const row = db.prepare(`SELECT * FROM ${COMPAT_TABLE} WHERE singleton=1`).get();
    if (!row) throw migrationError('compatibility record missing');
    return row;
}

/** Must run before plugin schema initialization or any config/SQLite mutation. */
export function assertUsageProjectionCompatibility(db, producerEpoch) {
    const row = readUsageProjectionCompatibility(db);
    if (!row) throw migrationError('initialization manifest missing');
    if (row.mode !== 'active') throw migrationError(`compatibility mode ${row.mode}; explicit import required`);
    if (row.producer_epoch !== producerEpoch) throw migrationError('producer epoch differs from initialized epoch');
    const manifest = JSON.parse(row.manifest_json);
    if (usageProjectionDigest(manifest) !== row.manifest_hash) throw migrationError('manifest digest mismatch');
    return { ...row, manifest };
}

function assertLedgerDrained(db) {
    if (tableExists(db, 'runtime_usage_projections') && db.prepare(
        "SELECT 1 FROM runtime_usage_projections WHERE status != 'completed' LIMIT 1"
    ).get()) throw migrationError('durable projections still pending');
    if (tableExists(db, 'runtime_usage_events') && db.prepare(
        'SELECT 1 FROM runtime_usage_events WHERE projected_at IS NULL LIMIT 1'
    ).get()) throw migrationError('accepted events still pending');
}

/** Offline import only. This does not reconstruct historical request watermarks. */
export function initializeUsageProjectionCompatibility(db, { producerEpoch, manifest = null, baselineHash, baseline = null, hasLegacyState = false }) {
    const existing = readUsageProjectionCompatibility(db);
    if (existing) return assertUsageProjectionCompatibility(db, producerEpoch || existing.producer_epoch);
    const legacy = hasLegacyState || [...LEGACY_TABLES, 'runtime_usage_event_dedupe', 'runtime_usage_events',
        'potluck_usage_counters', 'potluck_request_watermarks', 'potluck_quota_receipts'].some(table => tableExists(db, table)
        && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
    const accepted = manifest ? prepareUsageProjectionManifest(manifest) : null;
    if (legacy && !accepted) throw migrationError('existing usage requires a drained epoch-fence manifest');
    // Only an explicit fresh initialization can generate an epoch. Ordinary
    // authority lookups never initialize, and existing metadata always wins.
    producerEpoch ||= accepted?.producerEpoch || `usage-${randomUUID()}`;
    if (!EPOCH.test(producerEpoch) || !DIGEST.test(baselineHash || '')) throw migrationError('epoch or baseline invalid');
    if (accepted && (accepted.producerEpoch !== producerEpoch || accepted.baselineHash !== baselineHash)) {
        throw migrationError('manifest does not match input baseline or producer epoch');
    }
    if (baseline && (!accepted || usageProjectionDigest(baseline) !== baselineHash)) {
        throw migrationError('counter baseline requires matching approved first-import manifest');
    }
    const record = accepted || { version: 1, kind: 'fresh', producerEpoch, baselineHash, cutoff: new Date().toISOString() };
    db.transaction(() => {
        assertLedgerDrained(db);
        db.exec(`CREATE TABLE ${COMPAT_TABLE} (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL,
            producer_epoch TEXT NOT NULL, manifest_json TEXT NOT NULL, manifest_hash TEXT NOT NULL,
            legacy_write_revision INTEGER NOT NULL DEFAULT 0,
            exported_manifest_hash TEXT, exported_schema_hash TEXT
        )`);
        db.prepare(`INSERT INTO ${COMPAT_TABLE}
            (singleton,mode,producer_epoch,manifest_json,manifest_hash) VALUES (1,'active',?,?,?)`
        ).run(producerEpoch, JSON.stringify(record), usageProjectionDigest(record));
        if (baseline) {
            db.exec(`CREATE TABLE IF NOT EXISTS potluck_usage_counters (
                key_ref TEXT PRIMARY KEY, counters_json TEXT NOT NULL, revision INTEGER NOT NULL
            ); CREATE TABLE IF NOT EXISTS potluck_counter_baselines (
                key_ref TEXT PRIMARY KEY, producer_epoch TEXT NOT NULL, revision INTEGER NOT NULL,
                origin TEXT NOT NULL, baseline_hash TEXT NOT NULL
            )`);
            const insert = db.prepare('INSERT INTO potluck_usage_counters(key_ref,counters_json,revision) VALUES (?,?,0)');
            const proof = db.prepare('INSERT INTO potluck_counter_baselines(key_ref,producer_epoch,revision,origin,baseline_hash) VALUES (?,?,0,?,?)');
            for (const [ref, counters] of Object.entries(baseline.potluck || {})) {
                if (!/^sha256:[a-f0-9]{16}$/.test(ref)) throw migrationError('invalid counter key reference');
                const clean = Object.values(usageCounterBaseline({ synthetic: counters }))[0];
                if (Object.keys(clean).length !== Object.keys(counters).length) throw migrationError('unknown baseline counter field');
                insert.run(ref, JSON.stringify(clean));
                proof.run(ref, producerEpoch, 'manifest', usageProjectionDigest(clean));
            }
        }
    })();
    return assertUsageProjectionCompatibility(db, producerEpoch);
}

/** No fallback to the current process epoch for delayed/old-format durable events. */
export function assertUsageProjectionEvent(db, event, producerEpoch) {
    const compatibility = assertUsageProjectionCompatibility(db, producerEpoch);
    if (event?.usageProducerEpoch !== producerEpoch || !event.sourceWorkerId
        || !validDate(event.createdAt) || Date.parse(event.createdAt) < Date.parse(compatibility.manifest.cutoff)) {
        throw migrationError('delayed, unidentified or pre-fence event retained pending');
    }
    return compatibility;
}

/** Call only after the committed counters have been exported and both output hashes verified. */
export function markUsageProjectionExported(db, { producerEpoch, manifestHash }) {
    assertUsageProjectionCompatibility(db, producerEpoch);
    if (!DIGEST.test(manifestHash || '')) throw migrationError('export digest invalid');
    db.transaction(() => {
        assertLedgerDrained(db);
        const tables = LEGACY_TABLES.filter(table => tableExists(db, table));
        for (const table of tables) for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
            const name = `usage_compat_${table}_${operation.toLowerCase()}`;
            db.exec(`CREATE TRIGGER ${name} AFTER ${operation} ON ${table}
                WHEN (SELECT mode FROM ${COMPAT_TABLE} WHERE singleton=1)='exported'
                BEGIN UPDATE ${COMPAT_TABLE} SET legacy_write_revision=legacy_write_revision+1 WHERE singleton=1; END`);
        }
        const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
        db.prepare(`UPDATE ${COMPAT_TABLE} SET mode='exported',exported_manifest_hash=?,exported_schema_hash=? WHERE singleton=1`
        ).run(manifestHash, usageProjectionDigest(schema));
    })();
}

export function inspectUsageProjectionExport(db) {
    const row = readUsageProjectionCompatibility(db);
    if (!row || row.mode !== 'exported') throw migrationError('exported compatibility record missing');
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
    return {
        mode: row.mode, legacyWriteRevision: row.legacy_write_revision,
        schemaIntact: usageProjectionDigest(schema) === row.exported_schema_hash,
        requiresExplicitImport: true
    };
}
