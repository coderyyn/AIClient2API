import fs from 'node:fs';
import { estimateCodexDepletion, appendCodexDepletionSnapshot } from '../src/services/codex-weekly-estimate.js';
const now = Date.parse('2026-12-10T06:00:00Z');
const resetAt = '2026-12-10T12:00:00Z';
const point = (minutes, usedPercent, extra = {}) => ({ observedAt: new Date(now + minutes * 60000).toISOString(), usedPercent, resetAt, ...extra });
const current = { now, resetAt, usedPercent: 80, observedAt: new Date(now).toISOString() };
test('projects the current cycle from three deduplicated points over thirty minutes', () => {
    const result = estimateCodexDepletion([point(-30, 60), point(-15, 70), point(0, 80), point(0, 80)], current);
    expect(result).toMatchObject({ status: 'before-reset', sampleCount: 3, exhaustAt: '2026-12-10T06:30:00.000Z' });
});
test('shows available until reset when the projection reaches 100 after reset', () => {
    expect(estimateCodexDepletion([point(-60, 78), point(-30, 79), point(0, 80)], current).status).toBe('until-reset');
});
test('a falling anomaly cannot become the baseline of a later forecast', () => {
    const result = estimateCodexDepletion([point(-60, 90), point(-45, 70), point(-30, 80), point(-15, 81), point(0, 82)],
        { ...current, usedPercent: 82 });
    expect(result).toMatchObject({ sampleCount: 3, slopePercentPerHour: 4 });
});
test.each([
    [[point(0, 80)], {}],
    [[point(-20, 60), point(-10, 70), point(0, 80)], {}],
    [[point(-60, 80), point(-30, 80), point(0, 80)], {}],
    [[point(-60, 60, { resetAt: '2026-12-10T05:00:00Z' }), point(-30, 70), point(0, 80)], {}],
    [[point(-60, 90), point(-30, 70), point(0, 80)], {}],
    [[point(-60, 60), point(-30, 70), point(0, 80)], { staleUsage: true }],
    [[point(-60, 60), point(-30, 70), point(0, 80)], { observedAt: new Date(now - 3600001).toISOString() }],
    [[point(-60, 60), point(-30, 70), point(0, 80)], { usedPercent: 100 }],
    [[point(-60, 60, { staleUsage: true }), point(-30, 70), point(0, 80)], {}],
    [[point(-60, 60, { expiresAt: new Date(now - 1).toISOString() }), point(-30, 70), point(0, 80)], {}],
    [[point(-400, 60), point(-30, 70), point(0, 80)], {}]
])('suppresses insufficient, falling, expired or stale samples %#', (points, patch) => {
    expect(estimateCodexDepletion(points, { ...current, ...patch }).status).toBe('unavailable');
});
test('depletion snapshots preserve observation time, reject stale data and dedupe one observation', () => {
    const first = point(-30, 70);
    expect(appendCodexDepletionSnapshot([first], first)).toHaveLength(1);
    expect(appendCodexDepletionSnapshot([first], point(0, 80, { staleUsage: true }))).toEqual([first]);
});
test('routing code never imports or consumes depletion estimates', () => {
    for (const file of ['src/providers/provider-pool-manager.js', 'src/services/gpt-mixed-routing.js', 'src/services/service-manager.js']) {
        expect(fs.readFileSync(file, 'utf8')).not.toMatch(/estimateCodexDepletion|codexDepletion|codex-weekly-estimate/);
    }
});
