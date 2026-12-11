import { randomUUID } from 'node:crypto';
import { readRuntimeNetworkEnvelope } from './client-network.js';

// Request IDs are also billing/deduplication keys. Only the server creates them.
export function isValidRequestId(value) {
    return typeof value === 'string' && value.length <= 128
        && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value);
}

export function ensureRequestId(req, { acceptRuntimeProxy = true } = {}) {
    if (isValidRequestId(req.runtimeRequestId)) return req.runtimeRequestId;
    const supplied = req.headers?.['x-aiclient-network-request-id'];
    const envelope = acceptRuntimeProxy ? readRuntimeNetworkEnvelope(req) : null;
    const requestId = typeof supplied === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(supplied)
        && envelope?.requestId === supplied ? supplied : randomUUID();
    req.runtimeRequestId = requestId;
    return requestId;
}
