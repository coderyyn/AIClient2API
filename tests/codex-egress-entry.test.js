import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { handleContentGenerationRequest, ENDPOINT_TYPE } from '../src/utils/common.js';
import { flushSystemPromptPersistence } from '../src/utils/provider-strategy.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import '../src/converters/register-converters.js';

jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config, isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => null }));

// The real entry schedules a debounced write even for an empty prompt.
afterAll(flushSystemPromptPersistence);

test.each([true, false])('real content entry isolates mapped business keys on one cached adapter (session header=%s)', async withSession => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'Test-1', identity: 'fixed', session: 'mapped',
        potluckApiKey: 'synthetic-stale-adapter-key' });
    service.isInitialized = true;
    service.accessToken = 'synthetic';
    axios.request.mockReset();
    axios.request.mockResolvedValue({ status: 200, data: 'data: {"type":"response.completed","response":{"output":[]}}\n\n' });
    const invoke = async (key, turn, root = turn, cacheKey = 'synthetic-cache') => {
        const body = { model: 'gpt-6-sol', stream: false, prompt_cache_key: cacheKey,
            client_metadata: { turn_id: turn, root_turn_id: root }, messages: [{ role: 'user', content: 'synthetic' }] };
        const req = Readable.from([Buffer.from(JSON.stringify(body))]);
        req.method = 'POST'; req.url = '/v1/chat/completions'; req.complete = true;
        req.headers = { 'content-type': 'application/json', ...(withSession ? { 'session-id': 'same-client-session' } : {}) };
        req.socket = new EventEmitter();
        const res = Object.assign(new EventEmitter(), { statusCode: 200, body: '', headers: {}, writableEnded: false,
            setHeader(name, value) { this.headers[name] = value; }, getHeader(name) { return this.headers[name]; },
            writeHead(status, headers = {}) { this.statusCode = status; Object.assign(this.headers, headers); },
            end(chunk = '') { this.body += chunk; this.writableEnded = true; this.emit('finish'); } });
        const metadata = {};
        await requestContext.run({ runtimeRequest: { setMetadata: update => Object.assign(metadata, update) } }, () =>
            handleContentGenerationRequest(req, res, service, ENDPOINT_TYPE.OPENAI_CHAT,
                { MODEL_PROVIDER: 'openai-codex-oauth', potluckApiKey: key, PROMPT_LOG_MODE: 'none' }, '', null, 'Test-1', req.url));
        expect({ status: res.statusCode, body: res.body }).toMatchObject({ status: 200 });
        expect(metadata.codexPolicy).toMatchObject({ identity: 'fixed', session: 'mapped' });
        return axios.request.mock.calls.at(-1)[0];
    };
    try {
        const parent = await invoke('synthetic-key-a', 'parent');
        const child = await invoke('synthetic-key-a', 'child', 'parent');
        const other = await invoke('synthetic-key-b', 'parent');
        const otherTask = await invoke('synthetic-key-a', 'parent', 'parent', 'synthetic-other-cache');
        expect(parent.headers['session-id']).toBe(child.headers['session-id']);
        expect(parent.headers['session-id']).not.toBe(other.headers['session-id']);
        expect(parent.headers['session-id'] === otherTask.headers['session-id']).toBe(withSession);
        expect(parent.data.client_metadata.turn_id).toBe(child.data.client_metadata.root_turn_id);
        expect(parent.data.client_metadata['x-codex-installation-id']).toBe(other.data.client_metadata['x-codex-installation-id']);
        for (const request of [parent, child, other]) {
            expect(request.data.prompt_cache_key).toBe(request.headers['session-id']);
            expect(request.headers['x-client-request-id']).toBe(request.headers['thread-id']);
            expect(JSON.stringify(request.data)).not.toContain('synthetic-key-');
        }
    } finally { service.stopCacheCleanup(); }
});
