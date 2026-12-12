import { setTimeout as delay } from 'node:timers/promises';

export const MAINTENANCE_RETRY = Object.freeze({ maxAttempts: 7, budgetMs: 3000, baseDelayMs: 40, maxDelayMs: 640 });
export function isSqliteLock(error) { return /^SQLITE_(BUSY|LOCKED)(?:_|$)/.test(error?.code || ''); }

// Retry a whole atomic batch, never an individual statement. Keep normal writes'
// 5s SQLite timeout; maintenance alone fails fast so close/ACK messages can run.
export async function runMaintenanceBatch(db, transaction, args, signal) {
    const started = performance.now();
    for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        const timeout = db.pragma('busy_timeout', { simple: true });
        try {
            db.pragma('busy_timeout = 0');
            return transaction.immediate(...args);
        } catch (error) {
            if (!isSqliteLock(error)) throw error;
            const elapsed = performance.now() - started;
            if (attempt >= MAINTENANCE_RETRY.maxAttempts || elapsed >= MAINTENANCE_RETRY.budgetMs) {
                error.maintenance = { attempts: attempt, elapsedMs: Math.round(elapsed), exhausted: true,
                    budgetMs: MAINTENANCE_RETRY.budgetMs };
                throw error;
            }
        } finally {
            db.pragma(`busy_timeout = ${timeout}`);
        }
        const remaining = MAINTENANCE_RETRY.budgetMs - (performance.now() - started);
        const backoff = Math.min(MAINTENANCE_RETRY.maxDelayMs, MAINTENANCE_RETRY.baseDelayMs * 2 ** (attempt - 1));
        await delay(Math.max(1, Math.min(remaining, backoff * (0.75 + Math.random() * 0.25))), undefined, { signal });
    }
}
