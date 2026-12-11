import { applyStrictCodexError, getCodexRetryDelayMs, shouldRetryCodex429, advanceCodexCredentialSwitches } from '../src/providers/openai/codex-retry-policy.js';
import { applyProviderRateLimitCooldown } from '../src/utils/common.js';

test.each([400, 429])('sharing quota HTTP %s becomes credential quota 429 with full reset', status => {
    const error = { response: { status, data: { error: { code: 'subscription_sharing_usage_limit_exceeded', resets_in_seconds: 7200 } } } };
    expect(applyStrictCodexError(error)).toBe('quota_exhausted');
    expect(error).toMatchObject({ shouldSwitchCredential: true, retryAfterMs: 7200000, response: { status: 429 } });
    expect(shouldRetryCodex429(error)).toBe(false);
    const manager = { markCodexQuotaBucketUnhealthy: jest.fn() };
    const now = Date.now();
    applyProviderRateLimitCooldown({ error, config: {}, providerPoolManager: manager, providerType: 'openai-codex-oauth', providerUuid: 'Test-1', requestedModel: 'gpt-6-sol' });
    expect(manager.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
    expect(manager.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()).toBeGreaterThanOrEqual(now + 7200000);
});

test('strict retains full Retry-After while legacy retains its existing short wait', () => {
    const error = { response: { status: 429, headers: { 'retry-after': '7200' } } };
    expect(getCodexRetryDelayMs(error)).toBe(30000);
    applyStrictCodexError(error);
    expect(getCodexRetryDelayMs(error)).toBe(7200000);
    expect(error.shouldSwitchCredential).toBe(true);
    const manager = { markCodexRateLimitCooldown: jest.fn() };
    applyProviderRateLimitCooldown({ error, config: {}, providerPoolManager: manager, providerType: 'openai-codex-oauth', providerUuid: 'Test-1', requestedModel: 'gpt-6-sol' });
    expect(manager.markCodexRateLimitCooldown).toHaveBeenCalledTimes(1);
});

test.each([
    [403, 'account_deactivated', 'account disabled', 'banned'],
    [401, 'verification_required', 'verification required', 'verification_required'],
    [403, '', 'Cloudflare challenge', 'waf'],
    [400, 'content_policy_violation', 'policy refusal', 'safety_refusal'],
    [503, 'server_is_overloaded', 'overloaded', 'overload'],
    [500, 'server_error', 'unexpected', 'other']
])('strict %s %s does not switch credentials', (status, code, message, category) => {
    const error = { response: { status, data: { error: { code, message } } } };
    expect(applyStrictCodexError(error)).toBe(category);
    expect(error.shouldSwitchCredential).toBe(false);
});

test('strict never switches after visible output and bounds malformed reset delays', () => {
    const error = { response: { status: 429, headers: { 'retry-after': '99999999999999' } } };
    applyStrictCodexError(error, { hasVisibleOutput: true });
    expect(error.skipRetry).toBe(true);
    expect(error.shouldSwitchCredential).toBe(false);
    expect(error.retryAfterMs).toBe(8 * 24 * 3600000);
});

test('official Key fallback does not consume an OAuth credential switch', () => {
    const codex = 'openai-codex-oauth', key = 'openaiResponses-custom';
    expect(advanceCodexCredentialSwitches(0, codex, codex)).toBe(1);
    expect(advanceCodexCredentialSwitches(2, codex, key)).toBe(2);
    expect(advanceCodexCredentialSwitches(2, key, codex)).toBe(2);
});

test('quota reset wins over a shorter Retry-After and recognizes an explicit quota type', () => {
    const error = { response: { status: 429, headers: { 'retry-after': '30' }, data: { error: {
        code: 'rate_limit_exceeded', type: 'usage_limit_reached', resets_in_seconds: 7200
    } } } };
    expect(applyStrictCodexError(error)).toBe('quota_exhausted');
    expect(error.retryAfterMs).toBe(7200000);
    expect(getCodexRetryDelayMs(error)).toBe(7200000);
    const manager = { markCodexQuotaBucketUnhealthy: jest.fn() };
    const now = Date.now();
    applyProviderRateLimitCooldown({ error, config: {}, providerPoolManager: manager, providerType: 'openai-codex-oauth', providerUuid: 'Test-1', requestedModel: 'gpt-6-sol' });
    expect(manager.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()).toBeGreaterThanOrEqual(now + 7200000);
});
