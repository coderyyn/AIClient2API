import { codexRetryHintMs } from './codex-retry-hints.js';
import { hasRetryVeto } from '../../runtime/codex-overload-echo.js';

export const SHARING_LIMIT = 'subscription_sharing_usage_limit_exceeded';
export const TOOL_LIMIT = 'tool_rate_limit_exceeded';
const MAX_WAIT = 8 * 24 * 3600000;
const httpLimits = new WeakMap();

function positive(value) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return 0;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
}

// Only explicit protocol fields can turn an HTTP 200 stream into an account
// signal. Keep overload and generic quota handling on their existing paths.
export function codexLimitEvidence(payload, headers, now = Date.now()) {
    const body = payload?.response?.error ?? payload?.error ?? payload;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if ([payload, payload.response, body].some(x => [503,529].includes(x?.status) ||
        [503,529].includes(x?.status_code))) return null;
    const codes = [body.code,body.type].filter(x => typeof x === 'string').map(x => x.trim().toLowerCase());
    const shared = codes.includes(SHARING_LIMIT);
    const tool = body.code === TOOL_LIMIT;
    if (!tool && !shared && (codes.some(x => ['usage_limit_reached','insufficient_quota','server_is_overloaded'].includes(x))
        || !codes.some(x => x === 'rate_limit_exceeded' || x === 'slow_down'))) return null;

    const at = positive(body.resets_at);
    const reset = Math.max(0, (at > 1e12 ? at : at * 1000) - now) || positive(body.resets_in_seconds) * 1000;
    const hint = codexRetryHintMs([headers,payload,payload.response,body], now) || 0;
    const wait = shared && !tool ? (reset || hint || 3600000) : Math.max(reset, hint);
    return {
        kind: tool ? 'tool' : shared ? 'sharing' : 'rate',
        delay: wait ? Math.min(MAX_WAIT, Math.ceil(wait)) : null,
        veto: tool || hasRetryVeto(headers) || hasRetryVeto(payload)
    };
}

// Capture the original JSON before diagnostic truncation or SSE extraction.
// Do not change the credential classification or retry flags.
const unsupportedModels = new WeakMap();
export function rememberModelRejection(error, payload, complete = true) {
    if (error?.response?.status !== 400 || unsupportedModels.has(error)) return;
    unsupportedModels.set(error, null);
    if (!complete || error.response.request?.res?.complete === false || error.origin === 'upstream_codex') return;
    if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { return; }
    }
    const detail = payload?.error ?? payload?.response?.error ?? payload;
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
    if (detail.param != null && detail.param !== '' && detail.param !== 'model') return;
    if (detail.code === 'model_not_supported') {
        unsupportedModels.set(error, true);
    } else if (!detail.code && typeof detail.detail === 'string') {
        const match = /^The ['"]?([A-Za-z0-9._-]{1,128})['"]? model is not supported when using Codex with a ChatGPT account\.?$/i.exec(detail.detail);
        if (match) unsupportedModels.set(error, match[1]);
    }
}

export function modelRejectionFields(error, outboundModel) {
    if (error?.response?.status !== 400 || error.origin === 'upstream_codex' || error.origin === 'local_provider_policy') return {};
    rememberModelRejection(error, error.response.data);
    const match = unsupportedModels.get(error);
    return match && (match === true || match === outboundModel) ? { modelAccountMismatch: true } : {};
}

// Non-stream calls can receive a JSON string, while streamed HTTP failures
// have already been consumed by diagnostics. Never use log text for decisions.
export function rememberCodexHttpLimit(error, payload, complete = true) {
    rememberModelRejection(error, payload, complete);
    if (![400,429].includes(Number(error?.response?.status))) return;
    const evidence = complete && error.response.request?.res?.complete !== false
        ? codexLimitEvidence(payload, error.response.headers) : null;
    // Plain HTTP 429 retains its existing operator-configured retry policy.
    const tool = evidence?.kind === 'tool' && Number(error.response.status) === 429;
    httpLimits.set(error, tool || evidence?.kind === 'sharing' ? evidence : null);
}

// Only explicit transport status fields are authoritative, never diagnostic prose.
export function isCodexMethodFailure(event) {
    return ['error', 'response.failed'].includes(event?.type) &&
        [event, event.error, event.response, event.response?.error].some(value =>
            value?.status === 405 || value?.status_code === 405);
}

export function codexHttpLimit(error) {
    if (error.codexLimit) return error.codexLimit;
    if (!httpLimits.has(error)) {
        let data = error.response?.data;
        if (typeof data?.read === 'function') return null;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { return null; }
        }
        rememberCodexHttpLimit(error, data);
    }
    return httpLimits.get(error);
}
