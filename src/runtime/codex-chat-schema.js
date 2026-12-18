import requestContext from '../utils/context.js';
import logger from '../utils/logger.js';

export const INVALID_STRUCTURED_OUTPUT = 'invalid_structured_output';
export const STRUCTURED_OUTPUT_MESSAGE = 'Upstream response did not contain a single complete JSON answer.';

// Only the incoming non-stream Chat endpoint opts into final-answer selection.
// Neither routing (including retries) nor client-supplied extensions can alter it.
const CONTEXT = 'chatDelivery';

export function prepareChatDelivery(body, { isChat, isStream }) {
    if (isChat !== true || isStream !== false) {
        requestContext.set(CONTEXT, null);
        return;
    }
    const strict = body?.response_format?.type === 'json_schema'
        && body.response_format.json_schema?.strict === true;
    const policy = {strict};
    if (strict) {
        policy.declared = body.tools?.length || body.functions?.length || (body.web_search_options ? 1 : 0);
        policy.history = hasToolHistory(body.messages) || Boolean(body.previous_response_id);
        policy.choice = body.tool_choice ?? body.function_call;
    }
    requestContext.set(CONTEXT, policy);
}

export function mapChatJsonSchema(responseFormat) {
    const schema = responseFormat.json_schema;
    return {
        type: 'json_schema',
        name: schema?.name || 'response',
        schema: schema?.schema ?? {},
        ...(typeof schema?.strict === 'boolean' ? {strict: schema.strict} : {})
    };
}

export function responsesChatFormat(responseFormat) {
    if (!requestContext.get(CONTEXT) || responseFormat?.type !== 'json_schema') return null;
    return mapChatJsonSchema(responseFormat);
}

// A native Responses body is itself the terminal. Do not reuse evidence from
// another provider if the request moved between Codex and Responses.
export function resolveResponsesChatOutput(response) {
    const policy = requestContext.get(CONTEXT);
    if (!policy) return {selectedText:null};
    const type = response?.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    return resolveChatOutput({strict:policy.strict}, {type, response}, {
        terminal:response, added:[], done:[], unsafe:false
    });
}

function hasToolHistory(items) {
    return Array.isArray(items) && items.some(item => ['tool', 'function'].includes(item?.role)
        || item?.tool_calls?.length || item?.function_call || item?.tool_call_id
        || /_call(_output)?$/.test(item?.type));
}

export function strictChatDelivery(policy = requestContext.get(CONTEXT)) {
    return policy?.strict === true;
}

// Only the original authenticated Chat context may suppress native defaults.
export function omitImplicitToolChoice(body) {
    const policy = requestContext.get(CONTEXT);
    if (!strictChatDelivery(policy) || policy.history || hasToolHistory(body.input) || body.previous_response_id) return false;
    return policy.choice === 'none' || (policy.choice == null || policy.choice === 'auto')
        && !policy.declared && !body.tools?.length;
}

export function recordSchemaTools(body, injected, search) {
    const policy = requestContext.get(CONTEXT);
    if (!strictChatDelivery(policy)) return;
    const choice = ['auto','required','none'].includes(body.tool_choice) ? body.tool_choice
        : body.tool_choice ? 'named' : 'absent';
    policy.wire = {declared: policy.declared, injected, choice, tools: body.tools?.length || 0,
        search, strict: body.text?.format?.strict === true};
}

export function beginChatEvidence() {
    const policy = requestContext.get(CONTEXT);
    if (policy) policy.evidence = null;
    return Boolean(policy);
}

export function recordChatEvidence(root, terminal, done, unsafe, added = []) {
    const policy = requestContext.get(CONTEXT);
    if (policy) policy.evidence = new WeakMap([[root, {terminal, done, unsafe, added}]]);
}

function failure() {
    return Object.assign(new Error(STRUCTURED_OUTPUT_MESSAGE), {
        code: INVALID_STRUCTURED_OUTPUT, status:502, statusCode:502, skipRetry:true
    });
}

const hosted = new Set(['web_search_call', 'file_search_call', 'code_interpreter_call', 'mcp_list_tools', 'mcp_call']);
const known = new Set([...hosted, 'message','reasoning','function_call','image_generation_call']);
const phases = ['commentary','final_answer'];
const partsMatch = (parts, type) => parts == null || Array.isArray(parts)
    && parts.every(p => p?.type === type && typeof p.text === 'string');
const unfamiliar = item => typeof item?.type === 'string' && !known.has(item.type);
// Calls and approval requests that only the client can settle. Chat cannot
// express them, and an answer without one would look like a finished turn.
// Anything shaped like a call counts as one unless it proves the server ran it.
const serverRun = item => item.execution != null ? item.execution === 'server'
    : item.environment?.type === 'container_reference';
const clientAction = item => unfamiliar(item) && (item.type.endsWith('_request')
    || !item.type.endsWith('_output') && !serverRun(item) && (item.call_id !== undefined || item.execution != null));
// Other unfamiliar items never carry the Chat answer, so they cannot veto it.
const ignorable = item => unfamiliar(item) && !clientAction(item);
const safeItem = item => ignorable(item) || (item?.type === 'reasoning'
    ? partsMatch(item.content, 'reasoning_text') && partsMatch(item.summary, 'summary_text')
    : item?.type === 'message' ? partsMatch(item.content, 'output_text') : hosted.has(item?.type));

// A hosted operation reaching a terminal state does not imply it succeeded.
// Only text is an answer candidate. Non-text results cannot supply answer bytes.
function settled(item, done) {
    if (ignorable(item)) return true;
    if (item.status == null) return !done || item.type !== 'message';
    return item.status === 'completed' || hosted.has(item.type)
        && ['failed','incomplete','cancelled'].includes(item.status);
}

// Diagnostics contain only protocol metadata, never the schema or the answer.
function report(policy, output, outcome, validation) {
    const calls = {};
    for (const item of output) {
        if (known.has(item?.type) && item.type.endsWith('_call')) calls[item.type] = (calls[item.type] || 0) + 1;
    }
    const items = output.slice(0, 32).map((item, index) => ({
        index,
        type: known.has(item?.type) ? item.type : 'unknown',
        phase: phases.includes(item?.phase) ? item.phase : null,
        status: ['completed','failed','incomplete','cancelled','in_progress'].includes(item?.status) ? item.status : null,
        length: Array.isArray(item?.content)
            ? item.content.reduce((n,p) => n + (typeof p?.text === 'string' ? p.text.length : 0),0) : 0
    }));
    const unknown = [...new Set(output.filter(unfamiliar).map(i => /^[a-z0-9_]{1,40}$/.test(i.type) ? i.type : 'other'))];
    const level = validation === 'failed' || unknown.length ? 'warn' : 'info';
    logger[level]('[Codex Chat Schema] ' + JSON.stringify({outcome, validation, wire:policy.wire,
        count:output.length, items, calls, unknown:unknown.length ? unknown : undefined}));
}

// Both unary Chat converters must agree on which bytes are deliverable.
// Preserve legitimate empty replies. If malformed parts were discarded,
// progress text alone cannot stand in for a missing answer.
export function collectChatText(output, {selectedText, verifiedPhases}, hasOtherOutput) {
    const text = [];
    const refusals = [];
    let malformed = output != null && !Array.isArray(output);
    let answer = false;
    for (const [index, item] of (Array.isArray(output) ? output : []).entries()) {
        if (typeof item?.type !== 'string') {
            malformed = true;
            continue;
        }
        if (item.type !== 'message') continue;
        if (!Array.isArray(item.content)) {
            if (item.content != null) malformed = true;
            continue;
        }
        const phase = item.phase ?? verifiedPhases?.get(index);
        for (const part of item.content) {
            if (part?.type === 'output_text') {
                if (typeof part.text !== 'string') {
                    malformed = true;
                } else if (selectedText === null) {
                    text.push(part.text);
                    if (phase !== 'commentary' && part.text.trim()) answer = true;
                }
            } else if (part?.type === 'refusal') {
                if (typeof part.refusal === 'string') refusals.push(part.refusal);
                else malformed = true;
            } else if (typeof part?.type !== 'string') {
                malformed = true;
            }
        }
    }
    const refusal = refusals.join('');
    if (malformed && !answer && !selectedText && !hasOtherOutput && !refusal.trim()) {
        throw new TypeError('No usable Chat output after discarding malformed content');
    }
    return {content: selectedText ?? text.join(''), refusal:refusals.length ? refusal : null};
}

// A completed envelope can still carry evidence that the model stopped early.
// Both Chat converters and the strict delivery guard must agree on that signal.
export function chatCompletionIssue(response, event) {
    const reasons = [event?.finish_reason, response?.finish_reason, response?.incomplete_details?.reason];
    if (reasons.includes('length') || reasons.includes('max_output_tokens')) return 'length';
    if (reasons.includes('content_filter')) return 'content_filter';
    if (event?.error != null || response?.error != null || response?.incomplete_details != null) return 'unknown';
    return null;
}

export function resolveCodexChatOutput(root) {
    const policy = requestContext.get(CONTEXT);
    return policy ? resolveChatOutput(policy, root, policy.evidence?.get(root)) : {selectedText:null};
}

// A damaged sibling can prevent selecting the whole answer. Keep independent,
// verified phases for the fallback reader without modifying the native response.
function resolveChatOutput(policy, root, evidence) {
    const verifiedPhases = new Map();
    const selectedText = selectChatText(policy, root, evidence, verifiedPhases);
    return {selectedText, verifiedPhases};
}

function indexChatItems(output, evidence, verifiedPhases) {
    const {terminal, added, done, unsafe} = evidence;
    const slots = new Map();
    let invalidDone = false;
    for (const {index,item} of done) {
        if (!Number.isSafeInteger(index) || index < 0) {
            invalidDone = true;
            continue;
        }
        const previous = slots.get(index);
        if ((!item?.id && !ignorable(item)) || !settled(item, true)
            || !safeItem(item) || (slots.has(index) && (!previous || !item.id || !sameItem(previous,item)))) {
            invalidDone = true;
            slots.set(index, null); // No later duplicate can repair a contradictory slot.
        } else {
            slots.set(index, item);
        }
    }
    const items = terminal.output?.length && Array.isArray(terminal.output)
        ? terminal.output : Array.from({length:slots.size}, (_,i) => slots.get(i));
    const invalidAdded = new Set();
    for (const {index,item} of added) {
        const completed = Number.isSafeInteger(index) && index >= 0 ? items[index] : null;
        if (!completed || !safeItem(item) || (!item.id && !ignorable(item)) || item.id !== completed.id || item.type !== completed.type
            || (item.phase != null && item.phase !== (completed.phase ?? slots.get(index)?.phase))) invalidAdded.add(index);
    }
    if (!unsafe && (terminal.output == null || Array.isArray(terminal.output))) {
        for (const [index,last] of slots) {
            const item = items[index];
            if (last?.type === 'message' && last.phase != null && item?.phase == null
                && item?.role === 'assistant' && !invalidAdded.has(index) && settled(item,false)
                && safeItem(item) && sameItem(item,output[index]) && sameItem(item,last,true)) {
                verifiedPhases.set(index,last.phase);
            }
        }
    }
    return {slots, items, invalidDone, invalidAdded};
}

// null leaves ordinary conversion intact. A strict request must never convert
// a partial, contradictory or ambiguous set of messages into a JSON answer.
function selectChatText(policy, root, evidence, verifiedPhases) {
    const response = root?.response;
    if (root?.type === 'response.incomplete' && response?.status === 'incomplete') return null;
    const output = Array.isArray(response?.output) ? response.output : [];
    const strict = strictChatDelivery(policy);
    if (!strict && !output.some(item => item?.phase === 'commentary')
        && !evidence?.done.some(event => event.item?.phase === 'commentary')) return null;
    const fail = reason => {
        if (!strict) return null;
        report(policy, output, reason, 'failed');
        throw failure();
    };
    if (!evidence?.terminal || root.type !== 'response.completed' || response?.status !== 'completed'
        || evidence.terminal.status !== 'completed') return fail('untrusted_terminal');
    const {terminal, added, done, unsafe} = evidence;
    const {slots, items, invalidDone, invalidAdded} = indexChatItems(output, evidence, verifiedPhases);
    // Tools and refusals have their own delivery shape. Invalid slots beside
    // them still cannot bypass validation or throw inside a converter.
    if (output.some(item => typeof item?.type !== 'string' || item.type === 'message'
        && item.content != null && (!Array.isArray(item.content)
            || item.content.some(part => typeof part?.type !== 'string')))) return fail('invalid_item');
    if (output.some(i => i?.type === 'image_generation_call')) return null;
    const refusal = output.some(i => i.type === 'message' && Array.isArray(i.content)
        && i.content.some(p => p.type === 'refusal' && typeof p.refusal === 'string' && p.refusal.trim()));
    const issue = chatCompletionIssue(response, root);
    if (issue && !(issue === 'content_filter' && refusal)) return fail('conflicting_terminal');
    if (refusal || output.some(i => i.type === 'function_call')) {
        if (!strict) return null;
        report(policy, output, 'client_action_or_refusal', 'not_applicable');
        return '';
    }
    if (unsafe || (terminal.output != null && !Array.isArray(terminal.output))) return fail('invalid_events');
    if (invalidDone) return fail('invalid_done');
    if (!items.length || output.length !== items.length || done.some(e => e.index >= items.length)) return fail('incomplete_sequence');
    if (invalidAdded.size) return fail('invalid_added');
    const seen = new Set();
    const messages = [];
    for (const [index,item] of items.entries()) {
        const last = slots.get(index);
        if (!item || !safeItem(item) || !sameItem(item,output[index]) || !settled(item, false)
            || (item.id && seen.has(item.id))) return fail('invalid_item');
        if (item.id) seen.add(item.id);
        if (last && (!sameItem(item,last,true) || item.phase != null && last.phase != null && item.phase !== last.phase))
            return fail('conflicting_done');
        // Compare every sighting of the slot at once: a null in one event must not
        // bridge two events that name different calls.
        if (ignorable(item)) {
            const sightings = [item, output[index], ...[...added, ...done].filter(e => e.index === index).map(e => e.item)];
            if (['call_id','execution'].some(key => new Set(sightings.map(i => i[key]).filter(v => v != null)).size > 1))
                return fail('conflicting_identity');
        }
        if (item.type !== 'message') continue;
        if (item.role !== 'assistant' || !item.content?.length) return fail('invalid_message');
        const phase = item.phase ?? verifiedPhases.get(index);
        if (phase != null && !phases.includes(phase)) return fail('unknown_phase');
        messages.push({phase, text:item.content.map(p => p.text).join(''), parts:item.content.length});
    }
    const answers = messages.filter(m => m.phase !== 'commentary');
    // For free text only an explicitly marked, nonempty final can justify
    // removing progress messages. Never guess which unlabelled text to drop.
    if (!strict) {
        if (!answers.some(m => m.phase === 'final_answer' && m.text.trim())) return null;
        return answers.map(m => m.text).join('');
    }
    if (answers.length !== 1 || (!answers[0].phase && messages.length !== 1)) return fail('ambiguous_answer');
    const {text,parts} = answers[0];
    let value;
    try { value = JSON.parse(text); } catch { return fail('invalid_json'); }
    if (parts > 1 && typeof value === 'number') return fail('ambiguous_number');
    const outcome = messages.length > 1 ? 'filtered' : 'single_final_json';
    report(policy, output, outcome, 'syntax_only');
    return text;
}

function sameItem(a,b,done = false) {
    if (ignorable(a)) return a.type === b?.type && a.id === b.id && (done || a.phase === b.phase && a.status === b.status);
    return a?.type === b?.type && a?.id === b?.id && a?.role === b?.role
        && (done || a?.phase === b?.phase && a?.status === b?.status)
        && (a?.content === b?.content || (!a?.content?.length && !b?.content?.length)
            || Array.isArray(a?.content) && a.content.length === b?.content?.length
            && a.content.every((p,i) => p?.type === b.content[i]?.type && p?.text === b.content[i]?.text));
}
