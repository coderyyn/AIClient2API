import { sanitizeRequestPathForLog } from '../utils/log-sanitizer.js';
import { isEdgeAdmissionProtectedRequest } from '../utils/edge-admission-path.js';
export { isEdgeAdmissionProtectedRequest } from '../utils/edge-admission-path.js';
import { registerAuditCapture } from '../plugins/request-audit/capture-runtime.js';
import { attachCapture } from '../utils/request-io-capture.js';
import { mainlandRequired, evaluateKeyIpPolicy } from '../utils/mainland-country-policy.js';
import { requiresManagementAuthentication, isOnlinePluginInstallPath, onlinePluginInstallationEnabled, rejectOnlinePluginInstall } from '../utils/management-access-policy.js';
import { checkAuth } from '../ui-modules/auth.js';
import deepmerge from '../vendor/deepmerge/index.js';
import logger from '../utils/logger.js';
import { isSafePluginRequestPath } from '../core/plugin-security.js';
import requestContext, { accumulateRoutingWait } from '../utils/context.js';
import { handleError, getClientIp, getRequestBody } from '../utils/common.js';
import { handleUIApiRequests, serveStaticFiles } from '../services/ui-manager.js';
import { isUIPath, isUIApiPath } from '../utils/ui-utils.js';
import { handleAPIRequests } from '../services/api-manager.js';
import { getApiService, getProviderStatus } from '../services/service-manager.js';
import { getProviderPoolManager } from '../services/service-manager.js';
import { captureOfficialDirectEntry, officialDirectFailureWithoutOutput, OFFICIAL_DIRECT_NO_OUTPUT_FAILURE } from '../services/openai-official-direct.js';
import { MODEL_PROVIDER } from '../utils/constants.js';
import { getRegisteredProviders, isRegisteredProvider } from '../providers/adapter.js';
import { countTokensAnthropic } from '../utils/token-utils.js';
import { PROMPT_LOG_FILENAME } from '../core/config-manager.js';
import { getPluginManager } from '../core/plugin-manager.js';
import { ensureRequestId } from '../utils/request-id.js';
import { handleGrokAssetsProxy } from '../utils/grok-assets-proxy.js';
import { instrumentResponseForAudit } from '../utils/request-audit-lifecycle.js';
import { runtimeMetrics } from '../runtime/runtime-metrics.js';
import { beginQualityCompletion } from '../runtime/native-quality-business-source.js';
import { formatSuccessLog } from '../runtime/success-log.js';
import { extractApiKey, hashKeyId } from '../edge-auth/edge-auth-service.js';
import { extractPotluckKey } from '../plugins/api-potluck/middleware.js';
import { getKeyEdgeAdmissionMode, getKeyAllowAnyPublicIp, getKeyConfigSyncState, isTrustedColdKeyValidation } from '../plugins/api-potluck/key-manager.js';
import { getProviderLeaseScope, closeProviderLeaseScope } from '../runtime/provider-lease-scope.js';
import { completeOpenAIQuotaBusiness } from '../services/openai-quota-recovery.js';
import { readTrustedIngress } from '../edge-auth/ingress-context.js';
import { observeStreamDelivery } from '../plugins/request-audit/stream-delivery.js';
import { codexStreamSettlement, CODEX_STREAM_SETTLEMENT } from '../utils/codex-stream-settlement.js';
import { safeLuna, safeLunaRouting } from '../plugins/request-audit/request-diagnostics.js';

function logRequestCompletion(completion, config = {}) {
    if (!completion) return;
    try {
        const formatted = formatSuccessLog(completion, {
            mode: process.env.REQUEST_SUCCESS_LOG_MODE ?? config.REQUEST_SUCCESS_LOG_MODE,
            sampleRate: process.env.REQUEST_SUCCESS_LOG_SAMPLE_RATE ?? config.REQUEST_SUCCESS_LOG_SAMPLE_RATE
        });
        if (formatted) logger.info(`[Request Completed] ${formatted}`);
    } catch {
        // Performance diagnostics must never affect request handling.
    }
}

function getChunkBytes(chunk) {
    if (chunk === undefined || chunk === null) return 0;
    if (typeof chunk === 'function') return 0;
    return typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk.byteLength || chunk.length || 0);
}

function instrumentResponseMetrics(res, runtimeRequest) {
    if (!res || res.__runtimeMetricsInstrumented) return;
    res.__runtimeMetricsInstrumented = true;
    if (typeof res.write === 'function') {
        const write = res.write.bind(res);
        res.write = (chunk, ...args) => {
            runtimeRequest.addOutputBytes(getChunkBytes(chunk));
            return write(chunk, ...args);
        };
    }
    if (typeof res.end === 'function') {
        const end = res.end.bind(res);
        res.end = (chunk, ...args) => {
            runtimeRequest.addOutputBytes(getChunkBytes(chunk));
            runtimeRequest.mark('responseFinalizeMs');
            return end(chunk, ...args);
        };
    }
}

function isAuditableModelRequest(method, path) {
    const value = String(path || '');
    const route = value.replace(/^\/(?:[^/]+)\/(?=v1(?:beta)?\/)/, '/');
    if (method === 'GET') return route === '/v1/models' || route === '/v1beta/models';
    if (method !== 'POST') return false;
    if (/^\/v1\/(?:chat\/completions|responses|messages|images\/(?:generations|edits))$/.test(route)) return true;
    // Match the actual dispatchers, which accept embedded Gemini paths and
    // count_tokens suffixes. Every accepted model route must cross this gate.
    if (route.includes('/count_tokens')) return true;
    return /\/v1beta\/models\/.+?:(?:generateContent|streamGenerateContent)/.test(route);
}

function edgeAdmissionRequired() {
    return process.env.EDGE_ADMISSION_ENABLED === 'true' && process.env.EDGE_ADMISSION_REQUIRED === 'true';
}

function edgeLeaseMatchesKey(apiKey, keyHash) {
    if (!apiKey?.startsWith('maki_')) return true;
    const expectedHash = hashKeyId(apiKey).toLowerCase();
    const normalizedHash = keyHash.replace(/^sha256:/i, '').toLowerCase();
    return expectedHash === normalizedHash || expectedHash.slice(0, 16) === normalizedHash;
}

function validateEdgeAdmissionHeaders(req, method, path) {
    if (process.env.EDGE_ADMISSION_ENABLED !== 'true' || !isEdgeAdmissionProtectedRequest(method, path)) return null;
    const keyHash = String(req.headers['x-edge-key-hash'] || '');
    const leaseId = String(req.headers['x-edge-lease-id'] || '');
    const requestId = String(req.headers['x-edge-request-id'] || req.headers['x-request-id'] || '');
    const mode = String(req.headers['x-edge-lease-mode'] || 'enforce');
    const apiKey = extractApiKey(req.headers, req.url);
    const wellFormed = /^(?:sha256:)?[a-f0-9]{16,64}$/i.test(keyHash) && leaseId && leaseId.length <= 128 && requestId;
    if (!edgeAdmissionRequired()) {
        // Optional mode verifies for limiter bypass; failed non-queued verification falls back to the application limiter.
        // Queued leases must still wait, and cleanup always owns the original lease.
        // Malformed or unrelated headers cannot create a limiter bypass.
        if (!wellFormed || !edgeLeaseMatchesKey(apiKey, keyHash)) return null;
        return { keyHash, leaseId, requestId, mode, trackOnly: true };
    }
    // Keys without Edge Admission get no lease; only the key's own policy may waive it.
    if (!leaseId && mode === 'disabled' && apiKey?.startsWith('maki_') && getKeyEdgeAdmissionMode(apiKey) !== 'enforce') return null;
    if (!keyHash || !/^(?:sha256:)?[a-f0-9]{16,64}$/i.test(keyHash) || !leaseId || leaseId.length > 128 || !requestId) {
        return { statusCode: 403, body: { error: { message: 'Valid Edge Admission lease is required', code: 'EDGE_LEASE_REQUIRED' } } };
    }
    if (!edgeLeaseMatchesKey(apiKey, keyHash)) {
        return { statusCode: 403, body: { error: { message: 'Edge Admission key mismatch', code: 'EDGE_LEASE_KEY_MISMATCH' } } };
    }
    return { keyHash, leaseId, requestId, mode: String(req.headers['x-edge-lease-mode'] || 'enforce') };
}

async function edgeAdmissionCall(path, options = {}, signal = null, timeoutMs = 2000) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const base = process.env.EDGE_AUTH_INTERNAL_URL || 'http://127.0.0.1:18081';
    try {
        const response = await fetch(`${base}${path}`, { ...options, signal: controller.signal });
        return { response, body: await response.json() };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

const edgeLeaseError = (statusCode = 503, code = 'EDGE_LEASE_UNAVAILABLE') => ({
    statusCode, body: { error: { message: code === 'EDGE_ADMISSION_QUEUE_TIMEOUT' ? 'Edge Admission queue timeout' : 'Edge Admission lease unavailable or invalid', code } }
});

async function validateEdgeAdmissionLease(lease, signal) {
    if (!lease?.leaseId || lease.statusCode) return lease;
    try {
        const queued = lease.mode === 'queued';
        const keyHash = lease.keyHash.replace(/^sha256:/i, '');
        const { response, body: status } = queued
            ? await edgeAdmissionCall('/await', { method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keyHash, leaseId: lease.leaseId, requestId: lease.requestId }) }, signal, 305000)
            : await edgeAdmissionCall(`/status?keyHash=${encodeURIComponent(keyHash)}&leaseId=${encodeURIComponent(lease.leaseId)}&requestId=${encodeURIComponent(lease.requestId)}`, {}, signal);
        if (queued && response.status === 429 && status.error === 'EDGE_ADMISSION_QUEUE_TIMEOUT') return edgeLeaseError(429, 'EDGE_ADMISSION_QUEUE_TIMEOUT');
        if (response.status === 403) return edgeLeaseError(403, status.error === 'policy_missing' ? 'policy_missing' : 'EDGE_LEASE_INVALID');
        if (!response.ok) return edgeLeaseError();
        // Older edge-auth omits requestId for local fail-open leases. Its generated
        // lease ID embeds ownership, so verify that too before accepting this format.
        const legacyFailOpen = !queued && status.failOpen === true && !status.requestId && lease.leaseId.startsWith(`fail-open:${keyHash}:`);
        const storedRequestId = status.requestId || (legacyFailOpen ? lease.requestId : null);
        if (status.ok === false || (queued && status.ok !== true) || status.status !== 'active' || status.keyHash !== keyHash || storedRequestId !== lease.requestId
            || (status.leaseId && status.leaseId !== lease.leaseId)) return edgeLeaseError(403, 'EDGE_LEASE_INVALID');
        return { ...lease, keyHash: status.keyHash, requestId: storedRequestId, leaseId: status.leaseId || lease.leaseId,
            mode: status.failOpen ? 'fail-open' : 'enforce', verified: true, waitedMs: Math.max(0,Number(status.waitedMs)||0), leaseTtlMs: Number(status.leaseTtlMs) || 120000 };
    } catch {
        return edgeLeaseError();
    }
}

async function mutateEdgeAdmissionLease(path, lease) {
    if (!lease?.leaseId || !lease?.keyHash) return false;
    try {
        const { response, body } = await edgeAdmissionCall(path, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ keyHash: lease.keyHash.replace(/^sha256:/i, ''), leaseId: lease.leaseId, requestId: lease.requestId }) });
        return response.ok && body.ok === true;
    } catch { return false; }
}

export async function releaseEdgeAdmissionLease(lease) {
    for (const delayMs of [0, 100, 300]) {
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (await mutateEdgeAdmissionLease('/release', lease)) return true;
    }
    return false;
}
async function renewEdgeAdmissionLease(lease) { return mutateEdgeAdmissionLease('/renew', lease); }

/**
 * Main request handler. It authenticates the request, determines the endpoint type,
 * and delegates to the appropriate specialized handler function.
 * @param {Object} config - The server configuration
 * @param {Object} providerPoolManager - The provider pool manager instance
 * @returns {Function} - The request handler function
 */
export function createRequestHandler(config, providerPoolManager) {
    return async function requestHandler(req, res) {
        const applicationEnteredAt = performance.now();
        const ingress = readTrustedIngress(req, config, { monotonicNow: applicationEnteredAt });
        const requestEnteredAt = ingress.requestEnteredAt;
        const network = getClientIp(req, config, { detailed: true });
        const requestId = ensureRequestId(req);
        res.setHeader('X-Request-ID', requestId);
        const initialRequestUrl = new URL(req.url, `http://${req.headers.host}`);
        const originalPath = initialRequestUrl.pathname;
        const edgeLease = validateEdgeAdmissionHeaders(req, req.method, originalPath);
        let validatedEdgeLease = null;
        const admissionAbort = new AbortController();
        const workerId = process.env.RUNTIME_WORKER_ID || (process.env.RUNTIME_WORKER_ROLE === 'execution' ? `execution-${process.pid}` : 'standalone');
        const requestKind = /\/images\/(?:generations|edits)/.test(originalPath) ? 'image' : 'model';
        const runtimeRequest = runtimeMetrics.beginRequest({
            workerId,
            kind: requestKind,
            metadata: { requestId, method: req.method, path: originalPath }
        });
        res.runtimeRequest = runtimeRequest;
        instrumentResponseMetrics(res, runtimeRequest);
        let runtimeCompletion = null;
        let completionLogged = false;
        let edgeLeaseReleased = false;
        let edgeRenewTimer = null;
        const releaseEdgeLeaseOnce = () => {
            if (edgeLeaseReleased || !edgeLease?.leaseId) return;
            edgeLeaseReleased = true;
            if (edgeRenewTimer) clearInterval(edgeRenewTimer);
            releaseEdgeAdmissionLease(edgeLease).then(ok => { if (!ok) runtimeRequest.recordStage('edgeReleaseFailures', 1); }).catch(() => {});
        };
        const logOnce = statusCode => {
            if (completionLogged) return;
            completionLogged = true;
            logRequestCompletion(finalizeRuntime(statusCode), config);
        };
        const finalizeRuntime = statusCode => {
            runtimeCompletion ||= runtimeRequest.end({ statusCode });
            return runtimeCompletion;
        };
        const requestStore = { requestEnteredAt, requestId, runtimeRequest, requestAudit: { requestId, ...network, originalPath, correlation: ingress.correlation }, edgeAdmissionLease: null };
        requestStore.lunaDeadlineHttpOwned = true;
        let responseLifecycleEnded = false;
        const clearDeadlineOnce = () => {
            // A normal response can emit both finish and close. Consume the
            // registered callback before invoking it, including on error paths.
            const clear = requestStore.clearLunaDeadline;
            if (!clear) return;
            requestStore.clearLunaDeadline = undefined;
            clear();
        };
        requestStore.onLunaDeadlineExpired = error => {
            if (res.writableFinished || res.destroyed) return;
            requestStore.requestAudit.terminal = { ...requestStore.requestAudit.terminal,
                outcome:'deadline_exceeded', errorClass:'LUNA_DEADLINE_EXCEEDED' };
            if (!res.headersSent) {
                res.writeHead(504, {'Content-Type':'application/json'});
                res.end(JSON.stringify({error:{code:error.code,message:error.message}}));
                // Give a normal Node response its finish turn before terminating
                // a downstream that no longer drains its queued end().
                setImmediate(() => { if (!res.writableFinished && !res.destroyed) res.destroy?.(); });
            } else res.destroy?.();
        };
        if (ingress.correlation.ingressRequestId) res.setHeader('X-Ingress-ID', ingress.correlation.ingressRequestId);
        getProviderLeaseScope(requestStore);
        const releaseProviderResources = reason => closeProviderLeaseScope(requestStore, reason);
        const keyLeaseSignal = getProviderLeaseScope(requestStore).abortController.signal;
        keyLeaseSignal.addEventListener('abort', () => {
            if (keyLeaseSignal.reason?.code !== 'COORDINATION_UNAVAILABLE' || res.writableEnded) return;
            requestStore.requestAudit.terminal = { outcome: 'failed', errorClass: 'COORDINATION_UNAVAILABLE' };
            releaseProviderResources('key_lease_lost').catch(() => {});
            if (!res.headersSent) {
                res.writeHead(503, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({error:{code:'COORDINATION_UNAVAILABLE',message:'Key admission lease lost'}}));
            } else res.destroy?.();
        }, {once:true});
        // Unit/in-process adapters may provide a minimal response object without
        // EventEmitter methods. Real Node responses still get lifecycle metrics;
        // lightweight test doubles continue through the normal handler path.
        const abortAdmission = () => {
            if (res.writableFinished) return;
            admissionAbort.abort();
            releaseProviderResources('request_aborted').catch(()=>{});
            const terminal = requestStore.requestAudit.terminal;
            const terminalCodes = [terminal?.errorClass, terminal?.code, terminal?.failure?.code, keyLeaseSignal.reason?.code];
            const deadline = requestStore.lunaDeadlineExpired === true || terminalCodes.includes('LUNA_DEADLINE_EXCEEDED');
            const serverFault = deadline || terminalCodes.includes('COORDINATION_UNAVAILABLE');
            if (deadline) requestStore.requestAudit.terminal = { ...terminal, outcome: 'deadline_exceeded', errorClass: 'LUNA_DEADLINE_EXCEEDED' };
            else if (!serverFault) requestStore.requestAudit.terminal = { outcome: 'client_aborted', errorClass: 'client_aborted' };
            if (!res.headersSent) res.statusCode = deadline ? 504 : serverFault ? 503 : 499;
            releaseEdgeLeaseOnce();
        };
        req.once?.('aborted', abortAdmission);
        if (typeof res.once === 'function') {
            res.once('finish', () => {
                responseLifecycleEnded = true;
                clearDeadlineOnce();
                req.off?.('aborted', abortAdmission);
                releaseProviderResources('response_finish').catch(() => {});
                logOnce(res.statusCode);
                releaseEdgeLeaseOnce();
            });
            res.once('close', () => {
                responseLifecycleEnded = true;
                clearDeadlineOnce();
                abortAdmission();
                req.off?.('aborted', abortAdmission);
                releaseProviderResources('response_close').catch(() => {});
                logOnce(res.statusCode);
                releaseEdgeLeaseOnce();
            });
            res.once('error', () => {
                responseLifecycleEnded = true;
                clearDeadlineOnce();
                releaseProviderResources('response_error').catch(() => {});
                releaseEdgeLeaseOnce();
            });
        }

        return requestContext.run(requestStore, async () => {
            try {
            return await logger.runWithContext(requestId, async () => {
                // Deep copy the config for each request to allow dynamic modification
                const currentConfig = deepmerge({}, config);
                currentConfig._monitorRequestId = requestId;
                currentConfig._originalRequestPath = originalPath;
                currentConfig._requestAuditLifecycle = true;
                if(mainlandRequired(currentConfig))currentConfig.REQUEST_AUDIT_NETWORK_METADATA_ENABLED=true;
                runtimeRequest.setMetadata({ providerType: currentConfig.MODEL_PROVIDER });
                const streamDelivery = observeStreamDelivery(res);
                const auditLifecycle = instrumentResponseForAudit(res, async ({ normalizedPath, response, errorClass }) => {
                    const qualityCompletion = beginQualityCompletion(requestStore.requestAudit?.attempts || []);
                    try {
                    if (requestStore.ioCapture) {
                        try {
                            const observed = (requestStore.requestAudit.attempts || []).filter(attempt => attempt.imageEditSent !== false);
                            requestStore.ioCapture.finish({ ...response, expectedAttempts: observed.length })
                                ?.catch(() => logger.warn('[RequestAudit] Failed to finalize capture'));
                        } catch { logger.warn('[RequestAudit] Failed to finalize capture'); }
                    }
                    try {
                        await completeOpenAIQuotaBusiness(requestStore, response, errorClass);
                    } catch {
                        logger.warn('[OpenAI Quota] Completion state update failed; retaining the attempt cooldown');
                    }
                    const pluginManager = getPluginManager();
                    const auditContext = requestContext.get('requestAudit') || {};
                    let terminal = auditContext.terminal || {};
                    const terminalCodes = [terminal.errorClass, terminal.code, terminal.failure?.code, errorClass, response.errorCode, keyLeaseSignal.reason?.code];
                    const deadline = requestStore.lunaDeadlineExpired === true || terminalCodes.includes('LUNA_DEADLINE_EXCEEDED');
                    if (deadline) terminal = { ...terminal, outcome: 'deadline_exceeded', errorClass: 'LUNA_DEADLINE_EXCEEDED' };
                    else if (terminalCodes.includes('COORDINATION_UNAVAILABLE')) terminal = { ...terminal, outcome: 'failed', errorClass: 'COORDINATION_UNAVAILABLE' };
                    const serverStatus = deadline ? 504 : terminalCodes.includes('COORDINATION_UNAVAILABLE') ? 503 : null;
                    const observedResponse = { ...response, ...streamDelivery.snapshot(),
                        ...(serverStatus ? { serverHttpStatus: serverStatus, clientAborted: false } : {}) };
                    const settlement = codexStreamSettlement(requestStore);
                    if (settlement) observedResponse[CODEX_STREAM_SETTLEMENT] = settlement;
                    await pluginManager.executeHook('onRequestCompleted', {
                        ...currentConfig,
                        requestId,
                        method: req.method,
                        path: originalPath,
                        normalizedPath,
                        ...(auditContext.requestedModel ? { originalRequestBody: { model: auditContext.requestedModel } } : {}),
                        ...network,
                        potluckKeyHash: auditContext.potluckKeyHash || currentConfig.potluckKeyHash || null,
                        mainlandPolicy: auditContext.mainlandPolicy || null,
                        response: officialDirectFailureWithoutOutput(requestStore)
                            ? { ...observedResponse, errorClass: 'official_direct_no_output_failure', [OFFICIAL_DIRECT_NO_OUTPUT_FAILURE]: true }
                            : observedResponse,
                        correlation: auditContext.correlation,
                        luna: safeLuna(auditContext.luna),
                        lunaRouting: safeLunaRouting(auditContext.lunaRouting),
                        runtime: runtimeCompletion || finalizeRuntime(response.httpStatus ?? 499),
                        requestAttempts: (auditContext.attempts || []).filter(attempt => attempt.imageEditSent !== false),
                        qualityBusinessStamp: qualityCompletion?.stamp(),
                        retryCount: auditContext.retryCount,
                        providerRpmRejections: auditContext.providerRpmRejections || [],
                        providerQueueWaitMs: auditContext.providerQueueWaitMs || 0,
                        providerQueueOutcome: auditContext.providerQueueOutcome || null,
                        providerPolicyRejections: auditContext.providerPolicyRejections || [],
                        ...(terminal.outcome ? { outcome: terminal.outcome } : {}),
                        ...(terminal.failure ? { failure: terminal.failure } : {}),
                        errorClass: terminal.errorClass || errorClass
                    });
                    } finally { qualityCompletion?.finish(); }
                }, { autoFinalize: false });
                res.setHeader('X-Request-ID', requestId);
                
                // 计算当前请求的基础 URL
                const protocol = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
                const host = req.headers.host;
                currentConfig.requestBaseUrl = `${protocol}://${host}`;
                
                const requestUrl = new URL(req.url, `http://${req.headers.host}`);
                let path = requestUrl.pathname;
                // 规范化路径：移除末尾斜杠（除非是根路径）
                if (path.length > 1 && path.endsWith('/')) {
                    path = path.slice(0, -1);
                    requestUrl.pathname = path;
                }
                const method = req.method;
                if (!isSafePluginRequestPath(req.url)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 'INVALID_PLUGIN_PATH' } }));
                    return;
                }
                // Must run before OPTIONS, static files, and plugin dispatch.
                if (isOnlinePluginInstallPath(path) && !onlinePluginInstallationEnabled()) {
                    rejectOnlinePluginInstall(res); return;
                }
                if (requiresManagementAuthentication(method, path) && !(await checkAuth(req))) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Administrator login required' } }));
                    return;
                }
                auditLifecycle.setNormalizedPath(path);
                if (isAuditableModelRequest(method, originalPath)) auditLifecycle.markEligible();

                try {
                    // Match the credential actually consumed by Potluck. A different
                    // non-client Bearer must not hide a client key in another header.
                    const clientKey = extractPotluckKey(req, initialRequestUrl) || extractApiKey(req.headers, req.url);
                    const clientBusiness = typeof clientKey === 'string' && clientKey.startsWith('maki_') && (isAuditableModelRequest(method, path) || (method === 'GET' && path === '/api/potluckuser/usage'));
                    if (clientBusiness) {
                        auditLifecycle.markEligible();
                        requestStore.requestAudit.potluckKeyHash = hashKeyId(clientKey);
                        requestStore.captureKeyHash = `sha256:${requestStore.requestAudit.potluckKeyHash.slice(0, 16)}`;
                        if (isAuditableModelRequest(method, path)) {
                            try {
                                const registration = registerAuditCapture(currentConfig, {
                                    requestId, keyHash: requestStore.captureKeyHash, path
                                });
                                if (registration) {
                                    requestStore.ioCapture = attachCapture(res, registration);
                                    if (method === 'GET') requestStore.ioCapture.input(null, 0);
                                }
                            } catch { logger.warn('[RequestAudit] Capture registration failed'); }
                        }
                        if (mainlandRequired(currentConfig)) {
                            const decision = evaluateKeyIpPolicy(currentConfig, network.clientIp, getKeyAllowAnyPublicIp(clientKey));
                            requestStore.requestAudit.mainlandPolicy = { allowed:decision.allowed, code:decision.code, version:decision.version, sha256:decision.sha256, ...(decision.allowlistSha256?{allowlistSha256:decision.allowlistSha256,asn:decision.asn}: {}) };
                            if (!decision.allowed) {
                                requestStore.requestAudit.terminal = { outcome:'geo_rejected', errorClass:decision.code };
                                res.writeHead(decision.status, { 'content-type':'application/json', 'cache-control':'no-store' });
                                res.end(JSON.stringify({ error:{ code:decision.code, message:decision.status===503?'地域准入数据暂不可用，请稍后重试。':'客户端 Key 仅允许中国大陆公网 IP 使用，请检查网络或代理出口。',attribution:'IP Geolocation by DB-IP — https://db-ip.com',dataVersion:decision.version } }));
                                return;
                            }
                        }
                    }
                    if (network.edgeDeniedStatus) {
                        // Preserve the geographic decision. Admission/quota failures
                        // are independent and belong in terminal outcome/errorClass.
                        requestStore.requestAudit.terminal={outcome:'admission_rejected',errorClass:'EDGE_ADMISSION_REJECTED'};
                        res.writeHead(network.edgeDeniedStatus,{'content-type':'application/json','cache-control':'no-store'});
                        res.end(JSON.stringify({error:{code:'EDGE_ADMISSION_REJECTED',message:'Request rejected at the admission boundary.'}}));return;
                    }
                    // Runtime, audit and cleanup ownership exist before any internal wait.
                    // Do not read the incoming body until admission succeeds (Node backpressure).
                    runtimeRequest.mark('admissionStart');
                    validatedEdgeLease = edgeLease?.statusCode ? edgeLease : await validateEdgeAdmissionLease(edgeLease, admissionAbort.signal);
                    runtimeRequest.mark('admissionEnd');
                    if (admissionAbort.signal.aborted || req.aborted || res.destroyed) {
                        releaseEdgeLeaseOnce();
                        return;
                    }
                    if (edgeLease?.trackOnly && edgeLease.mode !== 'queued' && validatedEdgeLease?.statusCode) validatedEdgeLease = null;
                    if (validatedEdgeLease?.statusCode) {
                        requestStore.requestAudit.terminal = { outcome: 'admission_rejected', errorClass: validatedEdgeLease.body.error.code };
                        res.writeHead(validatedEdgeLease.statusCode, { 'content-type':'application/json', ...(validatedEdgeLease.statusCode === 429 ? { 'Retry-After': '1' } : {}) });
                        res.end(JSON.stringify(validatedEdgeLease.body));return;
                    }
                    if (validatedEdgeLease?.verified) {
                        requestStore.edgeAdmissionLease = validatedEdgeLease;
                        requestStore.requestAudit.correlation.edgeRequestId = validatedEdgeLease.requestId;
                        accumulateRoutingWait('keyQueueWaitMs', validatedEdgeLease.waitedMs);
                        let renewing = false;
                        let lastRenewedAt = Date.now();
                        let lost = false;
                        edgeRenewTimer = setInterval(async () => {
                            if (renewing || edgeLeaseReleased) return;
                            renewing = true;
                            try {
                                const ok = await renewEdgeAdmissionLease(validatedEdgeLease);
                                if (edgeLeaseReleased) return;
                                if (ok) lastRenewedAt = Date.now();
                                else {
                                    logger.warn(JSON.stringify({event:'edge_lease_renew_failed',requestId,leaseId:validatedEdgeLease.leaseId}));
                                }
                                const scope=getProviderLeaseScope(requestStore);
                                let confirmedLost=Date.now()-lastRenewedAt>=validatedEdgeLease.leaseTtlMs;
                                if(!ok && scope.providerQueueWaiting>0 && !confirmedLost) {
                                    try {
                                        const {response,body}=await edgeAdmissionCall(`/status?keyHash=${encodeURIComponent(validatedEdgeLease.keyHash)}&leaseId=${encodeURIComponent(validatedEdgeLease.leaseId)}&requestId=${encodeURIComponent(validatedEdgeLease.requestId)}`);
                                        confirmedLost=response.ok && body.status==='invalid';
                                    } catch { /* transient status errors retain TTL grace */ }
                                }
                                if (confirmedLost && scope.providerQueueWaiting>0 && !lost) {
                                    lost = true;
                                    runtimeRequest.recordStage('edgeLeaseLost', 1);
                                    const error=Object.assign(new Error('Key admission lease lost'),{status:503,code:'COORDINATION_UNAVAILABLE'});
                                    getProviderLeaseScope(requestStore).abortController.abort(error);
                                    logger.warn(JSON.stringify({ event: 'edge_lease_lost', requestId, leaseId: validatedEdgeLease.leaseId }));
                                }
                            } finally { renewing = false; }
                        }, Math.min(30000, Math.max(100, Math.floor(validatedEdgeLease.leaseTtlMs / 3))));
                        edgeRenewTimer.unref?.();
                    }
                    // Set CORS headers for all requests
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
                    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-goog-api-key, Model-Provider, X-Requested-With, Accept, Origin');
                    res.setHeader('Access-Control-Expose-Headers', 'X-Request-ID, X-Ingress-ID');
                    res.setHeader('Access-Control-Max-Age', '86400'); // 24 hours cache for preflight

                    // Handle CORS preflight requests
                    if (method === 'OPTIONS') {
                        res.writeHead(204);
                        res.end();
                        return;
                    }

                    // Serve static files for UI (除了登录页面需要认证)
                    // 检查是否是插件静态文件
                    const pluginManager = getPluginManager();
                    if (isUIApiPath(path) && !pluginManager.isPublicRoute(method, path) && !await checkAuth(req)) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Administrator login required' } }));
                        return;
                    }
                    const isPluginStatic = pluginManager.isPluginStaticPath(path);
                    
                    // 如果 UI 已禁用，拦截所有 UI 相关的静态资源请求
                    const _isUIPath = isUIPath(path);
                    
                    if (!currentConfig.UI_ENABLED) {
                        if (_isUIPath || isPluginStatic) {
                            handleError(res, { status: 404, message: 'UI static files are disabled' }, currentConfig.MODEL_PROVIDER, null, req);
                            return;
                        }
                    }

                    // 尝试处理 UI 相关的请求
                    if (currentConfig.UI_ENABLED) {
                         // 如果启用了 UI，或者请求的不是 UI 静态资源（可能是 API），则继续
                         if (_isUIPath || isPluginStatic) {
                            const pluginStaticOwner = isPluginStatic ? pluginManager.getPluginByStaticPath(path) : null;
                            if (pluginStaticOwner && !pluginStaticOwner._enabled) {
                                res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
                                res.end(JSON.stringify({
                                    success: false,
                                    error: {
                                        message: `插件未启用：${pluginStaticOwner.name}`,
                                        code: 'PLUGIN_DISABLED'
                                    }
                                }));
                                return;
                            }
                            const served = await serveStaticFiles(path, res);
                            if (served) return;
                        }
                    }

                    // 执行插件路由
                    const pluginRouteHandled = await pluginManager.executeRoutes(method, path, req, res, currentConfig);
                    if (pluginRouteHandled) return;

                    // 处理 UI API 请求（即使 UI_ENABLED 为 false，API 也保持可用）
                    const uiHandled = await handleUIApiRequests(method, path, req, res, currentConfig, providerPoolManager);
                    if (uiHandled) return;

                    // logger.info(`\n${new Date().toLocaleString()}`);
                    logger.debug(`[Server] Received request: ${method} ${sanitizeRequestPathForLog(path)}`);

                    // Health check endpoint
                    if (method === 'GET' && path === '/health') {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            status: 'healthy',
                            timestamp: new Date().toISOString(),
                            service: 'aiclient2api'
                        }));
                        return true;
                    }

                    // Grok assets proxy endpoint
                    if (method === 'GET' && path === '/api/grok/assets') {
                        await handleGrokAssetsProxy(req, res, currentConfig, providerPoolManager);
                        return true;
                    }

                    // providers health endpoint
                    // url params: provider[string], customName[string], unhealthRatioThreshold[float]
                    // 支持provider, customName过滤记录 
                    // 支持unhealthRatioThreshold控制不健康比例的阈值, 当unhealthyRatio超过阈值返回summaryHealthy: false
                    if (method === 'GET' && path === '/provider_health') {
                        try {
                            const provider = requestUrl.searchParams.get('provider');
                            const customName = requestUrl.searchParams.get('customName');
                            let unhealthRatioThreshold = requestUrl.searchParams.get('unhealthRatioThreshold');
                            unhealthRatioThreshold = unhealthRatioThreshold === null ? 0.0001 : parseFloat(unhealthRatioThreshold);
                            let provideStatus = await getProviderStatus(currentConfig, { provider, customName });
                            let summaryHealth = true;
                            if (!isNaN(unhealthRatioThreshold)) {
                                summaryHealth = provideStatus.unhealthyRatio <= unhealthRatioThreshold;
                            }
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({
                                timestamp: new Date().toISOString(),
                                items: provideStatus.providerPoolsSlim,
                                count: provideStatus.count,
                                unhealthyCount: provideStatus.unhealthyCount,
                                unhealthyRatio: provideStatus.unhealthyRatio,
                                unhealthySummeryMessage: provideStatus.unhealthySummeryMessage,
                                summaryHealth
                            }));
                            return true;
                        } catch (error) {
                            logger.info(`[Server] req provider_health error: ${error.message}`);
                            handleError(res, { status: 500, message: `Failed to get providers health: ${error.message}` }, currentConfig.MODEL_PROVIDER, null, req);
                            return;
                        }
                    }


                    // Handle API requests
                    // Allow overriding MODEL_PROVIDER via request header
                    const modelProviderHeader = req.headers['model-provider'];
                    if (modelProviderHeader) {
                        if (isRegisteredProvider(modelProviderHeader)) {
                            currentConfig.MODEL_PROVIDER = modelProviderHeader;
                            logger.info(`[Config] MODEL_PROVIDER overridden by header to: ${currentConfig.MODEL_PROVIDER}`);
                        } else {
                            logger.warn(`[Config] Provider ${modelProviderHeader} in header is not available.`);
                            handleError(res, { status: 400, message: `Provider ${modelProviderHeader} in header is not available.` }, currentConfig.MODEL_PROVIDER, null, req);
                            return;
                        }
                    }
                    
                    // Check if the first path segment matches a MODEL_PROVIDER and switch if it does
                    let explicitPathProvider = null;
                    const pathSegments = path.split('/').filter(segment => segment.length > 0);
                    
                    if (pathSegments.length > 0) {
                        const firstSegment = pathSegments[0];
                        const isValidProvider = isRegisteredProvider(firstSegment);
                        const isAutoMode = firstSegment === MODEL_PROVIDER.AUTO;

                        if (firstSegment && (isValidProvider || isAutoMode)) {
                            currentConfig.MODEL_PROVIDER = firstSegment;
                            explicitPathProvider = firstSegment;
                            logger.info(`[Config] MODEL_PROVIDER overridden by path segment to: ${currentConfig.MODEL_PROVIDER}`);
                            pathSegments.shift();
                            path = '/' + pathSegments.join('/');
                            requestUrl.pathname = path;
                            auditLifecycle.setNormalizedPath(path);
                        } else if (firstSegment && Object.values(MODEL_PROVIDER).includes(firstSegment)) {
                            // 如果在 MODEL_PROVIDER 中但没注册适配器，拦截并报错
                            logger.warn(`[Config] Provider ${firstSegment} is recognized but no adapter is registered.`);
                            handleError(res, { status: 400, message: `Provider ${firstSegment} is not available.` }, currentConfig.MODEL_PROVIDER, null, req);
                            return;
                        } else if (firstSegment && !isValidProvider) {
                            logger.info(`[Config] Ignoring invalid MODEL_PROVIDER in path segment: ${firstSegment}`);
                        }
                    }

                    // 1. 执行认证流程（只有 type='auth' 的插件参与）
                    runtimeRequest.mark('authenticationStart');
                    const authResult = await pluginManager.executeAuth(req, res, requestUrl, currentConfig);
                    runtimeRequest.mark('authenticationEnd');
                    if (authResult.handled) {
                        // 认证插件已处理请求（如发送了错误响应）
                        return;
                    }
                    if (!authResult.authorized) {
                        // 没有认证插件授权，使用 handleError 返回 401
                        handleError(res, { status: 401, message: 'Unauthorized: API key is invalid or missing.' }, currentConfig.MODEL_PROVIDER, null, req);
                        return;
                    }
                    
                    const authenticatedKeyData = currentConfig.potluckKeyData;
                    const authorizedKeyState = {
                        epoch: authenticatedKeyData?.configSyncEpoch,
                        revision: authenticatedKeyData?.configSyncRevision
                    };
                    captureOfficialDirectEntry(currentConfig, {
                        header: modelProviderHeader, path: explicitPathProvider, normalizedPath: path
                    }, () => {
                        const live = getKeyConfigSyncState();
                        return (typeof authorizedKeyState.epoch === 'string' && Number.isInteger(authorizedKeyState.revision)
                            && live.epoch === authorizedKeyState.epoch && live.revision === authorizedKeyState.revision)
                            || (authorizedKeyState.epoch === null && authorizedKeyState.revision === 0
                                && currentConfig.potluckKeyData === authenticatedKeyData
                                && isTrustedColdKeyValidation(authenticatedKeyData, currentConfig.potluckApiKey));
                    });

                    // 2. 执行普通中间件（type!='auth' 的插件）
                    const middlewareResult = await pluginManager.executeMiddleware(req, res, requestUrl, currentConfig);
                    if (middlewareResult.handled) {
                        // 中间件已处理请求
                        return;
                    }

                    // Handle count_tokens requests (Anthropic API compatible)
                    if (path.includes('/count_tokens') && method === 'POST') {
                        try {
                            const body = await getRequestBody(req, { maxBytes: 1024 * 1024 * 2 }); // Limit to 1MB
                            logger.info(`[Server] Handling count_tokens request for model: ${body.model}`);

                            // Use common utility method directly
                            try {
                                const result = countTokensAnthropic(body);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify(result));
                            } catch (tokenError) {
                                logger.warn(`[Server] Common countTokens failed, falling back: ${tokenError.message}`);
                                // Last resort: return 0
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ input_tokens: 0 }));
                            }
                            return true;
                        } catch (error) {
                            logger.error(`[Server] count_tokens error: ${error.message}`);
                            handleError(res, { status: 500, message: `Failed to count tokens: ${error.message}` }, currentConfig.MODEL_PROVIDER, null, req);
                            return;
                        }
                    }

                    // 获取或选择 API Service 实例
                    let apiService;
                    // try {
                    //     apiService = await getApiService(currentConfig);
                    // } catch (error) {
                    //     handleError(res, { statusCode: 500, message: `Failed to get API service: ${error.message}` }, currentConfig.MODEL_PROVIDER);
                    //     const poolManager = getProviderPoolManager();
                    //     if (poolManager) {
                    //         poolManager.markProviderUnhealthy(currentConfig.MODEL_PROVIDER, {
                    //             uuid: currentConfig.uuid
                    //         });
                    //     }
                    //     return;
                    // }

                    try {
                        // Handle API requests
                        runtimeRequest.mark('dispatchStart');
                        const apiHandled = await handleAPIRequests(method, path, req, res, currentConfig, apiService, providerPoolManager, PROMPT_LOG_FILENAME);
                        if (apiHandled) return;

                        // Fallback for unmatched routes
                        handleError(res, { status: 404, message: 'Not Found' }, currentConfig.MODEL_PROVIDER, null, req);
                    } catch (error) {
                        if (!(requestStore.lunaDeadlineExpired && (res.writableEnded || res.destroyed))) {
                            handleError(res, error, currentConfig.MODEL_PROVIDER, null, req);
                        }
                    }
                } finally {
                    // writableEnded only means end() was called; delivery is not
                    // complete until finish. Close/error must remain observable.
                    if ((res.writableEnded || requestStore.lunaDeadline) && !responseLifecycleEnded && !res.writableFinished && !res.destroyed && typeof res.once === 'function') {
                        await new Promise(resolve => {
                            const signal = requestStore.lunaDeadline?.controller.signal;
                            const done = () => { res.off?.('finish', done); res.off?.('close', done); res.off?.('error', done); signal?.removeEventListener('abort', abort); resolve(); };
                            const abort = () => setImmediate(() => { if (!res.writableFinished && !res.destroyed) res.destroy?.(); done(); });
                            res.once('finish', done); res.once('close', done); res.once('error', done);
                            signal?.addEventListener('abort', abort, {once:true});
                            if (signal?.aborted) abort();
                            if (responseLifecycleEnded || res.writableFinished || res.destroyed) done();
                        });
                    }
                    await auditLifecycle.complete();
                    auditLifecycle.dispose();
                }
            });
            } finally {
                clearDeadlineOnce();
                await releaseProviderResources('handler_return');
            }
        });
    };

}
