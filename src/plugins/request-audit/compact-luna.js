import { compactWireFields } from '../../utils/codex-wire-audit.js';
import { isLunaModel } from '../../services/gpt-mixed-routing.js';
import { compactLocalRejection } from './compact-local-rejection.js';
import { captureStatus } from './capture-status.js';
import { safeLuna, safeLunaRouting, safeCorrelation, safeUpstreamTerminal } from './request-diagnostics.js';

function cleanSuccess(event) {
    const { status, response, usage, cost, attempts } = event;
    if (status?.outcome !== 'success' || status.errorClass || status.retryCount !== 0 || event.failure
        || !Number.isInteger(status.httpStatus) || status.httpStatus < 200 || status.httpStatus >= 300
        || response?.httpStatus !== status.httpStatus || response.completed !== true || response.clientAborted !== false
        || response.errorCode || event.capture?.status !== 'complete' || event.capture.missingFields?.length !== 0
        || captureStatus(event).status !== 'complete' || !Array.isArray(attempts) || attempts.length !== 1) return false;
    const [attempt] = attempts;
    if ((safeUpstreamTerminal(attempt) !== undefined && safeUpstreamTerminal(attempt) !== 'completed')
        || (Object.hasOwn(response, 'upstreamTerminal') && response.upstreamTerminal !== 'completed')) return false;
    if (!attempt?.attemptId || attempt.status !== 'success' || !Number.isInteger(attempt.httpStatus)
        || attempt.httpStatus < 200 || attempt.httpStatus >= 300 || attempt.errorCode || attempt.errorType
        || attempt.errorMessage || !attempt.startedAt || !Number.isInteger(attempt.sequence)) return false;
    return ['promptTokens','cachedTokens','completionTokens','reasoningTokens','totalTokens']
        .every(key => Number.isSafeInteger(usage?.[key]) && usage[key] >= 0)
        && usage.totalTokens > 0 && usage.totalTokens === usage.promptTokens + usage.completionTokens
        && usage.cachedTokens <= usage.promptTokens && usage.reasoningTokens <= usage.completionTokens
        && ['usd','estimatedUsd','actualUsd','estimatedPriceTokens','missingPriceTokens']
            .every(key => Number.isFinite(cost?.[key]) && cost[key] >= 0)
        && cost.missingPriceTokens === 0 && Math.abs(cost.usd - cost.actualUsd - cost.estimatedUsd) < 1e-9;
}

export function compactAuditRecord(event, local429, luna) {
    if (luna && event?.schemaVersion === 7 && !event.detailLevel && event.eventId && event.requestId
        && event.timestamp && event.request?.path && isLunaModel(event.request.requestedModel)
        && (cleanSuccess(event) || compactLocalRejection(event, { retainSample: false }) !== event)) {
        const { schemaVersion, eventId, requestId, timestamp, beijingDate, beijingHour, request,
            potluckKey, account, usage, cost, status, capture, response } = event;
        // Explicit safe metrics only: never retain raw upstream data or request bodies.
        const attemptFields = ['attemptId', 'sequence', 'startedAt', 'completedAt', 'durationMs',
            'providerType', 'providerUuidHash', 'plannedModel', 'outboundModel', 'upstreamResponseModel',
            'status', 'httpStatus', 'stream', 'upstreamTerminal', 'ttftMs', 'reasoningProgress', 'noContentReason',
            'noContentRetryResult', 'replayDisabled', 'noContentReplaySafety', 'protectionSkipped', 'protocolGuard'];
        const attempts = event.attempts.map(attempt => ({
            ...Object.fromEntries(attemptFields.filter(key => Object.hasOwn(attempt, key)).map(key => [key, attempt[key]])),
            ...compactWireFields(attempt)
        }));
        const queue = Object.fromEntries(['routingMode', 'providerQueueWaitMs', 'providerQueueOutcome', 'keyQueueWaitMs', 'keyQueueOutcome']
            .filter(key => event.routing?.[key] != null).map(key => [key, event.routing[key]]));
        return { schemaVersion, detailLevel: 'luna-summary', eventId, requestId, timestamp, beijingDate,
            beijingHour, request, potluckKey, account, usage, cost, status, capture, response, attempts,
            ...(event.correlation ? { correlation: safeCorrelation(event.correlation) } : {}),
            ...(event.luna ? { luna: safeLuna(event.luna) } : {}),
            ...(event.lunaRouting ? { lunaRouting: safeLunaRouting(event.lunaRouting) } : {}),
            ...(event.timeline ? { timeline: event.timeline } : {}),
            ...(event.runtime ? { runtime: event.runtime } : {}),
            ...(Object.keys(queue).length ? { routing: queue } : {}) };
    }
    return local429 ? compactLocalRejection(event) : event;
}
