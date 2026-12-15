import { readTrustedIngress } from '../src/edge-auth/ingress-context.js';
import { signNetworkHeaders } from '../src/utils/client-network.js';
import fs from 'node:fs';
import http from 'node:http';
import { EdgeAuthService } from '../src/edge-auth/edge-auth-service.js';
import { createEdgeAuthServer } from '../src/edge-auth/server.js';

const id = 'a'.repeat(32);
const now = 1800000000000;
const request = () => ({ method: 'POST', url: '/v1/responses', socket: { remoteAddress: '127.0.0.1' }, headers: {
    'x-edge-ingress-id': id, 'x-edge-ingress-started-at': String((now - 350) / 1000), 'x-edge-request-id': 'server-authorization'
} });
const clock = { now, monotonicNow: 2000 };

test('only a configured trusted proxy can supply ingress timing and diagnostic IDs', () => {
    expect(readTrustedIngress(request(), {}, clock)).toMatchObject({ requestEnteredAt: 2000, correlation: {
        ingressRequestId: null, edgeRequestId: null, preApplicationMs: null, ingressTimingKnown: false
    } });
    expect(readTrustedIngress(request(), { TRUSTED_PROXY_IPS: ['127.0.0.1'] }, clock)).toMatchObject({
        requestEnteredAt: 1650, correlation: { ingressRequestId: id, edgeRequestId: 'server-authorization', preApplicationMs: 350, ingressTimingKnown: true }
    });
});

test.each(['1800000000.001', '1799999300', 'NaN', '', '1800000000000'])('invalid/future/stale timestamp %s keeps the application budget', time => {
    const req = request(); req.headers['x-edge-ingress-started-at'] = time;
    expect(readTrustedIngress(req, { TRUSTED_PROXY_IPS: '127.0.0.1' }, clock)).toMatchObject({
        requestEnteredAt: 2000, correlation: { ingressTimingKnown: false, preApplicationMs: null }
    });
});

test('worker localhost needs the signed original proxy peer, not merely a role/env marker', () => {
    const env = { ...process.env }; const send = process.send;
    try {
        process.env.IS_WORKER_PROCESS = 'true'; process.env.RUNTIME_WORKER_ROLE = 'execution';
        process.env.RUNTIME_NETWORK_SECRET = 'synthetic-network-secret'; process.send = () => {};
        const req = request();
        expect(readTrustedIngress(req, { TRUSTED_PROXY_IPS: ['127.0.0.1'] }, clock).correlation.ingressTimingKnown).toBe(false);
        Object.assign(req.headers, signNetworkHeaders(process.env.RUNTIME_NETWORK_SECRET, req, {
            peerIp: '10.0.0.2', clientIp: '192.0.2.1', clientIpSource: 'trusted-x-real-ip'
        }));
        expect(readTrustedIngress(req, { TRUSTED_PROXY_IPS: ['10.0.0.2'] }, clock).requestEnteredAt).toBe(1650);
        expect(readTrustedIngress(req, { TRUSTED_PROXY_IPS: ['127.0.0.1'] }, clock).requestEnteredAt).toBe(2000);
        req.headers['x-aiclient-network-signature'] = 'a'.repeat(64);
        expect(readTrustedIngress(req, { TRUSTED_PROXY_IPS: ['10.0.0.2'] }, clock).requestEnteredAt).toBe(2000);
    } finally { process.env = env; process.send = send; }
});

test('Nginx headerless log uses its own ID and only fixed nonsensitive fields', () => {
    const log = fs.readFileSync('docker/nginx-edge-auth-audit-log.conf', 'utf8');
    expect(log).toContain('"ingressRequestId":"$request_id"');
    for (const name of ['$request_uri', '$args', '$http_authorization', '$remote_addr', '$request_body', '$http_x_request_id']) expect(log).not.toContain(name);
    const location = fs.readFileSync('docker/nginx-edge-auth-api-location.conf', 'utf8');
    expect(location).toContain('set $edge_ingress_id $request_id;');
    expect(location).toContain('proxy_set_header X-Edge-Ingress-ID $edge_ingress_id;');
});

test('denied authorizations also get fresh server IDs, never the client-provided ID', async () => {
    const service = new EdgeAuthService();
    try {
        const input = { requestId: 'client-forged', headers: { 'x-request-id': 'client-forged' } };
        const first = await service.authorize(input); const second = await service.authorize(input);
        expect(first).toMatchObject({ allowed: false, reason: 'missing_key' });
        expect(first.requestId).not.toBe('client-forged'); expect(second.requestId).not.toBe(first.requestId);
    } finally { service.close(); }
});

test('edge HTTP audit links trusted ingress and server authorization without request headers or body', async () => {
    const events = [];
    const service = new EdgeAuthService();
    const instance = createEdgeAuthServer({ service, trustedProxyIps: ['127.0.0.1'], onAudit: event => events.push(event) });
    await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
    try {
        const result = await new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: instance.server.address().port, path: '/authorize', headers: {
                'x-edge-ingress-id': id, 'x-request-id': 'private-client-forged', 'x-api-key': 'private-invalid-key', 'user-agent': 'private-agent'
            } }, res => { res.resume(); res.once('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
            req.once('error', reject); req.end();
        });
        expect(result.status).toBe(401);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ event: 'edge_authorization_terminal', ingressRequestId: id, edgeRequestId: result.headers['x-edge-request-id'], completed: true });
        expect(JSON.stringify(events)).not.toContain('private-');
    } finally { await instance.close(); }
});
