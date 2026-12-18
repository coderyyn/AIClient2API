import { codexRetryHintMs } from './codex-retry-hints.js';
import { hasRetryVeto } from '../../runtime/codex-overload-echo.js';

// Stream diagnostics may be truncated or recovered from non-JSON text.
// Keep only the decision fields from the complete response, never the raw body.
const availabilityBodies = new WeakMap();
export function rememberCodexAvailabilityBody(error, payload, complete = true) {
    if (![503,529].includes(Number(error?.response?.status))) return;
    if (!complete || error.response.request?.res?.complete === false) {
        availabilityBodies.set(error, { fields:{}, veto:true, incomplete:true });
        return;
    }
    const detail = payload?.error ?? payload?.response?.error ?? payload;
    const fields = {};
    for (const key of ['code','type']) {
        if (typeof detail?.[key] === 'string' && /^[a-z0-9_.-]{1,96}$/i.test(detail[key])) fields[key] = detail[key];
    }
    for (const key of ['resets_in_seconds','resets_at']) {
        if (Number.isFinite(detail?.[key]) && detail[key] > 0) fields[key] = detail[key];
    }
    const hint = codexRetryHintMs([payload, payload?.response, detail]);
    if (hint !== null) fields.retryAfterMs = hint;
    availabilityBodies.set(error, { fields, veto:hasRetryVeto(payload) });
}

export function codexAvailabilityBody(error) {
    if (!availabilityBodies.has(error)) {
        let data = error.response?.data;
        if (typeof data?.read === 'function') return { fields:{}, veto:true, incomplete:true };
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { data = null; }
        }
        rememberCodexAvailabilityBody(error, data);
    }
    return availabilityBodies.get(error);
}

function parseRetryAfterMs(error, now = Date.now()) {
    const value = error?.response?.headers?.['retry-after'] ?? error?.response?.headers?.['Retry-After'];
    if (value !== undefined && value !== null && value !== '') {
        const seconds = Number(value);
        if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
        const date = Date.parse(String(value));
        if (Number.isFinite(date)) return Math.max(0, date - now);
    }
    const body = error?.response?.data?.error || error?.response?.data;
    const resetsAt = Number(body?.resets_at);
    if (error?.codexRetryPolicy === 'strict' && Number.isFinite(resetsAt) && resetsAt > 0) return Math.max(0, (resetsAt > 1e12 ? resetsAt : resetsAt * 1000) - now);
    const resetSeconds = Number(body?.resets_in_seconds ?? body?.retry_after ?? body?.retryAfter);
    if (Number.isFinite(resetSeconds) && resetSeconds >= 0) return Math.round(resetSeconds * 1000);
    return null;
}

export function shouldRetryCodex429(error, { attempts = 0, maxAttempts = 1 } = {}) {
    return !error?.codexLimit && !error?.skipRetry && error?.codexRetryPolicy !== 'strict' && error?.origin !== 'local_provider_rpm'
        && Number(error?.response?.status || error?.status || 0) === 429
        && Number(attempts) < Math.max(0, Number(maxAttempts) || 0);
}

export function getCodexRetryDelayMs(error, { fallbackMs = 800, maxDelayMs = 30000, now = Date.now() } = {}) {
    const explicit = parseRetryAfterMs(error, now);
    if (error?.codexRetryPolicy === 'strict') return Math.min(8 * 24 * 3600000,
        Math.max(0, error.retryAfterMs ?? explicit ?? fallbackMs));
    if (explicit !== null) return Math.min(Math.max(0, explicit), Math.max(0, Number(maxDelayMs) || 0));
    return Math.min(Math.max(0, Number(fallbackMs) || 0), Math.max(0, Number(maxDelayMs) || 0));
}

export const CODEX_STRICT_MAX_COOLDOWN_MS = 8 * 24 * 3600000;

// This decision is attached to the error, so outer image/chat retry layers use
// the policy that actually sent the request even if the account changes meanwhile.
export function applyStrictCodexError(error, { hasVisibleOutput = false, now = Date.now(), diagnostic = null } = {}) {
    error.codexRetryPolicy = 'strict';
    const status = Number(error.response?.status || error.status || 0);
    const availability = status === 503 || status === 529;
    let data = availability ? codexAvailabilityBody(error)?.fields : error?.response?.data;
    if (data && typeof data.read === 'function') data = diagnostic?.body || diagnostic;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = { message: data }; } }
    const body = data?.error || data || {};
    const code = String(body.code || body.type || '').toLowerCase();
    const kind = String(body.type || '').toLowerCase();
    const text = availability ? `${code} ${kind}` : `${code} ${kind} ${body.message || error.message || ''}`.toLowerCase();
    let category = 'other';
    // An explicit non-retryable stream terminal is not credential evidence.
    if (error.codexTerminalOnly) category = code === 'content_filter' ? 'safety_refusal' : 'other';
    else if (/account_deactivated|account_banned|account_disabled|account (?:has been |is )?(?:banned|disabled|deactivated)|organization_deactivated/.test(text)) category = 'banned';
    else if (/verification[_ -]required|verify your identity|identity verification/.test(text)) category = 'verification_required';
    else if (/cloudflare|cf[_ -]challenge|just a moment|waf[_ -]block/.test(text)) category = 'waf';
    else if (/content[_ -]policy|safety|policy[_ -](?:violation|refusal)|moderation|request[_ -]refused/.test(text)) category = 'safety_refusal';
    else if (/subscription_sharing_usage_limit_exceeded|usage_limit_reached|insufficient_quota/.test(text)) category = 'quota_exhausted';
    else if (status === 429) category = 'rate_limit';
    else if (status === 401) category = 'credential_invalid';
    else if (error.isCodexOverload || code === 'server_is_overloaded'
        || (!availability && (code === 'service_unavailable_error' || kind === 'service_unavailable_error'))) category = 'overload';
    error.codexErrorClass = category;
    if (category === 'overload') error.isCodexOverload = true;
    if (category === 'quota_exhausted') {
        error.response ||= {};
        error.response.status = 429;
        error.isCodexUsageLimit = true;
    }
    if (category === 'quota_exhausted' || category === 'rate_limit' || category === 'overload') {
        const quotaReset = category === 'quota_exhausted'
            ? parseRetryAfterMs({ ...error, response: { data: body } }, now) : null;
        const delay = category === 'overload'
            ? codexRetryHintMs([error.response?.headers, body, { retryAfterMs: error.retryAfterMs }], now)
            : quotaReset ?? parseRetryAfterMs({ ...error, response: { ...error.response, data: body } }, now) ?? error.retryAfterMs
            // Sharing limits without an explicit reset need a conservative account cooldown.
            ?? (category === 'quota_exhausted' ? 3600000 : category === 'rate_limit' ? 30000 : null);
        if (delay !== null) error.retryAfterMs = Math.min(CODEX_STRICT_MAX_COOLDOWN_MS, Math.max(0, delay));
    }
    error.shouldSwitchCredential = !hasVisibleOutput && ['quota_exhausted', 'rate_limit', 'credential_invalid'].includes(category);
    error.skipErrorCount = category !== 'other' || availability || error.codexTerminalOnly === true;
    error.skipRetry = hasVisibleOutput || !['quota_exhausted', 'rate_limit', 'credential_invalid', 'overload'].includes(category);
    return category;
}

export function advanceCodexCredentialSwitches(count, previousProvider, nextProvider) {
    const codex = type => type === 'openai-codex-oauth' || String(type || '').startsWith('openai-codex-oauth-');
    return Math.max(0, Number(count) || 0) + Number(codex(previousProvider) && codex(nextProvider));
}

export function hasCodexRetryBudget({ startedAt = Date.now(), maxDurationMs = 120000, now = Date.now() } = {}) {
    const duration = Math.max(0, Number(maxDurationMs) || 0);
    return duration === 0 || now - Number(startedAt) < duration;
}

const DEFAULT_OVERLOAD_RETRY_MAX_ATTEMPTS = 3;
const DEFAULT_OVERLOAD_RETRY_DELAY_MS = 800;
const HARD_OVERLOAD_RETRY_MAX_DELAY_MS = 5000;

export function getCodexOverloadRetryMaxAttempts(config = {}) {
    const configured = Number(config?.CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS);
    return Number.isInteger(configured) && configured >= 0
        ? configured
        : DEFAULT_OVERLOAD_RETRY_MAX_ATTEMPTS;
}

export function getCodexOverloadRetryDelayMs(config = {}) {
    const configured = Number(config?.CODEX_OVERLOAD_RETRY_DELAY_MS);
    const delay = Number.isFinite(configured) ? configured : DEFAULT_OVERLOAD_RETRY_DELAY_MS;
    return Math.min(Math.max(0, delay), overloadWaitLimit(config));
}

function overloadWaitLimit(config) {
    const maxConfigured = Number(config?.CODEX_OVERLOAD_RETRY_MAX_DELAY_MS);
    return Number.isFinite(maxConfigured) && maxConfigured >= 0
        ? Math.min(maxConfigured, HARD_OVERLOAD_RETRY_MAX_DELAY_MS)
        : HARD_OVERLOAD_RETRY_MAX_DELAY_MS;
}

// The upstream hint is a lower bound, never a value to truncate and send early.
// null closes the retry chain. A zero-delay policy remains a valid decision.
export function remainingCodexRetryMs(state, now = Date.now()) {
    const config = state.policy.config;
    const configuredBudget = Number(config.CODEX_RETRY_MAX_DURATION_MS ?? 120000);
    const budget = configuredBudget === 0 ? Infinity
        : (Number.isFinite(configuredBudget) && configuredBudget > 0 ? configuredBudget : 120000);
    return budget - Math.max(0, now - state.startedAt);
}

export function planCodexOverloadDelay(error, state, remainingMs = Infinity, now = Date.now()) {
    const config = state.policy.config;
    const remaining = Math.min(remainingMs, remainingCodexRetryMs(state, now));
    const delay = Math.max(getCodexOverloadRetryDelayMs(config), error.retryAfterMs ?? 0);
    return delay <= overloadWaitLimit(config) && delay < remaining ? delay : null;
}
