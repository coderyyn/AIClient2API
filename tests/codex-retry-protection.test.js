import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
    getCodexOverloadRetryDelayMs,
    getCodexOverloadRetryMaxAttempts,
    getCodexRetryDelayMs,
    hasCodexRetryBudget,
    planCodexOverloadDelay,
    shouldRetryCodex429
} from '../src/providers/openai/codex-retry-policy.js';
import { getCachedModelList, clearModelListCache } from '../src/services/model-list-cache.js';

afterEach(() => jest.restoreAllMocks());

describe('Codex retry protection', () => {
    test.each(['legacy','strict'])('%s treats upstream wait as a floor, without spending the remaining budget', retryPolicy => {
        const config = { CODEX_RETRY_MAX_DURATION_MS: 3500 };
        const state = {policy:{config, retryPolicy}, startedAt:1000};
        const delay = (retryAfterMs, remaining=Infinity) =>
            planCodexOverloadDelay({retryAfterMs},state,remaining,1500);
        expect(delay(0)).toBe(800);
        expect(delay(1350)).toBe(1350);
        expect(delay(1350,1300)).toBeNull();
        expect(delay(3000)).toBeNull();
        config.CODEX_RETRY_MAX_DURATION_MS = 0;
        expect(delay(5000)).toBe(5000);
        expect(delay(5001)).toBeNull();
        config.CODEX_OVERLOAD_RETRY_MAX_DELAY_MS = 1000;
        expect(delay(1100)).toBeNull();
    });
    test('retries upstream 429 using Retry-After instead of immediately surfacing it', () => {
        const error = { response: { status: 429, headers: { 'retry-after': '3' } } };

        expect(shouldRetryCodex429(error, { attempts: 0, maxAttempts: 2 })).toBe(true);
        expect(getCodexRetryDelayMs(error, { fallbackMs: 800, maxDelayMs: 10000 })).toBe(3000);
    });

    test('stops retrying after the per-credential budget is exhausted', () => {
        const error = { response: { status: 429 } };

        expect(shouldRetryCodex429(error, { attempts: 2, maxAttempts: 2 })).toBe(false);
    });

    test('does not retry non-429 responses', () => {
        expect(shouldRetryCodex429({ response: { status: 500 } }, { attempts: 0, maxAttempts: 2 })).toBe(false);
    });

    test('stops the retry chain when the unified total duration budget is exhausted', () => {
        expect(hasCodexRetryBudget({ startedAt: 1000, now: 31001, maxDurationMs: 30000 })).toBe(false);
        expect(hasCodexRetryBudget({ startedAt: 1000, now: 29999, maxDurationMs: 30000 })).toBe(true);
    });

    test('caps same-credential overload waits at 5 seconds even when delay is configured higher', () => {
        expect(getCodexOverloadRetryDelayMs({ CODEX_OVERLOAD_RETRY_DELAY_MS: 99999 })).toBe(5000);
        expect(getCodexOverloadRetryDelayMs({
            CODEX_OVERLOAD_RETRY_DELAY_MS: 99999,
            CODEX_OVERLOAD_RETRY_MAX_DELAY_MS: 60000
        })).toBe(5000);
        expect(getCodexOverloadRetryDelayMs({ CODEX_OVERLOAD_RETRY_DELAY_MS: 800 })).toBe(800);
        expect(getCodexOverloadRetryMaxAttempts({})).toBe(3);
    });

    test('coalesces concurrent model list fetches and reuses the short-lived result', async () => {
        clearModelListCache();
        let calls = 0;
        const loader = async () => {
            calls += 1;
            await new Promise(resolve => setTimeout(resolve, 5));
            return { data: [{ id: 'gpt-5.5' }] };
        };

        const [first, second] = await Promise.all([
            getCachedModelList('openai-codex-oauth:openai', loader, { ttlMs: 1000 }),
            getCachedModelList('openai-codex-oauth:openai', loader, { ttlMs: 1000 })
        ]);

        expect(calls).toBe(1);
        expect(second).toEqual(first);
        await getCachedModelList('openai-codex-oauth:openai', loader, { ttlMs: 1000 });
        expect(calls).toBe(1);
    });
});
