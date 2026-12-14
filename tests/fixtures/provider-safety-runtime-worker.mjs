import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { verify, createPublicKey } from 'node:crypto';
import { ProviderPoolManager } from '../../src/providers/provider-pool-manager.js';
import { verifyRuntimeRelease } from '../../src/runtime/provider-runtime-admission.js';
import { createRuntimeSampler, providerPolicyProof } from '../../src/runtime/runtime-safety-proof.js';
import { createShutdownCoordinator } from '../../src/services/shutdown-coordinator.js';
import { registerWorkerShutdownHandlers } from '../../src/services/worker-shutdown-handlers.js';
const type = 'openai-codex-oauth', dir = process.env.SYNTHETIC_RUNTIME_DIRECTORY;
const role = process.env.RUNTIME_WORKER_ROLE, id = process.env.RUNTIME_WORKER_ID, epoch = process.env.RUNTIME_DEPLOYMENT_EPOCH;
const send = message => { if (process.connected) process.send(message); };
const publicKey = createPublicKey(fs.readFileSync(path.join(dir, 'public.pem')));
const proof = await verifyRuntimeRelease({ recordBytes: fs.readFileSync(path.join(dir, 'record.json')), signature: fs.readFileSync(path.join(dir, 'signature')),
    verifyProtectedRecord: (bytes, signature) => verify(null, bytes, publicKey, signature), sourceBytes: fs.readFileSync(path.join(dir, 'source.json')),
    targetBytes: fs.readFileSync(path.join(dir, 'target.json')) });
let dropAck = false, pauseWrite = false, failWrite = false, releaseWrite;
const rename = fs.promises.rename;
fs.promises.rename = async (...args) => {
    if (role === 'control' && String(args[1]) === path.join(dir, 'pools.json')) {
        if (pauseWrite) { send({ type: 'synthetic_write_paused', workerId: id }); await new Promise(resolve => { releaseWrite = resolve; }); }
        if (failWrite) throw Object.assign(new Error('synthetic atomic write failure'), { code: 'EIO' });
    }
    return rename(...args);
};
const manager = new ProviderPoolManager(JSON.parse(fs.readFileSync(path.join(dir, 'pools.json'))), { runtimeAdmission: proof,
    persistenceEnabled: role === 'control', saveDebounceTime: 100000, logLevel: 'error', globalConfig: { PROVIDER_POOLS_FILE_PATH: path.join(dir, 'pools.json') },
    stateEventSink: event => { if (!(event.authority && dropAck)) send({ type: 'provider_state', event }); } });
const sample = createRuntimeSampler({ workerId: id, role, epoch, boot: process.env.RUNTIME_WORKER_INSTANCE });
const active = new Set(), producers = new Set(); let quiescing = false, sidecarStopped = false;
const snapshot = () => ({ runtimeSample: sample(), inFlight: active.size, providerState: manager.getProviderStateBacklog(),
    providerStateSource: manager.runtimeSource,
    providerPolicyProof: providerPolicyProof(manager.providerPools), keyConfigProof: { epoch: 'synthetic-key-config', revision: 1 },
    providerCoordination: { ready: true, recovering: false, bootId: 'synthetic-coordination-fixture', epoch },
    hooks: { pending: 0, spooled: 0, consumerLag: 0, available: true },
    synthetic: { active: active.size, producers: producers.size, quiescing, sidecarStopped } });
const report = () => send({ type: 'runtime_metrics', snapshot: snapshot() });
const effect = async ({ kind = 'success', delayMs = 0 } = {}) => {
    const captured = manager.captureProviderConfig(manager._findProvider(type, 'synthetic').config);
    await new Promise(resolve => setTimeout(resolve, delayMs));
    if (kind === 'failure') manager.markProviderUnhealthyWithRecoveryTime(type, captured, 'synthetic late failure', new Date('2027-01-01T00:00:00Z'));
    else if (kind === 'cooldown') manager.markCodexRateLimitCooldown(type, captured, 'nonLuna', 'synthetic cooldown', new Date('2027-01-01T00:00:00Z'));
    else manager.markProviderRequestSucceeded(type, captured);
};
const server = http.createServer(async (req, res) => {
    if (quiescing) { res.writeHead(503); res.end(); return; }
    const parts = []; for await (const part of req) parts.push(part);
    const options = JSON.parse(Buffer.concat(parts).toString() || '{}');
    const operation = effect(options); active.add(operation); report(); send({ type: 'synthetic_active', workerId: id });
    try { await operation; res.end('synthetic'); } finally { active.delete(operation); report(); }
});
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
let timer = setInterval(report, 40);
const shutdown = createShutdownCoordinator({ getServer: () => server,
    onShutdownRequested: () => { quiescing = true; }, waitForInFlightHandlers: async () => { await Promise.all([...active]); },
    stopBackgroundServices: async () => {
        await Promise.all([...producers]); await manager.shutdownRefreshQueue();
        await manager.flushPendingSaves({ waitForAck: true, timeoutMs: 250 }); report();
    }, stopTlsSidecar: async () => { sidecarStopped = true; }, drainTimeoutMs: 1000, totalTimeoutMs: 2000,
    exit: code => { clearInterval(timer); clearTimeout(manager.saveTimer); clearTimeout(manager.stateEventTimer);
        process.send({ type: 'shutdown_receipt', code, snapshot: snapshot() }, () => process.exit(code)); }, logger: { info() {}, error() {} } });
registerWorkerShutdownHandlers({ isWorkerProcess: true, disconnectIsFatal: true, requestShutdown: code => shutdown({ exitCode: code }), logger: { info() {}, error() {}, warn() {} },
    onRuntimeMessage: message => {
        if (message.type === 'provider_state') { manager.applyRemoteProviderState(message.event); return true; }
        if (message.type === 'quiesce') { quiescing = true; return true; }
        if (message.type === 'synthetic_command') {
            if (message.command === 'drop-ack') dropAck = true;
            if (message.command === 'pause-write') pauseWrite = true;
            if (message.command === 'fail-write') failWrite = true;
            if (message.command === 'release-write') { pauseWrite = false; releaseWrite?.(); }
            if (message.command === 'producer') {
                const operation = effect(message.options); producers.add(operation); operation.finally(() => producers.delete(operation));
            }
            if (message.command === 'disconnect') process.disconnect();
            send({ type: 'synthetic_command_ack', requestId: message.requestId, workerId: id }); report(); return true;
        }
        return false;
    } });
report(); send({ type: 'ready', providerConfigRevision: manager.providerConfigRevision, potluckKeyConfigEpoch: 'synthetic-key-config', potluckKeyConfigRevision: 1 });
