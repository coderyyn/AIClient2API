import vm from 'node:vm';
import { readFileSync } from 'fs';
import { describe, expect, test } from '@jest/globals';

describe('Codex provider weight UI source', () => {
    test('Codex OAuth provider edit/add base fields keep providerWeight and hide legacy weight', () => {
        const source = readFileSync('static/app/modal.js', 'utf8');

        expect(source).toContain('function getProviderBaseFields(providerType)');
        expect(source).toContain('getProviderBaseFields(currentProviderType)');
        expect(source).toContain('getProviderBaseFields(providerType)');
        expect(source).toContain("'providerWeight'");
        expect(source).toContain("'weight'");
        expect(source).not.toContain("return baseFields.filter(field => field !== 'providerWeight')");
        expect(source).not.toContain("hiddenProviderConfigFields.push('providerWeight')");
        expect(source).toContain("providerConfig.providerWeight = Number(document.getElementById('newProviderWeight')?.value || '1')");
    });
});

// Execute the actual modal functions with isolated UI/API dependencies.
function modalHarness(values = {}) {
    const calls = [];
    const context = vm.createContext({
        localStorage: { getItem: () => null }, window: { apiClient: {
            post: async (...args) => calls.push(args)
        } }, console,
        document: { getElementById: id => values[id] === undefined ? null : { value: values[id] }, querySelector: () => null },
        CODEX_POLICY_FIELDS: [], CODEX_POLICY_SELECTS: [], CODEX_GROUP_FIELDS: [],
        getProviderTypeFields: () => [], getFieldLabel: key => key,
        t: key => key, escapeHtml: value => String(value),
        renderCodexPolicyFields: () => '', formatCodexRuntime: () => '',
        showToast: (...args) => calls.push(['toast', ...args])
    });
    const source = readFileSync('static/app/modal.js', 'utf8')
        .replace(/^import .*;\r?\n/gm, '')
        .replace(/export \{[\s\S]*?\};/, '');
    vm.runInContext(source, context);
    vm.runInContext("currentProviderType = 'openai-codex-oauth'; refreshProviderConfig = async () => {};", context);
    return { context, calls, run: code => vm.runInContext(code, context) };
}

describe('independent non-Luna form weight', () => {
    test('named Codex groups can add and edit text weights', async () => {
        const { context, run, calls } = modalHarness({newNonLunaWeight:'11'});
        run("currentProviderType = 'openai-codex-oauth-team'");
        expect(run('getProviderBaseFields(currentProviderType)')).toContain('nonLunaWeight');
        expect(run("getProviderBaseFields('openai-codex-oauthother')")).not.toContain('nonLunaWeight');
        context.detail = { querySelectorAll: selector => selector === 'input[data-config-key]'
            ? [{dataset:{configKey:'nonLunaWeight'},value:'17'}] : [] };
        expect(run("collectDraftProviderConfig(detail, currentProviderType, 'demo')").nonLunaWeight).toBe(17);
        await run('addProvider(currentProviderType)');
        expect(calls.find(call => call[0] === '/providers')[1].providerConfig.nonLunaWeight).toBe(11);
    });
    test.each([undefined, null, '', ' ', '1', '100', '17'])('parses %p as a number with an independent default', value => {
        const { context, run } = modalHarness();
        context.input = value;
        expect(run('parseNonLunaWeight(input)')).toBe(Number(String(value ?? '').trim() || 1));
    });
    test.each(['0', '-1', '101', '1.5', 'invalid', 'Infinity'])('rejects %s', value => {
        const { context, run } = modalHarness();
        context.input = value;
        expect(() => run('parseNonLunaWeight(input)')).toThrow('1–100');
    });
    test('renders one bounded edit field defaulting to 1 despite providerWeight 73', () => {
        const { run, context } = modalHarness();
        context.document.querySelector = () => ({ getAttribute: () => 'openai-codex-oauth' });
        const html = run("renderProviderConfig({ uuid: 'demo', providerWeight: 73 })");
        expect(html.match(/data-config-key="nonLunaWeight"/g)).toHaveLength(1);
        expect(html).toMatch(/value="1"\s+readonly\s+data-config-key="nonLunaWeight"/);
        expect(html).toContain('min="1" max="100" step="1"');
        expect(html).toContain('Luna 与生图权重');
        expect(html).toContain('不继承');
        expect(run("getProviderBaseFields('openai-custom')")).not.toContain('nonLunaWeight');
    });
    test.each(['', '23'])('edit collection saves numeric weight for %p', value => {
        const { context, run } = modalHarness();
        context.detail = { querySelectorAll: selector => selector === 'input[data-config-key]' ? [
            { dataset: { configKey: 'providerWeight' }, value: '73' },
            { dataset: { configKey: 'nonLunaWeight' }, value }
        ] : [] };
        const config = run("collectDraftProviderConfig(detail, 'openai-codex-oauth', 'demo')");
        expect(config).toMatchObject({ providerWeight: 73, nonLunaWeight: Number(value || 1) });
    });
    test.each(['', '29', '100'])('add saves numeric independent weight for %p', async value => {
        const { run, calls } = modalHarness({ newProviderWeight: '73', newNonLunaWeight: value });
        await run("addProvider('openai-codex-oauth')");
        expect(calls.find(call => call[0] === '/providers')[1].providerConfig)
            .toMatchObject({ providerWeight: 73, nonLunaWeight: Number(value || 1) });
    });
    test.each(['0', '101', '1.5'])('invalid add weight %s blocks the API request', async value => {
        const { run, calls } = modalHarness({ newNonLunaWeight: value });
        await run("addProvider('openai-codex-oauth')");
        expect(calls.some(call => call[0] === '/providers')).toBe(false);
        expect(calls[0][2]).toContain('1–100');
    });
});
