// Local-only verification. Requires a dedicated disposable Redis endpoint.
import http from 'node:http';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntimeProxyHandler } from '../../src/runtime/runtime-proxy.js';
import { RedisRespClient } from '../../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../../src/runtime/provider-rpm.js';

const redisPort = Number(process.env.RPM_TEST_REDIS_PORT);
if (!redisPort) throw new Error('RPM_TEST_REDIS_PORT must point to disposable loopback Redis');
const evidenceDir = process.argv[2] || await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-proxy-verification-'));
await fs.mkdir(evidenceDir, { recursive: true });
const epoch = `socket-verification-${randomUUID()}`;
const networkSecret = randomUUID();
const redis = new RedisRespClient({ port: redisPort });
const coordinator = new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace: `aiclient2api:${epoch}:rpm`, workerId: 'observer' });
const messages = []; const proxyErrors = []; const upstreamCalls = []; const results = [];
const children = []; const servers = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, label, timeout = 8000) => {
    const started = Date.now();
    while (!await predicate()) { if (Date.now() - started > timeout) throw new Error(`Timeout: ${label}`); await sleep(10); }
};
const next = (child, type) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off('message', listener); reject(new Error(`Worker timeout: ${type}`)); }, 10000);
    const listener = message => {
        if (message.type !== type && message.type !== 'error') return;
        clearTimeout(timer); child.off('message', listener);
        if (message.type === 'error') reject(new Error(message.stack || message.message)); else resolve(message);
    }; child.on('message', listener);
});
const listen = async server => { servers.push(server); server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
let proxyPort;
const audits = id => messages.filter(m => m.type === 'audit' && (m.fixtureLabel === id || m.requestId === id));
const idFor = label => messages.find(m => m.fixtureLabel === label && m.requestId)?.requestId;
const attempts = id => messages.filter(m => m.type === 'attempt' && (m.fixtureLabel === id || m.requestId === id));
const request = (id, scenario = 'normal', extra = {}) => fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(id ? { 'x-request-id': id } : {}),
        'x-fixture-label': id || 'generated', 'x-fixture-scenario': scenario, 'x-fixture-key': id || 'generated-key', ...extra.headers },
    body: JSON.stringify({ model: 'gpt-6-sol', input: 'synthetic fixture', stream: false }), signal: extra.signal
});
async function configure(providers) {
    await until(async () => (await coordinator.listProviderLeases()).total === 0, 'previous leases released');
    for (const child of children) { const ready = next(child, 'configured'); child.send({ type: 'configure', providers }); await ready; }
}
async function metrics() {
    return Promise.all(children.map(async child => { const ready = next(child, 'metrics'); child.send({ type: 'metrics' }); return ready; }));
}
async function passed(name, verify) { const at = Date.now(); const details = await verify(); results.push({ name, passed: true, elapsedMs: Date.now() - at, ...details }); console.log(`PASS ${name}`); }
try {
    assert.equal(await redis.command(['PING']), 'PONG'); await coordinator.synchronize();
    const counts = new Map();
    const fakePort = await listen(http.createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        const data = JSON.parse(body); upstreamCalls.push({ ...data, at: Date.now() });
        const key = `${data.scenario}:${data.uuid}`; counts.set(key, (counts.get(key) || 0) + 1);
        if (data.scenario === 'deadline-429') await sleep(150);
        if (data.scenario === 'deadline-429' || data.scenario === 'persistent-429' || (data.scenario === 'cooldown' && counts.get(key) === 1)) {
            res.writeHead(429, { 'retry-after': '1' }); res.end('{}'); return;
        }
        await sleep(data.scenario === 'hold' ? 400 : data.scenario === 'cancel-active' ? 500 : 35);
        if (!res.destroyed) res.end('{}');
    }));
    const fixture = fileURLToPath(new URL('../../tests/fixtures/runtime-proxy-redis-worker.mjs', import.meta.url));
    const targets = [];
    for (let index = 1; index <= 2; index++) {
        const child = fork(fixture, [String(redisPort), epoch, `execution-${index}`, String(fakePort), evidenceDir],
            { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: { ...process.env, IS_WORKER_PROCESS: 'true', RUNTIME_WORKER_ROLE: 'execution', RUNTIME_NETWORK_SECRET: networkSecret } }); children.push(child);
        child.on('message', message => {
            messages.push(message);
            if (message.type === 'provider_state') for (const other of children) if (other !== child && other.connected) other.send(message);
        });
        const ready = await next(child, 'ready'); targets.push({ host: '127.0.0.1', port: ready.port });
    }
    proxyPort = await listen(http.createServer(createRuntimeProxyHandler({ executionTargets: targets, controlTarget: targets[0], networkSecret,
        onProxyError: (error, detail) => proxyErrors.push(detail) })));
    await passed('two-process smoke and generated ID propagation', async () => {
        await configure([{ uuid: 'smoke', concurrencyLimit: 2 }]);
        const responses = await Promise.all([request(), request('smoke-explicit')]);
        const ids = responses.map(r => r.headers.get('x-request-id'));
        for (let i = 0; i < responses.length; i++) { const body = await responses[i].json(); assert.equal(responses[i].status, 200, JSON.stringify(body)); assert.equal(body.id, ids[i]); }
        await until(() => ids.every(id => audits(id).length === 1), 'smoke audits');
        assert.equal(new Set(ids.map(id => audits(id)[0].workerId)).size, 2);
        for (const id of ids) { assert.equal(attempts(id).length, 1); assert.equal(audits(id)[0].attempts.length, 1); }
        return { ids, workers: 2 };
    });
    await passed('repeated client IDs and forged internal headers never deduplicate independent requests', async () => {
        const ids = [];
        for (let batch = 0; batch < 2; batch++) {
            const responses = await Promise.all(Array.from({ length: 4 }, (_, i) => request(`duplicate-${batch}-${i}`, 'normal', { headers: {
                'x-request-id': 'repeated-client-secret', 'x-aiclient-network-request-id': '862b32d1-fdc4-42fb-86da-18c3d8189925',
                'x-fixture-key': `duplicate-key-${i % 2}`
            } })));
            for (const response of responses) {
                const id = response.headers.get('x-request-id'); ids.push(id);
                assert.match(id, /^[0-9a-f-]{36}$/); assert.equal(response.status, 200); assert.equal((await response.json()).id, id);
            }
        }
        assert.equal(new Set(ids).size, 8);
        await until(() => ids.every(id => audits(id).length === 1), 'duplicate-client-id audits');
        for (const id of ids) { assert.equal(attempts(id).length, 1); assert.equal(audits(id)[0].attempts.length, 1); }
        assert.equal(new Set(ids.map(id => audits(id)[0].workerId)).size, 2);
        return { ids, requests: 8, keys: 2, workers: 2 };
    });
    await passed('client cancel and worker reset correlate proxy, real attempt and audit', async () => {
        const controller = new AbortController();
        const pending = request('cancel-active', 'cancel-active', { signal: controller.signal }).catch(e => e);
        await until(() => attempts('cancel-active').length === 1, 'active attempt'); controller.abort(); await pending;
        await until(() => audits('cancel-active').length === 1 && proxyErrors.some(e => e.requestId === idFor('cancel-active')), 'cancel audit/log');
        assert.equal(proxyErrors.find(e => e.requestId === idFor('cancel-active')).outcome, 'client_aborted');
        assert.equal(audits('cancel-active')[0].response.clientAborted, true);
        assert.equal(audits('cancel-active')[0].attempts.length, 1);
        const response = await request('worker-reset', 'worker-reset'); assert.equal(response.status, 502); await response.text();
        await until(() => audits('worker-reset').length === 1, 'reset audit');
        assert.equal(proxyErrors.find(e => e.requestId === idFor('worker-reset')).outcome, 'worker_upstream_fault');
        assert.equal(attempts('worker-reset').length, 1);
        return { proxyRecords: proxyErrors.slice(), cancelledAttempts: audits('cancel-active')[0].attempts.length };
    });
    await passed('full slots cancel immediately, retain Key until terminal and never start cancelled attempt', async () => {
        await configure([{ uuid: 'single-slot', concurrencyLimit: 1 }]);
        const held = request('hold', 'hold', { headers: { 'x-fixture-key-limit': '1' } });
        await until(() => attempts('hold').length === 1, 'held slot');
        const denied = await coordinator.acquirePotluckKeyLease('hold', { maxConcurrency: 1 }); assert.equal(denied.acquired, false);
        const controller = new AbortController();
        const waiting = request('cancel-waiter', 'normal', { signal: controller.signal }).catch(e => e);
        await until(async () => (await coordinator.providerQueueSnapshot()).total === 1, 'distributed waiter');
        const cancelledAt = Date.now(); controller.abort(); await waiting;
        await until(async () => (await coordinator.providerQueueSnapshot()).total === 0, 'cancel dequeue');
        const dequeueMs = Date.now() - cancelledAt; assert.ok(dequeueMs < 500);
        const stillDenied = await coordinator.acquirePotluckKeyLease('hold', { maxConcurrency: 1 }); assert.equal(stillDenied.acquired, false);
        assert.equal((await held).status, 200); await until(() => audits('hold').length === 1 && audits('cancel-waiter').length === 1, 'slot audits');
        await sleep(120); assert.equal(attempts('cancel-waiter').length, 0);
        const available = await coordinator.acquirePotluckKeyLease('hold', { maxConcurrency: 1 }); assert.equal(available.acquired, true); await available.release();
        assert.equal((await coordinator.listProviderLeases()).total, 0);
        return { dequeueMs, cancelledAttempts: 0 };
    });
    await passed('expired initial budget admits idle capacity after prior Key wait and never waits behind a full slot', async () => {
        await configure([{ uuid: 'expired-initial', concurrencyLimit: 1 }]);
        const headers = { 'x-fixture-prior-wait-ms': '6000' };
        const response = await request('expired-initial', 'normal', { headers });
        assert.equal(response.status, 200); await response.text();
        await until(() => audits('expired-initial').length === 1, 'expired first audit');
        const first = attempts('expired-initial'); assert.equal(first.length, 1);
        assert.ok(first[0].deadlineAt < first[0].at);
        const held = request('expired-hold', 'hold');
        await until(() => attempts('expired-hold').length === 1, 'expired capacity hold');
        const denied = await request('expired-full', 'normal', { headers });
        assert.equal(denied.status, 429); await denied.text();
        assert.equal(attempts('expired-full').length, 0);
        assert.equal((await coordinator.providerQueueSnapshot()).total, 0);
        assert.equal((await held).status, 200);
        await until(() => audits('expired-hold').length === 1 && audits('expired-full').length === 1, 'expired full audits');
        await sleep(150); assert.equal(attempts('expired-full').length, 0);
        return { admittedAttempts: first, blockedAttempts: 0, priorKeyWaitMs: 6000 };
    });
    await passed('expired retry cannot revive after an upstream 429', async () => {
        await configure([{ uuid: 'expired-retry-a', concurrencyLimit: 1 }, { uuid: 'expired-retry-b', concurrencyLimit: 1 }]);
        const response = await request('expired-retry', 'deadline-429', { headers: { 'x-fixture-deadline-ms': '80' } });
        assert.equal(response.status, 429); await response.text();
        await until(() => audits('expired-retry').length === 1, 'expired retry audit');
        assert.equal(attempts('expired-retry').length, 1);
        await sleep(200); assert.equal(attempts('expired-retry').length, 1);
        assert.equal((await coordinator.listProviderLeases()).total, 0);
        assert.equal((await coordinator.providerQueueSnapshot()).total, 0);
        return { attempts: attempts('expired-retry'), auditAttempts: audits('expired-retry')[0].attempts.length };
    });
    await passed('all 429 candidates recover and reselect within original Key deadline', async () => {
        await configure([{ uuid: 'cool-a', concurrencyLimit: 1 }, { uuid: 'cool-b', concurrencyLimit: 1 }]);
        const response = await request('cooldown', 'cooldown'); assert.equal(response.status, 200); await response.text();
        await until(() => audits('cooldown').length === 1, 'cooldown audit');
        const trace = attempts('cooldown'); assert.equal(trace.length, 3); assert.equal(new Set(trace.map(a => a.deadlineAt)).size, 1);
        assert.ok(trace.at(-1).at < trace[0].deadlineAt); assert.ok(trace[2].at - trace[1].at >= 800);
        assert.equal(audits('cooldown')[0].attempts.length, 3);
        return { attempts: trace, auditAttempts: 3 };
    });
    await passed('persistent 429 obeys attempt cap without busy retry', async () => {
        await configure([{ uuid: 'always-a', concurrencyLimit: 1 }, { uuid: 'always-b', concurrencyLimit: 1 }]);
        const response = await request('persistent', 'persistent-429'); assert.equal(response.status, 429); await response.text();
        await until(() => audits('persistent').length === 1, 'persistent audit');
        assert.equal(attempts('persistent').length, 3); await sleep(200); assert.equal(attempts('persistent').length, 3);
        return { attempts: attempts('persistent'), metrics: await metrics() };
    });
    await passed('RPM-full queue resumes after isolated Redis window expiry', async () => {
        await configure([{ uuid: 'rpm-full', concurrencyLimit: 1, rpmLimit: 1 }]);
        await redis.command(['SET', `${coordinator.providerRpmNamespace}:epoch`, '0']);
        await providerRpmState(coordinator, 'openai-codex-oauth', 'rpm-full', 1, true);
        const pending = request('rpm-wait');
        await until(async () => (await coordinator.providerQueueSnapshot()).total === 1, 'RPM waiter'); assert.equal(attempts('rpm-wait').length, 0);
        const hash = createHash('sha256').update('openai-codex-oauth:rpm-full').digest('hex');
        const window = `${coordinator.providerRpmNamespace}:${hash}:window`;
        await redis.command(['EVAL', "local t=redis.call('TIME'); local n=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000); for _,m in ipairs(redis.call('ZRANGE',KEYS[1],0,-1)) do redis.call('ZADD',KEYS[1],n-60000,m) end; redis.call('SET',KEYS[2],n-60000); return 1", 2, window, `${coordinator.providerRpmNamespace}:${hash}:last-send`]);
        // Queue retryAfter is deliberately left intact; a new arrival wakes both
        // real queue pumps, exercising the cross-worker no-barging path.
        for (const child of children) child.send({ type: 'wake' });
        const response = await pending; assert.equal(response.status, 200); await response.text();
        await until(() => audits('rpm-wait').length === 1, 'RPM audit'); assert.equal(attempts('rpm-wait').length, 1);
        return { simulatedWindowExpiry: true, attempts: attempts('rpm-wait') };
    });
    await passed('20 concurrent persistent 429 requests remain bounded without a retry storm', async () => {
        await configure([{ uuid: 'storm-a', concurrencyLimit: 1 }, { uuid: 'storm-b', concurrencyLimit: 1 }]);
        const before = await metrics();
        await Promise.all(Array.from({ length: 20 }, async (_, i) => {
            const response = await request(`storm-${i}`, 'persistent-429');
            assert.equal(response.status, 429); await response.text();
        }));
        await until(() => messages.filter(m => m.type === 'audit' && m.fixtureLabel?.startsWith('storm-')).length === 20, '429 pressure audits');
        const trace = messages.filter(m => m.type === 'attempt' && m.fixtureLabel?.startsWith('storm-'));
        for (let i = 0; i < 20; i++) assert.ok(attempts(`storm-${i}`).length <= 3);
        assert.ok(trace.length <= 60);
        await sleep(200); assert.equal(messages.filter(m => m.type === 'attempt' && m.fixtureLabel?.startsWith('storm-')).length, trace.length);
        const after = await metrics();
        const redisCalls = after.reduce((n, m, i) => n + (m.metrics.redisCalls || 0) - (before[i].metrics.redisCalls || 0), 0);
        assert.ok(redisCalls < 1000, `unexpected queue polling: ${redisCalls}`);
        return { requests: 20, upstreamAttempts: trace.length, redisCalls,
            maxAttemptsPerRequest: Math.max(...Array.from({ length: 20 }, (_, i) => attempts(`storm-${i}`).length)),
            maxCallsIn100ms: Math.max(...trace.map(a => trace.filter(b => b.at >= a.at && b.at < a.at + 100).length)) };
    });
    await passed('20 concurrent requests keep single leases and both execution processes serve traffic', async () => {
        await configure([{ uuid: 'stress', concurrencyLimit: 2 }]);
        let maxLeases = 0; let sampling = true;
        const sampler = (async () => { while (sampling) {
            const snapshot = await coordinator.listProviderLeases(); maxLeases = Math.max(maxLeases, snapshot.total);
            const ids = snapshot.leases.map(l => l.requestId); assert.equal(new Set(ids).size, ids.length); assert.ok(snapshot.total <= 2); await sleep(8);
        } })();
        try {
            await Promise.all(Array.from({ length: 20 }, async (_, i) => {
                const id = `stress-${i}`; const response = await request(id); assert.equal(response.status, 200); assert.equal((await response.json()).id, response.headers.get('x-request-id'));
            }));
        } finally { sampling = false; await sampler; }
        await until(() => messages.filter(m => m.type === 'audit' && m.fixtureLabel?.startsWith('stress-')).length === 20, 'stress audits');
        for (let i = 0; i < 20; i++) { assert.equal(attempts(`stress-${i}`).length, 1); assert.equal(audits(`stress-${i}`).length, 1); }
        assert.equal((await coordinator.listProviderLeases()).total, 0); assert.equal((await coordinator.providerQueueSnapshot()).total, 0);
        return { requests: 20, maxLeases, metrics: await metrics() };
    });
} catch (error) {
    results.push({ passed: false, error: error.stack }); process.exitCode = 1; console.error(error.stack);
} finally {
    await fs.writeFile(path.join(evidenceDir, 'multiworker-results.json'), JSON.stringify({ epoch, results, proxyErrors,
        messages: messages.filter(m => ['attempt', 'audit', 'metrics', 'error'].includes(m.type)), upstreamCalls }, null, 2));
    for (const child of children) if (child.connected) child.send({ type: 'stop' });
    await Promise.all(children.map(async child => { if (child.exitCode !== null) return; await Promise.race([once(child, 'exit'), sleep(2000)]); if (child.exitCode === null) child.kill(); }));
    await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
    const keys = await redis.command(['KEYS', `${coordinator.namespace}:*`]);
    if (keys.length) await redis.command(['DEL', ...keys]);
    await redis.close();
}
