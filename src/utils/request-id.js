import { randomUUID } from 'node:crypto';

// IDs are correlation labels, never authentication. Reject rather than truncate
// untrusted input so oversized/ambiguous values cannot collide in diagnostics.
export function isValidRequestId(value) {
    return typeof value === 'string' && value.length <= 128
        && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value);
}

export function ensureRequestId(req) {
    if (isValidRequestId(req.runtimeRequestId)) return req.runtimeRequestId;
    const supplied = req.headers?.['x-request-id'];
    const requestId = isValidRequestId(supplied) ? supplied : randomUUID();
    req.runtimeRequestId = requestId;
    return requestId;
}
