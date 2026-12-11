/** Per-plugin ordering only. No SQLite transaction spans waiting for this lease. */
export class ProjectionMutationQueue {
    constructor() { this.tail = Promise.resolve(); }
    async acquire(signal) {
        const previous = this.tail;
        let resolve;
        const gate = new Promise(done => { resolve = done; });
        this.tail = previous.then(() => gate);
        let released = false;
        const release = () => { if (!released) { released = true; resolve(); } };
        let onAbort;
        try {
            signal?.throwIfAborted();
            if (signal) {
                await Promise.race([previous, new Promise((_, reject) => {
                    onAbort = () => reject(signal.reason);
                    signal.addEventListener('abort', onAbort, { once: true });
                })]);
            } else await previous;
            signal?.throwIfAborted();
        } catch (error) { release(); throw error; }
        finally { if (onAbort) signal.removeEventListener('abort', onAbort); }
        return release;
    }
    async run(operation, signal) {
        const release = await this.acquire(signal);
        try { return await operation(); } finally { release(); }
    }
}
