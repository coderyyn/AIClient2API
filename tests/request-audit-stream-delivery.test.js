import { observeStreamDelivery } from '../src/plugins/request-audit/stream-delivery.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';

function observer(options) {
    const headers = {};
    const res = { setHeader: (name, value) => { headers[name.toLowerCase()] = value; }, getHeader: name => headers[name.toLowerCase()],
        writeHead: () => {}, write: () => true, end: () => {} };
    const delivery = observeStreamDelivery(res, options);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    return { res, delivery, event: (extra = {}) => buildRequestAuditEvent({ isStream: true,
        response: { httpStatus: 200, completed: true, clientAborted: false, ...delivery.snapshot(), ...extra } }) };
}
const frame = data => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

test('HTTP200 error in SSE remains a business failure even after DONE', () => {
    const { res, event } = observer();
    res.write(frame({ type: 'error', error: { message: 'private upstream message' } })); res.end(frame('[DONE]'));
    expect(event()).toMatchObject({ status: { outcome: 'stream_error', httpStatus: 200 }, response: { streamTerminal: 'failed', deliveryOutcome: 'failed' } });
    expect(JSON.stringify(event())).not.toContain('private upstream message');
});

test.each(['', frame('[DONE]'), frame({ type: 'response.output_text.delta', delta: 'private output' })])('missing terminal is incomplete: %s', content => {
    const { res, event } = observer(); res.end(content);
    expect(event().status.outcome).toBe('unknown');
    expect(event().response.deliveryOutcome).toBe('incomplete');
});

test('missing observer evidence is unknown even if a content hook says success', () => {
    const event = buildRequestAuditEvent({ outcome: 'success', isStream: true, response: { httpStatus: 200, completed: true } });
    expect(event.status.outcome).toBe('unknown');
    expect(event.response).toMatchObject({ upstreamOutcome: 'unknown', deliveryOutcome: 'unknown' });
});

test.each([
    { type: 'response.completed', response: { status: 'completed' } },
    { type: 'message_stop' }, { choices: [{ index: 0, finish_reason: 'stop' }] }, { candidates: [{ finishReason: 'STOP' }] }
])('recognized terminal completes streaming delivery', terminal => {
    const { res, event } = observer(); const bytes = Buffer.from(frame(terminal));
    for (const byte of bytes) res.write(Buffer.from([byte]));
    res.end(); expect(event().status.outcome).toBe('success');
});

test('oversized, malformed or partial frames cannot manufacture successful completion', () => {
    for (const content of [frame({ type: 'ignored', private: 'x'.repeat(200) }), 'data: broken\n\n', 'data: {']) {
        const { res, event } = observer({ maxFrameBytes: 128 });
        res.write(content); res.end(frame({ type: 'message_stop' }));
        expect(['unknown', 'incomplete']).toContain(event().status.outcome);
    }
});

test('HTTP, upstream result, server delivery and cancellation are independent', () => {
    const base = { isStream: true, requestAttempts: [{ status: 'success', httpStatus: 200 }], response: {
        httpStatus: 200, completed: false, clientAborted: true, streamTerminal: 'completed' } };
    expect(buildRequestAuditEvent(base)).toMatchObject({ status: { outcome: 'client_aborted' }, response: {
        httpStatus: 200, upstreamOutcome: 'success', deliveryOutcome: 'client_cancelled' } });
    expect(buildRequestAuditEvent({ ...base, errorClass: 'LUNA_DEADLINE_EXCEEDED' })).toMatchObject({ status: {
        httpStatus: 200, serverHttpStatus: 504, outcome: 'deadline_exceeded' }, response: { clientAborted: false, deliveryOutcome: 'failed' } });
});

test.each(['data: {', 'data: broken\n\n', frame({ type: 'response.output_text.delta', delta: 'after terminal' })])('trailing frame after completed never inherits success: %s', tail => {
    const { res, event } = observer();
    res.write(frame({ type: 'response.completed', response: { status: 'completed' } })); res.end(tail);
    expect(event().status.outcome).toBe('unknown');
});

test('error after completed or DONE overrides previous completion', () => {
    const { res, event } = observer();
    res.write(frame({ type: 'response.completed', response: { status: 'completed' } }) + frame('[DONE]'));
    res.end(frame({ error: { code: 'private-code' } }));
    expect(event().status.outcome).toBe('stream_error');
});

test('every observed choice must finish, and a late uncompleted choice invalidates completion', () => {
    const { res, event } = observer();
    res.write(frame({ choices: [{ index: 0, finish_reason: 'stop' }] }));
    res.write(frame({ choices: [{ index: 1, delta: { content: 'private-text' } }] })); res.end(frame('[DONE]'));
    expect(event().status.outcome).toBe('unknown');
});

test('choice index space is bounded and finished choices cannot emit more content', () => {
    for (const choice of [{ index: 64, finish_reason: 'stop' }, { index: -1, finish_reason: 'stop' }, { index: 0, delta: { content: 'late' } }]) {
        const { res, event } = observer(); res.write(frame({ choices: [{ index: 0, finish_reason: 'stop' }] }));
        res.end(frame({ choices: [choice] })); expect(event().status.outcome).toBe('unknown');
    }
});

test.each([{ choices: [{ index: 0, finish_reason: 'length' }] }, { candidates: [{ finishReason: 'MAX_TOKENS' }] }])('protocol completion retains truncated content semantics', terminal => {
    const { res, event } = observer(); res.end(frame(terminal));
    expect(event()).toMatchObject({ status: { outcome: 'truncated' }, response: { streamTerminal: 'completed', deliveryOutcome: 'completed', contentTruncated: true } });
});

test('observer exceptions do not prevent writes or response completion', () => {
    const original = jest.fn(); const res = { getHeader: () => { throw new Error('audit failure'); }, write: original, end: original };
    const delivery = observeStreamDelivery(res);
    expect(() => { res.write('hello'); res.end('world'); delivery.snapshot(); }).not.toThrow();
    expect(original).toHaveBeenCalledTimes(2);
    expect(delivery.snapshot().streamTerminal).toBe('unknown');
});

test('Gemini must finish every candidate observed across earlier frames', () => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ index: 0, content: { parts: [{ text: 'first' }] } }, { index: 1, content: { parts: [{ text: 'second' }] } }] }));
    res.end(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }) + frame('[DONE]'));
    expect(event().status.outcome).toBe('unknown');
});

test.each([
    [{usageMetadata:{totalTokenCount:10}}, 'success'],
    [{usageMetadata:{promptTokenCount:6,candidatesTokenCount:4,totalTokenCount:10}}, 'success'],
    [{usageMetadata:{totalTokenCount:10},delta:'late'}, 'unknown'],
    [{usageMetadata:{totalTokenCount:-1}}, 'unknown'],
    [{usageMetadata:{}}, 'unknown']
])('Gemini accepts only an unambiguous usage tail after STOP: %j', (tail, expected) => {
    const {res,event}=observer();
    res.write(frame({candidates:[{index:0,finishReason:'STOP'}]}));
    res.end(frame(tail));
    expect(event().status.outcome).toBe(expected);
});

test('Gemini candidates finish in separate reordered frames without losing earlier state', () => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ index: 1, content: { parts: [{ text: 'second' }] } }, { index: 0, content: { parts: [{ text: 'first' }] } }] }));
    res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    expect(event().status.outcome).toBe('unknown');
    res.write(frame({ usageMetadata: { totalTokenCount: 10 } }));
    res.end(frame({ candidates: [{ index: 1, finishReason: 'STOP' }] }));
    expect(event().status.outcome).toBe('success');
});

test.each([
    { ending: [{ index: 1, finishReason: 'MAX_TOKENS' }] },
    { ending: [{ index: 0, finishReason: 'MAX_TOKENS' }, { index: 1, finishReason: 'STOP' }] }
])('Gemini late MAX_TOKENS remains truncated when every candidate ends', ({ ending }) => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ index: 0 }, { index: 1 }] }));
    res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    res.end(frame({ candidates: ending }));
    expect(event()).toMatchObject({ status: { outcome: 'truncated' }, response: { streamTerminal: 'completed', contentTruncated: true } });
});

test.each([
    { candidates: [{ index: -1, finishReason: 'STOP' }] }, { candidates: [{ index: 64, finishReason: 'STOP' }] },
    { candidates: [{ index: '0', finishReason: 'STOP' }] }, { candidates: [{ index: null, finishReason: 'STOP' }] }, { candidates: [null] },
    { candidates: [{ index: 0, finishReason: false }] }, { candidates: [{ index: 0, finishReason: null }] },
    { candidates: [{ index: 0, finishReason: 'STOP' }, { index: 0, finishReason: 'STOP' }] },
    { candidates: [{ index: 0, finishReason: { invalid: 'private-finish-reason' } }] }
])('Gemini malformed or duplicate candidate indexes cannot produce success: %j', ({ candidates }) => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    res.end(frame({ candidates }));
    expect(event().status.outcome).toBe('unknown');
    expect(JSON.stringify(event())).not.toContain('private-finish-reason');
});

test('Gemini valid sparse indexes are bounded by index, not just frame size', () => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ index: 63 }, { index: 0 }] }));
    res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    res.end(frame({ candidates: [{ index: 63, finishReason: 'STOP' }] }));
    expect(event().status.outcome).toBe('success');
});

test('Gemini candidate count is bounded across many frames and DONE never finishes a missing candidate', () => {
    const { res, event } = observer({ maxChoices: 2 });
    res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    res.write(frame({ candidates: [{ index: 1 }] }));
    expect(event().status.outcome).toBe('unknown');
    res.write(frame({ candidates: [{ index: 2, finishReason: 'STOP' }] })); res.end(frame('[DONE]'));
    expect(event().status.outcome).toBe('unknown');
});

test('legacy index-omitting Gemini candidates retain position-based compatibility', () => {
    const { res, event } = observer();
    res.write(frame({ candidates: [{ content: { parts: [{ text: 'first' }] } }, { content: { parts: [{ text: 'second' }] } }] }));
    res.write(frame({ candidates: [{ finishReason: 'STOP' }] }));
    expect(event().status.outcome).toBe('unknown');
    res.end(frame({ candidates: [{ finishReason: 'STOP' }, { finishReason: 'STOP' }] }));
    expect(event().status.outcome).toBe('success');
});

test('Gemini errors and post-terminal content never inherit earlier completion', () => {
    for (const tail of [frame({ error: { message: 'private-error' } }), frame({ candidates: [{ index: 0, finishReason: 'SAFETY' }] })]) {
        const { res, event } = observer(); res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] })); res.end(tail);
        expect(event().status.outcome).toBe('stream_error');
    }
    const { res, event } = observer(); res.write(frame({ candidates: [{ index: 0, finishReason: 'STOP' }] }));
    res.end(frame({ candidates: [{ index: 0, content: { parts: [{ text: 'late content' }] } }] }));
    expect(event().status.outcome).toBe('unknown');
});
