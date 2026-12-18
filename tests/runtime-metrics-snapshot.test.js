import { RuntimeMetrics } from '../src/runtime/runtime-metrics.js';

jest.mock('../src/utils/mainland-country-policy.js', () => ({
    getMainlandPolicyStatus: () => ({ enabled: false, available: true })
}));

const REQUIRED_STAGES = [
    'providerFilterMs', 'keyQueueWaitMs', 'selectionComputeMs', 'redisLeaseMs',
    'elasticQueueWaitMs', 'availabilityRefreshMs', 'elasticAttemptCount',
    'selectionPlanFilterMs', 'selectionRankMs', 'selectionHydrateMs',
    'identityReadMs', 'identityPersistLockWaitMs', 'identityPersistIoMs',
    'requestConvertMs', 'systemPromptPersistMs', 'upstreamFirstByteMs',
    'clientFirstOutputMs', 'upstreamCompleteMs', 'responseFinalizeMs'
];
const EMPTY = { count: 0, p50: 0, p95: 0, p99: 0, max: 0 };

function createMetrics(options = {}) {
    return new RuntimeMetrics({
        sampleRate: 0,
        eventLoopDelay: { enable: jest.fn(), reset: jest.fn(), percentile: () => 0, max: 0 },
        sampleProcess: () => ({}),
        ...options
    });
}

describe('runtime metrics snapshot', () => {
    test('sorts each nonempty group once and reads each required stage once', () => {
        const metrics = createMetrics();
        const names = [...REQUIRED_STAGES, 'customStage', 'complete'];
        for (const [index, name] of names.entries()) {
            for (const value of [9, 2, 7, 1]) metrics.recordStage(name, index * 10 + value);
        }
        metrics.stageSamples.set('emptyCustom', []);
        const get = jest.spyOn(metrics.stageSamples, 'get');
        const sort = jest.spyOn(Array.prototype, 'sort');
        let sorts;
        let reads;
        let sortedGroups;
        try {
            metrics.snapshot();
            sorts = sort.mock.calls.length;
            reads = get.mock.calls.map(([name]) => name);
            sortedGroups = sort.mock.contexts.map(values => values[0]);
        } finally {
            sort.mockRestore();
            get.mockRestore();
        }
        expect(sorts).toBe(REQUIRED_STAGES.length + 2);
        expect(reads).toEqual(REQUIRED_STAGES);
        expect(sortedGroups).toEqual(names.map((_, index) => index * 10 + 1));
    });

    test.each([[], [7], [8, 2], [5, 0, 5, 2, 9], Array.from({ length: 101 }, (_, i) => 100 - i)])(
        'preserves nearest-rank percentiles, max and count for %#', (...values) => {
            const metrics = createMetrics();
            metrics.stageSamples.set('custom', []);
            for (const value of values) metrics.recordStage('custom', value);
            const sorted = [...values].sort((a, b) => a - b);
            const rank = p => sorted[Math.max(0, Math.ceil(values.length * p / 100) - 1)] ?? 0;
            const stages = metrics.snapshot().stages;
            expect(stages.custom ?? EMPTY).toEqual({
                count: values.length, p50: rank(50), p95: rank(95), p99: rank(99),
                max: values.length ? Math.max(...values) : 0
            });
            expect(stages.providerFilterMs).toEqual(EMPTY);
        }
    );

    test('keeps required field order followed by custom insertion order', () => {
        const metrics = createMetrics();
        metrics.recordStage('zCustom', 3);
        metrics.recordStage('responseFinalizeMs', 7);
        metrics.recordStage('aCustom', 1);
        const stages = metrics.snapshot().stages;
        expect(Object.keys(stages)).toEqual([...REQUIRED_STAGES, 'zCustom', 'aCustom']);
        expect(Object.keys(stages.zCustom)).toEqual(['count', 'p50', 'p95', 'p99', 'max']);
        expect(stages.responseFinalizeMs).toEqual({ count: 1, p50: 7, p95: 7, p99: 7, max: 7 });
    });

    test('does not reorder or replace samples and still evicts the oldest sample', () => {
        const metrics = createMetrics();
        const values = Array.from({ length: 10_000 }, (_, i) => 10_000 - i);
        for (const value of values) metrics.recordStage('providerFilterMs', value);
        const original = metrics.stageSamples.get('providerFilterMs');
        metrics.snapshot();
        metrics.snapshot();
        expect(metrics.stageSamples.get('providerFilterMs')).toBe(original);
        expect(original).toEqual(values);
        metrics.recordStage('providerFilterMs', 0);
        expect(original).toEqual([...values.slice(1), 0]);
        expect(metrics.snapshot().stages.providerFilterMs.max).toBe(9999);
    });

    test('keeps sampling and delay reset order unchanged across repeated snapshots', () => {
        const events = [];
        const profiles = [];
        let now = 0;
        const random = jest.fn(() => 0.25);
        const metrics = createMetrics({
            now: () => now, sampleRate: 0.5, random, onProfile: p => profiles.push(p),
            eventLoopDelay: {
                enable: () => events.push('enable'), max: 3_000_000,
                percentile: p => { events.push(p); return p * 1e6; },
                reset: () => events.push('reset')
            },
            sampleProcess: () => { events.push('process'); return { rss: 42 }; }
        });
        const request = metrics.beginRequest();
        now = 10;
        request.end();
        const first = metrics.snapshot();
        expect(metrics.snapshot()).toEqual(first);
        expect(events).toEqual(['enable', 95, 99, 'reset', 'process', 95, 99, 'reset', 'process']);
        expect(first.process.eventLoopDelay).toEqual({ p95: 95, p99: 99, max: 3 });
        expect(profiles).toHaveLength(1);
        expect(random).toHaveBeenCalledTimes(1);
        expect(first.stages.complete).toEqual({ count: 1, p50: 10, p95: 10, p99: 10, max: 10 });
    });
});
