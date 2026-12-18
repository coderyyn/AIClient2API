import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';

const chunks = value => (Array.isArray(value) ? value : value ? [value] : []);
const refusal = value => chunks(value).map(c => c.choices[0].delta.refusal || '').join('');
const part = text => ({ type: 'refusal', refusal: text });
const message = (text, id = 'm') => ({ type: 'message', id, content: [part(text)] });
const terminal = (type = 'response.completed', output = [message('Denied')]) => ({
    type, response: { id: 'resp', status: type.slice(9), output, usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } }
});

describe('Codex Chat streaming refusal', () => {
    test.each([false, true])('compressed terminal matches each sparse slot once, anonymous first=%s', anonymous => {
        const c = new CodexConverter();
        const events = [
            { type:'response.refusal.delta', output_index:1, delta:'No' },
            { type:'response.refusal.delta', output_index:2, delta:'De' },
            terminal('response.completed', [message('No',anonymous ? null : 'a'), message('Denied','b')])
        ];
        expect(refusal(events.flatMap(e=>chunks(c.toOpenAIStreamChunk(e,'m','r'))))).toBe('NoDenied');
    });
    test('repaired terminal containing two equal snapshots does not replay a sparse item', () => {
        const c = new CodexConverter();
        const output=[message('No',null),message('No','b')];
        const events = output.map((item,i)=>({type:'response.output_item.done',output_index:i+1,item}));
        events.push(terminal('response.completed',output));
        expect(events.map(e=>refusal(c.toOpenAIStreamChunk(e,'m','r')))).toEqual(['No','No','']);
    });
    test.each(['response.refusal.done','response.content_part.done','response.output_item.done'])(
        'distinct output indices are never joined by shared prefix at %s', type => {
        const c = new CodexConverter();
        const events = [
            {type:'response.refusal.delta', output_index:0, delta:'No'},
            {type, output_index:1, item_id:'b', item:message('No way','b'), part:part('No way'), refusal:'No way'},
            {type:'response.output_item.done',output_index:0,item:message('No','a')},
            {type:'response.output_item.done',output_index:1,item:message('No way','b')},
            terminal('response.completed',[message('No','a'),message('No way','b')])
        ];
        const text = events.map(e=>refusal(c.toOpenAIStreamChunk(e,'model','r')));
        expect(text).toEqual(['No','No way','','','']);
    });
    test.each([false,true])('done events with complementary aliases do not repeat delivered parts (id first=%s)', idFirst => {
        const c = new CodexConverter();
        const output = [message('first','a'),message('second','b')];
        const deltas = output.map((item,i)=>({type:'response.refusal.delta',
            ...(idFirst ? {item_id:item.id} : {output_index:i}),delta:item.content[0].refusal}));
        const done = output.slice().reverse().map((item,i)=>({type:'response.refusal.done',
            ...(idFirst ? {output_index:1-i} : {item_id:item.id}), refusal:item.content[0].refusal}));
        const frames = [...deltas,...done,terminal('response.completed',output)];
        expect(refusal(frames.flatMap(e=>chunks(c.toOpenAIStreamChunk(e,'m','r'))))).toBe('firstsecond');
    });
    test('different indexed parts retain their identity when the first item has no ID', () => {
        const c = new CodexConverter();
        const events = [
            {type:'response.refusal.delta', output_index:0, delta:'First'},
            {type:'response.refusal.delta', output_index:1, item_id:'b', delta:'Second'},
            terminal('response.completed', [message('First','a'),message('Second','b')])
        ];
        expect(refusal(events.flatMap(e=>chunks(c.toOpenAIStreamChunk(e,'model','r'))))).toBe('FirstSecond');
    });
    test('anonymous streams can be reused and an interrupted stream releases refusal state', () => {
        const c = new CodexConverter();
        for (const delta of ['one', 'two']) {
            expect(refusal(c.toOpenAIStreamChunk({type:'response.refusal.delta',delta},'model'))).toBe(delta);
            c.toOpenAIStreamChunk({type:'response.completed',response:{output:[],usage:{}}},'model');
        }
        c.toOpenAIStreamChunk({type:'response.refusal.delta', delta:'offline'},'model','abort');
        c.releaseOpenAIStreamState('abort');
        expect(c.chatStreams.size).toBe(0);
    });
    test.each([
        { type: 'response.refusal.delta', delta: 'Denied' },
        { type: 'response.refusal.done', refusal: 'Denied' },
        { type: 'response.content_part.done', part: part('Denied') },
        { type: 'response.output_item.done', item: message('Denied') },
        terminal(), terminal('response.incomplete')
    ])('delivers refusal from $type with null content', event => {
        const result = chunks(new CodexConverter().toOpenAIStreamChunk(event, 'model', 'r'));
        expect(refusal(result)).toBe('Denied');
        expect(result.every(c => c.choices[0].delta.content === null)).toBe(true);
    });

    test('reconciles prefix snapshots across all terminal levels, ignores conflicting text', () => {
        const c = new CodexConverter();
        const events = [
            { type: 'response.refusal.delta', output_index: 4, delta: 'De' },
            { type: 'response.refusal.delta', output_index: 4, delta: 'ni' },
            { type: 'response.refusal.done', item_id: 'm', refusal: 'Denied' },
            { type: 'response.content_part.done', item_id: 'm', content_index: 0, part: part('Conflicting') },
            { type: 'response.output_item.done', item: message('Denied') },
            terminal(), terminal(), terminal('response.incomplete')
        ];
        const output = events.flatMap(e => chunks(c.toOpenAIStreamChunk(e, 'model', 'r')));
        expect(refusal(output)).toBe('Denied');
        expect(output.filter(e => e.usage)).toHaveLength(1);
        expect(output.at(-1).choices[0].finish_reason).toBe('stop');
        expect(c.chatStreams.size).toBe(0);
    });

    test('keeps equal text in different content parts and different items', () => {
        const c = new CodexConverter();
        const output = [0, 1].flatMap(content_index => chunks(c.toOpenAIStreamChunk({
            type: 'response.refusal.delta', item_id: 'm', content_index, delta: 'No'
        }, 'model', 'r')));
        output.push(...chunks(c.toOpenAIStreamChunk(terminal('response.completed', [
            { id: 'm', type: 'message', content: [part('No'), part('No')] }, message('No', 'n')
        ]), 'model', 'r')));
        expect(refusal(output)).toBe('NoNoNo');
    });

    test('isolates concurrent requests and preserves tool finish', () => {
        const c = new CodexConverter();
        const emit = (e, id) => c.toOpenAIStreamChunk(e, 'model', id);
        emit({ type: 'response.refusal.delta', item_id: 'm', delta: 'De' }, 'a');
        emit({ type: 'response.refusal.delta', item_id: 'm', delta: 'Other' }, 'b');
        emit({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call', name: 'tool', arguments: '{}' } }, 'a');
        const a = chunks(emit(terminal(), 'a'));
        expect(refusal(a)).toBe('nied');
        expect(a.at(-1).choices[0].finish_reason).toBe('tool_calls');
        expect(refusal(emit(terminal('response.completed', [message('Other')]), 'b'))).toBe('');
        expect(c.chatStreams.size).toBe(0);
    });

    test('correlates absent requestId through response identity and item identity', () => {
        const c = new CodexConverter();
        for (const id of ['a', 'b']) {
            c.toOpenAIStreamChunk({ type: 'response.created', response: { id } }, 'model');
            c.toOpenAIStreamChunk({ type: 'response.output_item.added', response_id: id, output_index: 0, item: { id: `m-${id}`, type: 'message' } }, 'model');
        }
        expect(refusal(c.toOpenAIStreamChunk({ type: 'response.refusal.delta', item_id: 'm-a', delta: 'A' }, 'model'))).toBe('A');
        expect(refusal(c.toOpenAIStreamChunk({ type: 'response.refusal.delta', item_id: 'm-b', delta: 'B' }, 'model'))).toBe('B');
        for (const id of ['a', 'b']) {
            const event = terminal('response.completed', [message(id.toUpperCase(), `m-${id}`)]);
            event.response.id = id;
            expect(refusal(c.toOpenAIStreamChunk(event, 'model'))).toBe('');
        }
        expect(c.chatStreams.size).toBe(0);
    });

    test('supports unlabelled sequential events and repeated delta text', () => {
        const c = new CodexConverter();
        const events = [
            { type: 'response.refusal.delta', delta: 'No' },
            { type: 'response.refusal.delta', delta: 'No' },
            { type: 'response.refusal.done', refusal: 'NoNo' },
            { type: 'response.completed', response: { output: [message('NoNo')], usage: {} } }
        ];
        expect(refusal(events.flatMap(e => chunks(c.toOpenAIStreamChunk(e, 'model'))))).toBe('NoNo');
        expect(c.chatStreams.size).toBe(0);
    });

    test('terminal supplies the first response ID after anonymous deltas', () => {
        const c = new CodexConverter();
        c.toOpenAIStreamChunk({ type: 'response.refusal.delta', delta: 'De' }, 'model');
        expect(refusal(c.toOpenAIStreamChunk(terminal(), 'model'))).toBe('nied');
        expect(c.toOpenAIStreamChunk(terminal(), 'model')).toBeNull();
        expect(c.chatStreams.size).toBe(0);
    });

    test('binds index-only deltas to the terminal item ID despite sparse output indices', () => {
        const c = new CodexConverter();
        c.toOpenAIStreamChunk({ type: 'response.refusal.delta', output_index: 7, delta: 'De' }, 'model', 'r');
        expect(refusal(c.toOpenAIStreamChunk(terminal(), 'model', 'r'))).toBe('nied');
    });

    test('does not combine uncorrelated events from concurrent anonymous requests', () => {
        const c = new CodexConverter();
        for (const id of ['a', 'b']) c.toOpenAIStreamChunk({ type: 'response.created', response: { id } }, 'model');
        expect(c.toOpenAIStreamChunk({ type: 'response.refusal.delta', delta: 'Ambiguous' }, 'model')).toBeNull();
        expect(c.chatStreams.size).toBe(2);
        c.clearChatStream('a'); c.clearChatStream('b');
        expect(c.chatStreams.size).toBe(0);
    });

    test.each(['response.failed', 'error', 'response.incomplete'])('%s cleans state without a successful finish', type => {
        const c = new CodexConverter();
        c.toOpenAIStreamChunk({ type: 'response.refusal.delta', delta: 'No' }, 'model', 'r');
        expect(c.toOpenAIStreamChunk({ type, response: { id: 'resp', output: [] } }, 'model', 'r')).toBeNull();
        expect(c.chatStreams.size).toBe(0);
        expect(c.toOpenAIStreamChunk(terminal(), 'model', 'r')).toBeNull();
    });

    test('explicit cleanup discards aborted state and supports request key reuse', () => {
        const c = new CodexConverter();
        c.toOpenAIStreamChunk({ type: 'response.refusal.delta', delta: 'Old' }, 'model', 'r');
        c.clearChatStream('r');
        expect(c.chatStreams.size).toBe(0);
        expect(refusal(c.toOpenAIStreamChunk(terminal(), 'model', 'r'))).toBe('Denied');
        c.clearChatStream('r');
        expect(c.chatStreamTerminals.size).toBe(0);
    });
});
