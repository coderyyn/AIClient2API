import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextCost, usesChannelPricing } from './context-pricing.cjs';

export const DEFAULT_CONVERSION_MODEL = 'gemini-2.5-flash';

// Single pricing source shared with scripts/usage-ledger/daily-usage-ledger.mjs.
const PRICING_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pricing.json');
const PRICING = JSON.parse(fs.readFileSync(PRICING_FILE, 'utf8'));

export const PRICING_VERSION = PRICING.pricingVersion;

const PRICE_PER_MILLION = PRICING.pricePerMillion;
const PRICE_SCHEDULE = PRICING.priceSchedule || {};
const LONG_CONTEXT_PRICING = PRICING.longContext || {};

const MODEL_PRICE_ALIASES = PRICING.modelPriceAliases;
const MODEL_PRICE_MULTIPLIERS = PRICING.modelPriceMultipliers || {};

// Bounded by the reviewed table, not by arbitrary client model names.
const CHANNEL_PRICES = new Map();
for (const name of [...Object.keys(PRICE_PER_MILLION), ...Object.keys(MODEL_PRICE_ALIASES), ...Object.keys(MODEL_PRICE_MULTIPLIERS)]) {
    const price = PRICE_PER_MILLION[resolvePricedModel(name).pricedModel];
    if (usesChannelPricing(price)) CHANNEL_PRICES.set(name, price);
}

export function getChannelPricing(model) {
    return CHANNEL_PRICES.get(normalizeModelName(model));
}

const GEMINI_CONVERSION_MODELS = [
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-3-flash',
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash'
];

const pricingDiagnostics = {
    estimatedAverageCount: 0,
    estimatedAverageTokens: 0,
    estimatedAverageUsd: 0,
    missingPriceCount: 0,
    missingPriceTokens: 0,
    lastEstimatedAt: null,
    lastMissingAt: null
};

export function getPricingDiagnostics() {
    return { ...pricingDiagnostics };
}

export function resetPricingDiagnostics() {
    for (const key of Object.keys(pricingDiagnostics)) {
        pricingDiagnostics[key] = key.startsWith('last') ? null : 0;
    }
}

function toNumber(value) {
    const num = Number(value);
    return Number.isFinite(num) ? num : 0;
}

function normalizeModelName(model) {
    return String(model || '').trim().toLowerCase();
}

function normalizePricedModelName(model) {
    const normalized = normalizeModelName(model);
    return MODEL_PRICE_ALIASES[normalized] || normalized;
}

function isTextPricingModel(model) {
    const normalized = normalizeModelName(model);
    return normalized !== '' && !/(?:image|audio|tts|transcrib|whisper)/.test(normalized);
}

function normalizeUsageParts(usage = {}, pricedModel = '') {
    const promptTokens = toNumber(usage.promptTokens);
    const cachedTokens = Math.min(promptTokens, toNumber(usage.cachedTokens));
    const cacheWriteTokens = toNumber(
        usage.cacheWriteTokens ?? usage.cache_write_tokens ??
        usage.cache_creation_input_tokens ?? usage.cache_creation_tokens ??
        usage.input_tokens_details?.cache_write_tokens ?? usage.input_tokens_details?.cache_creation_tokens
    );
    const billableInputTokens = Math.max(0, promptTokens - cachedTokens);
    const completionTokens = toNumber(usage.completionTokens);
    const reasoningTokens = toNumber(usage.reasoningTokens);
    const totalTokens = toNumber(usage.totalTokens) || (promptTokens + completionTokens);
    // Gemini usageMetadata reports thoughtsTokenCount separately from
    // candidatesTokenCount, while totalTokenCount includes both.
    const outputTokens = pricedModel.startsWith('gemini-') &&
        totalTokens >= promptTokens + completionTokens + reasoningTokens
        ? completionTokens + reasoningTokens : completionTokens;
    const imageOutputTokens = Math.min(completionTokens, toNumber(usage.imageOutputTokens));
    const classifiedTokens = billableInputTokens + cachedTokens + outputTokens;
    return { promptTokens, cachedTokens, cacheWriteTokens, billableInputTokens, outputTokens, imageOutputTokens, classifiedTokens, totalTokens };
}

function resolvePrice(pricedModel, at = new Date()) {
    const base = PRICE_PER_MILLION[pricedModel];
    if (!base) return null;
    const date = at instanceof Date ? at.toISOString().slice(0, 10) : String(at).slice(0, 10);
    const rate = (PRICE_SCHEDULE[pricedModel] || []).filter(entry => entry.from <= date).at(-1);
    return rate ? { ...base, ...rate } : base;
}

function getLongContextRates(parts, pricing, requestCount = 1) {
    if (pricing?.longContextFrom) {
        const applies = requestCount <= 1 && (pricing.longContextExclusive ? parts.promptTokens > pricing.longContextFrom : parts.promptTokens >= pricing.longContextFrom);
        return {
            inputMultiplier: applies ? pricing.longContextInputMultiplier || pricing.longContextMultiplier || 1 : 1,
            cachedInputMultiplier: applies ? pricing.longContextCachedInputMultiplier || pricing.longContextMultiplier || 1 : 1,
            outputMultiplier: applies ? pricing.longContextOutputMultiplier || pricing.longContextMultiplier || 1 : 1
        };
    }
    const threshold = toNumber(LONG_CONTEXT_PRICING.threshold);
    const isLongContext = threshold > 0 && parts.promptTokens > threshold;
    return {
        inputMultiplier: isLongContext ? (toNumber(LONG_CONTEXT_PRICING.inputMultiplier) || 1) : 1,
        cachedInputMultiplier: isLongContext ? (toNumber(LONG_CONTEXT_PRICING.cachedInputMultiplier) || 1) : 1,
        outputMultiplier: isLongContext ? (toNumber(LONG_CONTEXT_PRICING.outputMultiplier) || 1) : 1
    };
}

export function usesPerRequestPricing(model) {
    const name = normalizePricedModelName(model);
    return Boolean(MODEL_PRICE_MULTIPLIERS[name]?.promotion || PRICE_PER_MILLION[resolvePricedModel(name).pricedModel]?.longContextFrom);
}

function resolvePriceMultiplier(config, at) {
    const promotion = config?.promotion;
    return promotion && new Date(at ?? Date.now()) < new Date(promotion.before)
        ? promotion.multiplier : toNumber(config?.multiplier) || 1;
}

function resolvePricedModel(model, at = new Date()) {
    const normalized = normalizeModelName(model);
    const multiplierConfig = MODEL_PRICE_MULTIPLIERS[normalized];
    if (multiplierConfig?.baseModel) {
        return {
            displayModel: normalized,
            pricedModel: normalizePricedModelName(multiplierConfig.baseModel),
            multiplier: resolvePriceMultiplier(multiplierConfig, at),
            multiplierSource: multiplierConfig.source || ''
        };
    }

    const pricedModel = normalizePricedModelName(normalized);
    return {
        displayModel: pricedModel,
        pricedModel,
        multiplier: 1,
        multiplierSource: ''
    };
}

export function getConversionModels() {
    return GEMINI_CONVERSION_MODELS.map(model => ({
        model,
        pricing: PRICE_PER_MILLION[model]
    }));
}

export function normalizeConversionModel(model) {
    const normalized = normalizeModelName(model);
    return GEMINI_CONVERSION_MODELS.includes(normalized) ? normalized : DEFAULT_CONVERSION_MODEL;
}

export function getModelPricing(model, at = new Date()) {
    return resolvePrice(resolvePricedModel(model).pricedModel, at);
}

export function buildAveragePricingProfile(models = {}, { provider } = {}) {
    const totals = {
        billableInputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        inputUsd: 0,
        cachedInputUsd: 0,
        outputUsd: 0,
        usd: 0
    };
    let sampleModelCount = 0;

    for (const [model, usage] of Object.entries(models || {})) {
        if (!isTextPricingModel(model)) continue;
        const resolvedModel = resolvePricedModel(model);
        const pricing = getModelPricing(resolvedModel.pricedModel);
        if (!pricing) continue;
        const parts = normalizeUsageParts(usage);
        if (parts.totalTokens <= 0) continue;
        const multiplier = resolvedModel.multiplier;
        const longContextRates = getLongContextRates(parts, pricing, usage.requestCount);
        const channel = provider !== undefined ? contextCost(usage, pricing, provider, multiplier) : null;
        const inputUsd = channel?.inputUsd ?? parts.billableInputTokens * pricing.input * multiplier * longContextRates.inputMultiplier / 1_000_000;
        const cachedInputUsd = channel?.cachedInputUsd ?? parts.cachedTokens * pricing.cachedInput * multiplier * longContextRates.cachedInputMultiplier / 1_000_000;
        const outputUsd = channel?.outputUsd ?? parts.outputTokens * pricing.output * multiplier * longContextRates.outputMultiplier / 1_000_000;
        totals.billableInputTokens += channel?.billableInput ?? parts.billableInputTokens;
        totals.cachedTokens += channel?.cached ?? parts.cachedTokens;
        totals.outputTokens += parts.outputTokens;
        totals.totalTokens += parts.totalTokens;
        totals.inputUsd += inputUsd;
        totals.cachedInputUsd += cachedInputUsd;
        totals.outputUsd += outputUsd;
        totals.usd += inputUsd + cachedInputUsd + outputUsd;
        sampleModelCount += 1;
    }

    if (sampleModelCount === 0 || totals.totalTokens <= 0 || totals.usd <= 0) return null;
    return {
        input: totals.billableInputTokens > 0 ? totals.inputUsd * 1_000_000 / totals.billableInputTokens : null,
        cachedInput: totals.cachedTokens > 0 ? totals.cachedInputUsd * 1_000_000 / totals.cachedTokens : null,
        output: totals.outputTokens > 0 ? totals.outputUsd * 1_000_000 / totals.outputTokens : null,
        effective: totals.usd * 1_000_000 / totals.totalTokens,
        sampleTokens: totals.totalTokens,
        sampleUsd: totals.usd,
        sampleModelCount,
        pricingVersion: PRICING_VERSION
    };
}

function estimateFromAverageProfile(usage, profile) {
    const parts = normalizeUsageParts(usage);
    if (!profile || parts.totalTokens <= 0) return null;
    const fallback = toNumber(profile.effective);
    if (fallback <= 0) return null;
    const cacheWriteTokens = Math.max(0, parts.cacheWriteTokens);
    const fallbackTokens = Math.max(0, parts.totalTokens - cacheWriteTokens);
    let usd;
    if (parts.classifiedTokens > 0) {
        usd = (
            parts.billableInputTokens * (toNumber(profile.input) || fallback) +
            parts.cachedTokens * (toNumber(profile.cachedInput) || fallback) +
            parts.outputTokens * (toNumber(profile.output) || fallback)
        ) / 1_000_000;
        const unclassifiedTokens = Math.max(0, fallbackTokens - parts.classifiedTokens);
        usd += unclassifiedTokens * fallback / 1_000_000;
    } else {
        usd = fallbackTokens * fallback / 1_000_000;
    }
    return { usd, totalTokens: parts.totalTokens };
}

export function estimateUsageCost(usage = {}, model = DEFAULT_CONVERSION_MODEL, options = {}) {
    const resolvedModel = resolvePricedModel(model, options.at);
    const pricing = getModelPricing(resolvedModel.pricedModel, options.at);
    const parts = normalizeUsageParts(usage, resolvedModel.pricedModel);

    if (!pricing) {
        const average = estimateFromAverageProfile(usage, options.averageProfile);
        if (average) {
            const averageScope = options.averageScope || 'global-day';
            if (options.trackDiagnostics !== false) {
                pricingDiagnostics.estimatedAverageCount += 1;
                pricingDiagnostics.estimatedAverageTokens += average.totalTokens;
                pricingDiagnostics.estimatedAverageUsd += average.usd;
                pricingDiagnostics.lastEstimatedAt = new Date().toISOString();
            }
            return {
                usd: average.usd,
                actualUsd: 0,
                estimatedUsd: average.usd,
                estimatedPriceTokens: average.totalTokens,
                missingPriceTokens: 0,
                model: resolvedModel.displayModel || null,
                pricingVersion: PRICING_VERSION,
                pricingSource: 'estimated-average',
                estimationMethod: `${averageScope}-weighted-average`,
                estimationScope: averageScope,
                averageSampleTokens: toNumber(options.averageProfile?.sampleTokens),
                averageSampleModelCount: toNumber(options.averageProfile?.sampleModelCount)
            };
        }
        if (options.trackDiagnostics !== false) {
            pricingDiagnostics.missingPriceCount += 1;
            pricingDiagnostics.missingPriceTokens += parts.totalTokens;
            pricingDiagnostics.lastMissingAt = new Date().toISOString();
        }
        return {
            usd: 0,
            actualUsd: 0,
            estimatedUsd: 0,
            estimatedPriceTokens: 0,
            missingPriceTokens: parts.totalTokens,
            model: resolvedModel.displayModel || null,
            pricingVersion: PRICING_VERSION,
            pricingSource: 'missing'
        };
    }

    const channel = options.provider !== undefined ? contextCost(usage, pricing, options.provider, resolvedModel.multiplier) : null;
    if (channel) {
        const { usd, actualUsd, estimatedUsd, estimatedPriceTokens } = channel;
        return {
            usd, actualUsd, estimatedUsd, estimatedPriceTokens, missingPriceTokens: channel.missingPriceTokens,
            model: resolvedModel.displayModel, pricingVersion: PRICING_VERSION,
            pricingSource: resolvedModel.multiplierSource || pricing.source,
            ...(estimatedPriceTokens ? { estimationMethod: 'standard-rate-without-request-lengths' } : {}),
            priceMultiplier: resolvedModel.multiplier
        };
    }
    const aggregateOnly = pricing.longContextFrom && usage.requestCount > 1 && parts.promptTokens >= pricing.longContextFrom;
    const longContextRates = getLongContextRates(parts, pricing, usage.requestCount);
    const unknownImageTokens = pricing.imageOutput && !parts.imageOutputTokens
        ? Math.max(0, toNumber(usage.completionTokens)) : 0;
    const textOutputTokens = parts.outputTokens - parts.imageOutputTokens - unknownImageTokens;
    const imageInputTokens = pricing.imageInput ? Math.min(parts.promptTokens, toNumber(usage.imageInputTokens ?? usage.input_tokens_details?.image_tokens)) : 0;
    const cachedImageInputTokens = Math.min(imageInputTokens, parts.cachedTokens, toNumber(usage.cachedImageInputTokens ?? usage.input_tokens_details?.cached_tokens_details?.image_tokens));
    const billableImageInputTokens = imageInputTokens - cachedImageInputTokens;
    const standardUsd = (
        (billableImageInputTokens * ((pricing.imageInput || pricing.input) - pricing.input)) +
        (cachedImageInputTokens * ((pricing.imageCachedInput || pricing.cachedInput) - pricing.cachedInput)) +
        (parts.billableInputTokens * pricing.input * longContextRates.inputMultiplier) +
        (parts.cachedTokens * pricing.cachedInput * longContextRates.cachedInputMultiplier) +
        (textOutputTokens * pricing.output * longContextRates.outputMultiplier) +
        (parts.imageOutputTokens * (pricing.imageOutput || pricing.output) * longContextRates.outputMultiplier)
    ) / 1_000_000;
    const usd = standardUsd * resolvedModel.multiplier;

    return {
        usd,
        actualUsd: aggregateOnly ? 0 : usd,
        estimatedUsd: aggregateOnly ? usd : 0,
        estimatedPriceTokens: aggregateOnly ? parts.totalTokens : 0,
        missingPriceTokens: unknownImageTokens,
        model: resolvedModel.displayModel,
        pricingVersion: PRICING_VERSION,
        pricingSource: unknownImageTokens ? `partial:${pricing.source}` : (resolvedModel.multiplierSource || pricing.source),
        ...(aggregateOnly ? { estimationMethod: 'standard-rate-without-request-lengths' } : {}),
        priceMultiplier: resolvedModel.multiplier
    };
}

export function estimateActualCostFromModels(models = {}, { provider } = {}) {
    let usd = 0;
    let actualUsd = 0;
    let estimatedUsd = 0;
    let estimatedPriceTokens = 0;
    let missingPriceTokens = 0;
    const byModel = {};
    const averageProfile = buildAveragePricingProfile(models, { provider });

    for (const [model, usage] of Object.entries(models || {})) {
        const estimate = estimateUsageCost(usage, model, {
            provider,
            averageProfile,
            averageScope: 'global-day'
        });
        usd += estimate.usd;
        actualUsd += estimate.actualUsd;
        estimatedUsd += estimate.estimatedUsd;
        estimatedPriceTokens += estimate.estimatedPriceTokens;
        missingPriceTokens += estimate.missingPriceTokens;
        byModel[model] = estimate;
    }

    return {
        usd,
        actualUsd,
        estimatedUsd,
        estimatedPriceTokens,
        missingPriceTokens,
        byModel,
        averageProfile,
        pricingVersion: PRICING_VERSION
    };
}

export function buildCost(usage = {}, models = {}, conversionModel = DEFAULT_CONVERSION_MODEL, options = {}) {
    const normalizedConversionModel = normalizeConversionModel(conversionModel);
    const actual = estimateActualCostFromModels(models, options);
    const converted = estimateUsageCost(usage, normalizedConversionModel);

    return {
        usd: actual.usd,
        actualUsd: actual.actualUsd,
        estimatedUsd: actual.estimatedUsd,
        convertedUsd: converted.usd,
        conversionModel: normalizedConversionModel,
        pricingVersion: PRICING_VERSION,
        missingPriceTokens: actual.missingPriceTokens,
        estimatedPriceTokens: actual.estimatedPriceTokens,
        byModel: actual.byModel
    };
}


// Paid routing must have exact, reviewed pricing. Average estimates and inferred
// speed suffixes are useful for reporting, but cannot authorize an upstream send.
export function getExactTextRoutingPrice(model, tier = 'default', at = new Date()) {
    const name = normalizeModelName(model);
    if (!/^gpt-/.test(name) || !isTextPricingModel(name) || /(?:realtime|search|embedding|moderation|tool)/.test(name)) return null;
    const speed = /-(fast|ultrafast)$/.exec(name)?.[1];
    const requestedTier = tier || 'default';
    if (!['default', 'auto', 'priority', 'fast', 'ultrafast'].includes(requestedTier)) return null;
    if (speed === 'fast' && requestedTier === 'ultrafast' || speed === 'ultrafast' && ['priority', 'fast'].includes(requestedTier)) return null;
    const variant = speed ? name : ['priority', 'fast', 'ultrafast'].includes(requestedTier)
        ? `${name}-${requestedTier === 'ultrafast' ? 'ultrafast' : 'fast'}` : name;
    const multiplier = MODEL_PRICE_MULTIPLIERS[variant];
    if ((speed || variant !== name) && (!multiplier?.baseModel || !Number.isFinite(multiplier.multiplier) || multiplier.multiplier <= 0
        || multiplier.promotion && (!Number.isFinite(Date.parse(multiplier.promotion.before))
            || !Number.isFinite(multiplier.promotion.multiplier) || multiplier.promotion.multiplier <= 0))) return null;
    const resolved = resolvePricedModel(variant, at), price = resolvePrice(resolved.pricedModel, at);
    if (/(?:luna|spark)/.test(resolved.pricedModel)) return null;
    if (!price || price.provider !== 'openai' || !['input', 'cachedInput', 'output'].every(key => Number.isFinite(price[key]) && price[key] >= 0)
        || !Number.isFinite(resolved.multiplier) || resolved.multiplier <= 0) return null;
    return { billingModel: variant, baseModel: speed ? name.replace(/-(?:fast|ultrafast)$/, '') : name,
        pricedModel: resolved.pricedModel, multiplier: resolved.multiplier, price };
}
