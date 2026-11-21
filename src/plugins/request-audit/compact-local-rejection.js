import { createHash } from 'node:crypto';

const localReasons = new Set(['EDGE_ADMISSION_REJECTED', 'PROVIDER_CONCURRENCY_EXHAUSTED']);
const terminalOutcomes = new Set(['http_error', 'stream_error', 'admission_rejected']);
const costMetadata = new Set(['pricingVersion', 'pricingSource', 'priceMultiplier']);
const emptyMetadata = new Set();
const usageFields = ['promptTokens', 'cachedTokens', 'completionTokens', 'reasoningTokens', 'totalTokens'];
const costFields = ['usd', 'actualUsd', 'estimatedUsd', 'estimatedPriceTokens', 'missingPriceTokens'];

function allZero(record, required, metadata = emptyMetadata) {
    return record && required.every(key => record[key] === 0)
        && Object.entries(record).every(([key, value]) => metadata.has(key) || value === 0);
}

export function compactLocalRejection(event, { retainSample = true } = {}) {
    if (event?.schemaVersion !== 7 || event.detailLevel || typeof event.eventId !== 'string' || !event.eventId
        || !event.requestId || !event.timestamp || !event.request?.path) return event;
    const { status, response, failure, account, capture, routing, request, attempts } = event;
    if (!localReasons.has(status?.errorClass) || !terminalOutcomes.has(status.outcome)
        || status.httpStatus !== 429 || status.retryCount !== 0 || status.cooldownApplied
        || response?.httpStatus !== 429 || response.completed !== true || response.clientAborted !== false
        || !Array.isArray(attempts) || attempts.length || capture?.status !== 'complete'
        || !Array.isArray(capture.missingFields) || capture.missingFields.length
        || !['none-before-selection', 'selected-not-sent'].includes(account?.attribution)
        || account.providerUuidHash || request.toProvider || request.upstreamResponseModel || request.modelMismatch
        || response.hasImageResult === true
        || routing?.providerSwitchCount || routing?.fallbackAttemptCount || routing?.groupRetryCount
        || routing?.temporaryModelRoute?.targetAttempted || routing?.temporaryModelRoute?.credentialRetryUsed
        || routing?.availabilityReason === 'UPSTREAM_RATE_LIMIT'
        || event.providerRpmRejections?.length || event.providerPolicyRejections?.length
        || (response.errorCode && response.errorCode !== status.errorClass)
        || (failure && (failure.source !== 'internal' || failure.upstreamHttpStatus || failure.requestId
            || (failure.code && failure.code !== status.errorClass)))
        || Object.keys(event.runtime?.stages || {}).some(key => /upstream/i.test(key))
        || !allZero(event.usage, usageFields) || !allZero(event.cost, costFields, costMetadata)) return event;

    if (retainSample && createHash('sha256').update(event.eventId).digest().readUInt32BE() % 100 === 0) return event;
    const compact = { ...event, detailLevel: 'compact' };
    // Preserve nonempty diagnostics and the original fields used by filters, billing and SQL summaries.
    for (const field of ['cache', 'routing', 'parameters', 'runtime', 'failure']) {
        if (!event[field]) continue;
        const entries = Object.entries(event[field]).filter(([, value]) =>
            value != null && !(Array.isArray(value) && value.length === 0));
        if (entries.length) compact[field] = Object.fromEntries(entries);
        else delete compact[field];
    }
    // The full examples retain the internal diagnostic text. Every row keeps the structured cause.
    if (compact.failure) delete compact.failure.message;
    return compact;
}
