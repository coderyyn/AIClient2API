import { strictChatDelivery } from './codex-chat-schema.js';
import { createCodexFrames } from '../utils/codex-sse.js';
import { normalizeUsageCandidate } from '../utils/usage-normalizer.js';
import { rememberCodexAvailabilityBody } from '../providers/openai/codex-retry-policy.js';
import { terminalTier, matchingFailure } from '../utils/codex-wire-audit.js';
import { rememberCodexHttpLimit, rememberModelRejection } from '../providers/openai/codex-limit.js';
import { createOverloadEchoGuard, hasRetryVeto, hasModelHeaderConflict, knownEchoMetadata, hasBlockedMetadata, inspectCodexErrorBody } from './codex-overload-echo.js';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import requestContext from '../utils/context.js';
import logger from '../utils/logger.js';
import { REQUEST_ROUTING_MODE } from './request-abort.js';
import { assertLunaDeadline, lunaDeadlineError, recordLunaDecision } from './luna-deadline.js';

export const NO_CONTENT_POLICY = Symbol.for('aiclient.codexNoContent');
export const CAN_REPLACE_BUFFERED_TEXT = Symbol('canReplaceBufferedText');
export const UPSTREAM_TERMINAL_UNTRUSTED = Symbol('codex.upstreamTerminalUntrusted');
const BUDGET_MS = 110000;
const ERROR_BODY_LIMIT_BYTES = 64 * 1024;
const METADATA_EVENTS = new Set(['codex.rate_limits', 'response.metadata', 'codex.response.metadata', 'keepalive', 'responsesapi.websocket_timing']);
const REASONING_EVENTS = new Set([
    'response.reasoning_text.delta', 'response.reasoning_text.done',
    'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done',
    'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done'
]);
const onlyFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key));
const isHeaderMap = value => value == null || (typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every(item => typeof item === 'string'
        || (Array.isArray(item) && item.length > 0 && item.every(v => typeof v === 'string'))));
function knownBuffering(value) {
    if (value == null || typeof value === 'boolean') return true;
    return onlyFields(value, ['use_cases', 'reasons', 'retry_model', 'show_buffering_ui'])
        && ['use_cases', 'reasons'].every(k => value[k] == null || (Array.isArray(value[k]) && value[k].every(v => typeof v === 'string')))
        && (value.retry_model == null || typeof value.retry_model === 'string')
        && (value.show_buffering_ui == null || typeof value.show_buffering_ui === 'boolean');
}

// Reasoning progress can precede a rejection. Accept only the expected payload
// for the named event, with no additional output or tool-bearing fields.
const reasoningIndexes = ['sequence_number', 'output_index', 'summary_index', 'content_index'];
const reasoningStrings = ['item_id', 'response_id', 'obfuscation'];
function isReasoningProgress(event) {
    if (!REASONING_EVENTS.has(event.type)) return false;
    const field = event.type.includes('_part.') ? 'part' : event.type.endsWith('.delta') ? 'delta' : 'text';
    if (!onlyFields(event, ['type', field, 'safety_buffering', ...reasoningIndexes, ...reasoningStrings])
        || !knownBuffering(event.safety_buffering)
        || !reasoningIndexes.every(k => event[k] === undefined || (Number.isSafeInteger(event[k]) && event[k] >= 0))
        || !reasoningStrings.every(k => event[k] === undefined || typeof event[k] === 'string')) return false;
    if (field !== 'part') return typeof event[field] === 'string';
    return onlyFields(event.part, ['type', 'text']) && event.part.type === 'summary_text'
        && typeof event.part.text === 'string';
}

// Partial text used to veto every replay. Only these inert text fragments
// can now be discarded. A recognized type with extra payload is not proof.
function knownBufferedText(event) {
    const envelope = ['type','sequence_number','response_id','item_id','content_index','output_index','obfuscation','safety_buffering'];
    if (!knownBuffering(event.safety_buffering)
        || !['sequence_number','content_index','output_index'].every(k => event[k] === undefined || (Number.isSafeInteger(event[k]) && event[k] >= 0))
        || !['response_id','item_id','obfuscation'].every(k => event[k] === undefined || typeof event[k] === 'string')) return false;
    const empty = a => a == null || (Array.isArray(a) && a.length === 0);
    const part = p => onlyFields(p, ['type','text','annotations','logprobs'])
        && ['text','output_text'].includes(p.type) && typeof p.text === 'string'
        && empty(p.annotations) && empty(p.logprobs);
    if (['response.output_text.delta','response.output_text.done'].includes(event.type)) {
        const field = event.type.endsWith('.delta') ? 'delta' : 'text';
        return onlyFields(event,[...envelope,field,'logprobs']) && typeof event[field] === 'string' && empty(event.logprobs);
    }
    if (['response.content_part.added','response.content_part.done'].includes(event.type)) {
        return onlyFields(event,[...envelope,'part']) && part(event.part);
    }
    const item = event.item;
    if (!onlyFields(event,[...envelope,'item']) || !item || !['id','status'].every(k => nullableString(item[k]))) return false;
    if (item.type === 'reasoning') return onlyFields(item,['type','id','status','summary','content','encrypted_content'])
        && nullableString(item.encrypted_content)
        && [item.summary,item.content].every(parts => parts == null || (Array.isArray(parts) && parts.every(p =>
            onlyFields(p,['type','text']) && ['summary_text','reasoning_text'].includes(p.type) && typeof p.text === 'string')));
    return onlyFields(item,['type','id','role','status','content','phase'])
        && item.type === 'message' && (item.role === undefined || item.role === 'assistant')
        && (item.phase == null || ['commentary','final_answer'].includes(item.phase))
        && (item.content === undefined || (Array.isArray(item.content) && item.content.every(part)));
}
// Shapes: openai/codex rust-v0.177.3 codex-api/src/{rate_limits.rs,sse/responses.rs}.
// Metadata/headers are opaque protocol diagnostics, never output items. They
// are inspected in memory only and are never copied to attempt diagnostics.
// A familiar event name alone never proves that an unknown payload is safe.
function isBoundedMetadata(event) {
    const fields = event.type === 'responsesapi.websocket_timing' ? ['type', 'sequence_number', 'response_id', 'timing_metrics'] : event.type === 'codex.rate_limits'
        ? ['type', 'sequence_number', 'response', 'plan_type', 'rate_limits', 'credits', 'metered_limit_name', 'limit_name']
        : ['type', 'sequence_number', 'response', 'response_id', 'headers', 'metadata', 'safety_buffering'];
    return onlyFields(event, fields)
        && knownBuffering(event.safety_buffering) && isHeaderMap(event.headers)
        && (event.response === undefined || (onlyFields(event.response, ['id', 'object', 'model', 'status', 'created_at', 'headers'])
            && Object.entries(event.response).every(([key, value]) => key === 'headers' ? isHeaderMap(value) : ['string', 'number'].includes(typeof value))))
        && ['metadata', 'rate_limits', 'credits', 'timing_metrics'].every(key => event[key] == null
            || (typeof event[key] === 'object' && !Array.isArray(event[key])));
}
// Scalar/null subset of the official openai-node Response schema. Stateful
// conversation/prompt objects and SDK output_text content are never replayable.
const terminalResponseFields = ['id', 'object', 'model', 'status', 'created_at', 'output', 'output_text', 'conversation', 'prompt', 'error', 'usage', 'headers',
        'background', 'completed_at', 'incomplete_details', 'instructions', 'max_output_tokens', 'max_tool_calls',
        'metadata', 'parallel_tool_calls', 'previous_response_id', 'prompt_cache_key', 'prompt_cache_retention',
        'reasoning', 'safety_identifier', 'service_tier', 'store', 'temperature', 'text', 'tool_choice', 'tools',
        'top_logprobs', 'top_p', 'truncation', 'user', 'access_programs', 'moderation', 'prompt_cache_diagnostics'];
const nullableString = value => value == null || typeof value === 'string';
const nonnegative = value => value == null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
// These are shape hints, never retry instructions. Unknown/veto headers fail closed.
const numericHint = v => typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v));
function knownRetryHints(headers) {
    return headers === undefined || (onlyFields(headers, ['retry-after', 'retry-after-ms'])
        && Object.values(headers).every(numericHint));
}
// Only the response envelope carries these diagnostics. The error object's
// retry hints still have to be individual numeric strings.
function knownResponseHeaders(headers, model) {
    if (headers === undefined) return true;
    return onlyFields(headers, ['retry-after', 'retry-after-ms', 'openai-model', 'x-processing-ms'])
        && Object.entries(headers).every(([name, value]) => {
            if (name === 'retry-after' || name === 'retry-after-ms') return numericHint(value);
            const values = Array.isArray(value) ? value : [value];
            return values.length > 0 && values.every(v => name === 'openai-model'
                ? typeof model === 'string' && model.length > 0 && v === model
                : numericHint(v));
        });
}
function sameError(a, b) {
    return !!a && !!b && ['code', 'type', 'message', 'param'].every(k => a[k] === b[k])
        && ['retry-after', 'retry-after-ms'].every(k => a.headers?.[k] === b.headers?.[k]);
}
function knownOverloadError(error) {
    return onlyFields(error, ['code', 'type', 'message', 'param', 'headers'])
        && error.code === 'server_is_overloaded'
        && (error.type === undefined || ['service_unavailable_error', 'server_error'].includes(error.type))
        && (error.message === undefined || (typeof error.message === 'string' && !/NO_MORE_RETRY|\b(?:insufficient_quota|content_policy_violation|invalid_prompt|rate_limit_exceeded)\b/i.test(error.message)))
        && error.param == null && knownRetryHints(error.headers);
}
// Only accept structured configuration echoed from the actual outbound request.
// Schema content is caller-defined, so a response cannot introduce a new schema.
function knownTextFormat(format, sent) {
    if (format == null) return true;
    if (onlyFields(format, ['type'])) {
        return format.type === 'text' || (format.type === 'json_object' && sent?.type === 'json_object');
    }
    return onlyFields(format, ['type', 'name', 'description', 'strict', 'schema'])
        && format.type === 'json_schema' && typeof format.name === 'string' && format.name.length > 0
        && nullableString(format.description) && (format.strict == null || typeof format.strict === 'boolean')
        && format.schema != null && typeof format.schema === 'object' && !Array.isArray(format.schema)
        && isDeepStrictEqual(format, sent);
}
// A plain text request receives this one declaration in prepareRequestBody.
// A web_search_call is an output item, which always disables replay.
function knownToolDeclaration(r, wire) {
    if (r.tools === undefined || (Array.isArray(r.tools) && !r.tools.length)) return true;
    if (!Array.isArray(r.tools) || r.tools.length !== 1 || r.status !== 'failed'
        || !Array.isArray(r.output) || r.output.length || wire?.tool_choice !== 'auto'
        || (r.tool_choice !== undefined && r.tool_choice !== 'auto')
        || !Array.isArray(wire.tools) || wire.tools.length !== 1) return false;
    const [sent] = wire.tools;
    const [tool] = r.tools;
    const location = tool?.user_location;
    return onlyFields(sent, ['type', 'external_web_access']) && sent.type === 'web_search' && sent.external_web_access === true
        && onlyFields(tool, ['type', 'external_web_access', 'filters', 'user_location', 'search_context_size'])
        && tool.type === sent.type && (tool.external_web_access === undefined || tool.external_web_access === true)
        && tool.filters == null
        && (location == null || (onlyFields(location, ['type', 'country', 'city', 'region', 'timezone'])
            && location.type === 'approximate' && location.country === 'US'
            && location.city == null && location.region == null && location.timezone == null))
        && (tool.search_context_size === undefined || tool.search_context_size === 'medium');
}
function knownFailedResponse(r, wire) {
    if (!onlyFields(r, terminalResponseFields)) return 'response_field';
    if (!knownResponseHeaders(r.headers, r.model)) return 'headers';
    if (r.output !== undefined && (!Array.isArray(r.output) || r.output.length)) return 'output_usage';
    if (r.output_text !== undefined && r.output_text !== '') return 'output_usage';
    if (r.usage != null && (!onlyFields(r.usage, ['input_tokens', 'output_tokens', 'total_tokens', 'input_tokens_details', 'output_tokens_details'])
        || !['input_tokens', 'total_tokens'].every(k => nonnegative(r.usage[k]))
        || (r.usage.output_tokens !== undefined && r.usage.output_tokens !== 0)
        || (r.usage.input_tokens_details != null && (!onlyFields(r.usage.input_tokens_details, ['cached_tokens']) || !nonnegative(r.usage.input_tokens_details.cached_tokens)))
        || (r.usage.output_tokens_details != null && (!onlyFields(r.usage.output_tokens_details, ['reasoning_tokens'])
            || (r.usage.output_tokens_details.reasoning_tokens !== undefined && r.usage.output_tokens_details.reasoning_tokens !== 0))))) return 'output_usage';
    if (!['id', 'model'].every(k => r[k] === undefined || typeof r[k] === 'string')
        || (r.object !== undefined && r.object !== 'response') || (r.status !== undefined && r.status !== 'failed')) return 'identity_conflict';
    if (!['created_at', 'completed_at', 'max_output_tokens', 'max_tool_calls', 'temperature', 'top_logprobs', 'top_p'].every(k => nonnegative(r[k]))
        || !['instructions', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'service_tier', 'user'].every(k => nullableString(r[k]))
        || !['background', 'store'].every(k => r[k] == null || r[k] === false)
        || (r.parallel_tool_calls != null && typeof r.parallel_tool_calls !== 'boolean')
        || r.previous_response_id != null || r.incomplete_details != null || r.conversation != null || r.prompt != null
        || r.access_programs != null || r.moderation != null || r.prompt_cache_diagnostics != null
        || !knownToolDeclaration(r, wire)
        || (r.tool_choice != null && !['auto', 'none'].includes(r.tool_choice))
        || (r.truncation != null && !['auto', 'disabled'].includes(r.truncation))
        || (r.metadata != null && (!onlyFields(r.metadata, Object.keys(r.metadata)) || !Object.values(r.metadata).every(v => typeof v === 'string')))
        || (r.reasoning != null && (!onlyFields(r.reasoning, ['effort', 'summary', 'generate_summary'])
            || (r.reasoning.effort != null && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(r.reasoning.effort))
            || !['summary', 'generate_summary'].every(k => r.reasoning[k] == null || ['auto', 'concise', 'detailed'].includes(r.reasoning[k]))))
        || (r.text != null && (!onlyFields(r.text, ['format', 'verbosity'])
            || (r.text.verbosity != null && !['low', 'medium', 'high'].includes(r.text.verbosity))
            || !knownTextFormat(r.text.format, wire?.text?.format)))) return 'response_field';
    return null;
}

// A progress snapshot is not a failed terminal. It may identify its response
// twice or report tokens already spent on reasoning. Validate those exceptions
// only for Luna, without relaxing the complete overload/failed-event contract.
function activeResponseGuard(event, projection, wire, luna) {
    const r = projection?.response;
    const envelope = ['type','sequence_number','response','headers','safety_buffering'];
    if (luna && r?.id && event.response_id === r.id) envelope.push('response_id');
    if (!onlyFields(event, envelope) || !knownBuffering(event.safety_buffering)
        || !knownResponseHeaders(event.headers, r?.model)) return 'active_envelope';
    if (!r || !onlyFields(r, terminalResponseFields)) return 'active_shape';
    if (!['in_progress','queued',undefined].includes(r.status) || r.error != null
        || r.store === true || r.background === true || r.previous_response_id != null) return 'active_state';
    const snapshot = { ...r, status:'failed' };
    if (!knownToolDeclaration(snapshot, wire)) return 'active_tools';
    if (r.usage != null && Object.values(r.usage).some(v => typeof v === 'number' && v !== 0)) {
        const u = r.usage;
        if (!luna || r.status !== 'in_progress' || !Array.isArray(r.output) || r.output.length
            || !onlyFields(u, ['input_tokens','output_tokens','total_tokens','input_tokens_details','output_tokens_details'])
            || ![u.input_tokens,u.output_tokens,u.total_tokens].every(v => Number.isSafeInteger(v) && v >= 0)
            || u.total_tokens !== u.input_tokens + u.output_tokens
            || !onlyFields(u.output_tokens_details, ['reasoning_tokens'])
            || u.output_tokens_details.reasoning_tokens !== u.output_tokens
            || (u.input_tokens_details != null && (!onlyFields(u.input_tokens_details, ['cached_tokens'])
                || !Number.isSafeInteger(u.input_tokens_details.cached_tokens)
                || u.input_tokens_details.cached_tokens < 0 || u.input_tokens_details.cached_tokens > u.input_tokens))) return 'active_usage';
        snapshot.usage = null;
    }
    const issue = knownFailedResponse(snapshot, wire);
    if (issue !== 'response_field') return issue;
    if (r.reasoning && !knownFailedResponse({...snapshot, reasoning:null}, wire)) return 'active_reasoning';
    if (r.text && !knownFailedResponse({...snapshot, text:null}, wire)) return 'active_format';
    return issue;
}
function preOutputOverloadFailure(event, wire) {
    if (!['error', 'response.failed'].includes(event.type)
        || !onlyFields(event, ['type', 'sequence_number', 'response', 'error', 'headers', 'safety_buffering'])
        || (event.sequence_number !== undefined && (!Number.isSafeInteger(event.sequence_number) || event.sequence_number < 0))
        || !knownBuffering(event.safety_buffering)) return 'top_level_field';
    if (!knownRetryHints(event.headers)) return 'headers';
    if (event.response !== undefined) {
        const failure = knownFailedResponse(event.response, wire);
        if (failure) return failure;
    }
    // Match the adapter's first-frame precedence; never let a later nested error replace it.
    const errors = [event.error, event.response?.error].filter(e => e !== undefined);
    if (!errors.length || errors.some(e => !knownOverloadError(e))) return errors.some(e => e?.headers !== undefined && !knownRetryHints(e.headers)) ? 'headers' : 'error';
    if (errors.length === 2 && !sameError(errors[0], errors[1])) return 'identity_conflict';
    if (event.type === 'error' && !event.error) return 'error';
    return null;
}
// Fixed categories only, globally bounded to one message per 10s per process.
// Keep the existing noContentReplaySafety contract and storage unchanged.
let terminalDiagnosticAt = -Infinity;
function terminalDiagnostic(reason) {
    const now = performance.now();
    if (now - terminalDiagnosticAt < 10000) return;
    terminalDiagnosticAt = now;
    logger.warn(`[Codex] No-content terminal safety: ${reason}`);
}
// Only this HTTP-side inspection may distinguish client intent from Codex's
// internal SSE transport. Never accept a serializable flag from the body.
const TEXT_REQUEST_FIELDS = new Set(['model', 'stream', 'messages', 'input', 'instructions', 'metadata',
    'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'stop', 'n',
    'presence_penalty', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs', 'seed',
    'response_format', 'text', 'reasoning', 'reasoning_effort', 'verbosity', 'service_tier',
    'store', 'user', 'prompt_cache_key', 'prompt_cache_retention', 'truncation']);

function lunaInputModel(model) {
    return /^(?:openai-codex-oauth:)?gpt-(?:6|5\.6)-luna(?:-(?:ultra)?fast)?$/i.test(String(model || ''));
}

// Reading an inline image is repeatable. Remote URLs, file handles and
// generated images are excluded, even if conversion drops the original part.
function inlineImage(part) {
    if (!['image_url','input_image'].includes(part?.type) || !onlyFields(part, ['type','image_url','detail'])) return false;
    const value = part.image_url;
    if (typeof value !== 'string' && !onlyFields(value, ['url','detail'])) return false;
    if (![part.detail,value?.detail].every(d => d === undefined || ['low','high','auto','original'].includes(d))) return false;
    const url = typeof value === 'string' ? value : value.url;
    return typeof url === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i.test(url);
}

export function captureCodexClientIntent(body, { isStream, fromProvider, inboundHeaders } = {}) {
    const replayable = ['openai', 'openaiResponses'].includes(fromProvider) && !isStream
        && (body.stream === undefined || body.stream === false)
        && Object.keys(body).every(key => TEXT_REQUEST_FIELDS.has(key))
        && body.store !== true && (body.instructions === undefined || typeof body.instructions === 'string')
        && !Object.keys(inboundHeaders || {}).some(key => key.toLowerCase() === 'x-codex-turn-state')
        && isReplayableText(body, lunaInputModel(body.model));
    // Persist a category only. A large chat request alone is not evidence of media or tools.
    const reason = replayable ? null
        : isStream || body.stream ? 'stream'
        : Object.keys(inboundHeaders || {}).some(k => k.toLowerCase() === 'x-codex-turn-state')
            || body.store || body.previous_response_id || body.conversation || body.turn_state || body.background ? 'stateful'
        : body.tools !== undefined || body.functions !== undefined || body.tool_choice !== undefined ? 'tools'
        : [body.input,body.messages].some(items => Array.isArray(items) && items.some(i =>
            Array.isArray(i?.content) && i.content.some(p => ['input_image','image_url','input_audio','input_file'].includes(p?.type)))) ? 'media'
        : Object.keys(body).some(key => !TEXT_REQUEST_FIELDS.has(key)) ? 'request_fields' : 'request_shape';
    requestContext.set('codexClientTextIntent', { replayable, reason, model: body.model });
}

// Consume non-2xx bodies before releasing this attempt's timer/transport.
// Preserve the original HTTP error; a diagnostic read timeout is not a new 504.
async function readErrorBody(stream, signal) {
    const chunks = [];
    let bytes = 0;
    let interrupted = false;
    const abort = () => stream.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
        if (signal.aborted) abort();
        for await (const chunk of stream) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            const kept = buffer.subarray(0, ERROR_BODY_LIMIT_BYTES - bytes);
            chunks.push(kept);
            bytes += kept.length;
            if (kept.length < buffer.length) { interrupted = true; break; }
        }
    } catch {
        interrupted = true;
        // Abort/socket failures may leave a useful partial diagnostic. The
        // received status and headers still own auth/quota/retry classification.
    } finally {
        signal.removeEventListener('abort', abort);
        if (!stream.readableEnded) stream.destroy();
    }
    const text = Buffer.concat(chunks, bytes).toString('utf8');
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { data, interrupted: interrupted || signal.aborted || !stream.readableEnded };
}

// Fail closed: only self-contained text turns can be sent to another account.
export function isReplayableText(body, allowInlineImage = false) {
    if (!body || body.stream === true || body.tools !== undefined || body.functions !== undefined
        || body.tool_choice !== undefined || body.function_call !== undefined
        || body.previous_response_id || body.conversation || body.resume || body.turn_state
        || body.audio || body.modalities || body.attachments
        || body.background !== undefined || body.reasoning?.experimental !== undefined
        || (body.reasoning && Object.keys(body.reasoning).some(key => !['effort', 'summary', 'generate_summary'].includes(key)))
        || [body.reasoning_effort, body.reasoning?.effort].some(effort => effort !== undefined
            && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort))
        || Object.keys(body._codexFingerprintContext?.inboundCodexHeaders || {}).some(k => k.toLowerCase() === 'x-codex-turn-state')) return false;
    const content = (value,role) => typeof value === 'string' || (Array.isArray(value) && value.every(part =>
        (allowInlineImage && role === 'user' && inlineImage(part))
        || (part && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string'
            && Object.keys(part).every(key => ['type', 'text'].includes(key)))));
    const histories = [body.input, body.messages].filter(value => value !== undefined);
    return histories.length > 0 && histories.every(messages => typeof messages === 'string' || (Array.isArray(messages) && messages.length > 0
        && messages.every(item => item && ['user', 'assistant', 'system', 'developer'].includes(item.role)
            && Object.keys(item).every(key => ['role', 'type', 'content', 'name'].includes(key))
            && (!item.type || item.type === 'message')
            && content(item.content,item.role))));
}

// The request owns this policy. Protocol conversion may replace the body and
// drop its non-enumerable compatibility reference, but must never reset sends.
export function activeNoContentPolicy(body) {
    const policy = requestContext.get('codexNoContentPolicy') || body?.[NO_CONTENT_POLICY];
    if (policy) requestContext.set('codexNoContentPolicy', policy);
    return policy;
}

export function assertNoContentFallbackAllowed(body) {
    const policy = activeNoContentPolicy(body);
    if (policy) throw policy.lastError || Object.assign(new Error('Codex request cannot change routes after no-content policy activation'), {
        status: 503, code: 'CODEX_NO_CONTENT_ROUTE_LOCKED', skipRetry: true, shouldSwitchCredential: false, skipErrorCount: true
    });
}

function deadlineFor(model, config) {
    const base = String(model || '').trim().toLowerCase().replace(/^openai-codex-oauth:/, '').replace(/-(?:ultrafast|fast)$/, '');
    // Keep the observer for empty responses, protocol vetoes and accounting,
    // including on models where reasoning has no first-token deadline.
    const timeout = Number(config.CODEX_NO_CONTENT_TIMEOUT_MS ?? process.env.CODEX_NO_CONTENT_TIMEOUT_MS);
    if (/-(?:sol|astra)$/.test(base)) return { deadlineMode: 'observe', timeoutMs: 0,
        errorBodyTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 45000 };
    const completion = base === 'gpt-6-luna';
    const firstContent = base === 'gpt-5.6-luna';
    const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : completion ? 40000 : firstContent ? 55000 : 45000;
    return { deadlineMode: completion ? 'completion' : firstContent ? 'first_content' : 'legacy', timeoutMs };
}

export function getNoContentPolicy(body, config, imageEdit, model) {
    const existing = activeNoContentPolicy(body);
    if (existing) {
        if (!body[NO_CONTENT_POLICY]) Object.defineProperty(body, NO_CONTENT_POLICY, { value: existing });
        return existing;
    }
    const mode = body[REQUEST_ROUTING_MODE] ?? config.potluckKeyData?.routingMode;
    const intent = requestContext.get('codexClientTextIntent');
    const target = model || intent?.model || body.model;
    if (imageEdit || mode !== 'pool' || !String(config.MODEL_PROVIDER || '').startsWith('openai-codex-oauth')
        || (intent && !intent.replayable)
        || !isReplayableText(intent?.replayable ? {...body, stream:false} : body,
            lunaInputModel(intent?.model) && lunaInputModel(target))) return null;
    return createObservationPolicy(body, config, target, false);
}

// Unsafe original intent still needs protocol observation and usage capture,
// but must never become eligible for the no-content replay contract.
export function getLunaObservationPolicy(body, config, model) {
    if (!requestContext.get('lunaDeadline') || !lunaInputModel(model)) return null;
    return createObservationPolicy(body, config, model, true);
}

function createObservationPolicy(body, config, target, replayDisabled) {
    const deadline = deadlineFor(target, config);
    const policy = { startedAt: requestContext.get('requestEnteredAt') ?? performance.now(),
        ...deadline, sends: 0, retried: false, replayDisabled, canReplaceBufferedText: body[CAN_REPLACE_BUFFERED_TEXT] };
    Object.defineProperty(body, NO_CONTENT_POLICY, { value: policy });
    requestContext.set('codexNoContentPolicy', policy);
    return policy;
}

export const remainingNoContentBudget = policy => BUDGET_MS - (performance.now() - policy.startedAt);
// 55 + 55 seconds can never fit once queueing and selection are included.
// For a Luna timeout use the residual budget, including on the actual send.
export function hasNoContentRetryTime(policy) {
    const left = remainingNoContentBudget(policy);
    return left > 0 && (policy.useRemainingBudget || left >= policy.timeoutMs);
}
export function noContentError(reason, retry = true) {
    return Object.assign(new Error(`Codex produced no usable content: ${reason}`), {
        code: reason === 'completion_timeout' ? 'CODEX_COMPLETION_TIMEOUT'
            : reason === 'timeout' ? 'CODEX_NO_CONTENT_TIMEOUT' : 'CODEX_NO_CONTENT',
        status: 504, statusCode: 504, noContentReason: reason, isCodexNoContent: true,
        skipErrorCount: true, skipRetry: true, shouldSwitchCredential: retry
    });
}

// Keep the original SSE string for the existing aggregation/repair parser.
// This observer owns only progress, replay safety, and the attempt timeout.
export async function readObservedCodexResponse(send, config, policy, attempt, requestSignal) {
    const deadlineState = requestContext.get('lunaDeadline');
    const requestStore = requestContext.getStore();
    // A fresh credential must not silently remap a partial-turn retry.
    if (policy.lunaRoute && (config.data?.model !== policy.lunaRoute.model ||
        attempt.providerType !== policy.lunaRoute.providerType || attempt.plannedModel !== policy.lunaRoute.plannedModel)) {
        throw noContentError('route_locked', false);
    }
    if (!policy.sends && (policy.deadlineMode === 'completion' || policy.deadlineMode === 'first_content')) {
        policy.lunaRoute = {model:config.data?.model,providerType:attempt.providerType,plannedModel:attempt.plannedModel};
    }
    const echoRoute = policy.overloadEchoRoute;
    if (echoRoute && (config.data?.model !== echoRoute.model || attempt.plannedModel !== echoRoute.model
        || attempt.providerType !== echoRoute.providerType)) {
        throw Object.assign(policy.lastError || noContentError('route_locked', false), { skipRetry: true, shouldSwitchCredential: false });
    }
    const remaining = remainingNoContentBudget(policy);
    const luna = ['completion', 'first_content'].includes(policy.deadlineMode);
    const observedOnly = policy.deadlineMode === 'observe';
    assertLunaDeadline();
    if (luna && remaining <= 0) throw lunaDeadlineError();
    if (policy.sends >= 2 || remaining <= 0 || (policy.sends > 0 && !hasNoContentRetryTime(policy))) {
        throw noContentError('attempt_budget', false);
    }
    policy.sends++;
    const completion = policy.deadlineMode === 'completion';
    const second = policy.sends > 1;
    const strict = attempt.codexPolicy?.retryPolicy === 'strict';
    const timeoutReason = () => attempt.ttftMs != null && completion ? 'completion_timeout' : 'timeout';
    const controller = new AbortController();
    const signal = requestSignal ? AbortSignal.any([requestSignal, controller.signal]) : controller.signal;
    const started = performance.now();
    let timer, hardTimer, completionTimer, stream, response, decoder, timedOut = false, httpError = false, text = '';
    const frames = createCodexFrames();
    let completedBoundary = false;
    let streamComplete = false, partialLine = false, httpInterrupted = false, deadlineReached = false;
    let outputObserved = false;
    let structuredTerminal = false;
    let valid = false, unsafe = Boolean(policy.replayDisabled), terminal = false, failedTerminal = false;
    let metadataSeen = false, explicitOverload = false, unsafeReason = null;
    let firstFailure = null, failureCount = 0;
    const identity = {};
    const echoGuard = createOverloadEchoGuard(config.data, knownFailedResponse, attempt.plannedModel);
    let lastSequence = -1, doneSeen = false;
    const terminalUnsafe = reason => {
        if (['duplicate_conflict','identity_conflict','headers','output_usage'].includes(reason)) attempt[UPSTREAM_TERMINAL_UNTRUSTED] = true;
        attempt.protocolGuard ||= reason;
        disableReplay('unknown_terminal_field');
        terminalDiagnostic(reason);
    };
    const disarm = () => clearTimeout(timer);
    const disableReplay = reason => { unsafe = true; unsafeReason ||= reason; };
    const effective = (refusal = false) => {
        if (!valid) attempt.ttftMs = performance.now() - started;
        valid = true; outputObserved = true;
        if (refusal) policy.retryVeto = true;
        if (!completion || strict || unsafe || policy.retryVeto) disarm();
    };
    const inspectPart = part => {
        if (!part) return;
        if (part.type === 'output_text' || part.type === 'text') { if (part.text) effective(); }
        else if (part.type === 'refusal') { if (part.refusal) effective(true); }
        else { outputObserved = true; disarm(); disableReplay('unknown_part'); }
    };
    const inspectItem = item => {
        if (!item) return;
        if (item.type === 'message') (item.content || []).forEach(inspectPart);
        else if (item.type === 'reasoning') attempt.reasoningProgress = true;
        else { outputObserved = true; disarm(); disableReplay(['function_call', 'image_generation_call', 'web_search_call', 'computer_call', 'file_search_call'].includes(item.type) ? 'side_effect' : 'unknown_item'); }
    };
    const observe = ({ event, malformed, multiline, done }) => {
        // Previously these lines were unparseable. Recognizing the terminal
        // must not turn an ambiguous request into a replayable one.
        if (malformed || multiline) disableReplay(malformed ? 'malformed_event' : 'multiline_event');
        if (malformed) return;
        if (done) { if (doneSeen) terminalUnsafe('duplicate_conflict'); doneSeen = true; return; }
        if (doneSeen) terminalUnsafe('duplicate_conflict');
        const type = event.type || '';
        if (completion && /^(?:response\.(?:output_text\.(?:delta|done)|content_part\.(?:added|done)|output_item\.(?:added|done)))$/.test(type)
            && !knownBufferedText(event)) policy.retryVeto = true;
        // The delivery parser ignores post-completion fragments. They cannot
        // turn an empty result into success or make the interrupted turn replayable.
        if (terminal && !['error', 'response.failed'].includes(type)) {
            if (type === 'response.completed' || type === 'response.incomplete') terminalUnsafe('duplicate_conflict');
            else disableReplay('unknown_terminal_field');
            return;
        }
        const observingSafety = (!valid || completion) && !unsafe;
        const projection = observingSafety ? echoGuard.observe(event) : null;
        if ((!valid || completion) && hasRetryVeto(event)) policy.retryVeto = true;
        if (METADATA_EVENTS.has(type) && hasBlockedMetadata(event)) { policy.retryVeto = true; disableReplay('unknown_metadata_field'); }
        if (observingSafety && (hasModelHeaderConflict(event.headers, config.data?.model || identity.model)
            || hasModelHeaderConflict(event.response?.headers, config.data?.model || event.response?.model || identity.model))) terminalUnsafe('headers');
        if (event.sequence_number !== undefined && !REASONING_EVENTS.has(type)) {
            if (!Number.isSafeInteger(event.sequence_number) || event.sequence_number < 0 || event.sequence_number <= lastSequence) terminalUnsafe('duplicate_conflict');
            lastSequence = event.sequence_number;
        }
        if (event.response_id !== undefined && (typeof event.response_id !== 'string'
            || (identity.id !== undefined && identity.id !== event.response_id))) terminalUnsafe('identity_conflict');
        for (const key of ['id', 'model']) {
            const value = event.response?.[key];
            if (value !== undefined) {
                if (typeof value !== 'string' || (identity[key] !== undefined && identity[key] !== value)) terminalUnsafe('identity_conflict');
                identity[key] = value;
            }
        }
        if (['response.created', 'response.in_progress', 'response.queued'].includes(type)) {
            const issue = activeResponseGuard(event, projection, config.data, completion || policy.deadlineMode === 'first_content');
            if (issue) terminalUnsafe(issue);
            else if (event.response.usage?.output_tokens_details?.reasoning_tokens > 0) attempt.reasoningProgress = true;
        }
        if (event.response_id !== undefined && identity.id === undefined) identity.id = event.response_id;
        const usage = event.response?.usage;
        // The first terminal owns both metering and tier. A bare error may
        // carry these in its matching response.failed envelope, but a late
        // failure cannot replace usage after a complete or partial answer.
        const canAttribute = !terminal && (!failedTerminal || (failureCount === 1 && matchingFailure(firstFailure, event)));
        if (canAttribute && normalizeUsageCandidate(usage)) attempt.usage = usage;
        if (METADATA_EVENTS.has(type)) {
            metadataSeen = true;
            if (!isBoundedMetadata(event) || (echoGuard.extended && !knownEchoMetadata(event, config.data?.model))) disableReplay('unknown_metadata_field');
        }
        else if (type === 'response.output_text.delta' || type === 'response.refusal.delta') { if (event.delta) effective(type === 'response.refusal.delta'); }
        else if (type === 'response.output_text.done') { if (event.text) effective(); }
        else if (type === 'response.refusal.done') { if (event.refusal) effective(true); }
        else if (isReasoningProgress(event)) attempt.reasoningProgress = true;
        else if (['response.output_item.added', 'response.output_item.done'].includes(type)) inspectItem(event.item);
        else if (['response.content_part.added', 'response.content_part.done'].includes(type)) inspectPart(event.part);
        else if (['response.created', 'response.in_progress', 'response.queued', 'response.completed', 'response.failed', 'response.incomplete', 'error'].includes(type)) {
            if (failedTerminal && ['response.created', 'response.in_progress', 'response.queued'].includes(type)) terminalUnsafe('duplicate_conflict');
            if (Array.isArray(event.response?.output)) event.response.output.forEach(inspectItem);
            else if (event.response?.output !== undefined && event.response.output !== null) terminalUnsafe('output_usage');
            for (const key of ['id', 'model']) {
                const value = event.response?.[key];
                if (value !== undefined) {
                    if (typeof value !== 'string' || (identity[key] !== undefined && identity[key] !== value)) terminalUnsafe('identity_conflict');
                    identity[key] = value;
                }
            }
            if (canAttribute) {
                Object.assign(attempt, terminalTier(event));
            }
            if (type === 'response.completed') {
                if (failedTerminal) terminalUnsafe('duplicate_conflict');
                terminal = true;
                // The structured delivery guard owns a completed turn, even if it
                // has no answer. A second generation cannot repair this response.
                if (strictChatDelivery() && event.response?.status === 'completed') {
                    structuredTerminal = true;
                    policy.retryVeto = true;
                    disarm();
                }
            }
            if (['response.failed','response.incomplete','error'].includes(type)) {
                const checked = projection?.extended ? { ...event, response: projection.response } : event;
                const failure = preOutputOverloadFailure(checked, config.data);
                const currentError = type === 'error' ? event.error : event.response?.error || event.error;
                const mirrored = failureCount === 1 && firstFailure?.type === 'error' && type === 'response.failed'
                    && !failure && isDeepStrictEqual(firstFailure.error, currentError)
                    && (firstFailure.sequence === undefined || event.sequence_number === undefined || event.sequence_number > firstFailure.sequence);
                if (terminal || (failedTerminal && !mirrored)) terminalUnsafe('duplicate_conflict');
                failureCount++;
                failedTerminal = true;
                explicitOverload = !echoGuard.extended && !failure && (!firstFailure || mirrored);
                if (failure && (event.response?.error?.code === 'server_is_overloaded' || event.error?.code === 'server_is_overloaded')) terminalUnsafe(failure);
                firstFailure ||= { type, error: currentError, sequence: event.sequence_number };
            }
        } else { disableReplay('unknown_event'); }
    };
    const expire = (hard = false) => {
        if (hard && luna) {
            deadlineReached = true;
            // Both timers represent one server deadline. The transport observer
            // may win the timer race, so it must seal the shared outcome too.
            if (deadlineState) deadlineState.expire();
            else requestStore.lunaDeadlineExpired = true;
            const error = lunaDeadlineError();
            controller.abort(error);
            stream?.destroy?.(error);
            return;
        }
        // A negative retry header forbids another send. By itself it does not
        // extend an empty first attempt until the transport resets.
        if (unsafe) return;
        // A complete, refused, tool-bearing or ambiguous turn must never be
        // thrown away just because the non-streaming caller is still waiting.
        if (valid && (terminal || doneSeen || failedTerminal || policy.retryVeto || strict
            || requestSignal?.aborted)) return;
        if (valid && !hard && (frames.pending || decoder?.lastNeed || policy.canReplaceBufferedText?.() === false)) {
            // Never replay half a frame. If a boundary arrives, reconsider;
            // otherwise retain the absolute deadline even on a silent socket.
            waitingForBoundary = Boolean(frames.pending || decoder?.lastNeed);
            if (!waitingForBoundary) attempt.noContentRetryResult = 'no_eligible_alternative';
            disarm();
            timer = setTimeout(() => expire(true), Math.max(0,remainingNoContentBudget(policy)));
            return;
        }
        deadlineReached = hard;
        timedOut = true;
        const error = noContentError(timeoutReason());
        controller.abort(error);
        stream?.destroy?.(error);
    };
    let waitingForBoundary = false;
    const hardDeadline = (completion && second) || remaining <= policy.timeoutMs;
    if (luna) hardTimer = setTimeout(() => expire(true), Math.max(0, remaining));
    if (!observedOnly) timer = setTimeout(() => expire(hardDeadline), hardDeadline ? remaining : policy.timeoutMs);
    const abortTransport = () => stream?.destroy?.(signal.reason || new Error('Request aborted'));
    signal.addEventListener('abort', abortTransport, {once:true});
    try {
        response = await send({ ...config, responseType: 'stream', signal });
        stream = response.data;
        if (hasRetryVeto(response.headers)) policy.retryVeto = true;
        if (hasModelHeaderConflict(response.headers, config.data?.model)) terminalUnsafe('headers');
        if (signal.aborted) { stream?.destroy?.(); throw signal.reason || noContentError('timeout'); }
        decoder = new StringDecoder('utf8');
        const consume = (chunk, eof = false) => {
            clearTimeout(completionTimer);
            text += chunk;
            for (const frame of frames.push(chunk, eof)) observe(frame);
            // Inspect every frame already received, including conflicting terminal
            // frames, before bounding a completed response's idle HTTP tail.
            if (luna && (valid || structuredTerminal) && terminal && !failedTerminal && !frames.pending && !decoder.lastNeed) {
                completionTimer = setTimeout(() => { completedBoundary = true; stream?.destroy?.(); },
                    Math.min(100, Math.max(0, remainingNoContentBudget(policy) - 5)));
            }
            if (waitingForBoundary && !frames.pending && !decoder.lastNeed) {
                waitingForBoundary = false;
                expire();
            }
        };
        if (stream?.[Symbol.asyncIterator]) {
            for await (const chunk of stream) consume(typeof chunk === 'string' ? chunk : decoder.write(chunk));
            consume(decoder.end(), true);
        } else consume(typeof stream === 'string' ? stream : String(stream), true);
        streamComplete = true;
        if (echoGuard.extended && failedTerminal && firstFailure?.error?.code === 'server_is_overloaded') {
            if (echoGuard.allowed(response.request?.res?.complete === true) && !unsafe && !valid) {
                explicitOverload = true;
                policy.overloadEchoRoute = { model: config.data.model, providerType: attempt.providerType };
            }
            else terminalUnsafe('response_field');
        }
        if (!valid && !outputObserved && !failedTerminal && !structuredTerminal) throw noContentError(terminal ? 'completed_empty' : 'stream_empty');
        return { ...response, data: text };
    } catch (error) {
        partialLine = !streamComplete && (frames.pending || decoder?.lastNeed > 0);
        if (completedBoundary && !requestSignal?.aborted && !signal.aborted) {
            streamComplete = true;
            return {...response, data:text};
        }
        if (signal.reason?.code === 'LUNA_DEADLINE_EXCEEDED') throw signal.reason;
        if (error.response?.status) {
            httpError = true;
            const data = error.response.data;
            if (data?.[Symbol.asyncIterator]) {
                stream = data;
                // A known HTTP error is no longer waiting for model reasoning.
                // Bound the diagnostic read even when first-token timing is off.
                if (observedOnly) timer = setTimeout(() => controller.abort(), policy.errorBodyTimeoutMs);
                const body = await readErrorBody(stream, signal);
                httpInterrupted = body.interrupted || error.response.request?.res?.complete === false;
                error.response.data = body.data;
                // A parseable prefix is not evidence about the account. Keep
                // the read outcome even after replacing the stream with JSON.
                if (httpInterrupted) {
                    rememberCodexAvailabilityBody(error, null, false);
                    rememberCodexHttpLimit(error, null, false);
                }
            }
            rememberModelRejection(error, error.response.data, !httpInterrupted);
            // A negative retry hint closes retries independently of output/billing safety.
            const inspected = inspectCodexErrorBody(error.response.data, error.response.headers?.['content-type']);
            policy.retryVeto ||= hasRetryVeto(error.response.headers) || inspected.veto;
            if (inspected.firstError) error.response.data = { error: inspected.firstError };
            if (inspected.usage) attempt.usage = inspected.usage;
            if (signal.reason?.code === 'LUNA_DEADLINE_EXCEEDED') throw signal.reason;
            if (policy.retryVeto || httpInterrupted) { error.skipRetry = true; error.shouldSwitchCredential = false; }
            throw error;
        }
        // Preserve the first received terminal error through interrupted reads;
        // only a normal EOF can prove that no later output or veto was omitted.
        if (failedTerminal && (!requestSignal?.aborted || firstFailure?.error)) {
            // Only a parser-confirmed upstream error can supersede this interrupted read.
            return Object.defineProperty({ ...response, data: text }, 'observedTransportError', { value: error });
        }
        if (timedOut && !requestSignal?.aborted) {
            const discard = completion && valid && !terminal && !doneSeen && !unsafe && !policy.retryVeto && !strict;
            error = noContentError(timeoutReason(), !policy.retryVeto && !unsafe && !partialLine && !second && !deadlineReached && (!valid || discard));
            if (completion || policy.deadlineMode === 'first_content') policy.useRemainingBudget = true;
            // Discard buffered fragments only on our own deadline, never on
            // transport failure. They are not a delivered, billable answer.
            if (discard) { valid = false; outputObserved = false; }
        }
        if (luna && error.code === 'ECONNRESET' && !valid && !outputObserved && !unsafe && !partialLine
            && !text.length && !policy.retryVeto && !strict && !second && !requestSignal?.aborted) {
            policy.useRemainingBudget = true;
            error.isCodexSafeReset = true;
            error.skipRetry = true;
            error.shouldSwitchCredential = true;
        }
        if (valid || unsafe || partialLine || (!streamComplete && !timedOut && text.length > 0)) { error.skipRetry = true; error.shouldSwitchCredential = false; }
        throw error;
    } finally {
        disarm();
        clearTimeout(hardTimer);
        clearTimeout(completionTimer);
        signal.removeEventListener('abort', abortTransport);
        attempt.noContentReason = failedTerminal || httpError || (partialLine && !timedOut) ? null : timedOut
            ? timeoutReason()
            : (!valid && !unsafe ? (terminal ? 'completed_empty' : 'stream_empty') : null);
        attempt.replayDisabled = unsafe;
        // Fixed irreversible categories only; never persist event payloads/types supplied by upstream.
        attempt.noContentReplaySafety = unsafeReason || (partialLine ? 'incomplete_line' : attempt.ttftMs != null ? 'content' : metadataSeen && !explicitOverload ? 'known_metadata'
            : explicitOverload ? 'pre_output_overload' : 'no_output');
        policy.hasContent = valid; policy.outputObserved = outputObserved; policy.replayDisabled = unsafe;
        policy.failedTerminal = failedTerminal;
        // Separate retry closure from observed output safety and billing semantics.
        policy.transportInterrupted = httpInterrupted || (!streamComplete && (failedTerminal || partialLine || (!timedOut && text.length > 0)));
        policy.preOutputOverload = explicitOverload && streamComplete && !valid && !unsafe && !policy.retryVeto;
        recordLunaDecision({attemptCount:policy.sends});
    }
}
