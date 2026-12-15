import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { qualityFormalTarget } from './native-quality-monitor.js';
import { qualityWindow, QUALITY_WINDOW_MS, qualityError } from './native-quality-policy.js';

export function qualityOperator(store, action, { env = process.env, now = Date.now(), target, release,
    legacyQuiesced = false, isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } } } = {}) {
    const binding = store.get('runtime');
    let file;
    try { file = JSON.parse(fs.readFileSync(path.join(store.directory, 'runtime.json'), 'utf8')); } catch { throw qualityError('RUNTIME_UNAVAILABLE'); }
    if (!binding || binding.nonce !== file.nonce || binding.pid !== file.pid || binding.hostname !== os.hostname()
        || !isAlive(binding.pid)) throw qualityError('RUNTIME_BINDING_MISMATCH');
    const unresolved = store.get('releaseUncertain', false) === true;
    const cleanupPending = store.get('cleanupPending', 0);
    const reclaiming = !Number.isSafeInteger(cleanupPending) || cleanupPending !== 0;
    const control = store.get('control', {});
    const running = Boolean(store.get('manualActive') || store.db.prepare("SELECT 1 FROM windows WHERE status='running'").get());
    const owner = store.db.prepare('SELECT * FROM owner WHERE id=1').get();
    const ownerActive = !!owner && owner.untilMs > now;
    const enabled = ownerActive && !unresolved && binding.formalTarget === true
        && control.enabled === true && control.nonce === binding.nonce
        && Number.isSafeInteger(control.effectiveFrom) && control.effectiveFrom % QUALITY_WINDOW_MS === 0
        && control.effectiveFrom >= binding.startedWindow + QUALITY_WINDOW_MS;
    if (action === 'status') return { runtime: { pid: binding.pid, release: binding.release, formalTarget: binding.formalTarget === true }, control: { enabled, effectiveFrom: control.effectiveFrom },
        running, cleanupPending, quiescent: ownerActive && !running && !reclaiming && !unresolved, releaseUncertain: unresolved,
        error: unresolved ? 'LEASE_RELEASE_UNKNOWN' : null, ...store.summary(now) };
    if (action === 'pause') {
        store.set('manualConfirmation', randomUUID());
        store.set('control', { enabled: false, nonce: binding.nonce, effectiveFrom: qualityWindow(now) + QUALITY_WINDOW_MS });
        return { enabled: false, cancellationPending: true };
    }
    // docker exec inherits the container/master environment, not the forked
    // control worker's role. Read role from its protected, live PID binding.
    const runtimeEnv = { ...env, RUNTIME_WORKER_ROLE: binding.role, RUNTIME_MULTI_WORKER_ENABLED: binding.multiWorker ? 'true' : 'false' };
    if (action !== 'enable' || binding.formalTarget !== true || !qualityFormalTarget(runtimeEnv) || target !== binding.hostname || target !== env.NATIVE_QUALITY_MONITOR_TARGET
        || release !== binding.release || release !== env.NATIVE_QUALITY_MONITOR_RELEASE || !legacyQuiesced) throw qualityError('FORMAL_ACTIVATION_DENIED');
    if (unresolved || reclaiming || !ownerActive || running) throw qualityError('QUIESCENCE_UNPROVEN');
    store.set('manualConfirmation', randomUUID());
    const marker = { enabled: true, nonce: binding.nonce, effectiveFrom: qualityWindow(now) + QUALITY_WINDOW_MS };
    store.set('control', marker);
    return marker;
}
