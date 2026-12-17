import http from 'node:http';
import { once } from 'node:events';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { EventEmitter } from 'node:events';
import requestContext from '../src/utils/context.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import { officialCredentialFingerprint, effectiveOfficialConfig } from '../src/services/openai-official-direct.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { handleUnaryRequest } from '../src/utils/common.js';

const mockHooks = [];
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({
    executeHook: async (name, data) => mockHooks.push([name, data])
}) }));

jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

const model = 'gpt-6.3-astra';
test('actual converters and OAuth/Key adapters emit verified bodies on loopback with zero rejected sends', async () => {
    const captured = [];
    let catalogHasModel = true;
    let catalogFailure = false;
    let responseTier;
    const server = http.createServer(async (req, res) => {
        let text = '';
        for await (const chunk of req) text += chunk;
        captured.push({ url: req.url, headers: req.headers, body: text ? JSON.parse(text) : null });
        if (req.method === 'GET') {
            if (catalogFailure) { res.statusCode = 503; res.end('{}'); return; }
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ models: catalogHasModel ? [{ slug: model, service_tiers: [{ id: 'priority' }] }] : [] }));
        } else {
            const response = { id: 'resp_synthetic', model, status: 'completed',
                ...(responseTier ? { service_tier: responseTier } : {}),
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic' }] }] };
            if (req.headers.accept === 'text/event-stream' || JSON.parse(text).stream) {
                res.setHeader('content-type', 'text/event-stream');
                res.end(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
            } else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(response)); }
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'synthetic',
        identity: 'fixed', identityVersion: '0.177.3' });
    service.baseUrl = base;
    service.isInitialized = true;
    service.accessToken = 'synthetic';
    service.accountId = 'synthetic';
    const key = new OpenAIResponsesApiService({ MODEL_PROVIDER: 'openaiResponses-custom', OPENAI_API_KEY: 'synthetic', OPENAI_BASE_URL: base });
    try {
        const converter = new CodexConverter();
        const image = { type: 'input_image', image_url: 'https://example.test/synthetic.png' };
        const audio = { type: 'input_audio', input_audio: { data: 'c3ludGhldGlj', format: 'wav' } };
        const responses = converter.toOpenAIResponsesToCodexRequest({ model: `${model}-fast`,
            input: [{ role: 'user', content: [image, audio] }], reasoning: { effort: 'ultra' },
            tools: [{ type: 'function', name: 'synthetic', parameters: { type: 'object', properties: {} } }] });
        await service.generateContent(model, responses);
        const sent = captured.at(-1);
        expect(sent.body).toMatchObject({ model, service_tier: 'priority', reasoning: { effort: 'xhigh' }, input: [{ content: [image, audio] }] });
        expect(sent.headers).toMatchObject({ version: '0.177.3', originator: 'codex-tui',
            'x-codex-exclude-stream-fields': 'delta.sequence_number,reasoning.added.encrypted_content' });
        expect(sent.headers['user-agent']).toContain('/0.177.3 ');
        expect(sent.headers['x-codex-installation-id']).toMatch(/^[\da-f-]{36}$/);
        const chat = converter.toOpenAIRequestToCodexRequest({ model, messages: [{ role: 'user', content: 'synthetic' }] });
        for await (const event of service.generateContentStream(model, chat)) expect(event.type).toBe('response.completed');
        expect(captured.at(-1).body.reasoning.effort).toBe('low');
        expect(captured.some(entry => entry.url.startsWith('/models'))).toBe(false);

        await service.getCodex62UltrafastModels();
        expect(captured.at(-1).url).toBe('/models?client_version=0.177.3');
        expect(captured.at(-1).headers.version).toBe('0.177.3');
        expect(service.supportsConfiguredModel(model)).toBe(true);
        catalogHasModel = false;
        service.codex62Catalog.expires = 0;
        await service.getCodex62UltrafastModels();
        expect(service.supportsConfiguredModel(model)).toBe(false);
        const before = captured.length;
        await expect(service.generateContent(model, {})).rejects.toMatchObject({ code: 'CODEX_ACCOUNT_MODEL_UNAVAILABLE' });
        await expect(service.generateContent(model, { service_tier: 'ultrafast' })).rejects.toMatchObject({ status: 400 });
        await expect(key.generateContent(model, { model, reasoning: { effort: 'disabled' } })).rejects.toMatchObject({ status: 400 });
        expect(captured).toHaveLength(before);
        catalogFailure = true;
        service.codex62Catalog.expires = 0;
        await service.getCodex62UltrafastModels();
        expect(service.supportsConfiguredModel(model)).toBe(true); // failed catalog is unknown

        await key.generateContent(model, { model: `${model}-fast`, input: 'synthetic', temperature: 0.5, logprobs: true });
        expect(captured.at(-1).body).toMatchObject({ model, service_tier: 'priority', reasoning: { effort: 'low' } });
        expect(captured.at(-1).body).not.toHaveProperty('temperature');
        expect(captured.at(-1).body).not.toHaveProperty('logprobs');
        const persistent = { experimental: { persistent: { deadline: '24h' } } };
        await key.generateContent(model, { model, input: 'synthetic', tools: [{ type: 'clock' }], reasoning: persistent });
        expect(captured.at(-1).body.reasoning).toEqual(persistent);

        const mixedConfig = { GPT_MIXED_ROUTING_ENABLED: true, potluckKeyData: { routingMode: 'pool' } };
        const live = { ...key.config, uuid: 'synthetic-key', supportedModels: [model, `${model}-fast`] };
        const mixedKey = new OpenAIResponsesApiService(live);
        const capturedBinding = { generation: null, fingerprint: officialCredentialFingerprint('openaiResponses-custom', effectiveOfficialConfig(mixedConfig, live)) };
        for (const requested of [model, `${model}-fast`]) {
            await requestContext.run({ gptMixedState: { config: mixedConfig, captured: capturedBinding, selection: { providerType: 'openaiResponses-custom', uuid: 'synthetic-key', model: requested },
                manager: { globalConfig: mixedConfig, _findProvider: () => ({ config: live }) } } }, async () => {
                const body = { model: requested, service_tier: 'priority', input: 'synthetic' };
                const res = new EventEmitter();
                res.writeHead = jest.fn(); res.setHeader = jest.fn(); res.end = () => { res.writableEnded = true; };
                await handleUnaryRequest(res, mixedKey, requested, body, 'openaiResponses-custom', 'openaiResponses-custom',
                    'none', null, null, 'synthetic-key', null, { CONFIG: { _monitorRequestId: 'synthetic-billing' } });
                expect(getRequestAttempts(body).at(-1)).toMatchObject({ status: 'success', outboundModel: model, serviceTier: 'priority' });
                expect(captured.at(-1).body).toMatchObject({ model, service_tier: 'priority' });
                expect(mockHooks.filter(([name]) => name === 'onUnaryResponse').at(-1)[1].model).toBe(`${model}-fast`);
                const audit = buildRequestAuditEvent({ model: requested, processedRequestBody: body,
                    usage: { promptTokens: 1000, completionTokens: 0, totalTokens: 1000 }, response: { httpStatus: 200, completed: true } });
                expect(audit.request.billingModel).toBe(`${model}-fast`);
                expect(audit.cost.usd).toBeCloseTo(0.016, 10);
                const long = buildRequestAuditEvent({ model: requested, processedRequestBody: body,
                    usage: { promptTokens: 300000, cachedTokens: 260000, completionTokens: 1000, totalTokens: 301000 } });
                expect(long.request.toProvider).toBe('openaiResponses-custom');
                expect(long.cost.usd).toBeCloseTo(1.816, 10);

                responseTier = 'default';
                const downgraded = { model: requested, service_tier: 'priority', input: 'synthetic' };
                await mixedKey.generateContent(requested, downgraded);
                expect(captured.at(-1).body.service_tier).toBe('priority');
                expect(getRequestAttempts(downgraded).at(-1).serviceTier).toBe('default');
                const downgradedAudit = buildRequestAuditEvent({ model: requested, processedRequestBody: downgraded,
                    usage: { promptTokens: 1000, totalTokens: 1000 }, response: { httpStatus: 200, completed: true } });
                expect(downgradedAudit.request.billingModel).toBe(model);
                expect(downgradedAudit.cost.usd).toBeCloseTo(0.008, 10);
                const streamed = { model: requested, service_tier: 'priority', input: 'synthetic' };
                for await (const event of mixedKey.generateContentStream(requested, streamed)) expect(event.type).toBe('response.completed');
                expect(getRequestAttempts(streamed).at(-1).serviceTier).toBe('default');
                responseTier = undefined;
            });
        }
        responseTier = 'default';
        service.codexCatalogEvidence = null;
        for (const stream of [false, true]) {
            const body = { model, input: 'synthetic', service_tier: 'priority' };
            if (stream) {
                for await (const event of service.generateContentStream(model, body)) {
                    expect(event.response.service_tier).toBe('default');
                }
            } else await service.generateContent(model, body);
            expect(captured.at(-1).body.service_tier).toBe('priority');
            expect(getRequestAttempts(body).at(-1).serviceTier).toBe('priority');
            const audit = buildRequestAuditEvent({ model, processedRequestBody: body,
                usage: { promptTokens: 300000, cachedTokens: 260000, completionTokens: 1000, totalTokens: 301000 } });
            expect(audit.request.toProvider).toBe('openai-codex-oauth');
            expect(audit.attempts.at(-1).upstreamServiceTier).toBe('default');
            expect(audit.request.billingModel).toBe(`${model}-fast`);
            expect(audit.cost.usd).toBeCloseTo(0.928, 10);
        }
        service.config.MODEL_PROVIDER = 'openai-codex-oauth-team';
        const teamBody = { model, input: 'synthetic', service_tier: 'priority' };
        await service.generateContent(model, teamBody);
        expect(getRequestAttempts(teamBody).at(-1)).toMatchObject({
            serviceTier: 'priority', upstreamServiceTier: 'default'
        });
    } finally {
        service.stopCacheCleanup();
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
    }
});
