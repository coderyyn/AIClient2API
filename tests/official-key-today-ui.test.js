import { mountOfficialKeyToday } from '../static/app/official-key-today.js';

const at = Date.parse('2026-12-10T06:00:00Z');
const initial = () => ({ available: false, requestCount: null, pending: true, snapshotKey: 'source:day',
    window: { since: '2026-12-09T16:00:00.000Z' } });
const result = () => ({ ...initial(), available: true, pending: false, requestCount: 7, estimatedUsd: 0.02 });
const format = value => `${value.requestCount ?? '—'}${value.stale ? ' stale' : ''}`;
function setup(extra = {}) {
    let resolve;
    const element = { isConnected: true, textContent: '—' }, events = new EventTarget();
    const fetchSummary = jest.fn(() => new Promise(done => { resolve = done; }));
    const view = mountOfficialKeyToday(element, initial(), { fetchSummary, format, now: () => at, events, ...extra });
    return { element, events, view, fetchSummary, finish: value => resolve(value) };
}

test('one bounded request updates only the statistics text, without another quota/card fetch', async () => {
    const s = setup();
    await Promise.resolve();
    expect(s.fetchSummary).toHaveBeenCalledTimes(1);
    s.finish(result()); await s.view.done;
    expect(s.element.textContent).toBe('7');
    expect(s.fetchSummary).toHaveBeenCalledTimes(1);
});

test.each(['disposed', 'detached', 'new-source', 'new-day', 'hidden', 'pagehide'])('%s ignores delayed result and releases the view', async mode => {
    let current = true, clock = at;
    const s = setup({ isCurrent: () => current, now: () => clock });
    await Promise.resolve();
    const value = result();
    if (mode === 'disposed') s.view.dispose();
    if (mode === 'detached') s.element.isConnected = false;
    if (mode === 'new-source') value.snapshotKey = 'different-source';
    if (mode === 'new-day') clock = Date.parse('2026-12-10T16:00:00Z');
    if (mode === 'hidden') { current = false; s.events.dispatchEvent(new Event('hashchange')); }
    if (mode === 'pagehide') s.events.dispatchEvent(new Event('pagehide'));
    s.finish(value); await s.view.done;
    expect(s.element.textContent).toBe('—');
});

test('failed reads keep the prior text, stop, and never poll again', async () => {
    const fetchSummary = jest.fn(async () => { throw new Error('synthetic failure'); });
    const s = setup({ fetchSummary }); await s.view.done;
    expect(fetchSummary).toHaveBeenCalledTimes(1);
    expect(s.element.textContent).toBe('—');
});

test('completed or disabled snapshots require no extra request', async () => {
    const fetchSummary = jest.fn();
    const view = mountOfficialKeyToday({ isConnected: true }, { ...initial(), pending: false }, { fetchSummary, format });
    await view.done;
    expect(fetchSummary).not.toHaveBeenCalled();
});

test.each(['midnight','disabled','source-replaced','transport-failed-after-midnight'])(
    '%s clears an existing stale count only in the active view', async mode => {
        const element = { isConnected:true, textContent:'43 stale' };
        let clock = at;
        const stale = { ...initial(), available:true, requestCount:43, stale:true };
        const view = mountOfficialKeyToday(element, stale, { format, now:()=>clock,
            fetchSummary:async()=>{
                if (mode.includes('midnight')) clock=Date.parse('2026-12-10T16:00:00Z');
                if (mode.startsWith('transport')) throw Error('synthetic failure');
                if (mode==='disabled') return { available:false, snapshotKey:null };
                if (mode==='source-replaced') return { ...result(), snapshotKey:'other' };
                return result();
            }
        });
        await view.done;
        expect(element.textContent).toBe('—');
    }
);

test('even a completed view cannot carry yesterday’s count past Shanghai midnight', async () => {
    jest.useFakeTimers();
    try {
        jest.setSystemTime(new Date('2026-12-10T15:59:59.000Z'));
        const element = { isConnected: true, textContent: '7' };
        const fetchSummary = jest.fn();
        const view = mountOfficialKeyToday(element, result(), { format, fetchSummary });
        await view.done;
        jest.advanceTimersByTime(1001);
        expect(element.textContent).toBe('—');
        expect(fetchSummary).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    } finally { jest.useRealTimers(); }
});

test.each(['completed', 'pending', 'mounted-hidden', 'pagehide'])(
    'date expiry owns the mounted element while the page is hidden (%s)', async mode => {
        jest.useFakeTimers();
        try {
            jest.setSystemTime(new Date('2026-12-10T15:59:59.000Z'));
            const element = { isConnected: true, textContent: '43' };
            let active = mode !== 'mounted-hidden';
            const events = new EventTarget();
            const view = mountOfficialKeyToday(element, { ...result(), pending:mode !== 'completed', requestCount:43 },
                { format, events, isCurrent:()=>active, fetchSummary: async()=>result() });
            active = false;
            events.dispatchEvent(new Event(mode === 'pagehide' ? 'pagehide' : 'hashchange'));
            await view.done;
            jest.advanceTimersByTime(1001);
            active = true;
            // No replacement card arrives when the next full load fails.
            expect(element.textContent).toBe('—');
            expect(jest.getTimerCount()).toBe(0);
        } finally { jest.useRealTimers(); }
    }
);

test('a suspended tab checks the date immediately on restore even when the timer did not fire', async () => {
    const events = new EventTarget();
    let clock = at;
    const element = {isConnected:true, textContent:'7'};
    const view = mountOfficialKeyToday(element, result(), {format, events, now:()=>clock});
    events.dispatchEvent(new Event('pagehide'));
    clock = Date.parse('2026-12-11T03:00:00Z');
    events.dispatchEvent(new Event('pageshow'));
    expect(element.textContent).toBe('—');
    view.dispose();
});

test('retired views cannot clear a replacement statistic on the same element', () => {
    jest.useFakeTimers();
    try {
        jest.setSystemTime(new Date('2026-12-10T15:59:59.000Z'));
        const element = {isConnected:true, textContent:'7'};
        const view = mountOfficialKeyToday(element, result(), {format});
        view.dispose();
        element.textContent='new day';
        jest.advanceTimersByTime(2000);
        expect(element.textContent).toBe('new day');
    } finally { jest.useRealTimers(); }
});
