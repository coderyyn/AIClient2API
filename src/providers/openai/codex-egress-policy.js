// Account settings travel through the existing revisioned provider_config_sync.
// Never persist defaults while resolving a request on an execution worker.
export const CODEX_IDENTITY_VERSIONS = Object.freeze(['0.169.0', '0.175.0', '0.177.3']);
// codex-rs/core/src/client.rs at rust-v0.169.0 and rust-v0.175.0.
// Beta features are optional in the native CLI; neither pack invents enabled flags.
export const CODEX_IDENTITY_PACKAGES = Object.freeze({
    '0.169.0': Object.freeze({ betaFeatures: null, installationHeader: false, excludeStreamFields: null }),
    '0.177.3': Object.freeze({ betaFeatures: null, installationHeader: true,
        excludeStreamFields: 'delta.sequence_number,reasoning.added.encrypted_content' }),
    '0.175.0': Object.freeze({ betaFeatures: null, installationHeader: true,
        excludeStreamFields: 'delta.sequence_number,reasoning.added.encrypted_content' })
});
export const CODEX_REQUEST_POLICY_CACHE = Symbol('codexRequestPolicyCache');
export const CODEX_GROUP_LIMIT_FIELDS = Object.freeze([
    'lunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'
]);
const ENUMS = Object.freeze({
    identity: ['legacy', 'fixed'], identityVersion: CODEX_IDENTITY_VERSIONS,
    retryPolicy: ['legacy', 'strict'], session: ['off', 'device', 'session', 'mapped', 'full'],
    timeContext: ['native', 'proxy']
});
const invalid = key => Object.assign(new Error(`Invalid Codex policy field: ${key}`), {
    status: 400, code: 'INVALID_CODEX_POLICY'
});

export function normalizeCodexPolicyFields(data) {
    const result = { ...data };
    for (const [key, values] of Object.entries(ENUMS)) {
        if (!Object.hasOwn(result, key)) continue;
        if (result[key] === null || result[key] === '') { result[key] = null; continue; }
        if (!values.includes(result[key])) throw invalid(key);
    }
    for (const key of CODEX_GROUP_LIMIT_FIELDS) {
        if (!Object.hasOwn(result, key)) continue;
        const value = result[key];
        if (value === undefined || value === null || value === '') { result[key] = null; continue; }
        const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
        if (!Number.isSafeInteger(parsed) || parsed <= 0) throw invalid(key);
        result[key] = parsed;
    }
    return result;
}

function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
    }
    return value;
}

// Runtime configuration can contain proxy helpers or cycles. Snapshot only
// data, without retaining/freezing objects owned by another request or worker.
function cloneConfigData(value, ancestors = new Set()) {
    if (value === null || typeof value !== 'object') return typeof value === 'function' || typeof value === 'symbol' ? undefined : value;
    if (ancestors.has(value)) return undefined;
    if (value instanceof Date) return value.toISOString();
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return undefined;
    ancestors.add(value);
    const result = Array.isArray(value) ? [] : {};
    for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) continue;
        const child = cloneConfigData(descriptor.value, ancestors);
        if (child !== undefined) Object.defineProperty(result, key, { value: child, enumerable: true, writable: true, configurable: true });
    }
    ancestors.delete(value);
    return result;
}

export function summarizeCodexPolicy(policy) {
    return { identity: policy.identity, identityVersion: policy.identityVersion,
        retryPolicy: policy.retryPolicy, session: policy.session, timeContext: policy.timeContext };
}

export function createCodexEgressPolicy(config = {}, globalConfig = {}) {
    const identity = config.identity === 'fixed' ? 'fixed' : 'legacy';
    const session = ENUMS.session.includes(config.session) ? config.session
        : ['off', 'device', 'session', 'full'].includes(config.codexFingerprintMode) ? config.codexFingerprintMode : 'off';
    return freeze({
        identity,
        identityVersion: identity === 'fixed' ? (CODEX_IDENTITY_VERSIONS.includes(config.identityVersion) ? config.identityVersion : '0.175.0') : null,
        retryPolicy: config.retryPolicy === 'strict' ? 'strict' : 'legacy',
        session,
        // All accounts retain proxy time context by default; native is opt-in.
        timeContext: config.timeContext || 'proxy',
        config: cloneConfigData(config),
        globalConfig: cloneConfigData({ CODEX_IMAGE_HELPER_MODEL: globalConfig.CODEX_IMAGE_HELPER_MODEL })
    });
}
