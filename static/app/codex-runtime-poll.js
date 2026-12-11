// Update read-only status only; never replace edited fields or model checkboxes.
export function startCodexRuntimePolling(modal, { fetchProviders, render, schedule = setTimeout, cancel = clearTimeout,
    visible = () => document.visibilityState !== 'hidden', intervalMs = 5000, initialProviders = [] } = {}) {
    let stopped = false, timer;
    const known = new Map(initialProviders.map(provider => [provider.uuid, provider]));
    const previous = modal.cleanup;
    const stop = () => { stopped = true; cancel(timer); };
    modal.cleanup = () => { stop(); previous?.(); };
    const queue = () => { if (!stopped && modal.isConnected) timer = schedule(poll, intervalMs); };
    const poll = async () => {
        if (stopped || !modal.isConnected) return;
        if (!visible()) { queue(); return; }
        try {
            const providers = await fetchProviders();
            if (stopped || !modal.isConnected) return;
            const byUuid = new Map(providers.map(provider => [provider.uuid, provider]));
            providers.forEach(provider => known.set(provider.uuid, provider));
            for (const row of modal.querySelectorAll('[data-codex-runtime-uuid]')) {
                const provider = byUuid.get(row.dataset.codexRuntimeUuid);
                if (provider) row.textContent = render(provider);
            }
        } catch {
            if (!stopped && modal.isConnected) for (const row of modal.querySelectorAll('[data-codex-runtime-uuid]')) {
                row.textContent = render({ ...known.get(row.dataset.codexRuntimeUuid), codexGroups: { available: false } });
            }
        }
        queue();
    };
    queue();
    return stop;
}
