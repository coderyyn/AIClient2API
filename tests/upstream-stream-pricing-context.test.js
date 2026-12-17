import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import axios from 'axios';

jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(config => config), isTLSSidecarEnabledForProvider: jest.fn(() => false),
    getProxyConfigForProvider: jest.fn(() => null), getRequiredProxyConfigForProvider: jest.fn(() => null)
}));
const mockRoute = jest.fn();
jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null), getApiServiceWithFallback: (...args) => mockRoute(...args)
}));
const mockHook = jest.fn();
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: (...args) => mockHook(...args) }) }));
jest.mock('../src/plugins/api-potluck/key-manager.js', () => ({
    ...jest.requireActual('../src/plugins/api-potluck/key-manager.js'), incrementUsage: jest.fn()
}));

import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { ENDPOINT_TYPE, handleContentGenerationRequest } from '../src/utils/common.js';
import { flushSystemPromptPersistence } from '../src/utils/provider-strategy.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import requestContext from '../src/utils/context.js';
import potluckPlugin from '../src/plugins/api-potluck/index.js';
import auditPlugin from '../src/plugins/request-audit/index.js';
import { incrementUsage } from '../src/plugins/api-potluck/key-manager.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
import '../src/converters/register-converters.js';
afterAll(flushSystemPromptPersistence);

const codex = 'openai-codex-oauth';
const usage = { promptTokens: 10, completionTokens: 10, totalTokens: 20, cachedTokens: 2, reasoningTokens: 3 };
const remaps = {
    'from-63': { request: 'gpt-6.3-astra', target: 'gpt-5.6-sol' },
    'from-63-fast': { request: 'gpt-6.3-astra-fast', target: 'gpt-5.6-sol', tier: 'default' },
    'from-63-fast-to-62': { request: 'gpt-6.3-astra-fast', target: 'gpt-6.2-sol', tier: 'priority', bill: 'gpt-6.2-sol-fast' },
    'into-63': { request: 'gpt-6-astra', target: 'gpt-6.3-astra' },
    'into-63-fast': { request: 'gpt-6-astra-fast', target: 'gpt-6.3-astra', tier: 'priority', bill: 'gpt-6.3-astra-fast' },
    'into-63-default-echo': { request: 'gpt-6-astra-fast', target: 'gpt-6.3-astra', tier: 'default', bill: 'gpt-6.3-astra-fast' },
    'into-63-priority-echo': { request: 'gpt-6-astra', target: 'gpt-6.3-astra', tier: 'priority' },
    'key-to-oauth': { request: 'gpt-6.3-astra', target: 'gpt-6.3-astra', tier: 'default', bill: 'gpt-6.3-astra-fast' },
};

test.each(['local', 'runtime'].flatMap(mode => [
    ...['override', 'remap', 'gemini-codex-fallback', 'all-failed'].map(scenario => [mode, scenario, true]),
    ...Object.keys(remaps).flatMap(scenario => [false, true].map(stream => [mode, scenario, stream])),
]))('%s %s stream=%s preserves pricing through real content and Codex handlers', async (mode, scenario, stream) => {
    const requestId = `pricing-${mode}-${scenario}-${stream}`;
    const mapping = remaps[scenario];
    const requestedModel = mapping?.request || 'gpt-6-astra';
    const outboundModel = mapping?.target || (scenario === 'remap' ? 'gpt-5.6-sol' : 'gpt-6-luna');
    const mixed = scenario === 'key-to-oauth';
    const fallback = scenario === 'gemini-codex-fallback' || mixed;
    const failed = scenario === 'all-failed';
    const expectedBillingModel = mapping?.bill || outboundModel;
    const baselinePricingModel = failed ? requestedModel : expectedBillingModel;
    const service = new CodexApiService({ MODEL_PROVIDER: codex, uuid: 'pricing-codex',
        ...(scenario === 'remap' || mapping ? { codexModelRemap: { [requestedModel.replace(/-fast$/, '')]: outboundModel } }
            : { codexGpt6OverrideEnabled: true, codexGpt6OverrideModel: outboundModel }) });
    Object.assign(service, { isInitialized: true, accessToken: 'synthetic-test-token', accountId: 'synthetic-account',
        expiresAt: new Date(Date.now() + 3600000) });
    const events = [
        { type: 'response.output_text.delta', delta: 'synthetic output', output_index: 0, content_index: 0 },
        { type: failed ? 'response.incomplete' : 'response.completed', response: {
            id: 'synthetic-response', status: failed ? 'incomplete' : 'completed', model: outboundModel,
            ...(mapping?.tier ? { service_tier: mapping.tier } : {}),
            usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20,
                input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
            ...(failed ? { incomplete_details: { reason: 'max_output_tokens' } } : {})
        } }
    ];
    axios.request.mockReset();
    axios.request.mockResolvedValue({ status: 200, data: stream ? Readable.from((async function* () {
        for (const event of events) yield `data: ${JSON.stringify(event)}\n\n`;
        if (failed) throw Object.assign(new Error('synthetic connection reset'), { code: 'ECONNRESET' });
    })()) : events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') });
    incrementUsage.mockClear();
    mockHook.mockClear();
    mockRoute.mockReset();
    const published = [];
    const bridge = new RuntimeHookBridge({ send: event => published.push(event) });
    const store = { append: jest.fn(), cleanup: jest.fn() };
    await auditPlugin.init({ REQUEST_AUDIT_ENABLED: true, REQUEST_AUDIT_ANALYZER_ENABLED: false, _requestAuditStore: store });
    mockHook.mockImplementation(async (name, context) => {
        if (mode === 'runtime') await bridge.handle(name, context);
        else for (const plugin of [potluckPlugin, auditPlugin]) await plugin.hooks[name]?.(context);
    });
    const config = { MODEL_PROVIDER: codex, _monitorRequestId: requestId, _requestAuditLifecycle: true,
        potluckApiKey: 'synthetic-fixture-key', PROMPT_LOG_MODE: 'none', CREDENTIAL_SWITCH_MAX_RETRIES: 0,
        codexEmail: 'pricing@example.invalid' };
    const path = '/openai-codex-oauth/v1/responses';
    if (mixed) {
        const reject = () => { throw Object.assign(new Error('local RPM'), {
            origin: 'local_provider_rpm', code: 'PROVIDER_RPM_LIMIT_EXCEEDED'
        }); };
        mockRoute.mockResolvedValueOnce({ service: { generateContent: reject, async *generateContentStream() { reject(); } },
            actualProviderType: 'openaiResponses-custom', actualModel: requestedModel, uuid: 'pricing-key' });
        mockRoute.mockImplementationOnce(async config => {
            config._codexRouteResult = { selectedProviderUuid: 'pricing-codex', actualProviderType: codex,
                actualModel: requestedModel, accountEmail: 'pricing@example.invalid' };
            return { service, actualProviderType: codex, actualModel: requestedModel,
                uuid: 'pricing-codex', serviceConfig: { codexEmail: 'pricing@example.invalid' } };
        });
    } else if (fallback) {
        config.MODEL_PROVIDER = 'gemini-antigravity';
        config.CREDENTIAL_SWITCH_MAX_RETRIES = 1;
        mockRoute.mockResolvedValueOnce({ service: { async *generateContentStream() {
            throw Object.assign(new Error('synthetic Gemini credential failure'), {
                shouldSwitchCredential: true, skipErrorCount: true, isGeminiMalformedFunctionCall: true
            });
        } }, actualProviderType: 'gemini-antigravity', actualModel: requestedModel, uuid: 'pricing-gemini' });
        mockRoute.mockResolvedValueOnce({ service, actualProviderType: codex, actualModel: requestedModel,
            uuid: 'pricing-codex', serviceConfig: { codexEmail: 'pricing@example.invalid' } });
    }
    const req = Object.assign(new EventEmitter(), { headers: {}, resume() {}, destroy() {} });
    const res = Object.assign(new EventEmitter(), { headersSent: false, writableEnded: false,
        body: '', writeHead() { this.headersSent = true; }, setHeader() {},
        write(chunk) { this.body += String(chunk); return true; }, end() { this.writableEnded = true; } });
    const audit = {};
    const pool = fallback ? { releaseSlot: jest.fn(), markProviderHealthy: jest.fn(), markProviderUnhealthy: jest.fn() } : null;
    try {
        queueMicrotask(() => {
            req.emit('data', Buffer.from(JSON.stringify({ model: requestedModel, stream, input: [],
                ...(mixed ? { service_tier: 'priority', tools: [] } : {}) })));
            req.emit('end');
        });
        const context = { requestAudit: audit };
        if (mixed) context.gptMixedState = { selection: { model: requestedModel } };
        await requestContext.run(context, () => handleContentGenerationRequest(req, res,
            fallback ? null : service, ENDPOINT_TYPE.OPENAI_RESPONSES, config, null, pool, 'pricing-codex', path));
        const generated = mockHook.mock.calls.find(([name]) => name === 'onContentGenerated')?.[1];
        expect(generated).toBeDefined();
        // This assertion executes common.js's baseline pricing decision before consumer metadata is applied.
        expect(generated.usagePricingModel).toBe(baselinePricingModel);
        expect(axios.request).toHaveBeenCalledTimes(1);
        expect(axios.request.mock.calls[0][0].data.model).toBe(outboundModel);
        expect(audit.attempts.at(-1).status).toBe(failed ? 'error' : 'success');
        // The real request completion hook has no model/usagePricingModel fields.
        await mockHook('onRequestCompleted', { ...config, requestId, requestAttempts: audit.attempts,
            originalRequestBody: { model: requestedModel }, response: { httpStatus: failed ? 502 : 200, completed: true } });
        if (mode === 'runtime') {
            expect(published).toHaveLength(2);
            for (const event of published) {
                expect(event.args[0].usagePricingModel).toBe(baselinePricingModel);
                expect(event.args[0].model).toBe(generated.model);
                expect(event.args[0]._runtimeUsage.total_tokens).toBe(20);
            }
            for (const event of JSON.parse(JSON.stringify(published))) {
                for (const plugin of [potluckPlugin, auditPlugin]) await plugin.hooks[event.hookName]?.(event.args[0]);
            }
        }
        expect(incrementUsage).toHaveBeenCalledTimes(1);
        expect(incrementUsage.mock.calls[0].slice(1, 4)).toEqual([codex, baselinePricingModel, usage]);
        expect(incrementUsage.mock.calls[0][5].providerUuid).toBe('pricing-codex');
        expect(store.append).toHaveBeenCalledTimes(1);
        const record = store.append.mock.calls[0][0];
        expect(record.usage).toMatchObject(usage);
        expect(record.request.toProvider).toBe(codex);
        expect(record.account.accountEmail).toBe('pricing@example.invalid');
        expect(record.request.model).toBe(generated.model);
        // Audit has its own existing override pricing rule, including incomplete responses.
        expect(record.request.billingModel).toBe(expectedBillingModel);
        if (scenario.endsWith('-echo')) {
            const fast = requestedModel.endsWith('-fast');
            expect(axios.request.mock.calls[0][0].data.service_tier).toBe(fast ? 'priority' : undefined);
            expect(record.attempts.at(-1).upstreamServiceTier).toBe(mapping.tier);
            expect(record.cost.priceMultiplier).toBe(fast ? 2 : 1);
        }
        expect(record.cost.usd).toBeCloseTo(estimateUsageCost(usage, expectedBillingModel).usd, 12);
        if (fallback) expect(mockRoute).toHaveBeenCalledTimes(2);
    } finally {
        service.stopCacheCleanup();
        await auditPlugin.destroy();
    }
});
