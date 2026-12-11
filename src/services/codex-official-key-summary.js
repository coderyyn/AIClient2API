import { estimateUsageCost } from '../plugins/api-potluck/cost-estimator.js';
export function officialKeyDayWindow(now = Date.now()) {
    const date = new Date(Number(now) + 8 * 3600000).toISOString().slice(0, 10);
    return { since: new Date(`${date}T00:00:00+08:00`).toISOString(), until: new Date(now).toISOString(), timeZone: 'Asia/Shanghai' };
}

// Consume SQLite scalar rows one at a time. No per-request collection survives
// an iteration, and pricing always receives the complete request timestamp.
export function summarizeOfficialKeyRows(data, now = Date.now()) {
    const window = officialKeyDayWindow(now);
    if (!data.hasData || data.incomplete) return { available: false, requestCount: null, estimatedUsd: null, window };
    let requestCount = 0, estimatedUsd = 0, missingCostCount = 0;
    for (const row of data.rows) {
        requestCount++;
        const tokens = Number(row.totalTokens) || (Number(row.promptTokens) || 0) + (Number(row.completionTokens) || 0);
        if (row.usageType !== 'object' || row.captureStatus === 'failed' || !row.model || row.model === 'unknown'
            || !Number.isFinite(tokens) || tokens <= 0) { missingCostCount++; continue; }
        const usage = { ...row, requestCount: row.usageRequestCount };
        const cost = estimateUsageCost(usage, row.model, { trackDiagnostics: false, at: row.pricedAt });
        if (cost.pricingSource === 'missing' || cost.missingPriceTokens > 0 || !Number.isFinite(cost.usd)) missingCostCount++;
        else estimatedUsd += cost.usd;
    }
    return { available: true, requestCount, estimatedUsd: missingCostCount ? null : estimatedUsd, missingCostCount, window };
}
