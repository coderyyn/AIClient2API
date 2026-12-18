import { StringDecoder } from 'node:string_decoder';

// Original output_index values for locally reconstructed arrays only.
// Not serialized to clients, audit records or subsequent requests.
export const CODEX_OUTPUT_INDICES = Symbol('codex.outputIndices');

// Codex also sends standalone JSON lines without blank event separators.
// Dispatch a complete object promptly, but never promote a nested object
// on a continuation line to an independent event.
export function createCodexFrames({ maxBytes = 64 * 1024 * 1024, dataOnly = false } = {}) {
    let line = [], parts = [], bare = [], bytes = 0, depth = 0, quoted = false, escaped = false, skipLF = false;
    const reset = () => {
        parts = [];
        bare = [];
        depth = bytes = 0;
        quoted = escaped = false;
    };
    function append(fragment) {
        bytes += Buffer.byteLength(fragment);
        if (bytes > maxBytes) throw Object.assign(new Error('Codex SSE event exceeds limit'),
            { status: 502, codexFrameUnsafe: true, skipRetry: true, shouldSwitchCredential: false });
        if (fragment) line.push(fragment);
    }
    function* finishPending(tail = false) {
        if (!parts.length) return;
        // Standard SSE only includes data fields. A legacy bridge instead
        // prefixes the first line alone. Never mix its bare continuations
        // into a frame containing multiple data lines.
        if (parts.length === 1 && bare.length) {
            let event;
            try { event = JSON.parse([parts[0], ...bare].join('\n')); } catch { /* malformed */ }
            if (event && typeof event === 'object' && !Array.isArray(event)) {
                yield { event, multiline: true, tail };
                return;
            }
        }
        yield { malformed: true };
        // A broken prefix without a blank separator must not hide a following
        // standalone failure. Never recover nested successes or tool calls.
        for (const part of parts.slice(1)) {
            if (!part.startsWith('{') || !part.endsWith('}')) continue;
            let event;
            try { event = JSON.parse(part); } catch { continue; }
            if (event.type === 'response.failed' || event.type === 'error') {
                yield { event, multiline: true };
                break;
            }
        }
    }
    function* finishLine(tail = false) {
        const raw = line.join('').trim();
        line = [];
        if (!raw || raw === '[DONE]') {
            yield* finishPending(tail);
            reset();
            if (raw) yield { done: true };
            return;
        }
        const prefixed = raw.startsWith('data:');
        if (!prefixed) {
            if (parts.length) {
                // Retain only plausible bare JSON tokens for the legacy
                // fallback. Extension fields never enter the SSE data buffer.
                if (parts.length === 1 && /^(?:[{}[\]",]|(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=$|[\s,}\]]))/.test(raw)) bare.push(raw);
                return;
            }
            if (dataOnly || /^(?:(?:event|id|retry|data)(?:$|:)|:)/.test(raw)) { reset(); return; }
        }
        const data = prefixed ? raw.slice(5).trim() : raw;
        if (!data) return;
        if (data === '[DONE]') {
            yield* finishPending(tail);
            reset();
            yield { done: true };
            return;
        }
        if (!parts.length) {
            // Fast path for single-line payloads, including large images.
            let event;
            try { event = JSON.parse(data); } catch { /* possibly multiline */ }
            if (event && typeof event === 'object' && !Array.isArray(event)) {
                reset();
                yield { event, tail };
                return;
            }
            if (!data.startsWith('{')) {
                reset();
                yield { malformed: true };
                return;
            }
        }
        bare = [];
        parts.push(data);
        for (const char of data) {
            if (escaped) escaped = false;
            else if (quoted && char === '\\') escaped = true;
            else if (char === '"') quoted = !quoted;
            else if (!quoted && (char === '{' || char === '[')) depth++;
            else if (!quoted && (char === '}' || char === ']')) depth--;
        }
        // A literal newline inside a JSON string is never valid.
        if (depth > 0 && !quoted) return;
        const text = parts.join('\n');
        reset();
        let event;
        try { event = JSON.parse(text); } catch { yield { malformed: true }; return; }
        yield { event, multiline: true, tail };
    }
    function* push(text, eof = false) {
        let start = 0;
        for (const match of text.matchAll(/[\r\n]/g)) {
            const end = match.index;
            if (!(skipLF && end === start && match[0] === '\n')) {
                append(text.slice(start, end));
                yield* finishLine();
            }
            skipLF = match[0] === '\r';
            start = end + 1;
        }
        if (start < text.length) {
            skipLF = false;
            append(text.slice(start));
        }
        if (eof) {
            if (line.length) yield* finishLine(true);
            yield* finishPending(true);
            reset();
        }
    }
    return { push, get pending() { return !!(line.length || parts.length); } };
}

export async function* readCodexFrames(stream, options) {
    const decoder = new StringDecoder('utf8');
    const frames = createCodexFrames(options);
    for await (const chunk of stream) {
        yield* frames.push(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    }
    yield* frames.push(decoder.end(), true);
}
