import { planQuotaResetMigration } from '../scripts/ops/plan-quota-reset-migration.mjs';
const now = Date.parse('2026-11-10T04:00:00Z');
const provider = extra => ({uuid:'fixture', quotaResetDay:11, quotaResetTimezone:'Asia/Shanghai',
    isHealthy:false,lastErrorMessage:'insufficient_quota - cooldown until monthly quota reset',
    lastErrorTime:'2026-11-09T00:00:00Z',scheduledRecoveryTime:'2026-11-10T16:00:00Z',...extra});
const plan = (p, time=now) => planQuotaResetMigration({'openaiResponses-custom':[p]},time);
test('plans only verified monthly cooldown and never outputs credentials or mutates input', () => {
    const p=provider({OPENAI_API_KEY:'secret-fixture'});const before=JSON.stringify(p);
    expect(plan(p).records[0]).toMatchObject({action:'update',proposedRecoveryTime:'2026-11-12T04:00:00.000Z'});
    expect(JSON.stringify(p)).toBe(before);expect(JSON.stringify(plan(p))).not.toContain('secret-fixture');
});
test.each([
    [{lastErrorMessage:'Upstream quota exhausted; recovery requires explicit reset or verification'},'UNKNOWN_COOLDOWN_SOURCE'],
    [{scheduledRecoveryTime:'2026-11-11T00:00:00Z'},'OLD_RECOVERY_MISMATCH'],
    [{isDisabled:true},'INACTIVE_OR_NOT_UNHEALTHY'],
    [{isArchived:true},'INACTIVE_OR_NOT_UNHEALTHY'],
    [{isHealthy:true},'INACTIVE_OR_NOT_UNHEALTHY'],
    [{lastErrorTime:null},'INVALID_FAILURE_METADATA'],
    [{scheduledRecoveryTime:null},'NO_SCHEDULED_RECOVERY'],
    [{quotaResetTimezone:'Not/AZone'},'INVALID_FAILURE_METADATA']
])('keeps uncertain record unchanged: %j', (extra,reason) => {
    expect(plan(provider(extra)).records[0]).toMatchObject({action:'review',reason});
});
test('does not enable an account when the proposed reset already passed', () => {
    expect(plan(provider({}),Date.parse('2026-11-13T00:00:00Z')).records[0]).toMatchObject({action:'review',reason:'PROPOSED_RECOVERY_ALREADY_PASSED'});
});
