// Read-only planner. Apply reviewed changes through the management API after backup.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getNextQuotaResetTime } from '../../src/utils/quota-reset-time.js';

const MONTHLY_REASONS = new Set([
    'insufficient_quota - cooldown until monthly quota reset',
    'Quota exhausted until monthly reset'
]);

// Preserve the old algorithm solely to identify records it actually produced.
function previousResetTime(day, timezone, now) {
    const parts = value => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date(value)).map(p => [p.type, Number(p.value)]));
    const asUtc = p => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const current = parts(now);
    for (let offset = 0; offset < 2; offset++) {
        const monthIndex = current.month - 1 + offset;
        const year = current.year + Math.floor(monthIndex / 12);
        const month = monthIndex % 12 + 1;
        const naive = Date.UTC(year, month - 1, Math.min(Number(day), new Date(Date.UTC(year, month, 0)).getUTCDate()));
        let candidate = naive - (asUtc(parts(naive)) - naive);
        candidate = naive - (asUtc(parts(candidate)) - candidate);
        if (candidate > now) return candidate;
    }
    return null;
}

export function planQuotaResetMigration(pools, now = Date.now()) {
    const records = [];
    for (const [providerType, providers] of Object.entries(pools)) {
        if (!['openai-custom', 'openaiResponses-custom'].some(type => providerType === type || providerType.startsWith(`${type}-`))) continue;
        for (const provider of providers) {
            if (provider.quotaResetDay == null || (!provider.scheduledRecoveryTime && provider.isHealthy !== false)) continue;
            const record = { providerType, uuid: provider.uuid, scheduledRecoveryTime: provider.scheduledRecoveryTime, action: 'review' };
            records.push(record);
            if (provider.isDisabled || provider.isArchived || provider.isHealthy !== false) {
                record.reason = 'INACTIVE_OR_NOT_UNHEALTHY'; continue;
            }
            if (!provider.scheduledRecoveryTime) {
                record.reason = 'NO_SCHEDULED_RECOVERY'; continue;
            }
            if (!MONTHLY_REASONS.has(provider.lastErrorMessage)) {
                record.reason = 'UNKNOWN_COOLDOWN_SOURCE'; continue;
            }
            const anchor = Date.parse(provider.lastErrorTime);
            const zone = provider.quotaResetTimezone || 'Asia/Shanghai';
            const next = getNextQuotaResetTime(provider.quotaResetDay, zone, anchor);
            if (!Number.isFinite(anchor) || anchor > now || next === null) {
                record.reason = 'INVALID_FAILURE_METADATA'; continue;
            }
            if (Date.parse(provider.scheduledRecoveryTime) !== previousResetTime(provider.quotaResetDay, zone, anchor)) {
                record.reason = 'OLD_RECOVERY_MISMATCH'; continue;
            }
            record.proposedRecoveryTime = new Date(next).toISOString();
            if (next <= now) { record.reason = 'PROPOSED_RECOVERY_ALREADY_PASSED'; continue; }
            record.action = 'update';
            record.reason = 'VERIFIED_OLD_MONTHLY_RESET';
        }
    }
    return { dryRun: true, generatedAt: new Date(now).toISOString(), records };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/ops/plan-quota-reset-migration.mjs /path/to/provider_pools.json');
    console.log(JSON.stringify(planQuotaResetMigration(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))), null, 2));
}
