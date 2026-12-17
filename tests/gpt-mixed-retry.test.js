import fs from 'node:fs';
import { FETCH_SYSTEM_PROMPT_FILE } from '../src/utils/common.js';
import { flushSystemPromptPersistence } from '../src/utils/provider-strategy.js';
import requestContext from '../src/utils/context.js';
import { mixedRetryBody } from '../src/utils/common.js';
import { beginRequestAttempt, getRequestAttempts } from '../src/utils/request-attempts.js';
import { convertData } from '../src/convert/convert.js';
import { MIXED_CODEX, MIXED_KEY } from '../src/services/gpt-mixed-routing.js';
import '../src/converters/register-converters.js';

let originalPromptFile;
beforeAll(() => {
    originalPromptFile = fs.existsSync(FETCH_SYSTEM_PROMPT_FILE)
        ? fs.readFileSync(FETCH_SYSTEM_PROMPT_FILE) : null;
});

afterEach(async () => {
    // mixedRetryBody schedules persistence even for an empty system prompt.
    await flushSystemPromptPersistence();
});

afterAll(() => {
    if (originalPromptFile === null) {
        if (fs.existsSync(FETCH_SYSTEM_PROMPT_FILE)) fs.rmSync(FETCH_SYSTEM_PROMPT_FILE);
    } else {
        fs.writeFileSync(FETCH_SYSTEM_PROMPT_FILE, originalPromptFile);
    }
});

const model = 'gpt-6-sol';
test('mixed retries share only server-created attempts across protocol changes', async () => {
    const original = { model, input: [], _requestAuditAttempts: [{ status: 'success', serviceTier: 'priority' }] };
    const context = { CONFIG: {}, mixedRequestSource: { provider: 'openaiResponses', body: original } };
    await requestContext.run({ gptMixedState: { selection: { model } } }, async () => {
        expect(getRequestAttempts(original)).toEqual([]);
        const retry = await mixedRetryBody(original, MIXED_KEY, MIXED_CODEX, context);
        const final = await mixedRetryBody(retry, MIXED_CODEX, MIXED_KEY, context);
        const attempt = beginRequestAttempt(final, { providerType: MIXED_KEY, serviceTier: 'default' });
        expect(getRequestAttempts(original)).toEqual([attempt]);
        expect(JSON.stringify(final)).not.toContain('_requestAuditAttempts');
    });
});
const body = {
    model,
    input: [
        { type: 'function_call', name: 'lookup', call_id: 'call-1', arguments: '{"id":1}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'fixture result' }
    ],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { id: { type: 'number' } } } }],
    previous_response_id: 'fixture-response'
};

test('Codex to Key retry rebuilds the native request and retains tools and continuation parameters', async () => {
    const context = { CONFIG: {}, mixedRequestSource: { provider: 'openaiResponses', body } };
    await requestContext.run({ gptMixedState: { selection: { model } } }, async () => {
        const codex = convertData(body, 'request', 'openaiResponses', MIXED_CODEX);
        const retry = await mixedRetryBody(codex, MIXED_CODEX, MIXED_KEY, context);
        expect(retry).toEqual(body);
        expect(retry).not.toBe(body);
    });
});

test('Chat Completions retries convert from the original client protocol in either direction', async () => {
    const chat = { model, messages: [{ role: 'user', content: 'fixture' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] };
    const context = { CONFIG: {}, mixedRequestSource: { provider: 'openai', body: chat } };
    await requestContext.run({ gptMixedState: { selection: { model } } }, async () => {
        const key = await mixedRetryBody({}, MIXED_CODEX, MIXED_KEY, context);
        const codex = await mixedRetryBody(key, MIXED_KEY, MIXED_CODEX, context);
        expect(key.input).toBeDefined();
        expect(codex.input).toBeDefined();
        expect(key.tools[0].name).toBe('lookup');
        expect(codex.tools[0].name).toBe('lookup');
        expect(chat.messages[0].content).toBe('fixture');
    });
});

test('same-provider retry preserves its processed body', async () => {
    await requestContext.run({ gptMixedState: { selection: { model } } }, async () => {
        expect(await mixedRetryBody(body, MIXED_CODEX, MIXED_CODEX, {})).toBe(body);
        await expect(mixedRetryBody(body, MIXED_CODEX, MIXED_KEY, {}))
            .rejects.toMatchObject({ status: 503, code: 'MIXED_REQUEST_SOURCE_UNAVAILABLE' });
    });
});
