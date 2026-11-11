import { describe, expect, test } from '@jest/globals';
import { normalizeCodexPageContext } from '../src/providers/openai/codex-page-context.js';
import { buildCodexTemplateFingerprint } from '../src/providers/openai/codex-session-utils.js';

describe('Desktop external page snapshots', () => {
    const snapshot = { type: 'function_call_output', namespace: 'agent', name: 'codex_apps_open_page', output: '{"page_id":null}' };
    test('normalizes only recognized unbound snapshots', () => {
        const bound = { ...snapshot, call_id: 'call-1' };
        const body = normalizeCodexPageContext({ input: [snapshot, bound] });
        expect(body.input[0]).toMatchObject({ type: 'message', role: 'user' });
        expect(body.input[0].content[0].text).toContain(snapshot.output);
        expect(body.input[1]).toBe(bound);
    });
    test.each([{ name: 'other' }, { output: 'invalid' }, { call_id: null }, { namespace: 'other' }])('leaves invalid shape unchanged %j', override => {
        const body = { input: [{ ...snapshot, ...override }] };
        expect(normalizeCodexPageContext(body)).toBe(body);
    });
});

describe('fallback cache identity', () => {
    const first = { role: 'user', content: 'synthetic test question' };
    const fingerprint = (input, extra = {}) => buildCodexTemplateFingerprint({ potluckApiKey: 'synthetic', model: 'test', upstreamBody: { input, ...extra } });
    test('retains identity through tool round trips and appended reminders', () => {
        expect(fingerprint([first])).toBe(fingerprint([first, { type: 'function_call', name: 'test' }, { type: 'function_call_output', output: 'synthetic' }, { role: 'developer', content: 'later reminder' }]));
    });
    test('isolates initial input and tool definitions', () => {
        expect(fingerprint([first])).not.toBe(fingerprint([{ ...first, content: 'other' }]));
        expect(fingerprint([first])).not.toBe(fingerprint([first], { tools: [{ type: 'function', name: 'test' }] }));
    });
});
