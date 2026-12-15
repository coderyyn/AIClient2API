import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, summarize, importIncident } from '../scripts/ops/luna-memory-report.mjs';

const row = (overrides = {}) => ({ timestamp: '2026-12-15T03:00:00Z', provenance: 'synthetic', series: 'api-cgroup', ...overrides });
test('incomplete evidence stays unknown and exit 137 alone is not an OOM verdict', () => {
    const report = summarize([row({ container: { exitCode: 137 } })]).groups[0];
    assert.deepEqual(report.oomKilled, { knownSamples: 0, trueSamples: 0 });
    assert.deepEqual(report.exit137, { knownSamples: 1, samples: 1 });
    assert.equal(report.metrics.containerHeadroomBytes, undefined);
    assert.throws(() => summarize([]));
});
test('headroom uses simultaneous pairs; no limits are invented', () => {
    const report = summarize([
        row({ container: { usageBytes: 90, limitBytes: 100 }, redis: { usedMemoryBytes: 80, maxmemoryBytes: 100, memNotCountedForEvictBytes: 10 } }),
        row({ timestamp: '2026-12-15T03:00:01Z', container: { usageBytes: 120, limitBytes: 200 } }),
        row({ container: { usageBytes: 300, limitBytes: 0 } })
    ]).groups[0];
    assert.deepEqual(report.metrics.containerHeadroomBytes, { samples: 2, min: 10, max: 80 });
    assert.deepEqual(report.metrics.redisAccountedHeadroomBytes, { samples: 1, min: 30, max: 30 });
    assert.equal(normalize(row({ container: { usageBytes: 120, limitBytes: 100 } })).containerHeadroomBytes, -20);
});
test('synthetic, history and different containers never share an aggregate', () => {
    assert.equal(summarize([row(), row({ provenance: 'historical' }), row({ series: 'redis-cgroup' })]).groups.length, 3);
    assert.throws(() => normalize(row({ provenance: 'unknown' })));
    assert.throws(() => normalize(row({ series: 'credential@example.invalid' })));
    assert.throws(() => normalize(row({ container: { usageBytes: -1 } })));
    assert.throws(() => normalize(row({ container: { oomKilled: 'false' } })));
});
test('process arrayBuffers is reported separately from containing external; partial RSS is not a total', () => {
    const result = normalize(row({ processes: [{ rssBytes: 100, externalBytes: 40, arrayBuffersBytes: 30 }, { externalBytes: 20, arrayBuffersBytes: 10 }] }));
    assert.equal(result['processSum.rssBytes'], undefined);
    assert.equal(result['processSum.externalBytes'], 60);
    assert.equal(result['processSum.arrayBuffersBytes'], 40);
    assert.equal(result.processCount, 2);
});
test('reviewed historical MiB snapshots import selected fields only, with no false negative OOM claim', () => {
    const imported = importIncident({ at: 1797303600, memory: { MemAvailable: 3, SwapTotal: 4, SwapFree: 2 }, memoryPressure: 'some avg10=0.30\nfull avg10=0.20', disk: 7, oom: [], token: 'never-emit-this', top: ['private command'] });
    assert.equal(imported.host.memAvailableBytes, 3 * 1048576);
    assert.equal(imported.host.swapUsedBytes, 2 * 1048576);
    assert.equal(imported.host.psiMemoryFullAvg10, 0.2);
    assert.ok(!JSON.stringify(summarize([imported])).includes('never-emit-this'));
    assert.deepEqual(summarize([imported]).groups[0].oomKilled, { knownSamples: 0, trueSamples: 0 });
    assert.throws(() => importIncident({ at: 1, memory: { MemAvailable: 1, SwapTotal: 1, SwapFree: 2 } }));
});
