import { getProviderModels } from '../provider-models.js';
import { createCodexEgressPolicy } from './codex-egress-policy.js';

export const GPT6_ASTRA_MODEL = 'gpt-6-astra';
export const GPT61_SOL_MODEL = 'gpt-6.1-sol';
export const GPT61_TERRA_MODEL = 'gpt-6.1-terra';
export const GPT62_MODELS = Object.freeze(['gpt-6.2-astra', 'gpt-6.2-sol']);
export const CODEX_GPT6_OVERRIDE_MODELS = Object.freeze(['gpt-6-astra', 'gpt-6-sol', GPT61_SOL_MODEL, GPT61_TERRA_MODEL, 'gpt-6-luna', ...GPT62_MODELS, 'gpt-6.3-astra']);
export const CODEX_62_CATALOG_VERSION = '0.169.0';
export const GPT63_ASTRA_MODEL = 'gpt-6.3-astra';
export const CODEX_STABLE_VERSION = '0.177.3';
export const CODEX_63_MIN_VERSION = '0.177.0';

export function isGpt63Model(model) {
    return String(model || '').trim().toLowerCase().replace(/-(?:fast|ultrafast)$/, '') === GPT63_ASTRA_MODEL;
}

export function codex63Error(message, code = 'INVALID_GPT63_PARAMETER') {
    return Object.assign(new Error(`[Codex] ${message}`), { status: 400, statusCode: 400, code,
        skipRetry: true, skipErrorCount: true, shouldSwitchCredential: false });
}

export function assertGpt63Speed(model, tier) {
    if (isGpt63Model(model) && (/-ultrafast$/i.test(String(model).trim()) || String(tier || '').trim().toLowerCase() === 'ultrafast')) {
        throw codex63Error('gpt-6.3-astra does not support Ultrafast');
    }
}

export function codex63ConfigRejection(model, config = {}, globalConfig = {}) {
    const merged = { ...globalConfig, ...config };
    const target = resolveCodexOutboundModel(String(model || '').replace(/-(?:fast|ultrafast)$/i, ''), merged);
    return codex63OutboundRejection(target, merged);
}

export function codex63OutboundRejection(target, config = {}) {
    if (!isGpt63Model(target)) return null;
    const policy = createCodexEgressPolicy({ identity: config.identity, identityVersion: config.identityVersion });
    const merged = config;
    const version = policy.identity === 'fixed' ? policy.identityVersion
        : String(merged.CODEX_VERSION || '').trim() || String(merged.CODEX_USER_AGENT || '').match(/\/(\d+\.\d+\.\d+)/)?.[1] || CODEX_STABLE_VERSION;
    const parts = String(version).match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (!parts || !(Number(parts[1]) > 0 || Number(parts[2]) >= 177)) return 'CODEX_CLIENT_VERSION_UNSUPPORTED';
    const uaVersion = String(merged.CODEX_USER_AGENT || '').match(/\/(\d+\.\d+\.\d+)/)?.[1];
    if (merged.identity !== 'fixed' && uaVersion && uaVersion !== version) return 'CODEX_CLIENT_IDENTITY_MISMATCH';
    return null;
}

// The OAuth wire uses disabled for the native Persistent preset. The API
// Responses beta is a separate explicit shape and must never acquire effort.
export function normalizeGpt63Reasoning(body = {}, { oauth = true } = {}) {
    const reasoning = { ...body.reasoning };
    const effort = body.reasoning?.effort ?? body.reasoning_effort;
    if (reasoning.experimental?.persistent !== undefined) {
        if (reasoning.experimental.persistent?.deadline !== '24h' || effort != null ||
            !body.tools?.some(tool => tool.type === 'clock')) {
            throw codex63Error('Persistent requires deadline=24h, clock tool and omitted effort');
        }
        delete reasoning.effort;
        return reasoning;
    }
    const requested = String(effort ?? '').trim().toLowerCase();
    if (requested === 'persistent' || requested === 'disabled') {
        if (!oauth) throw codex63Error('API Persistent requires reasoning.experimental.persistent and clock');
        return { ...reasoning, effort: 'disabled' };
    }
    if (requested === 'ultra') return { ...reasoning, effort: 'xhigh' };
    if (requested && !['low', 'medium', 'high', 'xhigh', 'max'].includes(requested)) {
        throw codex63Error(`Unsupported gpt-6.3-astra reasoning effort: ${requested}`);
    }
    return { ...reasoning, effort: requested || 'low' };
}

export function prepareGpt63ApiRequest(body = {}, { responses = true } = {}) {
    if (!isGpt63Model(body.model)) return body;
    assertGpt63Speed(body.model, body.service_tier);
    if (!responses && body.reasoning?.experimental?.persistent !== undefined) {
        throw codex63Error('Persistent requires the Responses API');
    }
    const result = sanitizeCodexModelParameters(body.model, body);
    result.reasoning = normalizeGpt63Reasoning(body, { oauth: false });
    result.model = String(body.model).replace(/-fast$/i, '');
    if (/-fast$/i.test(body.model) && (!body.service_tier || body.service_tier === 'default')) result.service_tier = 'priority';
    delete result.reasoning_effort;
    if (!responses) {
        result.reasoning_effort = result.reasoning.effort;
        delete result.reasoning;
    }
    for (const key of ['temperature', 'top_p', 'logprobs', 'top_logprobs', 'reasoning', 'reasoning_effort']) {
        if (!Object.hasOwn(result, key)) delete body[key];
    }
    return Object.assign(body, result);
}

export function applyGpt63ResponseTier(attempt, response, outboundModel = attempt?.outboundModel, sentTier) {
    if (!attempt || !isGpt63Model(outboundModel)) return;
    const normalized = String(outboundModel).replace(/-(?:fast|ultrafast)$/i, '');
    const wasAlias = attempt.outboundModel !== normalized;
    attempt.outboundModel = normalized;
    const reportedTier = response?.service_tier;
    const knownTier = ['default', 'priority', 'fast'].includes(reportedTier);
    // Codex OAuth can echo default even for Fast. Its attempt already records
    // the final wire tier after alias expansion, remapping and retries.
    if (/^openai-codex-oauth(?:-|$)/.test(attempt.providerType)) {
        if (knownTier) attempt.upstreamServiceTier = reportedTier;
        return;
    }
    if (knownTier) attempt.serviceTier = reportedTier;
    else if ((attempt.serviceTier == null || wasAlias) && ['default', 'priority', 'fast'].includes(sentTier)) attempt.serviceTier = sentTier;
}

export function isGpt62Model(model) {
    return GPT62_MODELS.includes(String(model || '').trim().toLowerCase().replace(/-(?:fast|ultrafast)$/, ''));
}

export function requiresCodex62Ultrafast(model, tier) {
    return isGpt62Model(model) && (tier === 'ultrafast' ||
        ((!tier || tier === 'default') && /-ultrafast$/i.test(model)));
}

export function codex62UltrafastUnavailable(model) {
    return Object.assign(new Error(`No available Codex OAuth account supports Ultrafast for ${model}`), {
        status: 503,
        code: 'CODEX_ULTRAFAST_UNAVAILABLE',
        responseFailureCode: 'CODEX_ULTRAFAST_UNAVAILABLE',
        skipErrorCount: true,
        skipRetry: true
    });
}

const GPT6_SOL_LUNA_MODELS = new Set(['gpt-6-sol', 'gpt-6-luna']);

const GPT6_ASTRA_REASONING_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

// GPT-6.1 family (Sol, Terra): reasoning effort is independent of the speed tier.
export function isGpt61Model(model) {
    const base = String(model || '').trim().toLowerCase().replace(/-(?:fast|ultrafast)$/, '');
    return base === GPT61_SOL_MODEL || base === GPT61_TERRA_MODEL;
}

export function isGpt6AstraModel(model) {
    const normalized = String(model || '').trim().toLowerCase();
    return normalized === GPT6_ASTRA_MODEL ||
        normalized === `${GPT6_ASTRA_MODEL}-fast` ||
        normalized === `${GPT6_ASTRA_MODEL}-ultrafast`;
}

// 凭据级一对一改写（临时方案）：config.codexModelRemap = { "gpt-6-astra": "gpt-5.6-sol", ... }
export function resolveCodexModelRemap(model, config = {}) {
    const remap = config.codexModelRemap;
    if (!remap || typeof remap !== 'object' || Array.isArray(remap)) return null;
    // The adapter resolves a Fast alias against its base before sending.
    const name = String(model || '').trim().toLowerCase();
    const normalized = name === `${GPT63_ASTRA_MODEL}-fast` ? GPT63_ASTRA_MODEL : name;
    const entry = Object.entries(remap).find(([source]) => String(source).trim().toLowerCase() === normalized);
    if (!entry) return null;
    const target = String(entry[1] || '').trim().toLowerCase();
    assertGpt63Speed(target);
    if (!getProviderModels('openai-codex-oauth').includes(target)) {
        throw new Error(`[Codex] 无效的凭据级模型改写目标: ${target}`);
    }
    return target;
}

export function resolveCodexOutboundModel(model, config = {}) {
    const normalized = String(model || '').trim();
    assertGpt63Speed(normalized);
    const remapped = resolveCodexModelRemap(normalized, config);
    if (remapped) return remapped;
    if (!isCodexGpt6OverrideApplied(normalized, config)) return normalized;
    const target = String(config.codexGpt6OverrideModel || 'gpt-6-luna').trim().toLowerCase();
    if (!CODEX_GPT6_OVERRIDE_MODELS.includes(target)) {
        throw new Error(`[Codex] 无效的 GPT-6 上游目标模型: ${target}`);
    }
    return target;
}

export function isCodexGpt6OverrideApplied(model, config = {}) {
    if (resolveCodexModelRemap(model, config)) return true;
    return (config.codexGpt6OverrideEnabled === true || config.codexGpt6OverrideEnabled === 'true')
        && /^gpt-(?!image-)/i.test(String(model || '').trim());
}

export function normalizeCodexReasoningEffort(model, effort, isFast = /-(?:fast|ultrafast)$/i.test(String(model || ''))) {
    const requested = String(effort || '').trim().toLowerCase();
    if (isGpt63Model(model)) return normalizeGpt63Reasoning({ reasoning: { effort } }).effort;
    if (isGpt62Model(model)) {
        return GPT6_ASTRA_REASONING_LEVELS.has(requested) || requested === 'ultra' ? requested : 'low';
    }
    // GPT-6.1 speed tiers do not select a reasoning effort.
    if (isGpt61Model(model)) {
        if (requested === 'minimal') return 'low';
        return GPT6_ASTRA_REASONING_LEVELS.has(requested) ? requested : 'medium';
    }
    if (isFast) return 'xhigh';
    if (isGpt6AstraModel(model)) {
        if (requested === 'minimal') return 'low';
        if (GPT6_ASTRA_REASONING_LEVELS.has(requested)) return requested;
        return 'medium';
    }
    if (GPT6_SOL_LUNA_MODELS.has(String(model || '').trim().toLowerCase())) {
        if (requested === 'minimal') return 'low';
        if (['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(requested)) return requested;
        return 'medium';
    }
    return requested === 'minimal' ? 'none' : (requested || 'medium');
}

export function sanitizeCodexModelParameters(model, body = {}) {
    const sanitized = { ...body };
    const isSolOrLuna = GPT6_SOL_LUNA_MODELS.has(String(model || '').trim().toLowerCase());
    const reasoningEffort = String(body.reasoning?.effort || body.reasoning_effort || 'medium').trim().toLowerCase();
    if (isGpt6AstraModel(model) || isGpt61Model(model) || isGpt62Model(model) || isGpt63Model(model) || (isSolOrLuna && reasoningEffort !== 'none')) {
        delete sanitized.temperature;
        delete sanitized.top_p;
        delete sanitized.top_logprobs;
        if (isGpt63Model(model)) delete sanitized.logprobs;
        if (Array.isArray(sanitized.include)) {
            sanitized.include = sanitized.include.filter(item => item !== 'message.output_text.logprobs');
        }
    }
    return sanitized;
}

export function getCodexModelIds(baseModels = []) {
    const models = Array.isArray(baseModels) ? baseModels : [];
    const speedModels = models.filter(model => !GPT6_SOL_LUNA_MODELS.has(model) && model !== 'gpt-image-2.5');
    const ultrafastModels = models.filter(model =>
        model === 'gpt-5.6-sol' || model === GPT6_ASTRA_MODEL || model === GPT61_SOL_MODEL
    );
    return [...new Set([
        ...models,
        ...speedModels.map(model => `${model}-fast`),
        ...ultrafastModels.map(model => `${model}-ultrafast`)
    ])];
}
