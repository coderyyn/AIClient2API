import { getProviderModels } from '../provider-models.js';

export const GPT6_ASTRA_MODEL = 'gpt-6-astra';
export const GPT61_SOL_MODEL = 'gpt-6.1-sol';
export const GPT61_TERRA_MODEL = 'gpt-6.1-terra';
export const GPT62_MODELS = Object.freeze(['gpt-6.2-astra', 'gpt-6.2-sol']);
export const CODEX_GPT6_OVERRIDE_MODELS = Object.freeze(['gpt-6-astra', 'gpt-6-sol', GPT61_SOL_MODEL, GPT61_TERRA_MODEL, 'gpt-6-luna', ...GPT62_MODELS]);
export const CODEX_62_CATALOG_VERSION = '0.169.0';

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
    const normalized = String(model || '').trim().toLowerCase();
    const entry = Object.entries(remap).find(([source]) => String(source).trim().toLowerCase() === normalized);
    if (!entry) return null;
    const target = String(entry[1] || '').trim().toLowerCase();
    if (!getProviderModels('openai-codex-oauth').includes(target)) {
        throw new Error(`[Codex] 无效的凭据级模型改写目标: ${target}`);
    }
    return target;
}

export function resolveCodexOutboundModel(model, config = {}) {
    const normalized = String(model || '').trim();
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
    if (isGpt6AstraModel(model) || isGpt61Model(model) || isGpt62Model(model) || (isSolOrLuna && reasoningEffort !== 'none')) {
        delete sanitized.temperature;
        delete sanitized.top_p;
        delete sanitized.top_logprobs;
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
