import axios from 'axios';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { assertVerifiedCodexProxy } from '../src/utils/proxy-pool-store.js';

jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-pool-store.js', () => ({ CODEX_PROXY_SNAPSHOT: Symbol('synthetic-proxy'), assertVerifiedCodexProxy: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

afterEach(() => jest.clearAllMocks());
test.each([['legacy', undefined, true], ['fixed', undefined, true], ['fixed', 'proxy', true], ['legacy', 'native', false], ['fixed', 'native', false]])(
    '%s timeContext=%s preserves proxy binding while rewrite=%s', async (identity, timeContext, rewritten) => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity, timeContext, PROXY_ID: 'synthetic-proxy' });
        assertVerifiedCodexProxy.mockReturnValue({ id: 'synthetic-proxy', geo: { timezone: 'America/Los_Angeles' } });
        try {
            const body = await service.prepareRequestBody('gpt-6-sol', { input: 'synthetic', prompt_cache_key: 'synthetic' }, true);
            expect(JSON.stringify(body).includes('America/Los_Angeles')).toBe(rewritten);
            expect(assertVerifiedCodexProxy).toHaveBeenCalled();
        } finally { service.stopCacheCleanup(); }
    }
);

test('fixed native time context fails closed on every bound outbound path', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', timeContext: 'native', PROXY_ID: 'synthetic-blocked' });
    service.isInitialized = true;
    service.accessToken = 'synthetic';
    assertVerifiedCodexProxy.mockImplementation(() => { throw Object.assign(new Error('Synthetic unavailable proxy'), { code: 'PROXY_UNAVAILABLE' }); });
    try {
        await expect(service.generateContent('gpt-6-sol', { input: 'synthetic' })).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' });
        await expect(service.generateContent('gpt-image-2.6', { input: 'synthetic' })).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' });
        await expect(service.getUsageLimits()).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' });
        expect((await service.getCodex62UltrafastModels()).size).toBe(0);
        await expect(service.requestCodexUsageJson('https://management.example.invalid/synthetic', service.buildManagementHeaders())).rejects.toMatchObject({ code: 'PROXY_UNAVAILABLE' });
        expect(axios.request).not.toHaveBeenCalled();
    } finally { service.stopCacheCleanup(); }
});
