// Desktop snapshots are external data, never privileged instructions.
export function normalizeCodexPageContext(body) {
    if (!Array.isArray(body?.input)) return body;
    let changed = false;
    const input = body.input.map(item => {
        if (item?.type !== 'function_call_output' || item.namespace !== 'agent'
            || (Object.hasOwn(item, 'call_id') && item.call_id !== '')
            || typeof item.output !== 'string') return item;
        const selected = /^codex_apps_selected_page_part_([1-9][0-9]*)_of_([1-9][0-9]*)$/.exec(item.name || '');
        if (item.name !== 'codex_apps_open_page' && !selected) return item;
        if (selected && Number(selected[1]) > Number(selected[2])) return item;
        try {
            const raw = selected ? item.output.replace(/^Companion Page snapshot part [1-9][0-9]* of [1-9][0-9]*:\s*/, '') : item.output;
            const snapshot = JSON.parse(raw);
            if (!snapshot || Array.isArray(snapshot) || !Object.hasOwn(snapshot, 'page_id')) return item;
        } catch { return item; }
        changed = true;
        return {
            type: 'message', role: 'user',
            content: [{ type: 'input_text', text: `<external_${item.name}>\n${item.output}\n</external_${item.name}>` }]
        };
    });
    return changed ? { ...body, input } : body;
}
