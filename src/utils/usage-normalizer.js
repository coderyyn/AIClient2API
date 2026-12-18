// Request-local metering survives client frame filtering and iterator cancellation.
// A Symbol keeps this internal state out of serialized upstream request bodies.
export const STREAM_USAGE_STATE = Symbol('streamUsageState');

// Wire counters are cumulative. A bad field invalidates its entire event,
// including any lossy conversion of that event. Keep observation state local
// until mergeAttemptUsage publishes an explicit flag for the runtime bridge.
const observation = Symbol('usageObservation');
function observed(usage, known) {
    if (known !== undefined) Object.defineProperty(usage, observation, { value: known });
    return usage;
}

export function usageKnown(usage) {
    return usage?.[observation];
}

export function emptyUsage() {
    return { promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 };
}

function readSnapshot(candidate) {
    if (!candidate || typeof candidate !== 'object') return undefined;
    const u = candidate.usage ?? candidate.message?.usage ?? candidate.usageMetadata ?? candidate.response?.usage ?? candidate;
    if (typeof u !== 'object' || Array.isArray(u)) return null;
    const groups = [
        [u.promptTokens, u.prompt_tokens, u.input_tokens, u.promptTokenCount, u.inputTokenCount],
        [u.completionTokens, u.completion_tokens, u.output_tokens, u.candidatesTokenCount, u.outputTokenCount],
        [u.cachedTokens, u.cached_tokens, u.prompt_tokens_details?.cached_tokens,
            u.input_tokens_details?.cached_tokens, u.cache_read_input_tokens, u.cachedContentTokenCount],
        [u.reasoningTokens, u.reasoning_tokens, u.completion_tokens_details?.reasoning_tokens,
            u.output_tokens_details?.reasoning_tokens, u.thoughtsTokenCount],
        [u.totalTokens, u.total_tokens, u.totalTokenCount]
    ];
    const counters = groups.map(values => values.find(n => n != null));
    if (groups.some((values, i) => values.some(n => n != null &&
        (!Number.isSafeInteger(n) || n < 0 || n !== counters[i])))) return null;
    const [prompt, output, cached, reasoning, total] = counters;
    for (const details of [u.input_tokens_details, u.output_tokens_details, u.prompt_tokens_details, u.completion_tokens_details]) {
        if (details != null && (typeof details !== 'object' || Array.isArray(details))) return null;
    }
    if (counters.every(n => n == null)) return u === candidate ? undefined : null;
    const sum = (prompt ?? 0) + (output ?? 0);
    if (!Number.isSafeInteger(sum)) return null;
    // Claude reports cache reads separately. Gemini may include thoughts and
    // tool use in the total. Do not re-interpret already normalized records.
    const openai = 'prompt_tokens' in u || 'completion_tokens' in u ||
        'input_tokens_details' in u || 'output_tokens_details' in u ||
        ('input_tokens' in u && !('cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u));
    // Legacy Chat providers report reasoning separately from visible completion.
    // Responses output_tokens, in contrast, includes reasoning.
    if (openai && ((cached ?? 0) > (prompt ?? 0) ||
        (('output_tokens' in u || 'output_tokens_details' in u) && (reasoning ?? 0) > (output ?? 0)) ||
        (total != null && (total < sum || (prompt != null && output != null && total !== sum))))) return null;
    if (('cachedContentTokenCount' in u && (cached ?? 0) > (prompt ?? 0)) ||
        ('totalTokenCount' in u && total != null && total < sum)) return null;

    return { promptTokens: prompt ?? 0, completionTokens: output ?? 0, cachedTokens: cached ?? 0,
        reasoningTokens: reasoning ?? 0, totalTokens: total ?? sum };
}

export function normalizeUsageCandidate(candidate) {
    if (Array.isArray(candidate)) return null;
    return readSnapshot(candidate) ?? null;
}

export function mergeUsage(base = emptyUsage(), next = null) {
    const normalized = normalizeUsageCandidate(next);
    if (!normalized) return base;
    const previous = normalizeUsageCandidate(base) ?? emptyUsage();
    const promptTokens = Math.max(previous.promptTokens, normalized.promptTokens);
    const completionTokens = Math.max(previous.completionTokens, normalized.completionTokens);
    if (!Number.isSafeInteger(promptTokens + completionTokens)) return base;
    return {
        promptTokens, completionTokens,
        cachedTokens: Math.max(previous.cachedTokens, normalized.cachedTokens),
        reasoningTokens: Math.max(previous.reasoningTokens, normalized.reasoningTokens),
        totalTokens: Math.max(previous.totalTokens, normalized.totalTokens, promptTokens + completionTokens)
    };
}

export function extractUsage(...candidates) {
    for (const candidate of candidates) {
        if (Array.isArray(candidate)) {
            let merged = emptyUsage(), known;
            for (const frame of candidate) {
                const item = extractUsage(frame);
                if (usageKnown(item)) merged = mergeUsage(merged, item);
                if (usageKnown(item) || known === undefined) known = usageKnown(item);
            }
            if (known !== undefined) return observed(merged, known);
            continue;
        }
        const snapshot = readSnapshot(candidate);
        if (snapshot !== undefined) return observed(snapshot ?? emptyUsage(), snapshot !== null);
        // A converted message_start may contain a synthetic zero snapshot.
        // Only the native Responses event can establish its metering state.
        if (Array.isArray(candidate?.candidates) || candidate?.type?.startsWith?.('response.') || candidate?.response?.usage === null ||
            candidate?.usage === null) return emptyUsage();
    }
    return emptyUsage();
}


// Snapshots are cumulative within one attempt. Billing uses the successful
// attempt, or the last attempt when all failed, regardless of hook arrival order
// (recursive retries finish before their parent's finally block).
export function mergeAttemptUsage(state = {}, usage, attempt = null) {
    if (attempt?.status === 'not_sent') return { ...state, usageAttempts: state.usageAttempts || [] };
    const known = attempt?.usageKnown === false || usageKnown(usage) === false
        ? false : usageKnown(usage) ?? attempt?.usageKnown ?? false;
    if (!attempt?.attemptId) return {
        ...state, usage: mergeUsage(state.usage, known === false ? null : usage),
        usageKnown: state.usageKnown === true ? true : known ?? state.usageKnown
    };
    const attempts = [...(state.usageAttempts || [])];
    const index = attempts.findIndex(item => item.attemptId === attempt.attemptId);
    const previous = index < 0 ? {} : attempts[index];
    if (previous.status && previous.status !== 'started' && previous.status !== attempt.status) return state;
    const confirmed = previous.usageKnown === true ? true : known ?? previous.usageKnown;
    const entry = {
        attemptId: attempt.attemptId,
        sequence: attempt.sequence,
        status: attempt.status,
        ...(typeof attempt.isStream === 'boolean' ? {isStream:attempt.isStream} : {}),
        providerUuid: attempt.providerUuid,
        providerName: attempt.providerName,
        accountIdentity: attempt.accountIdentity,
        accountEmail: attempt.accountEmail,
        model: attempt.model,
        toProvider: attempt.toProvider,
        fromProvider: attempt.fromProvider,
        ...(confirmed === false
            ? (attempt.isStream ? { usage: emptyUsage() } : {})
            : { usage: mergeUsage(previous.usage, known === false ? null : usage) }),
        ...(confirmed !== undefined ? { usageKnown: confirmed } : {})
    };
    if (index < 0) attempts.push(entry);
    else attempts[index] = entry;
    attempts.sort((a, b) => a.sequence - b.sequence);
    const selected = attempts.findLast(item => item.status === 'success') || attempts.at(-1);
    return { ...state, usageAttempts: attempts, selectedUsageAttempt: selected, usage: selected.usage, usageKnown: selected.usageKnown };
}

export function billedAttemptMetadata(state = {}) {
    const attempt = state.selectedUsageAttempt;
    if (!attempt) return {};
    // attempt.model is the tracking model. Credential overrides/remaps have a
    // separate pricing model resolved by the content-generated hook context.
    const { toProvider, providerUuid, providerName, accountIdentity, accountEmail } = attempt;
    return { toProvider, providerUuid, providerName, accountIdentity, accountEmail };
}

// The bridge's flattened counters can describe Gemini or Claude too.
// Only decode this shape at trusted runtime hook entry points.
export function fromWireUsage(wire, known) {
    // Zero-filled transport counters are not evidence of an observation.
    if (known === false) return observed(emptyUsage(), false);
    if (wire?.prompt_tokens == null) return extractUsage(wire);
    return extractUsage({ promptTokens: wire.prompt_tokens, completionTokens: wire.completion_tokens,
        cachedTokens: wire.cached_tokens, reasoningTokens: wire.reasoning_tokens, totalTokens: wire.total_tokens });
}

export function toWireUsage(usage = {}) {
    const normalized = normalizeUsageCandidate(usage) || emptyUsage();
    return {
        prompt_tokens: normalized.promptTokens,
        completion_tokens: normalized.completionTokens,
        total_tokens: normalized.totalTokens,
        cached_tokens: normalized.cachedTokens,
        reasoning_tokens: normalized.reasoningTokens
    };
}
