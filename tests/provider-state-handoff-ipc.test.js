import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { createProviderConfigAckTracker, relayProviderStateMessage, getPersistenceBacklog } from '../src/runtime/multi-worker-runtime.js';

const TYPE = 'openaiResponses-custom', OTHER = 'openai-custom';
const children = [], directories = [];
let nextId = 0;
const fixture = path.resolve('tests/fixtures/provider-state-handoff-worker.mjs');
function rpc(child, command, args = {}) {
    return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { child.off('message', listener); reject(new Error(`IPC timeout: ${command}`)); }, 12000);
        const listener = message => {
            if (message.id !== id) return;
            clearTimeout(timer); child.off('message', listener);
            if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
        };
        child.on('message', listener); child.send({ id, command, ...args });
    });
}
async function start(file, role, id, workers, tracker, protectedMode = false) {
    const child = fork(fixture, [], { cwd: process.cwd(), env: { ...process.env, RUNTIME_WORKER_ROLE: role },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.push(child); workers.set(id, { role, child });
    let diagnostic = ''; child.stderr.on('data', data => diagnostic += data.toString());
    child.on('message', message => {
        if (message.type === 'provider_state' && (message.event.authority || message.event.flushRequested)) relayProviderStateMessage(workers, role, message);
        if (message.type === 'provider_config_sync') {
            const ids = [...workers].filter(([, worker]) => worker.role === 'execution').map(([key]) => key);
            tracker.notePublished(message.revision, ids);
            for (const worker of workers.values()) if (worker.role === 'execution') worker.child.send(message);
        }
        if (message.type === 'provider_config_sync_ack') tracker.acknowledge(id, message.revision);
    });
    try { const ready = await rpc(child, 'init', { file, protectedMode }); if (role === 'execution') tracker.acknowledge(id, ready.revision); return { child, ...ready }; }
    catch (error) { throw new Error(`${error.message}\n${diagnostic}`); }
}
async function setup(protectedMode = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-ipc-synthetic-')); directories.push(dir);
    const file = path.join(dir, 'pools.json');
    const provider = uuid => ({ uuid, OPENAI_API_KEY: `synthetic-${uuid}`, usageCount: 7, isHealthy: true, errorCount: 0,
        scheduledRecoveryTime: null, supportedModels: ['gpt-6.3-astra'] });
    const target = provider('Test-1');
    if (protectedMode) Object.assign(target, { isHealthy: false, errorCount: 1, scheduledRecoveryTime: '2020-01-01T00:00:00Z' });
    fs.writeFileSync(file, JSON.stringify({ [TYPE]: [target, provider('Test-2')], [OTHER]: [provider('Other-1')] }));
    const workers = new Map(), tracker = createProviderConfigAckTracker();
    const control = await start(file, 'control', 'control-1', workers, tracker, protectedMode);
    const executions = [];
    for (let index = 1; index <= 3; index++) {
        executions.push(await start(file, 'execution', 'execution-' + index, workers, tracker, protectedMode));
    }
    return { file, control, executions, workers, tracker };
}
async function put(port, type = TYPE, uuid = 'Test-1', patch = { customName: 'new policy', providerWeight: 3 }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: `/synthetic/${type}/${uuid}`, method: 'PUT',
            headers: { 'content-type': 'application/json' } }, res => {
            let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
        }); req.on('error', reject); req.end(JSON.stringify({ providerConfig: patch }));
    });
}
afterEach(async () => {
    for (const child of children.splice(0)) {
        if (!child.connected) continue;
        await rpc(child, 'stop').catch(() => child.kill());
        if (child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); setTimeout(() => { child.kill(); resolve(); }, 2000).unref(); });
    }
    for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true });
});
async function barriers(executions) { await Promise.all(executions.map(worker => rpc(worker.child, 'barrier'))); }

test.each(['no-update', 'persisted-before', 'memory-before', 'late-after', 'other-type-memory', 'other-type-late'])(
    'real management HTTP + one control/three execution IPC: %s', async order => {
        const { file, control, executions, workers, tracker } = await setup();
        const [event] = await rpc(executions[0].child, 'business', { providerType: TYPE, uuid: 'Test-2', cooldown: true });
        const late = order.includes('late');
        if (!late) relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event });
        await rpc(control.child, 'barrier');
        if (order === 'persisted-before') await rpc(control.child, 'flush');
        if (order !== 'no-update') expect((await put(control.port, order.startsWith('other-type') ? OTHER : TYPE,
            order.startsWith('other-type') ? 'Other-1' : 'Test-1')).status).toBe(200);
        if (late) relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event });
        await rpc(control.child, 'flush'); await barriers(executions);
        const snapshots = await Promise.all([control, ...executions].map(worker => rpc(worker.child, 'snapshot')));
        for (const snapshot of snapshots) {
            expect(snapshot.pools[TYPE][1]).toMatchObject({ usageCount: 8, isHealthy: false,
                scheduledRecoveryTime: '2027-01-01T00:00:00.000Z' });
            const runtime = snapshot.pools[TYPE][1]._runtimeState;
            expect(runtime.usageBase + Object.values(runtime.sources).reduce((sum, source) => sum + source.usage, 0)).toBe(8);
            expect(snapshot.backlog.pending).toBe(0);
        }
        const ids = ['execution-1', 'execution-2', 'execution-3'];
        expect(tracker.snapshot(ids).pendingWorkerCount).toBe(0);
        expect(JSON.parse(fs.readFileSync(file))[TYPE][1].usageCount).toBe(8);
    }
);

test('concurrent increments, durable ACK, control restart/replay, execution re-entry and old-credential rejection', async () => {
    const { file, control, executions, workers, tracker } = await setup();
    const events = await Promise.all(executions.slice(0, 2).map(worker => rpc(worker.child, 'business', { providerType: TYPE, uuid: 'Test-2' })));
    for (const event of events.flat()) relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event });
    await rpc(control.child, 'flush'); await barriers(executions);
    expect((await rpc(control.child, 'snapshot')).pools[TYPE][1].usageCount).toBe(9);
    for (const worker of executions) expect((await rpc(worker.child, 'snapshot')).backlog.pending).toBe(0);
    await rpc(control.child, 'stop');
    const restarted = await start(file, 'control', 'control-1', workers, tracker);
    for (const event of events.flat().reverse()) relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event });
    await rpc(restarted.child, 'flush');
    expect((await rpc(restarted.child, 'snapshot')).pools[TYPE][1].usageCount).toBe(9);
    await rpc(executions[0].child, 'stop');
    const replacement = await start(file, 'execution', 'execution-1', workers, tracker);
    const [next] = await rpc(replacement.child, 'business', { providerType: TYPE, uuid: 'Test-2' });
    relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event: next }); await rpc(restarted.child, 'flush');
    expect((await rpc(restarted.child, 'snapshot')).pools[TYPE][1].usageCount).toBe(10);
    expect((await put(restarted.port, TYPE, 'Test-2', { OPENAI_API_KEY: 'synthetic-reauthorized' })).status).toBe(200);
    expect(await rpc(restarted.child, 'apply', { event: next })).toBe(false);
    await rpc(restarted.child, 'flush');
    expect(JSON.parse(fs.readFileSync(file))[TYPE][1].usageCount).toBe(10);
    expect(getPersistenceBacklog({ providerState: { pending: 1, pendingTypes: 1 } }).total).toBe(2);
});

test.each([false, true])('causal health converges on control and three executions with failureFirst=%s', async failureFirst => {
    const { control, executions, workers } = await setup();
    const args = { providerType: TYPE, uuid: 'Test-2', key: 'before-concurrent-outcomes' };
    await Promise.all(executions.slice(0, 2).map(worker => rpc(worker.child, 'capture-health', args)));
    const [success] = await rpc(executions[0].child, 'complete-health', args);
    const [failure] = await rpc(executions[1].child, 'complete-health', { ...args, failure: true });
    for (const event of failureFirst ? [failure, success] : [success, failure]) relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event });
    await rpc(control.child, 'flush'); await barriers(executions);
    for (const worker of [control, ...executions]) {
        expect((await rpc(worker.child, 'snapshot')).pools[TYPE][1]).toMatchObject({ usageCount: 8, isHealthy: false,
            scheduledRecoveryTime: '2027-01-01T00:00:00.000Z' });
    }
    await rpc(executions[2].child, 'capture-health', { ...args, key: 'observed-failure' });
    const [recovered] = await rpc(executions[2].child, 'complete-health', { ...args, key: 'observed-failure' });
    relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event: recovered });
    await rpc(control.child, 'flush'); await barriers(executions);
    relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event: failure });
    await rpc(control.child, 'flush'); await barriers(executions);
    for (const worker of [control, ...executions]) expect((await rpc(worker.child, 'snapshot')).pools[TYPE][1]).toMatchObject({ usageCount: 9, isHealthy: true, scheduledRecoveryTime: null });
    // Another completion from the original failing process is a new failure,
    // even though its request started before the recovery.
    const [newFailure] = await rpc(executions[1].child, 'complete-health', { ...args, failure: true });
    relayProviderStateMessage(workers, 'execution', { type: 'provider_state', event: newFailure });
    await rpc(control.child, 'flush'); await barriers(executions);
    for (const worker of [control, ...executions]) expect((await rpc(worker.child, 'snapshot')).pools[TYPE][1]).toMatchObject({ usageCount: 9, isHealthy: false });
});


test('execution final flush waits for a durable ACK instead of the long debounce window', async () => {
    const {file, control, executions} = await setup();
    await rpc(executions[0].child, 'business', {providerType:TYPE,uuid:'Test-2'});
    expect((await rpc(executions[0].child,'snapshot')).backlog.pending).toBe(1);
    expect(await rpc(executions[0].child,'finish')).toMatchObject({pending:0});
    expect(JSON.parse(fs.readFileSync(file))[TYPE][1].usageCount).toBe(8);
    expect((await rpc(control.child,'snapshot')).backlog.pendingTypes).toBe(0);
});

test('1+3 held archive cannot be undone by scheduled recovery when a different provider is selected', async () => {
    const { file, control, executions } = await setup(true);
    const all = [control, ...executions];
    const target = { providerType: TYPE, uuid: 'Test-1' };
    const other = { providerType: TYPE, uuid: 'Test-2' };
    for (const worker of all) expect(await rpc(worker.child, 'hold', target)).toBe(true);
    const during = await rpc(executions[0].child, 'filter', other);
    expect(during.uuids).toEqual(['Test-2']);
    expect(await rpc(control.child, 'archive-held', { ...target, file })).toBe(true);
    await barriers(executions);
    for (const worker of all) {
        await rpc(worker.child, 'release-hold');
        expect(await rpc(worker.child, 'filter', target)).toEqual({ uuids: [], pending: 0 });
        expect(await rpc(worker.child, 'filter', other)).toEqual({ uuids: ['Test-2'], pending: 0 });
        const snapshot = await rpc(worker.child, 'snapshot');
        expect(snapshot.revision).toBe(1);
        expect(snapshot.backlog.failed).toBe(false);
    }
    expect(during.pending).toBe(0);
});
