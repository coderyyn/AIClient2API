import { nonLunaWeight } from '../providers/openai/non-luna-weight.js';
import { normalizeRpmLimit } from '../runtime/provider-rpm.js';
import { normalizeCodexImageHelperModel } from '../providers/openai/codex-image-helper.js';
import { normalizeCodexPolicyFields } from '../providers/openai/codex-egress-policy.js';

const PROVIDER_STRING_ARRAY_CONFIG_FIELDS = [
    'DEFAULT_MODEL_PROVIDERS',
    'PROXY_ENABLED_PROVIDERS',
    'TLS_SIDECAR_ENABLED_PROVIDERS'
];

const PROVIDER_BOOLEAN_CONFIG_FIELDS = [
    'TLS_SIDECAR_ENABLED'
];

const LEGACY_PROVIDER_PROXY_FIELDS = [
    'PROXY_URL',
    'PROXY_REQUIRED'
];

const LEGACY_CODEX_QUOTA_FIELDS = [
    'codexMax5hTokens',
    'codexMaxWeeklyTokens',
    'codexMax5hPercent',
    'codexMaxWeeklyPercent',
    'codex53Max5hPercent',
    'codex53MaxWeeklyPercent'
];

// 对象型凭据配置不能经表单提交（表单会把对象变成 "[object Object]"）；非对象值一律丢弃，保留已有值。
const PROVIDER_OBJECT_CONFIG_FIELDS = [
    'codexModelRemap'
];

const PROVIDER_POSITIVE_NUMBER_CONFIG_FIELDS = [
    'providerWeight'
];

const PROVIDER_NON_NEGATIVE_NUMBER_CONFIG_FIELDS = [
    'codexGeneralMax5hPercent',
    'codexGeneralMaxWeeklyPercent',
    'antigravityGeminiMax5hPercent',
    'antigravityGeminiMaxWeeklyPercent',
    'antigravityThirdPartyMax5hPercent',
    'antigravityThirdPartyMaxWeeklyPercent'
];

function normalizeStringArrayConfigValue(value) {
    if (Array.isArray(value)) {
        return value
            .filter(item => item !== undefined && item !== null && item !== false)
            .map(item => String(item).trim())
            .filter(Boolean);
    }

    if (value === undefined || value === null || typeof value === 'boolean') {
        return [];
    }

    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) {
            return [];
        }

        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) {
                    return normalizeStringArrayConfigValue(parsed);
                }
            } catch {
                // Fall back to comma-separated parsing below.
            }
        }

        return trimmed
            .split(',')
            .map(item => item.trim())
            .filter(Boolean);
    }

    return [];
}

function normalizeBooleanConfigValue(value) {
    if (typeof value === 'boolean') {
        return value;
    }

    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (['true', '1', 'yes', 'on', 'enabled'].includes(normalized)) {
            return true;
        }
        if (['false', '0', 'no', 'off', 'disabled', ''].includes(normalized)) {
            return false;
        }
    }

    return Boolean(value);
}

function normalizePositiveNumberConfigValue(value, fallback = 1) {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }

    return parsed;
}

function normalizeNonNegativeNumberConfigValue(value, fallback = 0) {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }

    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return fallback;
    }

    return parsed;
}

/**
 * Provider edit UI renders unknown provider fields as text inputs. If root-level
 * proxy/TLS settings are stored on a provider node, arrays and booleans can
 * round-trip as strings and silently disable proxy routing. Normalize only known
 * typed fields that are present in the request, without adding new fields.
 */
export function normalizeProviderConfigFields(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;

    const result = normalizeCodexPolicyFields(data);
    if (Object.hasOwn(result, 'nonLunaWeight') && result.nonLunaWeight !== nonLunaWeight(result)) {
        throw Object.assign(new Error('nonLunaWeight must be an integer from 1 to 100'), {
            status: 400, code: 'INVALID_NON_LUNA_WEIGHT'
        });
    }
    if (Object.hasOwn(result, 'CODEX_IMAGE_HELPER_MODEL')) {
        result.CODEX_IMAGE_HELPER_MODEL = normalizeCodexImageHelperModel(result.CODEX_IMAGE_HELPER_MODEL);
    }
    for (const key of LEGACY_PROVIDER_PROXY_FIELDS) {
        delete result[key];
    }
    for (const key of LEGACY_CODEX_QUOTA_FIELDS) {
        delete result[key];
    }

    for (const key of PROVIDER_STRING_ARRAY_CONFIG_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            result[key] = normalizeStringArrayConfigValue(result[key]);
        }
    }

    for (const key of PROVIDER_OBJECT_CONFIG_FIELDS) {
        const value = result[key];
        if (Object.prototype.hasOwnProperty.call(result, key) &&
            (!value || typeof value !== 'object' || Array.isArray(value))) {
            delete result[key];
        }
    }

    for (const key of PROVIDER_BOOLEAN_CONFIG_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            result[key] = normalizeBooleanConfigValue(result[key]);
        }
    }

    for (const key of PROVIDER_POSITIVE_NUMBER_CONFIG_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            result[key] = normalizePositiveNumberConfigValue(result[key], 1);
        }
    }

    for (const key of PROVIDER_NON_NEGATIVE_NUMBER_CONFIG_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
            result[key] = normalizeNonNegativeNumberConfigValue(result[key], 0);
        }
    }

    if (Object.hasOwn(result, 'codexAllowNonLuna')) {
        if (typeof result.codexAllowNonLuna !== 'boolean') throw Object.assign(new Error('codexAllowNonLuna must be boolean'), { status: 400, code: 'INVALID_CODEX_MIXED_ROUTING' });
    }
    if (Object.hasOwn(result, 'rpmLimit')) result.rpmLimit = normalizeRpmLimit(result.rpmLimit);
    return result;
}
