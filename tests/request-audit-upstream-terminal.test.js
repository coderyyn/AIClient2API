import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { compactAuditRecord } from '../src/plugins/request-audit/compact-luna.js';
import plugin from '../src/plugins/request-audit/index.js';

const nativeContext = upstreamTerminal => ({
    requestId: 'native-terminal-fixture', eventId: 'native-terminal-event',
    model: 'gpt-6-luna', isStream: false, path: '/v1/responses', accountEmail: 'synthetic@example.invalid',
    response: { httpStatus: 200, completed: true, clientAborted: false },
    requestAttempts: [{ attemptId: 'native-attempt', status: 'success', stream: false,
        providerType: 'openai-codex-oauth', httpStatus: 200, upstreamTerminal,
        startedAt: '2026-12-15T00:00:00.000Z', completedAt: '2026-12-15T00:00:00.100Z', durationMs: 100 }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
});

test.each([
    ['completed', 'success', 'success', 'completed'],
    ['incomplete', 'incomplete', 'incomplete', 'incomplete'],
    ['truncated', 'truncated', 'truncated', 'truncated'],
    ['unknown', 'unknown', 'unknown', 'unknown'],
    ['failed', 'upstream_error', 'failed', 'failed']
])('native terminal %s overrides compatible HTTP200 success without losing usage', (terminal, outcome, upstreamOutcome, deliveryOutcome) => {
    const event = buildRequestAuditEvent(nativeContext(terminal));
    expect(event.status).toMatchObject({ outcome, httpStatus: 200 });
    expect(event.response).toMatchObject({ httpStatus: 200, completed: true, upstreamTerminal: terminal, upstreamOutcome, deliveryOutcome });
    expect(event.attempts[0].upstreamTerminal).toBe(terminal);
    expect(event.usage).toMatchObject({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
});

test('wire audit takes the successful attempt without changing billing or inheriting failed evidence', () => {
    const context = nativeContext('completed');
    const success = context.requestAttempts[0];
    Object.assign(success, {outboundModel:'gpt-6.2-sol',serviceTier:'priority',reasoningEffort:'medium'});
    const baseline = buildRequestAuditEvent(context);
    context.requestAttempts.unshift({...success, attemptId:'rejected', status:'error', httpStatus:400,
        modelAccountMismatch:true, upstreamServiceTier:'fast',outboundReasoningUpdate:'low'});
    const missing = buildRequestAuditEvent(context);
    expect(missing.attempts[0].modelAccountMismatch).toBe(true);
    expect(missing.parameters).not.toHaveProperty('modelAccountMismatch');
    expect(missing.parameters).not.toHaveProperty('upstreamServiceTier');
    expect(missing.parameters).not.toHaveProperty('outboundReasoningUpdate');
    Object.assign(success,{upstreamServiceTier:'default',outboundReasoningUpdate:'high'});
    const event = buildRequestAuditEvent(context);
    expect(event.parameters).toMatchObject({effectiveReasoningEffort:'medium',outboundReasoningUpdate:'high',
        effectiveServiceTier:'priority',upstreamServiceTier:'default'});
    expect(event.cost).toEqual(baseline.cost);
});

test('a legacy attempt without the field preserves its original compatibility behavior', () => {
    const context = nativeContext('unknown'); delete context.requestAttempts[0].upstreamTerminal;
    const event = buildRequestAuditEvent(context);
    expect(event.status.outcome).toBe('success');
    expect(event.response).not.toHaveProperty('upstreamTerminal');
    expect(event.attempts[0]).not.toHaveProperty('upstreamTerminal');
});

test('present but invalid terminal is unknown, never raw text or an inferred completion', () => {
    const event = buildRequestAuditEvent(nativeContext('private-native-payload'));
    expect(event.status.outcome).toBe('unknown');
    expect(event.attempts[0].upstreamTerminal).toBe('unknown');
    expect(JSON.stringify(event)).not.toContain('private-native-payload');
});

test('terminal of the final attempt wins over preceding incomplete or failed attempts', () => {
    const context = nativeContext('completed');
    context.requestAttempts.unshift({ ...context.requestAttempts[0], attemptId: 'previous', upstreamTerminal: 'incomplete' });
    expect(buildRequestAuditEvent(context).status.outcome).toBe('success');
    context.requestAttempts.at(-1).upstreamTerminal = 'unknown';
    expect(buildRequestAuditEvent(context).status.outcome).toBe('unknown');
});

test('compatible success hooks cannot replace native incompleteness, while HTTP errors remain errors', () => {
    const context = { ...nativeContext('incomplete'), outcome: 'success' };
    expect(buildRequestAuditEvent(context).status.outcome).toBe('incomplete');
    context.requestAttempts[0].upstreamTerminal = 'completed'; context.response.httpStatus = 429;
    expect(buildRequestAuditEvent(context).status).toMatchObject({ outcome: 'http_error', httpStatus: 429 });
});

test('cancellation, deadline and failed attempt remain independent of native completed evidence', () => {
    const context = nativeContext('completed');
    context.requestAttempts[0].status = 'error';
    expect(buildRequestAuditEvent(context).status.outcome).not.toBe('success');
    context.requestAttempts[0].status = 'success'; context.response.clientAborted = true;
    expect(buildRequestAuditEvent(context).status.outcome).toBe('client_aborted');
    context.errorClass = 'LUNA_DEADLINE_EXCEEDED';
    expect(buildRequestAuditEvent(context).status).toMatchObject({ outcome: 'deadline_exceeded', httpStatus: 200, serverHttpStatus: 504 });
});

test.each(['completed', 'incomplete', 'truncated', 'unknown', 'failed', 'private-native-payload'])('terminal %s survives worker transport and aggregation safely', async terminal => {
    const sent = [];
    const bridge = new RuntimeHookBridge({ send: value => sent.push(value) });
    const context = nativeContext(terminal);
    await bridge.handle('onRequestCompleted', context);
    const transported = sent[0].args[0];
    const expected = terminal === 'private-native-payload' ? 'unknown' : terminal;
    expect(transported.requestAttempts[0].upstreamTerminal).toBe(expected);
    expect(buildRequestAuditEvent(transported).response.upstreamTerminal).toBe(expected);
    expect(context.requestAttempts[0].upstreamTerminal).toBe(terminal);
    expect(JSON.stringify(transported)).not.toContain('private-native-payload');
});

test('compact Luna success retains completed evidence; incomplete delivery stays detailed', () => {
    const event = buildRequestAuditEvent(nativeContext('completed'));
    event.capture = { status: 'complete', missingFields: [] };
    const compact = compactAuditRecord(event, false, true);
    expect(compact.detailLevel).toBe('luna-summary');
    expect(compact.attempts[0].upstreamTerminal).toBe('completed');
    expect(compact.response.upstreamTerminal).toBe('completed');
    for (const terminal of ['incomplete', 'truncated', 'unknown', 'failed']) {
        const failure = buildRequestAuditEvent(nativeContext(terminal));
        const detailed = compactAuditRecord(failure, false, true);
        expect(detailed).toBe(failure);
        expect(detailed.status.outcome).not.toBe('success');
        expect(detailed.attempts[0].upstreamTerminal).toBe(terminal);
    }
});

test('compact never labels contradictory native terminal evidence as clean success', () => {
    const event = buildRequestAuditEvent(nativeContext('completed'));
    for (const terminal of ['incomplete', 'unknown', 'truncated', 'failed', 'private-native-payload']) {
        const contradictory = { ...event, attempts: [{ ...event.attempts[0], upstreamTerminal: terminal }] };
        expect(compactAuditRecord(contradictory, false, true)).toBe(contradictory);
    }
});

test('native terminal survives the real hook/worker/audit/compact pipeline without changing known usage', async () => {
    const stored = []; const published = [];
    await plugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, REQUEST_AUDIT_COMPACT_LUNA: true,
        _requestAuditStore: { append: async event => stored.push(event), cleanup: async () => {} },
        _gptRequestStore: { append: () => {}, close: () => {} }, _gptDiagnosticsRunner: {} });
    try {
        const bridge = new RuntimeHookBridge({ send: value => published.push(value) });
        for (const terminal of ['completed', 'incomplete', 'truncated', 'unknown', 'failed']) {
            const context = { ...nativeContext(terminal), requestId: `native-pipeline-${terminal}`, _requestAuditLifecycle: true };
            Object.assign(context.requestAttempts[0], {reasoningEffort:'max', outboundReasoningUpdate:'max',
                modelAccountMismatch: terminal === 'failed',
                serviceTier:'priority', upstreamServiceTier:'default'});
            await bridge.handle('onUnaryResponse', { ...context, nativeResponse: { usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } });
            await bridge.handle('onContentGenerated', { ...context, outcome: 'success' });
            await bridge.handle('onRequestCompleted', context);
        }
        // Replay the final events before generated-content events, as the
        // durable transport may do. The final state must still be authoritative.
        for (const hook of ['onRequestCompleted', 'onContentGenerated']) {
            for (const message of published.filter(item => item.hookName === hook)) {
                await plugin.hooks[hook]({ ...message.args[0], _runtimeEventId: message.eventId });
            }
        }
        expect(stored).toHaveLength(5);
        expect(stored.map(event => event.status.outcome)).toEqual(['success', 'incomplete', 'truncated', 'unknown', 'upstream_error']);
        expect(stored[0].detailLevel).toBe('luna-summary');
        expect(stored[4].attempts[0].modelAccountMismatch).toBe(true);
        expect(stored[0].attempts[0]).toMatchObject({reasoningEffort:'max', outboundReasoningUpdate:'max',
            serviceTier:'priority',upstreamServiceTier:'default'});
        for (const event of stored) {
            expect(event.response.httpStatus).toBe(200);
            expect(event.usage).toMatchObject({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
            expect(event.attempts[0].upstreamTerminal).toBe(event.response.upstreamTerminal);
        }
        expect(bridge.snapshot().pendingRequests).toBe(0);
    } finally { await plugin.destroy(); }
});
