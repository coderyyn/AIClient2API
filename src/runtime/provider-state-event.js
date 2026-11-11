import { cooldownVersion } from '../providers/antigravity-cooldown-state.js';

const MUTABLE_STATE_FIELDS = [
    'openaiQuotaRecovery',
    'isHealthy', 'needsRefresh', 'errorCount', 'usageCount',
    'lastUsed', 'lastSuccessTime', 'lastRefreshTime', 'lastRefreshAttemptTime', 'lastHealthStateTime', 'lastErrorTime', 'lastErrorMessage', 'lastHealthCheckTime',
    'lastHealthCheckModel', 'scheduledRecoveryTime', 'refreshCount',
    'antigravityQuotaHealth', 'codexQuotaHealth', 'codexRateLimitCooldown', 'lastKnownAntigravityPlan',
    'lastKnownAntigravityPlanUpdatedAt', 'lastKnownCodexPlan', 'lastKnownCodexPlanUpdatedAt'
];

const MONOTONIC_TIME_FIELDS = new Set([
    'lastUsed',
    'lastSuccessTime',
    'lastHealthCheckTime',
    'lastRefreshTime',
    'lastRefreshAttemptTime',
    'lastHealthStateTime',
    'lastKnownAntigravityPlanUpdatedAt',
    'lastKnownCodexPlanUpdatedAt'
]);

const HEALTH_STATE_FIELDS = new Set([
    'openaiQuotaRecovery',
    'isHealthy',
    'errorCount',
    'usageCount',
    'refreshCount',
    'lastErrorTime',
    'lastErrorMessage',
    'lastHealthStateTime',
    'scheduledRecoveryTime'
]);

const HEALTH_CHECK_METADATA_FIELDS = new Set([
    'lastHealthCheckTime',
    'lastHealthCheckModel'
]);

function toTimestamp(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? parsed : null;
}

function quotaStateTimestamp(state) {
    if (!state || typeof state !== 'object') return -Infinity;
    return toTimestamp(state.updatedAt)
        ?? toTimestamp(state.lastErrorTime)
        ?? toTimestamp(state.scheduledRecoveryTime)
        ?? -Infinity;
}

export function mergeQuotaState(currentValue, incomingValue) {
    if (!currentValue || typeof currentValue !== 'object') return structuredClone(incomingValue);
    if (!incomingValue || typeof incomingValue !== 'object') return structuredClone(currentValue);

    const merged = { ...structuredClone(currentValue), ...structuredClone(incomingValue) };
    const childKeys = new Set([
        ...Object.keys(currentValue),
        ...Object.keys(incomingValue)
    ]);
    for (const childKey of childKeys) {
        const incomingChild = incomingValue[childKey];
        const currentChild = currentValue[childKey];
        if (!incomingChild || typeof incomingChild !== 'object' || Array.isArray(incomingChild)) continue;
        if (!currentChild || typeof currentChild !== 'object' || Array.isArray(currentChild)) {
            merged[childKey] = structuredClone(incomingChild);
            continue;
        }

        if (childKey === 'families' || childKey === 'models') {
            merged[childKey] = { ...structuredClone(currentChild) };
            for (const [name, incomingEntry] of Object.entries(incomingChild)) {
                const currentEntry = currentChild[name];
                if (!currentEntry || !incomingEntry || typeof incomingEntry !== 'object') {
                    merged[childKey][name] = structuredClone(incomingEntry);
                    continue;
                }
                const incomingAt = quotaStateTimestamp(incomingEntry);
                const currentAt = quotaStateTimestamp(currentEntry);
                // A recovery applies only to the exact cooldown it probed. A stale
                // worker snapshot of that old cooldown must not resurrect it.
                if (currentEntry.recoversVersion === cooldownVersion(incomingEntry)) continue;
                if (currentEntry.supersedesVersion === cooldownVersion(incomingEntry)) continue;
                const supersedes = incomingEntry.supersedesVersion || incomingEntry.recoversVersion;
                if (supersedes === cooldownVersion(currentEntry)) {
                    merged[childKey][name] = structuredClone(incomingEntry);
                    continue;
                }
                // Coalesced state events can skip intermediate versions. Accept a
                // newer recovery, but prefer a different 429 when timestamps tie.
                if (supersedes && currentEntry.isHealthy === false && incomingAt <= currentAt) continue;
                if (incomingAt >= currentAt || (incomingAt === -Infinity && currentAt === -Infinity)) {
                    merged[childKey][name] = structuredClone(incomingEntry);
                }
            }
            continue;
        }

        const incomingAt = quotaStateTimestamp(incomingChild);
        const currentAt = quotaStateTimestamp(currentChild);
        if (incomingAt < currentAt && currentAt !== -Infinity) {
            merged[childKey] = structuredClone(currentChild);
        } else {
            merged[childKey] = structuredClone(incomingChild);
        }
    }
    return merged;
}

export function createProviderStateEvent(providerType, config = {}, configRevision = 0) {
    const state = {};
    for (const field of MUTABLE_STATE_FIELDS) {
        if (config[field] !== undefined) state[field] = structuredClone(config[field]);
    }
    return {
        type: 'provider_state',
        providerType: String(providerType || ''),
        uuid: String(config.uuid || ''),
        configRevision: Number(configRevision || 0),
        state,
        occurredAt: new Date().toISOString()
    };
}

export function applyProviderStateEvent(providerPools, event, current = {}) {
    if (Number(event?.configRevision || 0) < Number(current.revision || 0)) return false;
    const incomingEventAt = toTimestamp(event?.occurredAt);
    const currentEventAt = toTimestamp(current.stateEventAt);
    if (currentEventAt !== null && (incomingEventAt === null || incomingEventAt <= currentEventAt)) return false;
    const providers = providerPools?.[event?.providerType];
    if (!Array.isArray(providers)) return false;
    const target = providers.find(provider => provider.uuid === event.uuid);
    if (!target) return false;
    const incomingHealthStateTime = toTimestamp(event.state?.lastHealthStateTime);
    const currentHealthStateTime = toTimestamp(target.lastHealthStateTime);
    const incomingQuotaRecovery = event.state?.openaiQuotaRecovery;
    const quotaRecoveryIsStale = (incomingQuotaRecovery !== undefined
        && Number(incomingQuotaRecovery?.revision || 0) < Number(target.openaiQuotaRecovery?.revision || 0))
        || (target.openaiQuotaRecovery && target.openaiQuotaRecovery.phase !== 'normal'
            && incomingQuotaRecovery === undefined && event.state?.isHealthy === true);
    const healthStateIsStale = quotaRecoveryIsStale || (currentHealthStateTime !== null &&
        (incomingHealthStateTime === null || incomingHealthStateTime < currentHealthStateTime));
    const incomingHealthCheckTime = toTimestamp(event.state?.lastHealthCheckTime);
    const currentHealthCheckTime = toTimestamp(target.lastHealthCheckTime);
    const healthCheckMetadataIsStale = currentHealthCheckTime !== null &&
        (incomingHealthCheckTime === null || incomingHealthCheckTime < currentHealthCheckTime);
    const incomingRefreshRequestIsStale = event.state?.needsRefresh === true &&
        target.needsRefresh !== true &&
        currentHealthStateTime !== null &&
        (incomingHealthStateTime === null || incomingHealthStateTime < currentHealthStateTime);
    for (const field of MUTABLE_STATE_FIELDS) {
        if (event.state?.[field] === undefined) continue;
        if (field === 'needsRefresh' && incomingRefreshRequestIsStale) continue;
        if (healthStateIsStale && (HEALTH_STATE_FIELDS.has(field) || field === 'needsRefresh')) continue;
        if (healthCheckMetadataIsStale && HEALTH_CHECK_METADATA_FIELDS.has(field)) continue;
        if (MONOTONIC_TIME_FIELDS.has(field)) {
            const incomingTime = toTimestamp(event.state[field]);
            const currentTime = toTimestamp(target[field]);
            if (currentTime !== null && (incomingTime === null || incomingTime < currentTime)) continue;
        }
        if (field === 'usageCount' && !healthStateIsStale) {
            const incomingHealth = toTimestamp(event.state.lastHealthStateTime);
            const currentHealth = toTimestamp(target.lastHealthStateTime);
            if (incomingHealth === null || (currentHealth !== null && incomingHealth < currentHealth)) {
                target[field] = Math.max(Number(target[field] || 0), Number(event.state[field] || 0));
                continue;
            }
        }
        if (field === 'antigravityQuotaHealth' || field === 'codexQuotaHealth' || field === 'codexRateLimitCooldown') {
            target[field] = mergeQuotaState(target[field], event.state[field]);
        } else {
            target[field] = structuredClone(event.state[field]);
        }
    }
    return true;
}
