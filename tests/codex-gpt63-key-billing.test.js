import http from 'node:http';
import { once, EventEmitter } from 'node:events';
import { OpenAIApiService } from '../src/providers/openai/openai-core.js';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.js';
import { handleUnaryRequest, handleStreamRequest } from '../src/utils/common.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import requestContext from '../src/utils/context.js';

const mockHooks = [];
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: async (name, args) => mockHooks.push([name, args]) }) }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config, configureAxiosProxy: config => config,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));

const model = 'gpt-6.3-astra';
const cases = ['chat', 'responses'].flatMap(protocol => [false, true].flatMap(stream =>
    [undefined, 'default', 'fast', 'priority'].map(tier => [protocol, stream, tier])));
test.each(cases)('generic %s stream=%s responseTier=%s uses actual tier or the sent Fast alias', async (protocol, stream, tier) => {
    mockHooks.length = 0;
    let sent;
    const server = http.createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        sent = JSON.parse(raw);
        const tierField = tier ? { service_tier: tier } : {};
        const usage = { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 };
        if (protocol === 'responses') {
            const response = { id: 'resp_synthetic', object: 'response', model, status: 'completed', ...tierField, usage,
                output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic' }] }] };
            if (stream) { res.setHeader('content-type', 'text/event-stream'); res.end(`data: ${JSON.stringify({ type: 'response.completed', response })}\n\n`); }
            else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(response)); }
        } else {
            const response = { id: 'chat_synthetic', object: stream ? 'chat.completion.chunk' : 'chat.completion', model, ...tierField,
                choices: [{ index: 0, ...(stream ? { delta: { content: 'synthetic' } } : { message: { role: 'assistant', content: 'synthetic' } }), finish_reason: 'stop' }],
                usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 } };
            if (stream) {
                res.setHeader('content-type', 'text/event-stream');
                res.end(`data: ${JSON.stringify(response)}\n\ndata: ${JSON.stringify({ ...response, service_tier: undefined, choices: [] })}\n\ndata: [DONE]\n\n`);
            } else { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(response)); }
        }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const type = protocol === 'chat' ? 'openai-custom' : 'openaiResponses-custom';
    const Service = protocol === 'chat' ? OpenAIApiService : OpenAIResponsesApiService;
    const service = new Service({ MODEL_PROVIDER: type, OPENAI_API_KEY: 'synthetic', OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}` });
    const body = { model: `${model}-fast`, messages: [{ role: 'user', content: 'synthetic' }], input: 'synthetic' };
    const res = new EventEmitter();
    res.setHeader = jest.fn(); res.writeHead = () => { res.headersSent = true; }; res.write = () => true;
    res.end = () => { res.writableEnded = true; };
    try {
        await requestContext.run({}, async () => {
            const handle = stream ? handleStreamRequest : handleUnaryRequest;
            await handle(res, service, `${model}-fast`, body, type, type, 'none', null, null, 'synthetic', null,
                { CONFIG: { _monitorRequestId: 'synthetic-generic', REQUEST_MAX_RETRIES: 0 } });
            expect(sent).toMatchObject({ model, service_tier: 'priority' });
            expect(getRequestAttempts(body).at(-1)).toMatchObject({ status: 'success', outboundModel: model, serviceTier: tier || 'priority' });
            const audit = buildRequestAuditEvent({ model: `${model}-fast`, processedRequestBody: body,
                usage: { promptTokens: 1000, totalTokens: 1000 }, response: { httpStatus: 200, completed: true } });
            expect(audit.request.billingModel).toBe(tier === 'default' ? model : `${model}-fast`);
            expect(audit.cost.usd).toBeCloseTo(tier === 'default' ? 0.008 : 0.016, 10);
            expect(mockHooks.filter(([name]) => name === (stream ? 'onStreamChunk' : 'onUnaryResponse')).at(-1)[1].model)
                .toBe(tier === 'default' ? model : `${model}-fast`);
        });
    } finally { server.close(); server.closeAllConnections(); await once(server, 'close'); }
});
