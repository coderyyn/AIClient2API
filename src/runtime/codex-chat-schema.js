import { Worker } from 'node:worker_threads';
import requestContext from '../utils/context.js';
import logger from '../utils/logger.js';
import crypto from 'node:crypto';

const CONTEXT = 'codexChatSchema';
const disabled = value => value === false || value === 'false';

// Same representation as request-audit hashSecret; do not import that module
// here because it depends on provider/converter modules.
function listsCaller(hashes, config) {
    const id = config.potluckKeyData?.id;
    return Array.isArray(hashes) && hashes.length > 0
        && hashes.every(hash => typeof hash === 'string' && hash.length === 23 && /^sha256:[a-f0-9]{16}$/.test(hash))
        && typeof id === 'string' && id.length > 0
        && hashes.includes(`sha256:${crypto.createHash('sha256').update(id).digest('hex').slice(0, 16)}`);
}

// Only server-authenticated CONFIG data decides rollout. No request-body marker,
// provider selection, response echo, or converter requestId participates.
// Both switches default on; boolean false or string 'false' restores the old
// behavior independently. KEY_HASHES is optional (absent = all callers); when
// present it must be a nonempty array of audit-format hashes, otherwise both
// features are off. Raw keys and environment-variable fallback are unsupported.
// Schema mismatches are only logged by default, because the upstream already
// enforces strict schemas. ENFORCE_KEY_HASHES lists the callers that get an error.
export function prepareCodexChatSchema(config, body, { isChat, isStream }) {
    const hashes = config.CODEX_CHAT_SCHEMA_KEY_HASHES;
    const eligible = hashes === undefined || listsCaller(hashes, config);
    const policy = {
        clientIsChat: isChat === true,
        clientIsStream: isStream !== false,
        strictEnabled: eligible && !disabled(config.CODEX_CHAT_SCHEMA_STRICT_ENABLED),
        phaseEnabled: eligible && !disabled(config.CODEX_CHAT_SCHEMA_PHASE_ENABLED),
        enforced: listsCaller(config.CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES, config),
        active: isChat === true && isStream === false
            && body?.response_format?.type === 'json_schema' && body.response_format.json_schema?.strict === true,
        schema: body?.response_format?.json_schema?.schema,
        declared: body?.tools?.length || body?.functions?.length || (body?.web_search_options ? 1 : 0),
        history: hasToolHistory(body?.messages) || Boolean(body?.previous_response_id),
        choice: body?.tool_choice ?? body?.function_call,
        evidence: null
    };
    requestContext.set(CONTEXT, policy);
    return policy;
}

function codexChatSchemaStrictEnabled() {
    return requestContext.get(CONTEXT)?.strictEnabled !== false;
}

export function mapCodexChatJsonSchema(responseFormat) {
    const schema = responseFormat.json_schema;
    return {
        type: 'json_schema',
        name: schema?.name || 'response',
        schema: schema?.schema || {},
        ...(codexChatSchemaStrictEnabled() && typeof schema?.strict === 'boolean' ? {strict:schema.strict} : {})
    };
}

function isMixedKeyChat() {
    const policy = requestContext.get(CONTEXT);
    return policy?.clientIsChat && !policy.clientIsStream
        && requestContext.get('gptMixedState')?.selection?.providerType === 'openaiResponses-custom';
}

export function mixedKeyChatSchemaFormat(responseFormat) {
    if (!isMixedKeyChat() || !codexChatSchemaStrictEnabled() || responseFormat?.type !== 'json_schema') return null;
    return mapCodexChatJsonSchema(responseFormat);
}

export function selectMixedKeyChatSchemaFinal(response) {
    if (!isMixedKeyChat()) return null;
    // A native non-stream Responses body is the terminal itself. Only explicit
    // completed status/output phases are evidence; there are no SSE fallbacks.
    const root = {type:'response.completed', response};
    recordCodexChatSchemaEvidence(root, {status:response?.status, output:response?.output}, [], false);
    return selectCodexChatSchemaFinal(root);
}


function hasToolHistory(items) {
    return Array.isArray(items) && items.some(item => ['tool', 'function'].includes(item?.role)
        || item?.tool_calls?.length || item?.function_call || item?.tool_call_id
        || /_call(_output)?$/.test(item?.type));
}

export function strictChatDelivery(policy = requestContext.get(CONTEXT)) {
    return policy?.active && policy.phaseEnabled && policy.strictEnabled;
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

export function clearCodexChatSchemaEvidence() {
    const policy = requestContext.get(CONTEXT);
    if (policy) policy.evidence = null;
    return Boolean(policy?.active && policy.phaseEnabled);
}

export function recordCodexChatSchemaEvidence(root, terminal, done, unsafe, added = []) {
    const policy = requestContext.get(CONTEXT);
    if (policy?.active && policy.phaseEnabled) policy.evidence = new WeakMap([[root, {terminal, done, unsafe, added}]]);
}

function failure() {
    return Object.assign(new Error('Upstream response did not satisfy the requested JSON schema.'), {
        code: 'invalid_structured_output', status:502, statusCode:502, skipRetry:true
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

function report(policy, outcome, validation) {
    const fn = ['failed','unavailable','ignored'].includes(validation) ? 'warn' : 'info';
    logger[fn]('[Codex Chat Schema] ' + JSON.stringify({outcome, validation, enforced:policy.enforced, wire:policy.wire,
        count:policy.count, items:policy.items, calls:policy.calls, unknown:policy.unknown}));
}

function reject(policy, outcome) {
    report(policy, outcome, 'failed');
    throw failure();
}

// Resolve each output slot once. Never infer a final answer from delta fragments.
export function selectCodexChatSchemaFinal(root) {
    const policy = requestContext.get(CONTEXT);
    if (!policy?.active || !policy.phaseEnabled) return null;
    policy.pending = false;
    const response = root?.response;
    if (response?.status === 'incomplete' || root?.type === 'response.incomplete') return null;
    const evidence = policy.evidence?.get(root);
    const output = Array.isArray(response?.output) ? response.output : [];
    policy.count = output.length;
    policy.calls = {};
    policy.items = output.slice(0, 32).map((item, index) => {
        const type = known.has(item?.type) ? item.type : 'unknown';
        return {index, type, phase:phases.includes(item?.phase) ? item.phase : null,
            status:['completed','failed','incomplete','cancelled','in_progress'].includes(item?.status) ? item.status : null, length:Array.isArray(item?.content)
                ? item.content.reduce((n,p) => n + (typeof p?.text === 'string' ? p.text.length : 0),0) : 0};
    });
    for (const item of output) {
        if (known.has(item?.type) && item.type.endsWith('_call')) policy.calls[item.type] = (policy.calls[item.type] || 0) + 1;
    }
    const unknown = new Set(output.filter(unfamiliar).map(i => /^[a-z0-9_]{1,40}$/.test(i.type) ? i.type : 'other'));
    policy.unknown = unknown.size ? [...unknown].slice(0, 8) : undefined;
    const fail = reason => policy.strictEnabled ? reject(policy, reason) : null;
    if (!evidence?.terminal || root.type !== 'response.completed' || response?.status !== 'completed'
        || evidence.terminal.status !== 'completed') return fail('untrusted_terminal');
    const {terminal, added, done, unsafe} = evidence;
    if (output.some(i => i?.type === 'image_generation_call')) return null;
    if (output.some(i => i?.type === 'function_call' || i?.type === 'message' && Array.isArray(i.content)
        && i.content.some(p => p?.type === 'refusal' && typeof p.refusal === 'string' && p.refusal.trim()))) {
        report(policy, 'client_action_or_refusal', 'not_applicable');
        return '';
    }
    if (unsafe || (terminal.output != null && !Array.isArray(terminal.output))) return fail('invalid_events');
    const explicit = terminal.output?.length > 0;
    const slots = new Map();
    for (const {index,item} of done) {
        if (!Number.isSafeInteger(index) || index < 0 || (!item?.id && !ignorable(item)) || !settled(item, true)
            || !safeItem(item) || (slots.has(index) && (!item.id || !sameItem(slots.get(index),item)))) return fail('invalid_done');
        slots.set(index, item);
    }
    const items = explicit ? terminal.output : Array.from({length:slots.size}, (_,i) => slots.get(i));
    if (!items.length || output.length !== items.length || done.some(e => e.index >= items.length)) return fail('incomplete_sequence');
    for (const {index,item} of added) {
        const completed = items[index];
        if (!completed || !safeItem(item) || (!item.id && !ignorable(item)) || item.id !== completed.id || item.type !== completed.type
            || (item.phase != null && item.phase !== (completed.phase ?? slots.get(index)?.phase))) return fail('invalid_added');
    }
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
        const phase = item.phase ?? last?.phase;
        if (phase != null && !phases.includes(phase)) return fail('unknown_phase');
        messages.push({phase, text:item.content.map(p => p.text).join(''), parts:item.content.length});
    }
    const answers = messages.filter(m => m.phase !== 'commentary');
    if (answers.length !== 1 || (!answers[0].phase && messages.length !== 1)) return fail('ambiguous_answer');
    const {text,parts} = answers[0];
    let value;
    try { value = JSON.parse(text); } catch { return fail('invalid_json'); }
    if (parts > 1 && typeof value === 'number') return fail('ambiguous_number');
    const outcome = messages.length > 1 ? 'filtered' : 'single_final_json';
    requestContext.set('codexChatSchemaDiagnostic', {outcome, messages:messages.length, finals:1});
    if (policy.unknown) report(policy, 'unknown_items', 'ignored');
    policy.pending = policy.strictEnabled;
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

// Compile and evaluate untrusted schemas off the event loop with bounded resources.
let active = 0;
const waiting = [];
const compiled = new Set();

// Observation never queues and leaves half of the slots to enforced callers.
async function acquireSlot(observe) {
    if (active < (observe ? 4 : 8)) { active++; return true; }
    if (observe || waiting.length >= 64) return false;
    return new Promise(resolve => {
        const accept = () => { clearTimeout(timer); resolve(true); };
        const timer = setTimeout(() => {
            waiting.splice(waiting.indexOf(accept), 1);
            resolve(false);
        }, 2000);
        waiting.push(accept);
    });
}

// Exactly the meta-schemas registered by the Ajv builds in chat-schema-worker.cjs.
const dialects = /^(http:\/\/json-schema\.org\/draft-07|https:\/\/json-schema\.org\/draft\/(2019-09|2020-12))\/schema#?$/;

async function checkSchema(schema, text, observe = false) {
    if (schema == null || !['undefined','string'].includes(typeof schema.$schema)) return 'invalid_schema';
    if (schema.$schema && !dialects.test(schema.$schema)) return 'unsupported_dialect';
    if (JSON.stringify(schema).length > 262144) return 'size_limit';
    if (text !== undefined && (typeof text !== 'string' || text.length > 4194304)) return 'size_limit';
    if (!await acquireSlot(observe)) return 'busy';
    let worker;
    try {
        worker = new Worker(new URL('./chat-schema-worker.cjs', import.meta.url), {
            workerData:{schema,text}, resourceLimits:{maxOldGenerationSizeMb:64,stackSizeMb:4}, execArgv:[]
        });
        return await new Promise(resolve => {
            const timer = setTimeout(() => resolve('timeout'), 2000);
            const finish = result => { clearTimeout(timer); resolve(result); };
            worker.once('message', finish);
            worker.once('error', () => finish('worker_error'));
            worker.once('exit', () => finish('worker_exit'));
        });
    } catch { return 'worker_error'; }
    finally {
        try { await worker?.terminate(); }
        finally { if (waiting.length) waiting.shift()(); else active--; }
    }
}

// Cache only successful preflight digests, never the request, schema or result.
// Anything this process cannot judge is left to the upstream.
export async function preflightChatSchema(codex) {
    const policy = requestContext.get(CONTEXT);
    if (!strictChatDelivery(policy) || !policy.enforced || (!codex && !isMixedKeyChat())) return null;
    const digest = crypto.createHash('sha256').update(JSON.stringify(policy.schema) ?? '').digest('hex');
    if (compiled.has(digest)) return null;
    const result = await checkSchema(policy.schema);
    if (result === 'invalid_schema') {
        report(policy, 'preflight_invalid_schema', 'failed');
        return {status:400, code:'invalid_json_schema', message:'Invalid or unsupported JSON schema.'};
    }
    if (result !== 'passed') return null;
    if (compiled.size >= 128) compiled.delete(compiled.values().next().value);
    compiled.add(digest);
    return null;
}

const observations = new Set();
export const settleChatSchemaObservations = () => Promise.all(observations);

export async function validateSelectedChatSchema(clientResponse) {
    const policy = requestContext.get(CONTEXT);
    if (!policy?.pending) return;
    policy.pending = false;
    const text = clientResponse?.choices?.[0]?.message?.content;
    const {outcome} = requestContext.get('codexChatSchemaDiagnostic') || {};
    const finish = result => {
        if (result === 'passed') report(policy, outcome, 'passed');
        else if (result === 'mismatch') report(policy, 'schema_invalid', 'failed');
        else report(policy, 'validation_' + result, policy.enforced ? 'unavailable' : 'skipped');
    };
    const check = async observe => typeof text === 'string'
        ? checkSchema(policy.schema, text, observe) : 'missing_answer';
    if (!policy.enforced) {
        // Never delay or change the delivery of an observed caller.
        const observation = new Promise(resolve => setImmediate(resolve)).then(() => check(true))
            .catch(() => 'worker_error').then(finish).catch(() => {})
            .finally(() => observations.delete(observation));
        observations.add(observation);
        return;
    }
    // A validator that cannot decide must not discard a paid answer.
    const result = await check(false).catch(() => 'worker_error');
    finish(result);
    if (result === 'mismatch') throw failure();
}
