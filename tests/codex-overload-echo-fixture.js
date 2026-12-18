// Entirely synthetic. The three extra keys are public configuration examples,
// not recovered Luna fields; diagnostic equality cannot establish their identity.
export function syntheticEchoPair(group = 0, withSearch = true) {
    const r = {
        id: 'synthetic', object: 'response', model: 'gpt-6-luna', status: 'in_progress', created_at: 1700000000,
        error: null, usage: null, output: [], background: false, completed_at: null, incomplete_details: null,
        instructions: group === 1 ? null : 'synthetic', max_output_tokens: null, max_tool_calls: null,
        metadata: {}, parallel_tool_calls: true, previous_response_id: null, prompt_cache_key: 'synthetic',
        prompt_cache_retention: 'in_memory', reasoning: { effort: 'high', summary: null, context: 'current_turn', mode: 'standard' },
        safety_identifier: 'synthetic', service_tier: 'default', store: false, temperature: 1,
        text: { format: { type: 'text' }, verbosity: 'medium' }, tool_choice: 'auto',
        tools: withSearch ? [{ type: 'web_search', external_web_access: true, filters: {},
            user_location: { type: 'approximate', country: 'US', city: null, region: null, timezone: null }, search_context_size: 'medium' }] : [],
        top_logprobs: 0, top_p: 1, truncation: 'disabled', user: null, access_programs: null, moderation: null,
        content_filters: null, frequency_penalty: 0, presence_penalty: 0,
        tool_usage: { image_gen: { input_tokens: 0, output_tokens: 0, total_tokens: 0,
            input_tokens_details: { image_tokens: 0, text_tokens: 0 }, output_tokens_details: { image_tokens: 0, text_tokens: 0 } },
            web_search: { num_requests: 0 } }
    };
    const error = { code: 'server_is_overloaded', type: 'service_unavailable_error', message: 'synthetic overload', param: null,
        headers: { 'retry-after': '1', 'retry-after-ms': '1000' } };
    const events = [{ type: 'response.created', response: structuredClone(r) },
        { type: 'response.in_progress', response: structuredClone(r) },
        { type: 'response.metadata', response_id: 'synthetic', metadata: {} }];
    if (group === 2) events.push({ type: 'codex.response.metadata', response_id: 'synthetic', metadata: {} });
    events.push({ type: 'error', error: structuredClone(error) },
        { type: 'response.failed', response: { ...r, status: 'failed', error } });
    return events.map((e, sequence_number) => ({ ...e, sequence_number }));
}

export const toolFreeEchoPair = group => syntheticEchoPair(group, false);
const snapshots = e => e.filter(x => x.response).map(x => x.response);
const every = fn => e => { snapshots(e).forEach(fn); return e; };
const changeSearch = fn => every(r => {
    const search = r.tools[0] ??= { type: 'web_search', external_web_access: true };
    fn(search);
});
export const echoVariants = [
    ['positive-tool', every(r => { r.tool_usage.web_search.num_requests = 1; })],
    ['string-zero', every(r => { r.tool_usage.web_search.num_requests = '0'; })],
    ['unknown-counter', every(r => { r.tool_usage.web_search.discounted = 0; })],
    ['unknown-state', every(r => { r.unknown = { executed: true }; })],
    ['unknown-null', every(r => { r.unknown = null; })],
    ['unknown-tool-field', changeSearch(tool => { tool.executed = false; })],
    ['persistent', every(r => { r.reasoning.experimental = { persistent: false }; })],
    ['all-turns', every(r => { r.reasoning.context = 'all_turns'; })],
    ['pro', every(r => { r.reasoning.mode = 'pro'; })],
    ['search-content-types', changeSearch(tool => { tool.search_content_types = ['text', 'image']; })],
    ['tool-renamed', changeSearch(tool => { tool.type = 'web_search_2025_08_26'; })],
    ['tool-offline', changeSearch(tool => { tool.external_web_access = false; })],
    ['positive-model-usage', every(r => { r.usage = { input_tokens: 1, output_tokens: 0, total_tokens: 1 }; })],
    ['active-missing-output', e => { delete e[0].response.output; return e; }],
    ['active-missing-id', e => { delete e[0].response.id; return e; }],
    ['active-unknown', e => { e[1].response.future = null; return e; }],
    ['active-veto', e => { e[0].response.headers = { 'X-Should-Retry': ['false'] }; return e; }],
    ['metadata-veto', e => { e[2].metadata = { 'X-Retry-Metadata': ['mixed NO_MORE_RETRY'] }; return e; }],
    ['http-veto', e => e],
    ['metadata-identity', e => { e[2].response_id = 'other'; return e; }],
    ['sequence-backward', e => { e[1].sequence_number = 0; return e; }],
    ['sequence-missing', e => { delete e[1].sequence_number; return e; }],
    ['mismatch-restored', e => { e[1].response.frequency_penalty = 0.1; return e; }],
    ['error-presence', e => { delete e[3].error.param; return e; }],
    ['third', e => [...e, { ...e[4], sequence_number: 5 }]],
    ['reverse', e => [...e.slice(0, 3), { ...e[4], sequence_number: 3 }, { ...e[3], sequence_number: 4 }]],
    ['active-after', e => [...e, { ...e[1], sequence_number: 5 }]],
    ['tool-event', e => [...e.slice(0, 3), { type: 'response.web_search_call.in_progress', sequence_number: 3 },
        ...e.slice(3).map(x => ({ ...x, sequence_number: x.sequence_number + 1 }))]],
    ['body', e => [...e.slice(0, 3), { type: 'response.output_text.delta', delta: 'synthetic', sequence_number: 3 },
        ...e.slice(3).map(x => ({ ...x, sequence_number: x.sequence_number + 1 }))]]
];
