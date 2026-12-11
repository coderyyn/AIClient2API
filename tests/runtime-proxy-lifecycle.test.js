import http from 'node:http';
import { once } from 'node:events';
import { createRuntimeProxyHandler } from '../src/runtime/runtime-proxy.js';
import { ensureRequestId, isValidRequestId } from '../src/utils/request-id.js';

const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const tick = () => new Promise(resolve => setTimeout(resolve, 30));

describe('runtime proxy request identity and disconnect causality', () => {
    const servers = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map(server => new Promise(resolve => {
            server.close(resolve); server.closeAllConnections();
        })));
    });
    async function fixture(handler) {
        const worker = http.createServer(handler); servers.push(worker);
        const port = await listen(worker);
        const errors = []; const events = [];
        const target = { host: '127.0.0.1', port };
        const proxy = http.createServer(createRuntimeProxyHandler({ controlTarget: target,
            executionTargets: [target], onProxyError: (error, detail) => errors.push(detail),
            onProxyEvent: detail => events.push(detail) }));
        servers.push(proxy);
        return { port: await listen(proxy), errors, events };
    }
    test('client cancellation precedes intentional upstream destroy and keeps the same ID', async () => {
        let reached; const ready = new Promise(resolve => { reached = resolve; });
        let workerId;
        const f = await fixture((req, res) => { workerId = ensureRequestId(req); reached(); });
        const client = http.request({ host: '127.0.0.1', port: f.port, path: '/v1/responses?secret=hidden', method: 'POST',
            headers: { 'x-request-id': 'cancel-id', authorization: 'never-log-me' } });
        client.on('error', () => {}); client.end('private-prompt');
        await ready; client.destroy(); await tick();
        expect(f.errors).toHaveLength(1);
        expect(f.errors[0]).toMatchObject({ requestId: workerId, workerId: 'execution-1', role: 'execution',
            errorCode: 'ECONNRESET', outcome: 'client_aborted', abortSource: 'downstream_close' });
        expect(f.errors[0].events.map(e => e.event)).toEqual(['proxy_start', 'downstream_close', 'upstream_destroy', 'upstream_error']);
        expect(JSON.stringify(f.errors)).not.toMatch(/private-prompt|hidden|never-log-me/);
    });
    test('worker reset first stays an error even when downstream closes later', async () => {
        const f = await fixture(req => { req.socket.destroy(); });
        const response = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, { method: 'POST', headers: { 'x-request-id': 'reset-id' } });
        expect(response.status).toBe(502); await response.text(); await tick();
        expect(f.errors).toHaveLength(1);
        expect(f.errors[0]).toMatchObject({ requestId: 'reset-id', errorCode: 'ECONNRESET',
            outcome: 'worker_upstream_fault', abortSource: null });
        expect(f.errors[0].events.map(e => e.event)).toEqual(['proxy_start', 'upstream_error']);
    });
    test('incomplete client upload identifies request_aborted as the destroy source', async () => {
        let reached; const ready = new Promise(resolve => { reached = resolve; });
        const f = await fixture(req => req.once('data', reached));
        const client = http.request({ host: '127.0.0.1', port: f.port, path: '/v1/responses', method: 'POST',
            headers: { 'content-length': '1000', 'x-request-id': 'upload-abort' } });
        client.on('error', () => {}); client.write('partial');
        await ready; client.destroy(); await tick();
        expect(f.errors).toHaveLength(1);
        expect(f.errors[0]).toMatchObject({ requestId: 'upload-abort', outcome: 'client_aborted', abortSource: 'request_aborted' });
        expect(f.errors[0].events.map(e => e.event)).toEqual(['proxy_start', 'request_aborted', 'upstream_destroy', 'upstream_error']);
    });
    test('client cancellation after response headers also emits exactly one diagnostic', async () => {
        const f = await fixture((req, res) => { res.writeHead(200); res.write('first'); });
        await new Promise(resolve => {
            http.get({ host: '127.0.0.1', port: f.port, path: '/v1/responses', headers: { 'x-request-id': 'stream-cancel' } }, response => {
                response.once('data', () => { response.destroy(); resolve(); });
            }).on('error', () => {});
        });
        await tick();
        expect(f.errors).toHaveLength(1);
        expect(f.errors[0]).toMatchObject({ requestId: 'stream-cancel', outcome: 'client_aborted', abortSource: 'downstream_close' });
    });
    test('reset during a streamed response terminates the client and records the worker fault', async () => {
        const f = await fixture((req, res) => { res.writeHead(200); res.write('partial'); setTimeout(() => res.destroy(), 10); });
        const response = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, { method: 'POST' });
        await expect(response.text()).rejects.toThrow(); await tick();
        expect(f.errors).toHaveLength(1);
        expect(f.errors[0]).toMatchObject({ errorCode: 'ECONNRESET', outcome: 'worker_upstream_fault', abortSource: null });
    });
    test('20 interleaved normal responses preserve IDs and finish-close is not a cancellation', async () => {
        const seen = [];
        const f = await fixture((req, res) => {
            const requestId = ensureRequestId(req); seen.push(requestId);
            setTimeout(() => res.end(requestId), Math.floor(Math.random() * 15));
        });
        const results = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
            const id = `parallel-${i}`;
            const res = await fetch(`http://127.0.0.1:${f.port}/v1/responses`, { method: 'POST', headers: { 'x-request-id': id } });
            expect(res.headers.get('x-request-id')).toBe(id); expect(await res.text()).toBe(id); return id;
        }));
        await tick(); expect(new Set(seen)).toEqual(new Set(results)); expect(f.errors).toEqual([]);
        expect(f.events.filter(e => e.outcome === 'normal_finish')).toHaveLength(20);
    });
    test.each(['a'.repeat(129), 'bad\nline', 'bad\n', 'bad\r', ['two', 'ids'], 'spaces are unsafe', ''])('rejects unsafe header %j once', supplied => {
        const req = { headers: { 'x-request-id': supplied } };
        const id = ensureRequestId(req);
        expect(isValidRequestId(id)).toBe(true); expect(id).not.toEqual(supplied); expect(ensureRequestId(req)).toBe(id);
    });
});
