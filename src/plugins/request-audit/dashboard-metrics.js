// Keep dashboard metrics independent of the detail store. Never
// retain event bodies, raw errors, account names or complete attempts in the index.
const measure = value => {
    if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
};
const label = value => typeof value === 'string' && value.length <= 256 && !/[\x00-\x1f]/.test(value)
    && !/^(?:maki_|sk-|Bearer )/i.test(value) ? value.trim() : '';
const unknown = 'unknown';
const failed = attempt => ['error', 'failed', 'timeout'].includes(attempt.status)
    || ['failed', 'incomplete', 'truncated'].includes(attempt.upstreamTerminal) || Number(attempt.httpStatus) >= 400;

function attemptStats(attempts, success) {
    let retries = 0, switches = 0, recovered = false, upstream429Attempts = 0;
    const byChild = new Map();
    let last;
    for (const attempt of attempts) {
        if (!attempt || ['not_sent', 'skipped', 'selected', 'started'].includes(attempt.status)
            || attempt.imageEditSent === false) continue;
        if (Number(attempt.httpStatus) === 429) upstream429Attempts++;
        // Multiple successful image children are not retries. Count only a
        // subsequent send following a failed attempt in the same operation.
        const previous = byChild.get(attempt.imageEditChild);
        if (previous && failed(previous)) {
            retries++;
            if (previous.providerUuidHash && attempt.providerUuidHash
                && previous.providerUuidHash !== attempt.providerUuidHash) switches++;
            if (success && attempt.status === 'success' && !failed(attempt)
                && (!attempt.upstreamTerminal || attempt.upstreamTerminal === 'completed')) recovered = true;
        }
        byChild.set(attempt.imageEditChild, attempt);
        last = attempt;
    }
    return { retries, switches, recovered, upstream429Attempts, last };
}

function rateReason(event, last) {
    const code = event.status?.errorClass || event.failure?.code;
    if (event.status?.outcome === 'admission_rejected' || code === 'EDGE_ADMISSION_REJECTED') return 'admission429';
    if (code === 'POTLUCK_KEY_CONCURRENCY_LIMIT' || event.routing?.keyCapacityExhausted) return 'key429';
    if (code === 'PROVIDER_CONCURRENCY_EXHAUSTED') return 'pool429';
    if (Number(event.failure?.upstreamHttpStatus) === 429
        || (Number(last?.httpStatus) === 429 && event.failure?.source !== 'internal')) return 'upstream429';
    if (event.status?.cooldownApplied === true) return 'cooldown429';
    return 'other429';
}

export function projectRequest(event) {
    const req = event?.request || {};
    const path = req.normalizedPath || req.path || '';
    if (req.method === 'GET' || path.startsWith('/internal/') || path.startsWith('/api/potluckuser/')
        || /^\/(?:[^/]+\/)?v1(?:beta)?\/models\/?$/.test(path)) return null;
    return projectGenerationMetrics(event);
}

// The SQLite writer has already checked the dispatcher contract. The legacy
// JSONL dashboard applies its own source filtering in projectRequest above.
export function projectGenerationMetrics(event) {
    const req = event?.request || {};
    const path = req.normalizedPath || req.path || '';
    const recorded = Date.parse(event.timestamp);
    if (!Number.isFinite(recorded) || !label(event.requestId)) throw new Error('Malformed audit event');
    const status = event.status || {};
    const outcome = label(status.outcome) || unknown;
    const httpStatus = measure(status.httpStatus ?? event.response?.httpStatus);
    const serverStatus = measure(status.serverHttpStatus ?? event.response?.serverHttpStatus) ?? httpStatus;
    const durationMs = measure(event.response?.durationMs);
    const start = Date.parse(event.correlation?.applicationStartedAt);
    const observedEnd = durationMs === null ? NaN : start + Math.round(durationMs);
    // Audit replay may be late. If the application clock is unavailable, keep
    // the audit time rather than treating the last upstream byte as delivery.
    const fallback = !Number.isFinite(observedEnd) || observedEnd > recorded + 1000;
    const at = fallback ? recorded : Math.min(observedEnd, recorded);
    const models = [req.requestedModel, req.model, req.actualModel, req.plannedModel, req.outboundModel, req.upstreamResponseModel]
        .map(label).filter(name => name && name !== unknown);
    if (!models.length) {
        const embedded = /\/v1beta\/models\/([^/:?]+):(?:streamGenerateContent|generateContent)/.exec(path);
        models.push(label(embedded?.[1]) || unknown);
    }
    const attempts = Array.isArray(event.attempts) ? event.attempts : [];
    const { retries, switches, recovered, upstream429Attempts, last } = attemptStats(attempts, outcome === 'success');
    const reason = httpStatus === 429 ? rateReason(event, last) : null;
    const errorClass = label(status.errorClass || event.failure?.code) || null;
    return {
        requestId: event.requestId, at, recorded, fallback, durationMs,
        firstOutputMs: measure(event.runtime?.stages?.clientFirstOutputMs ?? event.timeline?.milestones?.clientFirstOutputMs),
        model: models[0], models: [...new Set(models)],
        provider: label(req.toProvider) || unknown,
        keyHash: /^sha256:[0-9a-f]{16}$/i.test(event.potluckKey?.hash) ? event.potluckKey.hash.toLowerCase() : unknown,
        outcome, httpStatus, reason, errorClass, retries, switches, recovered, upstream429Attempts,
        serverErrors: serverStatus >= 500 && serverStatus < 600,
        timeouts: outcome !== 'success' && (outcome === 'deadline_exceeded' || serverStatus === 504
            || serverStatus === 408 || /TIMEOUT|TIMEDOUT|DEADLINE_EXCEEDED/i.test(errorClass || '')),
        captureFailed: event.capture?.status === 'failed' || outcome === 'audit_capture_failed'
    };
}

export const categories = {
    requests: () => true,
    success: row => row.outcome === 'success',
    failed: row => row.outcome !== 'success',
    rateLimited: row => row.httpStatus === 429,
    ...Object.fromEntries(['admission429', 'key429', 'pool429', 'cooldown429', 'upstream429', 'other429']
        .map(name => [name, row => row.reason === name])),
    retried: row => row.retries > 0,
    recovered: row => row.recovered,
    switched: row => row.switches > 0,
    serverErrors: row => row.serverErrors,
    cancelled: row => row.outcome === 'client_aborted',
    streamErrors: row => ['stream_error', 'truncated', 'incomplete'].includes(row.outcome),
    timeouts: row => row.timeouts
};
const metrics = Object.entries(categories);
const totals = ['retries', 'switches', 'upstream429Attempts'];
const counters = [...Object.keys(categories), ...totals];
const empty = () => Object.fromEntries(counters.map(k => [k, 0]));

export function matches(row, filters) {
    return (!filters.keyHash || filters.keyHash === row.keyHash)
        && (!filters.model || row.models.includes(filters.model))
        && (!filters.provider || filters.provider === row.provider)
        && (!filters.outcome || filters.outcome === row.outcome);
}

function timings(values) {
    if (!values.length) return { count: 0, average: null, p95: null };
    const sorted = Float64Array.from(values).sort();
    return {
        count: values.length, average: values.reduce((sum, n) => sum + n, 0) / values.length,
        p95: sorted[Math.ceil(values.length * 0.95) - 1]
    };
}

export function aggregateMinute(rows, filters) {
    const counts = empty(), durations = [], firsts = [];
    let captureFailures = 0, timestampFallbacks = 0;
    for (const row of rows) {
        if (!matches(row, filters)) continue;
        if (row.captureFailed) { captureFailures++; continue; }
        for (const [name, check] of metrics) if (check(row)) counts[name]++;
        for (const name of totals) counts[name] += row[name];
        if (row.fallback) timestampFallbacks++;
        if (row.durationMs !== null) durations.push(row.durationMs);
        if (row.firstOutputMs !== null) firsts.push(row.firstOutputMs);
    }
    return { counts: { ...counts, duration: timings(durations), firstOutput: timings(firsts) },
        durations, firsts, captureFailures, timestampFallbacks };
}

export function aggregateWindow(buckets) {
    const summary = empty(), durations = [], firsts = [];
    let captureFailures = 0, timestampFallbacks = 0;
    for (const bucket of buckets) {
        for (const name of counters) summary[name] += bucket.counts[name];
        for (const value of bucket.durations) durations.push(value);
        for (const value of bucket.firsts) firsts.push(value);
        captureFailures += bucket.captureFailures;
        timestampFallbacks += bucket.timestampFallbacks;
    }
    return {
        summary: { ...summary, duration: timings(durations), firstOutput: timings(firsts) },
        captureFailures, timestampFallbacks
    };
}
