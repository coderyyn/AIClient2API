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
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { hashTemporaryRouteKey } from '../src/utils/temporary-key-model-routing.js';
import requestContext from '../src/utils/context.js';
import potluckPlugin from '../src/plugins/api-potluck/index.js';
import auditPlugin from '../src/plugins/request-audit/index.js';
import { incrementUsage } from '../src/plugins/api-potluck/key-manager.js';
import { estimateUsageCost } from '../src/plugins/api-potluck/cost-estimator.js';
import '../src/converters/register-converters.js';

const codex = 'openai-codex-oauth';
const usage = { promptTokens: 10, completionTokens: 10, totalTokens: 20, cachedTokens: 2, reasoningTokens: 3 };

test.each(['local', 'runtime'].flatMap(mode => ['override', 'remap', 'gemini-codex-fallback', 'all-failed']
    .map(scenario => [mode, scenario])))('%s %s preserves baseline pricing through real content and Codex handlers', async (mode, scenario) => {
    const requestId = `pricing-${mode}-${scenario}`;
    const requestedModel = 'gpt-6-astra';
    const outboundModel = scenario === 'remap' ? 'gpt-5.6-sol' : 'gpt-6-luna';
    const fallback = scenario === 'gemini-codex-fallback';
    const failed = scenario === 'all-failed';
    const baselinePricingModel = failed ? requestedModel : outboundModel;
    const service = new CodexApiService({ MODEL_PROVIDER: codex, uuid: 'pricing-codex',
        ...(scenario === 'remap' ? { codexModelRemap: { [requestedModel]: outboundModel } }
            : { codexGpt6OverrideEnabled: true, codexGpt6OverrideModel: outboundModel }) });
    Object.assign(service, { isInitialized: true, accessToken: 'synthetic-test-token', accountId: 'synthetic-account',
        expiresAt: new Date(Date.now() + 3600000) });
    const events = [
        { type: 'response.output_text.delta', delta: 'synthetic output', output_index: 0, content_index: 0 },
        { type: failed ? 'response.incomplete' : 'response.completed', response: {
            id: 'synthetic-response', status: failed ? 'incomplete' : 'completed', model: outboundModel,
            usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20,
                input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
            ...(failed ? { incomplete_details: { reason: 'max_output_tokens' } } : {})
        } }
    ];
    axios.request.mockReset();
    axios.request.mockResolvedValue({ status: 200, data: Readable.from((async function* () {
        for (const event of events) yield `data: ${JSON.stringify(event)}\n\n`;
        if (failed) throw Object.assign(new Error('synthetic connection reset'), { code: 'ECONNRESET' });
    })()) });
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
    if (fallback) {
        config.temporaryKeyModelRoutes = [{ id: 'pricing-fallback', enabled: true,
            keyHash: hashTemporaryRouteKey(config.potluckApiKey), paths: [path], modelFamilies: ['gpt-6'],
            targetProviderType: 'gemini-antigravity', targetModel: 'gemini-3-flash',
            fallbackModel: outboundModel, fallbackToOriginal: true, preserveResponseModel: true }];
        mockRoute.mockResolvedValueOnce({ service: { async *generateContentStream() { throw new Error('synthetic Gemini failure'); } },
            actualProviderType: 'gemini-antigravity', actualModel: 'gemini-3-flash', uuid: 'pricing-gemini' });
        mockRoute.mockResolvedValueOnce({ service, actualProviderType: codex, actualModel: outboundModel,
            uuid: 'pricing-codex', serviceConfig: { codexEmail: 'pricing@example.invalid' } });
    }
    const req = Object.assign(new EventEmitter(), { headers: {}, resume() {}, destroy() {} });
    const res = Object.assign(new EventEmitter(), { headersSent: false, writableEnded: false,
        body: '', writeHead() { this.headersSent = true; }, setHeader() {},
        write(chunk) { this.body += String(chunk); return true; }, end() { this.writableEnded = true; } });
    const audit = {};
    try {
        queueMicrotask(() => {
            req.emit('data', Buffer.from(JSON.stringify({ model: requestedModel, stream: true, input: [] })));
            req.emit('end');
        });
        await requestContext.run({ requestAudit: audit }, () => handleContentGenerationRequest(req, res,
            fallback ? null : service, ENDPOINT_TYPE.OPENAI_RESPONSES, config, null, null, 'pricing-codex', path));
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
        expect(record.request.billingModel).toBe(outboundModel);
        expect(record.cost.usd).toBeCloseTo(estimateUsageCost(usage, outboundModel).usd, 12);
        if (fallback) expect(mockRoute).toHaveBeenCalledTimes(2);
    } finally {
        service.stopCacheCleanup();
        await auditPlugin.destroy();
    }
});
