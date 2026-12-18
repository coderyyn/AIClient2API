import { OFFICIAL_DIRECT_NO_OUTPUT_FAILURE } from '../services/openai-official-direct.js';
import { CODEX_STREAM_SETTLEMENT } from '../utils/codex-stream-settlement.js';
import { extractUsage, mergeUsage, mergeAttemptUsage, billedAttemptMetadata, toWireUsage } from '../utils/usage-normalizer.js';
import { createHash } from 'crypto';
import { buildRequestFingerprint } from '../plugins/request-audit/fingerprint.js';
import { compactAntigravitySourceAvailability } from '../utils/gemini-diagnostics.js';
import { getRequestAttempts } from '../utils/request-attempts.js';
import { compactQualityBusinessStamp } from './native-quality-business-source.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../providers/openai/codex-fingerprint.js';
import { safeAuditStages, safeLuna, safeLunaRouting, safeCorrelation, safeUpstreamTerminal } from '../plugins/request-audit/request-diagnostics.js';

function hashSecret(value, length = 32) {
    if (!value) return null;
    return `sha256:${createHash('sha256').update(String(value)).digest('hex').slice(0, length)}`;
}

function compactAffinityHashes(scope) {
    if (!scope || typeof scope !== 'object') return undefined;
    const hashes = {
        promptCacheKeyHash: hashSecret(scope.promptCacheKey),
        threadIdHash: hashSecret(scope.threadId),
        sessionIdHash: hashSecret(scope.sessionId)
    };
    return Object.values(hashes).some(Boolean) ? hashes : undefined;
}

function stableRuntimeEventId(message = {}) {
    const context = message.args?.[0] || {};
    const requestId = context.requestId || context._monitorRequestId;
    if (!requestId) return null;
    const epoch = process.env.RUNTIME_DEPLOYMENT_EPOCH || 'default';
    const sourceWorkerId = process.env.RUNTIME_WORKER_ID || 'standalone';
    return `runtime:${createHash('sha256')
        .update(`${epoch}\0${sourceWorkerId}\0${message.hookName || 'unknown'}\0${requestId}`)
        .digest('hex')}`;
}

function containsImage(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    if (typeof value.b64_json === 'string' && value.b64_json) return true;
    if (typeof value.url === 'string' && value.url.startsWith('data:image/')) return true;
    if (value.type === 'image_generation_call' && typeof value.result === 'string') return true;
    return Object.values(value).some(item => Array.isArray(item)
        ? item.some(child => containsImage(child, seen))
        : containsImage(item, seen));
}

function compactModelRouting(routing) {
    if (!routing || typeof routing !== 'object') return undefined;
    const sourceAvailability = compactAntigravitySourceAvailability(routing.sourceAvailability);
    return {
        requestedModel: routing.requestedModel || null,
        actualModel: routing.actualModel || null,
        modelFallbackFrom: routing.modelFallbackFrom || null,
        modelFallbackTo: routing.modelFallbackTo || null,
        modelFallbackReason: routing.modelFallbackReason || null,
        queueWaitMs: Math.max(0, Number(routing.queueWaitMs) || 0),
        fallbackAttemptCount: Math.max(0, Number(routing.fallbackAttemptCount) || 0),
        queueOutcome: routing.queueOutcome || null,
        ...(routing.gptMixed ? { gptMixed: {
            reason: routing.gptMixed.reason,
            selectedProviderType: routing.gptMixed.selectedProviderType,
            selectedProviderUuid: routing.gptMixed.selectedProviderUuid,
            ...(routing.gptMixed.catalogQualified === true ? { catalogQualified: true } : {}),
            excluded: routing.gptMixed.excluded
        } } : {}),
        ...(sourceAvailability ? { sourceAvailability } : {})
    };
}

function compactCodexRouting(routing) {
    if (!routing || typeof routing !== 'object') return undefined;
    return {
        routingMode: ['pool', 'auto', 'fixed', 'restricted'].includes(routing.routingMode)
            ? routing.routingMode
            : null,
        requestedPrimaryGroupId: routing.requestedPrimaryGroupId || null,
        selectedGroupId: routing.selectedGroupId || null,
        selectedProviderUuid: routing.selectedProviderUuid || null,
        actualProviderGroupId: routing.actualProviderGroupId || null,
        providerSwitchCount: Math.max(0, Number(routing.providerSwitchCount) || 0),
        modelFallbackFrom: routing.modelFallbackFrom || null,
        modelFallbackTo: routing.modelFallbackTo || null,
        modelFallbackReason: routing.modelFallbackReason || null,
        spillover: routing.spillover === true,
        spilloverReason: routing.spilloverReason || null,
        spilloverCause: routing.spilloverCause || null,
        groupWaitMs: Math.max(0, Number(routing.groupWaitMs) || 0),
        groupRetryCount: Math.max(0, Number(routing.groupRetryCount) || 0),
        fallbackAttemptCount: Math.max(0, Number(routing.fallbackAttemptCount) || 0),
        availabilityReason: routing.availabilityReason || null,
        candidateGroupId: routing.candidateGroupId || null,
        candidateProviderCount: Math.max(0, Number(routing.candidateProviderCount) || 0),
        unavailableProviderCount: Math.max(0, Number(routing.unavailableProviderCount) || 0),
        assignmentMissing: routing.assignmentMissing === true,
        affinitySource: routing.affinitySource || null,
        hotShardApplied: routing.hotShardApplied === true
    };
}

function compactMetadata(context = {}) {
    const bodyMetadata = context.runtime?.metadata && typeof context.runtime.metadata === 'object'
        ? Object.fromEntries(['requestBodyContentLength', 'requestBodyReceivedBytes', 'requestBodyComplete']
            .filter(name => context.runtime.metadata[name] !== undefined && context.runtime.metadata[name] !== null)
            .map(name => [name, context.runtime.metadata[name]]))
        : undefined;
    const runtime = context.runtime && typeof context.runtime === 'object' ? {
        workerId: typeof context.runtime.workerId === 'string' ? context.runtime.workerId : undefined,
        kind: context.runtime.kind === 'image' || context.runtime.kind === 'model' ? context.runtime.kind : undefined,
        durationMs: Number.isFinite(Number(context.runtime.durationMs)) && Number(context.runtime.durationMs) >= 0 ? Number(context.runtime.durationMs) : undefined,
        outputBytes: Number.isFinite(Number(context.runtime.outputBytes)) && Number(context.runtime.outputBytes) >= 0 ? Number(context.runtime.outputBytes) : undefined,
        backpressureMs: Number.isFinite(Number(context.runtime.backpressureMs)) && Number(context.runtime.backpressureMs) >= 0 ? Number(context.runtime.backpressureMs) : undefined,
        stages: context.runtime.stages ? safeAuditStages(context.runtime.stages) : undefined,
        metadata: bodyMetadata && Object.keys(bodyMetadata).length ? bodyMetadata : undefined
    } : undefined;
    const metadata = {
        requestId: context.requestId || context._monitorRequestId || null,
        _monitorRequestId: context._monitorRequestId || context.requestId || null,
        correlation: safeCorrelation(context.correlation),
        luna: safeLuna(context.luna),
        lunaRouting: safeLunaRouting(context.lunaRouting),
        _requestAuditLifecycle: context._requestAuditLifecycle === true,
        model: context.model || null,
        usagePricingModel: context.usagePricingModel || null,
        fromProvider: context.fromProvider || null,
        toProvider: context.toProvider || null,
        potluckApiKey: context.potluckApiKey || null,
        potluckKeyHash: context.potluckKeyHash || null,
        mainlandPolicy: context.mainlandPolicy ? { allowed:context.mainlandPolicy.allowed === true,code:context.mainlandPolicy.code,version:context.mainlandPolicy.version,sha256:context.mainlandPolicy.sha256,...(context.mainlandPolicy.allowlistSha256?{allowlistSha256:context.mainlandPolicy.allowlistSha256,asn:context.mainlandPolicy.asn}:{}) } : undefined,
        potluckKeyData: context.potluckKeyData?.name ? { name: context.potluckKeyData.name } : undefined,
        potluckQuotaReservationId: context.potluckQuotaReservationId || null,
        potluckQuotaMode: context.potluckQuotaMode || null,
        _codexRouting: compactCodexRouting(context._codexRouting),
        _codexCacheAffinityHashes: compactAffinityHashes(context._codexCacheAffinityScope),
        _modelRouting: compactModelRouting(context._modelRouting),
        providerRpmRejections: context.providerRpmRejections?.map(item => ({
            providerType: item.providerType, providerUuid: item.providerUuid, code: item.code,
            phase: item.phase, limit: item.limit, used: item.used, retryAfterMs: item.retryAfterMs
        })),
        providerPolicyRejections: context.providerPolicyRejections?.map(item => ({
            providerType: item.providerType, providerUuid: item.providerUuid, code: item.code, reason: item.reason
        })),
        originalRequestBody: context.originalRequestBody?.model
            ? {
                model: context.originalRequestBody.model,
                reasoning: context.originalRequestBody.reasoning,
                reasoning_effort: context.originalRequestBody.reasoning_effort,
                service_tier: context.originalRequestBody.service_tier
            }
            : undefined,
        processedRequestBody: context.processedRequestBody?.model
            ? { model: context.processedRequestBody.model }
            : undefined,
        requestAttempts: (Array.isArray(context.requestAttempts)
            ? context.requestAttempts
            : getRequestAttempts(context.processedRequestBody)).map(attempt => {
                const upstreamTerminal = safeUpstreamTerminal(attempt);
                return upstreamTerminal === undefined ? attempt : { ...attempt, upstreamTerminal };
            }),
        qualityBusinessStamp: compactQualityBusinessStamp(context.qualityBusinessStamp),
        codexEvidence: context.processedRequestBody?.[CODEX_FINGERPRINT_CONTEXT_KEY] ? {
            upstreamResponseModel: context.processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY].upstreamResponseModel || null,
            // [turn-state-disabled 2026-09-23] turnStateCacheOutcome: context.processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY].turnStateCacheOutcome || null,
            // turnStateCacheCaptured: context.processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY].turnStateCacheCaptured === true,
            // turnStateResponseLength: context.processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY].downstreamCodexTurnState
            //     ? Buffer.byteLength(context.processedRequestBody[CODEX_FINGERPRINT_CONTEXT_KEY].downstreamCodexTurnState, 'utf8')
            //     : 0
        } : undefined,
        isStream: typeof context.isStream === 'boolean' ? context.isStream : undefined,
        method: context.method || null,
        path: context.path || null,
        normalizedPath: context.normalizedPath || null,
        ...(context.REQUEST_AUDIT_NETWORK_METADATA_ENABLED === true ? {
            clientIp: context.clientIp || null,
            peerIp: context.peerIp || null,
            clientIpSource: context.clientIpSource || null
        } : {}),
        response: context.response ? {
            httpStatus: context.response.httpStatus ?? context.response.statusCode,
            bytes: context.response.bytes,
            completed: context.response.completed,
            clientAborted: context.response.clientAborted,
            serverHttpStatus: [503, 504].includes(context.response.serverHttpStatus) ? context.response.serverHttpStatus : undefined,
            streamObserved: typeof context.response.streamObserved === 'boolean' ? context.response.streamObserved : undefined,
            streamTerminalObserved: typeof context.response.streamTerminalObserved === 'boolean' ? context.response.streamTerminalObserved : undefined,
            streamTerminal: ['completed', 'failed', 'incomplete', 'unknown'].includes(context.response.streamTerminal) ? context.response.streamTerminal : undefined,
            streamObservationComplete: typeof context.response.streamObservationComplete === 'boolean' ? context.response.streamObservationComplete : undefined,
            contentTruncated: typeof context.response.contentTruncated === 'boolean' ? context.response.contentTruncated : undefined,
            hasImageResult: context.response.hasImageResult,
            durationMs: Number.isFinite(Number(context.response.durationMs)) && Number(context.response.durationMs) >= 0 ? Number(context.response.durationMs) : undefined,
            errorCode: context.response.errorCode,
            ...(['settle', 'release'].includes(context.response[CODEX_STREAM_SETTLEMENT])
                ? { codexStreamSettlement: context.response[CODEX_STREAM_SETTLEMENT] } : {}),
            ...(context.response[OFFICIAL_DIRECT_NO_OUTPUT_FAILURE] === true
                ? { errorClass: 'official_direct_no_output_failure' } : {})
        } : undefined,
        runtime,
        outcome: context.outcome || null,
        retryCount: context.retryCount ?? null,
        failure: context.failure && typeof context.failure === 'object' ? {
            source: context.failure.source === 'internal' ? 'internal' : 'upstream',
            upstreamHttpStatus: Number.isFinite(Number(context.failure.upstreamHttpStatus)) ? Number(context.failure.upstreamHttpStatus) : null,
            code: context.failure.code ? String(context.failure.code).slice(0, 128) : null,
            type: context.failure.type ? String(context.failure.type).slice(0, 128) : null,
            message: context.failure.message ? String(context.failure.message).slice(0, 2048) : null,
            requestId: context.failure.requestId ? String(context.failure.requestId).slice(0, 128) : null,
            ...(Number.isFinite(Date.parse(context.failure.nextRecoveryTime)) ? {nextRecoveryTime:new Date(context.failure.nextRecoveryTime).toISOString()} : {}),
            truncated: context.failure.truncated === true
        } : undefined,
        errorClass: context.errorClass || null
    };

    for (const key of ['providerUuid', 'providerName', 'accountIdentity', 'accountEmail']) {
        if (context[key] !== undefined && context[key] !== null && context[key] !== '') metadata[key] = context[key];
    }
    if (metadata.response) {
        metadata.response = Object.fromEntries(Object.entries(metadata.response).filter(([, value]) => value !== undefined));
    }
    return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

export class RuntimeHookBridge {
    constructor({ send, durableTransport = null, maxPending = 1000, pendingRequestLimit = 10000, pendingRequestTtlMs = 15 * 60_000 }) {
        this.send = send;
        this.durableTransport = durableTransport;
        this.pending = new Map();
        this.maxPending = Math.max(1, Number(maxPending) || 1);
        this.pendingRequestLimit = Math.max(1, Number(pendingRequestLimit) || 1);
        this.pendingRequestTtlMs = Math.max(1000, Number(pendingRequestTtlMs) || 1000);
        this.pendingEvicted = 0;
        this.pendingExpired = 0;
        this.outbound = new Map();
        this.dropped = 0;
        this.backpressured = 0;
    }

    async _send(message) {
        const eventId = message.eventId || stableRuntimeEventId(message) || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const outbound = {
            ...message,
            eventId,
            // Stored on the durable envelope, never inferred from an eventId
            // or supplied by a caller replaying old metadata.
            usageProducerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH || null,
            sourceWorkerId: process.env.RUNTIME_WORKER_ID || null,
            createdAt: new Date().toISOString()
        };
        const tracked = this.outbound.size < this.maxPending;
        if (tracked) this.outbound.set(eventId, outbound);
        else this.backpressured += 1;
        try {
            if (this.durableTransport) {
                const durableEvent = {
                    ...outbound,
                    args: (outbound.args || []).map(arg => {
                        if (!arg || typeof arg !== 'object' || !arg.potluckApiKey) return arg;
                        const { potluckApiKey, ...rest } = arg;
                        return { ...rest, potluckKeyHash: hashSecret(potluckApiKey, 16) };
                    })
                };
                const durableResult = await this.durableTransport.publish(durableEvent);
                if (durableResult?.streamId) outbound.streamId = durableResult.streamId;
                // Local standalone transports can append directly to their
                // durable store and return an explicit acknowledgement. Do
                // not retain such events in the IPC retry map: there is no
                // control worker that could send the normal ACK frame.
                if (tracked && durableResult?.acknowledged === true) await this.ack(eventId);
            }
        } catch (error) {
            if (tracked) this.outbound.delete(eventId);
            throw error;
        }
        if (!this.durableTransport) this.send?.(outbound);
        return true;
    }

    async ack(eventId) {
        const deleted = this.outbound.delete(eventId);
        await this.durableTransport?.acknowledge?.(eventId);
        return deleted;
    }

    retryUnacked() {
        if (this.durableTransport) return;
        for (const message of this.outbound.values()) this.send(message);
    }

    _sweepPending(now = Date.now()) {
        for (const [requestId, value] of this.pending) {
            if (now - Number(value.updatedAt || now) < this.pendingRequestTtlMs) break;
            this.pending.delete(requestId);
            this.pendingExpired += 1;
        }
    }

    _rememberPending(requestId, value) {
        if (!requestId) return;
        this._sweepPending();
        this.pending.delete(requestId);
        this.pending.set(requestId, { ...value, updatedAt: Date.now() });
        while (this.pending.size > this.pendingRequestLimit) {
            this.pending.delete(this.pending.keys().next().value);
            this.pendingEvicted += 1;
        }
    }

    snapshot() {
        this._sweepPending();
        const oldestCreatedAt = [...this.outbound.values()].map(item => Date.parse(item.createdAt)).filter(Number.isFinite).sort()[0];
        return {
            pending: this.outbound.size,
            dropped: this.dropped,
            backpressured: this.backpressured,
            maxPending: this.maxPending,
            pendingRequests: this.pending.size,
            pendingEvicted: this.pendingEvicted,
            pendingExpired: this.pendingExpired,
            oldestPendingAgeMs: oldestCreatedAt ? Math.max(0, Date.now() - oldestCreatedAt) : 0,
            ...(this.durableTransport?.snapshot?.() || {})
        };
    }

    async handle(hookName, context = {}) {
        const requestId = context.requestId || context._monitorRequestId;
        if (hookName === 'onUpstreamRequestPrepared') {
            if (!requestId) return;
            const current = this.pending.get(requestId) || { metadata: {}, usage: {}, hasImage: false };
            const originalFingerprint = buildRequestFingerprint({ originalRequestBody: context.originalRequestBody });
            const upstreamFingerprint = buildRequestFingerprint({ processedRequestBody: context.upstreamRequestBody });
            current.metadata = {
                ...current.metadata,
                cache: {
                    clientPromptCacheKeyHash: hashSecret(context.clientPromptCacheKey),
                    finalPromptCacheKeyHash: hashSecret(context.finalPromptCacheKey),
                    keySource: context.cacheKeySource || null,
                    coordinationStatus: context.cacheCoordinationStatus || null,
                    templateFingerprint: context.templateFingerprint || null,
                    originalPrefixHashes: originalFingerprint.prefixHashes,
                    upstreamPrefixHashes: upstreamFingerprint.prefixHashes,
                    instructionsHash: upstreamFingerprint.instructionsHash,
                    toolsHash: upstreamFingerprint.toolsHash,
                    metadataHash: upstreamFingerprint.metadataHash,
                    workerId: context.workerId || process.env.RUNTIME_WORKER_ID || null
                }
            };
            this._rememberPending(requestId, current);
            return;
        }
        if (hookName === 'onStreamChunk') {
            if (!requestId) return;
            const current = this.pending.get(requestId) || { metadata: compactMetadata(context), usage: {}, hasImage: false };
            current.metadata = { ...current.metadata, ...compactMetadata(context) };
            Object.assign(current, mergeAttemptUsage(current, extractUsage(context.nativeChunk, context.chunkToSend), context.usageAttempt));
            current.hasImage ||= containsImage(context.nativeChunk) || containsImage(context.chunkToSend);
            this._rememberPending(requestId, current);
            return;
        }

        if (hookName === 'onUnaryResponse') {
            if (!requestId) return;
            const usage = extractUsage(context.nativeResponse, context.clientResponse);
            const current = this.pending.get(requestId) || { metadata: {}, usage: {}, hasImage: false };
            this._rememberPending(requestId, {
                ...mergeAttemptUsage(current, usage, context.usageAttempt),
                metadata: { ...current.metadata, ...compactMetadata(context) },
                hasImage: current.hasImage || containsImage(context.nativeResponse) || containsImage(context.clientResponse)
            });
            return;
        }

        if (hookName === 'onContentGenerated') {
            const pending = this.pending.get(requestId) || { metadata: {}, usage: {}, hasImage: false };
            const metadata = {
                ...pending.metadata,
                ...compactMetadata(context),
                ...billedAttemptMetadata(pending),
                _runtimeUsage: toWireUsage(pending.usage),
                _runtimeUsageKnown: pending.usageKnown === true,
                ...(pending.usageAttempts ? { _runtimeUsageAttempts: pending.usageAttempts } : {}),
                _runtimeHasImage: pending.hasImage
            };
            await this._send({ type: 'runtime_hook', hookName, args: [metadata] });
            if (context._requestAuditLifecycle === true && requestId) {
                const { _runtimeUsage, _runtimeHasImage, ...retainedMetadata } = metadata;
                this._rememberPending(requestId, { ...pending, metadata: retainedMetadata });
            } else {
                this.pending.delete(requestId);
            }
            return;
        }

        if (hookName === 'onRequestCompleted') {
            const pending = this.pending.get(requestId);
            const metadata = {
                ...(pending?.metadata || {}),
                ...compactMetadata(context),
                ...billedAttemptMetadata(pending),
                _runtimeUsageKnown: pending?.usageKnown === true,
                ...(pending ? {
                    _runtimeUsage: toWireUsage(pending.usage),
                    ...(pending.usageAttempts ? { _runtimeUsageAttempts: pending.usageAttempts } : {}),
                    _runtimeHasImage: pending.hasImage
                } : {})
            };
            await this._send({ type: 'runtime_hook', hookName, args: [metadata] });
            if (pending) this.pending.delete(requestId);
        }
    }

    async drain({ timeoutMs = 30000, pollIntervalMs = 25 } = {}) {
        const deadline = Date.now() + timeoutMs;
        do {
            this.retryUnacked();
            await this.durableTransport?.flushSpool?.();
            const snapshot = this.snapshot();
            if (snapshot.pending === 0 && Number(snapshot.spooled || 0) === 0) {
                return { drained: true, pending: 0, spooled: 0 };
            }
            await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
        } while (Date.now() < deadline);
        const snapshot = this.snapshot();
        return { drained: false, pending: snapshot.pending, spooled: Number(snapshot.spooled || 0) };
    }
}
