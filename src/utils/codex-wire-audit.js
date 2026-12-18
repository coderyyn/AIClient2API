import { isDeepStrictEqual } from 'node:util';

// A matching failure can carry terminal metadata omitted from the first error.
// This check is diagnostic only; replay has stricter, independent requirements.
export function matchingFailure(first, next) {
    if (first?.type !== 'error' || next?.type !== 'response.failed'
        || !first.error || typeof first.error !== 'object' || Array.isArray(first.error)) return false;
    const a = first.sequence, b = next.sequence_number;
    if ([a,b].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0))) return false;
    if (a !== undefined && b !== undefined && b <= a) return false;
    try {
        return isDeepStrictEqual(first.error, next.response?.error);
    } catch {
        // Deeply nested untrusted data may exceed the comparison stack.
        return false;
    }
}

const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const tiers = new Set(['default', 'auto', 'priority', 'flex', 'scale', 'fast', 'ultrafast']);

// Audit only the final wire input. An update is evidence of a transmitted
// declaration, never evidence that the model accepted it.
export function reasoningUpdate(input) {
    if (!Array.isArray(input)) return {};
    let hasUser = false;
    let update;
    for (let i = input.length - 1; i >= 0; i--) {
        const item = input[i];
        if (!item || (item.type && item.type !== 'message')) continue;
        if (item.role === 'assistant' && item.phase !== 'commentary') break;
        if (item.role === 'user') {
            if (hasUser) break;
            hasUser = true;
        }
        if (update || item.role !== 'developer' || item.type !== 'message') continue;
        const content = item.content;
        const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'input_text'
            ? content[0].text : content;
        if (typeof text !== 'string') continue;
        const match = /^\s*<configuration_update>\s*<reasoning_effort>([^<]*)<\/reasoning_effort>\s*<\/configuration_update>\s*$/.exec(text);
        if (!match) continue;
        // A complete but unsupported declaration supersedes earlier values.
        if (text.length > 1024) return {};
        update = match[1].trim();
        if (!efforts.has(update)) return {};
    }
    return hasUser && update ? { outboundReasoningUpdate: update } : {};
}

export function terminalTier(event) {
    if (!['response.completed', 'response.failed', 'response.incomplete'].includes(event?.type)) return {};
    const tier = event.response?.service_tier;
    return tiers.has(tier) ? { upstreamServiceTier: tier } : {};
}

export function wireAuditFields(attempt) {
    const fields = {};
    if (efforts.has(attempt?.outboundReasoningUpdate)) fields.outboundReasoningUpdate = attempt.outboundReasoningUpdate;
    if (tiers.has(attempt?.upstreamServiceTier)) fields.upstreamServiceTier = attempt.upstreamServiceTier;
    if (attempt?.modelAccountMismatch === true) fields.modelAccountMismatch = true;
    return fields;
}

export function compactWireFields(attempt) {
    const fields = wireAuditFields(attempt);
    if (efforts.has(attempt.reasoningEffort)) fields.reasoningEffort = attempt.reasoningEffort;
    if (tiers.has(attempt.serviceTier)) fields.serviceTier = attempt.serviceTier;
    return fields;
}

export function stripLiteMarker(body) {
    const metadata = body.client_metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return;
    const keys = Object.keys(metadata).filter(key => key.toLowerCase() === 'x-openai-internal-codex-responses-lite');
    if (!keys.length) return;
    body.client_metadata = { ...metadata };
    for (const key of keys) delete body.client_metadata[key];
}
