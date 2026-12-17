import { hashSecret } from '../src/plugins/request-audit/audit-event.js';
import requestContext from '../src/utils/context.js';
import { prepareCodexChatSchema, selectCodexChatSchemaFinal } from '../src/runtime/codex-chat-schema.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { mixedRetryBody } from '../src/utils/common.js';
import { convertData } from '../src/convert/convert.js';
import { MIXED_CODEX, MIXED_KEY } from '../src/services/gpt-mixed-routing.js';
import '../src/converters/register-converters.js';

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: config => config,
    configureAxiosProxy: config => config,
    isTLSSidecarEnabledForProvider: () => false,
    getProxyConfigForProvider: () => null
}));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/system-prompt-persistence.js', () => ({
    createSystemPromptPersistenceQueue: () => ({ schedule: jest.fn(), flush: jest.fn() })
}));

const service = Object.create(CodexApiService.prototype);
const converter = new CodexConverter(); // Deliberately share the converter and its default requestId.
const body = {
    response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: { type: 'object' } } }
};
const textPart = text => ({ type: 'output_text', text });
const message = (id, phase, text) => ({
    id, type: 'message', role: 'assistant', status: 'completed', phase, content: [textPart(text)]
});
const output = () => [
    message('c', 'commentary', 'synthetic preface'),
    message('f', 'final_answer', '{"answer":true}')
];
const terminal = items => ({
    type: 'response.completed',
    response: {
        id: 'synthetic', created_at: 1, status: 'completed', output: items,
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
    }
});
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const done = (item, index) => ({ type: 'response.output_item.done', output_index: index, item });
const parse = events => service.parseNonStreamResponse(events.map(frame).join(''));
const withoutPhase = items => items.map(({ phase, ...item }) => item);

function scope(fn, config = {}, request = body, options = { isChat: true, isStream: false }) {
    return requestContext.run({}, () => {
        prepareCodexChatSchema(config, request, options);
        return fn();
    });
}

function legacy(root) {
    return requestContext.run({}, () => converter.toOpenAIResponse(root, 'synthetic'));
}

const matchingRollout = {CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key')], potluckKeyData:{id:'key'}};
test.each([
 ['default', {}, true, true],
 ['both off', {CODEX_CHAT_SCHEMA_STRICT_ENABLED:false, CODEX_CHAT_SCHEMA_PHASE_ENABLED:false}, false, false],
 ['phase string off', {CODEX_CHAT_SCHEMA_PHASE_ENABLED:'false'}, true, false],
 ['strict independent', {CODEX_CHAT_SCHEMA_STRICT_ENABLED:'false'}, false, true],
 ['empty hashes', {CODEX_CHAT_SCHEMA_KEY_HASHES:[]}, false, false],
 ['matching hashes', matchingRollout, true, true],
 ['matching hashes with phase off', {...matchingRollout, CODEX_CHAT_SCHEMA_PHASE_ENABLED:false}, true, false],
 ['matching hashes with strict off', {...matchingRollout, CODEX_CHAT_SCHEMA_STRICT_ENABLED:false}, false, true],
 ['wrong hashes', {...matchingRollout, potluckKeyData:{id:'other'}}, false, false],
 ['no auth key', {CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key')]}, false, false],
 ['string hashes', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:'["key"]'}, false, false],
 ['null hashes', {CODEX_CHAT_SCHEMA_KEY_HASHES:null}, false, false],
 ['invalid hashes', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key'),2]}, false, false],
 ['blank hashes', {CODEX_CHAT_SCHEMA_KEY_HASHES:[' ']}, false, false],
 ['plaintext hash is invalid', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:['key']}, false, false],
 ['bare hash is invalid', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key').slice(7)]}, false, false],
 ['uppercase hash is invalid', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key').toUpperCase()]}, false, false],
 ['malformed alongside valid hash', {...matchingRollout, CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('key'),hashSecret('key')+'\n']}, false, false]
])('rollout and independent switches: %s', (_name, config, strictSent, filtered) => scope(() => {
 const root = parse([terminal(output())]);
 expect(selectCodexChatSchemaFinal(root)).toBe(filtered ? '{"answer":true}' : null);
 const expected = {type:'json_schema', name:'answer', schema:{type:'object'}};
 if (strictSent) expected.strict = true;
 expect(converter.convertResponseFormat(body.response_format)).toEqual(expected);
}, config));

test.each([
 ['non-strict',{...body,response_format:{...body.response_format,json_schema:{...body.response_format.json_schema,strict:false}}},{isChat:true,isStream:false}],
 ['string strict',{response_format:{type:'json_schema',json_schema:{strict:'true'}}},{isChat:true,isStream:false}],
 ['plain',{}, {isChat:true,isStream:false}],['json object',{response_format:{type:'json_object'}},{isChat:true,isStream:false}],
 ['Responses',body,{isChat:false,isStream:false}],['stream',body,{isChat:true,isStream:true}],
 ['forged',{_codexChatSchema:{active:true},codexChatSchema:{active:true},potluckKeyData:{id:'key'}},{isChat:true,isStream:false}]
])('original intent preserves legacy output: %s',(_name,request,options)=>scope(()=>{
 const root=parse([terminal(output())]);
 expect(converter.toOpenAIResponse(root,'synthetic')).toEqual(legacy(root));
}, {},request,options));

test('direct calls without trusted request context preserve legacy output',()=>{
 const root=parse([terminal(output())]);
 expect(converter.toOpenAIResponse(root,'synthetic').choices[0].message.content).toBe('synthetic preface{"answer":true}');
});

test('phase filtering changes only content, preserves input, usage and finish fields', () => scope(() => {
    const events = [terminal(output())];
    const snapshot = structuredClone(events);
    const root = parse(events);
    const rootSnapshot = structuredClone(root);
    const result = converter.toOpenAIResponse(root, 'synthetic');
    const expected = legacy(root);
    expected.choices[0].message.content = '{"answer":true}';
    expect(result).toEqual(expected);
    expect(root).toEqual(rootSnapshot);
    expect(events).toEqual(snapshot);
    expect(requestContext.get('codexChatSchemaDiagnostic')).toEqual({ outcome: 'filtered', messages: 2, finals: 1 });
}));

function splitFinal(...parts) {
    const [comment] = output();
    return terminal([comment, ...parts.map((text, i) => message('f' + i, 'final_answer', text))]);
}

function finalWithParts(...parts) {
    const [comment, final] = output();
    final.content = parts.map(textPart);
    return terminal([comment, final]);
}

test.each([
    ['parts', [finalWithParts('{"answer":', 'true}')], '{"answer":true}'],
    ['multiple final fragments', [splitFinal('{"answer":', 'true}')], '{"answer":true}'],
    ['numeric fragment inside object', [splitFinal('{"answer":', '1', '}')], '{"answer":1}'],
    ['terminal phase outranks done', [
        done({ ...output()[0], phase: 'final_answer' }, 0),
        done({ ...output()[1], phase: 'commentary' }, 1),
        terminal(output())
    ], '{"answer":true}'],
    ['matching done phases', [...output().map(done), terminal(withoutPhase(output()))], '{"answer":true}'],
    ['done-only output', [...output().map(done), terminal([])], '{"answer":true}']
])('reliable ordered evidence filters: %s', (_name, events, expected) => scope(() => {
    expect(selectCodexChatSchemaFinal(parse(events))).toBe(expected);
}));

// Native Responses and Codex SSE share these terminal shapes.
const unsafeNativeCases = {
    'no commentary': [terminal([output()[1]])],
    'no final': [terminal([output()[0]])],
    'missing phase': [terminal(withoutPhase(output()))],
    'unknown phase': [terminal([output()[0], message('f', 'other', '{"answer":true}')])],
    'empty final': [splitFinal(' ')],
    'single mixed final': [splitFinal('preface {"answer":true}')],
    'trailing prose': [splitFinal('{"answer":true} done')],
    'two JSON documents': [splitFinal('{}', '{}')],
    'numeric ambiguity': [splitFinal('1', '2')],
    'numeric parts in one message': [finalWithParts('1', '2')],
    'refusal': [terminal([...output(), {
        ...message('r', 'final_answer', ''),
        content: [{ type: 'refusal', refusal: 'synthetic refusal' }]
    }])],
    'function': [terminal([...output(), { type: 'function_call', name: 'synthetic', call_id: 'call', arguments: '{}' }])],
    'search': [terminal([...output(), { type: 'web_search_call', status: 'completed' }])],
    'image': [terminal([...output(), { type: 'image_generation_call', result: 'synthetic' }])],
    'non-assistant': [terminal([{ ...output()[0], role: 'user' }, output()[1]])],
    'duplicate terminal ID': [terminal([output()[0], { ...output()[1], id: 'c' }])],
    'incomplete': [{
        type: 'response.incomplete',
        response: { ...terminal(output()).response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
    }]
};

const added = output().map((item, index) => ({ ...done(item, index), type: 'response.output_item.added' }));
const deltas = output().map((item, index) => ({
    type: 'response.output_text.delta', item_id: item.id, output_index: index,
    phase: item.phase, delta: item.content[0].text
}));
const unphased = terminal(withoutPhase(output()));
const unsafeSseCases = {
    'done index mismatch': [done(output()[0], 1), done(output()[1], 0), unphased],
    'done missing index': [...output().map(item => done(item, undefined)), unphased],
    'done conflicting phase': [...output().map(done), done({ ...output()[1], phase: 'commentary' }, 1), unphased],
    'done unfinished': [...output().map((item, i) => done({ ...item, status: 'in_progress' }, i)), unphased],
    'added does not prove phase': [...added, unphased],
    'added-only empty terminal': [...added, terminal([])],
    'delta does not prove phase': [...deltas, unphased],
    'synthesized terminal': output().map(done),
    'done-only lacks ID': [...output().map((item, i) => done({ ...item, id: undefined }, i)), terminal([])],
    'done-only missing first item': [done(output()[0], 1), done(output()[1], 2), terminal([])],
    'done-only missing middle item': [done(output()[0], 0), done(output()[1], 2), terminal([])],
    'done text contradicts unphased terminal': [
        done(message('f', 'final_answer', '{"answer":false}'), 1),
        terminal([output()[0], { ...output()[1], phase: undefined }])
    ],
    'unsafe earlier tool': [{ type: 'response.output_item.added', item: { type: 'function_call', id: 'tool' } }, terminal(output())],
    'unsafe earlier refusal': [{ type: 'response.refusal.delta', item_id: 'f', output_index: 1, delta: 'synthetic' }, terminal(output())],
    'empty terminal recovered delta': [...deltas, terminal([])]
};

test.each(Object.entries({ ...unsafeNativeCases, ...unsafeSseCases }))(
    'unsafe evidence preserves complete legacy semantics: %s', (_name, events) => scope(() => {
        const root = parse(events);
        expect(selectCodexChatSchemaFinal(root)).toBeNull();
        expect(converter.toOpenAIResponse(root, 'synthetic')).toEqual(legacy(root));
    })
);

test.each(['added', 'done', 'terminal', 'done-only'])('reasoning content preserves trusted final: %s', source => scope(() => {
    const reasoning = {
        type: 'reasoning', id: 'r', status: 'completed', encrypted_content: 'opaque',
        summary: [{ type: 'summary_text', text: 'summary' }],
        content: [{ type: 'reasoning_text', text: 'private fixture' }]
    };
    const items = [reasoning, ...output()];
    const events = [];
    if (source === 'added') events.push({ ...done(reasoning, 0), type: 'response.output_item.added' });
    if (source.startsWith('done')) events.push(...items.map(done));
    events.push(terminal(source === 'done-only' ? [] : items));
    const result = converter.toOpenAIResponse(parse(events), 'synthetic');
    expect(result.choices[0].message.content).toBe('{"answer":true}');
    expect(requestContext.get('codexChatSchemaDiagnostic').outcome).toBe('filtered');
}));

test.each([
    ['reasoning', 'output_text'], ['reasoning', 'refusal'], ['reasoning', 'unknown'],
    ['reasoning', 'summary_text'], ['message', 'reasoning_text']
])('unexpected %s part %s prevents phase filtering', (type, partType) => scope(() => {
    const item = { id: 'r', type, content: [{ type: partType, text: 'fixture' }] };
    for (const eventType of ['response.output_item.added', 'response.output_item.done']) {
        const root = parse([{ ...done(item, 2), type: eventType }, terminal(output())]);
        expect(selectCodexChatSchemaFinal(root)).toBeNull();
    }
    if (type === 'reasoning') {
        expect(selectCodexChatSchemaFinal(parse([terminal([item, ...output()])]))).toBeNull();
    }
}));

test('a complete out-of-order done set includes reasoning in the output indexes', () => scope(() => {
 const [comment, final] = output();
 const reasoning = { id: 'r', type: 'reasoning', status: 'completed', summary: [] };
 const root = parse([done(final, 2), done(comment, 0), done(reasoning, 1), terminal([])]);
 expect(selectCodexChatSchemaFinal(root)).toBe('{"answer":true}');
}));

test('stale or cloned response identity cannot reuse request evidence',()=>scope(()=>{
 const first=parse([terminal(output())]);
 expect(selectCodexChatSchemaFinal(structuredClone(first))).toBeNull();
 parse([terminal([message('x',undefined,'plain')])]);
 expect(selectCodexChatSchemaFinal(first)).toBeNull();
}));

test('parallel contexts with the same default converter requestId keep independent intent',async()=>{
 let release; const gate=new Promise(resolve=>{release=resolve;});
 const strict=scope(async()=>{const root=parse([terminal(output())]);await gate;return converter.toOpenAIResponse(root,'synthetic');});
 const plain=scope(async()=>{const root=parse([terminal(output())]);release();await Promise.resolve();return converter.toOpenAIResponse(root,'synthetic');},{},{});
 const [a,b]=await Promise.all([strict,plain]);
 expect(a.choices[0].message.content).toBe('{"answer":true}');
 expect(b.choices[0].message.content).toBe('synthetic preface{"answer":true}');
});

test.each([true, false])('mixed retry keeps original Chat strict=%p across Key and Codex', async strict => {
 const chat = {
  model: 'gpt-6-luna',
  messages: [{role: 'user', content: 'synthetic'}],
  response_format: {
   type: 'json_schema',
   json_schema: {name: 'answer', strict, schema: {type: 'object'}}
  }
 };
 const retryContext = {CONFIG: {}, mixedRequestSource: {provider: 'openai', body: chat}};
 await scope(async () => {
  requestContext.set('gptMixedState', {selection: {model: chat.model, providerType:MIXED_KEY}});
  const key = await mixedRetryBody({}, MIXED_CODEX, MIXED_KEY, retryContext);
  expect(key.text.format).toEqual({type:'json_schema', name:'answer', strict, schema:{type:'object'}});
  const native = terminal(output()).response;
  const response = convertData(native, 'response', MIXED_KEY, 'openai', chat.model);
  const expected = strict ? '{"answer":true}' : 'synthetic preface{"answer":true}';
  expect(response.choices[0].message.content).toBe(expected);
  requestContext.get('gptMixedState').selection.providerType = MIXED_CODEX;
  const codex = await mixedRetryBody(key, MIXED_KEY, MIXED_CODEX, retryContext);
  expect(codex.text.format).toEqual({type:'json_schema', name:'answer', strict, schema:{type:'object'}});
  const root = parse([terminal(output())]);
  const result = converter.toOpenAIResponse(root, chat.model);
  expect(result.choices[0].message.content).toBe(expected);
  expect(chat.response_format.json_schema.strict).toBe(strict);
 }, {}, chat);
});

test.each([
 ['disabled strict', {CODEX_CHAT_SCHEMA_STRICT_ENABLED:false}, {isChat:true,isStream:false}, MIXED_KEY, false, true],
 ['disabled phase', {CODEX_CHAT_SCHEMA_PHASE_ENABLED:false}, {isChat:true,isStream:false}, MIXED_KEY, true, false],
 ['unmatched gray', {CODEX_CHAT_SCHEMA_KEY_HASHES:[]}, {isChat:true,isStream:false}, MIXED_KEY, false, false],
 ['non-mixed', {}, {isChat:true,isStream:false}, null, false, false],
 ['original Responses', {}, {isChat:false,isStream:false}, MIXED_KEY, false, false],
 ['stream', {}, {isChat:true,isStream:true}, MIXED_KEY, false, false]
])('mixed compatibility %s', (_name, config, options, providerType, formatSent, filtered) => scope(() => {
 if (providerType) requestContext.set('gptMixedState', {selection:{providerType}});
 const request = convertData({model:'gpt-6-luna', messages:[], ...body}, 'request', 'openai', MIXED_KEY);
 expect(Boolean(request.text?.format)).toBe(formatSent);
 const native = terminal(output()).response;
 const result = convertData(native, 'response', MIXED_KEY, 'openai', 'gpt-6-luna');
 const legacyResult = requestContext.run({}, () => convertData(native, 'response', MIXED_KEY, 'openai', 'gpt-6-luna'));
 if (filtered) legacyResult.choices[0].message.content = '{"answer":true}';
 expect(result).toEqual(legacyResult);
}, config, body, options));

test.each(Object.entries(unsafeNativeCases))(
    'mixed Key unsafe output preserves legacy semantics: %s', (_name, events) => scope(() => {
        requestContext.set('gptMixedState', { selection: { providerType: MIXED_KEY } });
        const native = events[0].response;
        const convert = () => convertData(native, 'response', MIXED_KEY, 'openai', 'gpt-6-luna');
        expect(convert()).toEqual(requestContext.run({}, convert));
    })
);

test.each([['{}','single_final_json'],['preface {}','single_final_mixed']])('single final diagnostic for %s preserves text',(text,outcome)=>scope(()=>{
 const root=parse([terminal([message('f','final_answer',text)])]);
 expect(converter.toOpenAIResponse(root,'synthetic')).toEqual(legacy(root));
 expect(requestContext.get('codexChatSchemaDiagnostic')).toEqual({outcome,messages:1,finals:1});
}));

test('strict Chat warns only on invalid delivered text and omits content', () => scope(() => {
    const log = require('../src/utils/logger.js').default;
    log.warn.mockClear();
    converter.toOpenAIResponse(parse([terminal(output())]), 'synthetic');
    converter.toOpenAIResponse(parse([terminal(withoutPhase([output()[1]]))]), 'synthetic');
    expect(log.warn).not.toHaveBeenCalled();
    converter.toOpenAIResponse(parse([terminal(withoutPhase(output()))]), 'synthetic');
    expect(log.warn).toHaveBeenCalledWith('[Codex Chat Schema] invalid_json outcome=missing_phase items=2');
    expect(log.warn).toHaveBeenCalledTimes(1);
}));
