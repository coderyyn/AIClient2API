import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';

test('safe Luna, hashed routing, ingress and body stages survive worker transport', async () => {
    const published = [];
    const bridge = new RuntimeHookBridge({ durableTransport: { publish: value => { published.push(value); } } });
    const context = {
        requestId: 'synthetic-app-id', isStream: true,
        correlation: { ingressRequestId: 'a'.repeat(32), edgeRequestId: 'synthetic-edge-id', applicationStartedAt: '2026-12-15T00:00:00.000Z',
            ingressStartedAt: '2026-12-14T23:59:59.800Z', preApplicationMs: 200, timingSource: 'trusted-ingress', ingressTimingKnown: true, raw: 'private-marker' },
        luna: { elapsedMs: 1500, remainingMs: 108500, deadlineExceeded: false, retryDecision: 'allowed', retryCause: 'overload', retryBlockedReason: 'none', attemptCount: 2, raw: 'private-marker' },
        lunaRouting: { sourceGroup: 'private-source-group', targetGroup: 'private-target-group', eligibleCount: 12, crossGroup: true, reason: 'capacity', budgetRemaining: 108500, raw: 'private-marker' },
        response: { httpStatus: 200, completed: true, streamObserved: true, streamTerminal: 'completed', streamTerminalObserved: true,
            streamObservationComplete: true, contentTruncated: true, raw: 'private-marker' },
        runtime: { durationMs: 1300, stages: { admissionStart: 1, admissionEnd: 20, bodyReadStart: 21, bodyFirstChunk: 30, bodyReadEnd: 100,
            bodyParseStart: 101, bodyParsed: 104, selectionComputeMs: 10, elasticQueueWaitMs: 900,
            upstreamFirstByteMs: 35, upstreamCompleteMs: 175, upstreamFinishedAtMs: 1195, responseFinalizeMs: 1200,
            complete: 1300, privateStage: 12 }, metadata: { requestBodyComplete: true, requestBodyReceivedBytes: 25, raw: 'private-marker' } },
        requestAttempts: [{ attemptId: 'synthetic-attempt', startedAt: '2026-12-15T00:00:00.200Z', completedAt: '2026-12-15T00:00:01.100Z', durationMs: 900, status: 'success' }]
    };
    await bridge.handle('onRequestCompleted', context);
    const transported = published[0].args[0]; const event = buildRequestAuditEvent(transported);
    expect(event.correlation).toEqual(context.correlation && { ...context.correlation, raw: undefined });
    expect(event.luna).toEqual({ ...context.luna, raw: undefined });
    expect(event.lunaRouting).toMatchObject({ sourceGroup: expect.stringMatching(/^sha256:/), targetGroup: expect.stringMatching(/^sha256:/), crossGroup: true, eligibleCount: 12, budgetRemaining: 108500 });
    expect(event.timeline).toMatchObject({ origin: 'application-entry', preApplicationMs: 200, ingressTimingKnown: true,
        durations: { admissionMs: 19, bodyReadMs: 79, bodyParseMs: 3, selectionComputeMs: 10, providerQueueWaitMs: 900,
            upstreamFirstByteMs: 35, upstreamCompleteMs: 175, finalizationMs: 5, responseFlushMs: 100 },
        milestones: { bodyFirstChunk: 30 }, attempts: [{ attemptId: 'synthetic-attempt', sequence: 1, durationMs: 900 }] });
    expect(event.status.outcome).toBe('truncated');
    expect(event.runtime.stages).not.toHaveProperty('privateStage');
    expect(JSON.stringify(transported)).not.toContain('private-');
    expect(JSON.stringify(event)).not.toContain('private-');
});

test('legacy attempt durations cannot be subtracted from application-relative milestones', () => {
    const event = buildRequestAuditEvent({ runtime: { stages: {
        bodyParsed: 900, upstreamFirstByteMs: 35, upstreamCompleteMs: 290, responseFinalizeMs: 1200, complete: 1204
    } } });
    expect(event.timeline.durations).toMatchObject({ upstreamFirstByteMs: 35, upstreamCompleteMs: 290, responseFlushMs: 4 });
    expect(event.timeline.durations).not.toHaveProperty('finalizationMs');
    expect(event.timeline.milestones).not.toHaveProperty('upstreamCompleteMs');
    expect(event.timeline.milestones).not.toHaveProperty('upstreamFirstByteMs');
});

test('missing ingress timing stays unknown instead of fabricating zero queue time', () => {
    const event = buildRequestAuditEvent({ correlation: { timingSource: 'application-only', ingressTimingKnown: false },
        runtime: { stages: { bodyReadStart: null, bodyReadEnd: 95, bodyParseStart: ' ', bodyParsed: 100,
            admissionStart: false, admissionEnd: 25, keyQueueWaitMs: '0', privateStage: 1 } } });
    expect(event.timeline).toMatchObject({ ingressTimingKnown: false, preApplicationMs: null });
    expect(event.timeline.durations).not.toHaveProperty('bodyReadMs');
    expect(event.timeline.durations).not.toHaveProperty('bodyParseMs');
    expect(event.timeline.durations).not.toHaveProperty('admissionMs');
    expect(event.timeline.durations.keyQueueWaitMs).toBe(0);
    expect(event.runtime.stages).not.toHaveProperty('privateStage');
    expect(event.correlation).not.toHaveProperty('preApplicationMs');
});
