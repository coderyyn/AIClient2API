import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../src/providers/openai/codex-fingerprint.js';

test.each([null, [], 'synthetic-sealed-value'])('fixed Chat conversion retains namespace/sealed args %p and supplied protocol fields', marker => {
    const converter = new CodexConverter();
    const extensions = { namespace: 'synthetic_namespace', encrypted_function_args: marker };
    const request = converter.toOpenAIRequestToCodexRequest({ model: 'gpt-6-sol',
        [CODEX_FINGERPRINT_CONTEXT_KEY]: { preserveToolFields: true },
        request_country: 'ZZ', guardian_credits_requested: 0,
        tools: [{ type: 'function', function: { name: 'synthetic', parameters: {}, ...extensions } }],
        messages: [{ role: 'assistant', tool_calls: [{ type: 'function', id: 'synthetic-call', ...extensions,
            function: { name: 'synthetic', arguments: '{}' } }] }]
    }, 'synthetic-protocol');
    expect(request.input[0]).toMatchObject(extensions);
    expect(request.tools[0]).toMatchObject(extensions);
    expect(request).toMatchObject({ request_country: 'ZZ', guardian_credits_requested: 0 });
    const response = converter.toOpenAIResponse({ type: 'response.completed', response: { output: [{
        type: 'function_call', call_id: 'synthetic-call', name: 'synthetic', arguments: '{}', ...extensions
    }] } }, 'gpt-6-sol', 'synthetic-protocol');
    expect(response.choices[0].message.tool_calls[0]).toMatchObject(extensions);
    const chunk = converter.toOpenAIStreamChunk({ type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'synthetic-call', name: 'synthetic', arguments: '{}', ...extensions
    } }, 'gpt-6-sol', 'synthetic-protocol');
    expect(chunk.choices[0].delta.tool_calls[0]).toMatchObject(extensions);
});
