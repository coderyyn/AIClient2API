import { candidate, simulate, syntheticEvents, validateEvents, SCENARIOS } from '../scripts/ops/luna-capacity-model.js';

const request = (extra = {}) => ({ atMs: 0, kind: 'luna', firstMs: 100, durationMs: 1000, ...extra });
const run = (events, extra = {}) => simulate({ events, ...extra });

describe('offline Luna capacity shadow model', () => {
    test('pins the supplied 12-account matrix and the conditional second phase', () => {
        const one = candidate('phase1');
        expect(one.accounts.map(a => a.id)).toEqual(['A1', 'A2', 'B1', 'B2', 'B3', 'B4', 'B5', 'C1', 'C2', 'C3', 'C4', 'D1']);
        expect(one.sharedLimit).toBe(214);
        expect(one.accounts.reduce((n, a) => n + a.weight, 0)).toBe(100);
        expect(candidate('phase2').sharedLimit).toBe(226);
        const reference = candidate('current').accounts;
        expect(reference.filter(a => a.total !== null).reduce((n, a) => n + a.total, 0)).toBe(64);
        expect(reference.every(a => a.luna === null && a.nonLuna === null && a.weight === 1)).toBe(true);
        expect(one.accounts.filter(a => a.nonLunaText).map(a => a.id)).toEqual(['A1', 'A2', 'B1']);
    });

    test('with no affinity a free account is chosen before a busier high-weight one', () => {
        const s = run(Array.from({length:12}, () => request()));
        expect(Object.values(s.accounts).map(account => account.attempts)).toEqual(Array(12).fill(1));
    });

    test('full delivery, incomplete HTTP200, and denominators are distinct', () => {
        const s = run([request(), request({ outcomes: ['http200_incomplete'] }), request({ outcomes: ['invalid_terminal'] })]);
        expect(s.business).toMatchObject({ offered: 3, admitted: 3, completed: 1, failed: 2, rejected: 0 });
        expect(s.business.failureReasons).toEqual({ http200_incomplete: 1, invalid_terminal: 1 });
        expect(s.invariants.conservation).toBe(true);
    });

    test('40s checks completion after upstream send; unsafe replay waits for 110s total', () => {
        const s = run([request({ firstMs: 55000, durationMs: 60000, safeToReplay: false }), request({ firstMs: 1000, durationMs: 168000 })]);
        expect(s.business.failureReasons).toEqual({ total_deadline: 1 });
        expect(s.business.completed).toBe(1);
        expect(s.invariants.outstandingSlots).toBe(0);
    });

    test('50s bodies leave 60s to finish; 110s bodies never reserve provider slots', () => {
        const s = run([request({ bodyMs: 50000 }), request({ bodyMs: 110000 })]);
        expect(s.business.failureReasons.total_deadline).toBe(1);
        expect(s.business.attempts).toBe(1);
        expect(s.business.completed).toBe(1);
        expect(s.peaks.total).toBe(1);
    });

    test('safe retry changes account and egress, and stops after two attempts', () => {
        const s = run([request({ firstMs: 2000, durationMs: 3000, faultMs: 1000, outcomes: ['safe_failure', 'safe_failure'] })], { trace: true });
        expect(s.business.attempts).toBe(2);
        expect(s.business.failureReasons.retry_limit).toBe(1);
        const attempts = s.trace.filter(e => e.event === 'start');
        expect(attempts[0].account).not.toBe(attempts[1].account);
        expect(attempts[0].group).not.toBe(attempts[1].group);
        expect(s.invariants.violations).toEqual([]);
    });

    test('partial output and image operations never replay', () => {
        const s = run([request({ outcomes: ['partial_failure', 'complete'] }), request({ kind: 'image', firstMs: 2000, durationMs: 3000, faultMs: 1000, outcomes: ['safe_failure', 'complete'] })]);
        expect(s.business.attempts).toBe(2);
        expect(s.business.completed).toBe(0);
    });

    test('cancellation releases slots and stale completion cannot double-release', () => {
        const s = run([request({ cancelAfterMs: 500, durationMs: 100000 }), request({ bodyMs: 500, cancelAfterMs: 200 })]);
        expect(s.business.failureReasons.client_cancelled).toBe(2);
        expect(s.invariants.outstandingSlots).toBe(0);
        expect(s.invariants.violations).toEqual([]);
    });

    test('business runs before diagnostics; probes use shared empty slots, pool4/account1', () => {
        const events = [...Array.from({ length: 40 }, () => request({ kind: 'probe' })), request({ preferredAccount: 'A1' })];
        const s = run(events, { trace: true });
        expect(s.trace.find(e => e.event === 'start').kind).toBe('luna');
        expect(s.peaks.probe).toBe(4);
        expect(Math.max(...Object.values(s.accounts).map(a => a.peakProbe))).toBe(1);
        expect(s.probe.rejected).toBe(36);
    });

    test('full nonLuna class blocks a probe even with 48 unused total slots', () => {
        const events = Array.from({ length: 4 }, () => request({ kind: 'image', preferredAccount: 'B3', pinAccount: true }));
        events.push(request({ kind: 'probe', preferredAccount: 'B3', pinAccount: true }));
        const s = run(events);
        expect(s.accounts.B3.peakTotal).toBe(4);
        expect(s.accounts.B3.peakNonLuna).toBe(4);
        expect(s.accounts.B3.peakLuna).toBe(0);
        expect(s.probe).toMatchObject({ offered: 1, rejected: 1, attempts: 0 });
    });

    test('probes reach every account including those closed to ordinary nonLuna text', () => {
        const events = candidate().accounts.map((a, i) => request({ atMs: i * 2000, kind: 'probe', preferredAccount: a.id, pinAccount: true }));
        const s = run(events);
        expect(s.probe.completed).toBe(12);
        for (const a of Object.values(s.accounts)) expect(a).toMatchObject({ attempts: 1, peakLuna: 0, peakNonLuna: 1 });
    });

    test('entry cap reports rejection separately from admitted failure', () => {
        const s = run(Array.from({ length: 1300 }, () => request()));
        expect(s.business).toMatchObject({ offered: 1300, admitted: 1200, rejected: 100 });
        expect(s.business.rejectionReasons.admission_congested).toBe(100);
        expect(s.invariants.conservation).toBe(true);
    });

    test('rolling RPM and class/total ceilings hold under a single-account image hotspot', () => {
        const events = Array.from({ length: 400 }, (_, i) => request({ atMs: i * 10, kind: 'image', preferredAccount: 'D1', pinAccount: true, firstMs: 0, durationMs: 1 }));
        events.push(request({ atMs: 60000, kind: 'image', preferredAccount: 'D1', pinAccount: true, firstMs: 0, durationMs: 1 }));
        const s = run(events);
        expect(s.accounts.D1.maxRollingRpm).toBe(180);
        // Queued overload expires after 20s; a new request can start at 60s.
        expect(s.accounts.D1.attempts).toBe(181);
        expect(s.business.failureReasons.queue_budget_exhausted).toBe(220);
        expect(s.invariants.violations).toEqual([]);
    });

    test('40s check starts at send after body and switches only while replay-safe', () => {
        const s = run([request({ bodyMs: 50000, firstMs: 55000, durationMs: 65000 })], { trace: true });
        const starts = s.trace.filter(e => e.event === 'start');
        expect(starts.map(e => e.atMs)).toEqual([50000, 90000]);
        expect(s.business.failureReasons.total_deadline).toBe(1);
        expect(s.retries.check40Switched).toBe(1);
    });

    test('same-instant cancellation and admission retain conservation', () => {
        const s = run([request({ cancelAfterMs: 0 })]);
        expect(s.business).toMatchObject({ offered: 1, admitted: 1, completed: 0, failed: 1, attempts: 0 });
        expect(s.invariants).toMatchObject({ conservation: true, pending: 0, violations: [] });
    });

    test('sanitized schema rejects identities, raw content, arbitrary fields, invalid times and retry lists', () => {
        for (const value of [request({ prompt: 'x' }), request({ preferredAccount: 'real' }), request({ atMs: -1 }), request({ durationMs: NaN }), request({ outcomes: ['complete', 'complete', 'complete'] })]) {
            expect(() => validateEvents([value])).toThrow();
        }
        expect(() => validateEvents([request()])).not.toThrow();
    });

    test('600 new Luna/minute for 30 virtual minutes excludes extra text and probes', () => {
        const events = syntheticEvents('baseline');
        expect(events.filter(e => e.kind === 'luna')).toHaveLength(18000);
        expect(events[0].atMs).toBe(0);
        expect(Math.max(...events.map(e => e.atMs))).toBeLessThan(1800000);
        expect(events).toEqual(syntheticEvents('baseline'));
        const s = run(events);
        expect(s.classes.luna.offered).toBe(18000);
        expect(s.classes.nonLuna.offered).toBe(2400);
        expect(s.classes.luna.completed).toBe(18000);
        expect(s.offeredLunaDuration).toMatchObject({ meanMs: 13490, p50Ms: 13370, p95Ms: 21490 });
        expect(s.invariants).toMatchObject({ conservation: true, outstandingSlots: 0, violations: [] });
    });

    test.each(SCENARIOS)('%s preserves all request outcomes and bounds attempts', scenario => {
        const s = run(syntheticEvents(scenario));
        expect(s.classes.luna.offered).toBe(18000);
        expect(s.business.attempts).toBeLessThanOrEqual(2 * s.business.admitted);
        expect(s.invariants).toMatchObject({ conservation: true, outstandingSlots: 0, violations: [] });
        expect(s.peaks.total).toBeLessThanOrEqual(214);
        expect(s.retries.peakConcurrent).toBeLessThanOrEqual(4);
        expect(Math.max(...Object.values(s.retries.peakConcurrentByExit))).toBeLessThanOrEqual(2);
        if (scenario === 'latency_12_32') expect(s.offeredLunaDuration).toMatchObject({ meanMs: 12320, p50Ms: 11680, p95Ms: 20100 });
        if (scenario === 'admission_burst') expect(s.business.failureReasons.queue_budget_exhausted).toBeGreaterThan(0);
    });
});
