// One bounded, read-only request per rendered statistics view. The server owns
// scan coalescing; this client never polls or refreshes provider quotas/cards.
export function mountOfficialKeyToday(element, initial, {
    fetchSummary, format, now = () => Date.now(), isCurrent = () => true,
    events = globalThis.window, container, section, timeoutMs = 35000
} = {}) {
    const controller = new AbortController();
    let disposed = false, timer, observer, midnight;
    const since = Date.parse(initial?.window?.since);
    const until = since + 86400000;
    const today = () => now() >= since && now() < until;
    const mounted = () => !disposed && element?.isConnected;
    const onNavigation = () => {
        checkDate();
        if (!isCurrent()) stopRequest();
    };
    function stopRequest() {
        clearTimeout(timer);
        observer?.disconnect();
        events?.removeEventListener?.('hashchange', onNavigation);
        controller.abort();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        clearTimeout(midnight);
        events?.removeEventListener?.('pagehide', stopRequest);
        events?.removeEventListener?.('pageshow', checkDate);
        stopRequest();
    }
    function expire() {
        // Navigation can hide the section without replacing it. Its existing
        // numbers must expire even when a subsequent page request fails.
        if (mounted()) element.textContent = format({ available: false, requestCount: null, estimatedUsd: null });
        dispose();
    }
    function checkDate() {
        if (!mounted()) dispose();
        else if (!today()) expire();
    }
    const view = { dispose, checkDate, done: Promise.resolve() };
    checkDate();
    if (disposed) return view;
    events?.addEventListener?.('pagehide', stopRequest);
    events?.addEventListener?.('pageshow', checkDate);
    // A tab can stay open after the scan has completed. Expire its figures
    // locally at the server's Shanghai day boundary without polling.
    midnight = setTimeout(expire, until - now());
    midnight.unref?.();
    if (!initial.pending || !initial.snapshotKey || !isCurrent()) return view;
    events?.addEventListener?.('hashchange', onNavigation);
    if (typeof MutationObserver !== 'undefined' && (container || section)) {
        observer = new MutationObserver(onNavigation);
        if (container) observer.observe(container, { childList: true, subtree: true });
        if (section) observer.observe(section, { attributes: true, attributeFilter: ['class'] });
    }
    timer = setTimeout(stopRequest, timeoutMs);
    view.done = Promise.resolve().then(() => {
        if (!mounted() || controller.signal.aborted || !isCurrent()) return null;
        return fetchSummary(controller.signal);
    }).then(summary => {
        if (!mounted() || !isCurrent() || controller.signal.aborted) return;
        if (!today() || summary?.snapshotKey !== initial.snapshotKey
            || summary?.window?.since !== initial.window.since) return expire();
        element.textContent = format(summary);
    }).catch(() => {
        if (!today()) expire();
        // On same-day transport failures keep the explicitly stale/unknown text.
    }).finally(stopRequest);
    return view;
}
