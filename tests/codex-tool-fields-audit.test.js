import { expect, test } from '@jest/globals';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';

test('audits raw Responses preservation of sealed tool call fields', () => {
    const converter = new CodexConverter();
    for (const marker of [null, []]) {
        const item = { type: 'function_call', call_id: 'synthetic', name: 'search', namespace: 'synthetic_namespace', arguments: '{}', encrypted_function_args: marker };
        const result = converter.toOpenAIResponsesResponse({ type: 'response.completed', response: { output: [item] } }, 'test', 'audit');
        expect(result.output[0]).toMatchObject(item);
    }
});

test('records the cross-protocol field loss without changing conversion behavior', () => {
    const converter = new CodexConverter();
    const result = converter.convertMessages([{ role: 'assistant', tool_calls: [{ id: 'synthetic', type: 'function', namespace: 'synthetic_namespace', encrypted_function_args: [], function: { name: 'search', arguments: '{}' } }] }], 'audit');
    const call = result.find(item => item.type === 'function_call');
    expect(call).not.toHaveProperty('namespace');
    expect(call).not.toHaveProperty('encrypted_function_args');
});
