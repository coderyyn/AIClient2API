import { getRequestAbortSignal, throwIfRequestAborted, waitWithAbort } from './request-abort.js';
import { providerQueueError } from './provider-weighted-queue.js';

// Recheck at cooldown boundaries. Permanent exclusions preserve the original
// selection error instead of consuming the entire Key lease deadline.
export async function selectWithCodexPoolWait(select, options, deadlineAt, releaseCancelledSelection = async () => {}, nextRecoveryAt = () => deadlineAt) {
    const signal = getRequestAbortSignal(null, options.signal || options.abortSignal);
    let first = true;
    let lastError = null;
    while (true) {
        throwIfRequestAborted(signal);
        const immediateOnly = Date.now() >= deadlineAt;
        if (immediateOnly && !(first && options.allowExpiredImmediateSelection === true)) {
            throw lastError || providerQueueError('timeout');
        }
        const recoveryAt = nextRecoveryAt();
        const turnDeadline = Math.min(deadlineAt, Number.isFinite(recoveryAt) ? recoveryAt : deadlineAt);
        const turnSignal = signal || new AbortController().signal;
        // Let an in-progress mixed/Redis selection finish naturally. Its own
        // deadline bounds the acquire; feasibility is checked between turns.
        try {
            if (options.selectionDiagnostics) Object.assign(options.selectionDiagnostics, { capacityExhausted: false, attempts: [] });
            const result = await select({
                ...options, signal: turnSignal, abortSignal: turnSignal,
                deadlineAt: turnDeadline, queueTimeout: Math.max(0, turnDeadline - Date.now()),
                skipCredentialQueue: true,
                excludeProviderUuids: first ? options.excludeProviderUuids : (options.excludeProviderUuids || [])
                    .filter(uuid => !(options.retryableProviderUuids || []).includes(uuid))
            });
            if (result && signal?.aborted) await releaseCancelledSelection(result);
            throwIfRequestAborted(signal);
            const capacityExhausted = options.selectionDiagnostics?.capacityExhausted === true;
            if (result) return result;
            if (immediateOnly) throw providerQueueError('timeout');
            if (!Number.isFinite(nextRecoveryAt())) { if (lastError) throw lastError; return null; }
            if (!capacityExhausted && !(options.retryableProviderUuids?.length > 0)
                && nextRecoveryAt() >= deadlineAt) return null;
        } catch (error) {
            throwIfRequestAborted(signal);
            const status = Number(error.status || error.statusCode);
            if (immediateOnly && status === 429) throw providerQueueError('timeout');
            if (status !== 429 || ['local_provider_policy', 'local_provider_rpm'].includes(error.origin)) throw error;
            lastError = error;
            if (!Number.isFinite(nextRecoveryAt())) throw error;
        }
        first = false;
        // Independent jitter spreads recovering waiters across time instead of
        // sending the whole pool back to the upstream on the same 100ms tick.
        await waitWithAbort(Math.min(100 + Math.floor(Math.random() * 401), Math.max(0, deadlineAt - Date.now())), signal);
    }
}
