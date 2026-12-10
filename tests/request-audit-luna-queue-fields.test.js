import { compactAuditRecord } from '../src/plugins/request-audit/compact-luna.js';

function rejection(routing) {
    return {
        schemaVersion: 7, eventId: 'evt-1', requestId: 'req-1', timestamp: '2026-12-10T05:37:51.459Z',
        request: { path: '/v1/chat/completions', requestedModel: 'gpt-6-luna' },
        potluckKey: { present: true }, account: { attribution: 'none-before-selection' },
        usage: { promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        cost: { usd: 0, actualUsd: 0, estimatedUsd: 0, estimatedPriceTokens: 0, missingPriceTokens: 0 },
        status: { outcome: 'stream_error', httpStatus: 429, errorClass: 'PROVIDER_CONCURRENCY_EXHAUSTED', retryCount: 0, cooldownApplied: false },
        response: { httpStatus: 429, completed: true, clientAborted: false },
        capture: { status: 'complete', missingFields: [] }, attempts: [], routing
    };
}

test('luna summary keeps provider and key queue diagnostics', () => {
    const compact = compactAuditRecord(rejection({
        providerQueueWaitMs: 10012, providerQueueOutcome: 'timeout', keyQueueWaitMs: 0, keyQueueOutcome: null,
        hotShardApplied: false, spillover: false
    }), false, true);
    expect(compact.detailLevel).toBe('luna-summary');
    expect(compact.routing).toEqual({ providerQueueWaitMs: 10012, providerQueueOutcome: 'timeout', keyQueueWaitMs: 0 });
});

test('luna summary omits routing when no queue diagnostics exist', () => {
    const compact = compactAuditRecord(rejection({ providerQueueWaitMs: null, providerQueueOutcome: null }), false, true);
    expect(compact.detailLevel).toBe('luna-summary');
    expect(compact).not.toHaveProperty('routing');
});
