import { Readable } from 'node:stream';
import { readObservedCodexResponse } from '../src/runtime/codex-no-content.js';
import { hasRetryVeto, knownEchoMetadata } from '../src/runtime/codex-overload-echo.js';
import { syntheticEchoPair, echoVariants } from './codex-overload-echo-fixture.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { warn: jest.fn(), info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
const wire = () => ({ model: 'gpt-6-luna', store: false, tools: [{ type: 'web_search', external_web_access: true }], tool_choice: 'auto' });
const frame = e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
async function observe(events, { complete = true, request = wire(), plannedModel = 'gpt-6-luna', suffix = '', prefix = '' } = {}) {
    const policy = { sends: 0, timeoutMs: 1000, startedAt: performance.now() };
    const attempt = { plannedModel, providerType: 'openai-codex-oauth' };
    const data = prefix + events.map(frame).join('') + suffix;
    await readObservedCodexResponse(async () => ({ status: 200, request: { res: { complete } }, data: Readable.from([data]) }),
        { data: request }, policy, attempt);
    return { policy, attempt };
}

test.each([undefined, []])('tool-free wire %j requires an explicit empty echo', async tools => {
    const request = { ...wire(), tools };
    const empty = syntheticEchoPair(0, false);
    expect((await observe(empty, { request })).policy.preOutputOverload).toBe(true);
    for (const mismatch of [undefined, null, wire().tools]) {
        const events = syntheticEchoPair(0, false);
        for (const e of events) if (e.response) e.response.tools = mismatch;
        expect((await observe(events, { request })).attempt.replayDisabled).toBe(true);
    }
});

test.each([0, 1, 2])('complete public synthetic group %s passes the narrow observer subset', async group => {
    const { policy, attempt } = await observe(syntheticEchoPair(group));
    expect(policy.preOutputOverload).toBe(true);
    expect(attempt.replayDisabled).toBe(false);
    expect(attempt).not.toHaveProperty('error');
    expect(attempt).not.toHaveProperty('headers');
});

test.each(echoVariants.filter(([name]) => name !== 'http-veto'))('observer rejects %s', async (_name, mutate) => {
    const { policy } = await observe(mutate(syntheticEchoPair()));
    expect(policy.preOutputOverload).toBe(false);
});

test.each([
    ['no-http-eof', { complete: false }], ['unknown-http-eof', { complete: null }],
    ['alias', { plannedModel: 'gpt-6-luna-fast' }], ['remapped-model', { plannedModel: 'gpt-5.6-luna' }],
    ['priority', { request: { ...wire(), service_tier: 'priority' } }],
    ['caller-tool', { request: { ...wire(), tools: [{ type: 'function' }] } }],
    ['nonauto', { request: { ...wire(), tool_choice: 'none' } }],
    ['stored', { request: { ...wire(), store: true } }],
    ['penalty', { request: { ...wire(), frequency_penalty: 1 } }],
    ['state', { request: { ...wire(), previous_response_id: 'synthetic' } }],
    ['outbound-persistent', { request: { ...wire(), reasoning: { experimental: { persistent: false } } } }],
    ['done-prefix', { prefix: 'data: [DONE]\n\n' }],
    ['done-followed-event', { suffix: 'data: [DONE]\n\n' + frame({ type: 'response.metadata', metadata: {} }) }]
])('narrow observer fails closed at %s', async (_name, options) => {
    const { policy } = await observe(syntheticEchoPair(), options);
    expect(policy.preOutputOverload).toBe(false);
});

test.each(['model', 'planned-model', 'channel'])('new echo permission blocks changed %s before the second send', async change => {
    const events = syntheticEchoPair();
    const { policy } = await observe(events);
    const send = jest.fn();
    const request = wire(), attempt = { plannedModel: request.model, providerType: 'openai-codex-oauth' };
    if (change === 'model') request.model = 'gpt-6-sol';
    if (change === 'planned-model') attempt.plannedModel = 'gpt-6-luna-fast';
    if (change === 'channel') attempt.providerType = 'openai-codex-oauth-other';
    await expect(readObservedCodexResponse(send, { data: request }, policy, attempt)).rejects.toMatchObject({ shouldSwitchCredential: false, skipRetry: true });
    expect(send).not.toHaveBeenCalled();
    expect(policy.sends).toBe(1);
});

test.each([
    ['optional-cache-zero', r => { r.tool_usage.image_gen.cached_tokens = 0; r.tool_usage.image_gen.cached_tokens_details = { cached_image_tokens: 0, cached_text_tokens: 0 }; }, true],
    ['filter-domain-null', r => { r.tools[0].filters = { allowed_domains: null }; }, true],
    ['filter-domain-empty', r => { r.tools[0].filters = { allowed_domains: [] }; }, false],
    ['filter-execution', r => { r.tools[0].filters = { executed: false }; }, false],
    ['image-positive', r => { r.tool_usage.image_gen.output_tokens = 1; }, false],
    ['image-nested-positive', r => { r.tool_usage.image_gen.input_tokens_details.text_tokens = 1; }, false],
    ['image-string-zero', r => { r.tool_usage.image_gen.total_tokens = '0'; }, false],
    ['image-missing-count', r => { delete r.tool_usage.image_gen.input_tokens; }, false],
    ['unknown-image-detail', r => { r.tool_usage.image_gen.input_tokens_details.future = 0; }, false],
    ['unknown-tool-family', r => { r.tool_usage.function = { calls: 0 }; }, false],
    ['null-tool-usage', r => { r.tool_usage = null; }, false],
    ['unknown-mode', r => { r.reasoning.mode = 'future'; }, false],
    ['content-filter-result', r => { r.content_filters = {}; }, false],
    ['zero-string-penalty', r => { r.presence_penalty = '0'; }, false],
    ['missing-tool', r => { r.tools = []; }, false],
    ['store-missing', r => { delete r.store; }, false],
    ['error-conflicting-class', r => { if(r.error)r.error.message = 'synthetic content_policy_violation'; }, false]
])('known fields validate each nested value: %s', async (_name, mutate, allowed) => {
    const events = syntheticEchoPair();
    events.filter(e => e.response).forEach(e => mutate(e.response));
    // For the conflicting classification test keep the two errors equal.
    if (_name === 'error-conflicting-class') events[3].error = structuredClone(events[4].response.error);
    const { policy } = await observe(events);
    expect(policy.preOutputOverload).toBe(allowed);
});


test.each(['priority','auto','flex',undefined])('an unproven echoed tier %s is not ordinary default',async tier=>{
 const events=syntheticEchoPair();events.filter(e=>e.response).forEach(e=>{e.response.service_tier=tier;});
 const {policy}=await observe(events);expect(policy.preOutputOverload).toBe(false);
});
const passingMetadata=()=>({type:'response.metadata',sequence_number:3,response_id:'synthetic',metadata:{openai_chatgpt_moderation_metadata:{prompt:{omnimod:{protection_type:'omnimod',outputs:[{results:[{category_flags:{violence:false}}],is_blocked:false}]}}}}});
test.each([
 ['missing-status',m=>{delete m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].is_blocked;}],
 ['unknown-layer',m=>{m.metadata.openai_chatgpt_moderation_metadata.output={};}],
 ['unknown-protection',m=>{m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.protection_type='other';}],
 ['empty-outputs',m=>{m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs=[];}],
 ['many-outputs',m=>{const v=m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod;v.outputs=Array(5).fill(v.outputs[0]);}],
 ['many-categories',m=>{m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].results[0].category_flags=Object.fromEntries(Array.from({length:33},(_,i)=>['a'+'_a'.repeat(i),false]));}],
 ['string-flag',m=>{m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].results[0].category_flags.violence='false';}],
 ['action',m=>{m.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].action='synthetic';}]
])('prompt classification refuses %s',(_name,mutate)=>{
 const m=passingMetadata();expect(knownEchoMetadata(m,'gpt-6-luna')).toBe(true);mutate(m);expect(knownEchoMetadata(m,'gpt-6-luna')).toBe(false);
});
test('retry veto traversal fails closed at fixed work limits',()=>{
 expect(hasRetryVeto(Array(5000).fill(0))).toBe(true);
 expect(hasRetryVeto('x'.repeat(65537))).toBe(true);
 expect(hasRetryVeto({headers:{'X-Should-Retry':['false']}})).toBe(true);
 expect(hasRetryVeto({metadata:{NO_MORE_RETRY:'true'}})).toBe(true);
 expect(hasRetryVeto({headers:{'x-should-retry':['true']}})).toBe(false);
});
