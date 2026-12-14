import { startMultiWorkerRuntime } from '../../src/runtime/multi-worker-runtime.js';
import { fileURLToPath } from 'node:url';
const runtime = startMultiWorkerRuntime({ args: [], workerEntrypoint: fileURLToPath(new URL('./provider-safety-runtime-worker.mjs', import.meta.url)),
    workerStopTimeoutMs: 2500, hookDrainTimeoutMs: 100, logger: { info() {}, error: message => process.send?.({ type: 'synthetic_log', message }) },
    exit: code => process.send?.({ type: 'synthetic_final', code, status: runtime.getStatus() }, () => process.exit(code)) });
for (const worker of runtime.workers.values()) worker.child.on('message', message => {
    if (message.type?.startsWith('synthetic_')) process.send?.(message);
});
runtime.proxy.once('listening', () => process.send?.({ type: 'synthetic_listening', port: runtime.proxy.address().port }));
process.on('message', message => {
    if (message.command === 'shutdown') runtime.shutdown(0);
    else if (message.command === 'status') process.send?.({ type: 'synthetic_status', requestId: message.requestId, status: runtime.getStatus() });
    else runtime.workers.get(message.workerId)?.child.send({ ...message, type: 'synthetic_command' });
});
