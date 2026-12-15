// Pure offline model: no imports, clock, IO, application boot, or real identities.
const MATRIX = [
    ['A1', 6, 5, 6, 3], ['A2', 6, 6, 6, 3], ['B1', 6, 4, 6, 3],
    ['B2', 8, 3, 8, 3], ['B3', 52, 4, 52, 21], ['B4', 50, 11, 50, 21],
    ['B5', 8, 3, 8, 4], ['C1', 8, 2, 8, 4], ['C2', 8, 5, 8, 5],
    ['C3', 6, 6, 6, 3], ['C4', 8, 6, 8, 5], ['D1', 48, 7, 48, 25]
];
export const SCENARIOS = Object.freeze(['baseline', 'latency_12_32', 'images_probes', 'b_reset',
    'b_expiry', 'd_hotspot', 'slow_body', 'disconnect', 'retry_storm', 'congestion', 'egress_outage', 'completion_check', 'extreme_tail', 'admission_burst']);
export const POLICIES = Object.freeze({ totalMs: 110000, firstCheckMs: 40000, rpm: 180,
    maxAttempts: 2, probePool: 4, probePerAccount: 1, retryRpm: 60, retryExitRpm: 18,
    retryConcurrent: 4, retryExitConcurrent: 2, reserveNormalSlots: 1, queueWaitMs: 20000, queueLimit: 1200 });

export function candidate(phase = 'phase1') {
    if (!['current', 'phase1', 'phase2'].includes(phase)) throw new Error('Unknown phase');
    const accounts = MATRIX.map(([id, luna, nonLuna, total, weight]) => {
        if (phase === 'phase2' && /^[AC]/.test(id)) { luna += 2; total += 2; }
        if (phase === 'current') {
            // The reference snapshot had no class sublimits and uniform weights.
            luna = nonLuna = null;
            weight = 1;
            if (['B3', 'B4', 'D1'].includes(id)) total = null;
        }
        return { id, group: id[0], exit: id[0], luna, nonLuna, total, weight,
            nonLunaText: ['A1', 'A2', 'B1'].includes(id) };
    });
    return { phase, accounts, sharedLimit: phase === 'current' ? null : phase === 'phase1' ? 214 : 226 };
}

const EVENT_KEYS = new Set(['atMs', 'kind', 'firstMs', 'durationMs', 'bodyMs', 'cancelAfterMs',
    'faultMs', 'preferredAccount', 'pinAccount', 'safeToReplay', 'outcomes']);
const OUTCOMES = new Set(['complete', 'safe_failure', 'partial_failure', 'http200_incomplete',
    'invalid_terminal', 'empty', 'truncated']);
export function validateEvents(events) {
    if (!Array.isArray(events) || events.length > 100000) throw new Error('Expected at most 100000 sanitized events');
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        const fail = () => { throw new Error(`Invalid sanitized event at index ${i}; see schema (values suppressed)`); };
        if (!e || Object.getPrototypeOf(e) !== Object.prototype || Object.keys(e).some(k => !EVENT_KEYS.has(k))) fail();
        if (!['luna', 'nonLuna', 'image', 'probe'].includes(e.kind)) fail();
        for (const k of ['atMs', 'firstMs', 'durationMs']) if (!Number.isFinite(e[k]) || e[k] < 0 || e[k] > 3600000) fail();
        if (e.atMs >= 1800000 || e.firstMs > e.durationMs) fail();
        for (const k of ['bodyMs', 'cancelAfterMs', 'faultMs']) {
            if (e[k] !== undefined && (!Number.isFinite(e[k]) || e[k] < 0 || e[k] > 3600000)) fail();
        }
        if (e.preferredAccount !== undefined && !MATRIX.some(a => a[0] === e.preferredAccount)) fail();
        for (const k of ['pinAccount', 'safeToReplay']) if (e[k] !== undefined && typeof e[k] !== 'boolean') fail();
        if (e.pinAccount && !e.preferredAccount) fail();
        if (e.outcomes !== undefined && (!Array.isArray(e.outcomes) || !e.outcomes.length || e.outcomes.length > 2
            || e.outcomes.some(v => !OUTCOMES.has(v)))) fail();
    }
    return events;
}

// 1000 equally weighted ranks. Three linear segments [0,499], [500,949],
// [950,999] pin nearest-rank P50/P95. Solve the low endpoint from the mean.
// Historical 168/200 are CONCURRENT SLOTS, not service-time seconds.
function duration(i, afternoon = false) {
    const [mean, p50, p95, high] = afternoon ? [12320, 11680, 20100, 25000] : [13490, 13370, 21490, 26000];
    const low = (mean * 1000 - 450 * (p50 + p95) / 2 - 50 * (p95 + high) / 2) * 2 / 500 - p50;
    const u = (i * 73) % 1000;
    return Math.round(u < 500 ? low + (p50 - low) * u / 499
        : u < 950 ? p50 + (p95 - p50) * (u - 500) / 449 : p95 + (high - p95) * (u - 950) / 49);
}
export function syntheticEvents(scenario = 'baseline') {
    if (!SCENARIOS.includes(scenario)) throw new Error('Unknown scenario');
    const events = [];
    for (let i = 0; i < 18000; i++) {
        const e = { atMs: i * 100, kind: 'luna', firstMs: 500, durationMs: duration(i) };
        if (scenario === 'latency_12_32') e.durationMs = duration(i, true);
        if (scenario === 'd_hotspot' && i % 5 !== 0) e.preferredAccount = 'D1';
        if (scenario === 'slow_body' && i % 10 === 0) e.bodyMs = i % 100 === 0 ? 115000 : 50000;
        if (scenario === 'disconnect' && i % 10 === 0) {
            e.cancelAfterMs = i % 100 === 0 ? 200 : 2000;
            if (i % 100 === 0) e.bodyMs = 50000;
        }
        if (scenario === 'retry_storm' && i % 4 === 0) {
            e.firstMs = 2000; e.durationMs = Math.max(3000, e.durationMs); e.faultMs = 1000;
            e.outcomes = ['safe_failure', i % 8 === 0 ? 'safe_failure' : 'complete'];
        }
        if (scenario === 'congestion') e.durationMs *= 4;
        if (scenario === 'extreme_tail' && i % 20 === 0) e.durationMs = i % 40 === 0 ? 180000 : 240000;
        if (scenario === 'admission_burst') { e.atMs = Math.floor(i / 600) * 60000; e.durationMs = 240000; }
        if (scenario === 'completion_check' && i % 20 === 0) {
            e.firstMs = 55000; e.durationMs = 65000; e.safeToReplay = i % 40 === 0;
        }
        events.push(e);
        // Extra non-Luna envelope: waves of 20 concurrent-demand requests every
        // 15s, each needing 10s (80/min). This chosen timing is NOT historical RPM.
        if (i % 150 === 0) for (let n = 0; n < 20; n++) events.push({ atMs: i * 100, kind: 'nonLuna', firstMs: 600, durationMs: 10000 });
        if (scenario === 'images_probes' && i % 20 === 0) {
            events.push({ atMs: i * 100, kind: 'image', firstMs: 1500, durationMs: 30000, safeToReplay: false });
        }
        if (scenario === 'images_probes' && i % 150 === 0) {
            for (const [id] of MATRIX) events.push({ atMs: i * 100, kind: 'probe', firstMs: 1000,
                durationMs: 4000, preferredAccount: id, pinAccount: true, safeToReplay: false });
        }
    }
    return events.sort((a, b) => a.atMs - b.atMs);
}

class Heap {
    data = [];
    earlier(a, b) { return a.t < b.t || (a.t === b.t && a.order < b.order); }
    push(e) {
        const d = this.data; d.push(e); let i = d.length - 1;
        while (i) { const p = (i - 1) >> 1; if (!this.earlier(e, d[p])) break; d[i] = d[p]; i = p; }
        d[i] = e;
    }
    pop() {
        const d = this.data, result = d[0], end = d.pop();
        if (d.length) {
            let i = 0;
            while (true) {
                let c = i * 2 + 1; if (c >= d.length) break;
                if (c + 1 < d.length && this.earlier(d[c + 1], d[c])) c++;
                if (!this.earlier(d[c], end)) break;
                d[i] = d[c]; i = c;
            }
            d[i] = end;
        }
        return result;
    }
    peek() { return this.data[0]; }
}
const quantile = (v, p) => v.length ? [...v].sort((a, b) => a - b)[Math.max(0, Math.ceil(v.length * p) - 1)] : null;
const round = n => Math.round(n * 1000) / 1000;
const ratio = (n, d) => d ? round(n / d) : null;
const within = (n, limit) => limit === null || n < limit;
const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
const trim = (v, t) => { while (v.length && v[0] <= t - 60000) v.shift(); };
function counters() {
    return { offered: 0, admitted: 0, rejected: 0, completed: 0, failed: 0, attempts: 0,
        retries: 0, attemptedRequests: 0, failureReasons: {}, rejectionReasons: {}, queue: [],
        retryQueue: [], terminal: [], completeLatency: [], firstQueue: [], noAttemptQueue: [] };
}
function summarized(s) {
    const { queue, retryQueue, terminal, completeLatency, firstQueue, noAttemptQueue, ...result } = s;
    return { ...result, completionPerOffered: ratio(s.completed, s.offered), completionPerAdmitted: ratio(s.completed, s.admitted),
        attemptAmplificationPerOffered: ratio(s.attempts, s.offered), attemptAmplificationPerAttempted: ratio(s.attempts, s.attemptedRequests),
        queueP95Ms: quantile(queue, .95), firstQueueP95Ms: quantile(firstQueue, .95), retryQueueP95Ms: quantile(retryQueue, .95),
        noAttemptQueueP95Ms: quantile(noAttemptQueue, .95), terminalP95Ms: quantile(terminal, .95), terminalP99Ms: quantile(terminal, .99),
        completedP95Ms: quantile(completeLatency, .95), completedP99Ms: quantile(completeLatency, .99), completedMaxMs: quantile(completeLatency, 1) };
}

export function simulate({ events, phase = 'phase1', scenario = 'baseline', trace = false } = {}) {
    validateEvents(events);
    if (!SCENARIOS.includes(scenario)) throw new Error('Unknown scenario');
    const config = candidate(phase), heap = new Heap();
    const accounts = config.accounts.map(c => ({ ...c, active: 0, lunaActive: 0, nonLunaActive: 0, probeActive: 0,
        rpmTimes: [], attempts: 0, completions: 0, slotMs: 0, maxRollingRpm: 0, peakTotal: 0,
        peakLuna: 0, peakNonLuna: 0, peakProbe: 0, credit: 0 }));
    const business = counters(), probe = counters(), classes = Object.fromEntries(['luna', 'nonLuna', 'image', 'probe'].map(k => [k, counters()]));
    const requests = events.map((e, i) => ({ ...e, id: i, attempts: 0, state: 'new', readyAt: e.atMs + (e.bodyMs || 0),
        visible: false, lease: null, previous: null }));
    const lunaMinutes = Array.from({ length: 30 }, (_, minute) => ({ minute, offered: 0, admitted: 0,
        completed: 0, failed: 0, rejected: 0, attempts: 0, completedInWallMinute: 0 }));
    let now = 0, order = 0, active = 0, probeActive = 0, retryActive = 0, pending = 0;
    const exitRetryActive = { A: 0, B: 0, C: 0, D: 0 };
    const peaks = { total: 0, probe: 0, pending: 0 }, violations = [], traceEvents = [];
    const retries = [], exitRetries = Object.fromEntries(['A', 'B', 'C', 'D'].map(k => [k, []]));
    const retryEvidence = { maxRollingGlobal: 0, maxRollingByExit: { A: 0, B: 0, C: 0, D: 0 }, check40Switched: 0,
        check40Kept: 0, peakConcurrent: 0, peakConcurrentByExit: { A: 0, B: 0, C: 0, D: 0 }, refused: {} };
    let businessQueue = [], retryQueue = [], probeQueue = [], checks = [];
    const push = (t, type, r, lease) => heap.push({ t, type, r, lease, order: order++ });
    const stats = r => [r.kind === 'probe' ? probe : business, classes[r.kind]];
    const mark = (r, key) => {
        stats(r).forEach(s => s[key]++);
        if (r.kind === 'luna' && Object.hasOwn(lunaMinutes[Math.floor(r.atMs / 60000)], key)) lunaMinutes[Math.floor(r.atMs / 60000)][key]++;
        if (r.kind === 'luna' && key === 'completed' && now < 1800000) lunaMinutes[Math.floor(now / 60000)].completedInWallMinute++;
    };
    const sample = (r, key, value) => stats(r).forEach(s => s[key].push(value));
    const record = (r, event, detail = {}) => {
        if (trace && traceEvents.length < 100000) traceEvents.push({ atMs: now, request: r.id, kind: r.kind, event, ...detail });
    };
    const failInvariant = (code, a) => {
        if (violations.length < 50) violations.push({ atMs: now, code, ...(a ? { account: a.id } : {}) });
    };
    const release = r => {
        const lease = r.lease; if (!lease) return;
        const a = lease.account;
        a.slotMs += now - lease.start;
        a.active--; active--; a[lease.classKey]--;
        if (lease.attempt > 1) { retryActive--; exitRetryActive[a.exit]--; }
        if (r.kind === 'probe') { a.probeActive--; probeActive--; }
        if (a.active < 0 || a[lease.classKey] < 0 || active < 0 || a.probeActive < 0) failInvariant('negative_slot', a);
        record(r, 'release', { account: a.id, attempt: r.attempts, heldMs: now - lease.start });
        r.lease = null;
    };
    const finish = (r, reason = null, rejected = false) => {
        if (r.state === 'done') return;
        release(r);
        if (r.state !== 'new') pending--;
        if (rejected) {
            if (r.state !== 'new') {
                stats(r).forEach(s => s.admitted--);
                if (r.kind === 'luna') lunaMinutes[Math.floor(r.atMs / 60000)].admitted--;
            }
            mark(r, 'rejected'); stats(r).forEach(s => inc(s.rejectionReasons, reason));
        } else {
            mark(r, reason ? 'failed' : 'completed');
            if (reason) stats(r).forEach(s => inc(s.failureReasons, reason));
            sample(r, 'terminal', now - r.atMs);
            if (!reason) sample(r, 'completeLatency', now - r.atMs);
            if (!r.attempts) sample(r, 'noAttemptQueue', Math.max(0, now - r.readyAt));
        }
        r.state = 'done'; record(r, reason || 'complete');
    };
    const health = a => {
        if ((scenario === 'b_reset' || scenario === 'b_expiry') && a.group === 'B') {
            if (scenario === 'b_reset' && now >= 600000 && now < 900000) return 0;
            if (scenario === 'b_expiry' && now >= 490000 && now < 900000) return 0;
            if (scenario === 'b_expiry' && now >= 480000 && now < 490000) return .25;
        }
        if (scenario === 'egress_outage' && a.group === 'D' && now >= 600000 && now < 900000) return 0;
        return 1;
    };
    const classKey = r => r.kind === 'luna' ? 'lunaActive' : 'nonLunaActive';
    const available = (r, a, retry = false) => {
        trim(a.rpmTimes, now);
        if (!health(a) || !within(active, config.sharedLimit) || a.rpmTimes.length >= POLICIES.rpm) return false;
        if (r.pinAccount && r.preferredAccount !== a.id) return false;
        if (r.kind === 'nonLuna' && !a.nonLunaText) return false;
        const ck = classKey(r), limit = ck === 'lunaActive' ? a.luna : a.nonLuna;
        if (!within(a.active, a.total) || !within(a[ck], limit)) return false;
        if (r.kind === 'probe' && (probeActive >= POLICIES.probePool || a.probeActive >= POLICIES.probePerAccount)) return false;
        if (retry) {
            trim(exitRetries[a.exit], now);
            if (!r.previous || a.id === r.previous.id || a.exit === r.previous.exit || exitRetries[a.exit].length >= POLICIES.retryExitRpm) return false;
            if (retryActive >= POLICIES.retryConcurrent || exitRetryActive[a.exit] >= POLICIES.retryExitConcurrent) return false;
            const groupFree = accounts.filter(item => item.exit === a.exit && health(item)).reduce((s, item) => s
                + Math.min(item.total === null ? Infinity : item.total - item.active,
                    item.luna === null ? Infinity : item.luna - item.lunaActive), 0);
            if (groupFree <= POLICIES.reserveNormalSlots) return false;
        }
        return true;
    };
    const select = (r, retry = false) => {
        if (!within(active, config.sharedLimit)) return null;
        const eligible = accounts.filter(a => available(r, a, retry));
        if (!eligible.length) return null;
        const preferred = !retry && eligible.find(a => a.id === r.preferredAccount);
        if (preferred) return preferred;
        // Mirroring the default Redis admission path, a less busy account wins
        // before priority. Weighted credits approximate ties, not hard shares.
        const minActive = Math.min(...eligible.map(a => a.active));
        const tied = eligible.filter(a => a.active === minActive);
        const weight = tied.reduce((sum, a) => sum + a.weight * health(a), 0);
        for (const a of tied) a.credit += a.weight * health(a);
        const a = tied.reduce((best, next) => next.credit > best.credit ? next : best);
        a.credit -= weight;
        return a;
    };
    const retryAllowed = r => {
        if (r.attempts >= POLICIES.maxAttempts) return 'retry_limit';
        if (r.visible || r.safeToReplay === false || !['luna', 'nonLuna'].includes(r.kind)) return 'unsafe_replay';
        trim(retries, now);
        if (retries.length >= POLICIES.retryRpm) return 'retry_budget';
        if (now >= r.atMs + POLICIES.totalMs) return 'total_deadline';
        return null;
    };
    const start = (r, a, retry = false) => {
        if (r.state === 'done') return;
        if (!available(r, a, retry)) { failInvariant('invalid_start', a); return; }
        if (!r.attempts) { mark(r, 'attemptedRequests'); sample(r, 'firstQueue', now - r.readyAt); }
        sample(r, 'queue', now - r.queuedAt);
        if (retry) {
            sample(r, 'retryQueue', now - r.queuedAt); mark(r, 'retries');
            retries.push(now); exitRetries[a.exit].push(now);
            retryEvidence.maxRollingGlobal = Math.max(retryEvidence.maxRollingGlobal, retries.length);
            retryEvidence.maxRollingByExit[a.exit] = Math.max(retryEvidence.maxRollingByExit[a.exit], exitRetries[a.exit].length);
            retryActive++; exitRetryActive[a.exit]++;
            retryEvidence.peakConcurrent = Math.max(retryEvidence.peakConcurrent, retryActive);
            retryEvidence.peakConcurrentByExit[a.exit] = Math.max(retryEvidence.peakConcurrentByExit[a.exit], exitRetryActive[a.exit]);
        }
        r.attempts++; mark(r, 'attempts'); r.state = 'active';
        const ck = classKey(r), lease = { account: a, start: now, classKey: ck, attempt: r.attempts };
        r.lease = lease;
        a.active++; a[ck]++; active++; a.attempts++; a.rpmTimes.push(now);
        if (r.kind === 'probe') { a.probeActive++; probeActive++; }
        a.peakTotal = Math.max(a.peakTotal, a.active); a.peakLuna = Math.max(a.peakLuna, a.lunaActive);
        a.peakNonLuna = Math.max(a.peakNonLuna, a.nonLunaActive); a.peakProbe = Math.max(a.peakProbe, a.probeActive);
        a.maxRollingRpm = Math.max(a.maxRollingRpm, a.rpmTimes.length);
        peaks.total = Math.max(peaks.total, active); peaks.probe = Math.max(peaks.probe, probeActive);
        if (a.rpmTimes.length > POLICIES.rpm) failInvariant('rpm_overrun', a);
        if (config.sharedLimit !== null && active > config.sharedLimit) failInvariant('shared_overrun');
        if ((a.total !== null && a.active > a.total) || (a.luna !== null && a.lunaActive > a.luna)
            || (a.nonLuna !== null && a.nonLunaActive > a.nonLuna)) failInvariant('class_or_total_overrun', a);
        if (probeActive > POLICIES.probePool || a.probeActive > POLICIES.probePerAccount) failInvariant('probe_overrun', a);
        if (retries.length > POLICIES.retryRpm || exitRetries[a.exit].length > POLICIES.retryExitRpm) failInvariant('retry_budget_overrun', a);
        record(r, 'start', { account: a.id, group: a.group, attempt: r.attempts });
        const outcome = r.outcomes?.[r.attempts - 1] || 'complete';
        let end = r.durationMs;
        if (outcome === 'safe_failure') end = r.faultMs ?? Math.min(1000, r.firstMs / 2);
        if (outcome === 'partial_failure') end = Math.max(r.firstMs + 1, r.faultMs ?? r.durationMs);
        // Completion precedes same-time 40s check; absolute deadline wins ties.
        push(now + end, 'attempt_end', r, lease);
        push(now + r.firstMs, 'visible', r, lease);
        if (r.attempts === 1 && r.kind === 'luna') push(now + POLICIES.firstCheckMs, 'check40', r, lease);
    };
    const safeFailure = (r, reason) => {
        const denial = retryAllowed(r), old = r.lease?.account;
        release(r);
        if (denial) { inc(retryEvidence.refused, denial); finish(r, denial === 'unsafe_replay' ? reason : denial); return; }
        r.previous = old; r.state = 'retry'; r.queuedAt = now; retryQueue.push(r);
        push(now + POLICIES.queueWaitMs, 'queue_deadline', r, r.queuedAt);
    };
    const dispatch = () => {
        businessQueue = businessQueue.filter(r => r.state === 'queued');
        retryQueue = retryQueue.filter(r => r.state === 'retry');
        for (const r of businessQueue) { const a = select(r); if (a) start(r, a); }
        for (const r of retryQueue) {
            if (businessQueue.some(q => q.state === 'queued')) continue;
            const denied = retryAllowed(r);
            if (denied) { inc(retryEvidence.refused, denied); finish(r, denied); continue; }
            const a = select(r, true); if (a) start(r, a, true);
        }
        for (const r of checks) {
            if (!r.lease || r.state === 'done' || r.attempts !== 1) continue;
            const denied = retryAllowed(r);
            const businessWaiting = businessQueue.some(q => q.state === 'queued') || retryQueue.some(q => q.state === 'retry');
            if (denied || businessWaiting) { retryEvidence.check40Kept++; continue; }
            // Reserve a viable alternate only after ordinary queued work is served.
            r.previous = r.lease.account;
            const a = select(r, true);
            if (!a) { retryEvidence.check40Kept++; continue; }
            release(r); r.queuedAt = now; start(r, a, true); retryEvidence.check40Switched++;
        }
        checks = [];
        // Diagnostics do not queue behind business and cannot reserve capacity.
        for (const r of probeQueue) {
            if (r.state !== 'queued') continue;
            // All business has already had first access. A text-only queue on
            // A1/A2/B1 must not hide genuinely free nonLuna slots on other accounts.
            const a = select(r);
            if (a) start(r, a);
            else finish(r, 'probe_no_spare', true);
        }
        probeQueue = [];
    };
    for (const r of requests) {
        push(r.atMs, 'arrival', r);
        push(r.atMs + POLICIES.totalMs, 'deadline', r);
        push(r.readyAt, 'ready', r);
        if (r.cancelAfterMs !== undefined) push(r.atMs + r.cancelAfterMs, 'cancel', r);
    }
    // Tick only wakes queued work at rolling-window/health boundaries, never real time.
    for (let t = 0; t <= 1910000; t += 1000) push(t, 'wake');
    if (['b_reset', 'egress_outage'].includes(scenario)) push(600000, 'outage');
    const eventPriority = { cancel: 0, deadline: 1, queue_deadline: 2, outage: 3, attempt_end: 4, visible: 5, check40: 6, arrival: 7, ready: 8, wake: 9 };
    while (heap.peek()) {
        now = heap.peek().t;
        const batch = [];
        while (heap.peek()?.t === now) batch.push(heap.pop());
        batch.sort((a, b) => eventPriority[a.type] - eventPriority[b.type] || a.order - b.order);
        for (const e of batch) {
            const r = e.r;
            if (e.type === 'outage') {
                for (const q of requests) if (q.lease && !health(q.lease.account)) safeFailure(q, q.visible ? 'outage_partial' : 'outage_safe');
                continue;
            }
            if (!r || r.state === 'done') continue;
            if (['attempt_end', 'visible', 'check40'].includes(e.type) && r.lease !== e.lease) continue;
            if (e.type === 'cancel' && r.state === 'new') { r.preCancelled = true; continue; }
            if (e.type === 'arrival') {
                mark(r, 'offered');
                if (pending >= POLICIES.queueLimit) { finish(r, 'admission_congested', true); continue; }
                mark(r, 'admitted'); r.state = 'body'; pending++;
                peaks.pending = Math.max(peaks.pending, pending);
                if (r.preCancelled) finish(r, 'client_cancelled');
            } else if (e.type === 'ready') {
                r.state = 'queued'; r.queuedAt = now;
                if (r.kind === 'probe') probeQueue.push(r); else businessQueue.push(r);
                push(now + POLICIES.queueWaitMs, 'queue_deadline', r, r.queuedAt);
            } else if (e.type === 'deadline') finish(r, 'total_deadline');
            else if (e.type === 'queue_deadline') {
                if (['queued', 'retry'].includes(r.state) && r.queuedAt === e.lease) finish(r, 'queue_budget_exhausted');
            }
            else if (e.type === 'cancel') finish(r, 'client_cancelled');
            else if (e.type === 'visible') r.visible = true;
            else if (e.type === 'attempt_end') {
                const outcome = r.outcomes?.[r.attempts - 1] || 'complete';
                if (outcome === 'safe_failure') safeFailure(r, 'unsafe_failure');
                else {
                    if (outcome === 'complete') r.lease.account.completions++;
                    finish(r, outcome === 'complete' ? null : outcome);
                }
            } else if (e.type === 'check40') checks.push(r);
        }
        dispatch();
    }
    const accountReport = Object.fromEntries(accounts.map(a => [a.id, { group: a.group, exit: a.exit,
        limits: { luna: a.luna, nonLuna: a.nonLuna, total: a.total, rpm: POLICIES.rpm }, weight: a.weight,
        attempts: a.attempts, completed: a.completions, slotSeconds: round(a.slotMs / 1000),
        maxRollingRpm: a.maxRollingRpm, peakTotal: a.peakTotal, peakLuna: a.peakLuna,
        peakNonLuna: a.peakNonLuna, peakProbe: a.peakProbe, finalActive: a.active } ]));
    const groups = Object.fromEntries(['A', 'B', 'C', 'D'].map(g => {
        const list = accounts.filter(a => a.group === g);
        const limit = list.some(a => a.total === null) ? null : list.reduce((s, a) => s + a.total, 0);
        return [g, { attempts: list.reduce((s, a) => s + a.attempts, 0), slotSeconds: round(list.reduce((s, a) => s + a.slotMs, 0) / 1000),
            totalLimit: limit, offeredWindowUtilization: limit === null ? null : ratio(list.reduce((s, a) => s + a.slotMs, 0), limit * 1800000) }];
    }));
    const conservation = [business, probe, ...Object.values(classes)].every(s => s.offered === s.admitted + s.rejected && s.admitted === s.completed + s.failed);
    if (!conservation || pending !== 0) failInvariant('conservation');
    if (active !== 0 || accounts.some(a => a.active !== 0) || retryActive !== 0 || Object.values(exitRetryActive).some(v => v !== 0)) failInvariant('slot_leak');
    return { model: 'offline-virtual-shadow-v2', phase, scenario, config, policies: POLICIES,
        windowMs: 1800000, inputEvents: events.length, business: summarized(business), probe: summarized(probe),
        classes: Object.fromEntries(Object.entries(classes).map(([k, v]) => [k, summarized(v)])),
        offeredLunaDuration: { meanMs: ratio(events.filter(e => e.kind === 'luna').reduce((s, e) => s + e.durationMs, 0), classes.luna.offered),
            p50Ms: quantile(events.filter(e => e.kind === 'luna').map(e => e.durationMs), .5),
            p95Ms: quantile(events.filter(e => e.kind === 'luna').map(e => e.durationMs), .95),
            p99Ms: quantile(events.filter(e => e.kind === 'luna').map(e => e.durationMs), .99) },
        peaks, retries: retryEvidence, accounts: accountReport, groups, lunaMinutes,
        invariants: { conservation, outstandingSlots: active, pending, violations },
        ...(trace ? { trace: traceEvents, traceTruncated: traceEvents.length >= 100000 } : {}) };
}
