import { CODEX_OUTPUT_INDICES, createCodexFrames, readCodexFrames } from '../../utils/codex-sse.js';
import { getNoContentPolicy, getLunaObservationPolicy, readObservedCodexResponse, noContentError, hasNoContentRetryTime, remainingNoContentBudget, UPSTREAM_TERMINAL_UNTRUSTED } from '../../runtime/codex-no-content.js';
import { hasRetryVeto } from '../../runtime/codex-overload-echo.js';
import { codexRetryHintMs } from './codex-retry-hints.js';
import { matchingFailure, reasoningUpdate, stripLiteMarker, terminalTier } from '../../utils/codex-wire-audit.js';
import { normalizeUsageCandidate } from '../../utils/usage-normalizer.js';
import { modelRejectionFields, codexHttpLimit, codexLimitEvidence, isCodexMethodFailure, SHARING_LIMIT, TOOL_LIMIT } from './codex-limit.js';
import { reserveLunaInternalRetry } from '../../runtime/luna-retry-guard.js';
import { activateLunaDeadline, assertLunaDeadline, withLunaDeadline } from '../../runtime/luna-deadline.js';
import { getRequestAbortSignal, requestAbortedError, throwIfRequestAborted, isCodexPoolRequest, waitWithAbort, REQUEST_ROUTING_MODE, IMAGE_AUTH_RETRY } from '../../runtime/request-abort.js';
import { sendCapturedRequest } from '../../utils/request-io-capture.js';
import { isImage26, prepareNativeImageRequest, streamNativeImages, nativeImageResponse } from './native-image.js';
import { normalizeCodexPageContext } from './codex-page-context.js';
import { validateMixedSend } from '../../services/gpt-mixed-routing.js';
import { assertVerifiedCodexProxy, CODEX_PROXY_SNAPSHOT } from '../../utils/proxy-pool-store.js';
import { rewriteProxyTimeContext } from './codex-proxy-time-context.js';
import { atomicWriteFile } from '../../utils/file-lock.js';
import {
    assertInitialCredential, backgroundRefreshCause, credentialUnavailable, observeCredential,
    observingCredential, recordObservedToken, refreshLeadMinutes, syncCredentialFile
} from '../oauth-credential-sync.js';
import axios from 'axios';
import { qualityBusinessUsage, qualityGeneration, qualitySegment } from '../../services/native-quality-policy.js';
import { providerRpmState, createProviderRpmError, CODEX_RPM_SEND_DENIAL } from '../../runtime/provider-rpm.js';
import logger from '../../utils/logger.js';
import crypto from 'crypto';
import {promises as fs} from 'fs';
import path from 'path';
import os from 'os';
import {refreshCodexTokensWithRetry} from '../../auth/oauth-handlers.js';
import {getProviderPoolManager} from '../../services/service-manager.js';
import {configureTLSSidecar, isTLSSidecarEnabledForProvider} from '../../utils/proxy-utils.js';
import {
    MODEL_PROVIDER,
    captureSafeUpstreamErrorDiagnostic,
    formatExpiryLog,
    getSafeUpstreamErrorDiagnostic,
    getMaxUpstreamAttempts,
    applyProviderRateLimitCooldown,
    normalizeProviderErrorMessage
} from '../../utils/common.js';
import {isSupportedGptImageModel, resolveGptImageModelAlias} from '../../utils/constants.js';
import {getProxyConfigForProvider} from '../../utils/proxy-utils.js';
import {getProviderModels} from '../provider-models.js';
import {
    buildCodexTemplateFingerprint,
    getProvidedPromptCacheKey,
    resolveCodexSessionId,
    resolveCodexSessionScope
} from './codex-session-utils.js';
import {
    CODEX_FINGERPRINT_CONTEXT_KEY,
    applyCodexFingerprintClientMetadata,
    applyCodexFingerprintHeaders,
    bindCodexFingerprintConversation,
    extractOriginalCodexSessionId,
    extractOriginalCodexWindowNumber,
    resolveCodexFingerprintIds
} from './codex-fingerprint.js';
import { recordCodexFingerprintAudit } from './codex-fingerprint-audit.js';
import { codexGroupLimits, recordCodexGroupRejection } from './codex-group-limits.js';
import { createCodexEgressPolicy, summarizeCodexPolicy, CODEX_IDENTITY_PACKAGES, CODEX_REQUEST_POLICY_CACHE } from './codex-egress-policy.js';
import { createUnsupportedCodexModelError } from './codex-model-routing.js';
import { normalizeCodexImageHelperModel, resolveCodexImageHelperModel } from './codex-image-helper.js';
// Live global config: adapters built by usage refresh merge an empty node value over the global one.
import { CONFIG } from '../../core/config-manager.js';
import { codexPromptCacheObservability } from './codex-prompt-cache-observability.js';
import requestContext from '../../utils/context.js';
import { beginChatEvidence, recordChatEvidence, omitImplicitToolChoice, recordSchemaTools, strictChatDelivery } from '../../runtime/codex-chat-schema.js';
import { performance } from 'node:perf_hooks';
import { applyStrictCodexError, codexAvailabilityBody, planCodexOverloadDelay, remainingCodexRetryMs, getCodexOverloadRetryMaxAttempts, getCodexRetryDelayMs, shouldRetryCodex429 } from './codex-retry-policy.js';
import { extractPersistedCodexSubscriptionWindow, mergeCodexSubscriptionWindow } from '../../utils/codex-utils.js';
import { applyGpt63ResponseTier, isGpt63Model, assertGpt63Speed, normalizeGpt63Reasoning, codex63ConfigRejection, codex63OutboundRejection, codex63Error, CODEX_STABLE_VERSION, getCodexModelIds, sanitizeCodexModelParameters, normalizeCodexReasoningEffort, resolveCodexOutboundModel, resolveCodexModelRemap, isCodexGpt6OverrideApplied, isGpt61Model, isGpt62Model, CODEX_62_CATALOG_VERSION, codex62UltrafastUnavailable } from './codex-model-capabilities.js';
import {
    CODEX_TURN_STATE_HEADER,
    REUSABLE_CODEX_TURN_STATE_BYTES,
    // [turn-state-disabled 2026-09-23] 缓存复用停用，仅保留透传所需导入
    // captureCodexTurnState,
    // captureCodexTurnStateAsync,
    normalizeCodexTurnState,
    // resolveCodexTurnStateForRequest,
    // resolveCodexTurnStateForRequestAsync,
    resolveInboundCodexTurnState
} from './codex-turn-state.js';
import { beginRequestAttempt, finishRequestAttempt } from '../../utils/request-attempts.js';

const baseModels = getProviderModels(MODEL_PROVIDER.CODEX_API);
const CODEX_MODELS = getCodexModelIds(baseModels);
const CODEX_VERSION = CODEX_STABLE_VERSION;
// 默认出站身份使用 codex-tui 形态（与 CPA 同为 tui，平台保留 Windows；Desktop 主请求带
// x-oai-attestation，无法生成，故不冒充 Desktop）。2026-10-14 起由 codex_cli_rs 改回 tui。
const CODEX_DEFAULT_ORIGINATOR = 'codex-tui';
const CODEX_DEFAULT_BETA_FEATURES = 'remote_compaction_v2';
function defaultCodexUserAgent(version, originator = CODEX_DEFAULT_ORIGINATOR) {
    return `${originator}/${version} (Windows 10.0.26100; x86_64) WindowsTerminal (${originator}; ${version})`;
}
const CODEX_CLIENT_UA_PATTERN = /^(codex_cli_rs|codex-tui|codex_vscode|codex_exec|Codex Desktop)\/(\d+\.\d+\.\d+\S*)\s/;
function codexVersionForModel(model, version) {
    if (isGpt63Model(model)) {
        const parts = String(version).match(/^(\d+)\.(\d+)\.\d+/);
        return parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 177) ? version : CODEX_VERSION;
    }
    if (isGpt62Model(model)) {
        const parts = String(version).match(/^(\d+)\.(\d+)\.\d+/);
        return parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 169)
            ? version : CODEX_62_CATALOG_VERSION;
    }
    // GPT-6.1 Terra 官方要求 Codex CLI 0.159.0+。
    const minMinor = /^gpt-6\.1-terra$/i.test(model) ? 159
        : /^gpt-6-(?:sol|luna)$/i.test(model) ? 155 : 0;
    if (!minMinor) return version;
    const parts = String(version).match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!parts) return CODEX_VERSION;
    const [major, minor] = parts.slice(1).map(Number);
    return major > 0 || minor >= minMinor
        ? version
        : CODEX_VERSION;
}
export const IMAGE_MODELS = new Set(['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']);
const IMAGE_TOOL_STRING_FIELDS = ['size', 'quality', 'background', 'output_format', 'input_fidelity', 'moderation'];
const IMAGE_TOOL_NUMERIC_FIELDS = ['output_compression', 'partial_images'];
// CPA 删除、Codex 后端不接受的 Responses 参数。temperature/top_p 因按模型有条件保留不在此列；
// prompt_cache_options 由质量门禁测试要求原样透传以便定位上游 400，也不在此列。
const CODEX_UNSUPPORTED_BODY_KEYS = [
    'truncation', 'user', 'max_output_tokens', 'max_completion_tokens',
    'prompt_cache_breakpoint', 'generate'
];

const INCOMPLETE_REASONS = new Set(['interrupted', 'content_filter', 'max_output_tokens', 'length']);

function normalizeCodexTerminalError(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;

    let errorBody = null;
    if (parsed.type === 'error') {
        errorBody = parsed.error && typeof parsed.error === 'object'
            ? parsed.error
            : { message: parsed.message || parsed.error || 'Codex API error' };
    } else if (parsed.type === 'response.failed') {
        errorBody = parsed.response?.error || parsed.error;
        if (!errorBody) {
            errorBody = { message: parsed.message || 'Codex response failed' };
        }
    } else if (isEmptyIncompleteResponse(parsed)) {
        const reason = parsed.response?.incomplete_details?.reason;
        if (INCOMPLETE_REASONS.has(reason)) {
            return { type: 'incomplete_response', code: reason, message: 'Codex response incomplete: ' + reason };
        }
        errorBody = {
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
            message: parsed.response?.incomplete_details?.reason || 'Codex response incomplete with no output'
        };
    }

    if (!errorBody) return null;
    if (typeof errorBody !== 'object') {
        errorBody = { message: String(errorBody) };
    }
    if (!errorBody.message) {
        errorBody = { ...errorBody, message: errorBody.code || errorBody.type || 'Codex API error' };
    }
    return errorBody;
}

function isCodexUsageLimitError(errorBody) {
    const code = String(errorBody?.code || '').trim().toLowerCase();
    const type = String(errorBody?.type || '').trim().toLowerCase();
    return type === 'usage_limit_reached' ||
        type === 'insufficient_quota' ||
        code === 'insufficient_quota';
}

function isCodexModelCapacityError(errorBody) {
    const message = String(errorBody?.message || '').trim().toLowerCase();
    return message.includes('selected model is at capacity') ||
        message.includes('model is at capacity. please try a different model');
}

function shouldSwitchCodexCredential(errorBody) {
    const code = String(errorBody?.code || '').toLowerCase();
    const type = String(errorBody?.type || '').toLowerCase();
    return code === 'insufficient_quota' ||
        type === 'insufficient_quota' ||
        isCodexUsageLimitError(errorBody) ||
        isCodexModelCapacityError(errorBody);
}

function isRetryableServerError(errorBody) {
    const type = String(errorBody?.type || '').trim().toLowerCase();
    const code = String(errorBody?.code || '').trim().toLowerCase();
    if (type !== 'server_error' && code !== 'server_error') return false;
    return /you can retry|retry your request|please (?:retry|try again)|try again later/.test(
        String(errorBody?.message || '').toLowerCase()
    );
}

function isEmptyIncompleteResponse(parsed) {
    if (!parsed || parsed.type !== 'response.incomplete') return false;
    const response = parsed.response && typeof parsed.response === 'object' ? parsed.response : {};
    const output = Array.isArray(response.output) ? response.output : [];
    const outputTokens = Number(response.usage?.output_tokens ?? 0);
    const hasContent = output.some(item => {
        if (!item || typeof item !== 'object') return false;
        if (Array.isArray(item.content) && item.content.length > 0) return true;
        return Boolean(item.result || item.text || item.arguments);
    });
    return output.length === 0 && !hasContent && (!Number.isFinite(outputTokens) || outputTokens <= 0);
}

function isCodexOverloadErrorBody(errorBody) {
    return String(errorBody?.code || '').trim().toLowerCase() === 'server_is_overloaded' ||
        String(errorBody?.type || '').trim().toLowerCase() === 'service_unavailable_error' ||
        isRetryableServerError(errorBody);
}

function parseCodexRetryAfterMs(errorBody) {
    const resetsAt = Number(errorBody?.resets_at);
    if (Number.isFinite(resetsAt) && resetsAt > 0) {
        const delay = resetsAt * 1000 - Date.now();
        return delay > 0 ? delay : null;
    }

    const resetsInSeconds = Number(errorBody?.resets_in_seconds);
    if (Number.isFinite(resetsInSeconds) && resetsInSeconds > 0) {
        return resetsInSeconds * 1000;
    }
    return null;
}

const UPSTREAM_TERMINAL = Symbol('codex.upstreamTerminal');
function nativeTerminal(event) {
    if (event?.type === 'error' || event?.type === 'response.failed') return 'failed';
    if (!['response.completed','response.incomplete'].includes(event?.type)) return 'unknown';
    const response = event.response;
    if (['max_output_tokens','length'].includes(response?.incomplete_details?.reason)
        || [event.finish_reason,response?.finish_reason].includes('length')) return 'truncated';
    if (event.type === 'response.incomplete' || response?.status === 'incomplete') return 'incomplete';
    if (response?.status === 'failed') return 'failed';
    return response?.status === 'completed' && Array.isArray(response.output)
        && response.error == null && response.incomplete_details == null ? 'completed' : 'unknown';
}

function stopCodexReplay(error) {
    error.skipRetry = true;
    error.shouldSwitchCredential = false;
    error.retrySameCredential = false;
    return error;
}

function overloadDelay(error, state, count, maxAttempts, policy) {
    if (!error.isCodexOverload || error.skipRetry) return null;
    const delay = planCodexOverloadDelay(error, state, policy ? remainingNoContentBudget(policy) : Infinity);
    // Do not let a fast-image retry or generic outer failover shorten a hint
    // when the adapter itself cannot wait for it.
    if (delay === null || (error.retryAfterMs > 0 && count >= maxAttempts)) {
        stopCodexReplay(error);
        return null;
    }
    return delay;
}

async function waitForOverload(error, delayMs, state, signal, policy) {
    if (delayMs > 0) await waitWithAbort(delayMs, signal);
    // Timers can wake late. Return the actual failure, not a fresh send.
    if (remainingCodexRetryMs(state) <= 0 || (policy && !hasNoContentRetryTime(policy))) {
        throw stopCodexReplay(error);
    }
}

function rejectCodexMethod(error) {
    error.codexMethodFailure = true;
    error.skipErrorCount = true;
    return stopCodexReplay(error);
}

function createCodexTerminalError(parsed, responseHeaders) {
    const errorBody = normalizeCodexTerminalError(parsed);
    if (!errorBody) return null;

    const explicitIncomplete = parsed.type === 'response.incomplete' && errorBody.type === 'incomplete_response';
    const serviceUnavailable = [errorBody, parsed, parsed.response].some(source =>
        source?.status === 503 || source?.status_code === 503);
    // A vendor-specific 503 is availability evidence, not permission to
    // replay. A generic type or a retry suggestion in free text is weaker.
    const limit = explicitIncomplete ? null : codexLimitEvidence(parsed, responseHeaders);
    const isOverload = limit ? false : serviceUnavailable
        ? String(errorBody.code || '').trim().toLowerCase() === 'server_is_overloaded'
        : isCodexOverloadErrorBody(errorBody);
    const isRetryableLimit = isCodexUsageLimitError(errorBody) || (!serviceUnavailable && isCodexModelCapacityError(errorBody));
    const error = new Error(`Codex API error: ${errorBody.message}`);
    error.upstreamTerminal = nativeTerminal(parsed);
    Object.assign(error, terminalTier(parsed));
    error.origin = 'upstream_codex';
    error.response = {
        status: isOverload ? 503 : limit || isRetryableLimit ? 429 : serviceUnavailable ? 503 : 400,
        data: { error: errorBody }
    };
    if (parsed.response && typeof parsed.response === 'object') {
        error.responseSnapshot = { ...parsed.response };
        if (parsed.response.id) {
            error.responseId = parsed.response.id;
        }
    }

    if (isCodexMethodFailure(parsed)) {
        error.response.status = 405;
        return rejectCodexMethod(error);
    }
    if (limit) {
        error.codexLimit = limit;
        if (limit.kind === 'tool') error.response.data.error = { ...errorBody, code: TOOL_LIMIT };
        error.skipErrorCount = true;
        error.shouldSwitchCredential = !limit.veto;
        if (limit.delay !== null) error.retryAfterMs = limit.delay;
        if (limit.veto) stopCodexReplay(error);
        return error;
    }
    if (explicitIncomplete || (serviceUnavailable && !isOverload && !isRetryableLimit)) {
        error.codexTerminalOnly = true;
        error.skipErrorCount = true;
        return stopCodexReplay(error);
    }
    if (isOverload) {
        const hint = codexRetryHintMs([responseHeaders, parsed, parsed.response, errorBody]);
        if (hint !== null) error.retryAfterMs = hint;
        error.codexRetryVeto = hasRetryVeto(responseHeaders) || hasRetryVeto(parsed);
        error.isCodexOverload = true;
        error.retrySameCredential = true;
        error.recordProviderForNextRequest = true;
        error.shouldSwitchCredential = true;
        error.skipErrorCount = true;
    }

    if (isCodexModelCapacityError(errorBody)) {
        error.isCodexModelCapacity = true;
    }

    if (shouldSwitchCodexCredential(errorBody)) {
        error.shouldSwitchCredential = true;
        error.skipErrorCount = true;
    }

    if (isCodexUsageLimitError(errorBody)) {
        const retryAfterMs = parseCodexRetryAfterMs(errorBody);
        if (retryAfterMs !== null) {
            error.retryAfterMs = retryAfterMs;
        }
    }
    return error;
}

function preventFrameReplay(error) {
    error.codexFrameUnsafe = true;
    return stopCodexReplay(error);
}

function isCodexPreludeEvent(event) {
    return ['response.created', 'response.in_progress', 'response.queued', 'response.metadata',
        'codex.rate_limits', 'codex.response.metadata', 'keepalive'].includes(event?.type);
}

function applyImageToolOptions(imageToolConfig, options) {
    if (!options || typeof options !== 'object') return;

    for (const field of IMAGE_TOOL_STRING_FIELDS) {
        const value = options[field];
        if (value === undefined || value === null) continue;

        const text = String(value).trim();
        if (text) {
            imageToolConfig[field] = text;
        }
    }

    for (const field of IMAGE_TOOL_NUMERIC_FIELDS) {
        const value = options[field];
        if (value === undefined || value === null || value === '') continue;

        const number = Number.parseInt(value, 10);
        if (Number.isFinite(number)) {
            imageToolConfig[field] = number;
        }
    }
}

const CODEX_MAX_INPUT_ID_LENGTH = 64;

// 确定性缩短：同一原值总得到同一结果，保证 function_call 与 function_call_output 的 call_id 仍然配对。
export function shortenCodexInputId(value) {
    if (typeof value !== 'string' || value.length <= CODEX_MAX_INPUT_ID_LENGTH) return value;
    const digest = crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
    return `${value.slice(0, CODEX_MAX_INPUT_ID_LENGTH - 33)}_${digest}`;
}

export function sanitizeCodexInputItemIds(input) {
    if (!Array.isArray(input)) return input;
    return input.map(item => {
        if (!item || typeof item !== 'object') return item;
        const idTooLong = typeof item.id === 'string' && item.id.length > CODEX_MAX_INPUT_ID_LENGTH;
        const callIdTooLong = typeof item.call_id === 'string' && item.call_id.length > CODEX_MAX_INPUT_ID_LENGTH;
        if (!idTooLong && !callIdTooLong) return item;
        const sanitized = { ...item };
        if (idTooLong) sanitized.id = shortenCodexInputId(item.id);
        if (callIdTooLong) sanitized.call_id = shortenCodexInputId(item.call_id);
        return sanitized;
    });
}

function sanitizeCodexReasoningInput(input) {
    if (!Array.isArray(input)) return input;
    return sanitizeCodexInputItemIds(input.map(item => {
        if (!item || typeof item !== 'object' || item.type !== 'reasoning') return item;
        const sanitized = { ...item };
        delete sanitized.id;
        if (!Array.isArray(sanitized.summary)) sanitized.summary = [];
        return sanitized;
    }));
}

function parseRejectedFieldError(error) {
    if (error?.response?.status !== 400) return null;
    const diagnostic = getSafeUpstreamErrorDiagnostic(error);
    if (diagnostic) {
        const code = String(diagnostic.code || '').trim().toLowerCase();
        const message = String(diagnostic.message || '').trim();
        if (!['unknown_parameter', 'unsupported_parameter'].includes(code) &&
            !/unknown\s+parameter|unsupported\s+parameter/i.test(message)) {
            return null;
        }
        if (diagnostic.param) return diagnostic.param;
        return message.match(/(?:unknown|unsupported)[ _-]+parameter\s*(?::|=|is)?\s*["']?([^"'\s.]+(?:\[\d+\]\.[a-z_]+)?)/i)?.[1] || null;
    }
    let payload = error.response.data;
    if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { return null; }
    }
    const upstreamError = payload?.error || payload;
    const code = String(upstreamError?.code || '').trim().toLowerCase();
    const message = String(upstreamError?.message || '').trim();
    if (!['unknown_parameter', 'unsupported_parameter'].includes(code) &&
        !/unknown\s+parameter|unsupported\s+parameter/i.test(message)) {
        return null;
    }
    const explicitParam = String(upstreamError?.param || '').trim();
    if (explicitParam) return explicitParam;
    return message.match(/(?:unknown|unsupported)[ _-]+parameter\s*(?::|=|is)?\s*["']?([^"'\s.]+(?:\[\d+\]\.[a-z_]+)?)/i)?.[1] || null;
}

function editResponseFields(response) {
    const header = name => {
        const value = response?.headers?.get?.(name) ?? response?.headers?.[name];
        return typeof value === 'string' && /^[a-zA-Z0-9 ._()/+-]{1,128}$/.test(value) ? value : null;
    };
    const upstreamId = header('x-request-id') || header('openai-request-id') || header('request-id');
    return {
        cfRay: header('cf-ray'),
        server: header('server'),
        upstreamRequestId: upstreamId ? crypto.createHash('sha256').update(upstreamId).digest('hex').slice(0, 24) : null
    };
}

function checkImageAuthRetry(body, config) {
    const guard = body[IMAGE_AUTH_RETRY];
    if (!guard) return;
    const remaining = guard.deadline - Date.now();
    if (guard.responseStarted() || remaining < guard.minRemainingMs) {
        throw Object.assign(new Error('Image authentication retry unavailable'), {
            status:504, code:'IMAGE_AUTH_RETRY_STOPPED', skipRetry:true, skipErrorCount:true
        });
    }
    config.timeout = Math.min(config.timeout, remaining);
}

async function sendCodexImageEdit(config, options, attempt, beforeSend) {
    options.signal.throwIfAborted();
    if (options.isReplay && options.responseStarted()) throw new Error('Image edit response has started');
    if (options.isReplay && options.deadline - Date.now() < options.minRemainingMs) {
        throw Object.assign(new Error('Image edit retry time exhausted'), { code: 'IMAGE_EDIT_RETRY_DEADLINE' });
    }
    config.signal = options.signal;
    if (options.isReplay) config.timeout = Math.min(config.timeout, options.deadline - Date.now());
    const proxyRoute = config.headers?.['X-Proxy-Url'] ?? config.httpsAgent?.proxy?.href ?? config.httpsAgent ?? null;
    options.onSend(attempt, proxyRoute);
    beforeSend?.();
    try {
        const response = await sendCapturedRequest(axios, config);
        Object.assign(attempt || {}, editResponseFields(response));
        return response;
    } catch (error) {
        Object.assign(attempt || {}, editResponseFields(error.response));
        if (!options.signal.aborted) error.imageEditDispatched = true;
        if (error.response?.status) error.imageEditUpstreamStatus = Number(error.response.status);
        if (error.imageEditUpstreamStatus === 520) {
            error.imageEditAttempt = attempt;
            options.on520();
        }
        throw error;
    }
}

// 原生图像接口的上游错误 code（如 moderation_blocked）透传给客户端；忽略 axios 自身的 ERR_* code。
function applyNativeImageUpstreamCode(error, diagnostic) {
    const code = diagnostic?.code;
    if (code && code !== error.code && /^[a-z0-9_.-]{1,64}$/i.test(code)) error.responseFailureCode = code;
}

function requestAttemptErrorFields(error, diagnostic, attempt) {
    const limit = codexHttpLimit(error);
    return {
        httpStatus: Number(diagnostic?.status || error?.response?.status || 0) || null,
        ...modelRejectionFields(error, attempt?.outboundModel),
        ...(error.upstreamServiceTier ? {upstreamServiceTier:error.upstreamServiceTier} : {}),
        errorCode: limit?.kind === 'tool' ? TOOL_LIMIT
            : limit?.kind === 'sharing' ? SHARING_LIMIT : diagnostic?.code || error?.code || null,
        errorType: diagnostic?.type || null,
        errorMessage: diagnostic?.message || null,
        upstreamRequestId: diagnostic?.requestId || null,
        errorTruncated: diagnostic?.truncated === true
    };
}

function removeRejectedResponsesField(body, error) {
    const param = String(parseRejectedFieldError(error) || '').trim().toLowerCase();
    if (!param) return false;
    if (param === 'max_output_tokens' && Object.prototype.hasOwnProperty.call(body, 'max_output_tokens')) {
        delete body.max_output_tokens;
        return true;
    }
    const namespaceMatch = param.match(/^input\[(\d+)\]\.(namespace|encrypted_function_args)$/);
    if (!namespaceMatch || !Array.isArray(body.input)) return false;
    const item = body.input[Number(namespaceMatch[1])];
    if (!item || typeof item !== 'object' || !['function_call', 'tool_call', 'custom_tool_call', 'mcp_tool_call'].includes(item.type)) {
        return false;
    }
    if (!Object.prototype.hasOwnProperty.call(item, namespaceMatch[2])) return false;
    delete item[namespaceMatch[2]];
    return true;
}

/**
 * Codex API 服务类
 */
export class CodexApiService {
    constructor(config) {
        this.config = config;
        this.baseUrl = config.CODEX_BASE_URL || 'https://chatgpt.com/backend-api/codex';
        this.accessToken = null;
        this.refreshToken = null;
        this.accountId = null;
        this.email = null;
        this.expiresAt = null;
        this.idToken = null;
        this.last_refresh = null;
        this.subscription_active_start = null;
        this.subscription_active_until = null;
        this.credsPath = null; // 记录本次加载/使用的凭据文件路径，确保刷新后写回同一文件
        this.accessTokenOnlyRefreshLogged = false;
        this.uuid = config.uuid; // 保存 uuid 用于号池管理
        this.isInitialized = false;

        // 会话缓存管理
        this.conversationCache = new Map(); // key: model-userId, value: {id, expire}
        this.startCacheCleanup();

        this.fingerprintRequestState = new WeakMap();
        this.timeContextProxyStates = new WeakMap();
    }

    assertCodexDispatchAllowed() {
        const manager = getProviderPoolManager();
        const type = this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API;
        const live = manager?.providerStatus?.[type]?.find(p => p.config?.uuid === this.config.uuid)?.config;
        const blocked = manager?.codexDispatchBlock?.(type, live);
        if (blocked) throw Object.assign(blocked, {
            origin:'local_provider_policy', skipRetry:true, skipErrorCount:true, shouldSwitchCredential:false
        });
        return {manager,type,live};
    }

    async consumeProviderRpm(model = '', policy = null) {
        await validateMixedSend(this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API, this.config.uuid);
        // Read live config even for an in-flight retry using an older adapter.
        const {manager,type,live} = this.assertCodexDispatchAllowed();
        const config = policy?.config || live || this.config;
        const group = codexGroupLimits(model, config, CONFIG, { finalModel: true });
        const state = !manager?.coordination && manager?.getCodexLocalRpmState
            ? manager.getCodexLocalRpmState({ ...config, rpmLimit: live?.rpmLimit ?? config.rpmLimit ?? 0 }, model, true, { finalModel: true })
            : await providerRpmState(manager?.coordination, type, this.config.uuid,
                live?.rpmLimit ?? config.rpmLimit ?? 0, true, { group: group.limitGroup, limit: group.groupRpmLimit });
        requestContext.get('runtimeRequest')?.setMetadata?.({ codexGroupLimit: {
            group: group.limitGroup, concurrencyLimit: group.groupConcurrencyLimit, rpmLimit: group.groupRpmLimit,
            allowed: state.allowed, blockedGroup: state.blockedGroup || null
        } });
        if (!state.allowed) {
            if (state.blockedGroup) recordCodexGroupRejection({ ...group, providerType: type, uuid: this.config.uuid }, 'rpm', 'send');
            requestContext.get('runtimeRequest')?.setMetadata?.({
                providerRpmLimit: state.limit, providerRpmUsed: state.used,
                providerRpmRetryAfterMs: state.retryAfterMs, providerRpmReason: 'PROVIDER_RPM_LIMIT_EXCEEDED'
            });
            const error = createProviderRpmError(state);
            if (!state.recovering && group.limitGroup === 'luna' && policy?.retryPolicy === 'legacy') {
                error[CODEX_RPM_SEND_DENIAL] = {
                    uuid: this.config.uuid, model, accountKey: policy.config?.codexAccountKey
                };
            }
            throw error;
        }
        // A state event can arrive while Redis is deciding the RPM permit.
        if (manager?.coordination) this.assertCodexDispatchAllowed();
    }

    _applySidecar(axiosConfig) {
        const snapshot = this.timeContextProxyStates.get(axiosConfig.data)
            || (this.config.PROXY_ID ? assertVerifiedCodexProxy(this.config) : null);
        const config = snapshot ? { ...this.config, [CODEX_PROXY_SNAPSHOT]: snapshot } : this.config;
        return configureTLSSidecar(axiosConfig, config, config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API, this.baseUrl);
    }

    resolveFingerprintState(requestBody) {
        if (!requestBody || typeof requestBody !== 'object') {
            return { inboundHeaders: {}, ids: null };
        }
        const cached = this.fingerprintRequestState.get(requestBody);
        if (cached) return cached;

        const context = requestBody[CODEX_FINGERPRINT_CONTEXT_KEY];
        const shared = context?.[CODEX_REQUEST_POLICY_CACHE]?.get(this);
        if (shared) return shared;
        const inboundHeaders = context?.inboundCodexHeaders && typeof context.inboundCodexHeaders === 'object'
            ? { ...context.inboundCodexHeaders }
            : {};
        const originalClientSessionId = String(
            context?.originalClientSessionId || extractOriginalCodexSessionId(inboundHeaders, requestBody) || ''
        ).trim();
        const policy = createCodexEgressPolicy(this.config, CONFIG);
        const state = {
            policy,
            startedAt: Date.now(),
            inboundHeaders,
            context: context || {},
            ids: resolveCodexFingerprintIds({
                providerConfig: { ...policy.config, identity: policy.identity, identityVersion: policy.identityVersion, session: policy.session },
                originalClientSessionId: originalClientSessionId || (policy.session === 'mapped' ? context?.originalPromptCacheKey || getProvidedPromptCacheKey(requestBody) || '' : ''),
                businessKeyHash: context?.callerKeyHash || context?.businessKeyHash || crypto.createHash('sha256').update(String(policy.config.potluckKeyData?.id || policy.config.potluckApiKey || 'anonymous')).digest('hex'),
                originalTurnId: context?.originalTurnId || '',
                originalRootTurnId: context?.originalRootTurnId || '',
                windowNumber: context?.windowNumber ?? extractOriginalCodexWindowNumber(inboundHeaders, requestBody)
            })
        };
        requestContext.get('runtimeRequest')?.setMetadata?.({ codexPolicy: summarizeCodexPolicy(policy) });
        recordCodexFingerprintAudit(this.config, state.ids, policy.session, policy);
        if (context && typeof context === 'object' && Object.isExtensible(context)) {
            if (!context[CODEX_REQUEST_POLICY_CACHE]) Object.defineProperty(context, CODEX_REQUEST_POLICY_CACHE, { value: new WeakMap() });
            context[CODEX_REQUEST_POLICY_CACHE].set(this, state);
        }
        this.fingerprintRequestState.set(requestBody, state);
        return state;
    }

    requestAttemptPolicy(state, finalModel, headers = null) {
        const group = codexGroupLimits(finalModel, state.policy.config, {}, { finalModel: true });
        // A wait for RPM can cross a credential refresh or reassignment. Bind
        // this attempt to the already prepared outbound identity.
        const generation = headers
            ? qualityGeneration(headers['chatgpt-account-id'], headers.authorization?.replace(/^Bearer /, ''))
            : qualityGeneration(this.accountId, this.accessToken);
        return { qualityGeneration: generation,
            qualitySegment: qualitySegment(state.policy), codexPolicy: summarizeCodexPolicy(state.policy), codexGroupLimit: {
            group: group.limitGroup, concurrencyLimit: group.groupConcurrencyLimit, rpmLimit: group.groupRpmLimit, allowed: true
        } };
    }

    reserveStrictAttempt(state, model) {
        if (state.policy.retryPolicy !== 'strict') return { commit() {}, release() {}, reject() {} };
        // Synchronous admission is shared across adapters before any asynchronous RPM debit.
        const owner = requestContext.storage.getStore() || state;
        const count = Number(owner.upstreamAttempts ?? state.dispatchedAttempts ?? 0);
        const reserved = Number(owner.upstreamAttemptReservations || 0);
        const limit = getMaxUpstreamAttempts(state.policy.config, null, model);
        if (count + reserved >= limit) throw Object.assign(new Error('Total upstream attempt limit reached'), {
            status: 503, code: 'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED', origin: 'local_outbound_budget',
            codexRetryPolicy: 'strict', skipRetry: true, shouldSwitchCredential: false, skipErrorCount: true
        });
        owner.upstreamAttemptReservations = reserved + 1;
        let active = true;
        const release = () => {
            if (!active) return false;
            active = false;
            owner.upstreamAttemptReservations -= 1;
            return true;
        };
        return {
            commit() {
                if (!release()) return;
                owner.upstreamAttempts = Number(owner.upstreamAttempts ?? state.dispatchedAttempts ?? 0) + 1;
                state.dispatchedAttempts = owner.upstreamAttempts;
            },
            release,
            reject(error) {
                // Failed admission/edit gates are terminal; an uncommitted slot cannot replay.
                if (active && error && typeof error === 'object') {
                    error.skipRetry = true;
                    error.shouldSwitchCredential = false;
                }
            }
        };
    }

    applyRequestRetryPolicy(error, policy, hasVisibleOutput = false) {
        if (error.origin === 'local_provider_rpm' || error.origin === 'local_provider_policy') return;
        const strict = policy?.retryPolicy === 'strict';
        const diagnostic = getSafeUpstreamErrorDiagnostic(error);
        const status = Number(error.response?.status);
        // A method mismatch belongs to the endpoint. Never infer a credential
        // or quota failure from a proxy's error page.
        if (status === 405) return rejectCodexMethod(error);
        const limit = codexHttpLimit(error);
        if (limit) {
            // Preserve the transport status in diagnostics, while the client
            // and pool receive the effective rate-limit classification.
            error.codexLimit = limit;
            error.response.status = 429;
            error.isCodexUsageLimit = limit.kind === 'sharing';
            error.codexErrorClass = error.isCodexUsageLimit ? 'quota_exhausted' : 'rate_limit';
            if (limit.kind === 'tool') {
                // The tool, not the account, is throttled. Do not invent a reset.
                if (limit.delay !== null) {
                    error.retryAfterMs = limit.delay;
                    error.retryAfterSeconds = Math.ceil(limit.delay / 1000);
                }
            } else error.retryAfterMs = limit.delay ?? (strict ? 30000 : 3000);
            error.skipErrorCount = true;
            error.shouldSwitchCredential = true;
            error.skipRetry = Boolean(error.skipRetry);
            if (strict) error.codexRetryPolicy = 'strict';
            if (hasVisibleOutput || error.codexFrameUnsafe || error.skipRetry || limit.veto) stopCodexReplay(error);
            requestContext.get('runtimeRequest')?.setMetadata?.({ codexErrorClass: error.codexErrorClass });
            return;
        }
        // Freeze the original evidence before a quota decision can map the status to 429.
        const availability = status === 503 || status === 529 ? codexAvailabilityBody(error) : null;
        const category = strict ? applyStrictCodexError(error, { hasVisibleOutput, diagnostic }) : null;
        if (error.codexTerminalOnly || (status === 529 && (!strict || category === 'other'))) {
            // A bare 529 says nothing about the health of this credential.
            error.skipErrorCount = true;
            stopCodexReplay(error);
        }
        if (availability) {
            // The generic HTTP layer must not infer a dead credential from
            // free text returned by an overloaded upstream or gateway.
            error.codexAvailabilityFailure = true;
            error.codexAvailabilityIncomplete = availability.incomplete === true;
            const detail = availability.fields;
            error.codexExplicitAuthFailure = [detail.code, detail.type].some(value =>
                typeof value === 'string' && ['account_deactivated', 'deactivated_workspace', 'token_invalidated', 'authentication_error']
                    .includes(value.toLowerCase()));
            const hint = codexRetryHintMs([error.response?.headers, detail, { retryAfterMs: error.retryAfterMs }]);
            if (hint !== null && (!category || category === 'overload' || category === 'other')) error.retryAfterMs = hint;
            if (error.codexRetryVeto || hasRetryVeto(error.response?.headers) || availability.veto
                || (!error.isCodexOverload && hint > 0)) stopCodexReplay(error);
        }
        if (error.codexFrameUnsafe) preventFrameReplay(error);
        if (!strict) return;
        requestContext.get('runtimeRequest')?.setMetadata?.({ codexErrorClass: category });
        if (['banned', 'verification_required'].includes(category)) {
            getProviderPoolManager()?.markProviderUnhealthyImmediately?.(
                this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API, { uuid: this.config.uuid }, `Codex ${category}`);
            error.credentialMarkedUnhealthy = true;
        }
    }

    /**
     * 初始化服务（加载凭据）
     */
    async initialize(binding) {
        if (this.isInitialized) return;
        this.initializing ??= this.loadCredentials(binding).finally(() => { this.initializing = null; });
        return this.initializing;
    }

    /**
     * 加载凭证信息（不执行刷新）
     */
    async loadCredentials(binding) {
        const email = this.config.CODEX_EMAIL || 'default';

        try {
            let creds;
            let credsPath;

            // 如果指定了具体路径，直接读取
            if (this.config.CODEX_OAUTH_CREDS_FILE_PATH) {
                credsPath = this.config.CODEX_OAUTH_CREDS_FILE_PATH;
                const exists = await this.fileExists(credsPath);
                if (!exists) {
                    throw new Error('Codex credentials not found. Please authenticate first using OAuth.');
                }
                creds = JSON.parse(await fs.readFile(credsPath, 'utf8'));
            } else {
                // 从 configs/codex 目录扫描加载
                const projectDir = process.cwd();
                const targetDir = path.join(projectDir, 'configs', 'codex');
                const files = await fs.readdir(targetDir);
                const matchingFile = files
                    .filter(f => f.includes(`codex-${email}`) && f.endsWith('.json'))
                    .sort()
                    .pop(); // 获取最新的文件

                if (!matchingFile) {
                    throw new Error('Codex credentials not found. Please authenticate first using OAuth.');
                }

                credsPath = path.join(targetDir, matchingFile);
                creds = JSON.parse(await fs.readFile(credsPath, 'utf8'));
            }

            // 记录凭据路径，确保 refresh 时写回同一文件。
            assertInitialCredential(this, creds, binding);
            this.credsPath = credsPath;

            this.applyCredentials(creds);

            // 检查 token 是否需要刷新（异步触发，不阻塞加载）
            if (this.isExpiryDateNear() && !observingCredential(this)) {
                this.triggerBackgroundRefresh();
            }

            this.isInitialized = true;
            logger.info(`[Codex] Initialized with account: ${this.email}`);
        } catch (error) {
            this.isInitialized = false;
            throw credentialUnavailable();
        }
    }

    credentialExpiry(creds) {
        return new Date(creds.expired);
    }

    applyCredentials(creds) {
        this.idToken = creds.id_token || this.idToken;
        this.accessToken = creds.access_token;
        this.refreshToken = creds.refresh_token;
        this.accountId = creds.account_id;
        this.email = creds.email;
        this.last_refresh = creds.last_refresh || this.last_refresh;
        this.expiresAt = this.credentialExpiry(creds);
        const window = extractPersistedCodexSubscriptionWindow(creds);
        this.subscription_active_start = window.subscription_active_start;
        this.subscription_active_until = window.subscription_active_until;
        this.credentialStamp = null;
    }

    /** 初始化认证并执行必要刷新 */
    async initializeAuth(forceRefresh = false) {
        // 检查 token 是否需要刷新
        const needsRefresh = forceRefresh;

        if (this.accessToken && !needsRefresh) {
            return;
        }

        // 首先执行基础凭证加载
        await this.loadCredentials();

        // 只有在明确要求刷新，或者 AccessToken 缺失时，才执行刷新
        // 注意：在 V2 架构下，此方法主要由 PoolManager 的后台队列调用
        if (needsRefresh || !this.accessToken) {
            if (!this.refreshToken) {
                if (this.accessToken) {
                    this.logAccessTokenOnlyRefreshSkipped();
                    return;
                }
                throw new Error('Codex credentials not found. Please authenticate first using OAuth.');
            }
            logger.info('[Codex] Token expiring soon or refresh requested, refreshing...');
            await this.refreshAccessToken();
        }
    }

    /**
     * 后台异步刷新 token（不阻塞当前请求）
     */
    triggerBackgroundRefresh(reason = 'expiry', sentToken = this.accessToken) {
        if (!this.refreshToken) {
            this.logAccessTokenOnlyRefreshSkipped();
            return;
        }

        const poolManager = getProviderPoolManager();
        if (poolManager && this.uuid) {
            poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                { uuid: this.uuid }, backgroundRefreshCause(this, reason, sentToken));
        }
    }

    logAccessTokenOnlyRefreshSkipped() {
        if (this.accessTokenOnlyRefreshLogged) return;
        this.accessTokenOnlyRefreshLogged = true;
        logger.warn('[Codex] Access-token-only credential cannot be refreshed because refresh_token is empty. Re-import or re-authenticate when it expires.');
    }

    /**
     * 生成内容（非流式）
     */
    async generateContent(model, requestBody, imageEdit) {
        if (!requestContext.storage.getStore()) return requestContext.run({}, () => this.generateContent(model, requestBody, imageEdit));
        const ownsDeadline = !requestContext.get('lunaDeadline');
        const deadline = imageEdit ? null : activateLunaDeadline(requestBody, this.config, {model, isStream:false});
        try {
            return await this._generateContent(model, requestBody, imageEdit);
        } finally {
            if (ownsDeadline) deadline?.clear();
        }
    }

    async _generateContent(model, requestBody, imageEdit) {
        assertGpt63Speed(model, requestBody?.service_tier);
        if (!this.isInitialized) {
            await withLunaDeadline(() => this.initialize());
        }
        if (!observingCredential(this)) await withLunaDeadline(() => syncCredentialFile(this));

        if (isImage26(model)) return this.generateNativeImage(model, requestBody, imageEdit);
        let selectedModel = model;
        if (!CODEX_MODELS.includes(model) && !isGpt62Model(model)) {
            throw createUnsupportedCodexModelError(model);
        }

        delete requestBody._monitorRequestId;
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }

        // 检查 token 是否即将过期，如果是则触发后台异步刷新
        if (!observingCredential(this) && this.isExpiryDateNear()) {
            this.triggerBackgroundRefresh();
        }

        const url = `${this.baseUrl}/responses`;
        const fingerprintState = this.resolveFingerprintState(requestBody);
        const body = await withLunaDeadline(() => this.prepareRequestBody(selectedModel, requestBody, true, fingerprintState.ids));
        if (body.service_tier === 'ultrafast' && (isGpt62Model(selectedModel) || isGpt62Model(body.model))
            && !(await this.getCodex62UltrafastModels(fingerprintState.policy)).has(body.model)) {
            throw codex62UltrafastUnavailable(selectedModel);
        }
        codexPromptCacheObservability.recordPresence({
            providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
            promptCacheOptions: body.prompt_cache_options
        });
        // [turn-state-disabled 2026-09-23] 同轮缓存复用停用；入站头透传改在 buildHeaders 内处理
        // fingerprintState.turnState = await resolveCodexTurnStateForRequestAsync({
        //     config: this.config, context: fingerprintState.context, model: body.model || selectedModel
        // });
        const headers = this.buildHeaders(body.prompt_cache_key, true, fingerprintState, body.model || selectedModel, body.service_tier);

        const noContentPolicy = getNoContentPolicy(requestBody, this.config, imageEdit, body.model || selectedModel)
            || (!imageEdit && getLunaObservationPolicy(requestBody, this.config, body.model || selectedModel));
        const noContentEntrySends = noContentPolicy?.sends || 0;
        let overloadRetryCount = 0;
        let rateLimitRetryCount = 0;
        let rejectedFieldRetryCount = 0;
        let internalRetryError = null;
        const requestAbortSignal = getRequestAbortSignal(requestBody, imageEdit?.signal);
        while (true) {
            assertLunaDeadline();
            throwIfRequestAborted(requestAbortSignal);
            imageEdit?.signal.throwIfAborted();
            if (noContentPolicy?.sends > 0) {
                if (noContentPolicy.sends >= 2 || !hasNoContentRetryTime(noContentPolicy)) {
                    throw noContentError('attempt_budget', false);
                }
                if (fingerprintState.policy.retryPolicy !== 'strict' && noContentPolicy.sends > noContentEntrySends
                    && Math.max(Number(requestContext.get('upstreamAttempts') || 0), noContentPolicy.sends)
                        >= getMaxUpstreamAttempts(this.config, null, selectedModel)) {
                    throw Object.assign(new Error('Total upstream attempt limit reached'), {
                        status: 503, code: 'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED', origin: 'local_outbound_budget',
                        skipRetry: true, shouldSwitchCredential: false, skipErrorCount: true
                    });
                }
            }
            const reservation = this.reserveStrictAttempt(fingerprintState, selectedModel);
            let internalRetryReservation;
            try {
                if (internalRetryError && !imageEdit && requestContext.get('lunaDeadline')) {
                    internalRetryReservation = await reserveLunaInternalRetry({providerUuid:this.config.uuid,signal:requestAbortSignal});
                    throwIfRequestAborted(requestAbortSignal);
                    if (!internalRetryReservation.allowed) {
                        throw Object.assign(internalRetryError, {skipRetry:true,shouldSwitchCredential:false});
                    }
                }
                const handoff = requestContext.get('codexRpmHandoff');
                const current = () => handoff.validTarget(fingerprintState.policy.config, body.model || selectedModel);
                if (handoff && !current()) throw handoff.rejection;
                await withLunaDeadline(() => this.consumeProviderRpm(body.model || selectedModel, fingerprintState.policy));
                throwIfRequestAborted(requestAbortSignal);
                if (handoff) {
                    if (!current()) throw handoff.rejection;
                    requestContext.set('codexRpmHandoff', null);
                }
                imageEdit?.signal.throwIfAborted();
                const attempt = beginRequestAttempt(requestBody, {
                    ...this.requestAttemptPolicy(fingerprintState, body.model || selectedModel, headers),
                    ...(!imageEdit && (!noContentPolicy || noContentPolicy.replayDisabled) && requestContext.get('codexClientTextIntent')
                        ? { protectionSkipped: requestContext.get('codexClientTextIntent').reason ||
                            (requestBody[REQUEST_ROUTING_MODE] === 'pool' ? 'converted_shape' : 'routing') } : {}),
                    providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                    providerUuid: this.config.uuid || null,
                    plannedModel: selectedModel,
                    outboundModel: body.model || selectedModel,
                    modelOverrideApplied: isCodexGpt6OverrideApplied(selectedModel, this.config),
                    ...reasoningUpdate(body.input),
                    reasoningEffort: body.reasoning?.effort || null,
                    serviceTier: body.service_tier || null,
                    // [turn-state-disabled 2026-09-23] turnStateEnabled: fingerprintState.turnState?.enabled === true,
                    // turnStateSource: fingerprintState.turnState?.source || 'none',
                    // turnStateRequestLength: fingerprintState.turnState?.length || 0,
                    // turnStateSkipReason: fingerprintState.turnState?.skipReason || null,
                    stream: false,
                    ...(imageEdit ? { imageEditSent: false } : {})
                });
                try {
                    const config = {
                        headers,
                        responseType: 'text', // 确保以文本形式接收 SSE 流
                        signal: requestAbortSignal,
                        timeout: 300000 // 5 分钟超时，适应慢速模型
                    };

                    const axiosRequestConfig = {
                        method: 'post',
                        url,
                        data: body,
                        ...config
                    };
                    this._applySidecar(axiosRequestConfig);
                    checkImageAuthRetry(requestBody, axiosRequestConfig);

                    const upstreamStartedAt = performance.now();
                    let upstreamReceivedAt;
                    const response = imageEdit
                        ? await sendCodexImageEdit(axiosRequestConfig, imageEdit, attempt, () => reservation.commit())
                        : noContentPolicy
                            ? await readObservedCodexResponse(async c => {
                                reservation.commit();
                                // The unary entry counts the first legacy dispatch. Internal retries
                                // must also consume the shared request budget at the actual send.
                                if (fingerprintState.policy.retryPolicy !== 'strict' && noContentPolicy.sends > noContentEntrySends + 1) {
                                    requestContext.set('upstreamAttempts', Math.max(Number(requestContext.get('upstreamAttempts') || 0), noContentPolicy.sends - 1) + 1);
                                }
                                const opened = await sendCapturedRequest(axios, c);
                                // This resolves at headers. The observer itself can wait for the entire SSE body.
                                upstreamReceivedAt = performance.now();
                                return opened;
                            }, axiosRequestConfig, noContentPolicy, attempt, requestAbortSignal)
                            : await (reservation.commit(), sendCapturedRequest(axios, axiosRequestConfig));
                    this.observeTurnStateFromResponse(response?.headers, fingerprintState);
                    upstreamReceivedAt ??= performance.now();
                    const runtimeRequest = requestContext.get('runtimeRequest');
                    runtimeRequest?.recordStage?.('upstreamFirstByteMs', upstreamReceivedAt - upstreamStartedAt);
                    const parsed = this.parseNonStreamResponse(response.data, { redactError: Boolean(imageEdit), responseHeaders: response.headers, attempt });
                    if (noContentPolicy?.transportInterrupted && response.observedTransportError) {
                        throw response.observedTransportError;
                    }
                    if (noContentPolicy && !noContentPolicy.hasContent && !noContentPolicy.outputObserved
                        && !(strictChatDelivery() && parsed.type === 'response.completed' && parsed.response?.status === 'completed')) {
                        throw noContentError('completed_empty');
                    }
                    // [turn-state-disabled 2026-09-23] this.captureObservedTurnState(fingerprintState, body.model || selectedModel);
                    applyGpt63ResponseTier(attempt, parsed?.response || parsed, body.model);
                    Object.assign(attempt, terminalTier(parsed));
                    const upstreamResponseModel = parsed?.model || parsed?.response?.model || null;
                    if (upstreamResponseModel) {
                        requestContext.get('runtimeRequest')?.setMetadata?.({ upstreamResponseModel });
                        fingerprintState.context.upstreamResponseModel = upstreamResponseModel;
                    }
                    runtimeRequest?.recordStage?.('upstreamCompleteMs', performance.now() - upstreamStartedAt);
                    runtimeRequest?.mark?.('upstreamFinishedAtMs');
                    finishRequestAttempt(attempt, {
                        status: 'success',
                        ...(noContentPolicy?.retried ? { noContentRetryResult: 'succeeded' } : {}),
                        qualityUsage: qualityBusinessUsage(parsed),
                        upstreamTerminal: attempt[UPSTREAM_TERMINAL_UNTRUSTED]
                            || (upstreamResponseModel && upstreamResponseModel !== body.model)
                            ? 'unknown' : parsed?.[UPSTREAM_TERMINAL] || 'unknown',
                        httpStatus: Number(response?.status || 200),
                        upstreamResponseModel
                    });
                    return parsed;
                } catch (error) {
                    if (requestAbortSignal?.aborted) {
                        // Preserve a known upstream failure for account cooldown while
                        // keeping cancellation terminal for the client and all retries.
                        let cancellationDiagnostic;
                        if (error.response?.status) {
                            cancellationDiagnostic = await captureSafeUpstreamErrorDiagnostic(error);
                            this.applyRequestRetryPolicy(error, fingerprintState.policy);
                        }
                        finishRequestAttempt(attempt, {
                            ...(noContentPolicy?.transportInterrupted && noContentPolicy.failedTerminal
                                ? requestAttemptErrorFields(error, cancellationDiagnostic) : {}),
                            status: requestAbortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED' ? 'error' : 'client_aborted',
                            ...(requestAbortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED' ? {errorCode:'LUNA_DEADLINE_EXCEEDED'} : {}),
                            httpStatus: requestAbortSignal.reason?.code === 'LUNA_DEADLINE_EXCEEDED' ? 504 : error.imageEditUpstreamStatus || error.response?.status
                        });
                        const aborted = requestAbortedError(requestAbortSignal);
                        if (error.response?.status) {
                            error.origin ||= 'upstream_codex';
                            if (error.response.status === 429) error.details = { ...(error.details || {}), reason: 'UPSTREAM_RATE_LIMIT' };
                            aborted.providerFailure = error;
                        }
                        throw aborted;
                    }
                    if (imageEdit && (imageEdit.signal.aborted || imageEdit.isReplay || error.imageEditUpstreamStatus === 520)) {
                        // A replay is terminal. Retain the original transport evidence
                        // for each child even when a sibling determines the client error.
                        if (error.imageEditDispatched && error.imageEditUpstreamStatus) {
                            error.origin ||= 'upstream_codex';
                            if (error.imageEditUpstreamStatus === 429) {
                                await captureSafeUpstreamErrorDiagnostic(error);
                                if (codexHttpLimit(error)?.kind === 'tool') this.applyRequestRetryPolicy(error, fingerprintState.policy);
                            }
                        }
                        finishRequestAttempt(attempt, {
                            status: imageEdit.signal.aborted ? 'client_aborted' : 'error',
                            ...(error.codexLimit?.kind === 'tool' ? { errorCode: TOOL_LIMIT } : {}),
                            httpStatus: error.imageEditUpstreamStatus
                        });
                        throw error;
                    }
                    if (noContentPolicy && (noContentPolicy.hasContent || noContentPolicy.replayDisabled
                        || noContentPolicy.transportInterrupted || noContentPolicy.retryVeto || noContentPolicy.sends >= 2)) {
                        error.skipRetry = true; error.shouldSwitchCredential = false;
                    }
                    if (error.isCodexNoContent) {
                        this.applyRequestRetryPolicy(error, fingerprintState.policy);
                        if (noContentPolicy && (noContentPolicy.transportInterrupted || noContentPolicy.retryVeto || noContentPolicy.replayDisabled)) {
                            error.skipRetry = true; error.shouldSwitchCredential = false;
                        }
                        finishRequestAttempt(attempt, { status: 'error', errorCode: error.code, noContentReason: error.noContentReason });
                        throw error;
                    }
                    const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
                    finishRequestAttempt(attempt, {
                        status: 'error',
                        upstreamTerminal: error.upstreamTerminal || (codexHttpLimit(error) || [503, 529].includes(error.response?.status) ? 'failed' : 'unknown'),
                        ...requestAttemptErrorFields(error, diagnostic, attempt),
                        ...(imageEdit ? { upstreamRequestId: attempt?.upstreamRequestId, errorMessage: null } : {})
                    });
                    error.origin = error.origin || 'upstream_codex';
                    this.applyRequestRetryPolicy(error, fingerprintState.policy);
                    if (error.isCodexSafeReset) {
                        error.shouldSwitchCredential = fingerprintState.policy.retryPolicy !== 'strict';
                        error.skipRetry = true;
                        throw error;
                    }
                    // Classification retains cooldown metadata, but cannot reopen a
                    // replay boundary already closed by the no-content observer.
                    if (noContentPolicy && (noContentPolicy.hasContent || noContentPolicy.replayDisabled
                        || noContentPolicy.transportInterrupted || noContentPolicy.retryVeto || noContentPolicy.sends >= 2)) {
                        error.skipRetry = true; error.shouldSwitchCredential = false;
                    }
                    codexPromptCacheObservability.recordUpstreamError({
                        providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                        promptCacheOptions: body.prompt_cache_options,
                        httpStatus: error.response?.status,
                        errorClass: diagnostic?.type || diagnostic?.code
                    });
                    if (!error.codexFrameUnsafe && !error.codexTerminalOnly && (!noContentPolicy || !error.skipRetry) && !imageEdit?.hasSeen520() && rejectedFieldRetryCount < 1 && removeRejectedResponsesField(body, error)) {
                        rejectedFieldRetryCount += 1;
                        internalRetryError = error;
                        logger.warn('[Codex] Upstream rejected an allowlisted Responses field; retrying once with that field removed');
                        continue;
                    }
                    if (error.isCodexOverload && !error.responseModel) {
                        error.responseModel = selectedModel;
                    }
                    const overloadRetryMaxAttempts = getCodexOverloadRetryMaxAttempts(fingerprintState.policy.config);
                    const delayMs = overloadDelay(error, fingerprintState, overloadRetryCount, overloadRetryMaxAttempts, noContentPolicy);
                    // A mapped SSE error can also reach the generic credential switch.
                    // Close both paths together. Transport HTTP failures keep their own policy.
                    if (noContentPolicy && error.isCodexOverload && (overloadRetryMaxAttempts === 0 ||
                        (noContentPolicy.failedTerminal && !noContentPolicy.preOutputOverload))) {
                        error.skipRetry = true;
                        error.shouldSwitchCredential = false;
                    }
                    // An eligible unary pool has one remaining send: prefer a different
                    // canonical account through the existing immediate-only selector.
                    // Strict and non-pool requests retain their own retry contracts.
                    if (noContentPolicy?.preOutputOverload && fingerprintState.policy.retryPolicy !== 'strict'
                        && !error.skipRetry && error.shouldSwitchCredential && overloadRetryMaxAttempts > 0
                        && noContentPolicy.sends === 1 && !noContentPolicy.retried) {
                        error.isCodexPreOutputOverload = true;
                        throw error;
                    }
                    if (!error.skipRetry && !imageEdit?.hasSeen520() && error.isCodexOverload && overloadRetryCount < overloadRetryMaxAttempts
                        && delayMs !== null) {
                        overloadRetryCount += 1;
                        logger.warn(`[Codex] Upstream overloaded; retrying same credential ${overloadRetryCount}/${overloadRetryMaxAttempts} after ${delayMs}ms`);
                        await waitForOverload(error, delayMs, fingerprintState, requestAbortSignal, noContentPolicy);
                        if (imageEdit?.hasSeen520()) throw error;
                        internalRetryError = error;
                        continue;
                    }

                    if (!error.skipRetry && !imageEdit?.hasSeen520() && !isCodexPoolRequest(requestBody, this.config) && shouldRetryCodex429(error, { attempts: rateLimitRetryCount, maxAttempts: 1 })) {
                        rateLimitRetryCount += 1;
                        const delayMs = getCodexRetryDelayMs(error, {
                            fallbackMs: Number(this.config.CODEX_RATE_LIMIT_RETRY_DELAY_MS ?? 800),
                            maxDelayMs: Number(this.config.CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS ?? 30000)
                        });
                        logger.warn(`[Codex] Upstream rate limited; retrying same credential once after ${delayMs}ms`);
                        if (delayMs > 0) await waitWithAbort(delayMs, requestAbortSignal);
                        if (imageEdit?.hasSeen520()) throw error;
                        internalRetryError = error;
                        continue;
                    }

                    if (error.response?.status === 429) {
                        error.isCodexRateLimit = true;
                        error.details = { ...(error.details || {}), reason: 'UPSTREAM_RATE_LIMIT' };
                    }

                    if (error.codexRetryPolicy === 'strict' && (error.skipRetry || !error.shouldSwitchCredential)) { error.skipRetry = true; throw error; }
                    if (error.response?.status === 401) {
                        await normalizeProviderErrorMessage(error, { status: 401, context: 'non-stream' });

                        // 触发后台异步刷新
                        if (!observingCredential(this)) this.triggerBackgroundRefresh('auth', headers.authorization?.slice(7));
                        error.credentialMarkedUnhealthy = true;

                        // Mark error for credential switch without recording error count
                        error.shouldSwitchCredential = !noContentPolicy?.retryVeto && !noContentPolicy?.transportInterrupted;
                        error.skipErrorCount = true;
                        throw error;
                    }

                    if (error.response?.status) {
                        await normalizeProviderErrorMessage(error, { status: error.response.status, context: 'non-stream' });
                    }
                    if (!imageEdit) logger.error('[Codex] Non-stream request failed');
                    throw error;
                }
            } catch (error) { reservation.reject(error); throw error; }
            finally {
                await internalRetryReservation?.release?.();
                reservation.release();
            }
        }
    }

    /**
     * 流式生成内容
     */
    async* generateContentStream(model, requestBody) {
        assertGpt63Speed(model, requestBody?.service_tier);
        if (!this.isInitialized) {
            await this.initialize();
        }
        await syncCredentialFile(this);

        if (isImage26(model)) {
            yield* this.generateNativeImageStream(model, requestBody);
            return;
        }
        let selectedModel = model;
        if (!CODEX_MODELS.includes(model) && !isGpt62Model(model)) {
            throw createUnsupportedCodexModelError(model);
        }

        delete requestBody._monitorRequestId;
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }

        // 检查 token 是否即将过期，如果是则触发后台异步刷新
        if (this.isExpiryDateNear()) {
            this.triggerBackgroundRefresh();
        }

        const url = `${this.baseUrl}/responses`;
        const fingerprintState = this.resolveFingerprintState(requestBody);
        const body = await this.prepareRequestBody(selectedModel, requestBody, true, fingerprintState.ids);
        if (body.service_tier === 'ultrafast' && (isGpt62Model(selectedModel) || isGpt62Model(body.model))
            && !(await this.getCodex62UltrafastModels(fingerprintState.policy)).has(body.model)) {
            throw codex62UltrafastUnavailable(selectedModel);
        }
        codexPromptCacheObservability.recordPresence({
            providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
            promptCacheOptions: body.prompt_cache_options
        });
        // [turn-state-disabled 2026-09-23] 同轮缓存复用停用；入站头透传改在 buildHeaders 内处理
        // fingerprintState.turnState = await resolveCodexTurnStateForRequestAsync({
        //     config: this.config, context: fingerprintState.context, model: body.model || selectedModel
        // });
        const headers = this.buildHeaders(body.prompt_cache_key, true, fingerprintState, body.model || selectedModel, body.service_tier);

        let overloadRetryCount = 0;
        let rateLimitRetryCount = 0;
        let rejectedFieldRetryCount = 0;
        const requestAbortSignal = getRequestAbortSignal(requestBody);
        while (true) {
            throwIfRequestAborted(requestAbortSignal);
            const reservation = this.reserveStrictAttempt(fingerprintState, selectedModel);
            try {
                await this.consumeProviderRpm(body.model || selectedModel, fingerprintState.policy);
                throwIfRequestAborted(requestAbortSignal);
                const attempt = beginRequestAttempt(requestBody, {
                    ...this.requestAttemptPolicy(fingerprintState, body.model || selectedModel, headers),
                    providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                    providerUuid: this.config.uuid || null,
                    plannedModel: selectedModel,
                    outboundModel: body.model || selectedModel,
                    modelOverrideApplied: isCodexGpt6OverrideApplied(selectedModel, this.config),
                    ...reasoningUpdate(body.input),
                    reasoningEffort: body.reasoning?.effort || null,
                    serviceTier: body.service_tier || null,
                    // [turn-state-disabled 2026-09-23] turnStateEnabled: fingerprintState.turnState?.enabled === true,
                    // turnStateSource: fingerprintState.turnState?.source || 'none',
                    // turnStateRequestLength: fingerprintState.turnState?.length || 0,
                    // turnStateSkipReason: fingerprintState.turnState?.skipReason || null,
                    stream: true
                });
                const bufferedPrelude = [];
                let bufferedPreludeBytes = 0;
                let responseId = null;
                let responseSnapshot = null;
                let hasVisibleOutput = false;
                let sawCompleted = false;
                try {
                    const config = {
                        headers,
                        responseType: 'stream',
                        signal: requestAbortSignal,
                        timeout: 300000 // 5 分钟超时
                    };

                    const axiosRequestConfig = {
                        method: 'post',
                        url,
                        data: body,
                        ...config
                    };
                    this._applySidecar(axiosRequestConfig);

                    const upstreamStartedAt = performance.now();
                    reservation.commit();
                    const response = await sendCapturedRequest(axios, axiosRequestConfig);
                    this.observeTurnStateFromResponse(response?.headers, fingerprintState);
                    const runtimeRequest = requestContext.get('runtimeRequest');
                    runtimeRequest?.recordStage?.('upstreamFirstByteMs', performance.now() - upstreamStartedAt);

                    for await (const event of this.parseSSEStream(response.data, response.headers)) {
                        if (event?.response?.id) {
                            responseId = event.response.id;
                        }
                        if (event?.response && typeof event.response === 'object') {
                            responseSnapshot = { ...event.response };
                            if (event.response.model) {
                                requestContext.get('runtimeRequest')?.setMetadata?.({ upstreamResponseModel: event.response.model });
                                fingerprintState.context.upstreamResponseModel = event.response.model;
                            }
                        }
                        if (event?.type === 'response.completed' || event?.type === 'response.incomplete') {
                            Object.assign(attempt, terminalTier(event));
                        }
                        if (event?.type === 'response.completed') {
                            applyGpt63ResponseTier(attempt, event.response, body.model);
                            sawCompleted = true;
                        }
                        if (isCodexPreludeEvent(event)) {
                            bufferedPreludeBytes += Buffer.byteLength(JSON.stringify(event));
                            if (bufferedPrelude.length >= 256 || bufferedPreludeBytes > 1024 * 1024) {
                                const error = new Error('Codex metadata prelude exceeded its limit');
                                error.status = 502;
                                throw error;
                            }
                            bufferedPrelude.push(event);
                            continue;
                        }

                        while (bufferedPrelude.length > 0) {
                            yield bufferedPrelude.shift();
                        }
                        hasVisibleOutput = true;
                        yield event;
                    }

                    if (!hasVisibleOutput && !sawCompleted) {
                        const error = new Error('Codex stream ended before model output');
                        error.status = 502;
                        throw error;
                    }
                    while (bufferedPrelude.length > 0) {
                        yield bufferedPrelude.shift();
                    }
                    // [turn-state-disabled 2026-09-23] if (sawCompleted) this.captureObservedTurnState(fingerprintState, body.model || selectedModel);
                    runtimeRequest?.recordStage?.('upstreamCompleteMs', performance.now() - upstreamStartedAt);
                    runtimeRequest?.mark?.('upstreamFinishedAtMs');
                    finishRequestAttempt(attempt, {
                        status: 'success',
                        httpStatus: Number(response?.status || 200),
                        qualityUsage: qualityBusinessUsage(responseSnapshot),
                        upstreamResponseModel: responseSnapshot?.model || null
                    });
                    return;
                } catch (error) {
                    if (requestAbortSignal?.aborted) {
                        // Preserve a known upstream failure for account cooldown while
                        // keeping cancellation terminal for the client and all retries.
                        if (error.response?.status) {
                            await captureSafeUpstreamErrorDiagnostic(error);
                            this.applyRequestRetryPolicy(error, fingerprintState.policy, hasVisibleOutput);
                        }
                        finishRequestAttempt(attempt, { status: 'client_aborted', httpStatus: error.imageEditUpstreamStatus || error.response?.status });
                        const aborted = requestAbortedError(requestAbortSignal);
                        if (error.response?.status) {
                            error.origin ||= 'upstream_codex';
                            if (error.response.status === 429) error.details = { ...(error.details || {}), reason: 'UPSTREAM_RATE_LIMIT' };
                            aborted.providerFailure = error;
                        }
                        throw aborted;
                    }
                    const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
                    finishRequestAttempt(attempt, {
                        status: 'error',
                        ...(error.upstreamTerminal ? { upstreamTerminal: error.upstreamTerminal } : {}),
                        ...requestAttemptErrorFields(error, diagnostic, attempt),
                        upstreamResponseModel: responseSnapshot?.model || null
                    });
                    error.origin = error.origin || 'upstream_codex';
                    this.applyRequestRetryPolicy(error, fingerprintState.policy, hasVisibleOutput);
                    codexPromptCacheObservability.recordUpstreamError({
                        providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                        promptCacheOptions: body.prompt_cache_options,
                        httpStatus: error.response?.status,
                        errorClass: diagnostic?.type || diagnostic?.code
                    });
                    if (!error.codexFrameUnsafe && !error.codexTerminalOnly && !hasVisibleOutput && rejectedFieldRetryCount < 1 && removeRejectedResponsesField(body, error)) {
                        rejectedFieldRetryCount += 1;
                        logger.warn('[Codex] Upstream rejected an allowlisted Responses field; retrying stream once with that field removed');
                        continue;
                    }
                    if (responseSnapshot) {
                        error.responseSnapshot = {
                            ...responseSnapshot,
                            ...(error.responseSnapshot || {})
                        };
                    }
                    if (responseId && !error.responseId) {
                        error.responseId = responseId;
                    }
                    if (error.isCodexOverload && !error.responseModel) {
                        error.responseModel = selectedModel;
                    }
                    const overloadRetryMaxAttempts = getCodexOverloadRetryMaxAttempts(fingerprintState.policy.config);
                    const delayMs = overloadDelay(error, fingerprintState, overloadRetryCount, overloadRetryMaxAttempts);
                    if (!error.skipRetry && error.isCodexOverload && !hasVisibleOutput && overloadRetryCount < overloadRetryMaxAttempts
                        && delayMs !== null) {
                        overloadRetryCount += 1;
                        logger.warn(`[Codex] Upstream overloaded; retrying same credential ${overloadRetryCount}/${overloadRetryMaxAttempts} after ${delayMs}ms`);
                        await waitForOverload(error, delayMs, fingerprintState, requestAbortSignal);
                        continue;
                    }

                    if (!error.skipRetry && !error.codexFrameUnsafe && !hasVisibleOutput && !isCodexPoolRequest(requestBody, this.config) && shouldRetryCodex429(error, { attempts: rateLimitRetryCount, maxAttempts: 1 })) {
                        rateLimitRetryCount += 1;
                        const delayMs = getCodexRetryDelayMs(error, {
                            fallbackMs: Number(this.config.CODEX_RATE_LIMIT_RETRY_DELAY_MS ?? 800),
                            maxDelayMs: Number(this.config.CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS ?? 30000)
                        });
                        logger.warn(`[Codex] Upstream rate limited stream; retrying same credential once after ${delayMs}ms`);
                        if (delayMs > 0) await waitWithAbort(delayMs, requestAbortSignal);
                        continue;
                    }

                    if (error.response?.status === 429) {
                        error.isCodexRateLimit = true;
                        error.details = { ...(error.details || {}), reason: 'UPSTREAM_RATE_LIMIT' };
                    }

                    if (error.codexRetryPolicy === 'strict' && (error.skipRetry || !error.shouldSwitchCredential)) { error.skipRetry = true; throw error; }
                    if (error.response?.status === 401) {
                        logger.info('[Codex] Received 401 during stream. Triggering background refresh...');
                        await normalizeProviderErrorMessage(error, { status: 401, context: 'stream' });

                        // 触发后台异步刷新
                        this.triggerBackgroundRefresh('auth', headers.authorization?.slice(7));
                        error.credentialMarkedUnhealthy = true;

                        // Mark error for credential switch without recording error count
                        error.shouldSwitchCredential = true;
                        error.skipErrorCount = true;
                        throw error;
                    }

                    if (error.response?.status) {
                        await normalizeProviderErrorMessage(error, { status: error.response.status, context: 'stream' });
                    }
                    logger.error(`[Codex] Error calling streaming API (Status: ${error.response?.status}, Code: ${error.code || 'N/A'}):`, error.message);
                    throw error;
                }
            } catch (error) { reservation.reject(error); throw error; }
            finally { reservation.release(); }
        }
    }

    /**
     * 构建请求头
     */
    /**
     * 决定出站客户端身份（user-agent / originator / version / beta）。三者成组决定，避免混搭：
     * - CODEX_CLOAKING_ENABLED（默认开）：统一使用默认身份或显式配置值；
     * - 关闭时：入站 UA 可识别为 Codex 客户端才整组透传，否则回落默认身份。
     */
    resolveClientIdentity(model, getInboundHeader = () => undefined, policy = createCodexEgressPolicy(this.config, CONFIG)) {
        if (policy.identity === 'fixed') {
            const version = policy.identityVersion;
            const originator = ['codex-tui', 'codex_cli_rs', 'codex_exec'].includes(policy.config.CODEX_ORIGINATOR) ? policy.config.CODEX_ORIGINATOR : 'codex-tui';
            return { version, originator, userAgent: defaultCodexUserAgent(version, originator), betaFeatures: CODEX_IDENTITY_PACKAGES[version].betaFeatures };
        }
        const configuredVersion = String(policy.config.CODEX_VERSION || '').trim();
        const configuredBeta = String(policy.config.CODEX_BETA_FEATURES || '').trim();
        const configuredUserAgent = String(policy.config.CODEX_USER_AGENT || '').trim();
        const configuredOriginator = String(policy.config.CODEX_ORIGINATOR || '').trim();
        const cloaking = policy.config.CODEX_CLOAKING_ENABLED !== false && policy.config.CODEX_CLOAKING_ENABLED !== 'false';

        if (!cloaking) {
            const inboundUserAgent = String(getInboundHeader('user-agent') || '').trim();
            const match = inboundUserAgent.match(CODEX_CLIENT_UA_PATTERN);
            const inboundOriginator = String(getInboundHeader('originator') || '').trim();
            const inboundVersion = String(getInboundHeader('version') || '').trim() || match?.[2] || '';
            // GPT-6 Sol/Luna 要求较新客户端版本；旧版本无法整组透传，回落默认身份而不是只抬高 version 造成混搭。
            if (match && (!inboundOriginator || inboundOriginator === match[1]) && inboundVersion === match[2]
                && codexVersionForModel(model, inboundVersion) === inboundVersion) {
                return {
                    userAgent: inboundUserAgent,
                    originator: match[1],
                    version: String(getInboundHeader('version') || '').trim() || null,
                    betaFeatures: String(getInboundHeader('x-codex-beta-features') || '').trim() || null
                };
            }
        }

        const customUaVersion = configuredUserAgent.match(CODEX_CLIENT_UA_PATTERN)?.[2];
        if (configuredVersion && customUaVersion && configuredVersion !== customUaVersion) {
            throw codex63Error('Configured CODEX_VERSION differs from CODEX_USER_AGENT', 'CODEX_CLIENT_IDENTITY_MISMATCH');
        }
        const version = configuredVersion || customUaVersion || codexVersionForModel(model, CODEX_VERSION);
        return {
            userAgent: configuredUserAgent || defaultCodexUserAgent(version, configuredOriginator || CODEX_DEFAULT_ORIGINATOR),
            originator: configuredOriginator || CODEX_DEFAULT_ORIGINATOR,
            version,
            betaFeatures: configuredBeta || CODEX_DEFAULT_BETA_FEATURES
        };
    }

    buildHeaders(cacheId, stream = true, fingerprintState = null, model = '', serviceTier = '', responsesRequest = true) {
        recordObservedToken(this);
        const inboundHeaders = fingerprintState?.inboundHeaders || {};
        const getInboundHeader = (name) => Object.entries(inboundHeaders)
            .find(([key, value]) => key.toLowerCase() === name.toLowerCase() && value !== undefined && value !== null && String(value).trim())?.[1];
        const identity = this.resolveClientIdentity(model, getInboundHeader, fingerprintState?.policy);
        // 头集合对齐本机原生 Codex 抓包：无 host/Connection/Conversation_id/x-oai-web-search-eligible，
        // x-codex-installation-id 只放在 body client_metadata。
        const headers = {
            'authorization': `Bearer ${this.accessToken}`,
            'chatgpt-account-id': this.accountId,
            'content-type': 'application/json',
            'user-agent': identity.userAgent,
            'originator': identity.originator
        };
        if (identity.version) headers['version'] = identity.version;
        if (identity.betaFeatures) headers['x-codex-beta-features'] = identity.betaFeatures;
        if (model) {
            const tier = ['priority', 'ultrafast'].includes(serviceTier) ? `;tier=${serviceTier}` : '';
            headers['x-codex-routing-hint'] = `model=${model}${tier}`;
        }

        for (const name of [
            'x-codex-turn-metadata', 'x-codex-window-id', 'x-client-request-id', 'thread-id',
            'x-codex-guardian', 'x-codex-exclude', 'x-codex-exclude-stream-fields'
        ]) {
            const value = getInboundHeader(name);
            if (value !== undefined && value !== null && String(value).trim()) {
                headers[name] = name === 'thread-id' ? this.toSafeCacheHeaderValue(value) : String(value);
            }
        }
        // 入站兼容多种 session header，出站只保留原生形式 session-id。
        const inboundSession = ['session-id', 'session_id']
            .map(name => getInboundHeader(name))
            .find(value => value !== undefined && value !== null && String(value).trim());
        const sessionHeader = inboundSession || cacheId;
        if (sessionHeader) {
            headers['session-id'] = this.toSafeCacheHeaderValue(sessionHeader);
        }

        // 必须最后改写，让账号级指纹覆盖入站身份，同时维持唯一 canonical Session-Id。
        if (fingerprintState?.ids) {
            applyCodexFingerprintHeaders(headers, fingerprintState.ids);
        }

        // [turn-state-disabled 2026-09-23] 缓存票据注入与复用观测停用，仅保留客户端 x-codex-turn-state 透明透传。
        // const turnState = fingerprintState?.turnState || resolveCodexTurnStateForRequest({
        //     config: this.config,
        //     context: fingerprintState?.context || {},
        //     model
        // });
        // if (fingerprintState) fingerprintState.turnState = turnState;
        // if (turnState.value) headers[CODEX_TURN_STATE_HEADER] = turnState.value;
        // requestContext.get('runtimeRequest')?.setMetadata?.({
        //     codexTurnStateEnabled: turnState.enabled,
        //     codexTurnStateSource: turnState.source,
        //     codexTurnStateLength: turnState.length,
        //     codexTurnStateSkipReason: turnState.skipReason || null
        // });
        const inboundTurnState = resolveInboundCodexTurnState(fingerprintState?.context?.inboundCodexHeaders || {});
        if (inboundTurnState) headers[CODEX_TURN_STATE_HEADER] = inboundTurnState;

        const policy = fingerprintState?.policy || createCodexEgressPolicy(this.config, CONFIG);
        // SSE parsing and both conversion directions dispatch by event type/item, not
        // delta.sequence_number; reasoning ciphertext is read from the finished item.
        if (policy.identity === 'fixed' && CODEX_IDENTITY_PACKAGES[policy.identityVersion]?.excludeStreamFields && responsesRequest && stream &&
            !headers['x-codex-exclude-stream-fields']) {
            headers['x-codex-exclude-stream-fields'] = CODEX_IDENTITY_PACKAGES[policy.identityVersion].excludeStreamFields;
        }
        // 根据是否流式设置 Accept 头
        if (stream) {
            headers['accept'] = 'text/event-stream';
        } else {
            headers['accept'] = 'application/json';
        }

        return headers;
    }

    observeTurnStateFromResponse(responseHeaders, fingerprintState) {
        const getHeader = name => {
            if (typeof responseHeaders?.get === 'function') return responseHeaders.get(name);
            return Object.entries(responseHeaders || {})
                .find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
        };
        const value = normalizeCodexTurnState(getHeader(CODEX_TURN_STATE_HEADER));
        if (!value) return null;
        const context = fingerprintState?.context || {};
        context.downstreamCodexTurnState = value;
        const length = Buffer.byteLength(value, 'utf8');
        // [turn-state-disabled 2026-09-23] requestContext.get('runtimeRequest')?.setMetadata?.({ codexTurnStateResponseLength: length });
        return { observed: true, length, reusable: length === REUSABLE_CODEX_TURN_STATE_BYTES };
    }

    // [turn-state-disabled 2026-09-23] captureObservedTurnState 整体停用（缓存捕获）：
    // captureObservedTurnState(fingerprintState, model) {
    //     const context = fingerprintState?.context || {};
    //     const value = normalizeCodexTurnState(context.downstreamCodexTurnState);
    //     if (!value) return null;
    //     const captureOptions = {
    //         config: this.config,
    //         context,
    //         model,
    //         headers: { [CODEX_TURN_STATE_HEADER]: value }
    //     };
    //     const result = captureCodexTurnState(captureOptions);
    //     context.turnStateCacheOutcome = result.reason;
    //     context.turnStateCacheCaptured = result.captured === true;
    //     const resultPromise = captureCodexTurnStateAsync({ ...captureOptions, skipLocal: true });
    //     void resultPromise.catch(() => {});
    //     requestContext.get('runtimeRequest')?.setMetadata?.({
    //         codexTurnStateCaptured: result.captured,
    //         codexTurnStateResponseLength: result.length || Buffer.byteLength(value, 'utf8')
    //     });
    //     return result;
    // }

    /**
     * 构建 Codex 管理类接口请求头
     */
    buildManagementHeaders(policy = createCodexEgressPolicy(this.config, CONFIG)) {
        if (policy.identity === 'fixed') return this.buildUsageHeaders(policy);
        return {
            'authorization': `Bearer ${this.accessToken}`,
            'chatgpt-account-id': this.accountId,
            'oai-language': 'zh-CN',
            'originator': 'Codex Desktop',
            'accept': 'application/json',
            'sec-fetch-site': 'none',
            'sec-fetch-mode': 'no-cors',
            'sec-fetch-dest': 'empty',
            'priority': 'u=4, i'
        };
    }

    /**
     * 准备请求体
     */
    async* generateNativeImageStream(model, requestBody) {
        const signal = getRequestAbortSignal(requestBody, requestBody.signal);
        throwIfRequestAborted(signal);
        const fingerprintState = this.resolveFingerprintState(requestBody);
        const unified = fingerprintState.policy.identity === 'fixed' || (fingerprintState.policy.config.session !== undefined && fingerprintState.policy.config.session !== null && fingerprintState.policy.config.session !== '');
        const nativeHeaderState = unified ? fingerprintState : { policy: fingerprintState.policy };
        const prepared = prepareNativeImageRequest(model, requestBody);
        if (unified) applyCodexFingerprintClientMetadata(prepared.body, fingerprintState.ids);
        const reservation = this.reserveStrictAttempt(fingerprintState, model);
        try {
            await this.consumeProviderRpm(model, fingerprintState.policy);
            throwIfRequestAborted(signal);
            const config = { method: 'post', url: `${this.baseUrl}${prepared.path}`, data: prepared.body,
                headers: this.buildHeaders(undefined, true, nativeHeaderState, unified ? model : '', '', false), timeout: 300000, signal };
            this._applySidecar(config);
            const attempt = beginRequestAttempt(requestBody, {
                ...this.requestAttemptPolicy(fingerprintState, model), providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                providerUuid: this.config.uuid || null, plannedModel: model, outboundModel: model, stream: true });
            let hasVisibleOutput = false;
            let outcome = { status: 'error', errorCode: 'IMAGE_STREAM_INTERRUPTED' };
            try {
                reservation.commit();
                for await (const event of streamNativeImages(axios, config, model, {
                    codexLimits: true,
                    preserveStructuredErrors: fingerprintState.policy.retryPolicy === 'strict'
                })) {
                    if (event.type === 'response.completed') {
                        outcome = { status: 'success', upstreamResponseModel: event.response.model };
                        requestContext.get('runtimeRequest')?.setMetadata?.({ upstreamResponseModel: event.response.model });
                    }
                    hasVisibleOutput = true;
                    yield event;
                }
            } catch (error) {
                await captureSafeUpstreamErrorDiagnostic(error);
                this.applyRequestRetryPolicy(error, fingerprintState.policy, hasVisibleOutput);
                // The outer stream handler exits early after visible output. Persist
                // account cooldown here even when a partial image prevents replay.
                if ((fingerprintState.policy.retryPolicy === 'strict' || error.codexLimit) && Number(error.response?.status) === 429
                    && applyProviderRateLimitCooldown({ error, config: fingerprintState.policy.config,
                        providerPoolManager: getProviderPoolManager(), providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                        providerUuid: this.config.uuid, requestedModel: model })) error.credentialMarkedUnhealthy = true;
                if (fingerprintState.policy.retryPolicy !== 'strict') { error.skipRetry = true; error.shouldSwitchCredential = false; }
                outcome = { status: 'error', httpStatus: error.response?.status, errorCode: error.code };
                if (error.response?.status) {
                    error.origin = error.origin || 'upstream_codex';
                    const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
                    outcome = { status: 'error', ...requestAttemptErrorFields(error, diagnostic, attempt) };
                    applyNativeImageUpstreamCode(error, diagnostic);
                    await normalizeProviderErrorMessage(error, { status: error.response.status, context: 'native-image-stream' });
                }
                throw error;
            } finally { finishRequestAttempt(attempt, outcome); }
        } catch (error) { reservation.reject(error); throw error; }
        finally { reservation.release(); }
    }

    async generateNativeImage(model, requestBody, imageEdit) {
        const signal = getRequestAbortSignal(requestBody, imageEdit?.signal || requestBody.signal);
        throwIfRequestAborted(signal);
        const fingerprintState = this.resolveFingerprintState(requestBody);
        const unified = fingerprintState.policy.identity === 'fixed' || (fingerprintState.policy.config.session !== undefined && fingerprintState.policy.config.session !== null && fingerprintState.policy.config.session !== '');
        const nativeHeaderState = unified ? fingerprintState : { policy: fingerprintState.policy };
        const prepared = prepareNativeImageRequest(model, requestBody);
        if (unified) applyCodexFingerprintClientMetadata(prepared.body, fingerprintState.ids);
        const reservation = this.reserveStrictAttempt(fingerprintState, model);
        try {
            await this.consumeProviderRpm(model, fingerprintState.policy);
            throwIfRequestAborted(signal);
            const attempt = beginRequestAttempt(requestBody, {
                ...this.requestAttemptPolicy(fingerprintState, model),
                providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                providerUuid: this.config.uuid || null, plannedModel: model, outboundModel: model, stream: false,
                ...(imageEdit ? { imageEditSent: false } : {})
            });
            try {
                const config = { method: 'post', url: `${this.baseUrl}${prepared.path}`, data: prepared.body,
                    headers: this.buildHeaders(undefined, false, nativeHeaderState, unified ? model : '', '', false), timeout: 300000, signal };
                this._applySidecar(config);
                checkImageAuthRetry(requestBody, config);
                const result = imageEdit
                    ? await sendCodexImageEdit(config, imageEdit, attempt, () => reservation.commit())
                    : await (reservation.commit(), sendCapturedRequest(axios, config));
                const response = nativeImageResponse(result.data, model);
                requestContext.get('runtimeRequest')?.setMetadata?.({ upstreamResponseModel: response.model });
                finishRequestAttempt(attempt, { status: 'success', httpStatus: result.status, upstreamResponseModel: response.model });
                return { type: 'response.completed', response };
            } catch (error) {
                // Apply the no-replay decision before every early exit, including transport failures.
                await captureSafeUpstreamErrorDiagnostic(error);
                this.applyRequestRetryPolicy(error, fingerprintState.policy);
                if (fingerprintState.policy.retryPolicy !== 'strict') { error.shouldSwitchCredential = false; error.skipRetry = true; }
                const cancelled = signal?.aborted || error.name === 'CanceledError' || error.name === 'AbortError' || error.code === 'ERR_CANCELED';
                if (cancelled) {
                    finishRequestAttempt(attempt, { status: 'client_aborted', httpStatus: error.response?.status });
                    const aborted = requestAbortedError(signal);
                    aborted.shouldSwitchCredential = false;
                    if (error.response?.status) {
                        error.origin ||= 'upstream_codex';
                        // A known provider failure may update account state, never replay a cancelled request.
                        error.skipRetry = true; error.shouldSwitchCredential = false;
                        aborted.providerFailure = error;
                    }
                    throw aborted;
                }
                if (!error.response?.status) {
                    finishRequestAttempt(attempt, { status: 'error' });
                    throw error;
                }
                // 上游 HTTP 错误：标记来源并读取脱敏后的上游错误，避免对外兜底成“2API 内部”。
                error.origin = error.origin || 'upstream_codex';
                const diagnostic = await captureSafeUpstreamErrorDiagnostic(error);
                finishRequestAttempt(attempt, {
                    status: 'error',
                    ...requestAttemptErrorFields(error, diagnostic, attempt),
                    ...(imageEdit ? { upstreamRequestId: attempt?.upstreamRequestId, errorMessage: null } : {})
                });
                applyNativeImageUpstreamCode(error, diagnostic);
                await normalizeProviderErrorMessage(error, { status: error.response.status, context: 'native-image' });
                throw error;
            }
        } catch (error) { reservation.reject(error); throw error; }
        finally { reservation.release(); }
    }

    async prepareRequestBody(model, requestBody, stream, fingerprintIds = null) {
        const policy = this.resolveFingerprintState(requestBody).policy || createCodexEgressPolicy(this.config, CONFIG);
        const policyConfig = policy.config;
        requestBody = normalizeCodexPageContext(requestBody);
        // 明确会话维度：优先 OpenAI metadata，其次 Codex CLI client_metadata
        const sessionId = resolveCodexSessionId(requestBody);

        // 判断速度档位并确定默认值
        const normalizedModel = String(model || '').trim();
        assertGpt63Speed(normalizedModel, requestBody.service_tier);
        const isUltraFastModel = /-ultrafast$/i.test(normalizedModel);
        const isFastModel = /-fast$/i.test(normalizedModel);
        const isSpeedModel = isUltraFastModel || isFastModel;
        const upstreamModel = isSpeedModel
            ? normalizedModel.replace(/-(?:fast|ultrafast)$/i, '')
            : resolveGptImageModelAlias(normalizedModel);
        const defaultServiceTier = isUltraFastModel ? 'ultrafast' : isFastModel ? 'priority' : 'default';
        const defaultReasoningEffort = isSpeedModel ? 'xhigh' : 'medium';

        // 图片模型通过独立配置的辅助主模型调用 image_generation 工具。
        const isImageModel = isSupportedGptImageModel(upstreamModel) && upstreamModel !== 'gpt-image-2.5';
        const effectiveUpstreamModel = isImageModel
            ? normalizeCodexImageHelperModel(resolveCodexImageHelperModel(policy.globalConfig, policyConfig))
            : resolveCodexOutboundModel(upstreamModel, policyConfig);

        assertGpt63Speed(effectiveUpstreamModel, requestBody.service_tier || defaultServiceTier);
        const incompatible = codex63OutboundRejection(effectiveUpstreamModel, policyConfig);
        if (incompatible) throw codex63Error('gpt-6.3-astra requires a consistent Codex client identity >= 0.177.0', incompatible);
        if (isGpt63Model(effectiveUpstreamModel) && this.codexCatalogEvidence?.identityKey === this.catalogIdentityKey(policy) &&
            this.codexCatalogEvidence.expires > Date.now() && !this.codexCatalogEvidence.models.has('gpt-6.3-astra')) {
            throw codex63Error('Account catalog does not offer gpt-6.3-astra', 'CODEX_ACCOUNT_MODEL_UNAVAILABLE');
        }

        // 凭据级改写到 5.6 系列时，5.6 无 max 档位，降为 xhigh
        const remapApplied = !isImageModel && resolveCodexModelRemap(upstreamModel, policyConfig) !== null;
        let cleanedBody = sanitizeCodexModelParameters(effectiveUpstreamModel, {...requestBody});
        let timeProxy = null;
        let timeAudit = { action: 'unbound' };
        if (policyConfig.PROXY_ID) {
            try {
                timeProxy = assertVerifiedCodexProxy(policyConfig);
                if (policy.timeContext === 'proxy') {
                    const rewritten = rewriteProxyTimeContext(cleanedBody, timeProxy.geo.timezone);
                    cleanedBody = rewritten.body;
                    timeAudit = { ...rewritten.audit, proxyId: timeProxy.id };
                } else timeAudit = { action: 'disabled', proxyId: timeProxy.id };
            } catch (error) {
                requestContext.get('runtimeRequest')?.setMetadata?.({ proxyTimeContext: { action: 'rejected', code: error.code || 'PROXY_TIME_CONTEXT_FAILED' } });
                throw error;
            }
        }
        requestContext.get('runtimeRequest')?.setMetadata?.({ proxyTimeContext: timeAudit });
        delete cleanedBody[CODEX_FINGERPRINT_CONTEXT_KEY];
        delete cleanedBody._nativeImageCount;
        delete cleanedBody.metadata;
        delete cleanedBody.previous_response_id;
        delete cleanedBody.prompt_cache_retention;
        delete cleanedBody.safety_identifier;
        delete cleanedBody.stream_options;
        for (const unsupportedKey of CODEX_UNSUPPORTED_BODY_KEYS) delete cleanedBody[unsupportedKey];
        cleanedBody.input = sanitizeCodexReasoningInput(cleanedBody.input);

        // 【关键修复】确保传给上游的模型名称不带速度后缀
        // 即使 originalRequestBody 中已经带了 model，这里也必须覆盖
        cleanedBody.model = effectiveUpstreamModel;

        if (isImageModel) {
            // 图像模型：强制使用 image_generation 工具，不加 web_search
            const imageToolConfig = {type: 'image_generation', model: upstreamModel};
            applyImageToolOptions(imageToolConfig, cleanedBody._imageToolOptions);
            if (cleanedBody._imageSize && !imageToolConfig.size) {
                imageToolConfig.size = cleanedBody._imageSize;
            }
            if (cleanedBody._imageQuality && !imageToolConfig.quality) {
                imageToolConfig.quality = cleanedBody._imageQuality;
            }
            delete cleanedBody._imageSize;
            delete cleanedBody._imageQuality;
            delete cleanedBody._imageToolOptions;
            delete cleanedBody._imagePromptConstraintApplied;
            cleanedBody.tools = [imageToolConfig];
            // 服务器要求 instructions 非空
            if (!cleanedBody.instructions?.trim()) {
                cleanedBody.instructions = 'You are a helpful assistant.';
            }
            const imageToolLogDetails = Object.entries(imageToolConfig)
                .filter(([key]) => key !== 'type')
                .map(([key, value]) => `${key}=${value}`)
                .join(', ');
            logger.info(`[Codex] Image model detected: ${upstreamModel} -> ${effectiveUpstreamModel} with image_generation tool${imageToolLogDetails ? `, ${imageToolLogDetails}` : ''}`);
        } else {
            // 历史搜索项缺少工具声明时上游可能返回 502。普通对话、函数历史均不启用搜索。
            const input = Array.isArray(cleanedBody.input) ? cleanedBody.input : [];
            const hasSearch = tools => Array.isArray(tools) && tools.some(tool =>
                tool?.type === 'web_search' || tool?.type === 'web_search_preview');
            const searchDeclared = hasSearch(cleanedBody.tools)
                || input.some(item => item?.type === 'additional_tools' && hasSearch(item.tools));
            const injected = cleanedBody.tool_choice !== 'none'
                && !searchDeclared
                && input.some(item => item?.type === 'web_search_call')
                && (cleanedBody.tools == null || Array.isArray(cleanedBody.tools));
            if (injected) {
                cleanedBody.tools = [...(cleanedBody.tools ?? []), { type: 'web_search', external_web_access: true }];
            }
            // 无工具的严格 JSON 请求无需补默认工具选择。
            if (cleanedBody.tool_choice === undefined && !omitImplicitToolChoice(cleanedBody)) {
                cleanedBody.tool_choice = 'auto';
            }
            recordSchemaTools(cleanedBody, injected, searchDeclared || injected);
        }

        if (isSpeedModel) {
            logger.info(`[Codex] Detected speed model: ${normalizedModel} -> ${upstreamModel}, service_tier: ${cleanedBody.service_tier || defaultServiceTier}`);
        }

        const providedPromptCacheKey = getProvidedPromptCacheKey(requestBody);
        const explicitSessionScope = resolveCodexSessionScope(requestBody);
        const providerScope = String(policyConfig.uuid || this.uuid || policyConfig.MODEL_PROVIDER || 'unknown-provider');
        const templateFingerprint = explicitSessionScope ? null : buildCodexTemplateFingerprint({
            potluckApiKey: policyConfig.potluckApiKey || '',
            model: effectiveUpstreamModel,
            upstreamBody: cleanedBody
        });
        const sharedScope = explicitSessionScope
            ? `${providerScope}:session:${crypto.createHash('sha256').update(explicitSessionScope).digest('hex')}`
            : `${providerScope}:template:${templateFingerprint}`;
        let cacheKeySource = providedPromptCacheKey
            ? 'client_explicit'
            : explicitSessionScope ? 'shared_session' : 'shared_template';
        let cacheCoordinationStatus = providedPromptCacheKey ? 'shared' : 'degraded';
        let cache = providedPromptCacheKey ? { id: providedPromptCacheKey } : null;

        if (!providedPromptCacheKey) {
            try {
                const coordination = getProviderPoolManager()?.coordination;
                if (coordination?.resolvePromptCacheKey) {
                    cache = {
                        id: await coordination.resolvePromptCacheKey(sharedScope, { ttlMs: 3600000 }),
                        expire: Date.now() + 3600000
                    };
                    cacheCoordinationStatus = 'shared';
                }
            } catch (error) {
                logger.warn(`[Codex] Shared prompt cache coordination unavailable; using local fallback: ${error.message}`);
            }

            if (!cache?.id) {
                cacheKeySource = 'local_fallback';
                const localCacheKey = `${providerScope}:${explicitSessionScope ? `session:${sessionId}` : `template:${templateFingerprint}`}`;
                cache = this.conversationCache.get(localCacheKey);
                if (!cache || cache.expire < Date.now()) {
                    cache = { id: crypto.randomUUID(), expire: Date.now() + 3600000 };
                    this.conversationCache.set(localCacheKey, cache);
                }
            }
        }

        const independentReasoning = isGpt61Model(effectiveUpstreamModel) || isGpt62Model(effectiveUpstreamModel) || isGpt63Model(effectiveUpstreamModel);

        // 注意：requestBody 已经去除了 metadata
        const result = {
            ...cleanedBody,
            store: cleanedBody.store ?? false,
            parallel_tool_calls: cleanedBody.parallel_tool_calls ?? true,
            include: cleanedBody.include || ['reasoning.encrypted_content'],
            service_tier: (isSpeedModel && (!cleanedBody.service_tier || cleanedBody.service_tier === 'default'))
                ? defaultServiceTier
                : (cleanedBody.service_tier || defaultServiceTier),
            reasoning: {
                ...cleanedBody.reasoning,
                effort: ((effort) => (remapApplied && !isGpt62Model(effectiveUpstreamModel) && !isGpt63Model(effectiveUpstreamModel) && effort === 'max' ? 'xhigh' : effort))(
                    normalizeCodexReasoningEffort(effectiveUpstreamModel,
                        independentReasoning
                            ? (cleanedBody.reasoning?.effort ?? cleanedBody.reasoning_effort)
                            : cleanedBody.reasoning?.effort, isSpeedModel) || defaultReasoningEffort),
                summary: cleanedBody.reasoning?.summary || 'auto'
            },
            stream,
            prompt_cache_key: cache.id
        };
        if (isGpt63Model(effectiveUpstreamModel)) {
            result.reasoning = { summary: 'auto', ...normalizeGpt63Reasoning(cleanedBody) };
        }
        // 指纹在缓存键确定后再落到 body，避免改写后的 client_metadata 影响模板缓存指纹；
        // 非 device 模式下 prompt_cache_key 与 session-id 取同一 ID（原生根会话不变量）。
        if (fingerprintIds) {
            bindCodexFingerprintConversation(fingerprintIds, policyConfig, cache.id);
            if (fingerprintIds.sessionId) result.prompt_cache_key = fingerprintIds.sessionId;
            applyCodexFingerprintClientMetadata(result, fingerprintIds);
        }
        stripLiteMarker(result);

        if (!result.instructions) {
            result.instructions = '';
        }
        if ((!Array.isArray(result.tools) || result.tools.length === 0)
            && !(Array.isArray(result.input) && result.input.some(item =>
                item?.type === 'additional_tools' && Array.isArray(item.tools) && item.tools.length))) {
            delete result.parallel_tool_calls;
        }

        // Hosted image generation rejects the text model's default medium effort as image complexity.
        if (isImageModel) {
            result.reasoning.effort = null;
            delete result.reasoning_effort;
        }
        delete result.messages;
        if (independentReasoning) delete result.reasoning_effort;

        if (!["default", "priority", "fast", "ultrafast"].includes(result.service_tier)) {
            delete result.service_tier;
        }
        // 原生 Codex 不发送 default 档位（本机配置 service_tier="default" 时抓包中无该字段）；计费只区分 priority/fast/ultrafast。
        if (result.service_tier === 'default') {
            delete result.service_tier;
        }

        // 监控钩子：内部请求转换
        const requestId = requestContext.get('requestId');
        if (requestId) {
            try {
                const {getPluginManager} = await import('../../core/plugin-manager.js');
                const pluginManager = getPluginManager();
                if (pluginManager) {
                    await pluginManager.executeHook('onInternalRequestConverted', {
                        requestId,
                        internalRequest: result,
                        converterName: 'prepareRequestBody'
                    });
                    await pluginManager.executeHook('onUpstreamRequestPrepared', {
                        requestId,
                        captureKeyHash: requestContext.get('captureKeyHash') || null,
                        providerUuid: policyConfig.uuid || null,
                        workerId: process.env.RUNTIME_WORKER_ID || null,
                        model: effectiveUpstreamModel,
                        clientPromptCacheKey: providedPromptCacheKey || null,
                        finalPromptCacheKey: result.prompt_cache_key,
                        cacheKeySource,
                        cacheCoordinationStatus,
                        templateFingerprint,
                        originalRequestBody: requestBody,
                        upstreamRequestBody: result
                    });
                }
            } catch (e) {
                logger.error('[Codex] Error calling onInternalRequestConverted hook:', e.message);
            }
        }

        if (timeProxy) this.timeContextProxyStates.set(result, timeProxy);
        return result;
    }

    /**
     * 刷新访问令牌
     */
    async refreshAccessToken(beforeRename) {
        if (!this.refreshToken) {
            this.logAccessTokenOnlyRefreshSkipped();
            throw new Error('Cannot refresh Codex access-token-only credential without refresh_token.');
        }

        try {
            const newTokens = await refreshCodexTokensWithRetry(this.refreshToken, this.config);

            const subscriptionWindow = mergeCodexSubscriptionWindow(
                {
                    subscription_active_start: this.subscription_active_start || null,
                    subscription_active_until: this.subscription_active_until || null
                },
                newTokens
            );
            // 关键修复：refreshCodexTokensWithRetry 返回字段名是 `expired`（ISO string），不是 `expire`
            const expiredValue = newTokens.expired || newTokens.expire || newTokens.expires_at || newTokens.expiresAt;
            let parsedExpiry = expiredValue ? new Date(expiredValue) : null;
            if (!parsedExpiry || Number.isNaN(parsedExpiry.getTime())) {
                // 如果上游没返回可解析的过期时间，保守处理：按 1h 有效期估算（避免 expiresAt 变成 NaN 导致永不刷新）
                parsedExpiry = new Date(Date.now() + 3600 * 1000);
                logger.warn('[Codex] Token refresh did not include a valid expiry time; falling back to 1h from now');
            }

            // Publish to the in-memory adapter only after the guarded rename succeeds.
            await this.saveCredentials({
                id_token: newTokens.id_token || this.idToken || '',
                access_token: newTokens.access_token,
                refresh_token: newTokens.refresh_token,
                account_id: newTokens.account_id || this.accountId,
                last_refresh: new Date().toISOString(),
                email: newTokens.email || this.email,
                type: 'codex',
                expired: parsedExpiry.toISOString(),
                subscription_active_start: subscriptionWindow.subscription_active_start || null,
                subscription_active_until: subscriptionWindow.subscription_active_until || null
            }, beforeRename);

            // 刷新成功，重置 PoolManager 中的刷新状态并标记为健康
            const poolManager = getProviderPoolManager();
            if (poolManager && this.uuid) {
                poolManager.resetProviderRefreshStatus(this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API, this.uuid, this.config);
            }
            logger.info('[Codex] Token refreshed successfully');
        } catch (error) {
            logger.error('[Codex] Failed to refresh token:', error.message);
            throw error;
        }
    }

    /**
     * 检查 token 是否即将过期
     */
    isExpiryDateNear() {
        if (!this.expiresAt) return true;
        const expiry = this.expiresAt.getTime();
        // 如果 expiresAt 是 Invalid Date（NaN），必须视为“接近过期/已过期”，否则刷新永远不会触发
        if (Number.isNaN(expiry)) {
            logger.warn('[Codex] expiresAt is invalid (NaN). Treating as near expiry to force refresh');
            return true;
        }
        const nearMinutes = refreshLeadMinutes(this, 20);
        const {message, isNearExpiry} = formatExpiryLog('Codex', expiry, nearMinutes);
        logger.info(message);
        return isNearExpiry;
    }

    /**
     * 获取凭据文件路径
     */
    getCredentialsPath() {
        const email = this.config.CODEX_EMAIL || this.email || 'default';

        // 1) 优先使用配置中指定的路径（号池模式/显式配置）
        if (this.config.CODEX_OAUTH_CREDS_FILE_PATH) {
            return this.config.CODEX_OAUTH_CREDS_FILE_PATH;
        }

        // 2) 如果本次是从 configs/codex 扫描加载的，务必写回同一文件
        if (this.credsPath) {
            return this.credsPath;
        }

        // 3) 兜底：写入 configs/codex（与 OAuth 保存默认目录保持一致，避免“读取 configs/codex、写入 .codex”导致永远读到旧 token）
        const projectDir = process.cwd();
        return path.join(projectDir, 'configs', 'codex', `${Date.now()}_codex-${email}_oauth_creds.json`);
    }

    /**
     * 保存凭据
     */
    async saveCredentials(document, beforeRename) {
        const credsPath = this.getCredentialsPath();
        const data = JSON.stringify(document, null, 2);
        await fs.mkdir(path.dirname(credsPath), { recursive: true });
        await atomicWriteFile(credsPath, data, { encoding: 'utf8', mode: 0o600, beforeRename: () => beforeRename?.(document) });
        this.credsPath = credsPath;
        this.applyCredentials(document);
    }

    /**
     * 检查文件是否存在
     */
    async fileExists(filePath) {
        try {
            await fs.access(filePath);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * 收集 Codex 输出项
     */
    collectCodexOutputItemDone(eventData, outputItemsByIndex, outputItemsFallback) {
        if (!eventData.item) {
            return;
        }
        if (eventData.output_index !== undefined) {
            outputItemsByIndex.set(eventData.output_index, eventData.item);
        } else {
            outputItemsFallback.push(eventData.item);
        }
    }

    /**
     * 修正 Codex 完成输出
     */
    patchCodexCompletedOutput(eventData, outputItemsByIndex, outputItemsFallback) {
        const response = eventData.response || {};
        const output = response.output;

        const shouldPatch = (!output || !Array.isArray(output) || output.length === 0) &&
            (outputItemsByIndex.size > 0 || outputItemsFallback.length > 0);

        if (!shouldPatch) {
            return eventData;
        }

        const items = [];
        // 按索引排序
        const sortedIndexes = Array.from(outputItemsByIndex.keys()).sort((a, b) => a - b);
        for (const idx of sortedIndexes) {
            items.push(outputItemsByIndex.get(idx));
        }
        // 添加 fallback 项
        items.push(...outputItemsFallback);
        Object.defineProperty(items, CODEX_OUTPUT_INDICES, { value: sortedIndexes });

        if (!eventData.response) {
            eventData.response = {};
        }
        eventData.response.output = items;

        return eventData;
    }

    /**
     * 解析 SSE 流
     */
    async* parseSSEStream(stream, responseHeaders) {
        const outputItemsByIndex = new Map();
        const outputItemsFallback = [];
        let unsafe = false;
        for await (const frame of readCodexFrames(stream)) {
            if (frame.done) continue;
            unsafe ||= frame.multiline || frame.malformed;
            if (frame.malformed) continue;
            const parsed = frame.event;
            const error = createCodexTerminalError(parsed, responseHeaders);
            if (error) throw unsafe ? preventFrameReplay(error) : error;
            // A later failure can still inform cooldown, never a new dispatch.
            unsafe ||= parsed.type === 'response.completed' || parsed.type === 'response.incomplete';
            if (parsed.type === 'response.output_item.done') {
                this.collectCodexOutputItemDone(parsed, outputItemsByIndex, outputItemsFallback);
            }
            yield parsed.type === 'response.completed'
                ? this.patchCodexCompletedOutput(parsed, outputItemsByIndex, outputItemsFallback)
                : parsed;
        }
    }

    /**
     * 解析非流式响应
     */
    parseNonStreamResponse(data, { redactError = false, responseHeaders, attempt } = {}) {
        let upstreamTerminal = 'unknown';
        const captureSchemaEvidence = beginChatEvidence();
        let schemaTerminal = null;
        const schemaDone = [];
        const schemaAdded = [];
        let schemaUnsafe = false;
        let schemaResponseId;
        // 确保 data 是字符串
        const responseText = typeof data === 'string' ? data : String(data);

        // 从 SSE 流中提取所有事件，累积 output
        const frames = createCodexFrames();
        let unsafeFrame = false;
        const outputItems = new Map(); // id -> output item
        const fragmentItems = [];
        let activeItem = null;
        const fragmentItem = event => {
            const id = event.item_id || event.item?.id;
            const index = Number.isInteger(event.output_index) ? event.output_index : null;
            // A matching index never authorizes relabelling a different item, or vice versa.
            const matches = fragmentItems.filter(value =>
                (!id || !value.id || value.id === id) && (index === null || value.index === null || value.index === index)
                && ((id && value.id === id) || (index !== null && value.index === index)));
            let item = matches.length === 1 ? matches[0] : null;
            if (!item && !id && index === null) item = activeItem || (fragmentItems.length === 1 ? fragmentItems[0] : fragmentItems.find(value => !value.id && value.index === null));
            if (!item) { item = { id, index, order: fragmentItems.length, parts: new Map() }; fragmentItems.push(item); }
            if (id) item.id = id;
            if (index !== null) item.index = index;
            return item;
        };
        const collectFragment = event => {
            const kind = event.type.startsWith('response.refusal.') ? 'refusal' : 'output_text';
            const value = event.type.endsWith('.delta') ? event.delta : kind === 'refusal' ? event.refusal : event.text;
            if (typeof value !== 'string' || value.length === 0) return;
            const item = fragmentItem(event);
            const index = Number.isInteger(event.content_index) ? event.content_index : 0;
            const key = `${index}:${kind}`;
            let part = item.parts.get(key);
            if (!part) { part = { kind, index, explicitIndex: Number.isInteger(event.content_index), text: '', done: false, order: item.parts.size }; item.parts.set(key, part); }
            part.explicitIndex ||= Number.isInteger(event.content_index);
            if (event.type.endsWith('.done')) { part.text = value; part.done = true; }
            else if (!part.done) part.text += value;
        };

        const outputItemsByIndex = new Map();
        const outputItemsFallback = [];

        let completedEvent = null;
        let completedTerminalSeen = false;
        let explicitFinalOutput = false;

        const bufferedFrames = frames.push(responseText, true);
        for (const frame of bufferedFrames) {
            if (frame.done) continue;
            unsafeFrame ||= frame.multiline || frame.malformed;
            if (frame.malformed) continue;
            try {
                const parsed = frame.event;
                if (captureSchemaEvidence) {
                    for (const id of [parsed.response_id, parsed.response?.id]) {
                        if (id == null) continue;
                        if (typeof id !== 'string' || !id || (schemaResponseId && schemaResponseId !== id)) schemaUnsafe = true;
                        schemaResponseId = id;
                    }
                    if (parsed.item_id != null && parsed.item?.id != null && parsed.item_id !== parsed.item.id) schemaUnsafe = true;
                }
                // Keep the first response and its usage, but contradictory
                // terminals cannot certify complete delivery, even without an observer.
                if (completedTerminalSeen && ['response.completed', 'response.incomplete'].includes(parsed.type)) {
                    schemaUnsafe = true;
                    upstreamTerminal = 'unknown';
                }
                // Freeze the material for delivery at the first terminal, but still surface later failures.
                if (completedEvent && !['error', 'response.failed', 'response.incomplete'].includes(parsed.type)) continue;
                switch (parsed.type) {
                    case 'error':
                    case 'response.failed':
                    case 'response.incomplete': {
                        if (!completedEvent || parsed.type !== 'response.incomplete') upstreamTerminal = nativeTerminal(parsed);
                        const error = createCodexTerminalError(parsed, responseHeaders);
                        if (error) {
                            // Inspect only the next already-buffered event. Never wait
                            // for another network read or change the first failure.
                            if (parsed.type === 'error') {
                                try {
                                    const next = bufferedFrames.next().value?.event;
                                    if (matchingFailure({ type: parsed.type, error: parsed.error, sequence: parsed.sequence_number }, next)) {
                                        Object.assign(error, terminalTier(next));
                                    }
                                } catch {
                                    // Diagnostic lookahead must never mask the original error.
                                }
                            }
                            if (!redactError) logger.error('[Codex] Non-stream terminal response rejected');
                            if (completedEvent) {
                                // Non-pool and tool requests may have no output observer.
                                // Keep the first terminal's usage even if the late error
                                // refers to another response or claims a different total.
                                error.codexAfterTerminal = true;
                                if (attempt) {
                                    const usage = normalizeUsageCandidate(completedEvent.response?.usage);
                                    if (usage) attempt.usage = usage;
                                }
                                throw preventFrameReplay(error);
                            }
                            throw unsafeFrame ? preventFrameReplay(error) : error;
                        }
                        if (!completedEvent && parsed.type === 'response.incomplete') {
                            completedEvent = this.patchCodexCompletedOutput(parsed, outputItemsByIndex, outputItemsFallback);
                        }
                        break;
                    }
                    case 'response.output_item.added':
                        if (captureSchemaEvidence) schemaAdded.push({index:parsed.output_index,item:parsed.item});
                        if (parsed.item) {
                            outputItems.set(parsed.item.id || `index:${parsed.output_index ?? outputItems.size}`, parsed.item);
                            activeItem = fragmentItem(parsed);
                        }
                        break;
                    case 'response.output_item.done':
                        if (captureSchemaEvidence) {
                            schemaDone.push({ index: parsed.output_index, item: parsed.item });
                        }
                        this.collectCodexOutputItemDone(parsed, outputItemsByIndex, outputItemsFallback);
                        break;
                    case 'response.output_text.delta':
                    case 'response.output_text.done':
                    case 'response.refusal.delta':
                    case 'response.refusal.done':
                        if (parsed.type.startsWith('response.refusal.')) schemaUnsafe = true;
                        collectFragment(parsed);
                        break;
                    case 'response.completed':
                        upstreamTerminal = nativeTerminal(parsed);
                        if (captureSchemaEvidence) schemaTerminal = {
                            status: parsed.response?.status,
                            // The legacy recovery path can push added-only items
                            // into an empty terminal array. Keep that absence stable.
                            output: Array.isArray(parsed.response?.output) ? parsed.response.output.slice() : parsed.response?.output
                        };
                        completedTerminalSeen = true;
                        explicitFinalOutput = Array.isArray(parsed.response?.output) && parsed.response.output.length > 0;
                        completedEvent = this.patchCodexCompletedOutput(parsed, outputItemsByIndex, outputItemsFallback);
                        break;
                }
            } catch (e) {
                if (e.message.startsWith('Codex API error')) {
                    throw e;
                }
                // 继续解析下一行
                if (redactError) logger.debug('[Codex] Failed to parse image edit SSE line');
                else logger.debug('[Codex] Non-stream SSE line rejected');
            }
        }

        if (!completedEvent) {
            // 如果我们已经收集到了一些输出项或文本，尝试合成一个完成事件
            if ([...outputItems.values(), ...outputItemsByIndex.values(), ...outputItemsFallback].some(item => item?.type !== 'message' || item.content?.some(part => part?.text || part?.refusal))) {
                logger.warn('[Codex] No completed response found, but some output items were received. Synthesizing response.');

                // 构造一个模拟的 completed 事件
                completedEvent = {
                    type: 'response.completed',
                    response: {
                        id: 'synth_' + Date.now(),
                        status: 'completed',
                        object: 'response',
                        model: 'unknown',
                        output: []
                    }
                };

                // 使用 patchCodexCompletedOutput 填充输出
                completedEvent = this.patchCodexCompletedOutput(completedEvent, outputItemsByIndex, outputItemsFallback);

                // 如果 patch 后还是没输出，尝试直接从 outputItems 填充
                if (completedEvent.response.output.length === 0 && outputItems.size > 0) {
                    completedEvent.response.output = Array.from(outputItems.values());
                }
            } else {
                logger.error('[Codex] No completed response found in Codex response');
                logger.debug('[Codex] Non-stream response missing completion');

                throw new Error('stream error: stream disconnected before completion: stream closed before response.completed');
            }
        }

        // Incomplete responses may repair matching text slots only when the terminal
        // already contains deliverable text. Never manufacture success from an empty failure.
        const partial = completedEvent.type === 'response.incomplete' && completedEvent.response?.status === 'incomplete'
            && Array.isArray(completedEvent.response.output) && completedEvent.response.output.some(item =>
                item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
                && item.content.some(p => p?.type === 'output_text' && typeof p.text === 'string' && p.text.length > 0));
        if ((completedTerminalSeen || partial) && completedEvent.response) {
            const output = Array.isArray(completedEvent.response.output) ? completedEvent.response.output : [];
            const finalOutputHasEntries = output.length > 0;
            if (output.length === 0 && outputItems.size > 0) output.push(...outputItems.values());
            const doneIndices = new Map([...outputItemsByIndex].map(([index, item]) => [item, index]));
            const entries = output.map((item, order) => {
                const index = explicitFinalOutput || partial ? order
                    : doneIndices.get(item) ?? fragmentItems.find(record => record.id && record.id === item?.id)?.index ?? order;
                return { item, index, order };
            });
            for (const record of fragmentItems) {
                const parts = [...record.parts.values()].filter(part => part.text.length > 0)
                    .sort((a, b) => a.index - b.index || a.order - b.order);
                if (parts.length === 0) continue;
                let entry = record.id ? entries.find(value => value.item?.id === record.id
                    && (record.index === null || value.index === record.index)) : null;
                if (!entry && record.index !== null) entry = entries.find(value => value.index === record.index && value.item?.type === 'message' && (!record.id || !value.item.id));
                if (!entry && record.index === null && fragmentItems.length === 1) entry = entries.find(value => value.item?.type === 'message' && value.item.role === 'assistant' && !value.item.id);
                if (!entry && !record.id && record.index === null) entry = entries.find(value => value.item?.type === 'message' && value.item.role === 'assistant');
                if (!entry) {
                    // An explicit terminal outranks fragments. If output came only from
                    // item.done, independent messages can still be missing from that list.
                    if (partial || explicitFinalOutput) continue;
                    if (finalOutputHasEntries && (!record.id || record.index === null || outputItemsFallback.length
                        || outputItemsByIndex.has(record.index) || entries.some(e => e.item?.type !== 'message'))) continue;
                    const item = { type: 'message', role: 'assistant', content: [] };
                    if (record.id) item.id = record.id;
                    entry = { item, index: record.index ?? entries.length, order: entries.length };
                    entries.push(entry);
                }
                if (entry.item.type !== 'message' || entry.item.role !== 'assistant') continue;
                if (partial && (!record.id || record.id !== entry.item.id
                    || (record.index !== null && record.index !== entry.index))) continue;
                const content = Array.isArray(entry.item.content) ? [...entry.item.content] : [];
                const nonempty = part => part && ((typeof part.text === 'string' && part.text.length > 0)
                    || (typeof part.refusal === 'string' && part.refusal.length > 0)
                    || !['output_text', 'refusal'].includes(part.type));
                for (const part of parts) {
                    const existing = content[part.index];
                    if (partial && (existing?.type !== 'output_text' || part.kind !== 'output_text')) continue;
                    if (nonempty(existing)) continue;
                    if (!part.explicitIndex && content.some(nonempty)) continue;
                    const recovered = part.kind === 'refusal' ? { type: 'refusal', refusal: part.text }
                        : { type: 'output_text', text: part.text };
                    if (existing) content[part.index] = recovered;
                    else content.push(recovered);
                }
                entry.item = { ...entry.item, content };
            }
            completedEvent.response.output = entries.sort((a, b) => a.index - b.index || a.order - b.order).map(value => value.item);
        }

        recordChatEvidence(completedEvent, schemaTerminal, schemaDone, schemaUnsafe, schemaAdded);
        Object.defineProperty(completedEvent, UPSTREAM_TERMINAL, {value:upstreamTerminal});
        return completedEvent;
    }

    /**
     * 列出可用模型
     */
    catalogIdentityKey(policy = createCodexEgressPolicy(this.config, CONFIG)) {
        const identity = this.resolveClientIdentity('', () => undefined, policy);
        return JSON.stringify([identity.version, identity.userAgent, identity.originator, this.config.providerConfigRevision || 0, this.accountId, crypto.createHash('sha256').update(this.accessToken || '').digest('hex')]);
    }

    supportsConfiguredModel(model) {
        if (codex63ConfigRejection(model, this.config)) return false;
        const target = resolveCodexOutboundModel(String(model || '').replace(/-(?:fast|ultrafast)$/i, ''), this.config);
        const evidence = this.codexCatalogEvidence;
        return !isGpt63Model(target) || !evidence || evidence.expires <= Date.now() ||
            evidence.identityKey !== this.catalogIdentityKey() || evidence.models.has('gpt-6.3-astra');
    }

    async getCodex62UltrafastModels(policy = createCodexEgressPolicy(this.config, CONFIG)) {
        try {
            await this.initialize();
        } catch {
            return new Set();
        }
        if (!this.accessToken) return new Set();
        const cache = this.codex62Catalog;
        const identityKey = this.catalogIdentityKey(policy);
        if (cache?.token === this.accessToken && cache.accountId === this.accountId && cache.identityKey === identityKey && cache.expires > Date.now()) {
            return cache.result;
        }

        const catalog = { token: this.accessToken, accountId: this.accountId, identityKey, expires: Infinity };
        this.codex62Catalog = catalog;
        catalog.result = (async () => {
            try {
                const identity = this.resolveClientIdentity('', () => undefined, policy);
                const version = identity.version || CODEX_VERSION;
                const request = {
                    method: 'get',
                    url: `${this.baseUrl}/models`,
                    params: { client_version: version },
                    headers: { ...this.buildUsageHeaders(policy), accept: 'application/json',
                        'user-agent': identity.userAgent, originator: identity.originator, version },
                    timeout: 5000
                };
                this._applySidecar(request);
                const { data } = await axios.request(request);
                if (!Array.isArray(data?.models)) throw new Error('Invalid Codex model catalog');
                catalog.expires = Date.now() + 15 * 60 * 1000;
                if (catalog.token !== this.accessToken || catalog.accountId !== this.accountId) return new Set();
                this.codexCatalogEvidence = { identityKey, expires: catalog.expires, models: new Set(data.models.map(model => model.slug)) };
                return new Set(data.models.filter(model => typeof model?.slug === 'string' &&
                    ((Array.isArray(model.service_tiers) && model.service_tiers.some(tier => tier?.id === 'ultrafast')) ||
                        (Array.isArray(model.additional_speed_tiers) && model.additional_speed_tiers.includes('ultrafast'))))
                    .map(model => model.slug));
            } catch {
                if (this.codexCatalogEvidence?.identityKey === identityKey) this.codexCatalogEvidence = null;
                catalog.expires = Date.now() + 15 * 1000;
                return new Set();
            }
        })();
        return catalog.result;
    }

    async supportsCodex62Ultrafast(model) {
        const target = resolveCodexOutboundModel(model.replace(/-(?:ultrafast|fast)$/i, ''), this.config);
        const models = await this.getCodex62UltrafastModels();
        return models.has(target);
    }

    async listModels() {
        return {
            object: 'list',
            data: CODEX_MODELS.filter(id => this.supportsConfiguredModel(id)).map(id => ({
                id,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: 'openai'
            }))
        };
    }

    /**
     * 启动缓存清理
     */
    startCacheCleanup() {
        // 每 15 分钟清理过期缓存
        this.cleanupInterval = setInterval(() => {
            const now = Date.now();
            for (const [key, cache] of this.conversationCache.entries()) {
                if (cache.expire < now) {
                    this.conversationCache.delete(key);
                }
            }
        }, 15 * 60 * 1000);
    }

    /**
     * 停止缓存清理
     */
    stopCacheCleanup() {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
            this.cleanupInterval = null;
        }
    }

    toSafeCacheHeaderValue(cacheKey) {
        const value = String(cacheKey);
        if (/^[\x21-\x7E]{1,256}$/.test(value)) return value;
        return `aic2a-${crypto.createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
    }

    buildUsageHeaders(policy = createCodexEgressPolicy(this.config, CONFIG)) {
        recordObservedToken(this);
        if (policy.identity === 'fixed') {
            const identity = this.resolveClientIdentity('', () => undefined, policy);
            return { authorization: `Bearer ${this.accessToken}`, 'chatgpt-account-id': this.accountId,
                'user-agent': identity.userAgent, originator: identity.originator, version: identity.version, accept: 'application/json' };
        }
        const identity = this.resolveClientIdentity('', () => undefined, policy);
        return {
            'user-agent': identity.userAgent,
            'originator': identity.originator,
            version: identity.version,
            'authorization': `Bearer ${this.accessToken}`,
            'chatgpt-account-id': this.accountId,
            'accept': '*/*',
            'host': 'chatgpt.com',
            'Connection': 'close'
        };
    }

    async requestCodexUsageJson(url, headers) {
        const axiosRequestConfig = {
            method: 'get',
            url,
            headers,
            timeout: 30000
        };
        this._applySidecar(axiosRequestConfig);

        const response = await axios.request(axiosRequestConfig);
        return response.data;
    }

    async postCodexUsageJson(url, headers, data) {
        const axiosRequestConfig = {
            method: 'post',
            url,
            headers: {
                ...headers,
                'content-type': 'application/json'
            },
            data,
            timeout: 30000
        };
        this._applySidecar(axiosRequestConfig);

        const response = await axios.request(axiosRequestConfig);
        return response.data;
    }

    /**
     * 获取使用限制信息（返回 API 原始数据）
     * @returns {Promise<Object>} 原始响应数据
     */
    async getUsageLimits() {
        return observeCredential(this, getProviderPoolManager(), () => this.fetchUsageLimits(), {
            providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API
        });
    }

    async fetchUsageLimits() {
        try {
            const url = 'https://chatgpt.com/backend-api/wham/usage';
            const profileUrl = 'https://chatgpt.com/backend-api/wham/profiles/me';
            const resetCreditsUrl = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits';
            const headers = this.buildUsageHeaders();
            const usageData = await this.requestCodexUsageJson(url, headers);

            let tokenUsageProfile = null;
            try {
                tokenUsageProfile = await this.requestCodexUsageJson(profileUrl, headers);
            } catch (profileError) {
                if (profileError.response?.status === 401) {
                    throw profileError;
                }
                logger.warn('[Codex] Failed to get token usage profile:', profileError.message);
            }

            let rateLimitResetCredits = usageData.rate_limit_reset_credits || usageData.rateLimitResetCredits || null;
            let rateLimitResetCreditsError = null;
            try {
                rateLimitResetCredits = await this.requestCodexUsageJson(resetCreditsUrl, headers);
            } catch (resetCreditsError) {
                if (resetCreditsError.response?.status === 401) {
                    throw resetCreditsError;
                }
                logger.warn('[Codex] Failed to get rate limit reset credit details:', resetCreditsError.message);
                rateLimitResetCreditsError = {
                    status: resetCreditsError.response?.status || null,
                    message: resetCreditsError.message
                };
            }

            return {
                ...usageData,
                token_usage_profile: tokenUsageProfile,
                rate_limit_reset_credits: rateLimitResetCredits,
                rate_limit_reset_credits_error: rateLimitResetCreditsError,
                account: this.email
            };
        } catch (error) {
            if (error.response?.status === 401) {
                logger.info('[Codex] Received 401 during getUsageLimits. Checking current credential.');
                error.credentialMarkedUnhealthy = true;
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
            }

            logger.error('[Codex] Failed to get usage limits:', error.message);
            throw error;
        }
    }

    /**
     * 消耗一次 Codex 额度重置次数
     * @returns {Promise<Object>} 重置结果
     */
    async consumeRateLimitResetCredit(redeemRequestId = null) {
        const requestId = redeemRequestId || crypto.randomUUID();
        try {
            const url = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume';
            return await observeCredential(this, getProviderPoolManager(), () => this.postCodexUsageJson(
                url, this.buildUsageHeaders(), { redeem_request_id: requestId }
            ), {
                providerType: this.config.MODEL_PROVIDER || MODEL_PROVIDER.CODEX_API,
                allowRetry: false
            });
        } catch (error) {
            if (error.response?.status === 401) {
                error.credentialMarkedUnhealthy = true;
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
            }

            logger.error('[Codex] Failed to consume rate limit reset credit:', error.message);
            throw error;
        }
    }

    /**
     * 兼容上游重置接口：消耗一次重置次数后返回最新用量。
     * @returns {Promise<Object>} 重置结果与最新用量
     */
    async resetUsageQuota() {
        const resetResult = await this.consumeRateLimitResetCredit();
        const latestUsage = await this.getUsageLimits();

        return {
            success: true,
            resetResult,
            usage: latestUsage,
            account: this.email
        };
    }
}

