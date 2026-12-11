import { createRequire } from 'node:module';
import path from 'node:path';
import { assertUsageProjectionCompatibility, readUsageProjectionCompatibility } from './usage-projection-migration.js';

const requireFromModule = createRequire(import.meta.url);

/** Read-only authority lookup before workers, plugins or migrations can write. */
export function usageProjectionChildEnvironment(env = process.env) {
    if (env.USAGE_PROJECTION_ENABLED !== 'true') return env;
    const Database = requireFromModule('better-sqlite3');
    const target = env.USAGE_EVENT_DB_PATH || path.join(process.cwd(), 'configs', 'usage-events', 'usage-events.sqlite');
    const db = new Database(target, { readonly: true, fileMustExist: true });
    try {
        const record = readUsageProjectionCompatibility(db);
        if (!record) {
            const error = new Error('Usage projection requires an offline initialized compatibility manifest');
            error.code = 'USAGE_PROJECTION_MIGRATION_REQUIRED';
            throw error;
        }
        // Missing env is resolved from the durable authority, never generated.
        const epoch = env.USAGE_PROJECTION_PRODUCER_EPOCH || record.producer_epoch;
        assertUsageProjectionCompatibility(db, epoch);
        return { ...env, USAGE_PROJECTION_PRODUCER_EPOCH: epoch };
    } finally { db.close(); }
}
