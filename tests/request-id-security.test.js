import { ensureRequestId } from '../src/utils/request-id.js';
import { signNetworkHeaders } from '../src/utils/client-network.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const internalId = '862b32d1-fdc4-42fb-86da-18c3d8189925';
const envKeys = ['IS_WORKER_PROCESS', 'RUNTIME_WORKER_ROLE', 'RUNTIME_NETWORK_SECRET', 'RUNTIME_WORKER_ID'];
let saved; let send;
beforeEach(() => { saved = envKeys.map(k => process.env[k]); send = process.send; });
afterEach(() => { envKeys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }); process.send = send; });
function workerRequest() {
    process.env.IS_WORKER_PROCESS = 'true'; process.env.RUNTIME_WORKER_ROLE = 'execution';
    process.env.RUNTIME_NETWORK_SECRET = 'synthetic-network-secret'; process.send = () => {};
    const req = { method: 'POST', url: '/v1/responses', socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    req.headers = { ...signNetworkHeaders(process.env.RUNTIME_NETWORK_SECRET, req, {
        clientIp: '192.0.2.1', peerIp: '192.0.2.1', clientIpSource: 'peer', requestId: internalId
    }), 'x-aiclient-network-request-id': internalId, 'x-request-id': 'client-secret' };
    return req;
}
test('repeated public IDs across Keys and workers create unique real terminal hook events', async () => {
    const published = [];
    const bridge = new RuntimeHookBridge({ send: () => {}, durableTransport: { publish: e => published.push(e), snapshot: () => ({}) } });
    const ids = [];
    for (let i = 0; i < 8; i++) {
        process.env.RUNTIME_WORKER_ID = `execution-${i % 2}`;
        const req = { headers: { 'x-request-id': 'client-secret', 'x-aiclient-network-request-id': internalId } };
        const id = ensureRequestId(req); ids.push(id);
        expect(id).toMatch(uuid); expect(ensureRequestId(req)).toBe(id);
        await bridge.handle('onRequestCompleted', { requestId: id, keyId: `key-${i % 2}` });
    }
    expect(new Set(ids).size).toBe(8);
    expect(new Set(published.map(e => e.eventId)).size).toBe(8);
    expect(JSON.stringify(published)).not.toContain('client-secret');
});
test('only an actual worker with a signed loopback envelope accepts the master UUID', () => {
    const req = workerRequest(); expect(ensureRequestId(req)).toBe(internalId);
});
test.each(['role-only', 'not-worker', 'not-ipc', 'remote', 'unsigned', 'tampered-id', 'tampered-path'])('rejects forged internal ID: %s', variant => {
    const req = workerRequest();
    if (variant === 'role-only' || variant === 'not-worker') delete process.env.IS_WORKER_PROCESS;
    if (variant === 'not-ipc') delete process.send;
    if (variant === 'remote') req.socket.remoteAddress = '192.0.2.3';
    if (variant === 'unsigned') delete req.headers['x-aiclient-network-signature'];
    if (variant === 'tampered-id') req.headers['x-aiclient-network-request-id'] = '9bde598a-dba7-4aa5-b7af-f51cddc0de07';
    if (variant === 'tampered-path') req.url = '/v1/chat/completions';
    const id = ensureRequestId(req); expect(id).toMatch(uuid); expect(id).not.toBe(internalId);
});
