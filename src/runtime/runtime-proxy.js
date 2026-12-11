import { resolveClientNetwork, signNetworkHeaders, readIngressNetworkConfig } from '../utils/client-network.js';
import http from 'http';
import { classifyRuntimeRequest } from './worker-topology.js';
import { ensureRequestId } from '../utils/request-id.js';

export function createRuntimeProxyHandler({ controlTarget, executionTargets, onProxyError, onProxyEvent, getRuntimeStatus, isTargetReady, onTargetRequest, networkSecret, getNetworkConfig = readIngressNetworkConfig } = {}) {
    let executionIndex = 0;
    return (req, res) => {
        const requestId = ensureRequestId(req, { acceptRuntimeProxy: false });
        res.setHeader('x-request-id', requestId);
        if (req.method === 'GET' && req.url.split('?')[0] === '/runtime/health' && getRuntimeStatus) {
            const status = getRuntimeStatus();
            res.writeHead(status.status === 'healthy' ? 200 : 503, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(status));
            return;
        }
        const role = classifyRuntimeRequest(req.method, req.url);
        const targetIndex = role === 'execution'
            ? executionIndex++ % executionTargets.length
            : null;
        const target = role === 'execution' ? executionTargets[targetIndex] : controlTarget;
        if (isTargetReady && !isTargetReady(role, targetIndex)) {
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '1' });
            res.end(JSON.stringify({ error: { code: 'RUNTIME_WORKER_STARTING', message: 'Runtime worker is still starting' } }));
            return;
        }
        onTargetRequest?.(role, targetIndex, target);
        const network = resolveClientNetwork(req, getNetworkConfig(), { detailed: true });
        const deniedStatus=Number(req.headers['x-edge-denied-status']);
        if(network.clientIpSource.startsWith('trusted-') && [401,403,429,503].includes(deniedStatus)) network.edgeDeniedStatus=deniedStatus;
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !name.toLowerCase().startsWith('x-aiclient-network')));
        headers['x-request-id'] = requestId;
        headers['x-real-ip'] = network.clientIp;
        headers['x-forwarded-for'] = network.clientIp;
        if (networkSecret) {
            headers['x-aiclient-network-request-id'] = requestId;
            Object.assign(headers, signNetworkHeaders(networkSecret, req, { ...network, requestId }));
        }
        // All state belongs to this request closure, including callbacks that run
        // after its async handler context has ended. Never infer identity from ALS.
        const startedAt = Date.now();
        const events = [];
        const note = event => events.push({ event, sequence: events.length + 1, elapsedMs: Date.now() - startedAt });
        note('proxy_start');
        let abortSource = null;
        let faultReported = false;
        let responseFinished = false;
        const detail = (outcome, errorCode = null) => ({ event: 'runtime_proxy_terminal', requestId,
            role, workerId: `${role}-${targetIndex === null ? 1 : targetIndex + 1}`, targetPort: target.port,
            outcome, abortSource, errorCode, elapsedMs: Date.now() - startedAt, events: [...events] });
        const reportError = error => {
            if (faultReported || responseFinished) return;
            faultReported = true;
            const errorCode = typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'UNKNOWN';
            const cancelled = abortSource && ['ECONNRESET', 'REQUEST_ABORTED', 'ERR_STREAM_PREMATURE_CLOSE'].includes(errorCode);
            onProxyError?.(error, detail(cancelled ? 'client_aborted' : 'worker_upstream_fault', errorCode));
        };
        const upstream = http.request({
            host: target.host,
            port: target.port,
            method: req.method,
            path: req.url,
            headers: { ...headers, 'x-aiclient-runtime-role': role },
            agent: false
        }, upstreamResponse => {
            note('upstream_response');
            upstreamResponse.once('end', () => note('upstream_end'));
            upstreamResponse.once('aborted', () => {
                note('upstream_response_aborted');
                reportError(Object.assign(new Error('Worker response aborted'), { code: 'ECONNRESET' }));
                res.destroy();
            });
            upstreamResponse.on('error', error => { note('upstream_response_error'); reportError(error); res.destroy(); });
            res.writeHead(upstreamResponse.statusCode || 502, { ...upstreamResponse.headers, 'x-request-id': requestId });
            upstreamResponse.pipe(res);
        });
        upstream.on('error', error => {
            note('upstream_error');
            reportError(error);
            if (res.destroyed) return;
            if (res.headersSent) { res.destroy(); return; }
            res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
            if (!res.writableEnded) res.end(JSON.stringify({ error: { code: 'RUNTIME_WORKER_UNAVAILABLE', message: 'Runtime worker unavailable' } }));
        });
        const cancel = source => {
            if (responseFinished || faultReported || abortSource) return;
            abortSource = source;
            note(source);
            note('upstream_destroy');
            upstream.destroy();
        };
        const onAborted = () => cancel('request_aborted');
        req.once('aborted', onAborted);
        res.once('finish', () => {
            responseFinished = true;
            note('response_finish');
            req.off('aborted', onAborted);
            if (!faultReported && !abortSource) onProxyEvent?.(detail('normal_finish'));
        });
        res.once('close', () => {
            req.off('aborted', onAborted);
            if (!res.writableFinished) cancel('downstream_close');
        });
        upstream.once('close', () => {
            // Destroying a request after response headers may emit close without
            // an error; cancellation still needs exactly one correlated record.
            if (abortSource && !faultReported) reportError(Object.assign(new Error('Client cancelled'), { code: 'REQUEST_ABORTED' }));
        });
        req.pipe(upstream);
    };
}
