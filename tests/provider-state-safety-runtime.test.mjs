import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import { fork } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { ensureRuntimeState, identityFields } from '../src/runtime/provider-runtime-state.js';
const type = 'openai-codex-oauth', hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fixture = new URL('./fixtures/provider-safety-runtime-master.mjs', import.meta.url);
let requestId = 0;
async function start() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-runtime-'));
    const config = { uuid: 'synthetic', usageCount: 7, isHealthy: true, errorCount: 0 };
    ensureRuntimeState(type, config);
    const source = Buffer.from('{}'), target = Buffer.from(JSON.stringify({ [type]: [config] }));
    fs.writeFileSync(path.join(dir, 'source.json'), source); fs.writeFileSync(path.join(dir, 'target.json'), target); fs.writeFileSync(path.join(dir, 'pools.json'), target);
    const record = { schema: 1, releaseId: 'synthetic-release', sourceSha256: hash(source), targetSha256: hash(target), schedulerTailProofSha256: hash('synthetic-tail'),
        stoppedWriters: ['control-1','execution-1','execution-2','execution-3'].map(slot => ({ slot, boot: slot, receiptSha256: hash(slot) })),
        providers: [{ type, uuid: config.uuid, generation: config._runtimeState.generation, scope: config._runtimeState.stateScope,
            identitySha256: hash(JSON.stringify(identityFields(config).map(field => [field, config[field]]))) }] };
    const bytes = Buffer.from(JSON.stringify(record)), { publicKey, privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(path.join(dir, 'record.json'), bytes); fs.writeFileSync(path.join(dir, 'signature'), sign(null, bytes, privateKey));
    fs.writeFileSync(path.join(dir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
    const baseServer = net.createServer(); await new Promise(resolve => baseServer.listen(0, '127.0.0.1', resolve));
    const base = baseServer.address().port;
    const portReservations = [baseServer];
    try {
        for (const offset of [1,11,12,13,20]) {
            const reservation = net.createServer(); portReservations.push(reservation);
            await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(base + offset, '127.0.0.1', resolve); });
        }
    } finally { await Promise.all(portReservations.map(server => new Promise(resolve => server.close(resolve)))); }
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(),
        RUNTIME_MULTI_WORKER_ENABLED: 'true', RUNTIME_EXECUTION_WORKERS: '3', RUNTIME_PUBLIC_PORT: String(base + 20), RUNTIME_PUBLIC_HOST: '127.0.0.1',
        RUNTIME_INTERNAL_BASE_PORT: String(base), RUNTIME_DEPLOYMENT_EPOCH: 'synthetic-state-runtime', SYNTHETIC_RUNTIME_DIRECTORY: dir };
    const child = fork(fixture, [], { env, execArgv: [], stdio: ['ignore','pipe','pipe','ipc'] });
    const messages = [], waiters = new Set(); let stderr = '';
    const evidence = process.env.STATE_SAFETY_EVIDENCE_DIR;
    const evidenceFile = evidence && path.join(evidence, path.basename(dir) + '.jsonl');
    if (evidence) fs.mkdirSync(evidence, { recursive: true });
    child.stderr.on('data', data => { stderr += data; }); child.stdout.on('data', () => {});
    child.on('message', message => { messages.push(message); if (evidenceFile) fs.appendFileSync(evidenceFile, JSON.stringify(message) + '\n'); for (const notify of waiters) notify(message); });
    const wait = (predicate, timeout = 10000) => {
        const found = messages.find(predicate); if (found) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { waiters.delete(listener); reject(new Error(`synthetic wait timeout: ${stderr}`)); }, timeout);
            const listener = message => { if (predicate(message)) { clearTimeout(timer); waiters.delete(listener); resolve(message); } };
            waiters.add(listener);
        });
    };
    const send = async (command, workerId = 'control-1', options) => {
        const id = ++requestId; child.send({ command, workerId, requestId: id, options });
        return wait(message => message.type === (command === 'status' ? 'synthetic_status' : 'synthetic_command_ack') && message.requestId === id);
    };
    const status = async () => (await send('status')).status;
    const port = (await wait(message => message.type === 'synthetic_listening')).port;
    for (let attempt = 0; attempt < 100; attempt++) { if ((await status()).readyWorkers === 4) break; await new Promise(resolve => setTimeout(resolve, 30)); }
    const initial = await status();
    if (initial.readyWorkers !== 4) {
        child.send({ command: 'shutdown' });
        await wait(message => message.type === 'synthetic_final').catch(() => child.kill());
        if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
        if (evidenceFile) fs.appendFileSync(evidenceFile, JSON.stringify({ stderr, initial }) + '\n');
        assert.equal(initial.readyWorkers, 4, JSON.stringify({ stderr, failures: initial.runtimeFailures }));
    }
    return { child, dir, port, wait, send, status, messages,
        async stop() { child.send({ command: 'shutdown' }); const final = await wait(message => message.type === 'synthetic_final');
            const exit = await new Promise(resolve => child.exitCode !== null ? resolve(child.exitCode) : child.once('exit', resolve)); return { ...final, exit }; },
        async cleanup() {
            if (child.exitCode === null && child.connected) { child.send({ command: 'shutdown' }); await wait(message => message.type === 'synthetic_final').catch(() => child.kill()); }
            if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
            if (evidenceFile) fs.appendFileSync(evidenceFile, JSON.stringify({ stderr, finalPools: JSON.parse(fs.readFileSync(path.join(dir, 'pools.json'))) }) + '\n');
            fs.rmSync(dir, { recursive: true });
        } };
}
function request(port, kind, delayMs) {
    return new Promise((resolve, reject) => { const req = http.request({ hostname: '127.0.0.1', port, method: 'POST', path: '/v1/responses' }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode)); }); req.on('error', reject); req.end(JSON.stringify({ kind, delayMs })); });
}
for (const kind of ['success','failure','cooldown']) test(`actual runtime 1+3 drains active loopback ${kind} and persists the late producer before control exits`, { timeout: 20000 }, async () => {
    const runtime = await start();
    try {
        const pending = request(runtime.port, kind, 200); await runtime.wait(message => message.type === 'synthetic_active');
        await runtime.send('producer', 'execution-2', { kind: 'success', delayMs: 250 });
        const final = await runtime.stop(); assert.equal(await pending, 200); assert.equal(final.code, 0); assert.equal(final.exit, 0);
        assert.equal(Object.keys(final.status.terminationReceipts).length, 4);
        for (const receipt of Object.values(final.status.terminationReceipts)) { assert.equal(receipt.code, 0); assert.equal(receipt.snapshot.providerState.pending, 0); assert.equal(receipt.snapshot.synthetic.sidecarStopped, true); }
        const config = JSON.parse(fs.readFileSync(path.join(runtime.dir, 'pools.json')))[type][0];
        assert.equal(config.usageCount, kind === 'success' ? 9 : 8);
        if (kind === 'failure') assert.equal(config.isHealthy, false);
        if (kind === 'cooldown') assert.equal(config.codexRateLimitCooldown.nonLuna.isCoolingDown, true);
    } finally { await runtime.cleanup(); }
});
test('actual runtime retains failure receipts for atomic write failure and lost durable ACK', { timeout: 20000 }, async () => {
    for (const command of ['fail-write','drop-ack']) {
        const runtime = await start();
        try {
            await runtime.send(command); const pending = request(runtime.port, 'success', 20); await runtime.wait(message => message.type === 'synthetic_active');
            const final = await runtime.stop(); await pending;
            assert.equal(final.code, 1); assert.equal(final.exit, 1); assert.ok(final.status.runtimeFailures.length > 0);
            assert.ok(Object.values(final.status.terminationReceipts).some(receipt => receipt.code === 1));
            assert.ok(final.status.persistenceBacklog > 0);
        } finally { await runtime.cleanup(); }
    }
});
test('actual runtime exposes paused remote atomic save and waits for its durable ACK', { timeout: 20000 }, async () => {
    const runtime = await start();
    try {
        await runtime.send('pause-write'); const pending = request(runtime.port, 'success', 20); await runtime.wait(message => message.type === 'synthetic_active');
        const stopping = runtime.stop(); await runtime.wait(message => message.type === 'synthetic_write_paused');
        const status = await runtime.status(); assert.ok(status.persistenceBacklog > 0);
        await runtime.send('release-write'); const final = await stopping; await pending; assert.equal(final.code, 0);
        assert.equal(JSON.parse(fs.readFileSync(path.join(runtime.dir, 'pools.json')))[type][0].usageCount, 8);
    } finally { await runtime.cleanup(); }
});
