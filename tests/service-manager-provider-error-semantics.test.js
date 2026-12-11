import { jest } from '@jest/globals';

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(),
    getRegisteredProviders: jest.fn(() => []),
    invalidateServiceAdapter: jest.fn(),
    serviceInstances: {}
}));

jest.mock('../src/ui-modules/event-broadcast.js', () => ({ broadcastEvent: jest.fn() }));

import { createProviderSelectionError, getApiServiceWithFallback, initApiService, getProviderPoolManager } from '../src/services/service-manager.js';
import { PotluckKeyConcurrencyLimiter } from '../src/plugins/api-potluck/key-concurrency-limiter.js';
import requestContext from '../src/utils/context.js';

describe('provider selection error semantics', () => {
    // edae754e replaced the old pool-only/mode gate with explicit Key limits.
    // Check actual admission/release semantics rather than obsolete source text.
    test.each(['pool', 'fixed', 'restricted'])('Gemini %s enforces an explicit Key limit before selection and releases failed admission once', async routingMode => {
        const config = { MODEL_PROVIDER: 'gemini-antigravity',
            potluckKeyData: { id: `fixture-${routingMode}`, routingMode, concurrencyLimit: 1, queueLimit: 0 },
            providerPools: { 'gemini-antigravity': [{ uuid: 'fixture-gemini', isHealthy: true }] } };
        await initApiService(config, false, { persistenceEnabled: false });
        const manager = getProviderPoolManager();
        const release = jest.fn(async () => {});
        const acquire = jest.spyOn(PotluckKeyConcurrencyLimiter.prototype, 'acquire').mockResolvedValue({ release });
        const selection = jest.spyOn(manager, 'acquireSlotWithFallback').mockImplementation(async () => {
            expect(acquire).toHaveBeenCalledTimes(1); expect(release).not.toHaveBeenCalled();
            throw new Error('fixture selection stopped');
        });
        try {
            await requestContext.run({}, async () => {
                await expect(getApiServiceWithFallback(config, 'gemini-2.5-flash', { acquireSlot: true }))
                    .rejects.toThrow('fixture selection stopped');
                expect(requestContext.get('potluckKeyConcurrencyLease')).toBeNull();
            });
            expect(acquire).toHaveBeenCalledWith(`fixture-${routingMode}`, expect.objectContaining({ maxConcurrency: 1, queueLimit: 0 }));
            expect(release).toHaveBeenCalledTimes(1);
        } finally { acquire.mockRestore(); selection.mockRestore(); clearTimeout(manager.saveTimer); }
    });

    test('maps temporary model cooldown to 429 with Retry-After metadata', () => {
        const error = createProviderSelectionError('gemini-antigravity', 'gemini-2.5-flash-lite', {
            totalCandidateCount: 3,
            eligibleCandidateCount: 0,
            filterReasons: { model_cooldown: 3 },
            nextModelRecoveryTime: '2026-08-25T10:00:09.000Z'
        });

        expect(error).toMatchObject({
            status: 429,
            code: 'MODEL_RATE_LIMITED',
            retryAfter: '2026-08-25T10:00:09.000Z'
        });
    });

    test('maps disabled or refresh-required credentials to 503', () => {
        const error = createProviderSelectionError('gemini-antigravity', 'gemini-2.5-flash-lite', {
            totalCandidateCount: 3,
            eligibleCandidateCount: 0,
            filterReasons: { disabled: 1, needs_refresh: 2 }
        });

        expect(error).toMatchObject({ status: 503, code: 'PROVIDER_CREDENTIALS_UNAVAILABLE' });
    });

    test('maps unsupported models to 404 and reserves 500 for internal failures', () => {
        const error = createProviderSelectionError('gemini-antigravity', 'gemini-unknown', {
            totalCandidateCount: 2,
            eligibleCandidateCount: 0,
            filterReasons: { model_unsupported: 2 }
        });

        expect(error).toMatchObject({ status: 404, code: 'MODEL_NOT_SUPPORTED' });
    });
});
