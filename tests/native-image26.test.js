import { expect, test, jest, afterEach } from '@jest/globals';
import axios from 'axios';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
jest.mock('axios', () => ({ __esModule: true, default: { request: jest.fn() } }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: config => config, isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
afterEach(() => jest.clearAllMocks());

import { prepareNativeImageRequest, nativeImageResponse, isImage26 } from '../src/providers/openai/native-image.js';

test.each(['gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'])('preserves native model %s', model => {
    expect(isImage26(model)).toBe(true);
    const prepared = prepareNativeImageRequest(model, { input: 'synthetic prompt', complexity: 'high' });
    expect(prepared.path).toBe('/images/generations');
    expect(prepared.body).toMatchObject({ model, prompt: 'synthetic prompt', complexity: 'high' });
});
test('preserves multiple edit inputs and mask', () => {
    const request = { input: [{ role: 'user', content: [{ type: 'input_text', text: 'synthetic' }, { type: 'input_image', image_url: 'data:image/png;base64,AA==' }, { type: 'input_image', image_url: 'data:image/png;base64,AQ==' }] }], mask: { image_url: 'data:image/png;base64,Ag==' } };
    const prepared = prepareNativeImageRequest('gpt-image-2.6', request);
    expect(prepared.path).toBe('/images/edits');
    expect(prepared.body.images).toHaveLength(2);
    expect(prepared.body.mask).toEqual(request.mask);
});
test('rejects mixed tools rather than dropping them', () => {
    expect(() => prepareNativeImageRequest('gpt-image-2.6', { input: 'test', tools: [{ type: 'function', name: 'synthetic' }] })).toThrow();
});
test('requires actual image output', () => {
    expect(() => nativeImageResponse({ data: [] }, 'gpt-image-2.6')).toThrow();
    expect(nativeImageResponse({ data: [{ b64_json: 'AA==' }], usage: { input_tokens: 3 } }, 'gpt-image-2.6')).toMatchObject({ model: 'gpt-image-2.6', output: [{ result: 'AA==' }], usage: { input_tokens: 3 } });
});
import { Readable } from 'node:stream';
import { streamNativeImages } from '../src/providers/openai/native-image.js';

test('streams actual partial images and a completed image', async () => {
    const client = { request: async () => ({ data: Readable.from([
        'data: {"type":"image_generation.partial_image","b64_json":"AA==","partial_image_index":0}\n\n',
        'data: {"type":"image_generation.completed","b64_json":"AQ==","usage":{"input_tokens":2}}\n\n'
    ]) }) };
    const events = [];
    for await (const event of streamNativeImages(client, { data: {} }, 'gpt-image-2.6')) events.push(event);
    expect(events[0]).toMatchObject({ type: 'response.image_generation_call.partial_image', partial_image_b64: 'AA==' });
    expect(events[1].response.output[0].result).toBe('AQ==');
});
test('does not turn an interrupted stream into a successful image', async () => {
    const client = { request: async () => ({ data: Readable.from(['data: {"type":"image_generation.partial_image","b64_json":"AA=="}\n\n']) }) };
    await expect((async () => { for await (const event of streamNativeImages(client, { data: {} }, 'gpt-image-2.6')) void event; })()).rejects.toThrow('before completion');
});

test('Chat image model conversion reaches native Codex endpoint and returns an image', async () => {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth' });
    service.isInitialized = true;
    service.accessToken = 'synthetic';
    service.accountId = 'synthetic';
    axios.request.mockResolvedValue({ status: 200, data: { data: [{ b64_json: 'AA==' }], usage: { input_tokens: 2, output_tokens: 3 } } });
    try {
        const converter = new CodexConverter();
        const body = converter.toOpenAIRequestToCodexRequest({ model: 'gpt-image-2.6-flare', messages: [{ role: 'user', content: 'synthetic prompt' }], complexity: 'high' }, 'synthetic');
        const result = await service.generateContent('gpt-image-2.6-flare', body);
        expect(axios.request.mock.calls[0][0]).toMatchObject({ url: 'https://chatgpt.com/backend-api/codex/images/generations', data: { model: 'gpt-image-2.6-flare', complexity: 'high' } });
        const response = converter.toOpenAIResponsesResponse(result, 'gpt-image-2.6-flare', 'synthetic');
        expect(response.output[0].result).toBe('AA==');
        expect(response.usage.output_tokens).toBe(3);
    } finally { service.stopCacheCleanup(); }
});
