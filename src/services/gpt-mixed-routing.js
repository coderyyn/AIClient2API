import { isCurrentOpenAIQuotaTrial } from './openai-quota-recovery.js';
import { bindCapturedRequestGuard } from '../utils/request-io-capture.js';
import { catalogTextOnly, assertCatalogDeadline, prepareMixedCatalogCandidates, allowsMixedCatalogModel, mixedCatalogSelection, validateMixedCatalogSend } from './gpt-mixed-catalog.js';
import { nonLunaWeight } from '../providers/openai/non-luna-weight.js';
import { officialRoutingAuthorization, officialCredentialFingerprint, effectiveOfficialConfig, officialModelDenied, officialOpenAIConfig, captureMixedOfficialOutput } from './openai-official-direct.js';
import { runtimeBinding } from '../runtime/provider-runtime-state.js';
import { codexGroupLimits } from '../providers/openai/codex-group-limits.js';
import { createHash } from 'node:crypto';
import { resolveCodexAffinityKey } from './codex-affinity.js';
import requestContext from '../utils/context.js';
import { assertNoContentFallbackAllowed } from '../runtime/codex-no-content.js';
import { getNextQuotaResetTime } from '../utils/quota-reset-time.js';
import { getProviderModels } from '../providers/provider-models.js';
import { resolveCodexOutboundModel, codex63ConfigRejection, assertGpt63Speed, isGpt63Model } from '../providers/openai/codex-model-capabilities.js';
import { resolveCodexSparkAlias, createUnsupportedCodexModelError } from '../providers/openai/codex-model-routing.js';
import { getProviderLeaseScope, registerProviderLease } from '../runtime/provider-lease-scope.js';
import { resolveKeyRoutingAssignment } from './codex-key-routing.js';

export const MIXED_CODEX = 'openai-codex-oauth';
export const MIXED_KEY = 'openaiResponses-custom';
export const MIXED_POLICY_ERROR = 'PROVIDER_POLICY_CHANGED';
const baseModel = model => String(model || '').replace(/-(fast|ultrafast)$/, '');

export function normalizeMixedModel(model) {
    const value = String(model || '').trim().toLowerCase().replace(/^openai-codex-oauth:/, '');
    return resolveCodexSparkAlias(value) || value;
}

export function isMixedTextModel(model) {
    return /^gpt-(?!image(?:-|$))/.test(normalizeMixedModel(model));
}

export function isLunaModel(model) {
    return /-luna(?:-(?:fast|ultrafast))?$/.test(normalizeMixedModel(model));
}

export function mixedCandidateRejection(type, provider, model, options = {}) {
    if (!provider || provider.isDisabled || provider.isArchived) return 'DISABLED';
    if (provider.isHealthy === false || provider.needsRefresh) return 'UNHEALTHY';
    if (Date.parse(provider.scheduledRecoveryTime) > Date.now()) return 'COOLDOWN';
    const original = options.originalModel || model;
    if (provider.notSupportedModels?.some(id => [original, baseModel(original), model, baseModel(model)].includes(id))) return 'MODEL_UNSUPPORTED';
    if (type === MIXED_CODEX) {
        if (codex63ConfigRejection(model, provider)) return 'CODEX_CLIENT_VERSION_UNSUPPORTED';
        if (!isLunaModel(model) && provider.codexAllowNonLuna === false) return 'LUNA_ONLY';
        const supported = getProviderModels(type);
        const baseAlias = isGpt63Model(model) || model === 'gpt-6.2-sol-fast';
        const codexFast = baseAlias && /-fast$/.test(model) && supported.includes(baseModel(model));
        if ((!supported.includes(model) && !codexFast) || provider.notSupportedModels?.includes(model) ||
            (isGpt63Model(model) && provider.notSupportedModels?.includes(baseModel(model)))) return 'MODEL_UNSUPPORTED';
        if (baseModel(resolveCodexOutboundModel(baseAlias ? baseModel(model) : model, provider)) !== baseModel(model)) return 'MODEL_REMAP_CONFLICT';
    } else if (type === MIXED_KEY) {
        if (officialModelDenied(provider, model)) return 'MODEL_UNSUPPORTED';
        if (allowsMixedCatalogModel(type, provider, model, options)) return null;
        if (model === 'gpt-6.3-astra-fast' && officialOpenAIConfig(type, provider)) return 'MODEL_CATALOG_UNAVAILABLE';
        if (!Array.isArray(provider.supportedModels) || !provider.supportedModels.includes(model)) return 'MODEL_CATALOG_UNAVAILABLE';
    } else return 'PROVIDER_UNSUPPORTED';
    return null;
}

function unavailable(code = 'PROVIDER_CREDENTIALS_UNAVAILABLE') {
    return Object.assign(new Error('No eligible GPT credential is available'), {
        status: 503, statusCode: 503, code, skipErrorCount: true
    });
}

function coordinationFailure() {
    return Object.assign(new Error('GPT routing coordination is unavailable'), {
        status: 503, statusCode: 503, code: 'COORDINATION_UNAVAILABLE', skipErrorCount: true, origin: 'local_provider_policy'
    });
}

// Called only from the model-request entrypoint. No prompt or credential is
// retained in the routing state or response binding.
export function prepareMixedRequest(config, model, body, path, isImageRequest = false) {
    requestContext.set('gptImageRequest', Boolean(isImageRequest));
    assertGpt63Speed(model, body?.service_tier);
    if (isImageRequest || !/\/v1\/(?:responses|chat\/completions)$/.test(path || '')) {
        requestContext.set('gptRequestPolicy', null);
        return;
    }
    requestContext.set('gptRequestPolicy', {
        entryProvider: config.MODEL_PROVIDER,
        model: normalizeMixedModel(model),
        originalModel: String(model || '').trim().toLowerCase().replace(/^openai-codex-oauth:/, ''),
        codexAffinityOnly: Boolean(resolveCodexAffinityKey(config, config.MODEL_PROVIDER, model)),
        hasTools: !catalogTextOnly(body),
        previousResponseId: typeof body?.previous_response_id === 'string' ? body.previous_response_id : null
    });
}

// The caller can replace its routing state or throw a new exception during
// quota settlement. Neither operation can give a dispatched request a new grant.
const submittedCatalogRequests = new WeakSet();
export function hasSubmittedMixedCatalog() {
    return submittedCatalogRequests.has(requestContext.getStore());
}

export async function selectMixedRoute(manager, config, requestedModel, options = {}) {
    if (hasSubmittedMixedCatalog()) throw Object.assign(unavailable(MIXED_POLICY_ERROR), {
        origin: 'local_provider_policy', skipRetry: true, shouldSwitchCredential: false, skipErrorCount: true
    });
    const policy = requestContext.get('gptRequestPolicy');
    if (!policy || !manager) return null;
    if (config.GPT_MIXED_ROUTING_ENABLED !== true) {
        if (policy.entryProvider === MIXED_CODEX && policy.previousResponseId && isMixedTextModel(requestedModel)) {
            if (!manager.coordination?.getMixedResponseBinding) throw coordinationFailure();
            let binding;
            try {
                binding = await manager.coordination.getMixedResponseBinding(
                    getProviderLeaseScope().keyRef || 'anonymous', policy.previousResponseId);
            } catch { throw coordinationFailure(); }
            if (binding?.providerType === MIXED_KEY) {
                const error = unavailable('GPT_CONTINUATION_UNAVAILABLE');
                error.message = 'This response belongs to a temporarily unavailable provider. Start a new conversation.';
                throw error;
            }
        }
        return null;
    }
    const previousState = requestContext.get('gptMixedState');
    if (options.routingStrategy === 'image-round-robin') return null;
    const model = normalizeMixedModel(requestedModel);
    if (!isMixedTextModel(model)) return null;
    const explicitPrefix = String(requestedModel || '').split(':');
    if (explicitPrefix.length > 1 && explicitPrefix[0] !== MIXED_CODEX) return null;
    const entryProvider = explicitPrefix.length > 1 ? explicitPrefix[0] : config.MODEL_PROVIDER;
    if ((entryProvider !== MIXED_CODEX || policy.entryProvider === MIXED_KEY) && !previousState?.selection) return null;
    const routing = resolveKeyRoutingAssignment(config.potluckKeyData || {});
    // These paths already enforce their own account ownership and group rules.
    // They never gain access to the API-key pool from mixed routing.
    if (routing.routingMode !== 'pool') return null;
    // Luna keeps the native Codex path (weights, queues, hot shards) and only uses
    // mixed routing to reach official Keys when no OAuth candidate exists.
    const codexFirst = isLunaModel(model);
    if (codexFirst && policy.previousResponseId) return null;
    const affinityOnly = policy.codexAffinityOnly;
    // Affinity is a preference inside the authorized mixed pool, not a provider restriction.
    policy.codexAffinityOnly = false;
    if (policy.previousResponseId) {
        throw Object.assign(new Error('Submit complete conversation input without previous_response_id.'), {
            status: 400, statusCode: 400, code: 'FULL_CONTEXT_REQUIRED',
            shouldSwitchCredential: false, skipErrorCount: true
        });
    }
    const affinity = resolveCodexAffinityKey(config, MIXED_CODEX, requestedModel);
    const reliableAffinity = affinity && ['prompt_cache_key', 'thread_id', 'session_id'].includes(affinity.source);
    const affinityKey = reliableAffinity
        ? `mixed-session:${createHash('sha256').update(String(config.potluckApiKey)).digest('hex')}:${model}:${affinity.key}`
        : '';

    if (!manager.coordination?.getMixedResponseBinding) throw coordinationFailure();
    const keyRef = getProviderLeaseScope().keyRef || 'anonymous';
    let binding = null;
    if (policy.previousResponseId) {
        try {
            binding = await manager.coordination.getMixedResponseBinding(keyRef, policy.previousResponseId);
        } catch {
            throw coordinationFailure();
        }
        if (!binding) return null;
    }
    const rejected = {};
    const candidates = [];
    const excluded = new Set(options.excludeProviderUuids || []);
    const attemptedCandidates = previousState?.attemptedCandidates || new Set();
    if (previousState?.selection) {
        attemptedCandidates.add(`${previousState.selection.providerType}:${previousState.selection.uuid}`);
    }
    let candidateOptions = { ...(previousState ? { ...options, excludeProviderUuids: [] } : options), originalModel: policy.originalModel };
    let catalogOptions = { originalModel: policy.originalModel };
    const authorize = officialRoutingAuthorization(config);
    const candidateBindings = new Map();
    const collect = async type => {
        await manager._hydrateCodexPoolSnapshot(type, manager.providerStatus[type] || [], model);
        if (type === MIXED_KEY && !codexFirst && !policy.hasTools) {
            catalogOptions = { ...await prepareMixedCatalogCandidates(manager, config, model, options.serviceTier), originalModel: policy.originalModel };
            candidateOptions = { ...candidateOptions, ...catalogOptions };
        }
        let healthy;
        try {
            healthy = await manager._getHealthyProvidersForType(type, model, candidateOptions);
        } catch (error) {
            const capacity = ['PROVIDER_CONCURRENCY_EXHAUSTED', 'PROVIDER_RPM_LIMIT_EXCEEDED', 'PROVIDER_QUEUE_EXHAUSTED'].includes(error.code)
                || ['PROVIDER_CONCURRENCY_EXHAUSTED', 'PROVIDER_RPM_LIMIT_EXCEEDED', 'PROVIDER_QUEUE_EXHAUSTED'].includes(error.details?.reason);
            if (error.terminalProviderQueue || (codexFirst && type === MIXED_CODEX && capacity)) throw error;
            if (Number(error.status || error.statusCode) !== 429 || (!error.filterReasons && !capacity)) throw error;
            // Exhaustion in one pool must not prevent considering the other pool.
            healthy = [];
        }
        const healthyIds = new Set(healthy.map(p => p.uuid || p.config.uuid));
        for (const item of manager.providerStatus[type] || []) {
            const provider = item.config;
            let reason = mixedCandidateRejection(type, provider, model, candidateOptions);
            if (!reason && type === MIXED_KEY && options.serviceTier === 'ultrafast' &&
                !provider.supportedModels.includes(baseModel(model) + '-ultrafast')) reason = 'MODEL_UNSUPPORTED';
            if (!healthyIds.has(provider.uuid)) reason ||= 'QUOTA_OR_HEALTH';
            if (attemptedCandidates.has(`${type}:${provider.uuid}`) || (!previousState && excluded.has(provider.uuid))) reason ||= 'ALREADY_TRIED';
            if (binding && (binding.providerType !== type || binding.uuid !== provider.uuid)) reason ||= 'CONTINUATION_BOUND';
            if (reason) {
                rejected[`${type}:${provider.uuid}`] = reason;
                continue;
            }
            candidateBindings.set(`${type}:${provider.uuid}`, { generation: runtimeBinding(provider),
                fingerprint: type === MIXED_KEY ? officialCredentialFingerprint(type, effectiveOfficialConfig(config, provider)) : null });
            candidates.push({
                providerType: type,
                uuid: provider.uuid,
                concurrencyLimit: provider.concurrencyLimit || 0,
                ...(type === MIXED_CODEX ? codexGroupLimits(model, provider, config) : {}),
                ...(type === MIXED_CODEX && !codexFirst ? {
                    nonLunaWeight: nonLunaWeight(provider),
                    lunaConcurrencyLimit: provider.lunaConcurrencyLimit,
                    lunaRpmLimit: provider.lunaRpmLimit
                } : {}),
                rpmLimit: type === MIXED_CODEX ? provider.rpmLimit || 0 : 0,
                mixedResetAt: type === MIXED_KEY
                    ? getNextQuotaResetTime(provider.quotaResetDay, provider.quotaResetTimezone) || 0 : 0
            });
        }
    };
    let lease;
    let capacityError;
    for (const type of [MIXED_CODEX, MIXED_KEY]) {
        await collect(type);
        const eligible = candidates.filter(candidate => candidate.providerType === type);
        if (codexFirst && type === MIXED_CODEX && eligible.length) {
            policy.codexAffinityOnly = affinityOnly;
            return null;
        }
        if (!eligible.length) continue;
        const scope = `${model}:${type}:${eligible.map(candidate => candidate.uuid).sort().join(',')}`;
        if (authorize && !await authorize()) throw unavailable(MIXED_POLICY_ERROR);
        if (type === MIXED_KEY && !codexFirst) assertCatalogDeadline();
        try {
            lease = await manager.coordination.acquire(eligible, { requestedModel: model, mixedScope: scope, affinityKey,
                legacyAffinityKey: reliableAffinity ? `${MIXED_CODEX}:${requestedModel}:${affinity.key}` : '' });
            if (lease) break;
        } catch (error) {
            // Queue exhaustion/deadline is terminal, even on non-Luna requests.
            if (error.terminalProviderQueue || error.code === 'PROVIDER_QUEUE_EXHAUSTED' || error.details?.reason === 'PROVIDER_QUEUE_EXHAUSTED'
                || error.queueTimedOut || error.queueOutcome === 'timeout') throw error;
            if (Number(error.status || error.statusCode) === 429) capacityError = error;
            else if (error.status || error.statusCode) throw error;
            else throw coordinationFailure();
        }
    }
    if (!lease && capacityError) throw capacityError;
    if (!lease && codexFirst) { policy.codexAffinityOnly = affinityOnly; return null; }
    if (!lease && !candidates.length && Object.values(rejected).length && Object.values(rejected).every(r => ['MODEL_UNSUPPORTED', 'MODEL_CATALOG_UNAVAILABLE', 'MODEL_REMAP_CONFLICT'].includes(r))) throw createUnsupportedCodexModelError(model);
    if (!lease) throw unavailable(binding ? 'GPT_CONTINUATION_UNAVAILABLE' : undefined);
    const provider = manager._findProvider(lease.providerType, lease.uuid)?.config;
    // Never strand a lease when the queue expires during asynchronous admission.
    const paidGrant = lease.providerType === MIXED_KEY && !codexFirst;
    const captured = candidateBindings.get(`${lease.providerType}:${lease.uuid}`);
    try {
        if (paidGrant) assertCatalogDeadline();
        if (manager.isSelectableRuntime?.(lease.providerType, lease.uuid) === false
            || mixedCandidateRejection(lease.providerType, provider, model, candidateOptions)
        || captured?.generation !== runtimeBinding(provider)
        || lease.providerType === MIXED_KEY && captured?.fingerprint !== officialCredentialFingerprint(MIXED_KEY, effectiveOfficialConfig(config, provider))
        || authorize && !await authorize()) throw unavailable(MIXED_POLICY_ERROR);
        const blocked = manager.codexDispatchBlock?.(lease.providerType, provider);
        if (blocked) throw blocked;
        if (paidGrant) assertCatalogDeadline();
    } catch (error) {
        await manager.coordination.release(lease.leaseId);
        throw error;
    }
    await registerProviderLease(getProviderLeaseScope(), manager.coordination, lease, model);
    const selection = { providerType: lease.providerType, uuid: lease.uuid, model };
    requestContext.set('gptMixedState', { manager, config, authorize, captured, catalogOptions,
        catalog: mixedCatalogSelection(lease.providerType, provider, model, candidateOptions),
        selection, keyRef, attemptedCandidates, binding: Boolean(binding), boundIds: new Set() });
    if (requestContext.get('gptMixedState').catalog) captureMixedOfficialOutput();
    // The immutable generation is captured before adapters or business work run.
    const selectedProvider = manager.captureProviderConfig?.(provider, lease.providerType) || provider;
    const metadata = { reason: binding ? 'CONTINUATION_BOUND' : lease.mixedReason || 'EQUAL_SHARE',
        selectedProviderType: lease.providerType, selectedProviderUuid: lease.uuid, excluded: rejected,
        ...(requestContext.get('gptMixedState').catalog ? { catalogQualified: true } : {}) };
    config._modelRouting = { requestedModel: model, actualModel: model, gptMixed: metadata };
    return { provider: selectedProvider, selection, model, metadata };
}

export function assertAffinityProvider(type) {
    if (requestContext.get('gptRequestPolicy')?.codexAffinityOnly && type !== MIXED_CODEX && !type?.startsWith(`${MIXED_CODEX}-`)) {
        throw Object.assign(unavailable('CODEX_AFFINITY_PROVIDER_MISMATCH'), {
            origin: 'local_provider_policy', shouldSwitchCredential: false
        });
    }
}

function mixedSelectionRejection(state, type, uuid, quotaTicket = null) {
    const provider = state.manager._findProvider(type, uuid)?.config;
    const trial = type === MIXED_KEY && isCurrentOpenAIQuotaTrial(quotaTicket, state.manager, uuid);
    const eligible = trial && provider ? { ...provider, isHealthy: true, quotaAvailable: true, scheduledRecoveryTime: null } : provider;
    if (state.manager.isSelectableRuntime?.(type,uuid) === false) return 'CREDENTIAL_CHANGED';
    let reason = mixedCandidateRejection(type, eligible, state.selection.model, state.catalogOptions);
    if (state.selection.providerType !== type || state.selection.uuid !== uuid
        || state.captured?.generation !== runtimeBinding(provider)) reason ||= 'CREDENTIAL_CHANGED';
    if (type === MIXED_KEY && state.captured?.fingerprint !== officialCredentialFingerprint(type,
        effectiveOfficialConfig(state.manager.globalConfig || state.config, provider))) reason ||= 'CREDENTIAL_CHANGED';
    if (state.manager.globalConfig?.GPT_MIXED_ROUTING_ENABLED === false || state.config?.GPT_MIXED_ROUTING_ENABLED !== true
        || resolveKeyRoutingAssignment(state.config?.potluckKeyData || {}).routingMode !== 'pool') reason ||= 'AUTHORIZATION_CHANGED';
    return reason;
}

export async function validateMixedSend(type, uuid, quotaTicket = null) {
    // An activated Codex request must never enter the Key adapter's own retry
    // loop, even if a caller reconstructs a body or bypasses normal selection.
    if (type === MIXED_KEY) assertNoContentFallbackAllowed();
    assertAffinityProvider(type);
    const state = requestContext.get('gptMixedState');
    const policy = requestContext.get('gptRequestPolicy');
    if (!state && !policy) return;
    let manager = state?.manager;
    if (!manager) {
        const { getProviderPoolManager } = await import('./service-manager.js');
        manager = getProviderPoolManager();
    }
    if (!state && manager?.globalConfig?.GPT_MIXED_ROUTING_ENABLED !== true && type !== MIXED_KEY) return;
    if (!manager) return;
    const model = state?.selection?.model || policy?.model;
    if (!isMixedTextModel(model)) return;
    const provider = manager?._findProvider(type, uuid)?.config;
    // Legacy continuation and explicitly fixed routes retain model remapping,
    // but always honor a disabled credential and its Luna-only switch.
    let reason = null;
    if (state) {
        reason = mixedSelectionRejection(state, type, uuid, quotaTicket);
        if (state.authorize && !await state.authorize()) reason ||= 'AUTHORIZATION_CHANGED';
        reason ||= mixedSelectionRejection(state, type, uuid, quotaTicket);
    }
    else if (!provider || provider.isDisabled || provider.isArchived) reason = 'DISABLED';
    else if (type === MIXED_CODEX && !isLunaModel(model) && provider.codexAllowNonLuna === false) reason = 'LUNA_ONLY';
    if (reason) throw Object.assign(unavailable(state?.binding ? 'GPT_CONTINUATION_UNAVAILABLE' : MIXED_POLICY_ERROR), {
        origin: 'local_provider_policy', shouldSwitchCredential: !state?.binding, skipErrorCount: true,
        details: { reason }, retryAfterMs: 1000
    });
}

export function hasMixedNativeAttempts(type) {
    return type === MIXED_KEY && Boolean(requestContext.get('gptMixedState')?.selection);
}

export async function bindMixedResponse(value) {
    const state = requestContext.get('gptMixedState');
    if (!state?.selection) return;
    const id = value?.response?.id || (value?.object === 'response' || value?.output ? value?.id : null);
    if (typeof id !== 'string' || !id || state.boundIds.has(id)) return;
    try {
        await state.manager.coordination.setMixedResponseBinding(state.keyRef, id, state.selection);
    } catch {
        throw coordinationFailure();
    }
    state.boundIds.add(id);
}

export function wrapMixedService(service) {
    const wrapped = Object.create(service);
    wrapped.generateContent = async (...args) => {
        const result = await service.generateContent(...args);
        await bindMixedResponse(result);
        return result;
    };
    wrapped.generateContentStream = async function* (...args) {
        for await (const event of service.generateContentStream(...args)) {
            await bindMixedResponse(event);
            yield event;
        }
    };
    return wrapped;
}


export async function validateMixedNativeSend(config, body, client, endpoint, wire, quotaTicket = null) {
    const state = requestContext.get('gptMixedState');
    if (!state || state.selection.providerType !== MIXED_KEY) return;
    await validateMixedSend(MIXED_KEY, config.uuid, quotaTicket);
    const verifyAdapter = () => {
        const endpointBase = config.OPENAI_BASE_URL || 'https://api.openai.com/v1';
        return officialCredentialFingerprint(MIXED_KEY, effectiveOfficialConfig({}, config)) === state.captured.fingerprint
            && client?.defaults?.baseURL === endpointBase
            && client.defaults.headers?.Authorization === `Bearer ${config.OPENAI_API_KEY}`
            && ['/responses', '/chat/completions'].includes(endpoint)
            && (!state.catalog || wire.url === endpoint)
            && !wire.auth && !wire.params && (!state.catalog || wire.baseURL === undefined || wire.baseURL === endpointBase)
            && (wire.headers?.Authorization === undefined || wire.headers.Authorization === `Bearer ${config.OPENAI_API_KEY}`)
            && [state.selection.model, baseModel(state.selection.model)].includes(body.model);
    };
    const reject = () => { throw Object.assign(unavailable(MIXED_POLICY_ERROR), {
        origin: 'local_provider_policy', skipRetry: true, shouldSwitchCredential: false
    }); };
    if (!verifyAdapter()) reject();
    const catalogVerify = await validateMixedCatalogSend(state, config, body, client, endpoint, wire, quotaTicket);
    bindCapturedRequestGuard(wire, () => {
        if (requestContext.get('gptMixedState') !== state || mixedSelectionRejection(state, MIXED_KEY, config.uuid, quotaTicket)
            || !verifyAdapter() || catalogVerify && !catalogVerify()
            || state.authorize?.current && !state.authorize.current() || hasSubmittedMixedCatalog()) reject();
        // Synchronous with client.request, after all asynchronous checks, and
        // shared by the stream and unary transports for this one logical request.
        if (catalogVerify) submittedCatalogRequests.add(requestContext.getStore());
    });
}
