import { normalizeClientIp, readRuntimeNetworkEnvelope } from '../utils/client-network.js';

const ingressId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : null;
const authorizationId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;

// This is diagnostic identity only. Billing identity and lease ownership remain
// server-generated and are never replaced by an ingress header.
export function readTrustedIngress(req, config = {}, { now = Date.now(), monotonicNow = performance.now() } = {}) {
    const envelope = readRuntimeNetworkEnvelope(req);
    const runtimePeer = normalizeClientIp(req.socket?.remoteAddress);
    // In a worker, localhost is the master, not evidence that Nginx sent headers.
    const runtimeBoundary = process.env.IS_WORKER_PROCESS === 'true' && ['control', 'execution'].includes(process.env.RUNTIME_WORKER_ROLE);
    const peer = runtimeBoundary ? normalizeClientIp(envelope?.peerIp) : runtimePeer;
    const trusted = (Array.isArray(config.TRUSTED_PROXY_IPS) ? config.TRUSTED_PROXY_IPS : String(config.TRUSTED_PROXY_IPS || '').split(','))
        .map(normalizeClientIp).filter(Boolean);
    const trustedProxy = Boolean(peer && trusted.includes(peer) && (!runtimeBoundary || envelope));
    const id = trustedProxy ? ingressId(req.headers?.['x-edge-ingress-id']) : null;
    const rawTime = req.headers?.['x-edge-ingress-started-at'];
    const enteredAt = id && typeof rawTime === 'string' && /^\d{10,13}(?:\.\d{1,3})?$/.test(rawTime)
        ? Number(rawTime) * 1000 : NaN;
    // Reject future/stale timestamps rather than inventing a precise budget.
    const elapsed = now - enteredAt;
    const preApplicationMs = Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 600_000 ? elapsed : null;
    return {
        requestEnteredAt: monotonicNow - (preApplicationMs ?? 0),
        correlation: {
            ingressRequestId: id,
            edgeRequestId: trustedProxy ? authorizationId(req.headers?.['x-edge-request-id']) : null,
            ingressStartedAt: preApplicationMs === null ? null : new Date(enteredAt).toISOString(),
            applicationStartedAt: new Date(now).toISOString(),
            preApplicationMs,
            timingSource: preApplicationMs === null ? 'application-only' : 'trusted-ingress',
            ingressTimingKnown: preApplicationMs !== null
        }
    };
}
