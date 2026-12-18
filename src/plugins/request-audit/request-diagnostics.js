import { createHash } from 'node:crypto';

const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const code = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(value) ? value : undefined;
const pick = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const groupHash = value => typeof value === 'string' && value ? /^sha256:[a-f0-9]{16,64}$/.test(value) ? value
    : `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}` : undefined;

// Absence identifies legacy producers. Unsupported present values are unknown.
export function safeUpstreamTerminal(attempt) {
    if (!attempt || !Object.hasOwn(attempt, 'upstreamTerminal')) return undefined;
    return ['completed', 'incomplete', 'truncated', 'unknown', 'failed'].includes(attempt.upstreamTerminal)
        ? attempt.upstreamTerminal : 'unknown';
}

export function safeLuna(value) {
    if (!value || typeof value !== 'object') return undefined;
    return pick({ elapsedMs: number(value.elapsedMs), remainingMs: number(value.remainingMs),
        deadlineExceeded: typeof value.deadlineExceeded === 'boolean' ? value.deadlineExceeded : undefined,
        retryDecision: code(value.retryDecision), retryCause: code(value.retryCause), retryBlockedReason: code(value.retryBlockedReason),
        attemptCount: number(value.attemptCount), rpmRejections: number(value.rpmRejections),
        rpmReselections: number(value.rpmReselections), rpmSelectionOutcome: code(value.rpmSelectionOutcome) });
}

export function safeLunaRouting(value) {
    if (!value || typeof value !== 'object') return undefined;
    return pick({ sourceGroup: groupHash(value.sourceGroup), targetGroup: groupHash(value.targetGroup),
        eligibleCount: number(value.eligibleCount), crossGroup: typeof value.crossGroup === 'boolean' ? value.crossGroup : undefined,
        reason: code(value.reason), budgetRemaining: number(value.budgetRemaining) });
}

export function safeCorrelation(value) {
    if (!value || typeof value !== 'object') return undefined;
    const iso = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
    return pick({ ingressRequestId: typeof value.ingressRequestId === 'string' && /^[a-f0-9]{32}$/.test(value.ingressRequestId) ? value.ingressRequestId : undefined,
        edgeRequestId: code(value.edgeRequestId), applicationStartedAt: iso(value.applicationStartedAt), ingressStartedAt: iso(value.ingressStartedAt),
        preApplicationMs: number(value.preApplicationMs), timingSource: ['trusted-ingress', 'application-only'].includes(value.timingSource) ? value.timingSource : undefined,
        ingressTimingKnown: value.ingressTimingKnown === true });
}

const auditStageNames = new Set([
    'bodyReadStart', 'bodyFirstChunk', 'bodyReadEnd', 'bodyParseStart', 'bodyParsed', 'bodyAbortedMs',
    'admissionStart', 'admissionEnd', 'authenticationStart', 'authenticationEnd', 'dispatchStart', 'edgeLeaseLost', 'edgeReleaseFailures',
    'providerFilterMs', 'keyQueueWaitMs', 'selectionComputeMs', 'redisLeaseMs', 'elasticQueueWaitMs',
    'availabilityRefreshMs', 'elasticAttemptCount', 'selectionPlanFilterMs', 'selectionRankMs', 'selectionHydrateMs',
    'identityReadMs', 'identityPersistLockWaitMs', 'identityPersistIoMs', 'requestConvertMs', 'systemPromptPersistMs',
    'upstreamFirstByteMs', 'clientFirstOutputMs', 'upstreamCompleteMs', 'upstreamFinishedAtMs', 'responseFinalizeMs', 'complete'
]);

export function safeAuditStages(stages) {
    const result = {};
    if (!stages || typeof stages !== 'object') return result;
    for (const [key, raw] of Object.entries(stages)) {
        if (!auditStageNames.has(key)) continue;
        // Legacy workers can send numeric strings. Null, whitespace and booleans
        // are missing observations, not measurements of zero milliseconds.
        const value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
        if (number(value) !== undefined) result[key] = value;
    }
    return result;
}

// Milestones use the application's monotonic origin. Durations are separate;
// stages overlap and must never be summed to reconstruct the deadline budget.
export function buildAuditTimeline(runtime, correlation, attempts = []) {
    const stages = runtime?.stages || {};
    const milestones = pick(Object.fromEntries(['admissionStart', 'admissionEnd', 'authenticationStart', 'authenticationEnd',
        'bodyReadStart', 'bodyFirstChunk', 'bodyReadEnd', 'bodyParseStart', 'bodyParsed', 'dispatchStart',
        'clientFirstOutputMs', 'upstreamFinishedAtMs', 'responseFinalizeMs', 'complete']
        .map(key => [key, number(stages[key])])));
    const span = (start, end) => number(stages[start]) !== undefined && number(stages[end]) !== undefined && stages[end] >= stages[start] ? stages[end] - stages[start] : undefined;
    return { origin: 'application-entry', preApplicationMs: correlation?.preApplicationMs ?? null,
        ingressTimingKnown: correlation?.ingressTimingKnown === true,
        milestones, durations: pick({ admissionMs: span('admissionStart', 'admissionEnd'),
            authenticationMs: span('authenticationStart', 'authenticationEnd'), bodyReadMs: span('bodyReadStart', 'bodyReadEnd'),
            bodyParseMs: span('bodyParseStart', 'bodyParsed'), keyQueueWaitMs: number(stages.keyQueueWaitMs),
            providerQueueWaitMs: number(stages.elasticQueueWaitMs), selectionComputeMs: number(stages.selectionComputeMs),
            upstreamFirstByteMs: number(stages.upstreamFirstByteMs), upstreamCompleteMs: number(stages.upstreamCompleteMs),
            finalizationMs: span('upstreamFinishedAtMs', 'responseFinalizeMs'),
            responseFlushMs: span('responseFinalizeMs', 'complete') }),
        attempts: attempts.map(({ attemptId, sequence, startedAt, completedAt, durationMs, status }) => ({ attemptId, sequence, startedAt, completedAt, durationMs, status })) };
}
