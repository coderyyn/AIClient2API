import crypto from 'crypto';
import { normalizeUsageCandidate, fromWireUsage } from '../../utils/usage-normalizer.js';
import { compactAntigravitySourceAvailability } from '../../utils/gemini-diagnostics.js';
import { getRequestAttempts, tieredCodexBillingModel } from '../../utils/request-attempts.js';
import { wireAuditFields } from '../../utils/codex-wire-audit.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../../providers/openai/codex-fingerprint.js';
import { estimateUsageCost } from '../api-potluck/cost-estimator.js';
import { captureStatus } from './capture-status.js';
import { safeAuditStages, safeLuna, safeLunaRouting, safeCorrelation, buildAuditTimeline, safeUpstreamTerminal } from './request-diagnostics.js';

function toNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

export function hashSecret(value, length = 16) {
    if (!value) return null;
    return `sha256:${crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length)}`;
}

export function maskPotluckKey(key) {
    if (!key) {
        return { present: false, hash: null, prefix: null };
    }
    const text = String(key);
    return {
        present: true,
        hash: hashSecret(text),
        prefix: `${text.slice(0, 11)}...`
    };
}

export function sanitizeProviderName(name) {
    if (!name) return null;
    const text = String(name);
    const email = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
    if (email) {
        return `redacted-email:${crypto.createHash('sha256').update(email[0].toLowerCase()).digest('hex').slice(0, 8)}`;
    }
    if (text.length <= 24 && !/[A-Za-z0-9._~+/=-]{32,}/.test(text)) {
        return text;
    }
    return `redacted-name:${crypto.createHash('sha256').update(text).digest('hex').slice(0, 8)}`;
}

export function extractAccountEmail(...candidates) {
    for (const candidate of candidates) {
        if (!candidate) continue;
        const email = String(candidate).match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
        if (email) return email[0].toLowerCase();
    }
    return null;
}

export function normalizeUsage(usage = {}) {
    const normalized = usage?.cached_tokens != null && usage?.reasoning_tokens != null && usage?.prompt_tokens != null
        ? fromWireUsage(usage) : normalizeUsageCandidate(usage) || {};
    const promptTokens = toNumber(normalized.promptTokens);
    const cachedTokens = toNumber(normalized.cachedTokens);
    const reasoningTokens = toNumber(normalized.reasoningTokens);
    const completionTokens = toNumber(normalized.completionTokens);
    const totalTokens = toNumber(normalized.totalTokens) || promptTokens + completionTokens;
    return {
        promptTokens,
        cachedTokens,
        completionTokens,
        reasoningTokens,
        totalTokens,
        cacheHitRatio: promptTokens > 0 ? cachedTokens / promptTokens : 0
    };
}

function getBeijingParts(date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false
    }).formatToParts(date);
    const value = type => parts.find(part => part.type === type)?.value;
    return {
        date: `${value('year')}-${value('month')}-${value('day')}`,
        hour: value('hour') || '00'
    };
}

function sanitizePath(value) {
    if (!value) return null;
    return String(value).split('?')[0] || null;
}

function sanitizeDiagnosticCode(value) {
    if (value === undefined || value === null || value === '') return null;
    const text = String(value);
    return text.length <= 128 ? text : text.slice(0, 128);
}

function sanitizeDiagnosticMessage(value) {
    if (value === undefined || value === null || value === '') return { value: null, truncated: false };
    const sanitized = String(value);
    const encoded = Buffer.from(sanitized, 'utf8');
    if (encoded.length <= 2048) return { value: sanitized, truncated: false };
    return {
        value: encoded.subarray(0, 2048).toString('utf8').replace(/\uFFFD$/u, ''),
        truncated: true
    };
}

function normalizeFailure(context = {}) {
    const source = context.failure;
    if (!source || typeof source !== 'object') return null;
    const message = sanitizeDiagnosticMessage(source.message);
    return {
        source: source.source === 'internal' ? 'internal' : 'upstream',
        upstreamHttpStatus: Number.isFinite(Number(source.upstreamHttpStatus)) ? Number(source.upstreamHttpStatus) : null,
        code: sanitizeDiagnosticCode(source.code),
        type: sanitizeDiagnosticCode(source.type),
        message: message.value,
        requestId: sanitizeDiagnosticCode(source.requestId),
        ...(Number.isFinite(Date.parse(source.nextRecoveryTime)) ? {nextRecoveryTime:new Date(source.nextRecoveryTime).toISOString()} : {}),
        truncated: source.truncated === true || message.truncated
    };
}

function normalizeResponse(context = {}) {
    const source = context.response || {};
    const rawStatus = source.httpStatus ?? context.httpStatus;
    const httpStatus = rawStatus != null && Number.isInteger(Number(rawStatus)) ? Number(rawStatus) : null;
    const rawImageResult = source.hasImageResult ?? context.hasImageResult;
    const durationMs = normalizeDurationMs(source.durationMs, context.durationMs, context.runtime?.durationMs);
    const errorCode = sanitizeDiagnosticCode(source.errorCode ?? context.errorCode);
    const streaming = context.isStream === true || source.streamObserved === true;
    const streamTerminal = ['completed', 'failed', 'incomplete', 'unknown'].includes(source.streamTerminal) ? source.streamTerminal : 'unknown';
    const serverHttpStatus = [503, 504].includes(source.serverHttpStatus) ? source.serverHttpStatus
        : [context.errorClass, source.errorCode, context.failure?.code].includes('LUNA_DEADLINE_EXCEEDED') ? 504
        : [context.errorClass, context.failure?.code].includes('COORDINATION_UNAVAILABLE') ? 503 : null;
    const attempts = Array.isArray(context.requestAttempts) ? context.requestAttempts : getRequestAttempts(context.processedRequestBody);
    const last = attempts.at(-1);
    const upstreamTerminal = safeUpstreamTerminal(last);
    const upstreamOutcome = ['error', 'failed'].includes(last?.status) ? 'failed'
        : upstreamTerminal !== undefined ? upstreamTerminal === 'completed' ? 'success' : upstreamTerminal
        : last?.status === 'success' ? 'success' : 'unknown';
    const deliveryOutcome = (httpStatus >= 400 && upstreamOutcome === 'failed' && upstreamTerminal === 'unknown') || serverHttpStatus || streamTerminal === 'failed' || errorCode || upstreamTerminal === 'failed' ? 'failed'
        : source.clientAborted === true ? 'client_cancelled' : source.completed !== true ? 'incomplete'
        : streaming ? streamTerminal === 'completed' ? 'completed' : streamTerminal
        : upstreamTerminal !== undefined && upstreamTerminal !== 'completed' ? upstreamTerminal
        : httpStatus >= 200 && httpStatus < 300 ? 'completed' : 'failed';
    return {
        httpStatus,
        bytes: Math.max(0, toNumber(source.bytes ?? context.responseBytes)),
        completed: source.completed === true,
        clientAborted: serverHttpStatus ? false : source.clientAborted === true,
        hasImageResult: typeof rawImageResult === 'boolean' ? rawImageResult : null,
        durationMs,
        errorCode,
        serverHttpStatus,
        upstreamOutcome,
        ...(upstreamTerminal !== undefined ? { upstreamTerminal } : {}),
        deliveryOutcome,
        ...(streaming ? { streamObserved: source.streamObserved === true, streamTerminal, streamTerminalObserved: source.streamTerminalObserved === true,
            streamObservationComplete: source.streamObservationComplete === true, contentTruncated: source.contentTruncated === true } : {})
    };
}

function normalizeDurationMs(...candidates) {
    for (const candidate of candidates) {
        if (typeof candidate !== 'number' && typeof candidate !== 'string') continue;
        if (typeof candidate === 'string' && candidate.trim() === '') continue;
        const durationMs = Number(candidate);
        if (Number.isFinite(durationMs) && durationMs >= 0) return durationMs;
    }
    return null;
}

function normalizeRuntime(runtime = {}) {
    if (!runtime || typeof runtime !== 'object') return undefined;
    const stages = safeAuditStages(runtime.stages);
    const workerId = typeof runtime.workerId === 'string' && runtime.workerId.length <= 128 ? runtime.workerId : null;
    const requestKind = runtime.kind === 'image' || runtime.kind === 'model' ? runtime.kind : null;
    const outputBytes = Number.isFinite(Number(runtime.outputBytes)) && Number(runtime.outputBytes) >= 0 ? Number(runtime.outputBytes) : null;
    const backpressureMs = Number.isFinite(Number(runtime.backpressureMs)) && Number(runtime.backpressureMs) >= 0 ? Number(runtime.backpressureMs) : null;
    const metadata = runtime.metadata && typeof runtime.metadata === 'object' ? runtime.metadata : {};
    const policy = metadata.codexPolicy;
    const codexPolicy = policy && ['legacy', 'fixed'].includes(policy.identity) ? {
        identity: policy.identity,
        identityVersion: ['0.169.0', '0.175.0', '0.177.3'].includes(policy.identityVersion) ? policy.identityVersion : null,
        retryPolicy: policy.retryPolicy === 'strict' ? 'strict' : 'legacy',
        session: ['off', 'device', 'session', 'mapped', 'full'].includes(policy.session) ? policy.session : 'off',
        timeContext: policy.timeContext === 'native' ? 'native' : 'proxy'
    } : null;
    const group = metadata.codexGroupLimit;
    const codexGroupLimit = group && ['luna', 'nonLuna'].includes(group.group) ? {
        group: group.group, concurrencyLimit: Math.max(0, Number(group.concurrencyLimit) || 0),
        rpmLimit: Math.max(0, Number(group.rpmLimit) || 0), allowed: group.allowed === true,
        blockedGroup: ['luna', 'nonLuna'].includes(group.blockedGroup) ? group.blockedGroup : null
    } : null;
    const codexErrorClass = ['quota_exhausted', 'rate_limit', 'credential_invalid', 'overload', 'banned', 'verification_required', 'waf', 'safety_refusal', 'other'].includes(metadata.codexErrorClass)
        ? metadata.codexErrorClass : null;
    const timeContext = metadata.proxyTimeContext;
    const proxyTimeContext = timeContext && ['added', 'replaced', 'disabled', 'unbound', 'rejected'].includes(timeContext.action)
        ? Object.fromEntries(['action', 'proxyId', 'timezone', 'date', 'code'].filter(key => typeof timeContext[key] === 'string' && timeContext[key].length <= 128).map(key => [key, timeContext[key]]))
        : null;
    const readBytes = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null);
    const requestBody = {
        contentLength: readBytes(metadata.requestBodyContentLength),
        receivedBytes: readBytes(metadata.requestBodyReceivedBytes),
        complete: typeof metadata.requestBodyComplete === 'boolean' ? metadata.requestBodyComplete : null
    };
    const hasRequestBody = requestBody.contentLength !== null || requestBody.receivedBytes !== null || requestBody.complete !== null;
    if (!workerId && !requestKind && outputBytes === null && backpressureMs === null && !Object.keys(stages).length && !hasRequestBody && !proxyTimeContext && !codexPolicy && !codexGroupLimit && !codexErrorClass) return undefined;
    return { workerId, requestKind, outputBytes, backpressureMs, stages, ...(hasRequestBody ? { requestBody } : {}), ...(proxyTimeContext ? { proxyTimeContext } : {}),
        ...(codexPolicy ? { codexPolicy } : {}), ...(codexGroupLimit ? { codexGroupLimit } : {}), ...(codexErrorClass ? { codexErrorClass } : {}) };
}

function normalizeAttempts(context = {}) {
    const source = Array.isArray(context.requestAttempts)
        ? context.requestAttempts
        : getRequestAttempts(context.processedRequestBody);
    return source.slice(0, 50).map((attempt, index) => {
        const errorMessage = sanitizeDiagnosticMessage(attempt.errorMessage);
        return {
            attemptId: String(attempt.attemptId || `${context.requestId || 'request'}:${index + 1}`),
            sequence: index + 1,
            ...(attempt.usage ? { usage: normalizeUsageCandidate(attempt.usage) } : {}),
            startedAt: attempt.startedAt || null,
            completedAt: attempt.completedAt || null,
            durationMs: Number.isFinite(Number(attempt.durationMs)) ? Number(attempt.durationMs) : null,
            providerType: attempt.providerType || null,
            providerUuidHash: hashSecret(attempt.providerUuid),
            plannedModel: attempt.plannedModel || null,
            outboundModel: attempt.outboundModel || null,
            modelOverrideApplied: attempt.modelOverrideApplied === true,
            upstreamResponseModel: attempt.upstreamResponseModel || null,
            reasoningEffort: attempt.reasoningEffort || null,
            serviceTier: attempt.serviceTier || null,
            ...wireAuditFields(attempt),
            // [turn-state-disabled 2026-09-23] turnStateEnabled: attempt.turnStateEnabled === true,
            // turnStateSource: attempt.turnStateSource || null,
            // turnStateRequestLength: toNumber(attempt.turnStateRequestLength),
            // turnStateSkipReason: attempt.turnStateSkipReason || null,
            ...(attempt.codexPolicy ? { codexPolicy: normalizeRuntime({ metadata: { codexPolicy: attempt.codexPolicy } })?.codexPolicy } : {}),
            ...(attempt.codexGroupLimit ? { codexGroupLimit: normalizeRuntime({ metadata: { codexGroupLimit: attempt.codexGroupLimit } })?.codexGroupLimit } : {}),
            stream: typeof attempt.stream === 'boolean' ? attempt.stream : null,
            status: attempt.status || 'unknown',
            ...(safeUpstreamTerminal(attempt) !== undefined ? { upstreamTerminal: safeUpstreamTerminal(attempt) } : {}),
            ttftMs: typeof attempt.ttftMs === 'number' && Number.isFinite(attempt.ttftMs) ? attempt.ttftMs : null,
            reasoningProgress: typeof attempt.reasoningProgress === 'boolean' ? attempt.reasoningProgress : null,
            noContentReason: sanitizeDiagnosticCode(attempt.noContentReason),
            noContentRetryResult: sanitizeDiagnosticCode(attempt.noContentRetryResult),
            ...(['stream','stateful','tools','media','request_fields','request_shape','converted_shape','routing'].includes(attempt.protectionSkipped)
                ? { protectionSkipped: attempt.protectionSkipped } : {}),
            ...(['headers','duplicate_conflict','identity_conflict','output_usage','response_field','top_level_field','error',
                'active_envelope','active_usage','active_shape','active_state','active_tools','active_reasoning','active_format'].includes(attempt.protocolGuard)
                ? { protocolGuard: attempt.protocolGuard } : {}),
            replayDisabled: typeof attempt.replayDisabled === 'boolean' ? attempt.replayDisabled : null,
            noContentReplaySafety: ['content', 'side_effect', 'unknown_part', 'unknown_item', 'malformed_event',
                'unknown_metadata_field', 'unknown_terminal_field', 'unknown_event', 'known_metadata', 'pre_output_overload', 'no_output', 'incomplete_line']
                .includes(attempt.noContentReplaySafety) ? attempt.noContentReplaySafety : null,
            httpStatus: Number.isFinite(Number(attempt.httpStatus)) ? Number(attempt.httpStatus) : null,
            errorCode: sanitizeDiagnosticCode(attempt.errorCode),
            errorType: sanitizeDiagnosticCode(attempt.errorType),
            errorMessage: errorMessage.value,
            upstreamRequestId: sanitizeDiagnosticCode(attempt.upstreamRequestId),
            ...(attempt.imageEditSent === true ? {
                imageEditChild: toNumber(attempt.imageEditChild),
                cfRay: sanitizeDiagnosticCode(attempt.cfRay),
                server: sanitizeDiagnosticCode(attempt.server),
                proxyRouteChanged: attempt.proxyRouteChanged ?? null,
                publicEgressChanged: null,
                retryStopReason: sanitizeDiagnosticCode(attempt.retryStopReason)
            } : {}),
            errorTruncated: attempt.errorTruncated === true || errorMessage.truncated
        };
    });
}

function deriveStatus(context, response) {
    if (response.serverHttpStatus === 504) return { outcome: 'deadline_exceeded', httpStatus: response.httpStatus, serverHttpStatus: 504, errorClass: 'LUNA_DEADLINE_EXCEEDED' };
    if (response.serverHttpStatus === 503) return { outcome: 'failed', httpStatus: response.httpStatus, serverHttpStatus: 503, errorClass: 'COORDINATION_UNAVAILABLE' };
    if (context.outcome && context.outcome !== 'success') {
        return {
            outcome: context.outcome,
            httpStatus: response.httpStatus,
            errorClass: context.errorClass || null
        };
    }
    if (response.clientAborted) {
        return { outcome: 'client_aborted', httpStatus: response.httpStatus, errorClass: context.errorClass || 'client_aborted' };
    }
    if (response.httpStatus !== null && (response.httpStatus < 200 || response.httpStatus >= 300)) {
        return { outcome: 'http_error', httpStatus: response.httpStatus, errorClass: context.errorClass || `http_${response.httpStatus}` };
    }
    if (response.hasImageResult === false) {
        return { outcome: 'semantic_failure', httpStatus: response.httpStatus, errorClass: context.errorClass || 'missing_image_generation_result' };
    }
    if (response.upstreamTerminal === 'failed') return { outcome: 'upstream_error', httpStatus: response.httpStatus, errorClass: context.errorClass || response.errorCode || 'upstream_terminal_failed' };
    if (response.errorCode || response.streamTerminal === 'failed' || response.upstreamOutcome === 'failed') {
        return { outcome: 'stream_error', httpStatus: response.httpStatus, errorClass: context.errorClass || response.errorCode || 'upstream_stream_error' };
    }
    if (['incomplete', 'truncated', 'unknown'].includes(response.upstreamTerminal)) return { outcome: response.upstreamTerminal,
        httpStatus: response.httpStatus, errorClass: context.errorClass || `upstream_terminal_${response.upstreamTerminal}` };
    if (response.streamTerminal === 'incomplete') return { outcome: response.streamTerminalObserved ? 'incomplete' : 'unknown', httpStatus: response.httpStatus,
        errorClass: context.errorClass || (response.streamTerminalObserved ? 'upstream_stream_incomplete' : 'stream_terminal_missing') };
    if (response.streamTerminal === 'unknown') return { outcome: 'unknown', httpStatus: response.httpStatus, errorClass: context.errorClass || 'stream_terminal_unknown' };
    if (response.contentTruncated) return { outcome: 'truncated', httpStatus: response.httpStatus, errorClass: context.errorClass || 'stream_content_truncated' };
    if (response.completed && response.httpStatus !== null) {
        return { outcome: 'success', httpStatus: response.httpStatus, errorClass: context.errorClass || null };
    }
    return { outcome: 'http_error', httpStatus: response.httpStatus, errorClass: context.errorClass || 'incomplete_response' };
}

/**
 * 失败请求也要保留凭据归属：已使用 > 最后一次尝试 > 仅路由选中（未发出）> 选凭据前失败。
 */
export function resolveAuditAccountCandidate(context = {}) {
    if (context.providerUuid) return { uuid: context.providerUuid, attribution: 'used' };
    const attempts = Array.isArray(context.requestAttempts) ? context.requestAttempts : getRequestAttempts(context.processedRequestBody);
    const attemptUuid = [...attempts].reverse().find(attempt => attempt?.providerUuid)?.providerUuid;
    if (attemptUuid) return { uuid: attemptUuid, attribution: 'used' };
    const selectedUuid = context._codexRouting?.selectedProviderUuid;
    if (selectedUuid) return { uuid: selectedUuid, attribution: 'selected-not-sent' };
    return { uuid: null, attribution: 'none-before-selection' };
}

export function buildRequestAuditEvent(context = {}) {
    const timestamp = context.timestamp || new Date().toISOString();
    const date = new Date(timestamp);
    const beijing = getBeijingParts(date);
    const usage = normalizeUsage(context.usage);
    if (typeof context.usageKnown === 'boolean') usage.known = context.usageKnown;
    const actualModel = context.model || context.processedRequestBody?.model || context.originalRequestBody?.model || 'unknown';
    const requestedModel = context.originalRequestBody?.model || actualModel;
    const cacheAffinityScope = context._codexCacheAffinityScope || {};
    const cacheAffinityHashes = context._codexCacheAffinityHashes || {};
    const response = normalizeResponse(context);
    const failure = normalizeFailure(context);
    const runtime = normalizeRuntime(context.runtime);
    const derivedStatus = deriveStatus(context, response);
    const selectedProviderUuid = context._codexRouting?.selectedProviderUuid || null;
    const modelRouting = context._modelRouting || context._codexRouting || {};
    const sourceAvailability = compactAntigravitySourceAvailability(modelRouting.sourceAvailability);
    const actualProviderUuid = context.providerUuid || null;
    const consistencyStatus = selectedProviderUuid && actualProviderUuid
        ? selectedProviderUuid === actualProviderUuid ? 'consistent' : 'mismatch'
        : 'unverifiable';
    const routing = context._codexRouting || {};
    const accountCandidate = resolveAuditAccountCandidate(context);
    // selectedAccount 由调用方按 accountCandidate.uuid 解析；uuid 不一致时不采用，避免串号。
    const resolvedAccount = context.selectedAccount?.providerUuid === accountCandidate.uuid ? context.selectedAccount : {};
    const attempts = normalizeAttempts(context);
    // The stored attempts are capped; billing must still follow the final success.
    const sourceAttempts = Array.isArray(context.requestAttempts) ? context.requestAttempts : getRequestAttempts(context.processedRequestBody);
    const successIndex = sourceAttempts.findLastIndex(attempt => attempt?.status === 'success');
    const billingIndex = successIndex >= 0 ? successIndex : sourceAttempts.length - 1;
    const lastAttempt = attempts[billingIndex] || (billingIndex < 0 ? null
        : normalizeAttempts({ requestAttempts: [sourceAttempts[billingIndex]] })[0]);
    // Some adapters report only the failed first send in the attempt trace.
    // The usage hook then owns the provider of the successful fallback.
    const actualProvider = (successIndex >= 0 && lastAttempt?.providerType)
        || context.toProvider || context.provider || lastAttempt?.providerType || null;
    const codexContext = context.processedRequestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY] || {};
    const upstreamResponseModel = context.codexEvidence?.upstreamResponseModel
        || codexContext.upstreamResponseModel
        || lastAttempt?.upstreamResponseModel
        || null;
    const plannedModel = context._modelRouting?.actualModel
        || requestedModel;
    const outboundModel = lastAttempt?.outboundModel || actualModel;
    const mixedPricingModel = actualProvider === 'openaiResponses-custom'
        && context._modelRouting?.gptMixed?.selectedProviderType === 'openaiResponses-custom'
        ? context.usagePricingModel : null;
    const billingModel = tieredCodexBillingModel(outboundModel, lastAttempt?.serviceTier)
        || mixedPricingModel || (lastAttempt?.modelOverrideApplied ? upstreamResponseModel || outboundModel : actualModel);
    const estimatedCost = estimateUsageCost(usage, billingModel, { provider: actualProvider ?? undefined, trackDiagnostics: false, at: lastAttempt?.startedAt || timestamp });
    const hasExtendedRouting = [
        'spilloverCause', 'groupWaitMs', 'groupRetryCount', 'fallbackAttemptCount',
        'availabilityReason', 'candidateGroupId', 'candidateProviderCount', 'unavailableProviderCount'
    ].some(field => Object.prototype.hasOwnProperty.call(routing, field));

    const event = {
        schemaVersion: 7,
        eventId: context._runtimeEventId || context.eventId || null,
        timestamp,
        beijingDate: beijing.date,
        beijingHour: beijing.hour,
        requestId: context.requestId || context._monitorRequestId || null,
        ...(context.correlation ? { correlation: safeCorrelation(context.correlation) } : {}),
        ...(context.luna ? { luna: safeLuna(context.luna) } : {}),
        ...(context.lunaRouting ? { lunaRouting: safeLunaRouting(context.lunaRouting) } : {}),
        ...((runtime || context.correlation) ? { timeline: buildAuditTimeline(runtime, safeCorrelation(context.correlation), attempts) } : {}),
        prompt_cache_key_hash: cacheAffinityHashes.promptCacheKeyHash || hashSecret(cacheAffinityScope.promptCacheKey, 32),
        thread_id_hash: cacheAffinityHashes.threadIdHash || hashSecret(cacheAffinityScope.threadId, 32),
        session_id_hash: cacheAffinityHashes.sessionIdHash || hashSecret(cacheAffinityScope.sessionId, 32),
        request: {
            method: context.method || 'POST',
            path: sanitizePath(context.path || context.requestPath),
            normalizedPath: sanitizePath(context.normalizedPath),
            fromProvider: context.fromProvider || null,
            toProvider: actualProvider,
            model: actualModel,
            requestedModel,
            actualModel,
            plannedModel,
            outboundModel,
            upstreamResponseModel,
            modelMismatch: Boolean(upstreamResponseModel && outboundModel && upstreamResponseModel !== outboundModel),
            billingModel,
            stream: typeof context.isStream === 'boolean' ? context.isStream : null
        },
        network: {
            clientIp: context.clientIp || null,
            peerIp: context.peerIp || null,
            clientIpSource: context.clientIpSource || null,
            ...(context.mainlandPolicy ? {mainlandPolicy: context.mainlandPolicy} : {})
        },
        potluckKey: {
            ...(context.potluckApiKey
                ? maskPotluckKey(context.potluckApiKey)
                : {
                    present: Boolean(context.potluckKeyHash),
                    // Runtime hooks carry the edge coordinator's 32-hex identity.
                    // Persist the same audit fingerprint as maskPotluckKey().
                    hash: context.potluckKeyHash ? `sha256:${String(context.potluckKeyHash).replace(/^sha256:/, '').slice(0, 16)}` : null,
                    prefix: null
                }),
            name: context.potluckKeyData?.name || null
        },
        account: {
            providerUuidHash: hashSecret(accountCandidate.attribution === 'used' ? accountCandidate.uuid : null),
            accountEmail: extractAccountEmail(context.accountEmail, context.accountIdentity, context.providerName, resolvedAccount.accountEmail, resolvedAccount.providerName),
            providerNameHash: hashSecret(context.providerName || resolvedAccount.providerName),
            providerNameDisplay: sanitizeProviderName(context.providerName || resolvedAccount.providerName),
            attribution: accountCandidate.attribution
        },
        routing: {
            routingMode: ['pool', 'auto', 'fixed', 'restricted'].includes(context._codexRouting?.routingMode)
                ? context._codexRouting.routingMode
                : null,
            requestedPrimaryGroupId: context._codexRouting?.requestedPrimaryGroupId || null,
            selectedGroupId: context._codexRouting?.selectedGroupId || null,
            selectedProviderUuidHash: hashSecret(selectedProviderUuid),
            consistencyStatus,
            actualProviderGroupId: context._codexRouting?.actualProviderGroupId || null,
            providerSwitchCount: toNumber(context._codexRouting?.providerSwitchCount),
            modelFallbackFrom: modelRouting.modelFallbackFrom || null,
            modelFallbackTo: modelRouting.modelFallbackTo || null,
            modelFallbackReason: modelRouting.modelFallbackReason || null,
            ...(modelRouting.gptMixed ? { mixedRouting: {
                reason: modelRouting.gptMixed.reason,
                selectedProviderType: modelRouting.gptMixed.selectedProviderType,
                selectedProviderUuidHash: hashSecret(modelRouting.gptMixed.selectedProviderUuid),
                excluded: Object.entries(modelRouting.gptMixed.excluded || {}).map(([key, reason]) => {
                    const [providerType, uuid] = key.split(':');
                    return { providerType, providerUuidHash: hashSecret(uuid), reason };
                })
            } } : {}),
            ...(context._modelRouting ? {
                queueWaitMs: toNumber(modelRouting.queueWaitMs),
                fallbackAttemptCount: toNumber(modelRouting.fallbackAttemptCount),
                queueOutcome: modelRouting.queueOutcome || null,
                ...(sourceAvailability ? { sourceAvailability } : {})
            } : {}),
            spillover: context._codexRouting?.spillover === true,
            spilloverReason: context._codexRouting?.spilloverReason || null,
            assignmentMissing: context._codexRouting?.assignmentMissing === true,
            affinitySource: context._codexRouting?.affinitySource || null,
            hotShardApplied: context._codexRouting?.hotShardApplied === true,
            providerQueueWaitMs: toNumber(context.providerQueueWaitMs),
            providerQueueOutcome: ['direct','granted','timeout','cancelled','queue_full','claim_expired','coordination_lost'].includes(context.providerQueueOutcome) ? context.providerQueueOutcome : null,
            keyQueueWaitMs: toNumber(context._codexRouting?.keyQueueWaitMs),
            keyQueueOutcome: context._codexRouting?.keyQueueOutcome || null,
            keyCapacityExhausted: context._codexRouting?.keyCapacityExhausted === true,
            ...(hasExtendedRouting ? {
                spilloverCause: context._codexRouting?.spilloverCause || null,
                groupWaitMs: toNumber(context._codexRouting?.groupWaitMs),
                groupRetryCount: toNumber(context._codexRouting?.groupRetryCount),
                fallbackAttemptCount: toNumber(context._codexRouting?.fallbackAttemptCount),
                availabilityReason: context._codexRouting?.availabilityReason || null,
                candidateGroupId: context._codexRouting?.candidateGroupId || null,
                candidateProviderCount: toNumber(context._codexRouting?.candidateProviderCount),
                unavailableProviderCount: toNumber(context._codexRouting?.unavailableProviderCount)
            } : {})
        },
        cache: {
            clientPromptCacheKeyHash: context.cache?.clientPromptCacheKeyHash || null,
            finalPromptCacheKeyHash: context.cache?.finalPromptCacheKeyHash || null,
            keySource: ['client_explicit', 'shared_session', 'shared_template', 'local_fallback'].includes(context.cache?.keySource)
                ? context.cache.keySource
                : null,
            coordinationStatus: ['shared', 'degraded'].includes(context.cache?.coordinationStatus)
                ? context.cache.coordinationStatus
                : null,
            templateFingerprint: context.cache?.templateFingerprint || null,
            originalPrefixHashes: Array.isArray(context.cache?.originalPrefixHashes) ? context.cache.originalPrefixHashes : [],
            upstreamPrefixHashes: Array.isArray(context.cache?.upstreamPrefixHashes) ? context.cache.upstreamPrefixHashes : [],
            instructionsHash: context.cache?.instructionsHash || null,
            toolsHash: context.cache?.toolsHash || null,
            metadataHash: context.cache?.metadataHash || null,
            workerId: context.cache?.workerId || null
        },
        // [turn-state-disabled 2026-09-23] 审计事件中的 turnState 投影停用（缓存复用已下线）：
        // turnState: {
        //     enabled: lastAttempt?.turnStateEnabled === true,
        //     source: lastAttempt?.turnStateSource || null,
        //     requestLength: toNumber(lastAttempt?.turnStateRequestLength),
        //     responseLength: toNumber(
        //         context.codexEvidence?.turnStateResponseLength
        //         || (codexContext.downstreamCodexTurnState ? Buffer.byteLength(codexContext.downstreamCodexTurnState, 'utf8') : 0)
        //         || context.runtime?.metadata?.codexTurnStateResponseLength
        //     ),
        //     skipReason: lastAttempt?.turnStateSkipReason || null,
        //     cacheOutcome: context.codexEvidence?.turnStateCacheOutcome || codexContext.turnStateCacheOutcome || null,
        //     captured: context.codexEvidence?.turnStateCacheCaptured === true || codexContext.turnStateCacheCaptured === true
        // },
        parameters: {
            requestedReasoningEffort: context.originalRequestBody?.reasoning?.effort || context.originalRequestBody?.reasoning_effort || null,
            effectiveReasoningEffort: lastAttempt?.reasoningEffort || null,
            requestedServiceTier: context.originalRequestBody?.service_tier || null,
            effectiveServiceTier: lastAttempt?.serviceTier || null,
            ...wireAuditFields(lastAttempt)
        },
        cost: {
            usd: toNumber(estimatedCost.usd),
            actualUsd: toNumber(estimatedCost.actualUsd),
            estimatedUsd: toNumber(estimatedCost.estimatedUsd),
            estimatedPriceTokens: toNumber(estimatedCost.estimatedPriceTokens),
            missingPriceTokens: toNumber(estimatedCost.missingPriceTokens),
            pricingVersion: estimatedCost.pricingVersion || null,
            pricingSource: estimatedCost.pricingSource || null,
            priceMultiplier: Number.isFinite(Number(estimatedCost.priceMultiplier)) ? Number(estimatedCost.priceMultiplier) : 1
        },
        attempts,
        ...(context.codexGroupRejections?.length ? { codexGroupRejections: context.codexGroupRejections.slice(0, 50)
            .filter(item => ['luna', 'nonLuna'].includes(item.group)).map(item => ({
                providerUuidHash: hashSecret(item.providerUuid), group: item.group,
                concurrencyLimit: Math.max(0, Number(item.concurrencyLimit) || 0), rpmLimit: Math.max(0, Number(item.rpmLimit) || 0),
                reason: item.reason === 'rpm' ? 'rpm' : 'concurrency', phase: item.phase === 'send' ? 'send' : 'selection'
            })) } : {}),
        ...(context.providerRpmRejections?.length ? { providerRpmRejections: context.providerRpmRejections.map(item => ({
            providerType: item.providerType, providerUuidHash: hashSecret(item.providerUuid),
            code: item.code, phase: item.phase || 'send', limit: item.limit, used: item.used, retryAfterMs: item.retryAfterMs
        })) } : {}),
        ...(context.providerPolicyRejections?.length ? { providerPolicyRejections: context.providerPolicyRejections.map(item => ({
            providerType: item.providerType, providerUuidHash: hashSecret(item.providerUuid),
            code: item.code, reason: item.reason
        })) } : {}),
        status: {
            ...derivedStatus,
            retryCount: toNumber(context.retryCount),
            cooldownApplied: Boolean(context.cooldownApplied)
        },
        ...(failure ? { failure } : {}),
        response,
        ...(runtime ? { runtime } : {}),
        usage
    };
    event.capture = captureStatus(event);
    return event;
}
