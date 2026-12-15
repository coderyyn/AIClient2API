import requestContext from '../utils/context.js';

export const LUNA_BUDGET_MS = 110000;
export const isLunaModel = model => /^(?:openai-codex-oauth:)?gpt-(?:6|5\.6)-luna(?:-(?:ultra)?fast)?$/i.test(String(model || ''));

export function lunaDeadlineError() {
    return Object.assign(new Error('Luna request deadline exceeded'), {
        code:'LUNA_DEADLINE_EXCEEDED', status:504, statusCode:504,
        skipRetry:true, shouldSwitchCredential:false, skipErrorCount:true
    });
}

export function recordLunaDecision(fields = {}, state = requestContext.get('lunaDeadline')) {
    if (!state) return;
    const audit = state.store.requestAudit;
    if (audit) audit.luna = {...audit.luna, elapsedMs:Math.max(0, performance.now() - state.startedAt),
        remainingMs:Math.max(0, state.startedAt + LUNA_BUDGET_MS - performance.now()),
        deadlineExceeded:state.controller.signal.aborted, ...fields};
}

// This clock is independent of whether a request can safely be replayed.
// requestEnteredAt already includes any trusted ingress delay.
export function activateLunaDeadline(body, config = {}, {model = body?.model, isStream = body?.stream === true} = {}) {
    const existing = requestContext.get('lunaDeadline');
    if (existing) { assertLunaDeadline(existing); return existing; }
    const mode = body?.[Symbol.for('aiclient.requestRoutingMode')] || config._codexRouting?.routingMode || config.potluckKeyData?.routingMode;
    if (mode !== 'pool' || isStream || !isLunaModel(model)) return null;
    const store = requestContext.getStore();
    const state = {store, startedAt:store.requestEnteredAt ?? performance.now(), controller:new AbortController()};
    const expire = () => {
        if (state.controller.signal.aborted) return;
        store.lunaDeadlineExpired = true;
        state.controller.abort(lunaDeadlineError());
        recordLunaDecision({retryDecision:'blocked', retryBlockedReason:'deadline'}, state);
        store.onLunaDeadlineExpired?.(state.controller.signal.reason);
    };
    state.expire = expire;
    state.clear = () => {
        if (state.cleared) return;
        state.cleared = true;
        clearTimeout(state.timer);
        recordLunaDecision({}, state);
    };
    store.lunaDeadline = state;
    store.clearLunaDeadline = state.clear;
    const remaining = state.startedAt + LUNA_BUDGET_MS - performance.now();
    if (remaining <= 0) expire();
    else { state.timer = setTimeout(expire, remaining); state.timer.unref?.(); }
    recordLunaDecision({}, state);
    assertLunaDeadline(state);
    return state;
}

export function assertLunaDeadline(state = requestContext.get('lunaDeadline')) {
    if (!state) return;
    if (performance.now() - state.startedAt >= LUNA_BUDGET_MS) state.expire();
    if (state.controller.signal.aborted) throw state.controller.signal.reason;
}

export function withLunaDeadline(operation, state = requestContext.get('lunaDeadline')) {
    assertLunaDeadline(state);
    if (!state) return Promise.resolve().then(operation);
    const signal = state.controller.signal;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once:true});
        Promise.resolve().then(() => { assertLunaDeadline(state); return operation(); })
            .then(value => { assertLunaDeadline(state); return value; })
            .then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
        if (signal.aborted) abort();
    });
}
