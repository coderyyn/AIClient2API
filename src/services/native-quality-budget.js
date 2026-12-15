import { qualityError, QUALITY_ACCOUNT_TIMEOUT_MS } from './native-quality-policy.js';

export const qualityAbortError = signal => qualityError(['ACCOUNT_DEADLINE', 'CAPACITY_UNAVAILABLE'].includes(signal?.reason?.code)
    ? signal.reason.code : 'CANCELLED');

// Race local waits/reads as well as sends. An abandoned acquire can still
// resolve later; its caller must reclaim that lease instead of using it.
export function qualityAwait(operation, signal, late) {
    if (signal?.aborted) return Promise.reject(qualityAbortError(signal));
    return new Promise((resolve, reject) => {
        let ended = false;
        const cancel = () => { ended = true; reject(qualityAbortError(signal)); };
        signal?.addEventListener('abort', cancel, { once: true });
        Promise.resolve().then(() => {
            if (signal?.aborted) throw qualityAbortError(signal);
            return operation();
        }).then(value => {
            if (ended || signal?.aborted) { late?.(value); return; }
            ended = true; resolve(value);
        }, error => { if (!ended) { ended = true; reject(error); } }).finally(() => {
            signal?.removeEventListener('abort', cancel);
        });
    });
}

export class QualityBudget {
    constructor({ signal, timeoutMs = QUALITY_ACCOUNT_TIMEOUT_MS, timeoutCode = 'ACCOUNT_DEADLINE', clock = {} } = {}) {
        this.clock = { now: () => performance.now(), setTimeout, clearTimeout, ...clock };
        this.deadline = this.clock.now() + timeoutMs;
        this.timeoutCode = timeoutCode;
        this.controller = new AbortController();
        this.signal = this.controller.signal;
        this.parent = signal;
        this.cancel = () => this.controller.abort(qualityAbortError(signal));
        signal?.addEventListener('abort', this.cancel, { once: true });
        this.timer = this.clock.setTimeout(() => this.expire(), timeoutMs);
        if (signal?.aborted) this.cancel();
    }
    expire() { this.controller.abort(qualityError(this.timeoutCode)); }
    remaining() {
        const remaining = this.deadline - this.clock.now();
        if (remaining <= 0 && !this.signal.aborted) this.expire();
        if (this.signal.aborted) throw qualityAbortError(this.signal);
        return remaining;
    }
    wait(operation, late) {
        this.remaining();
        return qualityAwait(operation, this.signal, late);
    }
    close() {
        this.clock.clearTimeout(this.timer);
        this.parent?.removeEventListener('abort', this.cancel);
    }
}
