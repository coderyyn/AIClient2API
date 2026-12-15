import { StringDecoder } from 'node:string_decoder';

const geminiTokenCounts = new Set(['promptTokenCount', 'candidatesTokenCount', 'totalTokenCount',
    'cachedContentTokenCount', 'thoughtsTokenCount', 'toolUsePromptTokenCount']);
function isGeminiUsageTail(event) {
    const usage = event.usageMetadata;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage) || Object.keys(event).length !== 1) return false;
    const entries = Object.entries(usage);
    return entries.length > 0 && entries.every(([name, count]) =>
        geminiTokenCounts.has(name) && Number.isSafeInteger(count) && count >= 0);
}

// Observe only bounded SSE frames, retain flags, and never persist frame data.
// An HTTP finish or [DONE] alone is not evidence of business completion.
export function observeStreamDelivery(res, { maxFrameBytes = 64 * 1024, maxChoices = 64 } = {}) {
    let stream = false;
    let frame = '';
    let frameBytes = 0;
    let discarding = false;
    let boundaryTail = '';
    let invalid = false;
    let terminal = null;
    let stopped = false;
    let contentTruncated = false;
    const choices = new Map();
    const candidates = new Map();
    const decoder = new StringDecoder('utf8');
    const noteType = value => { if (typeof value === 'string' && /(?:^|;)\s*text\/event-stream(?:;|$)/i.test(value)) stream = true; };
    const setHeader = res.setHeader;
    const safely = fn => { try { fn(); } catch { invalid = true; frame = ''; frameBytes = 0; } };
    if (setHeader) res.setHeader = function(name, value) { safely(() => { if (String(name).toLowerCase() === 'content-type') noteType(value); }); return setHeader.call(this, name, value); };
    const writeHead = res.writeHead;
    if (writeHead) res.writeHead = function(status, ...args) {
        safely(() => {
        const headers = args.find(value => value && typeof value === 'object');
        if (Array.isArray(headers)) { for (let i = 0; i < headers.length; i += 2) if (String(headers[i]).toLowerCase() === 'content-type') noteType(headers[i + 1]); }
        else for (const [name, value] of Object.entries(headers || {})) if (name.toLowerCase() === 'content-type') noteType(value);
        });
        return writeHead.call(this, status, ...args);
    };
    const consumeFrame = value => {
        const data = value.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) return;
        if (data === '[DONE]') { stopped = true; return; }
        let event;
        try { event = JSON.parse(data); } catch { invalid = true; return; }
        if (!event || typeof event !== 'object') { invalid = true; return; }
        if (event.error || ['error', 'response.failed', 'response.error'].includes(event.type)
            || event.response?.error || event.response?.status === 'failed') { terminal = 'failed'; return; }
        if (terminal === 'failed') return;
        if (stopped) { invalid = true; return; }
        if (event.type === 'response.incomplete' || event.response?.status === 'incomplete') { terminal = 'incomplete'; return; }
        if (terminal === 'incomplete') return;
        if (event.type === 'message_delta' && event.delta?.stop_reason === 'max_tokens') contentTruncated = true;
        if (event.type === 'response.completed' && event.response?.status === 'completed') terminal = 'completed';
        if (event.type === 'message_stop') terminal = 'completed';
        if (Array.isArray(event.choices)) {
            for (const choice of event.choices) {
                if (!choice || !Number.isInteger(choice.index) || choice.index < 0 || choice.index >= maxChoices) { invalid = true; continue; }
                if (choices.get(choice.index) === true && (Object.keys(choice.delta || {}).length || choice.text)) invalid = true;
                if (!choices.has(choice.index)) choices.set(choice.index, false);
                if (choice.finish_reason != null) {
                    if (['stop', 'length', 'tool_calls', 'function_call'].includes(choice.finish_reason)) choices.set(choice.index, true);
                    else terminal = 'failed';
                    if (choice.finish_reason === 'length') contentTruncated = true;
                }
            }
            if (terminal !== 'failed' && choices.size) terminal = [...choices.values()].every(Boolean) ? 'completed' : null;
        }
        if (Array.isArray(event.candidates) && event.candidates.length) {
            if (event.candidates.length > maxChoices) invalid = true;
            const frameIndexes = new Set();
            for (let position = 0; position < Math.min(event.candidates.length, maxChoices); position++) {
                const candidate = event.candidates[position];
                if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) { invalid = true; continue; }
                // Preserve index-omitting legacy envelopes using their array
                // positions. Explicit indexes remain stable across reordering.
                const index = Object.hasOwn(candidate, 'index') ? candidate.index : position;
                if (!Number.isInteger(index) || index < 0 || index >= maxChoices || frameIndexes.has(index)) { invalid = true; continue; }
                frameIndexes.add(index);
                if (!candidates.has(index)) candidates.set(index, false);
                if (candidates.get(index) && candidate.content?.parts?.length) invalid = true;
                if (candidate.finishReason === 'MAX_TOKENS') contentTruncated = true;
                if (['STOP', 'MAX_TOKENS'].includes(candidate.finishReason)) candidates.set(index, true);
                else if (Object.hasOwn(candidate, 'finishReason') && typeof candidate.finishReason !== 'string') invalid = true;
                else if (candidate.finishReason) terminal = 'failed';
            }
            // A one-candidate terminal frame cannot finish another candidate
            // observed earlier. Usage-only frames leave this state intact.
            if (terminal !== 'failed' && candidates.size) terminal = [...candidates.values()].every(Boolean) ? 'completed' : null;
        }
        // A pure Gemini usage tail can preserve an established outcome, never create one.
        if (terminal === 'completed' && candidates.size && isGeminiUsageTail(event)) return;
        // After a terminal only known usage-only chat chunks are harmless.
        // Unknown following envelopes must not inherit a previous success.
        if (terminal === 'completed' && !['response.completed', 'message_stop'].includes(event.type)
            && !Array.isArray(event.choices) && !Array.isArray(event.candidates)) invalid = true;
    };
    const consume = chunk => {
        noteType(res.getHeader?.('content-type'));
        if (!stream || chunk == null || typeof chunk === 'function') return;
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? chunk : null;
        if (!bytes) { invalid = true; return; }
        // Decode in small slices so even a very large write cannot grow the
        // frame buffer without bound. Oversize frames are skipped until blank.
        for (let offset = 0; offset < bytes.length; offset += 4096) {
            const text = decoder.write(bytes.subarray(offset, offset + 4096));
            for (const part of text.split(/(?<=\n)/)) {
                frameBytes += Buffer.byteLength(part);
                if (frameBytes > maxFrameBytes) { discarding = true; invalid = true; frame = ''; }
                if (!discarding) frame += part;
                boundaryTail = (boundaryTail + part).slice(-4);
                if (/\r?\n\r?\n$/.test(boundaryTail)) {
                    if (!discarding) consumeFrame(frame);
                    frame = ''; frameBytes = 0; discarding = false; boundaryTail = '';
                }
            }
        }
    };
    const write = res.write;
    if (write) res.write = function(chunk, ...args) { safely(() => consume(chunk)); return write.call(this, chunk, ...args); };
    const end = res.end;
    if (end) res.end = function(chunk, ...args) { safely(() => consume(chunk)); return end.call(this, chunk, ...args); };
    return {
        snapshot() {
            safely(() => noteType(res.getHeader?.('content-type')));
            const pendingCandidate = candidates.size > 0 && [...candidates.values()].some(finished => !finished);
            const streamTerminal = terminal === 'failed' ? 'failed' : invalid || discarding || frame.trim() ? 'unknown'
                : pendingCandidate ? 'incomplete'
                : terminal || (stream && (frame.trim() || discarding) ? 'incomplete' : stream ? 'incomplete' : 'unknown');
            return { streamObserved: stream, streamTerminal, streamTerminalObserved: terminal !== null && !pendingCandidate,
                streamObservationComplete: stream && !invalid && !discarding && !frame.trim(), contentTruncated };
        }
    };
}
