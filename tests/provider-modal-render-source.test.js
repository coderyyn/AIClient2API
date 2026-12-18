import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { getProviderModels } from '../src/providers/provider-models.js';
import * as codexEgressUi from '../static/app/codex-egress-ui.js';

function loadImageHelperFormContext() {
    const utils = fs.readFileSync('static/app/utils.js', 'utf8').replace(/\r\n/g, '\n');
    const modal = fs.readFileSync('static/app/modal.js', 'utf8').replace(/\r\n/g, '\n');
    const context = vm.createContext({
        ...codexEgressUi,
        t: key => key,
        CODEX_QUOTA_PERCENT_FIELDS: new Set(),
        currentProviderType: 'openai-codex-oauth',
        API_KEY_QUOTA_PROVIDERS: new Set(),
        usesManagedModelList: () => false,
        renderProxySelectField: () => '',
        renderProxySelectOptions: () => ''
    });
    for (const [source, names] of [
        [utils, ['escapeHtml', 'getFieldLabel', 'getProviderTypeFields']],
        [modal, ['supportsNonLunaWeight', 'parseNonLunaWeight', 'renderProviderQuotaChips', 'getProviderBaseFields', 'getFieldOrder', 'isProviderConfigSelectOptionSelected', 'renderProviderConfig', 'addDynamicConfigFields', 'collectDraftProviderConfig']]
    ]) {
        for (const name of names) {
            const start = source.indexOf(`function ${name}(`);
            const end = source.indexOf('\n}', start) + 2;
            vm.runInContext(source.slice(start, end), context);
        }
    }
    return context;
}

describe('provider modal source regressions', () => {
    test('Codex shows only the authorized email and keeps it out of both forms', () => {
        const context = loadImageHelperFormContext();
        const type = 'openai-codex-oauth';
        const provider = { uuid: 'node', customName: 'Luna', codexEmail: 'a&b@example.com', CODEX_EMAIL: 'legacy@example.com' };
        const chips = context.renderProviderQuotaChips(provider, type);
        expect(chips).toContain('a&amp;b@example.com');
        expect(chips).not.toContain('legacy');
        expect(context.renderProviderQuotaChips({ ...provider, customName: ' A&B@example.com ' }, type)).toBe('');
        expect(context.renderProviderQuotaChips({ ...provider, codexEmail: '' }, type)).toContain('未获取');
        expect(context.renderProviderConfig(provider)).not.toMatch(/codexEmail|CODEX_EMAIL|legacy@example/);
        const fields = { innerHTML: '' };
        context.addDynamicConfigFields({ querySelector: () => fields }, type);
        expect(fields.innerHTML).not.toContain('CODEX_EMAIL');
    });

    test('Codex drafts omit email and untouched blank endpoint but preserve explicit edits', () => {
        const context = loadImageHelperFormContext();
        const draft = (original, value) => {
            const inputs = ['CODEX_EMAIL', 'codexEmail', 'CODEX_BASE_URL'].map(configKey =>
                ({ dataset: { configKey, configValue: original }, value }));
            return context.collectDraftProviderConfig({
                querySelectorAll: selector => selector.startsWith('input') ? inputs : []
            }, 'openai-codex-oauth', 'node');
        };
        expect(draft('', '')).toEqual({ notSupportedModels: [] });
        expect(draft('old', '')).toEqual({ CODEX_BASE_URL: '', notSupportedModels: [] });
        expect(draft('', 'new')).toEqual({ CODEX_BASE_URL: 'new', notSupportedModels: [] });
    });

    test('Codex policy controls render once and runtime objects remain read-only', () => {
        const context = loadImageHelperFormContext();
        const html = context.renderProviderConfig({ uuid: 'Test-1', codexFingerprintMode: 'full', codexPolicy: { identity: 'fixed' }, codexGroups: {} });
        for (const key of codexEgressUi.CODEX_POLICY_FIELDS) expect((html.match(new RegExp(`data-config-key="${key}"`, 'g')) || []).length).toBe(1);
        expect(html).not.toContain('data-config-key="codexGroups"');
        expect(html).not.toContain('data-config-key="codexPolicy"');
    });
    test('the real draft collector preserves policy strings, positive limits and empty inheritance', () => {
        const context = loadImageHelperFormContext();
        const selects = [['identity', 'fixed'], ['identityVersion', '0.169.0'], ['session', 'mapped'], ['retryPolicy', 'strict'], ['timeContext', 'proxy']]
            .map(([key, value]) => ({ dataset: { configKey: key }, value }));
        const inputs = [['lunaConcurrencyLimit', '4'], ['nonLunaConcurrencyLimit', '']].map(([key, value]) => ({ dataset: { configKey: key }, value }));
        const detail = { querySelectorAll: selector => selector === 'select[data-config-key]' ? selects : selector === 'input[data-config-key]' ? inputs : [] };
        expect(context.collectDraftProviderConfig(detail, 'openai-codex-oauth', 'Test-1')).toMatchObject({ identity: 'fixed', identityVersion: '0.169.0',
            session: 'mapped', retryPolicy: 'strict', timeContext: 'proxy', lunaConcurrencyLimit: 4, nonLunaConcurrencyLimit: null });
    });
    test('image helper candidates match the backend catalog and global form', () => {
        const context = loadImageHelperFormContext();
        const field = context.getProviderTypeFields('openai-codex-oauth').find(item => item.id === 'CODEX_IMAGE_HELPER_MODEL');
        const expected = getProviderModels('openai-codex-oauth').filter(model => !model.startsWith('gpt-image-')).sort();
        expect(Array.from(field.options.slice(1), option => option.value).sort()).toEqual(expected);
        const html = fs.readFileSync('static/components/section-config.html', 'utf8');
        const select = html.match(/<select id="codexImageHelperModel"[^>]*>([\s\S]*?)<\/select>/)[1];
        expect([...select.matchAll(/<option value="([^"]*)"/g)].map(match => match[1]).sort()).toEqual(['', ...expected]);
    });

    test.each([undefined, '', null, 'gpt-6.1-terra'])('existing node helper %p renders its explicit or inherit option', value => {
        const context = loadImageHelperFormContext();
        const html = context.renderProviderConfig({ uuid: 'ui-fixture', CODEX_IMAGE_HELPER_MODEL: value });
        const select = html.match(/<select[^>]*data-config-key="CODEX_IMAGE_HELPER_MODEL"[^>]*>([\s\S]*?)<\/select>/)[1];
        expect(select).toContain(`<option value="${value ?? ''}" selected>`);
    });

    test('new node form selects inheritance by default', () => {
        const context = loadImageHelperFormContext();
        const fields = { innerHTML: '' };
        context.addDynamicConfigFields({ querySelector: () => fields }, 'openai-codex-oauth');
        const select = fields.innerHTML.match(/<select id="newCODEX_IMAGE_HELPER_MODEL"[^>]*>([\s\S]*?)<\/select>/)[1];
        expect(select).toContain('<option value="" selected>');
    });

    test.each(['', 'gpt-6-luna', 'gpt-6-sol'])('saving the non-Luna switch preserves helper model %p as a string', value => {
        const context = loadImageHelperFormContext();
        const selects = [
            { dataset: { configKey: 'CODEX_IMAGE_HELPER_MODEL' }, value },
            { dataset: { configKey: 'codexAllowNonLuna' }, value: 'false' }
        ];
        const detail = { querySelectorAll: selector => selector === 'select[data-config-key]' ? selects : [] };
        const draft = context.collectDraftProviderConfig(detail, 'openai-codex-oauth', 'ui-fixture');
        expect(draft.CODEX_IMAGE_HELPER_MODEL).toBe(value);
        expect(draft.codexAllowNonLuna).toBe(false);
    });
    test('provider select rendering matches boolean config values to string options', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const helperStart = source.indexOf('function isProviderConfigSelectOptionSelected(');
        const helperEnd = source.indexOf('\n}', helperStart) + 2;
        expect(helperStart).toBeGreaterThanOrEqual(0);
        expect(helperEnd).toBeGreaterThan(helperStart);

        const context = {};
        vm.runInNewContext(
            `${source.slice(helperStart, helperEnd)}\nthis.isProviderConfigSelectOptionSelected = isProviderConfigSelectOptionSelected;`,
            context
        );

        const renderStart = source.indexOf("} else if (field1Def.type === 'select') {");
        const renderEnd = source.indexOf("} else if (field1Def.type === 'boolean') {", renderStart);
        const selectRendering = source.slice(renderStart, renderEnd);
        expect(selectRendering).toContain('field1Value ?? field1Def.value ?? \'session\'');
        expect(selectRendering).toContain('isProviderConfigSelectOptionSelected(actualValue, option.value)');

        expect(context.isProviderConfigSelectOptionSelected(true, 'true')).toBe(true);
        expect(context.isProviderConfigSelectOptionSelected(false, 'false')).toBe(true);
        expect(context.isProviderConfigSelectOptionSelected('gpt-6-luna', 'gpt-6-luna')).toBe(true);
        expect(context.isProviderConfigSelectOptionSelected('gpt-6-luna', 'gpt-6-sol')).toBe(false);
    });

    test('OAuth file path field rendering does not reference the next field definition', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const branchStart = source.indexOf('} else if (field1IsOAuthFilePath) {');
        expect(branchStart).toBeGreaterThanOrEqual(0);

        const branchEnd = source.indexOf('        } else {\n            html += `', branchStart);
        expect(branchEnd).toBeGreaterThan(branchStart);

        const field1OAuthBranch = source.slice(branchStart, branchEnd);
        expect(field1OAuthBranch).not.toContain('field2Def');
    });

    test('Codex legacy quota fields are hidden from provider detail rendering', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const excludedStart = source.indexOf('const hiddenProviderConfigFields = [');
        expect(excludedStart).toBeGreaterThanOrEqual(0);

        const excludedEnd = source.indexOf('];', excludedStart);
        expect(excludedEnd).toBeGreaterThan(excludedStart);

        const hiddenFieldsBlock = source.slice(excludedStart, excludedEnd);
        expect(hiddenFieldsBlock).toContain("'codexMax5hTokens'");
        expect(hiddenFieldsBlock).toContain("'codexMaxWeeklyTokens'");
        expect(hiddenFieldsBlock).toContain("'codexMax5hPercent'");
        expect(hiddenFieldsBlock).toContain("'codexMaxWeeklyPercent'");
    });

    test('Codex provider detail includes a redacted fingerprint status summary', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        expect(source).toContain("currentProviderType === 'openai-codex-oauth'");
        expect(source).toContain('data-codex-fingerprint-status="true"');
        expect(source).toContain('provider.codexFingerprintAudit');
        expect(source).not.toContain('CODEX_FINGERPRINT_ENABLED');
        expect(source).not.toContain('installationId');
        expect(source).not.toContain('sessionId');
    });

    test('provider cards and details show needsRefresh as a scheduling-blocking refreshing state', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const detailStart = source.indexOf('function renderProviderDetailList(providers)');
        const detailEnd = source.indexOf('function renderProviderCardList(providers)', detailStart);
        const cardEnd = source.indexOf('function renderProviderConfig(provider)', detailEnd);
        const providerListRendering = source.slice(detailStart, cardEnd);

        expect(providerListRendering).toContain('provider.needsRefresh');
        expect(providerListRendering).toContain('providers.status.needsRefresh');
        expect(source).toContain('refreshProviderToken');
        expect(source).toContain('/refresh-token');
        expect(source).toContain('modal.provider.refreshToken');
        expect(source).not.toContain("onclick=\"window.refreshProviderUuid('${provider.uuid}', event)\" title=\"${t('modal.provider.refreshToken");
        expect(providerListRendering).not.toContain('modal.provider.usageCount');
        expect(providerListRendering).not.toContain('modal.provider.errorCount');
        expect(providerListRendering).not.toContain('disabled-status');
    });

    test('refresh-token API is registered before the generic provider uuid route', () => {
        const uiManager = fs.readFileSync(path.join(process.cwd(), 'src/services/ui-manager.js'), 'utf8').replace(/\r\n/g, '\n');
        const providerApi = fs.readFileSync(path.join(process.cwd(), 'src/ui-modules/provider-api.js'), 'utf8').replace(/\r\n/g, '\n');
        const refreshTokenIndex = uiManager.indexOf('/refresh-token');
        const genericRouteIndex = uiManager.indexOf('This generic route must be after all specific routes');

        expect(refreshTokenIndex).toBeGreaterThan(0);
        expect(genericRouteIndex).toBeGreaterThan(refreshTokenIndex);
        expect(uiManager).toContain('handleRefreshProviderToken');
        expect(providerApi).toContain('export async function handleRefreshProviderToken');
        expect(providerApi).toContain('refreshNode(providerType, providerUuid, true)');
    });

    test('provider detail prefers the last successful request completion time', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        expect(source).toContain('provider.lastSuccessTime || provider.lastUsed');
    });

    test('provider manager defaults to available accounts and filters before pagination', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const providerApi = fs.readFileSync(path.join(process.cwd(), 'src/ui-modules/provider-api.js'), 'utf8').replace(/\r\n/g, '\n');
        const css = fs.readFileSync(path.join(process.cwd(), 'static/components/section-providers.css'), 'utf8');

        expect(source).toContain("let currentAvailabilityFilter = 'available'");
        expect(source).toContain('data-availability-filter="available"');
        expect(source).toContain('data-availability-filter="all"');
        expect(source).toContain('aria-pressed="true"');
        expect(source).toContain("categoryProviders.filter(provider => provider.uiAvailable === true)");
        expect(source.indexOf('const filteredProviders = getFilteredProviders()'))
            .toBeLessThan(source.indexOf('const totalPages = Math.ceil(filteredProviders.length'));
        expect(source).toContain('window.goToProviderPage(currentPage)');
        expect(source).toContain('查看全部凭据');
        expect(providerApi).toContain('getProviderUiAvailability(p)');
        expect(css).toContain('.provider-availability-btn:focus-visible');
        expect(css).toContain('@media (max-width: 720px)');
    });

    test('provider detail list renders metadata as a wrapping chip row', () => {
        const source = fs.readFileSync(path.join(process.cwd(), 'static/app/modal.js'), 'utf8').replace(/\r\n/g, '\n');
        const detailStart = source.indexOf('function renderProviderDetailList(providers)');
        const detailEnd = source.indexOf('function renderProviderCardList(providers)', detailStart);
        const detailList = source.slice(detailStart, detailEnd);

        expect(detailList).toContain('provider-meta-chips');
        expect(detailList).toContain('provider-meta-chip');
        expect(detailList).toContain('modal.provider.chip.lastUsed');
        expect(detailList).toContain('modal.provider.chip.lastCheck');
        expect(detailList).toContain('getProviderProxyBadgeHtml');
        expect(detailList).toContain('provider-error-info');
        expect(detailList).not.toContain('provider-health-meta');
        expect(detailList).not.toMatch(/\s\|\s/);

        const css = fs.readFileSync(path.join(process.cwd(), 'static/components/section-providers.css'), 'utf8');
        expect(css).toContain('.provider-meta-chips');
        expect(css).toContain('align-items: flex-start');
        expect(css).toContain('[data-theme="dark"] .provider-meta-chip');

        const i18n = fs.readFileSync(path.join(process.cwd(), 'static/app/i18n.js'), 'utf8');
        expect(i18n).toContain("'modal.provider.chip.lastUsed': '使用'");
        expect(i18n).toContain("'modal.provider.chip.lastUsed': 'Used'");
        expect(i18n).toContain("'modal.provider.chip.lastCheck': '检测'");
        expect(i18n).toContain("'modal.provider.chip.lastCheck': 'Checked'");
    });
});
