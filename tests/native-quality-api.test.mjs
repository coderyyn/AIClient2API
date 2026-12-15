import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { beginQualityCompletion, qualityBusinessSourceSnapshot } from '../src/runtime/native-quality-business-source.js';

const originalCwd = process.cwd();
const directory = fs.mkdtempSync(path.join(process.env.NATIVE_QUALITY_TEST_TEMP || os.tmpdir(), 'native-quality-api-synthetic-'));
fs.mkdirSync(path.join(directory, 'configs'));
const token = 'a'.repeat(64);
fs.writeFileSync(path.join(directory, 'configs', 'token-store.json'), JSON.stringify({ tokens: { [token]: { expiryTime: Date.now() + 60000 } } }));
process.chdir(directory);
const { NativeQualityMonitor, setNativeQualityMonitor } = await import('../src/services/native-quality-monitor.js');
const { RuntimeHookBridge } = await import('../src/runtime/runtime-hook-bridge.js');
const { handleUIApiRequests } = await import('../src/services/ui-manager.js');
const db = new NativeQualityStore(path.join(directory, 'private'));
const manager = { providerStatus: { 'openai-codex-oauth': [{ config: { uuid: 'synthetic-api' } }] } };
const monitor = new NativeQualityMonitor({ store: db, manager }).start();
setNativeQualityMonitor(monitor);
const server = http.createServer(async (req, res) => {
    try { if (!await handleUIApiRequests(req.method, new URL(req.url, 'http://localhost').pathname, req, res, {}, manager)) { res.writeHead(404); res.end(); } }
    catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
test.after(async () => {
    await new Promise(resolve => server.close(resolve));
    setNativeQualityMonitor(null); await monitor.stop(); process.chdir(originalCwd);
    // Fixture cleanup belongs to the checked PowerShell driver.
});
const request = (method, route, authorized = true, payload = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method,
        headers: { 'Content-Type': 'application/json', ...(authorized ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
        let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text || '{}'), headers: res.headers }));
    });
    req.on('error', reject); req.end(method === 'GET' ? undefined : JSON.stringify(payload));
});
test('authenticated management state/actions retain existing HTTP authentication', async () => {
    for (const [method, route] of [['GET', '/api/native-quality'], ['POST', '/api/native-quality/pause'], ['POST', '/api/native-quality/trigger'], ['POST', '/api/native-quality/annotation']]) {
        assert.equal((await request(method, route, false)).status, 401);
    }
    const state = await request('GET', '/api/native-quality');
    assert.equal(state.status, 200); assert.equal(state.data.enabled, false); assert.equal(state.headers['cache-control'], 'no-store');
    assert.equal((await request('POST', '/api/native-quality/trigger')).data.outcome, 'disabled');
    assert.equal((await request('POST', '/api/native-quality/enable')).status, 404, 'HTTP cannot enable production dispatch');
    assert.equal((await request('POST', '/api/native-quality/parallel', true, { maxParallel: 99 })).status, 400);
    assert.equal((await request('POST', '/api/native-quality/parallel', true, { maxParallel: 1 })).data.maxParallel, 1);
});
test('private labels persist with stable UUID without changing account configuration', async () => {
    const before = JSON.stringify(manager.providerStatus);
    assert.equal((await request('POST', '/api/native-quality/annotation', true, { uuid: 'synthetic-api', cohort: 'watch', label: '合成观察', priorFluctuation: true })).status, 200);
    assert.equal(db.get('annotation:synthetic-api').priorFluctuation, true);
    assert.equal(JSON.stringify(manager.providerStatus), before);
    assert.equal((await request('POST', '/api/native-quality/annotation', true, { uuid: 'unknown', cohort: 'watch' })).status, 400);
    assert.equal((await request('POST', '/api/native-quality/pause')).data.enabled, false);
});
test('admin-only manual preview, explicit selection, progress and cancellation never authorize stale automatic buttons', async () => {
    const base='/api/native-quality', route=base+'/manual/', uuid='synthetic-api';
    const missing='10000000-0000-4000-8000-000000000000';
    for(const [method, endpoint] of [['POST',route+'preview'],['GET',route+missing],['POST',route+missing+'/cancel']])
        assert.equal((await request(method,endpoint,false)).status,401);
    assert.equal((await request('POST',route+'preview')).status,409);
    const old={enabled:monitor.enabled, discover:monitor.discover, fleetReady:monitor.fleetReady};
    Object.assign(monitor, { enabled:()=>true, fleetReady:()=>true, discover:async()=>({
        identities:[{uuid,generation:'old',segment:'s',credentials:{access_token:'private-fixture'}}],skipped:[] }) });
    try {
        assert.equal((await request('POST',base+'/trigger')).status,400);
        const preview=await request('POST',route+'preview');
        assert.equal(preview.status,200);
        assert.equal(preview.data.requestsPerAccount,12);
        assert.equal(preview.data.maxRequests,12);
        assert.doesNotMatch(JSON.stringify(preview.data),/private-fixture/);
        const taskId=preview.data.taskId;
        assert.equal((await request('POST',base+'/trigger',true,{taskId,uuids:[uuid]})).status,400);
        monitor.discover=async()=>({identities:[],skipped:[{uuid,reason:'AUTH_REQUIRED'}]});
        const confirmation={taskId,uuids:[uuid],confirmed:true,maxRequests:12};
        for (const maxRequests of [undefined, 3, 13]) {
            assert.equal((await request('POST',base+'/trigger',true,{...confirmation,maxRequests})).status,400);
        }
        const started=await request('POST',base+'/trigger',true,confirmation);
        assert.equal(started.status,202);
        await monitor.running;
        const job=await request('GET',route+taskId);
        assert.equal(job.data.accounts[0].result.reason,'AUTH_REQUIRED');
        assert.equal(job.data.accounts[0].result.stage,'not_sent');
        assert.equal((await request('POST',base+'/trigger',true,confirmation)).data.status,'finished');
        assert.equal((await request('POST',route+taskId+'/cancel')).data.status,'finished');
        assert.equal((await request('GET',route+missing)).status,404);
        assert.equal((await request('POST',route+missing+'/cancel')).status,404);
    } finally {Object.assign(monitor,old);}
});
test('independent natural usage source watermark crosses real runtime bridge without raw content', async () => {
    const pendingBefore = qualityBusinessSourceSnapshot().pending;
    const completion = beginQualityCompletion([{ providerType: 'openai-codex-oauth' }]);
    assert.equal(qualityBusinessSourceSnapshot().pending, pendingBefore + 1);
    const stamp = completion.stamp(); assert.deepEqual(completion.stamp(), stamp);
    const messages = [];
    const bridge = new RuntimeHookBridge({ send: async value => messages.push(value) });
    await bridge.handle('onRequestCompleted', { requestId: 'synthetic-bridge-request', qualityBusinessStamp: stamp,
        requestAttempts: [], rawPrompt: 'synthetic-never-serialize', rawImage: 'synthetic-never-serialize', response: { httpStatus: 200 } });
    completion.finish(); completion.finish();
    assert.equal(qualityBusinessSourceSnapshot().pending, pendingBefore);
    assert.deepEqual(messages[0].args[0].qualityBusinessStamp, stamp);
    assert.doesNotMatch(JSON.stringify(messages[0]), /synthetic-never-serialize/);
});
