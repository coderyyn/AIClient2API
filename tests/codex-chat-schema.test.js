import requestContext from '../src/utils/context.js';
import { prepareChatDelivery, resolveCodexChatOutput } from '../src/runtime/codex-chat-schema.js';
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
const selectCodexChatText = root => resolveCodexChatOutput(root).selectedText;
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

function scope(fn, request = body, options = { isChat: true, isStream: false }) {
    return requestContext.run({}, () => {
        prepareChatDelivery(request, options);
        return fn();
    });
}

function legacy(root) {
    return requestContext.run({}, () => converter.toOpenAIResponse(root, 'synthetic'));
}

test('strict JSON is checked without field validation', () => scope(() => {
    expect(converter.convertResponseFormat(body.response_format))
        .toEqual({type:'json_schema', name:'answer', schema:{type:'object'}, strict:true});
    expect(selectCodexChatText(parse([terminal(output())]))).toBe('{"answer":true}');
    expect(() => selectCodexChatText(parse([splitFinal('not JSON')]))).toThrow(
        expect.objectContaining({code:'invalid_structured_output'}));
}));

test.each([
    ['original Responses', {isChat:false,isStream:false}],
    ['streaming Chat', {isChat:true,isStream:true}]
])('leave the source output alone for %s', (_label, options) => scope(() => {
    const root = parse([terminal(output())]);
    expect(converter.toOpenAIResponse(root,'synthetic')).toEqual(legacy(root));
}, body, options));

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
    const log = require('../src/utils/logger.js').default;
    expect(log.info).toHaveBeenLastCalledWith(expect.stringContaining('"outcome":"filtered","validation":"syntax_only"'));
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
    ['matching done phases', [...output().map(done), terminal(withoutPhase(output()))], '{"answer":true}'],
    ['done-only output', [...output().map(done), terminal([])], '{"answer":true}']
])('reliable ordered evidence filters: %s', (_name, events, expected) => scope(() => {
    expect(selectCodexChatText(parse(events))).toBe(expected);
}));

// Native Responses and Codex SSE share these terminal shapes.
const unsafeNativeCases = {
    'multiple final fragments': [splitFinal('{"answer":', 'true}')],
    'numeric fragments': [splitFinal('{"answer":','1','}')],
    'contradictory phases': [done({ ...output()[0], phase:'final_answer' },0),terminal(output())],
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

function assertContract(name, convert) {
    if (['no commentary','search'].includes(name)) return expect(convert().choices[0].message.content).toBe('{"answer":true}');
    if (name === 'function') return expect(convert().choices[0]).toMatchObject({finish_reason:'tool_calls',message:{content:null,tool_calls:[{id:'call'}]}});
    if (name === 'refusal') return expect(convert().choices[0].message).toMatchObject({content:null,refusal:'synthetic refusal'});
    if (name === 'incomplete') return expect(convert().choices[0].finish_reason).toBe('length');
    if (name === 'image') return expect(convert()).toEqual(requestContext.run({}, convert));
    expect(convert).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
}

test.each(Object.entries({ ...unsafeNativeCases, ...unsafeSseCases }))(
    'strict response contract: %s', (name, events) => scope(() => {
        const root = parse(events);
        assertContract(name, () => converter.toOpenAIResponse(root,'synthetic'));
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
}));

test.each([
    ['reasoning', 'output_text'], ['reasoning', 'refusal'], ['reasoning', 'unknown'],
    ['reasoning', 'summary_text'], ['message', 'reasoning_text']
])('unexpected %s part %s prevents phase filtering', (type, partType) => scope(() => {
    const item = { id: 'r', type, content: [{ type: partType, text: 'fixture' }] };
    for (const eventType of ['response.output_item.added', 'response.output_item.done']) {
        const root = parse([{ ...done(item, 2), type: eventType }, terminal(output())]);
        expect(() => selectCodexChatText(root)).toThrow();
    }
    if (type === 'reasoning') {
        expect(() => selectCodexChatText(parse([terminal([item, ...output()])]))).toThrow();
    }
}));

test('a complete out-of-order done set includes reasoning in the output indexes', () => scope(() => {
 const [comment, final] = output();
 const reasoning = { id: 'r', type: 'reasoning', status: 'completed', summary: [] };
 const root = parse([done(final, 2), done(comment, 0), done(reasoning, 1), terminal([])]);
 expect(selectCodexChatText(root)).toBe('{"answer":true}');
}));

test('stale or cloned response identity cannot reuse request evidence',()=>scope(()=>{
 const first=parse([terminal(output())]);
 expect(()=>selectCodexChatText(structuredClone(first))).toThrow();
 parse([terminal([message('x',undefined,'plain')])]);
 expect(()=>selectCodexChatText(first)).toThrow();
}));

test('parallel contexts with the same default converter requestId keep independent intent',async()=>{
 let release; const gate=new Promise(resolve=>{release=resolve;});
 const strict=scope(async()=>{const root=parse([terminal(output())]);await gate;return converter.toOpenAIResponse(root,'synthetic');});
 const plain=scope(async()=>{const root=parse([splitFinal('plain answer')]);release();await Promise.resolve();return converter.toOpenAIResponse(root,'synthetic');},{});
 const [a,b]=await Promise.all([strict,plain]);
 expect(a.choices[0].message.content).toBe('{"answer":true}');
 expect(b.choices[0].message.content).toBe('plain answer');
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
  const expected = '{"answer":true}';
  expect(response.choices[0].message.content).toBe(expected);
  requestContext.get('gptMixedState').selection.providerType = MIXED_CODEX;
  const codex = await mixedRetryBody(key, MIXED_KEY, MIXED_CODEX, retryContext);
  expect(codex.text.format).toEqual({type:'json_schema', name:'answer', strict, schema:{type:'object'}});
  const root = parse([terminal(output())]);
  const result = converter.toOpenAIResponse(root, chat.model);
  expect(result.choices[0].message.content).toBe(expected);
  expect(chat.response_format.json_schema.strict).toBe(strict);
 }, chat);
});

test.each([
    ['direct Responses', {isChat:true,isStream:false}, true],
    ['native Responses', {isChat:false,isStream:false}, false],
    ['streaming Chat', {isChat:true,isStream:true}, false]
])('Responses mapping follows source protocol: %s', (_label, options, active) => scope(() => {
    const request = convertData({model:'gpt-6-luna', messages:[], ...body}, 'request', 'openai', MIXED_KEY);
    if (active) expect(request.text.format).toEqual({type:'json_schema', name:'answer', strict:true, schema:{type:'object'}});
    else expect(request.text?.format).toBeUndefined();
    const result = convertData(terminal(output()).response, 'response', MIXED_KEY, 'openai', 'gpt-6-luna');
    expect(result.choices[0].message.content).toBe((active ? '' : 'synthetic preface') + '{"answer":true}');
}, body, options));

test.each(Object.entries(unsafeNativeCases))(
    'mixed Key response contract: %s', (name, events) => scope(() => {
        requestContext.set('gptMixedState', { selection: { providerType: MIXED_KEY } });
        const native = events[0].response;
        const convert = () => convertData(native, 'response', MIXED_KEY, 'openai', 'gpt-6-luna');
        assertContract(name, convert);
    })
);

test.each(['web_search_call', 'file_search_call'])('hosted %s between commentary and answer', type => scope(() => {
    const [comment, answer] = output();
    const items = [comment, { type, id:'w', status:'completed' }, answer];
    const root = parse([...items.map(done), terminal(items)]);
    expect(converter.toOpenAIResponse(root, 'synthetic').choices[0].message.content).toBe('{"answer":true}');
}));

test('single unphased non-JSON message fails closed', () => scope(() => {
    const root = parse([terminal([message('f', undefined, 'Step 1 {}')])]);
    expect(() => converter.toOpenAIResponse(root, 'synthetic')).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
}));

test.each([
    [{type:'object',properties:{date:{type:'string',format:'date'}}}, '{"date":"invalid"}'],
    [{type:'object',required:['answer']}, '{}'],
    [{type:'object',additionalProperties:false}, ' {"answer":true} '],
    [{type:'object',properties:{a:{$ref:'#/$defs/item'}},$defs:{item:{type:'integer'}}}, '{"a":1}']
])('pass schema through and preserve the exact JSON bytes without field validation: %j', (schema, text) => {
    const request = {response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}}};
    scope(() => {
        const root = parse([terminal([message('x',undefined,text)])]);
        expect(converter.convertResponseFormat(request.response_format).schema).toEqual(schema);
        expect(converter.toOpenAIResponse(root,'synthetic').choices[0].message.content).toBe(text);
    }, request);
});

test.each([
    ['no implicit search',{},false],
    ['explicit none',{tool_choice:'none'},false],
    ['explicit search',{tools:[{type:'web_search'}],tool_choice:{type:'web_search'}},true],
    ['function history',{messages:[{role:'tool',tool_call_id:'c',content:'ok'}]},false],
    ['named function',{tools:[{type:'function',function:{name:'lookup'}}],tool_choice:{type:'function',function:{name:'lookup'}}},false],
])('wire: %s', (_,extra,search) => scope(async () => {
    const svc = new CodexApiService({});
    svc.stopCacheCleanup();
    const model = 'gpt-6-luna';
    const converted = converter.toOpenAIRequestToCodexRequest({model,messages:[],...body,...extra});
    const wire = await svc.prepareRequestBody(model,converted,true);
    expect(Boolean(wire.tools?.some(t=>t.type==='web_search'))).toBe(search);
    expect(wire.text.format.strict).toBe(true);
    if (extra.tool_choice?.function) expect(wire.tool_choice).toEqual({type:'function',name:'lookup'});
    else if (extra.tool_choice) expect(wire.tool_choice).toEqual(extra.tool_choice);
    else if (!extra.messages) expect(wire.tool_choice).toBeUndefined();
    expect(requestContext.get('chatDelivery').wire).toMatchObject({injected:false,search});
}, {...body,...extra}));

test.each([
    ['missing declaration', {}, true],
    ['disabled', {tool_choice:'none'}, false],
    ['explicit offline search', {tools:[{type:'web_search',external_web_access:false}]}, false],
    ['developer declaration', {declaration:{type:'additional_tools',role:'developer',tools:[{type:'web_search_preview'}]}}, false],
])('strict Chat search history: %s', (_, {declaration, ...extra}, injected) => scope(async () => {
    const svc = new CodexApiService({});
    svc.stopCacheCleanup();
    const input = [{type:'web_search_call', id:'web_1', status:'completed'}];
    if (declaration) input.unshift(declaration);
    const wire = await svc.prepareRequestBody('gpt-6-luna', {input, ...extra}, true);
    expect(wire.tools ?? []).toEqual(injected ? [{type:'web_search',external_web_access:true}] : extra.tools ?? []);
    if (declaration) expect(wire.input).toContainEqual(declaration);
    expect(wire.tool_choice).toBe(extra.tool_choice ?? 'auto');
    expect(requestContext.get('chatDelivery').wire).toMatchObject({injected,search:extra.tool_choice !== 'none'});
}, {...body,...extra}));

test('logs only structural metadata for invalid final',()=>scope(()=>{
    const log = require('../src/utils/logger.js').default;
    log.warn.mockClear();
    expect(()=>converter.toOpenAIResponse(parse([splitFinal('CANARY')]),'synthetic')).toThrow();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('CANARY');
}));

test('reasoning with optional status and empty parts cannot veto an intact final',()=>scope(()=>{
    const item = {id:'r',type:'reasoning'};
    const root = parse([done({...item,content:[]},0),terminal([item,...output()])]);
    expect(selectCodexChatText(root)).toBe('{"answer":true}');
}));

test('empty terminal reconstructs statusless reasoning and completed message only',()=>scope(()=>{
    const items = [{id:'r',type:'reasoning'},output()[1]];
    const root = parse([...items.map(done).reverse(),terminal([])]);
    expect(selectCodexChatText(root)).toBe('{"answer":true}');
    items[0].status = 'in_progress';
    expect(()=>selectCodexChatText(parse([...items.map(done),terminal([])]))).toThrow();
}));

test.each([true,false])('hosted failure does not invalidate final, explicit=%p', explicit=>scope(()=>{
    const items = [output()[0],{type:'web_search_call', id:'w',status:'failed'},output()[1]];
    const root = parse([...items.map(done),terminal(explicit ? items : [])]);
    expect(selectCodexChatText(root)).toBe('{"answer":true}');
}));

test('done-only reconstruction must not cross response identities',()=>scope(()=>{
    const answer = {...done(output()[1],0),response_id:'other'};
    expect(()=>selectCodexChatText(parse([answer,terminal([])]))).toThrow();
    const matching = {...answer,response_id:'synthetic'};
    expect(selectCodexChatText(parse([matching,terminal([])]))).toBe('{"answer":true}');
    expect(()=>selectCodexChatText(parse([{...matching,item_id:'other'},terminal([])]))).toThrow();
}));
test('refusal-shaped data outside a message must not bypass validation',()=>scope(()=>{
    const event = terminal([{type:'reasoning',content:[{type:'refusal',refusal:'x'}]}]);
    expect(()=>selectCodexChatText(parse([event]))).toThrow();
}));

const unknownItem = {type:'future_item',id:'u',status:'in_progress',content:[{type:'future_part'}]};
test.each([
    ['terminal', items => [terminal(items)]],
    ['done and terminal', items => [...items.map(done),terminal(items)]],
    ['done only', items => [...items.map(done),terminal([])]],
    ['added', items => [...items.map((item,i) => ({...done(item,i),type:'response.output_item.added'})),terminal(items)]]
])('unknown output item cannot veto an explicit final: %s', (_name, events) => scope(() => {
    const log = require('../src/utils/logger.js').default;
    for (const item of [unknownItem,{type:'future_note',status:'completed'}]) {
        log.warn.mockClear();
        const root = parse(events([output()[0],item,output()[1]]));
        expect(converter.toOpenAIResponse(root,'synthetic').choices[0].message.content).toBe('{"answer":true}');
        expect(log.warn.mock.calls.flat().join()).toContain('"unknown":["'+item.type+'"]');
    }
}));

test('unknown output item never supplies an answer or resolves an ambiguous one',()=>scope(()=>{
    const text = [textPart('{"answer":true}')];
    for (const items of [
        [{...unknownItem,role:'assistant',phase:'final_answer',content:text}],
        [unknownItem,output()[1],{...output()[1],id:'f2'}],
        [unknownItem,...withoutPhase(output())],
        [unknownItem,message('f','final_answer','not json')]
    ]) expect(()=>selectCodexChatText(parse([terminal(items)]))).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
}));

const bare = {type:'future_item'};
test.each([
    ['different id', [done({...unknownItem,id:'other'},0),terminal([unknownItem,output()[1]])]],
    ['repeated without nested id', [{...done(bare,0),item_id:'q'},{...done(bare,0),item_id:'f'},terminal([bare,output()[1]])]],
    ['repeated with another phase', [done({...unknownItem,phase:'commentary'},0),done({...unknownItem,phase:'final_answer'},0),terminal([unknownItem,output()[1]])]],
    ['done phase against terminal', [done({...unknownItem,phase:'commentary'},0),terminal([{...unknownItem,phase:'final_answer'},output()[1]])]]
])('contradictory unknown item events stay rejected: %s', (_name, events) => scope(() => {
    expect(()=>selectCodexChatText(parse(events))).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
}));

const ran = {id:'x',type:'tool_search_call',execution:'server',call_id:'a',status:'completed'};
test.each([
    ['tool search', ran],
    ['hosted shell', {id:'x',type:'shell_call',call_id:'a',environment:{type:'container_reference'},status:'completed'}],
    ['shell output', {id:'x',type:'shell_call_output',call_id:'a',status:'completed'}],
    ['tool search output', {...ran,type:'tool_search_output'}]
])('one ignored call keeps one identity across events: %s', (_name, item) => scope(() => {
    const other = {...item,call_id:'b'}, end = terminal([item,output()[1]]);
    const added = value => ({...done({...value,status:'in_progress'},0),type:'response.output_item.added'});
    for (const events of [[done(item,0),done(other,0),end],[done(other,0),end],[added(other),end],[added(other),done(item,0),end]])
        expect(()=>selectCodexChatText(parse(events))).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
    for (const events of [[added(item),done(item,0),done(item,0),end],[added({...item,call_id:null}),done(item,0),end]])
        expect(selectCodexChatText(parse(events))).toBe('{"answer":true}');
}));
// Each order of added, repeated done and terminal call ids; null means not known yet.
test.each(['tool_search_call','tool_search_output'])('%s: distinct call ids in any event order are rejected', type => scope(() => {
    const ids = [null,'a','b'];
    for (const first of ids) for (const second of ids) for (const third of ids) for (const last of ids) {
        const at = call_id => ({...ran,type,call_id});
        const select = () => selectCodexChatText(parse([{...done({...at(first),status:'in_progress'},0),type:'response.output_item.added'},
            done(at(second),0),done(at(third),0),terminal([at(last),output()[1]])]));
        const all = [first,second,third,last];
        if (all.includes('a') && all.includes('b')) expect(select).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
        else expect(select()).toBe('{"answer":true}');
    }
}));
test('an ignored receipt cannot change who executed it', () => scope(() => {
    const item = {...ran,type:'tool_search_output'};
    expect(()=>selectCodexChatText(parse([done({...item,execution:'client'},0),terminal([item,output()[1]])])))
        .toThrow(expect.objectContaining({code:'invalid_structured_output'}));
}));

// Every ResponseOutputItem of the official SDK without its own handling above.
const call = {id:'x',call_id:'c',status:'completed'};
const clientActions = [
    {...call,type:'custom_tool_call',name:'lookup',input:'test'},
    {...call,type:'computer_call'}, {...call,type:'local_shell_call'}, {...call,type:'shell_call',environment:{type:'local'}},
    {...call,type:'apply_patch_call'}, {...call,type:'tool_search_call',execution:'client'},
    // Nothing proves that the server already ran these.
    {id:'x',type:'tool_search_call',execution:'client',call_id:null,status:'completed'},
    {id:'x',type:'tool_search_call',execution:'client',status:'completed'},
    {id:'x',type:'tool_search_call',call_id:null,status:'completed'},
    {id:'x',type:'future_call',execution:'elsewhere',status:'completed'},
    {...call,type:'shell_call',environment:null}, {...call,type:'shell_call',execution:'client',environment:{type:'container_reference'}},
    {id:'x',type:'mcp_approval_request',name:'lookup',server_label:'offline',arguments:'{}'}
];
const informational = [
    {id:'x',type:'compaction',encrypted_content:'opaque'},
    {id:'x',type:'tool_search_call',call_id:null,execution:'server',status:'completed'},
    {...call,type:'tool_search_call',execution:'server'},
    {...call,type:'shell_call',environment:{type:'container_reference',container_id:'cntr'}},
    {id:'x',type:'local_shell_call_output',output:'ok',status:'completed'},
    {id:'x',type:'tool_search_output',call_id:null,execution:'server',status:'completed'},
    {id:'x',type:'tool_search_output',call_id:null,execution:'client',status:'completed'},
    {id:'x',type:'mcp_approval_response',approval_request_id:'a',approve:true},
    ...['computer_call_output','shell_call_output','apply_patch_call_output','function_call_output','custom_tool_call_output'].map(type => ({...call,type}))
];
const deliver = (route, items) => {
    if (route === 'mixed') requestContext.set('gptMixedState',{selection:{providerType:MIXED_KEY}});
    return route === 'mixed' ? convertData(terminal(items).response,'response',MIXED_KEY,'openai','gpt-6-luna')
        : converter.toOpenAIResponse(parse([...items.map(done),terminal(items)]),'synthetic');
};
describe.each(['codex','mixed'])('unfamiliar output items: %s', route => {
    test.each(clientActions.map(item => [item.type,item]))('%s cannot be hidden behind an answer', (_type, item) => scope(() => {
        expect(()=>deliver(route,[item,output()[1]])).toThrow(expect.objectContaining({code:'invalid_structured_output'}));
    }));
    test('function calls and refusals keep their own delivery', () => scope(() => {
        const handled = {type:'function_call',id:'fc',call_id:'f1',name:'lookup',arguments:'{}',status:'completed'};
        const refusal = {...message('r','final_answer',''),content:[{type:'refusal',refusal:'no'}]};
        for (const item of [...clientActions,...informational]) {
            expect(deliver(route,[output()[0],item,handled]).choices[0].message).toMatchObject({content:null,tool_calls:[{id:'f1'}]});
            expect(deliver(route,[output()[0],item,refusal]).choices[0].message).toMatchObject({content:null,refusal:'no'});
        }
    }));
    test.each(informational.map(item => [item.type,item]))('%s does not veto the answer', (_type, item) => scope(() => {
        expect(deliver(route,[item,output()[1]]).choices[0].message.content).toBe('{"answer":true}');
    }));
});

describe.each(['codex', 'direct', 'mixed'])('non-stream Chat text: %s', route => {
    function convert(items, request = {}) {
        return scope(() => {
            if (route === 'mixed') requestContext.set('gptMixedState', {selection:{providerType:MIXED_KEY}});
            return (route === 'codex'
                ? converter.toOpenAIResponse(parse([terminal(items)]), 'synthetic')
                : convertData(terminal(items).response, 'response', MIXED_KEY, 'openai', 'synthetic')
            ).choices[0];
        }, request);
    }
    const comment = message('c','commentary','progress');
    const answer = message('f','final_answer','text answer');
    const plain = message('u',undefined,'unmarked');
    test.each([
        ['plain', {}], ['json object', {response_format:{type:'json_object'}}],
        ['non-strict', {response_format:{type:'json_schema',json_schema:{strict:false}}}],
        ['unspecified', {response_format:{type:'json_schema',json_schema:{schema:{type:'object'}}}}],
        ['string strict', {response_format:{type:'json_schema',json_schema:{strict:'true'}}}],
        ['forged markers', {_codexChatSchema:{active:true},codexChatSchema:{active:true},potluckKeyData:{id:'key'}}]
    ])('only the final, no JSON parsing for %s', (_name, request) => {
        const final = {...answer, content:[textPart('text '), textPart('answer')]};
        expect(convert([comment, message('c2','commentary','more'), final], request).message.content).toBe('text answer');
    });
    test.each([
        ['unmarked', [plain, message('u2',undefined,' two')], 'unmarked two'],
        ['only commentary', [comment], 'progress'],
        ['blank final', [comment, message('f','final_answer',' ')], 'progress '],
        ['unknown phase', [comment, message('u','other','text')], 'progresstext'],
        ['unmarked following commentary', [comment, plain], 'progressunmarked'],
        ['unmarked and final', [plain, answer], 'unmarkedtext answer'],
        ['preserve unmarked text with a final', [comment,plain,answer], 'unmarkedtext answer'],
        ['retain both finals in order', [comment, answer, message('f2','final_answer',' two')], 'text answer two'],
        ['duplicate item identity', [comment, {...answer,id:'c'}], 'progresstext answer']
    ])('does not infer or discard uncertain text: %s', (_name, items, expected) => {
        expect(convert(items).message.content).toBe(expected);
    });
    test.each([null, false, 0, 42, [], {toString:null}])('malformed text alone is not successful delivery: %p', bad => {
        const damaged = message('bad','final_answer',bad);
        expect(() => convert([damaged])).toThrow();
        expect(() => convert([comment,damaged])).toThrow();
        expect(convert([damaged,plain]).message.content).toBe('unmarked');
        const tool = {type:'function_call',id:'fc',call_id:'call',name:'lookup',arguments:'{}'};
        expect(convert([damaged,tool]).message.tool_calls[0].id).toBe('call');
        const refusal = {...answer,content:[{type:'refusal',refusal:'declined'}]};
        expect(convert([damaged,refusal]).message.refusal).toBe('declined');
    });
    test('a valid empty string keeps ordinary Chat semantics', () => {
        const empty = message('m','final_answer','');
        expect(convert([empty]).message.content).toBe(route === 'codex' ? null : '');
    });
    test('keep unmarked accompanying text and tool calls', () => {
        const call = {type:'function_call',id:'fc',call_id:'call',name:'lookup',arguments:'{}'};
        expect(convert([plain,call])).toMatchObject({finish_reason:'tool_calls',
            message:{content:'unmarked',tool_calls:[{id:'call'}]}});
    });
    test('surface a refusal and keep any ordinary text', () => {
        const refusal = {...answer,content:[{type:'refusal',refusal:'declined'}]};
        expect(convert([refusal]).message).toMatchObject({refusal:'declined'});
        expect(convert([plain,refusal]).message).toMatchObject({content:'unmarked',refusal:'declined'});
    });
});

test('ordinary Chat uses verified done phases, keeping original text on conflicts and synthetic completions', () => scope(() => {
    const items = [message('c','commentary','progress'),message('f','final_answer','done')];
    const value = events => converter.toOpenAIResponse(parse(events),'synthetic').choices[0].message.content;
    expect(value([...items.map(done),terminal(withoutPhase(items))])).toBe('done');
    expect(value([...items.map(done),terminal([])])).toBe('done');
    expect(value([done({...items[1],phase:'commentary'},1),terminal(items)])).toBe('progressdone');
    expect(value(items.map(done))).toBe('progressdone');
    expect(value([terminal(items),terminal(items)])).toBe('progressdone');
}, {}));

describe.each(['codex', 'responses'])('contradictory completion from %s', route => {
    const cases = [
        ['length', {finish_reason:'length'}, 'length'],
        ['limit', {incomplete_details:{reason:'max_output_tokens'}}, 'length'],
        ['length details', {incomplete_details:{reason:'length'}}, 'length'],
        ['filtered', {incomplete_details:{reason:'content_filter'}}, 'content_filter'],
        ['filter finish', {finish_reason:'content_filter'}, 'content_filter'],
        ['terminal error', {error:{code:'upstream_failed'}}, null],
        ['malformed details', {incomplete_details:{}}, null]
    ];
    if (route === 'codex') cases.push(['event length', {}, 'length', {finish_reason:'length'}]);
    test.each(cases)('%s must not certify a complete answer', (_name, details, reason, event = {}) => {
        const response = {...terminal(output()).response,...details};
        const convert = () => route === 'codex'
            ? converter.toOpenAIResponse(parse([{type:'response.completed', response, ...event}]), 'synthetic')
            : convertData(response,'response',MIXED_KEY,'openai','synthetic');
        scope(() => expect(convert).toThrow(expect.objectContaining({code:'invalid_structured_output',skipRetry:true})));
        scope(() => expect(convert().choices[0]).toMatchObject({
            finish_reason:reason, message:{content:'synthetic preface{"answer":true}'}
        }), {});
    });
    test('explicit safety refusal remains a refusal when filtering is signalled', () => scope(() => {
        const refusal = {...message('r','final_answer',''), content:[{type:'refusal',refusal:'declined'}]};
        const event = terminal([output()[0],refusal]);
        event.response.finish_reason = 'content_filter';
        const response = route === 'codex'
            ? converter.toOpenAIResponse(parse([event]), 'synthetic')
            : convertData(event.response,'response',MIXED_KEY,'openai','synthetic');
        expect(response.choices[0]).toMatchObject({finish_reason:'content_filter',
            message:{content:null,refusal:'declined'}});
    }));
    test.each([[null], [{type:'message', role:'assistant', content:[null]}], [{type:'message',content:{}}]])(
        'a malformed output next to a tool cannot trigger a conversion exception: %p', bad => {
            const tool = {type:'function_call',id:'fc',call_id:'call',name:'lookup',arguments:'{}'};
            const convert = () => route === 'codex'
                ? converter.toOpenAIResponse(parse([terminal([bad,tool])]), 'synthetic')
                : convertData(terminal([bad,tool]).response,'response',MIXED_KEY,'openai','synthetic');
            scope(() => expect(convert).toThrow(expect.objectContaining({code:'invalid_structured_output',skipRetry:true})));
            scope(() => expect(convert().choices[0]).toMatchObject({finish_reason:'tool_calls',
                message:{tool_calls:[{id:'call'}]}}), {});
        }
    );
});

test.each([undefined, null])('Codex Chat accepts absent usage %p and still validates the terminal', usage => {
    const event = terminal(output());
    event.response.usage = usage;
    const convert = () => converter.toOpenAIResponse(parse([event]), 'synthetic').choices[0];
    scope(() => {
        expect(convert().message.content).toBe('{"answer":true}');
        event.response.output = [null];
        expect(convert).toThrow(expect.objectContaining({code:'invalid_structured_output',skipRetry:true}));
    });
});

test('a completed event carrying incomplete status retains the length signal', () => {
    const event = terminal(output());
    event.response.status = 'incomplete';
    event.response.incomplete_details = {reason:'max_output_tokens'};
    const convert = () => converter.toOpenAIResponse(parse([event]),'synthetic').choices[0];
    scope(() => expect(convert()).toMatchObject({finish_reason:'length',
        message:{content:'synthetic preface{"answer":true}'}}), {});
    scope(() => expect(convert).toThrow(expect.objectContaining({code:'invalid_structured_output'})));
});

describe('per-message phase evidence survives an unusable sibling', () => {
    const progress = message('c','commentary','progress');
    const broken = message('f','final_answer',{toString:null});
    const plain = item => ({...item,phase:undefined});
    const input = [plain(progress),plain(broken)];
    const read = events => scope(() => converter.toOpenAIResponse(parse(events),'synthetic').choices[0].message, {});
    test.each([
        ['terminal omits just the progress phase', [done(progress,0),terminal([plain(progress),broken])]],
        ['terminal omits both phases', [done(progress,0),done(broken,1),terminal(input)]],
        ['invalid final arrived first', [done(broken,1),done(progress,0),terminal(input)]],
        ['identical repeated progress', [done(progress,0),done(progress,0),terminal(input)]],
        ['several updates', [done(progress,0),done({...progress,id:'c2'},1),
            terminal([plain(progress),{...plain(progress),id:'c2'},broken])]],
        ['bad first sibling', [done(broken,0),done(progress,1),terminal([...input].reverse())]],
        ['terminal has null slot', [done(progress,0),terminal([plain(progress),null])]],
        ['done-only', [done(broken,1),done(progress,0),terminal([])]]
    ])('a known progress message cannot become the answer: %s', (_name,events) => {
        expect(() => read(events)).toThrow('No usable Chat output');
    });
    test.each([
        ['other id', [done({...progress,id:'other'},0)]],
        ['other index', [done(progress,1)]],
        ['non-numeric index', [done(progress,{toString:null})]],
        ['different text', [done(message('c','commentary','different'),0)]],
        ['different response', [{...done(progress,0),response_id:'other'}]],
        ['conflicting duplicate', [done(progress,0),done({...progress,phase:'final_answer'},0)]],
        ['unsettled done', [done({...progress,status:'in_progress'},0)]],
        ['only added', [{...done(progress,0),type:'response.output_item.added'}]]
    ])('never relabel unmarked text from untrusted evidence: %s', (_name,frames) => {
        expect(read([...frames,terminal(input)]).content).toBe('progress');
    });
    test('a surviving answer, tool, or refusal is still delivered', () => {
        const value = item => read([done(progress,0),done(broken,1),terminal([...input,item])]);
        expect(value(message('r',undefined,'other')).content).toContain('other');
        expect(value({type:'function_call',call_id:'a',arguments:'{}',name:'go'}).tool_calls[0].id).toBe('a');
        expect(value({...message('r',undefined,''),content:[{type:'refusal',refusal:'declined'}]}).refusal).toBe('declined');
    });
});

test('Responses Chat preserves an explicit empty refusal', () => scope(() => {
    const item = {...message('r','final_answer',''),content:[{type:'refusal',refusal:''}]};
    expect(convertData(terminal([item]).response,'response',MIXED_KEY,'openai','synthetic')
        .choices[0].message).toMatchObject({content:null,refusal:''});
}, {}));
