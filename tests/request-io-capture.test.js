import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, jest, test } from '@jest/globals';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import requestContext from '../src/utils/context.js';
import { attachCapture, sendCapturedRequest } from '../src/utils/request-io-capture.js';

function setup(id, maxBytes = 8192) {
    const finish = jest.fn();
    const response = Object.assign(new EventEmitter(), {
        statusCode: 400,
        write: jest.fn(() => false),
        end: jest.fn(),
    });
    const capture = attachCapture(response, { store: { finish }, handle: { requestId: id, maxBytes } });
    return { capture, response, finish };
}
describe('worker-local capture', () => {
    test('keeps concurrent request bodies, upstream attempts, and client responses bound to the same registration', async () => {
        const a = setup('a'),
            b = setup('b');
        let release;
        const barrier = new Promise((resolve) => {
            release = resolve;
        });
        async function run(id, sample, wait) {
            const url = 'https://example.invalid/' + id;
            await requestContext.run({ ioCapture: sample.capture }, async () => {
                sample.capture.input({ model: 'test', url });
                await wait;
                const config = { method: 'post', url: 'https://upstream.invalid/api', data: { url } };
                const raw = Readable.from([Buffer.from('data: {"id":"' + id + '"}\n\n')]);
                const result = await sendCapturedRequest(
                    { request: async () => ({ data: raw, status: 200 }) },
                    config,
                );
                for await (const chunk of result.data) expect(sample.response.write(chunk)).toBe(false);
                sample.response.end();
                await sample.capture.finish({ httpStatus: 400, completed: true });
            });
            const [handle, record] = sample.finish.mock.calls[0];
            expect(handle.requestId).toBe(id);
            expect(record.parts.clientInput.body.url).toBe(url);
            expect(record.parts.attempts[0].input.body.url).toBe(url);
            expect(record.parts.attempts[0].output.body).toContain(id);
            expect(record.parts.clientOutput.body).toContain(id);
        }
        const first = run('a', a, barrier);
        await run('b', b);
        release();
        await first;
    });
    test('worker-local I/O survives the bridge reducing the original body to the model', async () => {
        const { capture, response, finish } = setup('bridge');
        const published = [];
        const bridge = new RuntimeHookBridge({ send: (msg) => published.push(JSON.parse(JSON.stringify(msg))) });
        const body = { model: 'fixture', messages: [{ role: 'user', content: 'input on execution worker' }] };
        capture.input(body);
        const visible = { error: { message: 'client 400' } };
        response.end(JSON.stringify(visible));
        await bridge.handle('onRequestCompleted', {
            requestId: 'bridge',
            originalRequestBody: body,
            response: { httpStatus: 400 },
        });
        await capture.finish({ httpStatus: 400, completed: true });
        expect(published[0].args[0].originalRequestBody).toEqual({ model: 'fixture' });
        expect(JSON.stringify(published)).not.toContain(body.messages[0].content);
        expect(finish.mock.calls[0][1].parts).toMatchObject({
            clientInput: { body },
            clientOutput: { body: visible },
        });
    });
    test('joins the upstream error stream to the correct attempt and keeps the client error separately', async () => {
        const { capture, response, finish } = setup('error');
        const url = 'https://fixture.invalid/a?signed=test';
        capture.input({ image_url: url });
        const errorData = Readable.from(
            ['{"error":{"message":"download ', 'returned 404"}}'].map((x) => Buffer.from(x)),
        );
        const failure = Object.assign(new Error('rejected'), { response: { status: 400, data: errorData } });
        await requestContext.run({ ioCapture: capture }, async () => {
            await expect(
                sendCapturedRequest(
                    {
                        request: async () => {
                            throw failure;
                        },
                    },
                    { method: 'post', url: '/responses', data: { input_image: url } },
                ),
            ).rejects.toBe(failure);
            for await (const chunk of errorData) expect(chunk.length).toBeGreaterThan(0);
        });
        response.end('{"error":"invalid_image"}');
        await capture.finish({ httpStatus: 400, completed: true });
        expect(finish.mock.calls[0][1]).toMatchObject({
            state: 'complete',
            parts: {
                attempts: [
                    {
                        attempt: 1,
                        httpStatus: 400,
                        input: { body: { input_image: url } },
                        output: { body: { error: { message: 'download returned 404' } } },
                    },
                ],
                clientInput: { body: { image_url: url } },
                clientOutput: { body: { error: 'invalid_image' } },
            },
        });
    });
    test('binary upstream data is represented by a digest only', async () => {
        const { capture, response, finish } = setup('bin');
        capture.input({});
        const bytes = Buffer.from([1, 0, 255, 120, 120, 120, 120]);
        await requestContext.run({ ioCapture: capture }, () =>
            sendCapturedRequest(
                {
                    request: async () => ({
                        status: 200,
                        headers: { 'content-type': 'image/png' },
                        data: bytes,
                    }),
                },
                { url: '/image', data: {} },
            ),
        );
        response.end('{}');
        await capture.finish({ httpStatus: 200, completed: true });
        const part = finish.mock.calls[0][1].parts.attempts[0].output;
        expect(part.body).toEqual({
            type: 'image/png',
            bytes: bytes.length,
            sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
    });
    test('malformed JSON cannot leak a partially captured credential', async () => {
        const { capture, response, finish } = setup('malformed');
        capture.input({});
        response.end('{"apiKey":"never-save');
        await capture.finish({ httpStatus: 500, completed: false });
        expect(finish.mock.calls[0][1]).toMatchObject({ state: 'partial', parts: { clientOutput: { body: null } } });
        expect(JSON.stringify(finish.mock.calls)).not.toContain('never-save');
    });
    test('a saturated worker records a capture failure independently of downstream flow control', async () => {
        const finish = jest.fn();
        const res = { write: () => false, end: jest.fn() };
        const capture = attachCapture(res, {
            store: { finish, pendingBytes: 32 * 1024 ** 2 },
            handle: { requestId: 'full', maxBytes: 2048 },
        });
        capture.input({ model: 'synthetic' });
        expect(res.write('unmodified downstream bytes')).toBe(false);
        res.end();
        await capture.finish({ httpStatus: 200, completed: true });
        expect(finish.mock.calls[0][1]).toMatchObject({ state: 'failed', reason: 'queue_full' });
    });
    test('the sum of all directions stays bounded with a near-10 MiB input and a client error', async () => {
        const max = 10 * 1024 ** 2;
        const { capture, response, finish } = setup('large', max);
        const body = { model: 'test', prompt: 'a test sentence '.repeat(670000) };
        capture.input(body);
        await requestContext.run({ ioCapture: capture }, () =>
            sendCapturedRequest(
                {
                    request: async () => ({ status: 400, data: { error: '404 downloading image' } }),
                },
                { url: '/responses', data: body },
            ),
        );
        response.end('{"error":"upstream fetch failed"}');
        await capture.finish({ httpStatus: 400, completed: true });
        const record = finish.mock.calls[0][1];
        const directions = [
            record.parts.clientInput,
            record.parts.clientOutput,
            ...record.parts.attempts.flatMap((a) => [a.input, a.output]),
        ];
        expect(directions.reduce((sum, x) => sum + x.savedBytes, 0)).toBeLessThanOrEqual(max);
        expect(record.state).toBe('partial');
        expect(record.parts.attempts[0].output.body.error).toMatch(/404/);
        expect(record.parts.clientOutput.body.error).toMatch(/upstream/);
    });
    test('preserves the client response for an admission rejection with unread input', async () => {
        const { capture, response, finish } = setup('edge');
        response.end('{"error":"local limit"}');
        await capture.finish({ httpStatus: 429, completed: true });
        expect(finish.mock.calls[0][1]).toMatchObject({
            httpStatus: 429,
            state: 'partial',
            parts: {
                clientInput: { reason: 'input_not_read' },
                clientOutput: { body: { error: 'local limit' } },
                attempts: [],
            },
        });
    });
    test('omits credential fields and binary data while reserving space for the downstream error', async () => {
        const { capture, response, finish } = setup('bounded', 2048);
        capture.input({
            model: 'test',
            apiKey: 'fixture-secret',
            image: 'data:image/jpeg;base64,' + 'A'.repeat(20000),
            prompt: 'x'.repeat(2048),
        });
        response.end('{"error":"bad image"}');
        await capture.finish({ httpStatus: 400, completed: true });
        const record = finish.mock.calls[0][1];
        expect(record.state).toBe('partial');
        expect(JSON.stringify(record.parts)).not.toContain('fixture-secret');
        expect(JSON.stringify(record.parts)).not.toContain('AAAAA');
        expect(record.parts.clientOutput.body).toEqual({ error: 'bad image' });
        expect(record.parts.clientInput.reason).toBe('size_limit');
    });
});
