import axios from 'axios';
import { Readable } from 'node:stream';
import crypto from 'node:crypto';
import requestContext from '../src/utils/context.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY, resolveCodexFingerprintIds } from '../src/providers/openai/codex-fingerprint.js';

jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

test.each(['0.169.0', '0.175.0'])('fixed %s unifies downstream identities and management/usage/catalog headers', async version => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', identityVersion: version,
        CODEX_CLOAKING_ENABLED: false, session: 'off' });
    service.isInitialized = true;
    service.accessToken = 'synthetic';
    try {
        let installation;
        for (const client of ['codex_cli_rs', 'codex-tui', 'generic']) {
            const body = { input: [], prompt_cache_key: 'synthetic-session', client_metadata: { 'x-codex-installation-id': client },
                [CODEX_FINGERPRINT_CONTEXT_KEY]: { inboundCodexHeaders: { 'user-agent': `${client}/0.150.0 (synthetic)`,
                    originator: client, version: '0.150.0', 'x-codex-installation-id': client,
                    'x-codex-turn-metadata': JSON.stringify({ installation_id: client }) } } };
            const state = service.resolveFingerprintState(body);
            const prepared = await service.prepareRequestBody('gpt-6-sol', body, true, state.ids);
            const headers = service.buildHeaders(prepared.prompt_cache_key, true, state, prepared.model);
            installation ||= prepared.client_metadata['x-codex-installation-id'];
            expect(installation).toMatch(/^[\da-f-]{14}4[\da-f-]{21}$/);
            expect(prepared.client_metadata['x-codex-installation-id']).toBe(installation);
            expect(JSON.parse(headers['x-codex-turn-metadata']).installation_id).toBe(installation);
            expect(headers.originator).toBe('codex-tui');
            expect(headers.version).toBe(version);
            expect(headers['user-agent']).toContain(`codex-tui/${version}`);
            expect(headers['x-codex-installation-id']).toBe(version === '0.175.0' ? installation : undefined);
            expect(headers['x-codex-exclude-stream-fields']).toBe(version === '0.175.0' ? 'delta.sequence_number,reasoning.added.encrypted_content' : undefined);
        }
        for (const headers of [service.buildUsageHeaders(), service.buildManagementHeaders()]) {
            expect(headers.originator).toBe('codex-tui');
            expect(headers.version).toBe(version);
            expect(headers['user-agent']).toContain(`codex-tui/${version}`);
            expect(headers['sec-fetch-site']).toBeUndefined();
        }
        axios.request.mockResolvedValueOnce({ data: { models: [] } });
        await service.getCodex62UltrafastModels();
        const request = axios.request.mock.calls.at(-1)[0];
        expect(request.params.client_version).toBe(version);
        expect(request.headers.version).toBe(version);
        expect(request.headers['user-agent']).toContain(`codex-tui/${version}`);
    } finally { service.stopCacheCleanup(); }
});

test.each(['0.169.0', '0.175.0'].flatMap(version => ['codex-tui', 'codex_exec', 'codex_cli_rs'].map(originator => [version, originator])))(
    'fixed %s originator=%s carries one account identity across all five outbound paths and native image streaming', async (version, originator) => {
    axios.request.mockReset();
    const identities = [];
    const installations = [];
    for (const client of ['codex_cli_rs', 'codex-tui', 'generic-image-client']) {
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', identityVersion: version,
            CODEX_ORIGINATOR: originator, CODEX_CLOAKING_ENABLED: false, CODEX_USER_AGENT: `${client}/synthetic`, CODEX_BETA_FEATURES: 'synthetic-client-feature' });
        service.isInitialized = true;
        service.accessToken = 'synthetic';
        const context = { inboundCodexHeaders: { originator: client, version: '0.150.0', 'user-agent': `${client}/0.150.0 (synthetic)`,
            'x-codex-installation-id': client, 'x-codex-turn-metadata': JSON.stringify({ installation_id: client }) } };
        const body = () => ({ input: 'synthetic', client_metadata: { 'x-codex-installation-id': client,
            'x-codex-turn-metadata': JSON.stringify({ installation_id: client }) }, [CODEX_FINGERPRINT_CONTEXT_KEY]: context });
        const before = axios.request.mock.calls.length;
        const completed = `data: ${JSON.stringify({ type: 'response.completed', response: { output: [] } })}\n\n`;
        try {
            axios.request.mockResolvedValueOnce({ status: 200, data: completed });
            await service.generateContent('gpt-6.2-sol', body());
            axios.request.mockResolvedValueOnce({ status: 200, data: { data: [{ b64_json: 'AA==' }] } });
            await service.generateContent('gpt-image-2.6', body());
            axios.request.mockResolvedValueOnce({ status: 200, data: Readable.from(['data: {"type":"image_generation.completed","b64_json":"AA=="}\n\n']) });
            for await (const _event of service.generateContentStream('gpt-image-2.6', body())) { /* consume */ }
            axios.request.mockResolvedValue({ status: 200, data: {} });
            await service.getUsageLimits();
            axios.request.mockResolvedValueOnce({ status: 200, data: { models: [] } });
            await service.getCodex62UltrafastModels();
            await service.requestCodexUsageJson('https://management.example.invalid/synthetic', service.buildManagementHeaders());
            const requests = axios.request.mock.calls.slice(before).map(([request]) => request);
            expect(requests.some(request => request.url.endsWith('/responses'))).toBe(true);
            expect(requests.some(request => request.url.endsWith('/images/generations'))).toBe(true);
            expect(requests.some(request => request.url.endsWith('/wham/usage'))).toBe(true);
            expect(requests.some(request => request.url.endsWith('/models'))).toBe(true);
            for (const request of requests) identities.push([request.headers.originator, request.headers.version, request.headers['user-agent'], request.headers['x-codex-beta-features'] || null]);
            for (const request of requests.filter(request => request.method === 'post')) {
                installations.push(request.data.client_metadata['x-codex-installation-id']);
                expect(request.headers['x-codex-installation-id']).toBe(version === '0.175.0' ? installations.at(-1) : undefined);
                if (request.headers['x-codex-turn-metadata']) expect(JSON.parse(request.headers['x-codex-turn-metadata']).installation_id).toBe(installations.at(-1));
            }
        } finally { service.stopCacheCleanup(); }
    }
    expect(new Set(identities.map(value => JSON.stringify(value))).size).toBe(1);
    expect(identities[0]).toEqual([originator, version, expect.stringMatching(new RegExp(`^${originator}/${version.replaceAll('.', '\\.')} `)), null]);
    expect(new Set(installations).size).toBe(1);
});

test('mapped sessions isolate downstream business keys and preserve parent/child turn mapping', () => {
    const args = { providerConfig: { MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', session: 'mapped', identity: 'fixed', identityVersion: '0.175.0' },
        originalClientSessionId: 'shared-session', originalTurnId: 'parent', businessKeyHash: 'key-a' };
    const parent = resolveCodexFingerprintIds(args);
    const child = resolveCodexFingerprintIds({ ...args, originalTurnId: 'child', originalRootTurnId: 'parent' });
    const other = resolveCodexFingerprintIds({ ...args, businessKeyHash: 'key-b' });
    const otherSession = resolveCodexFingerprintIds({ ...args, originalClientSessionId: 'other-session' });
    expect(parent.installationId).toBe(other.installationId);
    expect(parent.sessionId).not.toBe(other.sessionId);
    expect(parent.turnId).not.toBe(otherSession.turnId);
    expect(parent.turnId).toBe(child.rootTurnId);
    expect(child.threadId).toBe(parent.threadId);
    expect(parent.sessionId).toMatch(/^[\da-f-]{14}7[\da-f-]{21}$/);
});

test.each(['namespace', 'encrypted_function_args'])('fixed strict preserves tool extensions and removes only an explicitly rejected %s once', async field => {
    axios.request.mockReset();
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', retryPolicy: 'strict' });
    service.isInitialized = true;
    const sent = [];
    axios.request.mockImplementationOnce(request => {
        sent.push(structuredClone(request.data));
        throw Object.assign(new Error('synthetic unsupported parameter'), { response: { status: 400,
            data: { error: { code: 'unknown_parameter', param: `input[0].${field}`, message: 'synthetic unsupported parameter' } } } });
    }).mockImplementationOnce(request => {
        sent.push(structuredClone(request.data));
        return { status: 200, data: 'data: {"type":"response.completed","response":{"output":[]}}\n\n' };
    });
    try {
        await service.generateContent('gpt-6-sol', { instructions: 'synthetic instruction', input: [{
            type: 'function_call', call_id: 'synthetic-call', name: 'synthetic', arguments: '{}', namespace: 'synthetic', encrypted_function_args: []
        }] });
        expect(sent).toHaveLength(2);
        expect(sent[0].input[0]).toHaveProperty(field);
        expect(sent[1].input[0]).not.toHaveProperty(field);
        expect(sent[1].input[0]).toHaveProperty(field === 'namespace' ? 'encrypted_function_args' : 'namespace');
        expect(sent[1].instructions).toBe('synthetic instruction');
    } finally { service.stopCacheCleanup(); }
});

test('one request and its shallow retry copies retain the captured account policy across a hot change', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', identityVersion: '0.175.0' });
    const request = { input: [], prompt_cache_key: 'synthetic', [CODEX_FINGERPRINT_CONTEXT_KEY]: {} };
    try {
        const original = service.resolveFingerprintState(request);
        service.config.identityVersion = '0.169.0';
        service.config.codexModelRemap = { 'gpt-6-sol': 'gpt-6-luna' };
        const retry = { ...request };
        expect(service.resolveFingerprintState(retry)).toBe(original);
        const body = await service.prepareRequestBody('gpt-6-sol', retry, true, original.ids);
        expect(body.model).toBe('gpt-6-sol');
        expect(service.buildHeaders(body.prompt_cache_key, true, original).version).toBe('0.175.0');
        const next = service.resolveFingerprintState({ input: [], prompt_cache_key: 'next' });
        expect(next.policy.identityVersion).toBe('0.169.0');
        expect((await service.prepareRequestBody('gpt-6-sol', { input: [], prompt_cache_key: 'new-request' }, true)).model).toBe('gpt-6-luna');
    } finally { service.stopCacheCleanup(); }
});

test.each([undefined, 'legacy'])('normalized legacy outbound snapshot uses stable default (identity=%s)', async identity => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1796558400000);
    const random = jest.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', ...(identity ? { identity } : {}) });
    service.accessToken = 'synthetic';
    try {
        const request = { input: [], prompt_cache_key: 'synthetic-cache' };
        const state = service.resolveFingerprintState(request);
        const body = await service.prepareRequestBody('gpt-6-sol', request, true, state.ids);
        const headers = service.buildHeaders(body.prompt_cache_key, true, state, body.model);
        expect(JSON.parse(JSON.stringify(body))).toEqual({ input: [], model: 'gpt-6-sol', prompt_cache_key: 'synthetic-cache',
            tool_choice: 'auto', store: false,
            include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium', summary: 'auto' }, stream: true, instructions: '' });
        expect(JSON.parse(JSON.stringify(headers))).toEqual({ authorization: 'Bearer synthetic', 'chatgpt-account-id': null, 'content-type': 'application/json',
            'user-agent': 'codex-tui/0.177.3 (Windows 10.0.26100; x86_64) WindowsTerminal (codex-tui; 0.177.3)', originator: 'codex-tui', version: '0.177.3',
            'x-codex-beta-features': 'remote_compaction_v2', 'x-codex-routing-hint': 'model=gpt-6-sol', 'session-id': 'synthetic-cache', accept: 'text/event-stream' });
    } finally { service.stopCacheCleanup(); clock.mockRestore(); random.mockRestore(); }
});

test.each(['off', 'session'])('legacy native images retain their original header behavior (old fingerprint=%s)', async mode => {
    axios.request.mockReset();
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', codexFingerprintMode: mode, CODEX_CLOAKING_ENABLED: false });
    service.isInitialized = true;
    axios.request.mockResolvedValue({ status: 200, data: { data: [{ b64_json: 'AA==' }] } });
    try {
        const baselineHeaders = service.buildHeaders(undefined, false);
        await service.generateContent('gpt-image-2.6', { input: 'synthetic', [CODEX_FINGERPRINT_CONTEXT_KEY]: {
            originalClientSessionId: 'synthetic-session', inboundCodexHeaders: { 'user-agent': 'codex_cli_rs/0.169.0 (synthetic)',
                originator: 'codex_cli_rs', version: '0.169.0', 'session-id': 'synthetic-session' }
        } });
        expect(axios.request.mock.calls[0][0].headers).toEqual(baselineHeaders);
        expect(axios.request.mock.calls[0][0].data).not.toHaveProperty('client_metadata');
    } finally { service.stopCacheCleanup(); }
});

test.each(['legacy','strict'].flatMap(policy=>[400, 429].flatMap(status => [false, true].map(stream => [policy,status,stream]))))(
    '%s sharing HTTP %s (stream=%s) retains the full reset and sends once', async (policy,status,stream) => {
        axios.request.mockReset();
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', retryPolicy: policy, CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS:0 });
        service.isInitialized = true;
        const payload = { error: { code: 'subscription_sharing_usage_limit_exceeded', resets_in_seconds: 7200 } };
        axios.request.mockRejectedValue(Object.assign(new Error('synthetic quota'), { response: {
            status, data: stream ? Readable.from([JSON.stringify(payload)]) : payload
        } }));
        try {
            const run = async () => {
                if (!stream) return service.generateContent('gpt-6-sol', { input: [] });
                for await (const _event of service.generateContentStream('gpt-6-sol', { input: [] })) { /* consume */ }
            };
            await expect(run()).rejects.toMatchObject({ response: { status: 429 }, retryAfterMs: 7200000, shouldSwitchCredential: true });
            expect(axios.request).toHaveBeenCalledTimes(1);
        } finally { service.stopCacheCleanup(); }
    }
);

test('strict same-account overload attempts obey the total outbound cap', async () => {
    axios.request.mockReset();
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', retryPolicy: 'strict', CODEX_OVERLOAD_RETRY_DELAY_MS: 0 });
    service.isInitialized = true;
    axios.request.mockResolvedValue({ status: 200, data: 'data: {"type":"response.failed","response":{"error":{"code":"server_is_overloaded","type":"service_unavailable_error"}}}\n\n' });
    try {
        await requestContext.run({ upstreamAttempts: 2 }, async () => {
            await expect(service.generateContent('gpt-6-sol', { input: [] })).rejects.toMatchObject({ code: 'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED', skipRetry: true });
            expect(requestContext.get('upstreamAttempts')).toBe(3);
        });
        expect(axios.request).toHaveBeenCalledTimes(1);
    } finally { service.stopCacheCleanup(); }
});

test.each(['legacy','strict'].flatMap(policy=>['error', 'response.failed'].flatMap(type => [false, true].map(stream => [policy,type,stream]))))(
    '%s sharing quota in SSE %s (stream=%s) becomes account 429 without same-account replay', async (policy,type,stream) => {
        axios.request.mockReset();
        const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', retryPolicy: policy, CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS:0 });
        service.isInitialized = true;
        const error = { code: 'subscription_sharing_usage_limit_exceeded', resets_in_seconds: 7200, message: 'synthetic quota' };
        const event = type === 'error' ? { type, error } : { type, response: { error } };
        const payload = `data: ${JSON.stringify(event)}\n\n`;
        axios.request.mockResolvedValue({ status: 200, data: stream ? Readable.from([payload]) : payload });
        try {
            const result = async () => {
                if (!stream) return service.generateContent('gpt-6-sol', { input: [] });
                for await (const _event of service.generateContentStream('gpt-6-sol', { input: [] })) { /* consume */ }
            };
            await expect(result()).rejects.toMatchObject({ response: { status: 429 }, shouldSwitchCredential: true, retryAfterMs: 7200000, codexErrorClass: 'quota_exhausted' });
            expect(axios.request).toHaveBeenCalledTimes(1);
        } finally { service.stopCacheCleanup(); }
    }
);
