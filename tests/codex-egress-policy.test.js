import { createCodexEgressPolicy, normalizeCodexPolicyFields } from '../src/providers/openai/codex-egress-policy.js';

test('policy snapshot is immutable and preserves legacy defaults', () => {
    const config = { uuid: 'Test-1', MODEL_PROVIDER: 'openai-codex-oauth', codexFingerprintMode: 'session', codexModelRemap: { a: 'b' } };
    const policy = createCodexEgressPolicy(config);
    expect(policy).toMatchObject({ identity: 'legacy', retryPolicy: 'legacy', session: 'session' });
    config.codexModelRemap.a = 'c';
    expect(policy.config.codexModelRemap.a).toBe('b');
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.config.codexModelRemap)).toBe(true);
});

test('runtime helpers and circular references cannot break or mutate the policy snapshot', () => {
    const config = { uuid: 'Test-1', identity: 'fixed', codexModelRemap: { a: 'b' }, helper: () => 'runtime' };
    config.self = config;
    const policy = createCodexEgressPolicy(config);
    expect(policy.config.codexModelRemap).toEqual({ a: 'b' });
    expect(policy.config.helper).toBeUndefined();
    expect(policy.config.self).toBeUndefined();
    expect(Object.isFrozen(config)).toBe(false);
});

test('explicit account policies normalize without injecting defaults into untouched accounts', () => {
    expect(normalizeCodexPolicyFields({ uuid: 'Test-1' })).toEqual({ uuid: 'Test-1' });
    expect(normalizeCodexPolicyFields({ identity: 'fixed', identityVersion: '0.169.0', session: 'mapped', retryPolicy: 'strict', lunaRpmLimit: '15' }))
        .toEqual({ identity: 'fixed', identityVersion: '0.169.0', session: 'mapped', retryPolicy: 'strict', lunaRpmLimit: 15 });
});

test.each(['lunaConcurrencyLimit', 'nonLunaConcurrencyLimit', 'lunaRpmLimit', 'nonLunaRpmLimit'])('%s requires positive safe integer or empty', key => {
    for (const value of [0, '0', -1, 1.5, true, 'invalid', Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => normalizeCodexPolicyFields({ [key]: value })).toThrow();
    }
    for (const value of [null, '', undefined]) expect(normalizeCodexPolicyFields({ [key]: value })[key]).toBeNull();
});

test.each([{ identity: 'desktop' }, { identityVersion: '0.1.0' }, { session: 'unknown' }, { retryPolicy: 'unsafe' }, { timeContext: 'unknown' }])('rejects invalid policies %p', config => {
    expect(() => normalizeCodexPolicyFields(config)).toThrow();
});
