import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { qualityHash, qualityHistory, qualityRetention, qualityWindow, QUALITY_WINDOW_MS, QUALITY_POLICY, QUALITY_BANK_HASH, QUALITY_MODEL, QUALITY_TRANSPORT_LIMITS, QUALITY_RETRIES, QUALITY_MAX_REQUESTS, QUALITY_RETRYABLE, qualityError, safeQualityDiagnostic } from './native-quality-policy.js';

const encode = value => JSON.stringify(value);
const decode = value => JSON.parse(value);
const validModel = id => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(id);
const knownPolicies = ['native-sol-v1-count5-complete', 'native-sol-v2-count10-normalized-complete', 'native-sol-v3-count10-filter1-exact-guards-complete', QUALITY_POLICY];
// runWindow also appends generic gaps to retired identities. These contain no
// execution evidence and describe coverage, not the policy used for a sample.
const isPolicyPlaceholder = result => ['missing', 'error', 'cancelled'].includes(result.kind)
    && !Object.hasOwn(result, 'dispatched') && !Object.hasOwn(result, 'completed')
    && !result.stage && !result.reason && !result.prediction && !result.diagnostics?.length
    && !Object.hasOwn(result, 'probability') && !Object.hasOwn(result, 'observedOutputTokens');
const recordedPolicies = records => {
    const known = records.filter(record => knownPolicies.includes(record.policy));
    const observed = known.filter(record => !isPolicyPlaceholder(record));
    // Do not let later gap stamps relabel an old segment. Real sample conflicts
    // remain visible; with gaps alone only the earliest known stamp is evidence.
    return [...new Set((observed.length ? observed : known.slice(0, 1)).map(record => record.policy))];
};
export class NativeQualityStore {
    constructor(directory) {
        if (!path.isAbsolute(directory)) throw qualityError('PRIVATE_STORE_REQUIRED');
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const real = fs.realpathSync(directory), resolved = path.resolve(directory);
        if (fs.lstatSync(directory).isSymbolicLink() || (process.platform === 'win32' ? real.toLowerCase() !== resolved.toLowerCase() : real !== resolved)
            || (process.platform !== 'win32' && ((fs.statSync(directory).mode & 0o077) || fs.statSync(directory).uid !== process.geteuid()))) throw qualityError('PRIVATE_STORE_PERMISSIONS');
        for (const name of ['quality.sqlite', 'quality.sqlite-wal', 'quality.sqlite-shm', 'runtime.json']) {
            const file = path.join(directory, name);
            if (fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()
                || process.platform !== 'win32' && ((fs.statSync(file).mode & 0o077) || fs.statSync(file).uid !== process.geteuid()))) throw qualityError('PRIVATE_STORE_PERMISSIONS');
        }
        this.directory = directory;
        this.db = new Database(path.join(directory, 'quality.sqlite'));
        fs.chmodSync(path.join(directory, 'quality.sqlite'), 0o600);
        this.db.pragma('journal_mode = WAL');
        this.db.pragma('synchronous = FULL');
        this.db.pragma('busy_timeout = 3000');
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, untilMs INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, accountHash TEXT NOT NULL, generation TEXT NOT NULL, segment TEXT NOT NULL, uuids TEXT NOT NULL, annotation TEXT NOT NULL, firstSeen INTEGER NOT NULL, lastSeen INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS windows (slot INTEGER PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS claims (identity TEXT NOT NULL, slot INTEGER NOT NULL, challenge TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(identity,slot,challenge));
            CREATE TABLE IF NOT EXISTS observations (identity TEXT NOT NULL, slot INTEGER NOT NULL, atMs INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY(identity,slot));
            CREATE TABLE IF NOT EXISTS business (id TEXT PRIMARY KEY, identity TEXT NOT NULL, atMs INTEGER NOT NULL, requests INTEGER NOT NULL, input INTEGER, output INTEGER, cached INTEGER, known INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS business_by_identity_time ON business(identity,atMs);
            CREATE TABLE IF NOT EXISTS input_gaps (identity TEXT NOT NULL, atMs INTEGER NOT NULL, PRIMARY KEY(identity,atMs));
            CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, atMs INTEGER NOT NULL);
        `);
    }
    get(key, fallback = null) { const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? decode(row.value) : fallback; }
    set(key, value) { this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, encode(value)); }
    bindOwner(token, now, ttl = 180000) {
        return this.db.transaction(() => {
            const current = this.db.prepare('SELECT * FROM owner WHERE id=1').get();
            if (current && current.token !== token && current.untilMs > now) return false;
            this.db.prepare('INSERT INTO owner VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token,untilMs=excluded.untilMs').run(token, now + ttl);
            return true;
        }).immediate();
    }
    renewOwner(token, now, ttl = 180000) { return this.db.prepare('UPDATE owner SET untilMs=? WHERE id=1 AND token=? AND untilMs>?').run(now + ttl, token, now).changes === 1; }
    releaseOwner(token) { this.db.prepare('DELETE FROM owner WHERE id=1 AND token=?').run(token); }
    assertOwner(token, now) {
        const owner = this.db.prepare('SELECT * FROM owner WHERE id=1').get();
        if (!owner || owner.token !== token || owner.untilMs <= now) throw qualityError('OWNER_LOST');
    }
    register(identity, now) {
        const existing = this.db.prepare('SELECT uuids,annotation FROM identities WHERE id=?').get(identity.id);
        const uuids = [...new Set([...(existing ? decode(existing.uuids) : []), ...(identity.uuids || [identity.uuid])])];
        const liveIds = [...new Set(identity.uuids || [identity.uuid])];
        // Subjects retain their cohort across UUID and segment changes.
        // A pre-first-window annotation is consumed once, for the first subject.
        const key = 'subject:' + identity.generation;
        const pending = liveIds.map(uuid => this.get('annotation:' + uuid))
            .find(item => item && (!item.generation || item.generation === identity.generation));
        const annotation = this.get(key) || pending || (existing ? decode(existing.annotation) : {});
        if (annotation.cohort) this.set(key, annotation);
        for (const uuid of liveIds) {
            const labels = this.get('annotation:' + uuid);
            if (labels && !labels.generation) this.set('annotation:' + uuid, { ...labels, generation: identity.generation });
            this.set('current:' + uuid, identity.generation);
            this.set('segment:' + uuid, identity.segment);
        }
        this.db.prepare(`INSERT INTO identities VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET uuids=excluded.uuids,lastSeen=excluded.lastSeen,annotation=excluded.annotation`)
            .run(identity.id, identity.accountHash, identity.generation, identity.segment, encode(uuids), encode(annotation), now, now);
    }
    claimWindow(slot, token, now) {
        return this.db.transaction(() => {
            this.assertOwner(token, now);
            return this.db.prepare("INSERT OR IGNORE INTO windows VALUES (?,?,'running')").run(slot, token).changes === 1;
        }).immediate();
    }
    preclaim(identity, slot, challenges, token, now) {
        return this.db.transaction(() => {
            this.assertOwner(token, now);
            if (challenges.length !== 3 || new Set(challenges).size !== 3) throw qualityError('INVALID_BUDGET');
            if (this.db.prepare('SELECT 1 FROM claims WHERE identity=? AND slot=?').get(identity, slot)) return false;
            for (const challenge of challenges) this.db.prepare("INSERT INTO claims VALUES (?,?,?,'reserved_unknown')").run(identity, slot, challenge);
            return true;
        }).immediate();
    }
    claimResult(identity, slot, challenge, status, attempt) {
        if (!['dispatching', 'dispatch_failed', 'complete', 'invalid', 'capacity', 'error', 'cancelled', 'missing'].includes(status)) throw qualityError('INVALID_STATUS');
        // No schema migration: the counter and claim transition commit together.
        // A legacy failed claim without a counter cannot authorize a retry.
        return this.db.transaction(() => {
            const key = 'claim-attempt:' + qualityHash(encode([identity, slot, challenge]));
            const previous = this.get(key, 0);
            const row = this.db.prepare('SELECT status FROM claims WHERE identity=? AND slot=? AND challenge=?').get(identity, slot, challenge);
            if (status === 'dispatching') {
                if (!Number.isInteger(attempt) || attempt < 1 || attempt > 1 + QUALITY_RETRIES) throw qualityError('INVALID_BUDGET');
                const allowed = previous === 0 ? row?.status === 'reserved_unknown' : ['dispatch_failed', 'invalid'].includes(row?.status);
                if (!allowed || attempt !== previous + 1) throw qualityError('DUPLICATE_SEND');
                this.set(key, attempt);
            } else if (attempt !== undefined && (attempt !== previous || !row
                || !['reserved_unknown', 'dispatching', 'dispatch_failed', 'invalid'].includes(row.status))) throw qualityError('DUPLICATE_SEND');
            const changed = this.db.prepare('UPDATE claims SET status=? WHERE identity=? AND slot=? AND challenge=?').run(status, identity, slot, challenge);
            if (changed.changes !== 1) throw qualityError('DUPLICATE_SEND');
        }).immediate();
    }
    closeUnsentClaims(identity, slot, challenges, token, now) {
        return this.db.transaction(() => {
            this.assertOwner(token, now);
            for (const challenge of challenges) {
                const key = 'claim-attempt:' + qualityHash(encode([identity, slot, challenge]));
                if (this.get(key, 0) !== 0) continue;
                // Only these exact later questions, still reserved and never
                // dispatched, are known missing. Unknown claims stay unknown.
                this.db.prepare("UPDATE claims SET status='missing' WHERE identity=? AND slot=? AND challenge=? AND status='reserved_unknown'")
                    .run(identity, slot, challenge);
            }
        }).immediate();
    }
    safeResult(result) {
        const allowed = ['matched', 'mismatch', 'low_confidence', 'invalid', 'capacity', 'error', 'missing', 'cancelled', 'identity_conflict'];
        if (!allowed.includes(result.kind)) throw qualityError('INVALID_RESULT');
        // Whitelist at the durable boundary: no response text, credentials, errors or addresses.
        const safe = { kind: result.kind, bankHash: QUALITY_BANK_HASH, policy: QUALITY_POLICY, model: QUALITY_MODEL };
        // Retain only known stages, never a raw upstream message or arbitrary error code.
        if (['INSUFFICIENT_CONFIDENCE', 'INVALID_SAMPLE', 'SIDECAR_REQUIRED', 'QUALITY_PROCESS_UNAVAILABLE', 'QUALITY_GUARD_DENIED', 'VERIFIED_PROXY_REQUIRED',
            'PROXY_GEO_UNVERIFIED', 'PROXY_DRIFT', 'CAPACITY_DRIFT', 'CAPACITY_UNAVAILABLE', 'ACCOUNT_BUSY', 'ACCOUNT_DEADLINE', 'CANCELLED',
            'INVALID_REQUEST', 'TIMEOUT', 'TRANSPORT_REJECTED', 'TRANSPORT_ERROR',
            'RESPONSE_TOO_LARGE', 'INCOMPLETE_WIRE', 'INVALID_WIRE', 'INVALID_TERMINAL', 'INVALID_OUTPUT',
            'EMPTY_OUTPUT', 'POST_TERMINAL_EVENT', 'DUPLICATE_OUTPUTS', 'COORDINATION_UNAVAILABLE', 'IDENTITY_DRIFT', 'IDENTITY_UNPROVEN', 'CREDENTIAL_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE',
            'PROVIDER_RPM_LIMIT_EXCEEDED', 'AUTH_REQUIRED', 'QUOTA_UNKNOWN', 'QUOTA_EXHAUSTED', 'QUOTA_STALE',
            'UNHEALTHY', 'SOL_DISABLED', 'DISABLED', 'IDENTITY_CONFLICT', 'INVALID_TARGET', 'COOLDOWN'].includes(result.reason)) safe.reason = result.reason;
        if (['not_sent','dispatch_failed','invalid','complete','unknown'].includes(result.stage)) safe.stage = result.stage;
        for (const [key, limit] of [['dispatched', QUALITY_MAX_REQUESTS], ['completed', 3]]) {
            if (Number.isInteger(result[key]) && result[key] >= 0 && result[key] <= limit) safe[key] = result[key];
        }
        if (validModel(result.prediction)) safe.prediction = result.prediction;
        if (Array.isArray(result.top3)) {
            const ranking = result.top3.slice(0, 3);
            if (ranking.length && ranking[0]?.model === safe.prediction && ranking[0]?.probability === result.probability
                && ranking.every((r, i) => validModel(r?.model) && Number.isFinite(r.probability)
                    && r.probability >= 0 && r.probability <= (i ? ranking[i - 1].probability : 1))) {
                safe.top3 = ranking.map(({ model, probability }) => ({ model, probability }));
            }
        }
        for (const key of ['probability', 'margin']) if (Number.isFinite(result[key])) safe[key] = result[key];
        for (const key of ['observedOutputTokens', 'maxObservedOutputTokens']) if (Number.isSafeInteger(result[key]) && result[key] >= 0) safe[key] = result[key];
        if (Array.isArray(result.diagnostics)) {
            const seen = new Set();
            safe.diagnostics = result.diagnostics.slice(0, 3).flatMap(value => {
                if (!value || !Number.isInteger(value.challengeIndex) || value.challengeIndex < 1 || value.challengeIndex > 3 || seen.has(value.challengeIndex)) return [];
                seen.add(value.challengeIndex);
                const enums = this.safeResult({ kind: 'error', reason: value.reason, stage: value.stage });
                const attempts = Number.isInteger(value.attempts) && value.attempts >= 0 && value.attempts <= QUALITY_RETRIES + 1
                    ? value.attempts : undefined;
                const retryReasons = Array.isArray(value.retryReasons)
                    ? value.retryReasons.slice(0, QUALITY_RETRIES).filter(code => QUALITY_RETRYABLE.includes(code)) : [];
                return [{ challengeIndex: value.challengeIndex, ...safeQualityDiagnostic(value),
                    ...(attempts !== undefined ? { attempts } : {}), ...(retryReasons.length ? { retryReasons } : {}),
                    ...(enums.reason ? { reason: enums.reason } : {}), ...(enums.stage ? { stage: enums.stage } : {}) }];
            });
        }
        return safe;
    }
    observation(identity, slot, at, result) {
        const safe = this.safeResult(result);
        if (isPolicyPlaceholder(safe)) {
            const previous = this.db.prepare('SELECT result FROM observations WHERE identity=? AND atMs<=? ORDER BY slot,atMs').all(identity, at).map(row => decode(row.result));
            // Derive internally from the same identity/segment, never from an
            // externally supplied policy. Existing rows are never rewritten.
            safe.policy = recordedPolicies(previous)[0] || QUALITY_POLICY;
        }
        this.db.prepare('INSERT OR IGNORE INTO observations VALUES (?,?,?,?)').run(identity, slot, at, encode(safe));
    }
    finishWindow(slot, token) { this.db.prepare("UPDATE windows SET status='finished' WHERE slot=? AND owner=?").run(slot, token); }
    recordBusiness(events, { id, at, stamp } = {}) {
        this.db.transaction(() => {
            if (!id || !Number.isFinite(at)) return;
            if (!this.db.prepare('INSERT OR IGNORE INTO events VALUES (?,?)').run(qualityHash(id), at).changes) return;
            if (stamp) {
                const key = `source:${stamp.workerId}`;
                const source = this.get(key);
                const same = source?.boot === stamp.boot;
                const contiguous = same && stamp.sequence === source.sequence + 1;
                if (!same || stamp.sequence > source.sequence) this.set(key, { boot: stamp.boot, sequence: stamp.sequence,
                    from: contiguous ? source.from : at, at });
            }
            for (const event of events) {
                if (!event.identity || !event.id || !Number.isFinite(event.at)) continue;
                const values = ['input', 'output', 'cached'].map(key => Number.isSafeInteger(event[key]) && event[key] >= 0 ? event[key] : null);
                this.db.prepare('INSERT OR IGNORE INTO business VALUES (?,?,?,?,?,?,?,?)')
                    .run(qualityHash(event.id), event.identity, event.at, 1, ...values, values.every(v => v !== null) ? 1 : 0);
            }
        }).immediate();
    }
    recordFleetWatermarks(values, at, controlAt = at) {
        // Remember every discovered source for this coverage session. A smaller
        // later report cannot silently redefine fleet-wide coverage.
        const sessionAt = this.get('coverageSession')?.startedAt ?? null;
        const previous = this.get('coverageSources');
        const ids = new Set(previous?.sessionAt === sessionAt ? previous.ids : []);
        for (const value of Array.isArray(values) ? values : []) if (/^[\w-]{1,128}$/.test(value?.workerId || '')) ids.add(value.workerId);
        this.set('coverageSources', { sessionAt, ids: [...ids] });
        if (!Array.isArray(values) || !values.length) { this.set('fleetWatermarks', { at, values: [] }); return; }
        const safe = values.map(value => { const v = value || {}; return ({ workerId: String(v.workerId || ''), boot: String(v.boot || ''), sequence: v.sequence,
            pending: v.pending, startedAt: v.startedAt, at: v.at, inFlight: v.inFlight, pendingHooks: v.pendingHooks,
            spooled: v.spooled, dropped: v.dropped, pendingEvicted: v.pendingEvicted, pendingExpired: v.pendingExpired }); });
        this.db.transaction(() => {
            for (const v of safe) {
                if (!/^[\w-]{1,128}$/.test(v.workerId) || !/^[\w-]{1,128}$/.test(v.boot)
                    || !Number.isSafeInteger(v.sequence) || v.sequence < 0) continue;
                const source = this.get(`source:${v.workerId}`);
                // First discovery establishes a new observed range, never
                // retroactively certifies earlier volume or a prior process.
                if (!source || source.boot !== v.boot) this.set(`source:${v.workerId}`, {
                    boot: v.boot, sequence: v.sequence, from: at, at });
            }
            this.set('fleetWatermarks', { at, controlAt, values: safe });
        }).immediate();
    }
    inputGap(at, identity = '', startAt = at) {
        // A terminal with unknown timing may have completed anywhere between
        // request start and receipt. Retain the latest unbounded upper bound.
        if (!Number.isFinite(startAt) || startAt < at) {
            const key = 'unboundedGap:' + identity;
            this.set(key, Math.max(at, this.get(key, 0)));
        } else this.db.prepare('INSERT OR IGNORE INTO input_gaps VALUES (?,?)').run(identity, at);
    }
    businessCoverageFor(from, to, now, identity = '') {
        const fleet = this.get('fleetWatermarks');
        const session = this.get('coverageSession');
        const sources = this.get('coverageSources');
        if (![from, to, now, session?.startedAt, fleet?.at, fleet?.controlAt].every(Number.isFinite)
            || fleet.controlAt < to || fleet.controlAt > now || now - fleet.controlAt > 15000
            || this.get('unboundedGap:', -1) >= from || this.get('unboundedGap:' + identity, -1) >= from || from > to || to > now
            || session.startedAt > from || !fleet?.values?.length || fleet.at > now || now - fleet.at > 15000
            || sources?.sessionAt !== session.startedAt || !sources.ids?.length || sources.ids.length !== fleet.values.length
            || this.db.prepare("SELECT 1 FROM input_gaps WHERE identity IN ('',?) AND atMs BETWEEN ? AND ? LIMIT 1").get(identity,from,to)
            || this.get('lastUnsequencedBusinessAt', 0) >= from && !this.get('scopedGaps', false)) return false;
        const workers = new Set();
        return fleet.values.every(v => {
            if (workers.has(v.workerId) || !sources.ids.includes(v.workerId) || !/^[\w-]{1,128}$/.test(v.workerId || '')
                || !/^[\w-]{1,128}$/.test(v.boot || '') || !Number.isSafeInteger(v.sequence) || v.sequence < 0) return false;
            workers.add(v.workerId);
            const source = this.get(`source:${v.workerId}`);
            return source?.boot === v.boot && Number.isFinite(source.from) && source.from <= from && source.sequence === v.sequence
                && Number.isFinite(source.at) && source.at >= source.from && source.at <= v.at
                && Number.isFinite(v.startedAt) && v.startedAt <= from
                && Number.isFinite(v.at) && v.at >= to && v.at <= now && now - v.at <= 15000
                && [v.pending, v.inFlight, v.pendingHooks, v.spooled, v.dropped, v.pendingEvicted, v.pendingExpired].every(n => n === 0);
        });
    }
    annotate(uuid, value) {
        if (!/^[\w-]{1,128}$/.test(uuid) || !['normal-control', 'excluded', 'watch', 'unassigned'].includes(value.cohort)
            || (value.label && !/^[\p{L}\p{N} _.-]{1,32}$/u.test(value.label))) throw qualityError('INVALID_ANNOTATION');
        const generation = this.get('current:' + uuid);
        if (value.generation && generation !== value.generation) throw qualityError('IDENTITY_DRIFT');
        const annotation = { cohort: value.cohort, label: value.label || '', priorFluctuation: value.priorFluctuation === true };
        this.db.transaction(() => {
            this.set('annotation:' + uuid, { ...annotation, generation });
            if (generation) {
                this.set('subject:' + generation, annotation);
                this.db.prepare('UPDATE identities SET annotation=? WHERE generation=?').run(encode(annotation), generation);
            }
        }).immediate();
    }
    summary(now = Date.now()) {
        const identities = this.db.prepare('SELECT * FROM identities ORDER BY firstSeen,id').all().map(row => {
            const records = this.db.prepare('SELECT slot,atMs,result FROM observations WHERE identity=? AND atMs<=? ORDER BY slot').all(row.id, now)
                .map(r => ({ window: r.slot, at: r.atMs, ...decode(r.result) }));
            const annotation = decode(row.annotation);
            const history = qualityHistory(records, annotation, now);
            const cutoff = history.firstAnomalyAt ?? now;
            const earliest = this.db.prepare('SELECT MIN(atMs) at FROM business WHERE identity=? AND atMs<=?').get(row.id, cutoff).at;
            const sum = this.db.prepare('SELECT COUNT(*) requests,COALESCE(SUM(input),0) input,COALESCE(SUM(output),0) output,COALESCE(SUM(cached),0) cached,MIN(known) allKnown FROM business WHERE identity=? AND atMs>=? AND atMs<=?');
            const exposureFor = (from, to) => {
                const result = sum.get(row.id, from, to);
                return { ...result, from, cutoff: to, monitoredFrom: row.firstSeen, baselineAt: history.baselineAt,
                    beforeBaselineUnknown: history.baselineAt === null || from < history.baselineAt,
                    coverage: this.businessCoverageFor(from, to, now, row.id)
                        && (result.requests === 0 || result.allKnown === 1) ? 'known' : 'unknown' };
            };
            const policies = recordedPolicies(records);
            const lastValidConclusion = [...records].reverse().find(record => ['matched', 'mismatch', 'low_confidence'].includes(record.kind)
                && (record.completed === undefined || record.completed === 3)) || null;
            return { id: row.id, uuids: decode(row.uuids), generation: row.generation, segment: row.segment, policies,
                firstSeen: row.firstSeen, lastSeen: row.lastSeen, history, records, lastValidConclusion,
                exposure: exposureFor(Math.min(row.firstSeen, earliest ?? row.firstSeen), cutoff),
                afterBaselineExposure: history.baselineAt === null ? null
                    : exposureFor(history.baselineAt, history.firstAfterBaseline ?? now) };
        });
        const segments = [...new Set(identities.map(i => i.segment))].map(segment => ({ segment,
            policies: [...new Set(identities.filter(i => i.segment === segment).flatMap(i => i.policies))],
            retention: qualityRetention(identities.filter(i => i.segment === segment), now) }));
        const cohortKey = i => i.history.annotation?.priorFluctuation
            || (i.history.baselineAt !== null && i.history.firstAnomalyAt !== null && i.history.firstAnomalyAt < i.history.baselineAt)
            ? 'prior-fluctuation' : i.history.annotation?.cohort || 'unassigned';
        const cohorts = [...new Set(identities.map(cohortKey))].map(cohort => ({ cohort,
            retention: qualityRetention(identities.filter(i => cohortKey(i) === cohort), now) }));
        const currentBindings = Object.create(null);
        for (const item of identities) for (const uuid of item.uuids) {
            if (this.get('current:' + uuid) === item.generation && this.get('segment:' + uuid) === item.segment) {
                currentBindings[uuid] = { generation: item.generation, segment: item.segment };
            }
        }
        return { currentBindings, at: now, model: QUALITY_MODEL, policy: QUALITY_POLICY, bankHash: QUALITY_BANK_HASH, estimatesOnly: true, retentionScope: 'all_historical_segments', transportLimits: QUALITY_TRANSPORT_LIMITS, segments, cohorts,
            identities, retention: qualityRetention(identities, now), businessCoverage: {
                known: identities.length > 0 && identities.every(i => i.exposure.coverage === 'known'),
                reason: 'PER_SOURCE_SEQUENCE_AND_QUIESCENT_WATERMARK_REQUIRED', at: this.get('fleetWatermarks')?.at || null },
            reservedUnknown: this.db.prepare("SELECT COUNT(*) count FROM claims WHERE status IN ('reserved_unknown','dispatching')").get().count };
    }
    close() { this.db.close(); }
}
