const MODES = new Set(['off', 'shadow', 'enforce']);
const RETRY_EGRESS_MODES = new Set(['off', 'prefer']);
const LIMITS = Object.freeze({
    windowMs: [60000, 1000, 300000, true], failureAccounts: [2, 2, 100, true],
    cooldownMs: [10000, 1000, 60000, true], maxCooldownMs: [60000, 1000, 300000, true],
    maxRetryRatio: [0.1, 0, 1], retryBurst: [1, 0, 20, true],
    maxConcurrentRetries: [4, 1, 32, true], maxConcurrentRetriesPerGroup: [2, 1, 16, true],
    reserveNormalSlots: [1, 0, 32, true], redisTimeoutMs: [150, 20, 500, true],
    probeTtlMs: [110000, 1000, 120000, true]
});
const invalid = () => Object.assign(new Error('Invalid lunaRetry configuration'), {status:400, code:'invalid_luna_retry_config'});

// A complete object replaces this policy. Missing health and budget modes remain
// off and retries prefer another exit; null resets it. Bad on-disk/IPC input
// turns everything off, whereas management writes reject it.
export function normalizeLunaRetryConfig(value, { strict = false } = {}) {
    if (value === null || value === undefined) return undefined;
    try {
        if (typeof value !== 'object' || Array.isArray(value)
            || Object.keys(value).some(key => !['egressMode','budgetMode','retryEgressMode',...Object.keys(LIMITS)].includes(key))) throw invalid();
        const result = {};
        for (const key of ['egressMode','budgetMode']) {
            if (Object.hasOwn(value,key) && !MODES.has(value[key])) throw invalid();
            result[key] = Object.hasOwn(value,key) ? value[key] : 'off';
        }
        if (Object.hasOwn(value,'retryEgressMode')) {
            if (!RETRY_EGRESS_MODES.has(value.retryEgressMode)) throw invalid();
            result.retryEgressMode = value.retryEgressMode;
        }
        for (const [key, [fallback, min, max, integer]] of Object.entries(LIMITS)) {
            const v = value[key];
            if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max
                || integer && !Number.isInteger(v))) throw invalid();
            result[key] = v ?? fallback;
        }
        if (result.maxCooldownMs < result.cooldownMs) throw invalid();
        return result;
    } catch (error) {
        if (strict) throw error;
        return {egressMode:'off',budgetMode:'off',retryEgressMode:'off'};
    }
}

export function lunaRetrySettings(config = {}) {
    const normalized = normalizeLunaRetryConfig(config.lunaRetry) || {};
    return { ...Object.fromEntries(Object.entries(LIMITS).map(([k,v]) => [k,v[0]])),
        egressMode:'off',budgetMode:'off',retryEgressMode:'prefer', ...normalized };
}
