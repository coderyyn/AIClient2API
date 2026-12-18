import { isDeepStrictEqual } from 'node:util';
import { CODEX_OUTPUT_INDICES } from './codex-sse.js';

const recoverable = new Set([
    'compaction', 'compaction_summary',
    'video_metadata_call', 'video_metadata_call_output',
    'video_read_call', 'video_read_call_output'
]);

function sameItem(a, b) {
    try { return isDeepStrictEqual(a, b); }
    catch { return false; } // Excessively deep JSON cannot establish identity.
}

function validId(id) {
    return typeof id === 'string' && id.trim() !== '';
}

// Per-response evidence. An item ID identifies an output, whereas a call ID
// may legitimately identify both a video call and the corresponding result.
export class CodexDoneItems {
    byIndex = new Map();
    added = new Map();
    fallback = [];
    ambiguous = false;
    responseId = null;

    observe(event) {
        for (const id of [event.response_id, event.response?.id]) {
            if (id == null) continue;
            if (!validId(id) || (this.responseId && id !== this.responseId)) this.ambiguous = true;
            this.responseId = id;
        }
        if (!['response.output_item.done', 'response.output_item.added'].includes(event.type)) return;
        const {item, output_index: index} = event;
        if (!item) { this.ambiguous = true; return; }
        if (event.item_id != null && event.item_id !== item.id) this.ambiguous = true;
        if (event.type === 'response.output_item.added') {
            if (!Number.isSafeInteger(index) || index < 0) this.ambiguous = true;
            const previous = this.added.get(index);
            if (previous && (previous.id !== item.id || previous.type !== item.type
                || (previous.callId != null && item.call_id != null && previous.callId !== item.call_id))) {
                this.ambiguous = true;
            }
            this.added.set(index, {id:item.id, type:item.type, callId:item.call_id ?? previous?.callId});
            return;
        }
        if (!Number.isSafeInteger(index) || index < 0) {
            this.fallback.push(item);
            return;
        }
        if (this.byIndex.has(index) && !sameItem(this.byIndex.get(index), item)) this.ambiguous = true;
        this.byIndex.set(index, item);
    }

    patch(event, terminal = 'unknown') {
        const output = event.response?.output;
        if (Array.isArray(output) && output.length) {
            if (terminal === 'completed' && event.error == null && event.incomplete_details == null) {
                event.response.output = this.completePartial(output);
            }
            return event;
        }
        if (!this.byIndex.size && !this.fallback.length) return event;

        // Preserve the empty-terminal fallback, including sparse indices used
        // by the Chat refusal converter. Never replay individual done events.
        const indices = [];
        const items = [];
        const seen = new Map();
        function append(item, index) {
            if (recoverable.has(item.type) && validId(item.id)) {
                if (seen.has(item.id) && sameItem(seen.get(item.id), item)) return;
                seen.set(item.id, item);
            }
            if (index != null) indices.push(index);
            items.push(item);
        }
        for (const index of [...this.byIndex.keys()].sort((a, b) => a - b)) append(this.byIndex.get(index), index);
        for (const item of this.fallback) append(item);
        Object.defineProperty(items, CODEX_OUTPUT_INDICES, {value: indices});
        event.response ??= {};
        event.response.output = items;
        return event;
    }

    completePartial(output) {
        if (this.ambiguous || this.fallback.length || this.byIndex.size <= output.length) return output;
        for (const [index, added] of this.added) {
            const done = this.byIndex.get(index);
            if (!done || added.type !== done.type || (added.id != null && added.id !== done.id)
                || (added.callId != null && added.callId !== done.call_id)) return output;
        }
        const seen = new Set();
        const restored = [];
        let cursor = 0;
        for (let i = 0; i < this.byIndex.size; i++) {
            const item = this.byIndex.get(i);
            if (!validId(item?.id) || seen.has(item.id)) return output;
            seen.add(item.id);
            const explicit = output[cursor];
            if (explicit?.id === item.id) {
                if (explicit.type !== item.type || (explicit.call_id != null && item.call_id != null
                    && explicit.call_id !== item.call_id)) return output;
                restored.push(explicit);
                cursor++;
            } else {
                if (!recoverable.has(item.type) || (item.status != null && item.status !== 'completed')) return output;
                restored.push(item);
            }
        }
        // All explicit items must be an ordered subsequence of the complete
        // indexed snapshot. Otherwise we cannot safely place missing items.
        return cursor === output.length ? restored : output;
    }
}
