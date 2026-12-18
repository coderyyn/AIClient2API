import { formatCodexDateTime, chooseCodexDepletionLabel, formatOfficialKeySummary, parseCodexPolicyValue,
    renderCodexPolicyFields, codexQuotaPace, formatCodexCountdown } from '../static/app/codex-egress-ui.js';
import { startCodexRuntimePolling } from '../static/app/codex-runtime-poll.js';
import { CODEX_EGRESS_TRANSLATIONS } from '../static/app/codex-egress-i18n.js';
const t = (key, values = {}) => `${key}:${Object.values(values).join('|')}`;
const escape = value => String(value).replaceAll('"', '&quot;').replaceAll('<', '&lt;');
test('formats MM/DD HH:mm predictably and rejects invalid times', () => {
    expect(formatCodexDateTime('2026-12-10T06:07:00Z', 'UTC')).toBe('12/10 06:07');
    expect(formatCodexDateTime(null, 'UTC')).toBe('—');
});
test('selects forecast labels only while fresh', () => {
    const forecast = { status: 'before-reset', exhaustAt: '2026-12-10T07:00:00Z', validUntil: '2026-12-10T08:00:00Z' };
    expect(chooseCodexDepletionLabel(forecast, t, Date.parse('2026-12-10T06:00:00Z'), 'UTC')).toContain('12/10 07:00');
    expect(chooseCodexDepletionLabel(forecast, t, Date.parse('2026-12-10T09:00:00Z'))).toBe('');
    expect(chooseCodexDepletionLabel({ ...forecast, status: 'until-reset' }, t, 0)).toContain('untilReset');
});
describe('codex quota pace', () => {
    const now = Date.parse('2026-12-10T00:00:00Z'), at = hours => new Date(now + hours * 3600000).toISOString();
    // Half of a seven-day window has elapsed.
    const base = { usedPercent: 50, resetAt: at(84), durationSeconds: 604800, observedAt: at(0), now };
    const forecast = (hours, extra = {}) => ({ status: 'before-reset', exhaustAt: at(hours), validUntil: at(1), ...extra });
    const level = input => codexQuotaPace({ ...base, ...input }).level;
    test.each([[47, 'relaxed'], [48, 'normal'], [52, 'normal'], [53, 'fast'], [99, 'fast'], [100, 'exhausted'], [0, 'relaxed']])('%s%% used at half time is %s', (usedPercent, expected) => {
        expect(level({ usedPercent })).toBe(expected);
    });
    test('only a fresh forecast within 24 hours is tight', () => {
        expect(level({ forecast: forecast(24) })).toBe('tight');
        expect(level({ forecast: forecast(24.1) })).toBe('normal');
        expect(level({ forecast: forecast(-0.5) })).toBe('normal');
        expect(level({ forecast: forecast(5, { validUntil: at(-1) }) })).toBe('normal');
        expect(level({ forecast: forecast(5, { status: 'until-reset' }) })).toBe('normal');
        expect(level({ forecast: forecast(5), durationSeconds: undefined })).toBe('tight');
    });
    test('an old reading does not drift toward relaxed as time passes', () => {
        expect(level({ resetAt: at(60), observedAt: at(-24) })).toBe('normal');
        expect(level({ resetAt: at(60), observedAt: undefined })).toBe('unknown');
    });
    test.each([[{ usedPercent: null }], [{ usedPercent: undefined }], [{ stale: true }], [{ resetAt: at(0) }], [{ resetAt: null }], [{ durationSeconds: null }], [{ resetAt: at(168) }], [{ usedPercent: 100, resetAt: at(-1) }]])('cannot judge %j', input => {
        expect(level(input)).toBe('unknown');
    });
    test('countdown drops empty units and ends at reset', () => {
        const text = hours => formatCodexCountdown(at(hours), t, now);
        expect(text(141.9)).toBe('usage.codex.daysHours:5|21');
        expect(text(48.5)).toBe('usage.codex.days:2|0');
        expect(text(5.5)).toBe('usage.codex.hours:5');
        expect(text(0.5)).toBe('usage.codex.minutes:30');
        expect(text(0)).toBe('');
        expect(formatCodexCountdown(null, t, now)).toBe('');
    });
});
test('unknown official Key data stays unknown and genuine zero remains zero', () => {
    expect(formatOfficialKeySummary(null, t)).toContain('—');
    expect(formatOfficialKeySummary({ available: true, requestCount: 0, estimatedUsd: 0 }, t)).toContain('0|0.00');
    expect(formatOfficialKeySummary({ available: true, requestCount: 3, estimatedUsd: null }, t)).toContain('3|—');
    expect(formatOfficialKeySummary({ available: true, requestCount: 3, estimatedUsd: null, stale: true }, t)).toContain('usage.codex.officialKeyStale');
});
test.each(['lunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'])('validates %s without changing empty to zero', key => {
    expect(parseCodexPolicyValue(key, '')).toBeNull();
    expect(parseCodexPolicyValue(key, '2')).toBe(2);
    for (const value of ['0', '-1', '1.5', 'x']) expect(() => parseCodexPolicyValue(key, value)).toThrow();
});
test('policy selects retain strings and clearing session restores legacy inheritance', () => {
    expect(parseCodexPolicyValue('identity', 'fixed')).toBe('fixed');
    expect(parseCodexPolicyValue('session', '')).toBeNull();
    const html = renderCodexPolicyFields({}, t, escape);
    for (const key of ['identity', 'identityVersion', 'retryPolicy', 'session', 'timeContext', 'lunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit']) expect(html).toContain(`data-config-key="${key}"`);
    expect(html).toContain('value="proxy" selected');
    expect(html).toContain('min="1" step="1"');
});

test('runtime polling updates only read-only text and stops when the modal closes', async () => {
    jest.useFakeTimers();
    const row = { dataset: { codexRuntimeUuid: 'Test-1' }, textContent: '' };
    const previousCleanup = jest.fn();
    const modal = { isConnected: true, cleanup: previousCleanup, querySelectorAll: () => [row] };
    const fetchProviders = jest.fn(async () => [{ uuid: 'Test-1', value: 'live' }]);
    try {
        startCodexRuntimePolling(modal, { fetchProviders, render: value => value.value, visible: () => true });
        await jest.advanceTimersByTimeAsync(5000);
        expect(row.textContent).toBe('live');
        modal.cleanup();
        await jest.advanceTimersByTimeAsync(10000);
        expect(fetchProviders).toHaveBeenCalledTimes(1);
        expect(previousCleanup).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
});
test('all Slice 2 labels have Chinese and English translations', () => {
    expect(Object.keys(CODEX_EGRESS_TRANSLATIONS['zh-CN']).sort()).toEqual(Object.keys(CODEX_EGRESS_TRANSLATIONS['en-US']).sort());
    expect(CODEX_EGRESS_TRANSLATIONS['zh-CN']['usage.codex.officialKey']).not.toContain('回退');
});
