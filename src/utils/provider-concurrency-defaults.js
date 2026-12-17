// Starting limits for newly added Codex accounts; raise them per account later.
const NEW_CODEX_LIMITS = { rpmLimit: 200, lunaRpmLimit: 180, nonLunaRpmLimit: 20, lunaConcurrencyLimit: 5, nonLunaConcurrencyLimit: 2 };
const isUnset = value => [undefined, null, '', 0, '0'].includes(value);

export function applyNewProviderConcurrencyDefaults(providerType, config) {
    if (providerType === 'openai-codex-oauth') {
        const result = { ...config };
        // The add form submits 0 for blank fields, which would mean unlimited.
        // Invalid values stay untouched so the normal validation rejects them.
        for (const [field, value] of Object.entries(NEW_CODEX_LIMITS)) {
            if (isUnset(result[field])) result[field] = value;
        }
        if (isUnset(result.concurrencyLimit)) {
            const groups = [result.lunaConcurrencyLimit, result.nonLunaConcurrencyLimit];
            const total = groups.every(value => ['number', 'string'].includes(typeof value))
                ? Number(groups[0]) + Number(groups[1]) : NaN;
            if (Number.isSafeInteger(total)) result.concurrencyLimit = total;
        }
        return result;
    }
    if (providerType !== 'gemini-antigravity') return config;
    const result = { ...config };
    for (const field of ['concurrencyLimit', 'queueLimit']) {
        if (result[field] === undefined || result[field] === null || result[field] === '') result[field] = 15;
    }
    return result;
}
