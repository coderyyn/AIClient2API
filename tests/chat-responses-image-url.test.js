import { describe, expect, test } from '@jest/globals';
import { OpenAIConverter } from '../src/converters/strategies/OpenAIConverter.js';
import { OpenAIResponsesConverter } from '../src/converters/strategies/OpenAIResponsesConverter.js';
import { MODEL_PROTOCOL_PREFIX } from '../src/utils/common.js';

const url = 'https://example.invalid/image.png';
const dataUrl = 'data:image/png;base64,aW1hZ2U=';
const chat = new OpenAIConverter();
const responses = new OpenAIResponsesConverter();
const convert = content => chat.convertRequest({ model: 'synthetic-model', messages: [{ role: 'user', content }] }, MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES);

describe('Chat Completions ↔ Responses image URLs', () => {
    test.each([url, dataUrl])('normalizes object URLs and preserves detail: %s', imageUrl => {
        const image = { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } };
        const original = JSON.parse(JSON.stringify(image));
        expect(convert([image]).input[0].content).toEqual([
            { type: 'input_image', image_url: imageUrl, detail: 'high' }
        ]);
        expect(image).toEqual(original);
    });

    test.each([url, dataUrl])('accepts string URLs unchanged: %s', imageUrl => {
        expect(convert([{ type: 'image_url', image_url: imageUrl }]).input[0].content).toEqual([
            { type: 'input_image', image_url: imageUrl }
        ]);
    });

    test.each(['auto', 'low', 'high'])('preserves image detail %s', detail => {
        expect(convert([{ type: 'image_url', image_url: { url, detail } }]).input[0].content).toEqual([
            { type: 'input_image', image_url: url, detail }
        ]);
    });

    test('does not invent detail when the image object omits it', () => {
        expect(convert([{ type: 'image_url', image_url: { url } }]).input[0].content).toEqual([
            { type: 'input_image', image_url: url }
        ]);
    });

    test.each([undefined, null, '', '  ', {}, { url: '' }, { url: ' ' }, { url: null }, { url: {} }, { url: 42 }, 42])('skips invalid image URLs: %j', imageUrl => {
        expect(convert([
            { type: 'text', text: 'before' },
            { type: 'image_url', image_url: imageUrl },
            { type: 'text', text: 'after' }
        ]).input[0].content).toEqual([
            { type: 'input_text', text: 'before' },
            { type: 'input_text', text: 'after' }
        ]);
    });

    test('preserves message, tool and mixed content order', () => {
        const result = chat.toOpenAIResponsesRequest({ messages: [
            { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'image_url', image_url: { url, detail: 'low' } }, { type: 'text', text: 'last' }] },
            { role: 'assistant', tool_calls: [{ id: 'call_synthetic', function: { name: 'inspect', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'call_synthetic', content: 'done' },
            { role: 'assistant', content: 'finished' }
        ] });
        expect(result.input).toEqual([
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }, { type: 'input_image', image_url: url, detail: 'low' }, { type: 'input_text', text: 'last' }] },
            { type: 'function_call', call_id: 'call_synthetic', name: 'inspect', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_synthetic', output: 'done' },
            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'finished' }] }
        ]);
    });

    test.each([url, dataUrl])('reverse conversion preserves standard string image URLs: %s', imageUrl => {
        const result = responses.toOpenAIRequest({ input: [{ type: 'message', role: 'user', content: [
            { type: 'input_text', text: 'before' },
            { type: 'input_image', image_url: imageUrl, detail: 'auto' },
            { type: 'input_text', text: 'after' }
        ] }] });
        expect(result.messages).toEqual([{ role: 'user', content: [
            { type: 'text', text: 'before' },
            { type: 'image_url', image_url: { url: imageUrl, detail: 'auto' } },
            { type: 'text', text: 'after' }
        ] }]);
    });

    test('reverse conversion accepts legacy image objects and image-only messages', () => {
        expect(responses.toOpenAIRequest({ input: [{ role: 'user', content: [
            { type: 'input_image', image_url: { url: dataUrl, detail: 'high' } }
        ] }] }).messages).toEqual([{ role: 'user', content: [
            { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }
        ] }]);
    });

    test('reverse conversion skips invalid URLs and preserves existing text-only format', () => {
        expect(responses.toOpenAIRequest({ input: [{ role: 'user', content: [
            { type: 'input_text', text: 'before' },
            { type: 'input_image', image_url: { url: {} } },
            { type: 'input_image', image_url: '' },
            { type: 'input_text', text: 'after' }
        ] }] }).messages).toEqual([{ role: 'user', content: 'before\nafter' }]);
    });
});
