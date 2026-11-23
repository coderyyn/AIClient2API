import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import requestContext from '../src/utils/context.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { getPluginManager } from '../src/core/plugin-manager.js';
import { getProviderPoolManager } from '../src/services/service-manager.js';

jest.mock('../src/auth/oauth-handlers.js', () => ({
    refreshCodexTokensWithRetry: jest.fn()
}));

jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null)
}));

jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: jest.fn(() => false),
    getProxyConfigForProvider: jest.fn(() => null)
}));

jest.mock('../src/core/plugin-manager.js', () => ({
    getPluginManager: jest.fn(() => ({ executeHook: jest.fn() }))
}));

let consoleSpies = [];

beforeEach(() => {
    jest.clearAllMocks();
    consoleSpies = ['log', 'warn', 'error'].map((method) => jest.spyOn(console, method).mockImplementation(() => {}));
    getProviderPoolManager.mockReturnValue(null);
});

afterEach(() => {
    consoleSpies.forEach((spy) => spy.mockRestore());
    consoleSpies = [];
});

describe('Codex session cache key handling', () => {
    test.each(['会话标识', 'control\r\nvalue', 'x'.repeat(257), 'space key'])('encodes unsafe headers without changing the explicit body cache key: %s', async key => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
        try {
            const body = await service.prepareRequestBody('gpt-6-sol', { prompt_cache_key: key, input: [] }, false);
            const headers = service.buildHeaders(body.prompt_cache_key, false, { inboundHeaders: { 'session-id': key, 'thread-id': key } });
            expect(body.prompt_cache_key).toBe(key);
            expect(headers['session-id']).toMatch(/^aic2a-[a-f0-9]{32}$/);
            expect(headers['thread-id']).toBe(headers['session-id']);
            expect(headers).not.toHaveProperty('Conversation_id');
            expect(service.buildHeaders(key)['session-id']).toBe(headers['session-id']);
        } finally { service.stopCacheCleanup(); }
    });

    test('retains safe ASCII values at the length boundary', () => {
        const service = new CodexApiService({});
        try {
            for (const key of ['a', 'x'.repeat(256)]) {
                const headers = service.buildHeaders(key, true, { inboundHeaders: { session_id: key, 'thread-id': key } });
                expect(headers).not.toHaveProperty('Conversation_id');
                expect(headers['session-id']).toBe(key);
                expect(headers['thread-id']).toBe(key);
                expect(headers.session_id).toBeUndefined();
            }
        } finally { service.stopCacheCleanup(); }
    });

    test.each(['device', 'full'])('preserves the final fingerprint override order in %s mode', mode => {
        const service = new CodexApiService({});
        const ids = { mode, installationId: 'installation', sessionId: 'account-session', threadId: 'account-thread', windowId: 'window' };
        try {
            const headers = service.buildHeaders('缓存', true, { ids, inboundHeaders: { session_id: '会话', 'thread-id': '线程' } });
            expect(headers['session-id']).toBe(mode === 'device' ? service.toSafeCacheHeaderValue('会话') : ids.sessionId);
            expect(headers['thread-id']).toBe(mode === 'device' ? service.toSafeCacheHeaderValue('线程') : ids.threadId);
            expect(headers).not.toHaveProperty('x-codex-installation-id');
        } finally { service.stopCacheCleanup(); }
    });

    test('cloaking (default) forces one consistent identity; configured values win', () => {
        const configured = new CodexApiService({ CODEX_VERSION: '0.163.0', CODEX_USER_AGENT: 'configured-agent' });
        const cloaked = new CodexApiService({});
        const state = { inboundHeaders: { version: '0.164.0', 'user-agent': 'codex_cli_rs/0.164.0 (Mac OS 15.0; arm64) iTerm', originator: 'codex_cli_rs' } };
        try {
            expect(configured.buildHeaders(null, false, state)).toMatchObject({ version: '0.163.0', 'user-agent': 'configured-agent' });
            expect(cloaked.buildHeaders(null, false, state)).toMatchObject({
                version: '0.162.1',
                originator: 'codex-tui',
                'user-agent': 'codex-tui/0.162.1 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.162.1)'
            });
        } finally { configured.stopCacheCleanup(); cloaked.stopCacheCleanup(); }
    });

    test('with cloaking disabled, passes a recognised Codex identity through as a group', () => {
        const service = new CodexApiService({ CODEX_CLOAKING_ENABLED: false });
        const ua = 'codex-tui/0.164.0 (Mac OS 15.0; arm64) iTerm.app (codex-tui; 0.164.0)';
        try {
            expect(service.buildHeaders(null, false, { inboundHeaders: { 'user-agent': ua, version: '0.164.0' } }))
                .toMatchObject({ 'user-agent': ua, originator: 'codex-tui', version: '0.164.0' });
            // originator 与 UA 前缀不一致时整组回落默认身份，避免混搭。
            expect(service.buildHeaders(null, false, { inboundHeaders: { 'user-agent': ua, originator: 'Codex Desktop' } }))
                .toMatchObject({ originator: 'codex-tui', 'user-agent': 'codex-tui/0.162.1 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.162.1)' });
            expect(service.buildHeaders(null, false, { inboundHeaders: { 'user-agent': 'curl/8.0' } }).originator).toBe('codex-tui');
        } finally { service.stopCacheCleanup(); }
    });

    test('uses the upstream Codex client version required for GPT-6 Sol and Luna', () => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });

        try {
            const headers = service.buildHeaders(null, false);

            expect(headers.version).toBe('0.162.1');
            expect(headers['user-agent']).toContain('codex-tui/0.162.1');
            expect(service.buildUsageHeaders()['user-agent']).toContain('codex-tui/0.162.1');
        } finally {
            service.stopCacheCleanup();
        }
    });

    test('uses Codex CLI client metadata session id when metadata is absent', async () => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });

        try {
            const first = await service.prepareRequestBody('gpt-5.5', {
                input: [{ role: 'user', content: 'first' }],
                client_metadata: {
                    session_id: 'codex-cli-session-a'
                }
            }, true);

            const second = await service.prepareRequestBody('gpt-5.5', {
                input: [{ role: 'user', content: 'second' }],
                client_metadata: {
                    session_id: 'codex-cli-session-b'
                }
            }, true);

            expect(first.prompt_cache_key).toBeTruthy();
            expect(second.prompt_cache_key).toBeTruthy();
            expect(first.prompt_cache_key).not.toBe(second.prompt_cache_key);
        } finally {
            service.stopCacheCleanup();
        }
    });

    test('uses top-level and inbound Session-Id fingerprint context before template routing', async () => {
        const scopes = [];
        getProviderPoolManager.mockReturnValue({
            coordination: { resolvePromptCacheKey: jest.fn(async scope => { scopes.push(scope); return `shared-${scopes.length}`; }) }
        });
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a' });
        try {
            await service.prepareRequestBody('gpt-5.5', {
                session_id: 'top-level-session', input: [{ role: 'user', content: 'one' }]
            }, true);
            await service.prepareRequestBody('gpt-5.5', {
                _codexFingerprintContext: { originalClientSessionId: 'header-session' },
                input: [{ role: 'user', content: 'two' }]
            }, true);

            expect(scopes).toHaveLength(2);
            expect(scopes.every(scope => scope.includes(':session:'))).toBe(true);
        } finally {
            service.stopCacheCleanup();
        }
    });

    test('preserves explicit prompt_cache_key from the client request', async () => {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });

        try {
            const body = await service.prepareRequestBody('gpt-5.5', {
                input: [{ role: 'user', content: 'reuse cache' }],
                prompt_cache_key: 'client-provided-cache-key'
            }, true);

            expect(body.prompt_cache_key).toBe('client-provided-cache-key');
        } finally {
            service.stopCacheCleanup();
        }
    });

    test('shares a session cache key across service instances through runtime coordination', async () => {
        const shared = new Map();
        const coordination = {
            resolvePromptCacheKey: jest.fn(async scope => {
                if (!shared.has(scope)) shared.set(scope, `shared-${shared.size + 1}`);
                return shared.get(scope);
            })
        };
        getProviderPoolManager.mockReturnValue({ coordination });
        const firstService = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a' });
        const secondService = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a' });
        const thirdService = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a' });

        try {
            const request = {
                input: [{ role: 'user', content: 'same conversation' }],
                client_metadata: { session_id: 'session-shared' }
            };
            const first = await firstService.prepareRequestBody('gpt-5.5', request, true);
            const second = await secondService.prepareRequestBody('gpt-5.5', request, true);
            const third = await thirdService.prepareRequestBody('gpt-5.5', request, true);

            expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
            expect(third.prompt_cache_key).toBe(first.prompt_cache_key);
            expect(coordination.resolvePromptCacheKey).toHaveBeenCalledTimes(3);
        } finally {
            firstService.stopCacheCleanup();
            secondService.stopCacheCleanup();
            thirdService.stopCacheCleanup();
        }
    });

    test('shares identical sessionless templates and separates changed instructions, tools, or prefixes', async () => {
        const shared = new Map();
        getProviderPoolManager.mockReturnValue({
            coordination: {
                resolvePromptCacheKey: jest.fn(async scope => {
                    if (!shared.has(scope)) shared.set(scope, `shared-${shared.size + 1}`);
                    return shared.get(scope);
                })
            }
        });
        const firstService = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a', potluckApiKey: 'maki-a' });
        const secondService = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'provider-a', potluckApiKey: 'maki-a' });
        const base = {
            instructions: 'stable instructions',
            tools: [{ type: 'function', name: 'lookup' }],
            input: [{ role: 'user', content: 'stable request prefix' }]
        };

        try {
            const first = await firstService.prepareRequestBody('gpt-5.5', base, true);
            const second = await secondService.prepareRequestBody('gpt-5.5', base, true);
            const changedInstructions = await secondService.prepareRequestBody('gpt-5.5', { ...base, instructions: 'changed' }, true);
            const changedTools = await secondService.prepareRequestBody('gpt-5.5', { ...base, tools: [{ type: 'function', name: 'other' }] }, true);
            const changedPrefix = await secondService.prepareRequestBody('gpt-5.5', { ...base, input: [{ role: 'user', content: 'different prefix' }] }, true);

            expect(second.prompt_cache_key).toBe(first.prompt_cache_key);
            expect(changedInstructions.prompt_cache_key).not.toBe(first.prompt_cache_key);
            expect(changedTools.prompt_cache_key).not.toBe(first.prompt_cache_key);
            expect(changedPrefix.prompt_cache_key).not.toBe(first.prompt_cache_key);
        } finally {
            firstService.stopCacheCleanup();
            secondService.stopCacheCleanup();
        }
    });

    test('falls back locally when shared cache coordination is unavailable', async () => {
        getProviderPoolManager.mockReturnValue({
            coordination: { resolvePromptCacheKey: jest.fn(async () => { throw new Error('redis unavailable'); }) }
        });
        const service = new CodexApiService({
            MODEL_PROVIDER: 'openai-codex-oauth',
            uuid: 'provider-a',
            _monitorRequestId: 'request-degraded'
        });

        try {
            const body = await requestContext.run({ requestId: 'request-degraded' }, () => service.prepareRequestBody('gpt-5.5', {
                input: [{ role: 'user', content: 'fallback request' }],
                client_metadata: { session_id: 'session-fallback' }
            }, true));
            const executeHook = getPluginManager.mock.results.at(-1).value.executeHook;

            expect(body.prompt_cache_key).toBeTruthy();
            expect(executeHook).toHaveBeenCalledWith('onUpstreamRequestPrepared', expect.objectContaining({
                cacheKeySource: 'local_fallback',
                cacheCoordinationStatus: 'degraded'
            }));
        } finally {
            service.stopCacheCleanup();
        }
    });

    test('interleaved calls on one adapter associate prepared content with the calling request and Key hash', async () => {
        const service = new CodexApiService({ uuid: 'provider-a', _monitorRequestId: 'stale', potluckApiKey: 'stale' });
        const executeHook = jest.fn();
        getPluginManager.mockReturnValue({ executeHook });
        let release;
        const wait = new Promise(resolve => { release = resolve; });
        const prepare = (id, barrier) => requestContext.run({ requestId: id, captureKeyHash: `hash-${id}` }, async () => {
            await barrier;
            const input = [{ role: 'user', content: id }];
            const body = await service.prepareRequestBody('gpt-5.5', { input }, true);
            expect(executeHook).toHaveBeenCalledWith('onUpstreamRequestPrepared', expect.objectContaining({
                requestId: id, captureKeyHash: `hash-${id}`, originalRequestBody: { input }, upstreamRequestBody: body
            }));
        });
        try {
            const first = prepare('first', wait);
            await prepare('second');
            release();
            await first;
            expect(executeHook.mock.calls.map(([,ctx]) => ctx.potluckApiKey)).not.toContain('stale');
        } finally { release(); service.stopCacheCleanup(); }
    });
});
