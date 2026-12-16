import { estimateUsageCost, getChannelPricing } from '../api-potluck/cost-estimator.js';
import { isCodexSubscription, finalAuditProvider } from '../api-potluck/context-pricing.cjs';

// Read-time correction only when the retained detail identifies one priced request.
// Never infer subscription pricing from a public model name or a failed attempt.
export function channelCost(provider, model, usage, cost, at, reportedProvider = provider) {
    const price = getChannelPricing(model);
    if ((!isCodexSubscription(provider) && !isCodexSubscription(reportedProvider)) || !price
        || !cost || typeof cost !== 'object' || Array.isArray(cost)
        || !usage || typeof usage !== 'object' || Array.isArray(usage)
        || (usage.requestCount !== undefined && Number(usage.requestCount) !== 1)
        || !['promptTokens', 'completionTokens'].every(key => Object.hasOwn(usage, key)
            && typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0)
        || usage.promptTokens <= price.longContextFrom) return null;
    const { model: _model, ...estimate } = estimateUsageCost(usage, model, { provider, trackDiagnostics: false, at });
    return { ...cost, ...estimate };
}

export function withChannelCost(event) {
    if (!event) return event;
    const cost = channelCost(finalAuditProvider(event), event.request?.billingModel, event.usage, event.cost,
        event.attempts?.at(-1)?.startedAt || event.timestamp, event.request?.toProvider);
    return cost ? { ...event, cost } : event;
}
