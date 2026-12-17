import requestContext from '../utils/context.js';
import logger from '../utils/logger.js';
import crypto from 'node:crypto';

const CONTEXT = 'codexChatSchema';
const disabled = value => value === false || value === 'false';

// Only server-authenticated CONFIG data decides rollout. No request-body marker,
// provider selection, response echo, or converter requestId participates.
// Both switches default on; boolean false or string 'false' restores the old
// behavior independently. KEY_HASHES is optional (absent = all callers); when
// present it must be a nonempty array of audit-format hashes, otherwise both
// features are off. Raw keys and environment-variable fallback are unsupported.
export function prepareCodexChatSchema(config, body, { isChat, isStream }) {
    const hashes = config.CODEX_CHAT_SCHEMA_KEY_HASHES;
    let eligible = hashes === undefined;
    if (Array.isArray(hashes) && hashes.length > 0
        && hashes.every(hash => typeof hash === 'string' && hash.length === 23 && /^sha256:[a-f0-9]{16}$/.test(hash))
        && typeof config.potluckKeyData?.id === 'string' && config.potluckKeyData.id.length > 0) {
        // Same representation as request-audit hashSecret; do not import that
        // module here because it depends on provider/converter modules.
        const hash = `sha256:${crypto.createHash('sha256').update(config.potluckKeyData.id).digest('hex').slice(0, 16)}`;
        eligible = hashes.includes(hash);
    }
    const policy = {
        clientIsChat: isChat === true,
        clientIsStream: isStream !== false,
        strictEnabled: eligible && !disabled(config.CODEX_CHAT_SCHEMA_STRICT_ENABLED),
        phaseEnabled: eligible && !disabled(config.CODEX_CHAT_SCHEMA_PHASE_ENABLED),
        active: isChat === true && isStream === false
            && body?.response_format?.type === 'json_schema' && body.response_format.json_schema?.strict === true,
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

function partsMatch(parts, type) {
    return parts == null || (Array.isArray(parts) && parts.every(part =>
        part?.type === type && typeof part.text === 'string'));
}

// Reasoning metadata can accompany a structured answer, but never supplies answer text.
export function isSafeChatSchemaItem(item) {
    if (item?.type === 'reasoning') {
        return partsMatch(item.content, 'reasoning_text') && partsMatch(item.summary, 'summary_text');
    }
    return item?.type === 'message' && partsMatch(item.content, 'output_text');
}

export function clearCodexChatSchemaEvidence() {
    const policy = requestContext.get(CONTEXT);
    if (policy) policy.evidence = null;
    return Boolean(policy?.active && policy.phaseEnabled);
}

export function recordCodexChatSchemaEvidence(root, terminal, done, unsafe) {
    const policy = requestContext.get(CONTEXT);
    if (policy?.active && policy.phaseEnabled) {
        policy.evidence = new WeakMap([[root, { terminal, done, unsafe }]]);
    }
}

function jsonKind(text) {
    try { return typeof JSON.parse(text); } catch { return 'invalid'; }
}

function sameContent(left, right) {
    if (left === right) return true;
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
        && left.every((part, index) => part === right[index] || (part?.type === right[index]?.type
            && part?.text === right[index]?.text && part?.refusal === right[index]?.refusal));
}

// Return a replacement string only after positive, unambiguous evidence. A null
// result means the existing converter handles the entire response unchanged.
export function selectCodexChatSchemaFinal(root, combinedText) {
    const policy = requestContext.get(CONTEXT);
    if (!policy?.active || !policy.phaseEnabled) return null;
    // Request-local weak keys do not retain upstream responses after delivery.
    const evidence = policy.evidence?.get(root);
    const finish = (outcome, messages = 0, finals = 0, text = null) => {
        const diagnostic = { outcome, messages, finals };
        requestContext.set('codexChatSchemaDiagnostic', diagnostic);
        logger.debug(`[Codex Chat Schema] outcome=${outcome} messages=${messages} finals=${finals}`);
        if (text === null && combinedText && root?.response?.status === 'completed'
            && outcome !== 'single_final_json' && (outcome === 'single_final_mixed' || jsonKind(combinedText) === 'invalid')) {
            const items = Array.isArray(root.response.output) ? root.response.output.length : 0;
            logger.warn(`[Codex Chat Schema] invalid_json outcome=${outcome} items=${items}`);
        }
        return text;
    };
    if (!evidence || !evidence.terminal
        || root.type !== 'response.completed' || root.response?.status !== 'completed'
        || evidence.terminal.status !== 'completed') return finish('untrusted_terminal');
    if (evidence.unsafe) return finish('mixed_output');
    const { terminal, done } = evidence;
    if (terminal.output != null && !Array.isArray(terminal.output)) return finish('mixed_output');
    let entries;
    if (Array.isArray(terminal.output) && terminal.output.length) {
        entries = terminal.output.map((item, index) => ({ item, index }));
    } else {
        // Empty terminal output can be reconstructed only from fully identified,
        // completed done events; added/delta fragments never supply phases.
        if (!done.length || done.some(e => !Number.isInteger(e.index) || e.index < 0
            || typeof e.item?.id !== 'string' || !e.item.id || e.item.status !== 'completed')) return finish('missing_phase');
        entries = done.slice().sort((a, b) => a.index - b.index);
        // A gap could hide a second answer, a refusal or a tool. Check all
        // output items before ignoring reasoning in the Chat text below.
        if (entries.some((entry, index) => entry.index !== index)) return finish('incomplete_sequence');
    }
    // The legacy SSE parser may recover additional messages, refusal or text
    // from fragments. Never overwrite those with an earlier, smaller snapshot.
    const delivered = root.response.output;
    if (!Array.isArray(delivered) || delivered.length !== entries.length
        || entries.some(({ item }, i) => {
            const actual = delivered[i];
            return actual?.type !== item?.type || actual?.id !== item?.id || actual?.role !== item?.role
                || actual?.phase !== item?.phase || actual?.status !== item?.status
                || !sameContent(actual?.content, item?.content);
        })) return finish('recovered_output');
    const messages = [];
    const seenIds = new Set();
    let finalPartCount = 0;
    for (const { item, index } of entries) {
        if (item?.id && seenIds.has(item.id)) return finish('conflicting_phase');
        if (item?.id) seenIds.add(item.id);
        if (!isSafeChatSchemaItem(item)) return finish('mixed_output');
        if (item.type === 'reasoning') continue;
        if (item.role !== 'assistant' || (item.status && item.status !== 'completed')
            || !item.content?.length) return finish('mixed_output');
        let phase = item.phase;
        if (phase === undefined || phase === null) {
            if (typeof item.id !== 'string' || !item.id) return finish('missing_phase');
            const related = done.filter(e => e.item?.id === item.id || e.index === index);
            if (!related.length || related.some(e => e.index !== index || e.item?.id !== item.id
                || e.item.type !== 'message' || e.item.role !== 'assistant' || e.item.status !== 'completed'
                || !['commentary', 'final_answer'].includes(e.item.phase))) return finish('missing_phase');
            phase = related[0].item.phase;
            if (related.some(e => e.item.phase !== phase
                || (e.item.content?.length && !sameContent(e.item.content, item.content)))) {
                return finish('conflicting_phase');
            }
        }
        if (!['commentary', 'final_answer'].includes(phase)) return finish('missing_phase');
        const text = item.content.map(p => p.text).join('');
        if (!text.trim()) return finish('empty_text');
        if (phase === 'final_answer') finalPartCount += item.content.length;
        messages.push({ phase, text });
    }
    const finals = messages.filter(m => m.phase === 'final_answer');
    if (messages.length === 1 && finals.length === 1) {
        return finish(jsonKind(finals[0].text) !== 'invalid' ? 'single_final_json' : 'single_final_mixed', 1, 1);
    }
    if (!messages.some(m => m.phase === 'commentary') || !finals.length) return finish('missing_phase', messages.length, finals.length);
    const text = finals.map(m => m.text).join('');
    // Parse once. Multiple numeric answers can coalesce (1 + 2 -> 12), so
    // conservatively retain their legacy output. Numeric fragments inside an
    // object/array remain valid and require no substring parsing.
    const kind = jsonKind(text);
    if (kind === 'invalid' || (finalPartCount > 1 && kind === 'number')) {
        return finish('ambiguous_json', messages.length, finals.length);
    }
    return finish('filtered', messages.length, finals.length, text);
}
