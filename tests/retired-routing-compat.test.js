import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import requestContext from '../src/utils/context.js';

const mockRoute = jest.fn();
const mockHook = jest.fn();
jest.mock('../src/services/service-manager.js', () => ({ getApiServiceWithFallback: (...args) => mockRoute(...args) }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({ executeHook: (...args) => mockHook(...args) }) }));
import { ENDPOINT_TYPE, FETCH_SYSTEM_PROMPT_FILE, handleContentGenerationRequest } from '../src/utils/common.js';
import { flushSystemPromptPersistence } from '../src/utils/provider-strategy.js';
import '../src/converters/register-converters.js';

const codex = 'openai-codex-oauth';
const cases = ['gpt-5.4', 'gpt-5.3-codex-spark'].flatMap(model =>
    ['/v1/responses', '/v1/chat/completions', '/openai-codex-oauth/v1/responses'].flatMap(path =>
        ['matched-fixture-key', 'other-fixture-key'].flatMap(key =>
            ['2026-12-11T04:00:00Z', '2026-12-12T16:00:00Z'].flatMap(now =>
                [false, true].map(stream => [model, path, key, now, stream])))));

let originalPromptFile;
beforeAll(() => {
    originalPromptFile = fs.existsSync(FETCH_SYSTEM_PROMPT_FILE) ? fs.readFileSync(FETCH_SYSTEM_PROMPT_FILE) : null;
});
afterEach(async () => {
    await flushSystemPromptPersistence();
    jest.useRealTimers();
});
afterAll(() => {
    if (originalPromptFile === null) {
        if (fs.existsSync(FETCH_SYSTEM_PROMPT_FILE)) fs.rmSync(FETCH_SYSTEM_PROMPT_FILE);
    }
    else fs.writeFileSync(FETCH_SYSTEM_PROMPT_FILE, originalPromptFile);
});

test.each(cases)('legacy settings ignored: %s %s %s %s stream=%s', async (model, path, key, now, stream) => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate', 'setTimeout', 'performance'] });
    jest.setSystemTime(new Date(now));
    mockRoute.mockReset();
    mockHook.mockReset();
    const actualModel = 'upstream-actual-model';
    const service = {
        generateContent: jest.fn().mockResolvedValue({ type: 'response.completed', response: { id: 'synthetic', object: 'response', status: 'completed', model: actualModel,
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic' }] }] } }),
        generateContentStream: jest.fn(async function* () {
            yield { type: 'response.created', response: { id: 'synthetic', model: actualModel, status: 'in_progress' } };
            yield { type: 'response.output_text.delta', delta: 'synthetic', output_index: 0, content_index: 0 };
            yield { type: 'response.completed', response: { id: 'synthetic', status: 'completed', model: actualModel, output: [] } };
        })
    };
    mockRoute.mockResolvedValue({ service, actualProviderType: codex, actualModel: model, uuid: 'fixture-codex', serviceConfig: {} });
    const config = {
        MODEL_PROVIDER: codex, providerPools: { [codex]: [{ uuid: 'fixture-codex' }] }, potluckApiKey: key,
        PROMPT_LOG_MODE: 'none', CREDENTIAL_SWITCH_MAX_RETRIES: 0,
        // Old config files can still be passed by older callers. They must have no effect.
        temporaryKeyModelRoutes: [{ id: 'retired', enabled: true,
            keyHash: `sha256:${createHash('sha256').update('matched-fixture-key').digest('hex')}`,
            paths: [path], modelFamilies: ['gpt-5.4', 'gpt-5.3-codex-spark'],
            targetProviderType: 'gemini-antigravity', targetModel: 'gemini-2.5-flash', fallbackModel: 'gpt-6-luna',
            fallbackToOriginal: true, preserveResponseModel: true,
            targetBlackout: { timezone: 'Asia/Shanghai', calendar: 'obsolete', start: '05:00', end: '19:00',
                modelFamilies: ['gpt-5.4', 'gpt-5.3-codex-spark'], fallbackProviderType: codex, fallbackModel: 'gpt-6-luna' }
        }],
        workdayCalendars: { obsolete: { timezone: 'Asia/Shanghai', years: { 2026: { holidays: [], makeupWorkdays: [] } } } }
    };
    const chat = path.includes('/chat/');
    const body = { model, stream, ...(chat ? { messages: [{ role: 'user', content: 'synthetic' }] } : { input: 'synthetic' }) };
    const req = Object.assign(new EventEmitter(), { headers: {}, resume() {}, destroy() {} });
    const res = Object.assign(new EventEmitter(), { body: '', headersSent: false, writableEnded: false,
        writeHead() { this.headersSent = true; }, setHeader() {}, write(chunk) { this.body += String(chunk); return true; },
        end(chunk = '') { this.body += String(chunk); this.writableEnded = true; } });
    const pool = { releaseSlot: jest.fn(), markProviderHealthy: jest.fn() };
    queueMicrotask(() => { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
    await requestContext.run({}, () => handleContentGenerationRequest(req, res, null,
        chat ? ENDPOINT_TYPE.OPENAI_CHAT : ENDPOINT_TYPE.OPENAI_RESPONSES, config, null, pool, null, path));
    expect(mockRoute).toHaveBeenCalledTimes(1);
    expect(mockRoute).toHaveBeenCalledWith(expect.objectContaining({ MODEL_PROVIDER: codex }), model,
        expect.objectContaining({ acquireSlot: true }));
    expect(mockRoute.mock.calls[0][2]).not.toHaveProperty('disableProviderFallback');
    expect(stream ? service.generateContentStream : service.generateContent).toHaveBeenCalledWith(model,
        expect.objectContaining({ model }));
    const responseModels = [...res.body.matchAll(/"model":"([^"]+)"/g)].map(match => match[1]);
    expect(responseModels.length).toBeGreaterThan(0);
    expect([...new Set(responseModels)]).toEqual([actualModel]);
    expect(config.MODEL_PROVIDER).toBe(codex);
    expect(mockHook).toHaveBeenCalledWith('onContentGenerated', expect.objectContaining({ toProvider: codex }));
});
