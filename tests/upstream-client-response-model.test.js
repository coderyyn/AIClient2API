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

import requestContext from '../src/utils/context.js';




import '../src/converters/register-converters.js';
afterAll(flushSystemPromptPersistence);

const codex = 'openai-codex-oauth';
const cases = ['claude', 'gemini'].flatMap(protocol =>
    ['override', 'remap', 'snapshot'].flatMap(scenario =>
        (protocol === 'claude' ? [true, false] : [true]).map(stream => [protocol, scenario, stream])));

test.each(cases)('%s %s stream=%s keeps the requested client model', async (protocol, scenario, stream) => {
    const requestedModel = 'gpt-6-astra';
    const outboundModel = scenario === 'remap' ? 'gpt-6-sol' : 'gpt-6-luna';
    const returnedModel = scenario === 'snapshot' ? `${outboundModel}-2026-12-01` : outboundModel;
    const service = new CodexApiService({ MODEL_PROVIDER: codex, uuid: 'model-fixture',
        ...(scenario === 'remap' ? { codexModelRemap: { [requestedModel]: outboundModel } }
            : { codexGpt6OverrideEnabled: true, codexGpt6OverrideModel: outboundModel }) });
    Object.assign(service, { isInitialized: true, accessToken: 'synthetic-test-token', accountId: 'synthetic-account',
        expiresAt: new Date(Date.now() + 3600000) });
    const response = { id: 'synthetic', object: 'response', model: returnedModel, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic' }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    // Unary conversion fixture keeps the request model intact, as at d1df8878.
    // Responses unary conversion uses its normal request-model argument.
    if (!stream) jest.spyOn(service, 'generateContent').mockResolvedValue(response);
    const events = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_text.delta', delta: 'synthetic', output_index: 0, content_index: 0 },
        { type: 'response.completed', response }
    ];
    axios.request.mockReset();
    axios.request.mockImplementation(async () => ({ status: 200, data: stream ? Readable.from(events.map(event => `data: ${JSON.stringify(event)}\n\n`))
            : events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') }));
    mockHook.mockReset();
    mockRoute.mockReset();
    const req = Object.assign(new EventEmitter(), { headers: {}, resume() {}, destroy() {} });
    const res = Object.assign(new EventEmitter(), { body: '', headersSent: false, writableEnded: false,
        writeHead() { this.headersSent = true; }, setHeader() {},
        write(chunk) { this.body += String(chunk); return true; },
        end(chunk = '') { this.body += String(chunk); this.writableEnded = true; } });
    const claude = protocol === 'claude';
    const path = claude ? '/v1/messages' : `/v1beta/models/${requestedModel}:${stream ? 'streamGenerateContent' : 'generateContent'}`;
    req.url = path;
    const body = claude ? { model: requestedModel, stream, max_tokens: 100, messages: [{ role: 'user', content: 'synthetic' }] }
        : { contents: [{ role: 'user', parts: [{ text: 'synthetic' }] }] };
    try {
        queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
        await requestContext.run({}, () => handleContentGenerationRequest(req, res, service,
            claude ? ENDPOINT_TYPE.CLAUDE_MESSAGE : ENDPOINT_TYPE.GEMINI_CONTENT,
            { MODEL_PROVIDER: stream ? codex : 'openaiResponses-custom', PROMPT_LOG_MODE: 'none', CREDENTIAL_SWITCH_MAX_RETRIES: 0 },
            null, null, 'model-fixture', path));
        if (stream) {
            expect(axios.request).toHaveBeenCalledTimes(1);
            expect(axios.request.mock.calls[0][0].data.model).toBe(outboundModel);
        } else {
            expect(service.generateContent).toHaveBeenCalledWith(requestedModel, expect.any(Object));
        }
        const payloads = stream ? res.body.split('\n').filter(line => line.startsWith('data: {'))
            .map(line => JSON.parse(line.slice(6))) : [JSON.parse(res.body)];
        const models = claude ? payloads.filter(value => !stream || value.type === 'message_start')
            .map(value => stream ? value.message.model : value.model)
            : payloads.map(value => value.modelVersion);
        expect(models.length).toBeGreaterThan(0);
        expect([...new Set(models)]).toEqual([requestedModel]);
    } finally {
        service.stopCacheCleanup();
    }
});
