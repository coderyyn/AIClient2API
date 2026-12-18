// Keep delivery evidence request-local. Neither the request body nor an
// arbitrary response field can grant a refund. Only the bridge serializes it.
const streams = new WeakMap();
export const CODEX_STREAM_SETTLEMENT = Symbol('codexStreamSettlement');

const text = value => typeof value === 'string' && value.length > 0;
const hostedTool = type => typeof type === 'string'
    && /^(?:web_search|file_search|image_generation|code_interpreter|computer|mcp|video_read|video_metadata)_call$/.test(type);

function deliveredItem(item) {
    if (!item || typeof item.type !== 'string') return false;
    if (item.type === 'reasoning') return Array.isArray(item.summary) && item.summary.some(part => text(part?.text));
    if (item.type === 'message') return text(item.content) || (Array.isArray(item.content)
        && item.content.some(part => text(part?.text) || text(part?.refusal) || text(part?.image_url)));
    if (hostedTool(item.type)) return item.status === 'completed' || text(item.result) || text(item.output);
    // Preserve the previous treatment of delivered tool calls and opaque items.
    return true;
}

function delivered(chunk) {
    if (!chunk || chunk.error || chunk.type === 'response.failed') return false;
    if (['response.output_text.delta', 'response.refusal.delta', 'response.reasoning_summary_text.delta',
        'response.reasoning_text.delta', 'response.function_call_arguments.delta',
        'response.custom_tool_call_input.delta'].includes(chunk.type)) return text(chunk.delta);
    if (chunk.type === 'response.custom_tool_call_input.done') return text(chunk.input);
    if (chunk.type === 'response.function_call_arguments.done') return text(chunk.arguments);
    if (['response.output_text.done', 'response.refusal.done', 'response.reasoning_text.done',
        'response.reasoning_summary_text.done'].includes(chunk.type))
        return text(chunk.text) || text(chunk.refusal);
    if (chunk.type === 'response.output_item.done') return deliveredItem(chunk.item);
    if (chunk.type === 'response.output_item.added') return chunk.item?.type === 'function_call' && text(chunk.item.name);
    if (chunk.type === 'response.content_part.done' || chunk.type === 'response.content_part.added'
        || chunk.type === 'response.reasoning_summary_part.done') return text(chunk.part?.text) || text(chunk.part?.refusal);
    if (chunk.type === 'response.completed' || chunk.type === 'response.incomplete')
        return Array.isArray(chunk.response?.output) && chunk.response.output.some(deliveredItem);
    if (text(chunk.partial_image_b64) || text(chunk.b64_json)) return true;
    if (Array.isArray(chunk.choices)) return chunk.choices.some(choice => {
        const delta = choice?.delta;
        return text(choice?.text) || text(delta?.content) || text(delta?.refusal) || text(delta?.reasoning_content)
            || Boolean(delta?.tool_calls?.length || delta?.function_call);
    });
    if (chunk.type === 'content_block_start') return chunk.content_block?.type === 'tool_use' || text(chunk.content_block?.text);
    if (chunk.type === 'content_block_delta') return text(chunk.delta?.text) || text(chunk.delta?.thinking) || text(chunk.delta?.partial_json);
    return Array.isArray(chunk.candidates) && chunk.candidates.some(c => Array.isArray(c?.content?.parts)
        && c.content.parts.some(p => text(p?.text) || p?.functionCall || p?.inlineData));
}

export function beginCodexStream(store, codex) {
    if (!store) return;
    if (!codex) { streams.delete(store); return; }
    const state = streams.get(store) || { billable: false };
    streams.set(store, state);
    return state;
}

export function observeWrittenChunk(state, chunk, native) {
    // Chat uses a synthetic paragraph break to close the reasoning summary.
    if (native?.type === 'response.reasoning_summary_text.done'
        && chunk?.choices?.[0]?.delta?.reasoning_content === '\n\n') return;
    if (state && !state.billable && delivered(chunk)) state.billable = true;
}

export function observeExecutedTool(state, event) {
    if (!state || state.billable) return;
    const executed = item => hostedTool(item?.type) && item.status === 'completed';
    if (executed(event.item) || (Array.isArray(event.response?.output) && event.response.output.some(executed))
        || (typeof event.type === 'string' && /^response\.(?:web_search|file_search|image_generation|code_interpreter|mcp|video_read|video_metadata)_call\.completed$/.test(event.type))) {
        state.billable = true;
    }
}

export function codexStreamSettlement(store) {
    const state = streams.get(store);
    return state ? (state.billable ? 'settle' : 'release') : undefined;
}
