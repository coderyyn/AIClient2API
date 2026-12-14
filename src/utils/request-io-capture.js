import { createHash } from 'node:crypto';
import requestContext from './context.js';

const BLOCK = 64 * 1024;
const WORKER_BUDGET = 32 * 1024 * 1024;
let buffered = 0;
const secret = /^(?:.*_)?(?:authorization|cookies?|password|passwd|secret|token|api_?key|private_?key|headers?)$/i;

function scrubText(value) {
    const dataUrl = /^data:([^;,]+)[;,]/i.exec(value);
    // URI values must keep their exact octets on the server for signed URL comparison.
    // The admin endpoint masks query strings before serializing a response.
    if (/^https?:\/\/[^\s]+$/i.test(value)) {
        // Keep differences in credential-bearing URLs distinguishable without persisting credentials.
        const fingerprint = (text) => '[redacted-' + createHash('sha256').update(text).digest('hex') + ']';
        return value
            .replace(/^(https?:\/\/)([^/?#@]+)@/i, (_, prefix, userInfo) => prefix + fingerprint(userInfo) + '@')
            .replace(
                /([?&](?:api_?key|access_token|refresh_token|password)=)([^&#]*)/gi,
                (_, prefix, credential) => prefix + fingerprint(credential),
            );
    }
    if (dataUrl || (value.length >= 16384 && /^[a-z0-9+/=_-]+$/i.test(value))) {
        return {
            type: dataUrl?.[1] || 'base64',
            bytes: Buffer.byteLength(value),
            sha256: createHash('sha256').update(value).digest('hex'),
        };
    }
    return value
        .replace(
            /data:([\w.+/-]+);base64,([\w+/=-]+)/gi,
            (whole, type) =>
                '[attachment ' +
                type +
                ' bytes=' +
                Buffer.byteLength(whole) +
                ' sha256=' +
                createHash('sha256').update(whole).digest('hex') +
                ']',
        )
        .replace(/\bBearer\s+[\w.\-+/=]+/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:maki_|sk-)[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
}

function scrub(key, value) {
    if (secret.test(key.replace(/([a-z])([A-Z])/g, '$1_$2').replace(/-/g, '_'))) return '[REDACTED]';
    if (typeof value !== 'string') return value;
    if (
        /^(?:b64_json|partial_image_b64|file_data|bytesBase64Encoded)$/i.test(key) ||
        (key === 'data' && (this?.type === 'base64' || this?.mimeType || this?.media_type))
    ) {
        return {
            type: this?.mimeType || this?.media_type || 'base64',
            bytes: Buffer.byteLength(value),
            sha256: createHash('sha256').update(value).digest('hex'),
        };
    }
    return scrubText(value);
}

function structured(value) {
    return JSON.stringify(value, scrub);
}

// Encode large strings incrementally so one over-limit image request cannot create
// several full-size JSON strings before the per-request capture limit takes effect.
function* jsonTokens(value, redact, ancestors = new Set(), parent = null, key = '') {
    if (redact) value = scrub.call(parent, key, value);
    if (typeof value === 'string') {
        yield '"';
        for (let offset = 0; offset < value.length;) {
            let end = Math.min(value.length, offset + BLOCK / 4);
            if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
            yield JSON.stringify(value.slice(offset, end)).slice(1, -1);
            offset = end;
        }
        yield '"';
        return;
    }
    if (value === null || typeof value !== 'object') {
        yield JSON.stringify(value) ?? 'null';
        return;
    }
    if (ancestors.has(value) || ancestors.size > 256) throw new TypeError('unsupported capture shape');
    ancestors.add(value);
    const array = Array.isArray(value);
    yield array ? '[' : '{';
    let count = 0;
    for (const [k, item] of Object.entries(value)) {
        if (!array && (item === undefined || typeof item === 'function' || typeof item === 'symbol')) continue;
        if (count++) yield ',';
        if (!array) {
            yield JSON.stringify(k);
            yield ':';
        }
        yield* jsonTokens(item, redact, ancestors, value, k);
    }
    yield array ? ']' : '}';
    ancestors.delete(value);
}

function snapshot(value, originalBytes, limit) {
    if (originalBytes === undefined) {
        originalBytes = 0;
        for (const token of jsonTokens(value, false)) originalBytes += Buffer.byteLength(token);
    }
    const chunks = [];
    let savedBytes = 0,
        clipped = false;
    for (const token of jsonTokens(value, true)) {
        const bytes = Buffer.byteLength(token);
        if (savedBytes + bytes > limit) {
            const prefix = boundedPart(token, bytes, limit - savedBytes);
            chunks.push(prefix.body);
            savedBytes += prefix.savedBytes;
            clipped = true;
            break;
        }
        chunks.push(token);
        savedBytes += bytes;
    }
    const text = chunks.join('');
    return {
        body: clipped ? text : JSON.parse(text),
        originalBytes,
        savedBytes,
        ...(clipped ? { reason: 'size_limit' } : {}),
    };
}

function safeWireBody(text, truncated, onMalformed) {
    const trimmed = text.trimStart();
    if (/^[{[]/.test(trimmed)) {
        try {
            return JSON.parse(structured(JSON.parse(text)));
        } catch {
            const lines = text.split(/\r?\n/);
            if (truncated) lines.pop();
            if (lines.length < 2) return null;
            try {
                return lines
                    .filter((line) => line.trim())
                    .map((line) => structured(JSON.parse(line)))
                    .join('\n');
            } catch {
                return null;
            }
        }
    }
    if (/^(?:data:|event:|id:|retry:|:)/m.test(trimmed)) {
        const lines = text.split(/\r?\n/);
        if (truncated) lines.pop();
        return lines
            .map((line) => {
                if (!line.startsWith('data:')) return line.startsWith(':') ? ':' : scrubText(line);
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') return line;
                try {
                    return 'data: ' + structured(JSON.parse(data));
                } catch {
                    onMalformed();
                    return 'data: [无法脱敏的事件]';
                }
            })
            .join('\n');
    }
    return truncated || /[\u0000-\u0008\u000e-\u001f\ufffd]/.test(text) ? null : scrubText(text);
}

function boundedPart(body, originalBytes, limit, reason) {
    const serialized = typeof body === 'string' ? body : JSON.stringify(body);
    let bytes = body === null ? 0 : Buffer.byteLength(serialized);
    if (bytes > limit) {
        reason ||= 'size_limit';
        const bytesToKeep = Buffer.from(serialized.slice(0, limit), 'utf8').subarray(0, limit);
        const decoder = new TextDecoder('utf-8');
        body = decoder.decode(bytesToKeep, { stream: true });
        bytes = Buffer.byteLength(body);
    }
    return { body, originalBytes, savedBytes: bytes, ...(reason ? { reason } : {}) };
}

class CaptureBody {
    constructor(owner, kind) {
        this.owner = owner;
        this.kind = kind;
        this.total = 0;
        this.used = 0;
        this.blocks = [];
    }
    workerAvailable() {
        return Math.max(0, WORKER_BUDGET - buffered - (this.owner.store.pendingBytes || 0));
    }
    available() {
        const { max, used } = this.owner;
        // Keep room for a client-visible error and the last upstream rejection.
        const reserve = this.kind === 'clientOutput' ? 0 : this.kind === 'upstreamOutput' ? max / 8 : max / 4;
        return Math.max(0, Math.min(this.workerAvailable(), max - used - Math.ceil(reserve)));
    }
    setContentType(header) {
        const type = String(header || '')
            .split(';')[0]
            .toLowerCase();
        if (
            !this.digest &&
            (type.startsWith('image/') ||
                type.startsWith('audio/') ||
                type.startsWith('video/') ||
                ['application/octet-stream', 'application/pdf', 'application/vnd.amazon.eventstream'].includes(type))
        ) {
            this.type = type;
            this.digest = createHash('sha256');
        }
    }
    account(n) {
        this.used += n;
        this.owner.used += n;
        buffered += n;
    }
    append(chunk, encoding) {
        if (chunk == null || typeof chunk === 'function' || this.owner.done) return;
        try {
            const isText = typeof chunk === 'string';
            const codec = typeof encoding === 'string' ? encoding : 'utf8';
            const length = isText ? Buffer.byteLength(chunk, codec) : chunk.byteLength;
            this.total += length;
            if (!this.digest && !this.used && !isText && chunk.includes?.(0))
                this.setContentType('application/octet-stream');
            if (this.digest) {
                this.digest.update(chunk, codec);
                return;
            }
            const keep = Math.min(length, this.available());
            if (keep < length)
                this.reason ||= this.workerAvailable() === this.available() ? 'queue_full' : 'size_limit';
            if (!keep) return;
            const data = isText
                ? Buffer.from(chunk.slice(0, keep), codec)
                : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            for (let offset = 0; offset < Math.min(keep, data.length);) {
                let block = this.blocks.at(-1);
                if (!block || block.used === block.data.length) {
                    block = {
                        data: Buffer.allocUnsafe(Math.min(BLOCK, Math.max(1024, keep - offset), this.available())),
                        used: 0,
                    };
                    this.blocks.push(block);
                }
                const count = Math.min(keep - offset, data.length - offset, block.data.length - block.used);
                data.copy(block.data, block.used, offset, offset + count);
                block.used += count;
                offset += count;
                this.account(count);
            }
        } catch {
            this.reason ||= 'capture_error';
        }
    }
    object(value, originalBytes) {
        try {
            this.part = snapshot(value, originalBytes, this.available());
            if (this.part.reason && this.available() === this.workerAvailable()) this.part.reason = 'queue_full';
            this.account(this.part.savedBytes);
        } catch {
            this.reason = 'capture_error';
        }
    }
    result(reason) {
        if (this.part) return this.part;
        if (this.digest) {
            const part = boundedPart(
                { type: this.type, bytes: this.total, sha256: this.digest.digest('hex') },
                this.total,
                this.available(),
                reason,
            );
            this.account(part.savedBytes);
            return part;
        }
        const text = Buffer.concat(
            this.blocks.map((b) => b.data.subarray(0, b.used)),
            this.used,
        ).toString('utf8');
        const body =
            this.total === 0 && reason
                ? null
                : safeWireBody(text, this.used < this.total, () => {
                      this.reason ||= 'invalid_or_incomplete_body';
                  });
        return boundedPart(
            body,
            this.total,
            this.used,
            this.reason || reason || (body === null && text ? 'invalid_or_incomplete_body' : null),
        );
    }
}

// Wrap only the read method and flowing-mode data emissions. Attaching a data listener
// would start a paused upstream stream before its business consumer is ready.
function observeStream(stream, part) {
    let insideRead = false;
    const read = stream.read,
        emit = stream.emit;
    stream.read = function (...args) {
        insideRead = true;
        try {
            const chunk = read.apply(this, args);
            part.append(chunk);
            return chunk;
        } finally {
            insideRead = false;
        }
    };
    stream.emit = function (event, ...args) {
        if (event === 'data' && !insideRead) part.append(args[0]);
        if (event === 'end') part.ended = true;
        return emit.call(this, event, ...args);
    };
    part.stream = true;
}

export function attachCapture(res, { store, handle }) {
    const owner = { max: handle.maxBytes, store, used: 0, done: false };
    const input = new CaptureBody(owner, 'clientInput'),
        output = new CaptureBody(owner, 'clientOutput');
    const attempts = [];
    let model,
        readInput = false,
        completion;
    for (const method of ['write', 'end']) {
        const original = res[method];
        if (typeof original !== 'function') continue;
        res[method] = function (chunk, encoding, ...rest) {
            output.setContentType(res.getHeader?.('content-type'));
            output.append(chunk, encoding);
            return original.apply(this, arguments);
        };
    }
    return {
        input(value, wireBytes) {
            if (readInput || owner.done) return;
            readInput = true;
            model = typeof value?.model === 'string' ? value.model : null;
            input.object(value, wireBytes);
        },
        invalidInput(wireBytes, reason) {
            if (!readInput) {
                input.total = wireBytes;
                input.reason = reason;
            }
        },
        attempt(config) {
            const record = {
                attempt: attempts.length + 1,
                method: String(config.method || 'POST').toUpperCase(),
                url: String(config.headers?.['X-Target-Url'] || config.url || '')
                    .split('?')[0]
                    .replace(/\/\/[^/@]+@/, '//'),
                httpStatus: null,
                input: new CaptureBody(owner, 'upstreamInput'),
                output: new CaptureBody(owner, 'upstreamOutput'),
            };
            attempts.push(record);
            const body = config.data ?? config.body;
            if (Buffer.isBuffer(body)) {
                record.input.setContentType('application/octet-stream');
                record.input.append(body);
            } else if (typeof body === 'string') record.input.append(body);
            else if (!config.frames) record.input.object(body ?? null);
            return record;
        },
        finish({ httpStatus, completed, expectedAttempts = 0 }) {
            if (owner.done) return completion;
            owner.done = true;
            try {
                const clientInput = input.result(readInput ? null : 'input_not_read');
                const clientOutput = output.result(completed ? null : 'client_disconnected');
                const parts = {
                    clientInput,
                    clientOutput,
                    attempts: attempts.map((a) => ({
                        ...a,
                        input: a.input.result(),
                        output: a.output.result(
                            a.output.stream && !a.output.ended ? 'stream_incomplete' : a.output.reason,
                        ),
                    })),
                };
                const directions = [clientInput, clientOutput, ...parts.attempts.flatMap((a) => [a.input, a.output])];
                const reasons = directions.map((p) => p.reason).filter(Boolean);
                if (expectedAttempts > attempts.length) reasons.push('upstream_attempt_unobserved');
                const state = reasons.length
                    ? directions.some((p) => p.savedBytes)
                        ? 'partial'
                        : 'failed'
                    : 'complete';
                completion = Promise.resolve(
                    store.finish(handle, {
                        httpStatus,
                        model,
                        state,
                        reason: [...new Set(reasons)].join(',') || null,
                        parts,
                    }),
                );
            } finally {
                buffered -= owner.used;
                for (const p of [input, output, ...attempts.flatMap((a) => [a.input, a.output])]) {
                    p.blocks = [];
                    p.part = null;
                }
            }
            return completion;
        },
    };
}

const nativeSendGuards = new WeakMap();
export function bindCapturedRequestGuard(config, guard) {
    nativeSendGuards.set(config, guard);
}
export async function sendCapturedRequest(client, config) {
    const capture = requestContext.get('ioCapture');
    if (!capture) {
        nativeSendGuards.get(config)?.();
        return client.request(config);
    }
    const attempt = capture.attempt(config);
    function observe(response) {
        if (!response) {
            attempt.output.reason = 'upstream_no_response';
            return;
        }
        try {
            attempt.httpStatus = Number(response.status) || null;
            attempt.output.setContentType(
                response.headers?.['content-type'] || response.headers?.get?.('content-type'),
            );
            if (typeof response.data?.read === 'function') observeStream(response.data, attempt.output);
            else if (typeof response.data === 'string' || Buffer.isBuffer(response.data))
                attempt.output.append(response.data);
            else attempt.output.object(response.data ?? null);
        } catch {
            attempt.output.reason = 'capture_error';
        }
    }
    try {
        nativeSendGuards.get(config)?.();
        const response = await client.request(config);
        observe(response);
        return response;
    } catch (error) {
        observe(error.response);
        throw error;
    }
}
