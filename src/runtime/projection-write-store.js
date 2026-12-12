import { projectionError } from './projection-error.js';
import { isPromise } from 'node:util/types';

const promiseThen = Promise.prototype.then;

export function requireSynchronousProjectionResult(value, message = 'Projection transaction callbacks must be synchronous') {
    // Brand-check first: includes cross-realm promises, excludes proxies. Never
    // assimilate arbitrary thenables or invoke an overridden Promise.then.
    if (isPromise(value)) {
        // Consume both outcomes: forwarding a fulfilled object could assimilate
        // a then property added to that object after the original resolution.
        try { promiseThen.call(value, () => {}, () => {}); } catch {}
        throw new TypeError(message);
    }
    // Read a custom getter only once. Detecting it cannot undo its side effects.
    if (value && typeof value.then === 'function') throw new TypeError(message);
    return value;
}

function synchronous(fn, ...args) {
    if (fn?.constructor?.name === 'AsyncFunction') {
        throw new TypeError('Projection transaction callbacks must be synchronous');
    }
    return requireSynchronousProjectionResult(fn(...args));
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
