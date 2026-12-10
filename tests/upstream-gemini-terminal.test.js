import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(options => options), getRequiredProxyConfigForProvider: jest.fn(() => null),
    isTLSSidecarEnabledForProvider: jest.fn(() => false)
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ handleGeminiAntigravityOAuth: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: jest.fn(() => null) }));
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.js';
import { GeminiConverter } from '../src/converters/strategies/GeminiConverter.js';
import { handleStreamRequest } from '../src/utils/common.js';
import logger from '../src/utils/logger.js';
import '../src/converters/register-converters.js';

function service(frames) {
    const service = Object.create(AntigravityApiService.prototype);
    service.isInitialized = true;
    service.config = { ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS: 1000 };
    service.availableModels = ['gemini-3-flash'];
    service.authClient = { credentials: { expiry_date: Date.now() + 60000 } };
    service.prepareRequestMetadata = jest.fn();
    service.buildAntigravityPayload = jest.fn(() => ({}));
    service.streamApi = async function* () {
        for (const frame of frames) {
            if (frame instanceof Error) throw frame;
            yield frame;
        }
    };
    return service;
}
function transportService(frames) {
    const svc = service([]);
    svc.streamApi = async function* () {
        const source = Readable.from((async function* () {
            for (const frame of frames) {
                // Let readline deliver complete frames before the source fails.
                await new Promise(resolve => setImmediate(resolve));
                if (frame instanceof Error) throw frame;
                yield `data:${JSON.stringify(frame)}\n\n`;
            }
        })());
        yield* this.parseSSEStream(source);
    };
    return svc;
}
async function run(frames, provider = 'gemini-antigravity') {
    const res = new EventEmitter();
    res.body = '';
    res.headersSent = false;
    res.writableEnded = false;
    res.writeHead = jest.fn(function(status) {
        if (this.headersSent) throw new Error('double-write header');
        this.statusCode = status; this.headersSent = true;
    });
    res.write = function(chunk) { this.body += String(chunk); return true; };
    res.end = function(chunk = '') { this.body += String(chunk); this.writableEnded = true; };
    await handleStreamRequest(res, Array.isArray(frames) ? service(frames) : frames, 'gemini-3-flash', {}, 'openai', provider, 'none', null, null, null, null, { CONFIG: {}, maxRetries: 0 });
    return res;
}
const text = (value, finishReason) => ({ candidates: [{ content: { parts: [{ text: value }] }, ...(finishReason ? { finishReason } : {}) }] });
test('Gemini CLI intermediate unspecified frame continues through STOP', async () => {
    const cli = { async *generateContentStream() {
        yield text('cli intermediate', 'FINISH_REASON_UNSPECIFIED');
        yield text('cli complete', 'STOP');
    } };
    const res = await run(cli, 'gemini-cli-oauth');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('cli intermediate');
    expect(res.body).toContain('cli complete');
    expect(res.body).toContain('[DONE]');
    expect(res.body).not.toContain('"error"');
});
test.each(['SAFETY', 'OTHER', 'MALFORMED_FUNCTION_CALL', 'MALFORMED_RESPONSE', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE'])('abnormal Gemini terminal %s cannot report success', async finishReason => {
    const res = await run([{ candidates: [{ finishReason }] }]);
    expect(res.body).toContain('error');
    expect(res.body).not.toContain('[DONE]');
});
test.each([{ frames: [] }, { frames: [{ candidates: [] }] }, { frames: [{ usageMetadata: { totalTokenCount: 1 } }] }])('missing candidates emits an explicit error', async ({ frames }) => {
    const res = await run(frames);
    expect(res.body).toContain('error');
    expect(res.body).not.toContain('[DONE]');
});
test('EOF after partial output produces one streaming error without rewriting headers', async () => {
    const res = await run([text('partial')]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('partial');
    expect(res.body).toContain('INCOMPLETE_UPSTREAM_STREAM');
    expect(res.writeHead).toHaveBeenCalledTimes(1);
});
test.each(['SAFETY', 'OTHER', 'MALFORMED_RESPONSE'])('partial output followed by %s sends one error without rewriting headers', async finishReason => {
    const res = await run([text('partial'), { candidates: [{ finishReason }] }]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('partial');
    expect(res.body).toContain('error');
    expect(res.body).not.toContain('[DONE]');
    expect(res.writeHead).toHaveBeenCalledTimes(1);
});
test('socket reset after partial output emits an error and preserves the original headers', async () => {
    const res = await run(transportService([text('partial'), Object.assign(new Error('fake socket reset'), { code: 'ECONNRESET' })]));
    expect(res.body).toContain('partial');
    expect(res.body).toContain('error');
    expect(res.body).toContain('INCOMPLETE_UPSTREAM_STREAM');
    expect(res.body).not.toContain('[DONE]');
    expect(res.writeHead).toHaveBeenCalledTimes(1);
});

test.each(['STOP', 'SAFETY', 'OTHER'].flatMap(reason => [true, false].flatMap(withUsage => ['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE'].map(code => [reason, withUsage, code]))))('%s preserves native terminal frames and client semantics (usage=%s, error=%s)', async (finishReason, withUsage, code) => {
    const terminal = text('terminal text', finishReason);
    const usage = { totalTokenCount: 9 };
    const frames = () => [terminal, ...(withUsage ? [{ usageMetadata: usage }] : []), Object.assign(new Error('fake socket reset'), { code })];
    const warn = jest.spyOn(logger, 'warn');
    try {
        const actual = [];
        for await (const frame of transportService(frames()).generateContentStream('gemini-3-flash', {})) actual.push(frame);
        expect(actual).toEqual([withUsage ? { ...terminal, usageMetadata: usage } : terminal]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`tail read failed (${code})`));
        const res = await run(transportService(frames()));
        expect(res.body).not.toContain('INCOMPLETE_UPSTREAM_STREAM');
        expect(res.body).not.toContain('fake socket reset');
        if (finishReason === 'STOP') {
            expect(res.body).toContain('terminal text');
            if (withUsage) expect(res.body).toContain('"total_tokens":9');
            expect(res.body).toContain('[DONE]');
            expect(res.body).not.toContain('"error"');
        } else {
            expect(res.body).toBe((await run([terminal])).body);
            expect(res.body).toContain(finishReason === 'SAFETY' ? 'invalid_request_error' : 'server_error');
            expect(res.body).toContain('"error"');
            expect(res.body).not.toContain('[DONE]');
        }
        expect(res.writeHead).toHaveBeenCalledTimes(1);
    } finally {
        warn.mockRestore();
    }
});

test('explicit malformed SSE after STOP remains a protocol failure', async () => {
    const svc = service([]);
    svc.streamApi = async function* () {
        yield* this.parseSSEStream(Readable.from([`data:${JSON.stringify(text('OK', 'STOP'))}\n\ndata:invalid\n\n`]));
    };
    const collect = async () => {
        for await (const _ of svc.generateContentStream('gemini-3-flash', {})) {}
    };
    await expect(collect()).rejects.toMatchObject({ responseFailureCode: 'INVALID_UPSTREAM_SSE' });
});

test('ECONNRESET before a finish reason preserves native partial output and fails as incomplete', async () => {
    const actual = [];
    const collect = async () => {
        for await (const frame of transportService([text('partial'), Object.assign(new Error('fake socket reset'), { code: 'ECONNRESET' })]).generateContentStream('gemini-3-flash', {})) actual.push(frame);
    };
    await expect(collect()).rejects.toMatchObject({ responseFailureCode: 'INCOMPLETE_UPSTREAM_STREAM', cause: { code: 'ECONNRESET' } });
    expect(actual).toEqual([text('partial')]);
});

test.each([null, '', '   ', 'FINISH_REASON_UNSPECIFIED'])('pending finishReason %p does not terminate normalized content', async finishReason => {
    const pending = text('pending');
    pending.candidates[0].finishReason = finishReason;
    const res = await run([pending, text('continued', 'STOP')]);
    expect(res.body).toContain('pending');
    expect(res.body).toContain('continued');
    expect(res.body).toContain('[DONE]');
    expect(res.body).not.toContain('"error"');
});

test('UNSPECIFIED allows content and STOP arriving after the terminal grace period', async () => {
    const stream = new PassThrough();
    const svc = service([]);
    svc.config.ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS = 5000;
    svc.streamApi = async function* () { yield* this.parseSSEStream(stream); };
    const result = run(svc);
    stream.write(`data:${JSON.stringify(text('pending', 'FINISH_REASON_UNSPECIFIED'))}\n\n`);
    const continuation = setTimeout(() => stream.end(`data:${JSON.stringify(text('continued after delay', 'STOP'))}\n\n`), 1500);
    try {
        const res = await result;
        expect(res.body).toContain('pending');
        expect(res.body).toContain('continued after delay');
        expect(res.body).toContain('[DONE]');
        expect(res.body).not.toContain('INCOMPLETE_UPSTREAM_STREAM');
        expect(res.body).not.toContain('"error"');
    } finally {
        clearTimeout(continuation);
        stream.destroy();
    }
});
test('SSE tail without a final newline preserves usage-only metadata', async () => {
    const svc = service([]);
    const frames = [text('OK', 'STOP'), { usageMetadata: { totalTokenCount: 9 } }];
    const stream = Readable.from([`data:${JSON.stringify(frames[0])}\n\ndata:${JSON.stringify(frames[1])}`]);
    const actual = [];
    for await (const item of svc.parseSSEStream(stream)) actual.push(item);
    expect(actual).toEqual(frames);
});
test('malformed SSE fails explicitly instead of becoming a silent empty stream', async () => {
    const collect = async () => { for await (const _ of service([]).parseSSEStream(Readable.from(['data: invalid\n\n']))) {} };
    await expect(collect()).rejects.toMatchObject({ responseFailureCode: 'INVALID_UPSTREAM_SSE' });
});
test('usage-only tail is merged into the client terminal chunk', async () => {
    const res = await run([text('OK', 'STOP'), { usageMetadata: { totalTokenCount: 9 } }]);
    expect(res.body).toContain('OK');
    expect(res.body).toContain('"total_tokens":9');
    expect(res.body).toContain('[DONE]');
});
test('heartbeats after completion cannot extend the tail grace indefinitely', async () => {
    const stream = new PassThrough();
    const collect = async () => {
        const frames = [];
        for await (const frame of service([]).parseSSEStream(stream)) frames.push(frame);
        return frames;
    };
    const result = collect();
    stream.write(`data:${JSON.stringify(text('OK', 'STOP'))}\n\n`);
    stream.write('data:{"usageMetadata":{"totalTokenCount":9}}\n\n');
    const timer = setInterval(() => stream.write(': heartbeat\n\n'), 30);
    try {
        const frames = await result;
        expect(frames).toHaveLength(2);
        expect(frames[1].usageMetadata.totalTokenCount).toBe(9);
        expect(stream.destroyed).toBe(true);
    } finally {
        clearInterval(timer);
        stream.destroy();
    }
});
test.each(['OTHER', 'MALFORMED_FUNCTION_CALL', 'MALFORMED_RESPONSE', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE'])('converter maps %s without synthesizing a successful stop', finishReason => {
    const converter = new GeminiConverter();
    const frame = { candidates: [{ finishReason }] };
    expect(converter.toOpenAIStreamChunk(frame, 'test', 'test-abort').choices[0].finish_reason).toBe(finishReason.toLowerCase());
    const events = converter.toOpenAIResponsesStreamChunk(frame, 'test', 'test-responses-abort');
    expect(events.some(event => event.type === 'response.failed')).toBe(true);
    expect(events.some(event => event.type === 'response.completed')).toBe(false);
});
