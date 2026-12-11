const SNAPSHOT_LIMIT = 60;
const WEEKLY_DURATION_SECONDS = 7 * 24 * 60 * 60;

function finiteNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function normalizeSnapshot(snapshot = {}) {
    const observedAt = typeof snapshot.observedAt === 'string' ? snapshot.observedAt : null;
    const observedMs = observedAt ? Date.parse(observedAt) : NaN;
    const resetAt = typeof snapshot.resetAt === 'string' ? snapshot.resetAt : null;
    const usedPercent = finiteNumber(snapshot.usedPercent);
    const costUsd = finiteNumber(snapshot.costUsd);
    if (!Number.isFinite(observedMs) || usedPercent === null || costUsd === null || costUsd < 0) {
        return null;
    }
    return { observedAt, observedMs, resetAt, usedPercent, costUsd };
}

function getWeeklyQuotaItem(items = []) {
    const list = Array.isArray(items) ? items : [];
    return list.find(item => item?.windowKind === 'weekly' && item?.resetAt)
        || list.find(item => item?.windowKind === 'weekly')
        || list.find(item => item?.id === 'secondary_window' && item?.resetAt)
        || list.find(item => item?.id === 'secondary_window')
        || list.find(item => /weekly/i.test(String(item?.label || '')));
}

function roundCurrency(value) {
    return Math.round(Number(value) * 100) / 100;
}

function getBucketCostUsd(bucket = {}) {
    const cost = bucket?.cost || {};
    const value = finiteNumber(cost.usd ?? (Number(cost.actualUsd || 0) + Number(cost.estimatedUsd || 0)));
    return value !== null && value > 0 ? value : 0;
}

function getBeijingDayStartMs(dateKey) {
    const timestamp = Date.parse(`${dateKey}T00:00:00+08:00`);
    return Number.isFinite(timestamp) ? timestamp : null;
}

export function getWeeklyQuotaWindow(items = [], fallbackResetAt = null) {
    const weeklyItem = getWeeklyQuotaItem(items);
    const resetAt = weeklyItem?.resetAt || fallbackResetAt || null;
    const resetMs = resetAt ? Date.parse(resetAt) : NaN;
    const officialDuration = finiteNumber(weeklyItem?.durationSeconds);
    const durationSeconds = officialDuration !== null && officialDuration > 0
        ? officialDuration
        : (weeklyItem ? WEEKLY_DURATION_SECONDS : null);
    if (!Number.isFinite(resetMs) || !durationSeconds) {
        return { resetAt, periodStart: null, durationSeconds };
    }
    return {
        resetAt: new Date(resetMs).toISOString(),
        periodStart: new Date(resetMs - durationSeconds * 1000).toISOString(),
        durationSeconds
    };
}

export function sumAccountTimelineCost(timeline = {}, periodStart = null, observedAt = null) {
    const fromMs = Date.parse(periodStart || '');
    const toMs = Date.parse(observedAt || '');
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
        return { costUsd: 0, granularity: 'unavailable' };
    }

    let costUsd = 0;
    let usedHourlyBoundary = false;
    for (const [dateKey, day] of Object.entries(timeline || {})) {
        const dayStartMs = getBeijingDayStartMs(dateKey);
        if (dayStartMs === null) continue;
        const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000;
        if (dayEndMs <= fromMs || dayStartMs >= toMs) continue;

        if (dayStartMs >= fromMs && dayEndMs <= toMs) {
            costUsd += getBucketCostUsd(day?.summary);
            continue;
        }

        usedHourlyBoundary = true;
        for (const [hourKey, hourBucket] of Object.entries(day?.hours || {})) {
            const hour = Number(hourKey);
            if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
            const hourStartMs = dayStartMs + hour * 60 * 60 * 1000;
            const hourEndMs = hourStartMs + 60 * 60 * 1000;
            if (hourEndMs <= fromMs || hourStartMs >= toMs) continue;
            costUsd += getBucketCostUsd(hourBucket);
        }
    }

    return {
        costUsd: roundCurrency(costUsd),
        granularity: usedHourlyBoundary ? 'hour' : 'day'
    };
}

export function estimateCurrentPeriodQuota({
    observedAt,
    periodStart,
    resetAt,
    usedPercent,
    periodCostUsd,
    granularity = 'day'
} = {}) {
    const observedMs = Date.parse(observedAt || '');
    const startMs = Date.parse(periodStart || '');
    const resetMs = Date.parse(resetAt || '');
    const percent = finiteNumber(usedPercent);
    const cost = finiteNumber(periodCostUsd);
    const base = {
        status: 'insufficient-data',
        estimatedWeeklyUsd: null,
        estimatedMonthlyUsd: null,
        lowerBoundUsd: null,
        upperBoundUsd: null,
        periodCostUsd: cost !== null ? roundCurrency(cost) : null,
        periodStart: Number.isFinite(startMs) ? new Date(startMs).toISOString() : null,
        resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
        usedPercent: percent,
        confidence: 'low',
        method: 'current-period-extrapolation',
        granularity
    };
    if (
        !Number.isFinite(observedMs)
        || !Number.isFinite(startMs)
        || !Number.isFinite(resetMs)
        || observedMs < startMs
        || observedMs >= resetMs
        || percent === null
        || percent < 0
        || percent > 100
    ) {
        return base;
    }

    if (percent === 100) {
        const determinedCost = cost !== null && cost > 0 ? roundCurrency(cost) : null;
        return {
            ...base,
            status: 'exhausted',
            estimatedWeeklyUsd: determinedCost,
            estimatedMonthlyUsd: determinedCost !== null ? roundCurrency(determinedCost * 4) : null,
            confidence: 'high',
            method: 'exhausted-period-total'
        };
    }

    if (percent <= 0 || cost === null || cost <= 0) {
        return base;
    }

    const estimatedWeeklyUsd = cost * 100 / percent;
    const roundedWeeklyUsd = roundCurrency(estimatedWeeklyUsd);
    const lowerPercent = Math.max(0.1, percent - 0.5);
    const upperPercent = Math.min(99.9, percent + 0.5);
    return {
        ...base,
        status: 'estimated',
        estimatedWeeklyUsd: roundedWeeklyUsd,
        estimatedMonthlyUsd: roundCurrency(roundedWeeklyUsd * 4),
        lowerBoundUsd: roundCurrency(cost * 100 / upperPercent),
        upperBoundUsd: roundCurrency(cost * 100 / lowerPercent),
        confidence: percent >= 20 && granularity !== 'unavailable' ? 'medium' : 'low'
    };
}

export function getWeeklyQuotaPercent(items = []) {
    const weeklyItem = getWeeklyQuotaItem(items);
    const percent = finiteNumber(weeklyItem?.percent ?? weeklyItem?.used ?? weeklyItem?.usedPercent);
    return percent !== null && percent >= 0 && percent <= 100 ? percent : null;
}

export function getWeeklyQuotaResetAt(items = [], fallback = null) {
    const list = Array.isArray(items) ? items : [];
    return list.find(item => item?.windowKind === 'weekly' && item?.resetAt)?.resetAt
        || list.find(item => item?.id === 'secondary_window' && item?.resetAt)?.resetAt
        || list.find(item => item?.windowKind === 'weekly')?.resetAt
        || fallback
        || null;
}

function dedupeSnapshots(snapshots) {
    const byState = new Map();
    for (const snapshot of snapshots) {
        const key = `${snapshot.resetAt || ''}|${snapshot.usedPercent}|${snapshot.costUsd}`;
        byState.set(key, snapshot);
    }
    return [...byState.values()].sort((left, right) => left.observedMs - right.observedMs);
}

export function estimateWeeklyQuotaFromSnapshots(snapshots = []) {
    const normalized = dedupeSnapshots((Array.isArray(snapshots) ? snapshots : [])
        .map(normalizeSnapshot)
        .filter(Boolean));
    const estimates = [];

    for (let index = 1; index < normalized.length; index += 1) {
        const previous = normalized[index - 1];
        const current = normalized[index];
        if (previous.resetAt !== current.resetAt) continue;

        const percentDelta = current.usedPercent - previous.usedPercent;
        const costDelta = current.costUsd - previous.costUsd;
        if (percentDelta <= 0 || costDelta < 0) continue;

        const estimatedUsd = costDelta * 100 / percentDelta;
        if (!Number.isFinite(estimatedUsd) || estimatedUsd <= 0) continue;
        estimates.push({
            estimatedUsd,
            weight: percentDelta,
            from: previous.observedAt,
            to: current.observedAt
        });
    }

    if (estimates.length === 0) {
        const latest = normalized.at(-1);
        if (normalized.length === 1 && latest?.resetAt && latest.usedPercent > 0 && latest.costUsd > 0) {
            return {
                status: 'estimated',
                estimatedUsd: Math.round((latest.costUsd * 100 / latest.usedPercent) * 100) / 100,
                sampleCount: 1,
                confidence: 'low',
                method: 'single-sample-period-extrapolation',
                observedFrom: latest.observedAt,
                observedTo: latest.observedAt
            };
        }
        return {
            status: 'insufficient-data',
            estimatedUsd: null,
            sampleCount: 0,
            confidence: 'low',
            observedFrom: normalized[0]?.observedAt || null,
            observedTo: normalized.at(-1)?.observedAt || null
        };
    }

    const totalWeight = estimates.reduce((sum, item) => sum + item.weight, 0);
    const weightedUsd = estimates.reduce((sum, item) => sum + item.estimatedUsd * item.weight, 0) / totalWeight;
    return {
        status: 'estimated',
        estimatedUsd: Math.round(weightedUsd * 100) / 100,
        sampleCount: estimates.length,
        confidence: estimates.length >= 4 ? 'high' : estimates.length >= 2 ? 'medium' : 'low',
        method: 'multi-sample-delta',
        observedFrom: estimates[0].from,
        observedTo: estimates.at(-1).to
    };
}

export function appendQuotaSnapshot(existingSnapshots = [], snapshot = {}, limit = SNAPSHOT_LIMIT) {
    const normalized = normalizeSnapshot(snapshot);
    if (!normalized) return Array.isArray(existingSnapshots) ? existingSnapshots : [];
    const next = (Array.isArray(existingSnapshots) ? existingSnapshots : [])
        .filter(item => normalizeSnapshot(item))
        .filter(item => !(
            Number(item.usedPercent) === normalized.usedPercent
            && Number(item.costUsd) === normalized.costUsd
            && (item.resetAt || null) === normalized.resetAt
        ));
    next.push({
        observedAt: normalized.observedAt,
        resetAt: normalized.resetAt,
        usedPercent: normalized.usedPercent,
        costUsd: normalized.costUsd
    });
    return next
        .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt))
        .slice(-Math.max(1, Number(limit) || SNAPSHOT_LIMIT));
}

export { SNAPSHOT_LIMIT };

// Display-only forecasting. Keep this independent from provider scheduling.
export const CODEX_DEPLETION_MAX_AGE_MS = 60 * 60 * 1000;
function depletionPoint(point = {}, now = Date.now()) {
    if (!point || typeof point !== 'object') return null;
    if (point.staleUsage || point.stale || point.expired || (point.expiresAt && Date.parse(point.expiresAt) <= now)) return null;
    const observedMs = Date.parse(point.observedAt || '');
    const resetMs = Date.parse(point.resetAt || '');
    const percent = point.usedPercent === null || point.usedPercent === '' ? NaN : Number(point.usedPercent);
    return Number.isFinite(observedMs) && Number.isFinite(resetMs) && Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? { observedAt: new Date(observedMs).toISOString(), observedMs, resetAt: new Date(resetMs).toISOString(), resetMs, usedPercent: percent } : null;
}
export function appendCodexDepletionSnapshot(existing = [], point = {}) {
    existing = Array.isArray(existing) ? existing.filter(item => item && typeof item === 'object') : [];
    const next = depletionPoint(point);
    if (!next) return existing;
    return [...existing.filter(item => Date.parse(item.observedAt) !== next.observedMs || Date.parse(item.resetAt) !== next.resetMs),
        { observedAt: next.observedAt, resetAt: next.resetAt, usedPercent: next.usedPercent }]
        .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt)).slice(-60);
}
export function estimateCodexDepletion(snapshots = [], { now = Date.now(), resetAt, usedPercent, observedAt, staleUsage = false,
    maxAgeMs = CODEX_DEPLETION_MAX_AGE_MS } = {}) {
    const unavailable = { status: 'unavailable', exhaustAt: null };
    const current = depletionPoint({ resetAt, usedPercent, observedAt, staleUsage }, now);
    if (!current || current.usedPercent >= 100 || current.resetMs <= now || current.observedMs > now || now - current.observedMs > maxAgeMs) return unavailable;
    const unique = new Map();
    for (const item of [...(Array.isArray(snapshots) ? snapshots : []), current]) {
        const point = depletionPoint(item, now);
        if (point && point.resetMs === current.resetMs && point.observedMs >= now - 6 * 3600000 && point.observedMs <= current.observedMs) unique.set(point.observedMs, point);
    }
    let points = [];
    for (const point of [...unique.values()].sort((a, b) => a.observedMs - b.observedMs)) {
        // Discard the falling observation and the preceding segment. Require
        // three clean observations afterwards instead of using the anomaly as a baseline.
        if (points.length && point.usedPercent < points.at(-1).usedPercent) { points = []; continue; }
        points.push(point);
    }
    if (points.length < 3) return unavailable;
    const first = points[0], last = points.at(-1);
    const span = last.observedMs - first.observedMs;
    const delta = last.usedPercent - first.usedPercent;
    if (span < 30 * 60000 || delta <= 0) return unavailable;
    const exhaustMs = last.observedMs + (100 - last.usedPercent) * span / delta;
    if (!Number.isFinite(exhaustMs) || exhaustMs > 8.64e15) return unavailable;
    return { status: exhaustMs < current.resetMs ? 'before-reset' : 'until-reset', exhaustAt: new Date(exhaustMs).toISOString(),
        resetAt: current.resetAt, observedAt: current.observedAt, validUntil: new Date(current.observedMs + maxAgeMs).toISOString(),
        sampleCount: points.length, slopePercentPerHour: delta * 3600000 / span };
}
