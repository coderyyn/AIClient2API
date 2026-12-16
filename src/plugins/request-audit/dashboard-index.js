import { randomUUID } from 'node:crypto';
import { DashboardReader, readRecord } from './dashboard-reader.js';
import { withChannelCost } from './channel-cost.js';
import { aggregateMinute, aggregateWindow, categories, matches, projectRequest } from './dashboard-metrics.js';

const MINUTE = 60_000;
const floorMinute = at => Math.floor(at / MINUTE) * MINUTE;
const iso = at => new Date(at).toISOString();
const expired = () => Object.assign(new Error('Dashboard snapshot expired'), { statusCode: 409 });
const fields = ['models', 'providers', 'keys', 'outcomes'];
const options = () => Object.fromEntries(fields.map(key => [key, new Set()]));
const blank = aggregateMinute([], {});
const maxOptions = 1000;

function addOptions(choices, row) {
    for (const name of row.models) choices.models.add(name);
    choices.providers.add(row.provider);
    choices.keys.add(row.keyHash);
    choices.outcomes.add(row.outcome);
}

function present(row) {
    const { requestId, model, provider, keyHash, outcome, httpStatus, reason, errorClass,
        retries, switches, durationMs, firstOutputMs } = row;
    return { id:String(row.seq), requestId, at:iso(row.at), model, provider, keyHash,
        outcome, httpStatus, reason, errorClass, retries, switches, durationMs, firstOutputMs };
}

// Each version holds only a high-water mark and filters. Appends (including
// late arrivals) never change its membership; destructive changes expire it.
export class DashboardIndex {
    constructor({ maxRows = 150_000, ...options } = {}) {
        this.reader = new DashboardReader(options);
        this.maxRows = maxRows;
        this.buckets = new Map();
        this.byRequest = new Map();
        this.byEvent = new Map();
        this.versions = new Map();
        this.sequence = 0;
        this.horizon = 20;
        this.evicted = 0;
        this.omittedThrough = -Infinity;
        this.indexedAt = null;
    }

    expire(minute) {
        for (const [key, snapshot] of this.versions) {
            if (minute >= snapshot.since && minute < snapshot.until) this.versions.delete(key);
        }
    }

    remove(row) {
        this.byRequest.delete(row.requestId);
        if (row.eventId) this.byEvent.delete(row.eventId);
        const minute = floorMinute(row.at);
        const bucket = this.buckets.get(minute);
        bucket.rows.delete(row.requestId);
        bucket.cache.clear();
        bucket.options = null;
        if (!bucket.rows.size) this.buckets.delete(minute);
    }

    drop(minute, evict = false) {
        const bucket = this.buckets.get(minute);
        if (evict) {
            this.omittedThrough = Math.max(this.omittedThrough, minute);
            this.evicted += bucket.rows.size;
        }
        this.expire(minute);
        for (const row of bucket.rows.values()) this.remove(row);
    }

    invalidate(file) {
        for (const [minute,bucket] of this.buckets) {
            for (const row of bucket.rows.values()) {
                if (row.location.file !== file) continue;
                this.expire(minute);
                this.remove(row);
            }
        }
    }

    append(event, location) {
        let row;
        try { row = projectRequest(event); } catch { return false; }
        if (!row || row.at < this.cutoff) return true;
        if (row.at > this.now + MINUTE) return false;
        const minute = floorMinute(row.at);
        // A replay may have a newer processing timestamp. Prefer the first
        // recorded terminal event regardless of file traversal order.
        const eventId = typeof event.eventId === 'string' && event.eventId.length <= 320
            && event.eventId !== 'request-audit:' + row.requestId ? event.eventId : null;
        const prior = this.byRequest.get(row.requestId) || (eventId && this.byEvent.get(eventId));
        if (prior) {
            if (prior.recorded <= row.recorded) return true;
            this.expire(floorMinute(prior.at));
            this.remove(prior);
        }
        if (this.byRequest.size >= this.maxRows) {
            const oldest = Math.min(...this.buckets.keys());
            if (minute <= oldest) {
                this.evicted++;
                this.omittedThrough = Math.max(this.omittedThrough, minute);
                return true;
            }
            this.drop(oldest, true);
        }
        row.seq = ++this.sequence;
        row.location = location;
        row.eventId = eventId;
        let bucket = this.buckets.get(minute);
        if (!bucket) {
            bucket = { rows:new Map(), cache:new Map(), options:options(), latest:row.at };
            this.buckets.set(minute,bucket);
        }
        bucket.rows.set(row.requestId,row);
        bucket.latest = Math.max(bucket.latest, row.at);
        bucket.cache.clear();
        if (bucket.options) addOptions(bucket.options,row);
        this.byRequest.set(row.requestId,row);
        if (eventId) this.byEvent.set(eventId,row);
        return true;
    }

    async overview(filters = {}, now = Date.now(), { paused = false, reuse = false } = {}) {
        const minutes = filters.minutes || 20;
        this.now = now;
        this.cutoff = floorMinute(now) - 364 * MINUTE;
        for (const minute of this.buckets.keys()) if (minute < this.cutoff) this.drop(minute);
        for (const [key,snap] of this.versions) if (now - snap.created > 300_000) this.versions.delete(key);
        const oldHorizon = this.horizon;
        if (!paused) this.horizon = Math.max(minutes, this.horizon);
        let scannedBytes = 0;
        if (!paused && (!reuse || !this.lastScan || oldHorizon < minutes)) {
            this.lastScan = await this.reader.scan(floorMinute(now) - (this.horizon + 4) * MINUTE,
                (event, position) => this.append(event, position), file => this.invalidate(file));
            scannedBytes = this.lastScan.scannedBytes;
            this.indexedAt = now;
        }
        const until = this.indexedAt ?? now;
        const since = floorMinute(until-1) - (minutes-1)*MINUTE;
        const version = randomUUID();
        const filterKey = JSON.stringify([filters.model,filters.provider,filters.keyHash,filters.outcome]);
        const points = [], aggregates = [], choices = options();
        for (let minute = since; minute < until; minute += MINUTE) {
            const bucket = this.buckets.get(minute);
            let stats = blank;
            if (bucket) {
                const full = bucket.latest < until;
                const rows = full ? bucket.rows.values() : [...bucket.rows.values()].filter(row => row.at < until);
                if (!bucket.options) {
                    bucket.options = options();
                    for (const row of bucket.rows.values()) addOptions(bucket.options,row);
                }
                if (full) {
                    for (const key of fields) for (const item of bucket.options[key]) choices[key].add(item);
                } else {
                    for (const row of rows) addOptions(choices,row);
                }
                stats = full && bucket.cache.get(filterKey);
                if (!stats) {
                    stats = aggregateMinute(rows,filters);
                    if (full) {
                        if (bucket.cache.size >= 3) bucket.cache.delete(bucket.cache.keys().next().value);
                        bucket.cache.set(filterKey,stats);
                    }
                }
            }
            aggregates.push(stats);
            points.push({ minute:iso(minute), ...stats.counts });
        }
        const {summary, captureFailures, timestampFallbacks} = aggregateWindow(aggregates);
        const {skippedLines = 0, backlogBytes = 0, pendingLine = false, updating = false} = this.lastScan || {};
        const evicted = this.omittedThrough >= since ? this.evicted : 0;
        const partial = Boolean(updating || skippedLines || evicted || captureFailures || pendingLine || paused);
        const limited = fields.some(key => choices[key].size > maxOptions);
        for (const key of fields) choices[key] = Array.from(choices[key]).slice(0,maxOptions).sort();
        if (this.versions.size >= 96) this.versions.delete(this.versions.keys().next().value);
        this.versions.set(version, { since, until, seq:this.sequence, filters, created:now, expires:Date.now()+300_000 });
        return { version, since:iso(since), until:iso(until), options:choices, summary, points,
            meta:{ source:'audit_jsonl', partial, updating:updating && !paused, stale:paused,
                indexedAt:this.indexedAt == null ? null : iso(this.indexedAt), skippedLines, pendingLine, evicted,
                scannedBytes, backlogBytes, captureFailures, timestampFallbacks, optionsLimited:limited } };
    }

    *selected(version, minute, category = 'requests') {
        const snap = this.versions.get(version);
        if (!snap || snap.expires <= Date.now()) throw expired();
        const start = minute ? Date.parse(minute) : snap.since;
        if (!Number.isFinite(start) || start < snap.since || start >= snap.until || start % MINUTE !== 0 || !Object.hasOwn(categories,category))
            throw Object.assign(new Error('Invalid dashboard filter'), {statusCode:400});
        const end = minute ? start : floorMinute(snap.until-1);
        for (let t = end; t >= start; t -= MINUTE) {
            const bucket = this.buckets.get(t);
            if (!bucket) continue;
            const rows = [];
            for (const row of bucket.rows.values()) {
                if (row.seq <= snap.seq && row.at < snap.until && !row.captureFailed
                    && matches(row,snap.filters) && categories[category](row)) rows.push(row);
            }
            yield rows;
        }
    }

    requests({version, minute, category, offset = 0, limit = 50}) {
        let total = 0;
        const requests = [];
        for (const rows of this.selected(version,minute,category)) {
            if (total + rows.length > offset && requests.length < limit) {
                rows.sort((a,b) => b.at-a.at || b.seq-a.seq);
                const start = Math.max(0,offset-total);
                requests.push(...rows.slice(start, start + limit-requests.length).map(present));
            }
            total += rows.length;
        }
        return {total, requests};
    }

    async detail({version, id}) {
        for (const rows of this.selected(version)) {
            const match = rows.find(row => String(row.seq) === id);
            if (!match) continue;
            const event = await readRecord(match.location).catch(() => { throw expired(); });
            if (event.requestId !== match.requestId || Date.parse(event.timestamp) !== match.recorded) throw expired();
            // The dashboard can only open a row selected by this snapshot.
            // Content captures are separate and never included by this route.
            const allowed = ['requestId','timestamp','detailLevel','exceptionReason','request','account',
                'status','response','routing','failure','attempts','usage','cost','runtime','network',
                'parameters','providerRpmRejections','providerPolicyRejections','contextBreakdown'];
            const request = Object.fromEntries(allowed.filter(k => Object.hasOwn(event,k)).map(k => [k,event[k]]));
            request.potluckKey = { hash:match.keyHash === 'unknown' ? null : match.keyHash, name:event.potluckKey?.name };
            return { request: withChannelCost(request) };
        }
        throw expired();
    }
}
