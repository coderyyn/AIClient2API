// Offline only: no Docker, Redis, /proc, network, credentials or application config.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fields = [
    'host.memAvailableBytes', 'host.swapUsedBytes', 'host.psiMemoryFullAvg10', 'disk.availableBytes',
    'container.usageBytes', 'container.limitBytes', 'container.restartCount',
    'redis.usedMemoryBytes', 'redis.usedMemoryRssBytes', 'redis.maxmemoryBytes',
    'redis.memNotCountedForEvictBytes', 'redis.aofBufferBytes', 'redis.currentCowBytes',
    'redis.aofCurrentSizeBytes', 'redis.aofBaseSizeBytes', 'redis.evictedKeys',
    'runtime.inFlight', 'runtime.queueDepth', 'runtime.bigObjectUsedBytes', 'runtime.bigObjectBudgetBytes',
    'history.oomRecordCount'
];
const valueAt = (object, field) => field.split('.').reduce((value, key) => value?.[key], object);
const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const range = values => values.length ? { samples: values.length, min: Math.min(...values), max: Math.max(...values) } : { samples: 0, min: null, max: null };

export function normalize(sample) {
    if (!sample || !['local-drill', 'historical', 'synthetic'].includes(sample.provenance)) throw new Error('explicit provenance required');
    if (typeof sample.timestamp !== 'string' || !Number.isFinite(Date.parse(sample.timestamp))) throw new Error('valid timestamp required');
    if (typeof sample.series !== 'string' || !/^[a-z0-9-]{1,48}$/.test(sample.series)) throw new Error('explicit sanitized series required; never mix containers');
    const result = { timestamp: new Date(sample.timestamp).toISOString(), provenance: sample.provenance, series: sample.series };
    for (const field of fields) {
        const value = valueAt(sample, field);
        if (value === undefined || value === null) continue;
        if (!numeric(value)) throw new Error(`invalid numeric field: ${field}`);
        result[field] = value;
    }
    for (const field of ['container.oomKilled']) {
        const value = valueAt(sample, field);
        if (value === undefined || value === null) continue;
        if (typeof value !== 'boolean') throw new Error(`invalid boolean field: ${field}`);
        result[field] = value;
    }
    const exitCode = sample.container?.exitCode;
    if (exitCode !== undefined && exitCode !== null) {
        if (!Number.isInteger(exitCode) || exitCode < 0) throw new Error('invalid container.exitCode');
        result['container.exitCode'] = exitCode;
    }
    if (sample.processes !== undefined) {
        if (!Array.isArray(sample.processes) || sample.processes.length > 128) throw new Error('invalid processes');
        for (const key of ['rssBytes', 'heapUsedBytes', 'heapTotalBytes', 'externalBytes', 'arrayBuffersBytes']) {
            const values = sample.processes.map(process => process[key]);
            if (values.some(value => value !== undefined && value !== null && !numeric(value))) throw new Error(`invalid process ${key}`);
            // Partial inventories must not masquerade as a total.
            if (values.length && values.every(numeric)) result[`processSum.${key}`] = values.reduce((sum, value) => sum + value, 0);
        }
        result.processCount = sample.processes.length;
    }
    const limit = result['container.limitBytes'], usage = result['container.usageBytes'];
    if (limit > 0 && numeric(usage)) result.containerHeadroomBytes = limit - usage;
    const maxmemory = result['redis.maxmemoryBytes'], used = result['redis.usedMemoryBytes'], excluded = result['redis.memNotCountedForEvictBytes'];
    if (maxmemory > 0 && numeric(used) && numeric(excluded)) result.redisAccountedHeadroomBytes = maxmemory - Math.max(0, used - excluded);
    return result;
}

// This particular existing incident collector stores /proc/meminfo in MiB
// (integer KiB // 1024), not raw KiB. Import only the reviewed numeric fields.
export function importIncident(record) {
    if (!numeric(record?.at)) throw new Error('invalid historical at');
    const memory = record.memory;
    if (!memory || !['MemAvailable', 'SwapTotal', 'SwapFree'].every(key => numeric(memory[key]))) throw new Error('invalid historical memory');
    if (memory.SwapFree > memory.SwapTotal) throw new Error('invalid historical swap');
    const full = String(record.memoryPressure || '').match(/(?:^|\n)full avg10=([\d.]+)/);
    return {
        timestamp: new Date(record.at * 1000).toISOString(), provenance: 'historical', series: 'host-incident',
        host: { memAvailableBytes: memory.MemAvailable * 1048576, swapUsedBytes: (memory.SwapTotal - memory.SwapFree) * 1048576,
            ...(full ? { psiMemoryFullAvg10: Number(full[1]) } : {}) },
        ...(numeric(record.disk) ? { disk: { availableBytes: record.disk } } : {}),
        ...(Array.isArray(record.oom) ? { history: { oomRecordCount: record.oom.length } } : {})
    };
}

export function summarize(samples) {
    if (!Array.isArray(samples) || !samples.length || samples.length > 10000) throw new Error('1..10000 samples required');
    const groups = new Map();
    for (const sample of samples.map(normalize)) {
        const key = `${sample.provenance}/${sample.series}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(sample);
    }
    return {
        schemaVersion: 1,
        conclusion: 'observations only; missing evidence is unknown; no production OOM root cause or safe capacity inferred',
        groups: [...groups].map(([series, rows]) => {
            rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
            const keys = [...new Set(rows.flatMap(row => Object.keys(row)))].filter(key => !['timestamp', 'provenance', 'series', 'container.oomKilled', 'container.exitCode'].includes(key));
            const metrics = Object.fromEntries(keys.map(key => [key, range(rows.map(row => row[key]).filter(value => typeof value === 'number' && Number.isFinite(value)))]));
            const oomKnown = rows.filter(row => row['container.oomKilled'] !== undefined);
            const exitsKnown = rows.filter(row => row['container.exitCode'] !== undefined);
            return { series, samples: rows.length, first: rows[0].timestamp, last: rows.at(-1).timestamp, metrics,
                oomKilled: { knownSamples: oomKnown.length, trueSamples: oomKnown.filter(row => row['container.oomKilled']).length },
                exit137: { knownSamples: exitsKnown.length, samples: exitsKnown.filter(row => row['container.exitCode'] === 137).length },
                limitations: ['sampling gaps are unknown', 'process RSS sum can double-count shared pages', 'arrayBuffers is included in external; do not add them', 'Redis maxmemory is not its cgroup/RSS limit', 'Docker working-set usage and raw cgroup usage may differ; keep one measurement method per series'] };
        })
    };
}

export function readInput(file, incident = false) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('input must be a file <=16 MiB; use bounded sanitized snapshots');
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    let values;
    if (incident) values = [importIncident(JSON.parse(text))];
    else {
        try { const parsed = JSON.parse(text); values = Array.isArray(parsed) ? parsed : [parsed]; }
        catch { values = text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
    }
    return values;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const args = process.argv.slice(2);
        if (!args.length || args.length % 2) throw new Error('usage: node scripts/ops/luna-memory-report.mjs (--input SNAPSHOT.json[l] | --incident-json REVIEWED_INCIDENT.json)...');
        const samples = [];
        for (let i = 0; i < args.length; i += 2) {
            if (!['--input', '--incident-json'].includes(args[i])) throw new Error('unknown input option');
            samples.push(...readInput(args[i + 1], args[i] === '--incident-json'));
        }
        console.log(JSON.stringify(summarize(samples), null, 2));
    } catch (error) {
        // Do not print arbitrary file contents or JSON.parse's input excerpts.
        console.error(error instanceof SyntaxError ? 'Memory report failed: invalid JSON input' : `Memory report failed: ${error.message}`);
        process.exitCode = 1;
    }
}
