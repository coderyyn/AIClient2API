import { describe, expect, test } from '@jest/globals';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';

describe('Codex Chat stream image output', () => {
    test('keeps the completed image when output_item.done arrived without a result', () => {
        const converter = new CodexConverter();
        const requestId = 'req-image-late';

        const doneChunk = converter.toOpenAIStreamChunk({
            type: 'response.output_item.done',
            item: { id: 'ig_1', type: 'image_generation_call', status: 'generating' }
        }, 'gpt-image-2', requestId);
        expect(doneChunk).toBeNull();

        const completed = converter.toOpenAIStreamChunk({
            type: 'response.completed',
            response: {
                id: 'resp_1',
                output: [{ id: 'ig_1', type: 'image_generation_call', status: 'completed', result: 'aGVsbG8=' }],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
            }
        }, 'gpt-image-2', requestId);

        const chunks = Array.isArray(completed) ? completed : [completed];
        const content = chunks.map(chunk => chunk.choices[0].delta.content || '').join('');
        expect(content).toContain('aGVsbG8=');
    });
});
