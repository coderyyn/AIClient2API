import { projectionError } from './projection-error.js';

function synchronous(fn, ...args) {
    if (fn?.constructor?.name === 'AsyncFunction') {
        throw new TypeError('Projection transaction callbacks must be synchronous');
    }
    const value = fn(...args);
    if (value && typeof value.then === 'function') {
        // Observe rejection, but never await while owning the writer.
        Promise.resolve(value).catch(() => {});
        throw new TypeError('Projection transaction callbacks must be synchronous');
    }
    return value;
}

/** A dedicated, initialized connection; no network or async hook may run here. */
export class ProjectionWriteStore {
    constructor(db, { initialized = false } = {}) {
        this.db = db;
        this.initialized = initialized;
    }

    // Intentionally NOT async. BEGIN -> COMMIT/ROLLBACK -> publish is one stack.
    runProjectionWrite({ buildDraft, applySql, publish }) {
        const startedAt = performance.now();
        const db = this.db;
        let phase = 'begin';
        let began = false;
        let pristine = false;
        try {
            pristine = this.initialized === true && db.inTransaction === false;
            if (!pristine) throw new Error('Projection connection is uninitialized or already in a transaction');
            db.exec('BEGIN IMMEDIATE');
            began = true;
            phase = 'buildDraft';
            const draft = synchronous(buildDraft);
            phase = 'applySql';
            synchronous(applySql, draft);
            phase = 'commit';
            db.exec('COMMIT');
            phase = 'publish';
            synchronous(publish, draft);
            return draft;
        } catch (caught) {
            let safeToRetry = false;
            // Only a clean failed BEGIN is replayable. Never infer safety from a
            // busy code after hooks/SQL/COMMIT have started.
            try { safeToRetry = phase === 'begin' && !began && pristine && db.inTransaction === false && caught?.code === 'SQLITE_BUSY'; } catch {}
            const error = projectionError(caught, {
                phase, safeToRetry, requiresRestart: !safeToRetry,
                attemptDurationMs: performance.now() - startedAt
            });
            if (began && phase !== 'publish') {
                try { if (db.inTransaction) db.exec('ROLLBACK'); }
                catch (rollbackError) { error.rollbackError = rollbackError; }
            }
            throw error;
        }
    }
}
