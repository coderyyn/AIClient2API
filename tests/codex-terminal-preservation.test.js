import { Readable } from 'node:stream';
import { describe, expect, jest, test } from '@jest/globals';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null }));
jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: config => config,
    configureAxiosProxy: config => config,
    isTLSSidecarEnabledForProvider: () => false,
    getProxyConfigForProvider: () => null
}));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/system-prompt-persistence.js', () => ({
    createSystemPromptPersistenceQueue: () => ({ schedule: jest.fn(), flush: jest.fn() })
}));

// Invoke the real parsers without constructing a credential-bearing service.
const service = Object.create(CodexApiService.prototype);
const frame = event => `data: ${JSON.stringify(event)}\n\n`;
const done = (item, index) => ({ type: 'response.output_item.done', output_index: index, item });
const terminal = (output, status = 'completed') => ({
    type: `response.${status}`,
    response: {
        id: 'resp_synthetic', object: 'response', model: 'gpt-6-sol', created_at: 1,
        status, output,
        ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
    }
});
const message = (id, text = '') => ({
    id, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text }]
});
const fixtures = () => [
    { id: 'cmp', type: 'compaction', encrypted_content: 'synthetic-encrypted-compaction' },
    { id: 'summary', type: 'compaction_summary', summary: 'synthetic-summary' },
    { id: 'metadata', type: 'video_metadata_call', call_id: 'shared-video-call', arguments: '{"video_id":"synthetic"}', status: 'completed' },
    { id: 'metadata_output', type: 'video_metadata_call_output', call_id: 'shared-video-call', output: '{"duration":12}' },
    { id: 'read', type: 'video_read_call', call_id: 'shared-video-call', arguments: '{"timestamps":[1]}', status: 'completed' },
    { id: 'read_output', type: 'video_read_call_output', call_id: 'shared-video-call', output: '{"frames":["synthetic-frame"]}' }
];

async function parse(events, mode) {
    // Serialize afresh because recovery may mutate the parsed terminal output.
    const wire = events.map(frame).join('') + 'data: [DONE]\n\n';
    if (mode === 'aggregate') return { root: service.parseNonStreamResponse(wire), events: [] };
    const parsed = [];
    for await (const event of service.parseSSEStream(Readable.from([wire]))) parsed.push(event);
    return { root: parsed.find(event => ['response.completed', 'response.incomplete'].includes(event.type)), events: parsed };
}

describe.each(['stream', 'aggregate'])('Codex terminal preservation (%s)', mode => {
    test.each([[['A','B']],[['A',null,'B']],[['A',null]]])('retains earlier call ID evidence %j',async ids=>{
        const item={...fixtures()[2],call_id:'B'}, text=message('last','ok');
        const added=ids.map(call_id=>({type:'response.output_item.added',output_index:0,item:{...item,call_id}}));
        const {root}=await parse([...added,done(item,0),done(text,1),terminal([text])],mode);
        expect(root.response.output).toEqual([text]);
    });

    test.each([
        {finish_reason:'length'}, {incomplete_details:{reason:'max_output_tokens'}},
        {incomplete_details:{reason:'content_filter'}}, {error:{code:'failed'}}
    ])('completed with contradictory evidence %j does not extend partial output',async fields=>{
        const text=message('last','ok'), end=terminal([text]);
        Object.assign(end.response,fields);
        const {root}=await parse([done(fixtures()[0],0),done(text,1),end],mode);
        expect(root.response.output).toEqual([text]);
    });

    test('message-only terminal recovers two distinct compactions without replaying content', async () => {
        const items = [fixtures()[0], { ...fixtures()[0], id: 'other' }, message('m','ok')];
        const { root } = await parse([...items.map(done), terminal([items[2]])], mode);
        expect(root.response.output).toEqual(items);
    });

    test('empty terminal does not repeat identical fallback evidence', async () => {
        const item = fixtures()[0];
        const { root } = await parse([done(item,0),done(item),done(item),terminal([])],mode);
        expect(root.response.output).toEqual([item]);
    });

    test.each(['response-id','changed-payload','unrelated-type','unfinished','opposite-order'])(
        'partial recovery rejects %s',async kind=>{
            const items=[message('first','A'),fixtures()[0],message('last','B')];
            const events=items.map(done);
            const final=[items[0],items[2]];
            if(kind==='response-id')events[1].response_id='another';
            if(kind==='changed-payload')events.push(done({...items[1], encrypted_content:'changed'},1));
            if(kind==='unrelated-type')events[1].item={id:'function',type:'function_call'};
            if(kind==='unfinished')events[1].item.status='in_progress';
            if(kind==='opposite-order')final.reverse();
            const {root}=await parse([...events,terminal(final)],mode);
            expect(root.response.output).toEqual(final);
        });

    test('a later failure remains visible and cannot be retried',async()=>{
        const items=[fixtures()[0],message('m','ok')];
        const failure={type:'response.failed',response:{id:'resp_synthetic',status:'failed',
            error:{code:'synthetic_failure',message:'failed'}}};
        await expect(parse([...items.map(done),terminal([items[1]]),failure],mode))
            .rejects.toMatchObject({skipRetry:true});
    });

    test('mismatched added item or response cannot authorize a partial repair',async()=>{
        const items=[fixtures()[0],message('m','ok')];
        const wrong={...items[0],id:'unrelated'};
        const {root}=await parse([{type:'response.output_item.added',item:wrong,output_index:0},
            ...items.map(done),terminal([items[1]])],mode);
        expect(root.response.output).toEqual([items[1]]);
    });

    test.each(['empty', 'partial', 'complete'])('%s terminal preserves compaction and both video call/result pairs', async shape => {
        const items = fixtures();
        // Every position has explicit, unique ID/index evidence. Partial output
        // deliberately omits middle items, so appending missing items is wrong.
        const final = shape === 'empty' ? [] : shape === 'partial' ? [items[0], items[5]] : items;
        const events = [...items.map(done), terminal(final)];
        const { root } = await parse(events, mode);
        expect(root.response.output).toEqual(items);
        expect(root.response.usage).toEqual(terminal([]).response.usage);
    });

    test('duplicate out-of-order done events recover once in original index order; shared call_id is not identity', async () => {
        const items = fixtures();
        const indices = [5, 2, 0, 4, 1, 3, 2, 5];
        const { root, events } = await parse([...indices.map(index => done(items[index], index)), terminal([])], mode);
        expect(root.response.output).toEqual(items);
        expect(root.response.output.filter(item => item.call_id === 'shared-video-call')).toHaveLength(4);
        if (mode === 'stream') {
            // Recovery changes the terminal, never synthesizes extra done frames.
            expect(events.filter(event => event.type === 'response.output_item.done')).toEqual(indices.map(index => done(items[index], index)));
            expect(events.filter(event => event.type === 'response.completed')).toHaveLength(1);
        }
    });

    test('explicit terminal payload wins over conflicting done payload with the same ID', async () => {
        const items = fixtures();
        const authoritative = { ...items[2], arguments: '{"video_id":"terminal-authoritative"}' };
        const final = items.map(item => item.id === authoritative.id ? authoritative : item);
        const { root } = await parse([...items.map(done), terminal(final)], mode);
        expect(root.response.output).toEqual(final);
    });

    test.each([
        ['missing index', items => items.map(item => done(item))],
        ['missing explicit ID', items => items.map((item, index) => {
            const { id, ...withoutId } = item;
            return done(withoutId, index);
        })],
        ['index gap', items => [done(items[0], 0), done(items[1], 2), done(items[2], 3)]],
        ['conflicting index identities', items => [done(items[0], 0), done(items[1], 1), done(items[2], 1)]],
        ['one ID at multiple indices', items => [done(items[0], 0), done({ ...items[1], id: items[0].id }, 1), done(items[2], 2)]]
    ])('does not extend a partial terminal with ambiguous evidence: %s', async (_name, evidence) => {
        const items = fixtures();
        const final = [items[0]];
        const { root } = await parse([...evidence(items), terminal(final)], mode);
        expect(root.response.output).toEqual(final);
    });

    test('a terminal identity conflicting with a fully indexed snapshot is not displaced or supplemented', async () => {
        const items = fixtures();
        const final = [items[0], { ...items[1], id: 'terminal-distinct-summary', summary: 'authoritative' }];
        const { root } = await parse([...items.map(done), terminal(final)], mode);
        expect(root.response.output).toEqual(final);
    });

    test('incomplete terminal does not gain absent compaction/video items', async () => {
        const items = fixtures();
        const final = [message('partial_message', 'partial answer'), items[0]];
        const all = [final[0], ...items];
        const { root } = await parse([...all.map(done), terminal(final, 'incomplete')], mode);
        expect(root.type).toBe('response.incomplete');
        expect(root.response.status).toBe('incomplete');
        expect(root.response.output).toEqual(final);
        expect(root.response.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    });

    test('recovered native Responses output survives as next-turn input with all opaque fields and IDs', async () => {
        const items = fixtures();
        const { root } = await parse([...items.map(done), terminal([items[0], items[5]])], mode);
        const converter = new CodexConverter();
        const response = converter.toOpenAIResponsesResponse(root, 'gpt-6-sol', 'synthetic-response');
        const next = converter.toOpenAIResponsesToCodexRequest({ model: 'gpt-6-sol', input: response.output }, 'synthetic-next');
        expect(response.output).toEqual(items);
        expect(next.input).toEqual(items);
    });
});

test('aggregate recovery keeps text fragments bound to original indices across recovered middle items', async () => {
    const [compaction, summary, metadata] = fixtures();
    const left = message('left');
    const right = message('right');
    const items = [left, compaction, summary, metadata, right];
    const delta = (id, index, text) => ({
        type: 'response.output_text.delta', item_id: id, output_index: index, content_index: 0, delta: text
    });
    const { root } = await parse([
        delta('right', 4, 'RIGHT'), delta('left', 0, 'LEFT'),
        ...[4, 2, 0, 3, 1].map(index => done(items[index], index)),
        terminal([left, right])
    ], 'aggregate');
    expect(root.response.output).toEqual([message('left', 'LEFT'), compaction, summary, metadata, message('right', 'RIGHT')]);
});
