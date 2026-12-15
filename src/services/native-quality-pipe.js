import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { qualityWireDenied } from './native-quality-wire.js';
import { qualityAwait } from './native-quality-budget.js';
import { qualityError, QUALITY_TRANSPORT_LIMITS, QUALITY_ACCOUNT_FAILURES, QUALITY_RESPONSE_BYTE_LIMIT } from './native-quality-policy.js';

export const qualityExecutable = fileURLToPath(new URL(
    process.platform === 'win32' ? '../../tls-sidecar/tls-sidecar.exe' : '../../tls-sidecar/tls-sidecar', import.meta.url));
const READY = Buffer.from('native-quality-once-v1\n');
const LIMIT = QUALITY_RESPONSE_BYTE_LIMIT;

// The business TLS switch does not control this private, per-challenge pipe.
// The child receives no process credentials, arbitrary command or proxy env.
// Keep stdin open: an orphan observes EOF and cancels its outbound connection.
export function qualityPipeOnce({ headers, body, signal, beforeSend, onDispatch, binary = qualityExecutable, timeoutMs = QUALITY_TRANSPORT_LIMITS.clientTimeoutMs }) {
    signal?.throwIfAborted();
    const data = Buffer.from(JSON.stringify({ headers, body }) + '\n');
    if (data.length > 256 * 1024) throw qualityError('INVALID_REQUEST');
    return new Promise((resolve, reject) => {
        const env = {};
        if (process.env.SSL_CERT_FILE) env.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
        let child;
        try {
            child = spawn(binary, ['--native-quality-once-v1'], {
                stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true, shell: false
            });
        } catch { reject(qualityError('QUALITY_PROCESS_UNAVAILABLE')); return; }
        let failure = null, startup;
        let readyBytes = 0, sent = false, length = 0;
        const startupController = new AbortController();
        const chunks = [];
        const stop = code => {
            if (failure) return;
            failure = code;
            startupController.abort();
            child.stdin.destroy();
            if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        };
        const cancel = () => stop('CANCELLED');
        const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs);
        const start = async () => {
            try {
                // Recheck the same lease and identity after process startup.
                await qualityAwait(beforeSend, startupController.signal);
                if (signal?.aborted) return cancel();
                if (failure || !child.stdin.writable || child.exitCode !== null) return stop('QUALITY_PROCESS_UNAVAILABLE');
                onDispatch?.();
                sent = true;
                child.stdin.write(data);
            } catch (error) {
                stop([...QUALITY_ACCOUNT_FAILURES, 'CANCELLED', 'COORDINATION_UNAVAILABLE', 'OWNER_LOST'].includes(error.code)
                    ? error.code : 'QUALITY_GUARD_DENIED');
            }
        };
        child.on('error', () => stop('QUALITY_PROCESS_UNAVAILABLE'));
        child.stdin.on('error', () => stop('TRANSPORT_ERROR'));
        child.stdout.on('error', () => stop('TRANSPORT_ERROR'));
        child.stdout.on('data', chunk => {
            if (failure) return;
            if (readyBytes < READY.length) {
                if (!chunk.equals(READY.subarray(readyBytes, readyBytes + chunk.length))) return stop('QUALITY_PROCESS_UNAVAILABLE');
                readyBytes += chunk.length;
                if (readyBytes === READY.length) startup = start();
                return;
            }
            if (!sent) return stop('QUALITY_PROCESS_UNAVAILABLE');
            length += chunk.length;
            if (length > LIMIT) return stop('RESPONSE_TOO_LARGE');
            chunks.push(chunk);
        });
        // Never hand the lease back while the worker could still send.
        child.once('close', async (code, stoppedBy) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
            await startup;
            if (signal?.aborted) return reject(qualityError('CANCELLED'));
            if (qualityWireDenied(Buffer.concat(chunks).toString('utf8'))) return reject(qualityError('TRANSPORT_REJECTED'));
            if (failure) return reject(qualityError(failure));
            if (!sent || stoppedBy) return reject(qualityError('QUALITY_PROCESS_UNAVAILABLE'));
            if (code !== 0) return reject(qualityError(({ 3: 'TRANSPORT_REJECTED', 4: 'RESPONSE_TOO_LARGE',
                5: 'INVALID_REQUEST', 6: 'INCOMPLETE_WIRE' })[code] || 'TRANSPORT_ERROR'));
            if (!length || !child.stdout.readableEnded) return reject(qualityError('INCOMPLETE_WIRE'));
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
    });
}
