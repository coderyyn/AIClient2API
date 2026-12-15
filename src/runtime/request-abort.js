import requestContext from '../utils/context.js';

export const REQUEST_ROUTING_MODE = Symbol.for('aiclient.requestRoutingMode');
export const REQUEST_POOL_WAIT_ENABLED = Symbol.for('aiclient.requestPoolWaitEnabled');

export function hasConfiguredCodexPoolWait(config = {}) {
    return (config._codexRouting?.routingMode || config.potluckKeyData?.routingMode) === 'pool'
        && Number(config.potluckKeyData?.queueTimeoutMs) > 0;
}

export function isCodexPoolRequest(body, config = {}) {
    const mode = body?.[REQUEST_ROUTING_MODE] ?? requestContext.get('providerQueueKey')?.routingMode ?? config.potluckKeyData?.routingMode;
    const key = requestContext.get('providerQueueKey') || config.potluckKeyData;
    return mode === 'pool' && (body?.[REQUEST_POOL_WAIT_ENABLED] ?? (Number(key?.queueTimeoutMs) > 0));
}

export const REQUEST_ABORT_SIGNAL = Symbol.for('aiclient.requestAbortSignal');
export const IMAGE_AUTH_RETRY = Symbol('imageAuthRetry');

export function requestAbortedError(signal) {
    if (['COORDINATION_UNAVAILABLE', 'LUNA_DEADLINE_EXCEEDED'].includes(signal?.reason?.code)) return signal.reason;
    return Object.assign(new Error('Request aborted'), {
        name: 'AbortError', status: 499, statusCode: 499, code: 'REQUEST_ABORTED',
        skipRetry: true, skipErrorCount: true, details: { reason: 'request_aborted' }
    });
}

export function throwIfRequestAborted(signal) {
    if (signal?.aborted) throw requestAbortedError(signal);
}

export function getRequestAbortSignal(body, signal) {
    const signals = [body?.[REQUEST_ABORT_SIGNAL], signal,
        requestContext.get('lunaDeadline')?.controller.signal,
        requestContext.get('providerLeaseScope')?.abortController?.signal].filter(Boolean);
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

export function waitWithAbort(ms, signal) {
    throwIfRequestAborted(signal);
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const finish = error => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (error) reject(error); else resolve();
        };
        const onAbort = () => finish(requestAbortedError(signal));
        const timer = setTimeout(() => finish(), ms);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
    });
}
