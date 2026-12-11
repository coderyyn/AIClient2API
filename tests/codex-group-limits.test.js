import { resolveCodexLimitGroup, codexGroupLimits } from '../src/providers/openai/codex-group-limits.js';
import { LocalProviderRpmLimiter, providerRpmState } from '../src/runtime/provider-rpm.js';

test('groups the final normalized model, including helper and native images', () => {
    expect(resolveCodexLimitGroup('gpt-6-luna-ultrafast')).toBe('luna');
    expect(resolveCodexLimitGroup('gpt-6-sol', { codexModelRemap: { 'gpt-6-sol': 'gpt-6-luna' } })).toBe('luna');
    expect(resolveCodexLimitGroup('gpt-image-2.6', { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' })).toBe('nonLuna');
    expect(resolveCodexLimitGroup('openai-codex-oauth:gpt-image-2.6', { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' })).toBe('nonLuna');
    expect(resolveCodexLimitGroup('gpt-image-2', { CODEX_IMAGE_HELPER_MODEL: 'gpt-6-luna' })).toBe('luna');
    expect(codexGroupLimits('gpt-6-sol', { nonLunaConcurrencyLimit: 1, nonLunaRpmLimit: 2 })).toMatchObject({ limitGroup: 'nonLuna', groupConcurrencyLimit: 1, groupRpmLimit: 2 });
});

test('already-resolved outbound models are not remapped a second time', () => {
    const config = { codexModelRemap: { 'gpt-6-sol': 'gpt-6-luna', 'gpt-6-luna': 'gpt-6-astra' }, lunaRpmLimit: 2, nonLunaRpmLimit: 1 };
    expect(codexGroupLimits('gpt-6-luna', config, {}, { finalModel: true }).limitGroup).toBe('luna');
    expect(codexGroupLimits('gpt-6-sol', config).limitGroup).toBe('luna');
});

test('local RPM atomically preserves the total gate and independent group windows', () => {
    const limiter = new LocalProviderRpmLimiter();
    const state = (group, consume = true) => limiter.state('Test-1', 3, { group, limit: 2 }, consume, 1000);
    expect(state('luna').allowed).toBe(true);
    expect(state('luna').allowed).toBe(true);
    expect(state('luna').allowed).toBe(false);
    expect(state('nonLuna', false).allowed).toBe(true);
    expect(state('nonLuna').allowed).toBe(true);
    expect(state('nonLuna').allowed).toBe(false);
    expect(limiter.state('Test-1', 3, { group: 'luna', limit: 2 }, true, 61000).allowed).toBe(true);
});

test('group RPM works when the total is unlimited; total zero never becomes a zero-capacity gate', async () => {
    const limiter = new LocalProviderRpmLimiter();
    expect(limiter.state('Test-1', 0, { group: 'nonLuna', limit: 1 }, true, 1000).allowed).toBe(true);
    expect(limiter.state('Test-1', 0, { group: 'nonLuna', limit: 1 }, true, 1000).allowed).toBe(false);
    const coordinator = { _eval: jest.fn(async () => ({ allowed: true })) };
    await providerRpmState(coordinator, 'openai-codex-oauth', 'Test-1', 0, true, { group: 'nonLuna', limit: 1 });
    expect(coordinator._eval).toHaveBeenCalledTimes(1);
});
