import { nonLunaWeight } from '../providers/openai/non-luna-weight.js';
import { CODEX_GROUP_LIMIT_FIELDS } from '../providers/openai/codex-egress-policy.js';
import { createHash } from 'crypto';

function normalizedList(value) {
    return Array.isArray(value)
        ? [...new Set(value.map(item => String(item)))].sort()
        : [];
}

function normalizedInteger(value) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function createCredentialManifest(providerPools = {}) {
    const manifest = [];
    for (const providerType of Object.keys(providerPools).sort()) {
        const providers = Array.isArray(providerPools[providerType]) ? providerPools[providerType] : [];
        for (const provider of providers) {
            manifest.push({
                providerType,
                uuid: String(provider?.uuid || ''),
                enabled: provider?.isDisabled !== true,
                ...(providerType === 'openaiResponses-custom' ? {
                    quotaResetDay: provider?.quotaResetDay ?? null,
                    quotaResetTimezone: provider?.quotaResetTimezone || 'Asia/Shanghai'
                } : {}),
                supportedModels: normalizedList(provider?.supportedModels),
                notSupportedModels: normalizedList(provider?.notSupportedModels),
                concurrencyLimit: normalizedInteger(provider?.concurrencyLimit),
                queueLimit: normalizedInteger(provider?.queueLimit),
                ...(providerType === 'openai-codex-oauth' ? { rpmLimit: provider?.rpmLimit ?? 0, codexAllowNonLuna: provider?.codexAllowNonLuna !== false,
                    ...Object.fromEntries(['identity', 'identityVersion', 'retryPolicy', 'session', 'timeContext', ...CODEX_GROUP_LIMIT_FIELDS]
                        .filter(key => provider?.[key] !== undefined).map(key => [key, provider[key]])) } : {}),
                ...(/^openai-codex-oauth(?:-|$)/.test(providerType) ? { nonLunaWeight: nonLunaWeight(provider) } : {}),
                weight: Number.isFinite(Number(provider?.providerWeight)) && Number(provider.providerWeight) > 0
                    ? Number(provider.providerWeight)
                    : 1
            });
        }
    }
    return manifest.sort((left, right) => {
        const typeOrder = left.providerType.localeCompare(right.providerType);
        return typeOrder || left.uuid.localeCompare(right.uuid);
    });
}

export function fingerprintCredentialManifest(manifest) {
    return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

