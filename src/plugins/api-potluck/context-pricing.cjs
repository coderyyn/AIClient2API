// Only admin reports opt into channel pricing. The budget and user endpoints
// keep the original model-only calculation, even when reading the same bucket.
const FIELDS = ['requests', 'prompt', 'cached', 'output', 'longPrompt', 'longCached', 'longOutput'];
const isCodexSubscription = provider => provider === 'openai-codex-oauth' || String(provider || '').startsWith('openai-codex-oauth-');
const api = provider => /^openai(?:Responses)?-custom(?:-|$)/.test(provider || '');
const count = value => Math.max(0, Number(value) || 0);

function finalAuditProvider(event) {
    const successful = event.attempts?.findLast?.(attempt => attempt?.status === 'success');
    return successful?.providerType || event.request?.toProvider;
}

function usesChannelPricing(price) {
    return price?.provider === 'openai' && price.longContextFrom > 0;
}

function isLong(prompt, price) {
    return price.longContextExclusive ? prompt > price.longContextFrom : prompt >= price.longContextFrom;
}

// Additive token counts, never money. Only the API requests which individually
// crossed the threshold contribute to the three long* counters.
function classifyContext(usage, price, provider) {
    if (!usage || !usesChannelPricing(price)) return;
    const requests = count(usage.requestCount ?? 1);
    const prompt = count(usage.promptTokens);
    const cached = Math.min(prompt, count(usage.cachedTokens));
    const output = count(usage.completionTokens);
    if ((prompt || output) && !isCodexSubscription(provider) && !api(provider)) return;
    const long = isLong(prompt, price) && !isCodexSubscription(provider);
    if (long && requests !== 1) return;
    return { requests, prompt, cached, output,
        longPrompt: long ? prompt : 0, longCached: long ? cached : 0, longOutput: long ? output : 0 };
}

function combineContext(left, right, sign = 1) {
    if (!left && !right) return;
    const result = {};
    for (const field of FIELDS) {
        result[field] = (Number(left?.[field]) || 0) + sign * (Number(right?.[field]) || 0);
    }
    // Signed, report-only transfer of late cache hits between time buckets.
    const shift = (left?.cacheShift || 0) + sign * (right?.cacheShift || 0);
    if (Number.isSafeInteger(shift) && shift !== 0) result.cacheShift = shift;
    return result;
}

function addContext(target, source) {
    if (source?.contextPricing) target.contextPricing = combineContext(target.contextPricing, source.contextPricing);
}

function validCoverage(c, requests, prompt, cached, output) {
    return c && FIELDS.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0)
        && c.requests <= requests && c.prompt <= prompt && c.cached <= cached && c.output <= output
        && c.cached <= c.prompt && c.prompt - c.cached <= prompt - cached
        && c.longPrompt <= c.prompt && c.longCached <= c.cached && c.longOutput <= c.output
        && c.longCached <= c.longPrompt && c.longPrompt - c.longCached <= c.prompt - c.cached;
}

// The unclassified remainder can be an older part of a bucket written before
// the upgrade. Never use the length of an aggregate as a request length.
function contextParts(usage, price, provider) {
    if (!usesChannelPricing(price)) return null;
    const requests = count(usage.requestCount ?? 1);
    const prompt = count(usage.promptTokens);
    const shift = usage.contextPricing?.cacheShift;
    const adjusted = Math.min(prompt, Math.max(0, count(usage.cachedTokens) + (Number.isSafeInteger(shift) ? shift : 0)));
    const output = count(usage.completionTokens);
    const covered = validCoverage(usage.contextPricing, requests, prompt, adjusted, output)
        ? usage.contextPricing : null;
    const cached = covered ? adjusted : Math.min(prompt, count(usage.cachedTokens));
    const remainder = {
        requestCount: requests - (covered?.requests || 0),
        promptTokens: prompt - (covered?.prompt || 0),
        cachedTokens: cached - (covered?.cached || 0),
        completionTokens: output - (covered?.output || 0)
    };
    const extra = classifyContext(remainder, price, provider);
    const known = combineContext(covered, extra);
    return { known, prompt, cached, output, remainder, estimated: !extra };
}

function contextCost(usage, price, provider, multiplier = 1) {
    const parts = contextParts(usage, price, provider);
    if (!parts) return null;
    const { known, prompt, cached, output, remainder, estimated } = parts;
    const longPrompt = known?.longPrompt || 0;
    const longCached = known?.longCached || 0;
    const longOutput = known?.longOutput || 0;
    const scale = multiplier / 1_000_000;
    const surcharge = rate => (rate || price.longContextMultiplier || 1) - 1;
    const inputUsd = (prompt - cached + (longPrompt - longCached) * surcharge(price.longContextInputMultiplier)) * price.input * scale;
    const cachedInputUsd = (cached + longCached * surcharge(price.longContextCachedInputMultiplier)) * price.cachedInput * scale;
    const outputUsd = (output + longOutput * surcharge(price.longContextOutputMultiplier)) * price.output * scale;
    const usd = inputUsd + cachedInputUsd + outputUsd;
    const estimatedUsd = !estimated ? 0 : ((remainder.promptTokens - remainder.cachedTokens) * price.input
        + remainder.cachedTokens * price.cachedInput + remainder.completionTokens * price.output) * scale;
    return {
        usd, actualUsd: known ? Math.max(0, usd - estimatedUsd) : 0, estimatedUsd,
        estimatedPriceTokens: estimated ? remainder.promptTokens + remainder.completionTokens : 0,
        missingPriceTokens: Math.max(0, count(usage.totalTokens) - prompt - output),
        inputUsd, cachedInputUsd, outputUsd, cached, billableInput: prompt - cached
    };
}

module.exports = { usesChannelPricing, isCodexSubscription, finalAuditProvider, classifyContext, combineContext, addContext, contextParts, contextCost };
