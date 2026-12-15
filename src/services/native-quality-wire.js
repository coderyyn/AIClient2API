import { applyStrictCodexError } from '../providers/openai/codex-retry-policy.js';

// Only structured fields in bounded received SSE bytes count as denial evidence.
export function qualityWireDenied(wire) {
    if (typeof wire === 'string') wire = wire.replace(/\r\n/g, '\n');
    // Inspect every received parseable structured event before any format error
    // wins. A denial remains terminal after a bad frame, a completed snapshot,
    // or a truncated final delimiter. Never inspect free-form error messages.
    const denied = value => {
        if (!value || typeof value !== 'object') return false;
        const code = typeof value.code === 'string' ? value.code.trim().toLowerCase() : '';
        const type = typeof value.type === 'string' ? value.type.trim().toLowerCase() : '';
        const statuses = [value.status, value.status_code, value.statusCode, value.http_status, value.httpStatus, value.code];
        if (statuses.some(status => ['number', 'string'].includes(typeof status) && [401, 403, 429].includes(Number(status)))) return true;
        if ([code, type].some(name => /^(?:authentication(?:_error)?|permission(?:_error|_denied)?|invalid_api_key|invalid_grant|token_invalidated|token_revoked|refresh_token_reused|deactivated_workspace|unauthorized|forbidden|rate_limit_exceeded|rate_limit_error|insufficient_quota|credit_balance_exhausted|quota_exceeded)$/.test(name))) return true;
        // Reuse the native Codex categories with sanitized structured fields.
        const category = applyStrictCodexError({ response: { data: { error: { code, type } } } });
        return ['banned', 'verification_required', 'quota_exhausted', 'rate_limit', 'credential_invalid'].includes(category);
    };
    if (typeof wire === 'string') for (const frame of wire.split('\n\n')) {
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (event && typeof event === 'object' && !Array.isArray(event)
            && [event, event.error, event.response, event.response?.error].some(denied)) return true;
    }
    return false;
}
