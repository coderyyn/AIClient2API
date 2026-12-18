// Pure view/serialization helpers: no network, DOM or scheduling dependencies.
export const CODEX_GROUP_FIELDS = ['lunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'];
export const CODEX_POLICY_SELECTS = ['identity', 'identityVersion', 'retryPolicy', 'session', 'timeContext'];
export const CODEX_POLICY_FIELDS = [...CODEX_POLICY_SELECTS, ...CODEX_GROUP_FIELDS];
export function getCodexPolicyFields(t) {
    const values = { identity: ['legacy', 'fixed'], identityVersion: ['0.169.0', '0.175.0', '0.177.3'], retryPolicy: ['legacy', 'strict'],
        session: ['', 'off', 'device', 'session', 'mapped', 'full'], timeContext: ['proxy', 'native'] };
    const defaults = { identity: 'legacy', identityVersion: '0.175.0', retryPolicy: 'legacy', session: '', timeContext: 'proxy' };
    return [...CODEX_POLICY_SELECTS.map(id => ({ id, label: t(`modal.provider.egress.${id}`), type: 'select', value: defaults[id],
        options: values[id].map(value => ({ value, label: value || t('modal.provider.egress.inherit') })),
        help: id === 'identityVersion' ? t('modal.provider.egress.latestVersion') : id === 'timeContext' ? t('modal.provider.egress.timeHelp')
            : id === 'session' ? t('modal.provider.egress.sessionHelp') : '' })),
        ...CODEX_GROUP_FIELDS.map(id => ({ id, label: t(`modal.provider.egress.${id}`), type: 'number', min: 1, step: 1, value: '',
            help: t('modal.provider.egress.limitHelp'), placeholder: t('modal.provider.egress.optionalLimit') }))];
}
export function parseCodexPolicyValue(key, value) {
    if (CODEX_GROUP_FIELDS.includes(key)) {
        if (value === '' || value === null || value === undefined) return null;
        const number = typeof value === 'boolean' ? NaN : Number(value);
        if (!Number.isSafeInteger(number) || number <= 0) throw new Error('INVALID_CODEX_POLICY');
        return number;
    }
    return value === '' || value === undefined ? null : value;
}
export function formatCodexDateTime(value, timeZone) {
    if (value === null || value === undefined || value === '') return '—';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '—';
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(item => [item.type, item.value]));
    return `${parts.month}/${parts.day} ${parts.hour}:${parts.minute}`;
}
export function chooseCodexDepletionLabel(forecast, t, now = Date.now(), timeZone) {
    if (!forecast || Date.parse(forecast.validUntil || '') <= now || !Number.isFinite(Date.parse(forecast.validUntil || ''))) return '';
    if (forecast.status === 'until-reset') return t('usage.codex.untilReset');
    if (forecast.status !== 'before-reset' || formatCodexDateTime(forecast.exhaustAt, timeZone) === '—') return '';
    return t('usage.codex.exhaustAt', { time: formatCodexDateTime(forecast.exhaustAt, timeZone) });
}
const HOUR_MS = 3600000;
export const CODEX_TIGHT_MS = 24 * HOUR_MS;
// Pace follows CC Switch: used% minus elapsed% of the window, within 2 points is on pace.
// A fresh forecast that runs out within 24 hours, before the reset, overrides it.
export function codexQuotaPace({ usedPercent, resetAt, durationSeconds, observedAt, forecast, stale = false, now = Date.now() } = {}) {
    if (!Number.isFinite(usedPercent)) return { level: 'unknown' };
    const resetMs = Date.parse(resetAt || ''), windowMs = Number(durationSeconds) * 1000;
    if (stale || !(resetMs > now)) return { level: 'unknown' };
    if (usedPercent >= 100) return { level: 'exhausted' };
    const exhaustMs = Date.parse(forecast?.exhaustAt || '');
    if (forecast?.status === 'before-reset' && Date.parse(forecast.validUntil || '') > now && exhaustMs > now && exhaustMs - now <= CODEX_TIGHT_MS) return { level: 'tight' };
    // Elapsed time stops at the observation, so an old reading never improves by itself; without one there is no pace.
    const observedMs = Date.parse(observedAt || '');
    const remainingMs = resetMs - Math.min(now, observedMs);
    if (!(windowMs > 0) || !Number.isFinite(observedMs) || remainingMs >= windowMs) return { level: 'unknown' };
    const elapsed = Math.round((windowMs - remainingMs) / windowMs * 100);
    const delta = Math.round(usedPercent) - elapsed;
    return { level: Math.abs(delta) <= 2 ? 'normal' : delta > 0 ? 'fast' : 'relaxed', elapsed, delta };
}
export function formatCodexCountdown(resetAt, t, now = Date.now()) {
    const left = Date.parse(resetAt || '') - now;
    if (!(left > 0)) return '';
    const hours = Math.floor(left / HOUR_MS), days = Math.floor(hours / 24);
    if (days) return t(hours % 24 ? 'usage.codex.daysHours' : 'usage.codex.days', { days, hours: hours % 24 });
    return hours ? t('usage.codex.hours', { hours }) : t('usage.codex.minutes', { minutes: Math.max(1, Math.floor(left / 60000)) });
}
export function formatOfficialKeySummary(summary, t) {
    const label = t('usage.codex.officialKey', { count: summary?.available && Number.isSafeInteger(summary.requestCount) ? summary.requestCount : '—',
        amount: summary?.available && typeof summary.estimatedUsd === 'number' && Number.isFinite(summary.estimatedUsd) ? summary.estimatedUsd.toFixed(2) : '—' });
    return summary?.stale ? `${label} · ${t('usage.codex.officialKeyStale')}` : label;
}
export function renderCodexPolicyFields(provider, t, escape) {
    return `<div class="form-grid full-width codex-egress-settings"><div class="config-item full-width"><strong>${escape(t('modal.provider.egress.title'))}</strong></div>`
        + getCodexPolicyFields(t).map(field => {
            const value = provider[field.id] ?? field.value;
            const controlId = `codex-policy-${provider.uuid}-${field.id}`;
            const control = field.type === 'select'
                ? `<select id="${escape(controlId)}" class="form-control" data-config-key="${field.id}" data-config-value="${escape(value)}" disabled>${field.options.map(option =>
                    `<option value="${escape(option.value)}" ${String(value) === String(option.value) ? 'selected' : ''}>${escape(option.label)}</option>`).join('')}</select>`
                : `<input id="${escape(controlId)}" type="number" min="1" step="1" value="${escape(value)}" data-config-key="${field.id}" data-config-value="${escape(value)}" readonly placeholder="${escape(field.placeholder)}">`;
            return `<div class="config-item"><label for="${escape(controlId)}">${escape(field.label)}</label>${control}${field.help ? `<small class="form-text">${escape(field.help)}</small>` : ''}</div>`;
        }).join('') + '</div>';
}
export function formatCodexRuntime(provider, t) {
    const configured = provider.codexPolicy || provider;
    const version = configured.identity === 'fixed' ? configured.identityVersion || '0.175.0' : 'legacy';
    const audit = provider.codexFingerprintAudit;
    const observed = audit?.rewrittenAt ? `${audit.identity || 'legacy'} ${audit.identityVersion || ''}`.trim() : t('modal.provider.egress.notObserved');
    const groups = provider.codexGroups || {};
    return [t('modal.provider.egress.configured', { value: `${configured.identity || 'legacy'} ${version}` }),
        t('modal.provider.egress.observed', { value: observed }), ...['luna', 'nonLuna'].map(group => {
            const state = groups[group];
            const active = groups.available ? state?.active ?? '—' : '—';
            const rpm = state?.rpm?.available ? state.rpm.used ?? '—' : '—';
            return t('modal.provider.egress.groupRuntime', { group: group === 'luna' ? 'Luna' : t('modal.provider.egress.nonLuna'), active,
                concurrencyLimit: provider[`${group}ConcurrencyLimit`] || t('modal.provider.egress.unlimited'), rpm,
                rpmLimit: provider[`${group}RpmLimit`] || t('modal.provider.egress.unlimited') });
        })].join(' · ');
}
