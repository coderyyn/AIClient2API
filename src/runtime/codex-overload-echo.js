import { isDeepStrictEqual } from 'node:util';
import { normalizeUsageCandidate } from '../utils/usage-normalizer.js';

const own = (v, k) => Object.prototype.hasOwnProperty.call(v, k);
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));
const zeroFields = (v, required, optional = []) => only(v, [...required, ...optional])
    && required.every(k => own(v, k) && v[k] === 0)
    && optional.every(k => !own(v, k) || v[k] === 0);

// Hosted-tool usage is billing evidence, NOT an execution counter. Zero is only
// a necessary condition; the caller must also prove the complete rejection pair.
function zeroToolUsage(v) {
    if (!only(v, ['image_gen', 'web_search']) || !own(v, 'image_gen') || !own(v, 'web_search')) return false;
    const image = v.image_gen;
    return only(image, ['input_tokens', 'output_tokens', 'total_tokens', 'input_tokens_details',
        'output_tokens_details', 'cached_tokens', 'cached_tokens_details'])
        && zeroFields(v.web_search, ['num_requests'])
        && zeroFields(Object.fromEntries(Object.entries(image).filter(([k]) => !k.endsWith('_details'))),
            ['input_tokens', 'output_tokens', 'total_tokens'], ['cached_tokens'])
        && zeroFields(image.input_tokens_details, ['image_tokens', 'text_tokens'])
        && (!own(image, 'output_tokens_details') || zeroFields(image.output_tokens_details, ['image_tokens', 'text_tokens']))
        && (!own(image, 'cached_tokens_details') || zeroFields(image.cached_tokens_details, ['cached_image_tokens', 'cached_text_tokens']));
}

export function hasModelHeaderConflict(headers, model) {
    return headers && typeof headers === 'object' && Object.entries(headers).some(([key, value]) =>
        key.toLowerCase() === 'openai-model' && (Array.isArray(value) ? value : [value]).some(v => typeof v !== 'string' || !model || v !== model));
}

export function hasRetryVeto(value) {
    // Only inspect the in-memory JSON tree. Never export keys, values or text.
    let budget = 4096;
    const walk = (v, depth) => {
        if (--budget < 0) return true;
        if (typeof v === 'string') return v.length > 65536 || /NO_MORE_RETRY/i.test(v);
        if (!v || typeof v !== 'object') return false;
        if (depth > 32) return true;
        return Object.entries(v).some(([key, item]) => {
            if (/NO_MORE_RETRY/i.test(key)) return true;
            if (key.toLowerCase() === 'x-should-retry') {
                const values = Array.isArray(item) ? item : [item];
                // Node can join repeated response headers into a single comma-separated value.
                if (values.some(x => x === false || (typeof x === 'string' && /(?:^|,)\s*false\s*(?:,|$)/i.test(x)))) return true;
            }
            return walk(item, depth + 1);
        });
    };
    return walk(value, 0);
}

// Explicit blocking evidence applies to both legacy and extended metadata.
export function hasBlockedMetadata(value) {
    let budget = 4096;
    const walk = (v, depth) => {
        if (--budget < 0 || depth > 32) return true;
        if (!record(v) && !Array.isArray(v)) return false;
        return Object.entries(v).some(([key, item]) =>
            (key === 'is_blocked' && item === true)
            || (key === 'category_flags' && record(item) && Object.values(item).some(flag => flag === true))
            || walk(item, depth + 1));
    };
    return walk(value, 0);
}

const diagnosticCodes = new Set([
    'server_is_overloaded', 'service_unavailable_error', 'server_error', 'invalid_api_key',
    'invalid_request_error', 'invalid_prompt', 'authentication_error', 'insufficient_quota',
    'rate_limit_exceeded', 'tool_rate_limit_exceeded', 'usage_limit_reached', 'subscription_sharing_usage_limit_exceeded',
    'account_deactivated', 'account_disabled', 'account_banned', 'content_policy_violation'
]);

// Keep only classification and cooldown fields. Neither a response snapshot nor
// an upstream message should become a client-facing error through normalization.
function describeStreamFailure(error) {
    const summary = { message: '上游请求失败，请稍后重试' };
    if (!record(error)) return summary;
    for (const key of ['code', 'type']) {
        if (diagnosticCodes.has(error[key])) summary[key] = error[key];
    }
    for (const key of ['resets_in_seconds', 'resets_at']) {
        if (Number.isFinite(error[key]) && error[key] > 0) summary[key] = error[key];
    }
    if (summary.code === 'server_is_overloaded' || summary.type === 'service_unavailable_error') {
        summary.message = '[上游 Codex] 服务当前繁忙，请稍后重试';
    }
    return summary;
}

// This is a bounded, possibly truncated non-2xx response. Unlike the successful
// SSE transport, it cannot establish complete delivery or authorize a replay.
export function inspectCodexErrorBody(data, contentType) {
    if (!/text\/event-stream/i.test(String(contentType || ''))) return { veto: hasRetryVeto(data) };
    if (typeof data !== 'string') return { veto: true, firstError: describeStreamFailure(data?.error) };
    let firstError, usage, dataLines = [], ended = false;
    const flush = () => {
        if (ended || !dataLines.length) return;
        const payload = dataLines.join('\n'); dataLines = [];
        if (payload.trim() === '[DONE]') { ended = true; return; }
        try {
            const event = JSON.parse(payload);
            if (!record(event)) return;
            if (event.type === 'error') {
                firstError ??= describeStreamFailure(event.error ?? event);
                return;
            }
            if (event.type !== 'response.failed') return;
            const failure = describeStreamFailure(event.response?.error ?? event.error);
            firstError ??= failure;
            if (firstError.code !== failure.code || firstError.type !== failure.type) return;
            const observed = event.response?.usage;
            if (record(observed) && normalizeUsageCandidate(observed)) usage = observed;
            ended = true;
        } catch { /* Invalid frames provide no diagnostic fields. Retry remains closed. */ }
    };
    for (const line of data.split(/\r\n|\r|\n/)) {
        if (ended) break;
        if (!line.trim()) { flush(); continue; }
        if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /,''));
    }
    flush();
    return { veto: true, firstError: firstError ?? describeStreamFailure(), usage };
}

// A closed, separately validated extension of the existing Response subset.
// Projection is never enough by itself: all active/final snapshots must match
// the same validated anchor and the original request below.
export function projectKnownOverloadEcho(r, wire) {
    if (!record(r)) return null;
    const projected = { ...r };
    let extended = false;
    for (const key of ['content_filters', 'frequency_penalty', 'presence_penalty', 'tool_usage']) {
        if (!own(r, key)) continue;
        extended = true;
        if (key === 'content_filters' ? r[key] !== null
            : key === 'tool_usage' ? !zeroToolUsage(r[key])
                : r[key] !== 0 || (wire?.[key] !== undefined && wire[key] !== 0)) return null;
        delete projected[key];
    }
    if (record(r.reasoning) && (own(r.reasoning, 'context') || own(r.reasoning, 'mode'))) {
        extended = true;
        if ((own(r.reasoning, 'context') && r.reasoning.context !== 'current_turn')
            || (own(r.reasoning, 'mode') && r.reasoning.mode !== 'standard')
            || (wire?.reasoning?.context !== undefined && wire.reasoning.context !== r.reasoning.context)
            || (wire?.reasoning?.mode !== undefined && wire.reasoning.mode !== r.reasoning.mode)) return null;
        projected.reasoning = { ...r.reasoning };
        delete projected.reasoning.context;
        delete projected.reasoning.mode;
    }
    if (Array.isArray(r.tools) && r.tools.length === 1 && record(r.tools[0]?.filters)) {
        extended = true;
        if (!only(r.tools[0].filters, ['allowed_domains'])
            || (own(r.tools[0].filters, 'allowed_domains') && r.tools[0].filters.allowed_domains !== null)) return null;
        projected.tools = [{ ...r.tools[0], filters: null }];
    }
    return { response: projected, extended };
}

function allCategoryFlagsClear(flags) {
    if (!record(flags)) return false;
    const names = Object.keys(flags);
    if (!names.length || names.length > 64 || names.some(name => flags[name] !== false)) return false;
    // Compact prompt-category identifiers can occur in sets of 42 (openai/codex#50605).
    // Keep their grammar and limit separate from the original named categories.
    if (names.every(name => /^(?:[A-Z]{1,4}-)?(?:[A-Z]{1,4}\d{1,2}\+?|SH|REFUSED)$/.test(name))) return true;
    return names.length <= 32 && names.every(name => name.length <= 64 && /^[a-z][a-z_]*(?:\/[a-z][a-z_]*)?$/.test(name));
}

// Closed non-execution metadata shapes. A protocol Value is never a blanket exemption.
function passingPromptClassification(metadata) {
    if (!only(metadata, ['openai_chatgpt_moderation_metadata'])) return false;
    const protection = metadata.openai_chatgpt_moderation_metadata;
    if (!only(protection, ['prompt']) || !only(protection.prompt, ['omnimod'])) return false;
    const omni = protection.prompt.omnimod;
    return only(omni, ['protection_type', 'outputs']) && omni.protection_type === 'omnimod'
        && Array.isArray(omni.outputs) && omni.outputs.length > 0 && omni.outputs.length <= 4
        && omni.outputs.every(output => only(output, ['results', 'is_blocked']) && output.is_blocked === false
            && Array.isArray(output.results) && output.results.length > 0 && output.results.length <= 4
            && output.results.every(result => only(result, ['category_flags']) && allCategoryFlagsClear(result.category_flags)));
}
export function knownEchoMetadata(event, model) {
    if (event.type === 'codex.rate_limits') {
        const finite = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
        const window = v => v === null || (only(v, ['used_percent', 'window_minutes', 'reset_at'])
            && finite(v.used_percent) && v.used_percent <= 100 && finite(v.window_minutes) && finite(v.reset_at));
        const rates = event.rate_limits, credits = event.credits;
        return only(event, ['type','sequence_number','plan_type','rate_limits','credits','metered_limit_name','limit_name'])
            && [event.plan_type,event.metered_limit_name,event.limit_name].every(v => v == null || (typeof v === 'string' && v.length <= 64 && /^[a-z0-9_-]+$/.test(v)))
            && only(rates, ['allowed','limit_reached','primary','secondary']) && rates.allowed === true && rates.limit_reached === false
            && window(rates.primary) && window(rates.secondary)
            && (credits == null || (only(credits, ['has_credits','unlimited','balance'])
                && typeof credits.has_credits === 'boolean' && typeof credits.unlimited === 'boolean'
                && (credits.balance === null || (typeof credits.balance === 'string' && credits.balance.length <= 32 && /^\d+(?:\.\d+)?$/.test(credits.balance)))));
    }
    if (!['response.metadata','codex.response.metadata'].includes(event.type)
        || !only(event,['type','sequence_number','response_id','metadata','headers','safety_buffering'])
        || (event.response_id !== undefined && (typeof event.response_id !== 'string' || event.response_id.length > 256))
        || (event.safety_buffering !== undefined && event.safety_buffering !== null && event.safety_buffering !== false)) return false;
    if (event.headers !== undefined && (!only(event.headers,['openai-model','x-processing-ms','x-models-etag'])
        || !Object.entries(event.headers).every(([key,value]) => (Array.isArray(value)?value:[value]).length <= 4
            && (Array.isArray(value)?value:[value]).length > 0
            && (Array.isArray(value)?value:[value]).every(v => typeof v === 'string' && v.length <= 256
                && (key === 'openai-model' ? v === model : key === 'x-processing-ms' ? /^\d+(?:\.\d+)?$/.test(v) : /^[a-zA-Z0-9._:-]+$/.test(v)))))) return false;
    return event.metadata == null || (record(event.metadata) && (Object.keys(event.metadata).length === 0 || passingPromptClassification(event.metadata)));
}

const configuration = r => Object.fromEntries(Object.entries(r).filter(([k]) => !['status', 'error', 'headers'].includes(k)));
export function createOverloadEchoGuard(wire, validateResponse, plannedModel) {
    let anchor, activeCount = 0, phase = 0, lastSequence = -1, invalid = false, extended = false;
    let firstError, completePair = false, metadataCount = 0;
    const noTools = wire?.tools === undefined || (Array.isArray(wire.tools) && wire.tools.length === 0);
    const singleSearch = Array.isArray(wire?.tools) && wire.tools.length === 1
        && isDeepStrictEqual(wire.tools[0], { type: 'web_search', external_web_access: true });
    const outbound = plannedModel === 'gpt-6-luna' && wire && wire.model === 'gpt-6-luna' && wire.service_tier === undefined
        && wire.store === false && wire.background !== true && wire.previous_response_id == null && wire.conversation == null
        && wire.reasoning?.experimental === undefined
        && wire.tool_choice === 'auto' && (noTools || singleSearch);
    return {
        observe(event) {
            const r = event.response;
            const projection = r && projectKnownOverloadEcho(r, wire);
            extended ||= !!projection?.extended;
            if (!Number.isSafeInteger(event.sequence_number) || event.sequence_number < 0 || event.sequence_number <= lastSequence) invalid = true;
            lastSequence = event.sequence_number;
            if (['response.created', 'response.in_progress'].includes(event.type)) {
                if (phase !== 0 || activeCount >= 2 || event.type !== (activeCount === 0 ? 'response.created' : 'response.in_progress')
                    || !only(event, ['type', 'sequence_number', 'response']) || !projection
                    || !r.id || r.model !== wire?.model || r.object !== 'response' || r.status !== 'in_progress'
                    || r.service_tier !== 'default' || r.error !== null || r.usage !== null || !Array.isArray(r.output) || r.output.length
                    || r.store !== false || r.background !== false || r.tool_choice !== 'auto'
                    || !Array.isArray(r.tools) || r.tools.length !== (noTools ? 0 : 1)
                    || validateResponse({ ...projection.response, status: 'failed' }, wire)) invalid = true;
                const config = r && configuration(r);
                if (activeCount === 0) anchor = config;
                else if (!isDeepStrictEqual(anchor, config)) invalid = true;
                activeCount++;
            } else if (event.type === 'error') {
                if (phase !== 0 || activeCount !== 2 || own(event, 'response')
                    || !only(event, ['type', 'sequence_number', 'error'])
                    || !only(event.error, ['code', 'type', 'message', 'param', 'headers'])
                    || !['code', 'type', 'message', 'param', 'headers'].every(k => own(event.error, k))
                    || typeof event.error.message !== 'string'
                    || !only(event.error.headers, ['retry-after', 'retry-after-ms'])
                    || !['retry-after', 'retry-after-ms'].every(k => own(event.error.headers, k))) invalid = true;
                phase = 1;
                firstError = event.error;
            } else if (event.type === 'response.failed') {
                if (phase !== 1 || activeCount !== 2 || !projection
                    || !only(event, ['type', 'sequence_number', 'response'])
                    || r.status !== 'failed' || r.usage !== null || !Array.isArray(r.output) || r.output.length
                    || !isDeepStrictEqual(firstError, r.error) || !isDeepStrictEqual(anchor, configuration(r))) invalid = true;
                phase = 2;
                completePair = true;
            } else if (phase !== 0 || activeCount !== 2 || ++metadataCount > 2 || !knownEchoMetadata(event, wire?.model)) invalid = true;
            return projection;
        },
        get extended() { return extended; },
        allowed(transportComplete) { return outbound && extended && transportComplete === true && !invalid && completePair && activeCount === 2; }
    };
}
