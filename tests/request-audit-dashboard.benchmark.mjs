// Isolated, synthetic, upstream-free benchmark. Default: about 2-4 minutes.
// node tests/request-audit-dashboard.benchmark.mjs [--baseline-only]
//   [--records 32527] [--seconds 8] [--rate 150] [--rounds 2]
//   [--pages 8] [--poll-ms 1000] [--ready-timeout-ms 60000]
// No production config, plugin bootstrap, environment credentials or dependencies.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { RequestAuditStore } from '../src/plugins/request-audit/audit-store.js';

function options() {
  const args = process.argv.slice(2);
  const out = { records: 32527, seconds: 8, rate: 150, rounds: 2, pages: 8,
    pollMs: 1000, readyTimeoutMs: 60000, baselineOnly: false };
  const names = { '--records': 'records', '--seconds': 'seconds', '--rate': 'rate',
    '--rounds': 'rounds', '--pages': 'pages', '--poll-ms': 'pollMs',
    '--ready-timeout-ms': 'readyTimeoutMs' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--baseline-only') { out.baselineOnly = true; continue; }
    const name = names[args[i]];
    assert(name, `Unknown argument: ${args[i]}`);
    const value = Number(args[++i]);
    assert(Number.isFinite(value) && value > 0, `Invalid ${name}`);
    out[name] = value;
  }
  for (const name of ['records', 'rate', 'rounds', 'pages', 'pollMs', 'readyTimeoutMs']) {
    assert(Number.isInteger(out[name]), `${name} must be an integer`);
  }
  assert(out.records <= 200000 && out.rate <= 1000 && out.pages <= 32
    && out.rounds <= 5 && out.seconds <= 30 && out.readyTimeoutMs <= 120000,
  'Short local benchmark limits exceeded');
  return out;
}
const config = options();
const models = ['gpt-6.1-sol', 'gemini-3.5-flash', 'claude-sonnet-4-5', 'gpt-image-1'];
const providers = ['openai-codex-oauth', 'gemini-antigravity', 'claude-custom', 'openaiResponses-custom'];
const keyHash = i => `sha256:${String(i % 12).padStart(16, '0')}`;
const round = n => Number(n.toFixed(3));
function stats(values) {
  if (!values.length) return { samples: 0, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const q = p => round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]);
  return { samples: sorted.length, p50: q(.5), p95: q(.95), p99: q(.99), max: q(1) };
}
function fixture(i, timestamp, prefix) {
  const modelIndex = i % models.length, failed = i % 17 === 0, retry = i % 7 === 0;
  const model = models[modelIndex], provider = providers[modelIndex];
  const event = {
    version: 1, eventId: `${prefix}:e:${i}`, requestId: `${prefix}:r:${i}`,
    timestamp: new Date(timestamp).toISOString(),
    potluckKey: { present: true, hash: keyHash(i), prefix: 'synthetic-only' },
    request: { model, requestedModel: model, plannedModel: model, outboundModel: model,
      upstreamResponseModel: model, toProvider: provider,
      path: modelIndex === 3 ? '/v1/images/generations' : '/v1/responses', method: 'POST' },
    account: { providerUuidHash: `sha256:${String(i % 24).padStart(16, '0')}` },
    status: { outcome: failed ? 'upstream_error' : 'success', httpStatus: failed ? 429 : 200,
      errorClass: failed ? 'rate_limit' : null },
    response: { httpStatus: failed ? 429 : 200, durationMs: 50 + i % 3000,
      completed: true, bytes: 1024 + i % 40000, hasImageResult: modelIndex === 3 && !failed },
    usage: { promptTokens: 1200, cachedTokens: 800, completionTokens: 300,
      reasoningTokens: 80, totalTokens: 1500, cacheHitRatio: 2 / 3 },
    cost: { usd: .003, actualUsd: .003, estimatedUsd: 0, pricingSource: 'synthetic' },
    routing: { retryCount: retry ? 1 : 0, providerQueueWaitMs: i % 30 },
    attempts: Array.from({ length: retry ? 2 : 1 }, (_, n) => ({ sequence: n + 1,
      providerType: provider, outboundModel: model, durationMs: 50 + i % 1000,
      status: failed || (retry && n === 0) ? 'error' : 'success',
      httpStatus: failed || (retry && n === 0) ? 429 : 200 })),
    syntheticMetadata: { note: 'Generated diagnostics padding; contains no prompt, image or credential.' }
  };
  // Vary sizes around 3 KiB without retaining a full in-memory historical dataset.
  event.syntheticMetadata.padding = 'x'.repeat(Math.max(0,
    3072 + (i % 5 - 2) * 128 - Buffer.byteLength(JSON.stringify(event)) - 13));
  return event;
}
const descriptor = event => ({ timestamp: Date.parse(event.timestamp), model: event.request.model,
  provider: event.request.toProvider, keyHash: event.potluckKey.hash });

// Serialize real appendBatch calls: this is a synthetic asynchronous audit queue,
// not the production runtime-hook spool. Report both queues separately.
function auditWriter(store, rows) {
  let pending = [], pendingBytes = 0, active = false, timer = null, error = null;
  let enqueued = 0, appended = 0, bytes = 0, maxEvents = 0, maxBytes = 0;
  const appendMs = [], lagMs = [];
  const snapshot = () => ({ events: enqueued - appended, bytes: pendingBytes });
  async function flush() {
    timer = null;
    if (active || error || !pending.length) return;
    active = true;
    const batch = pending.splice(0, 64), start = performance.now();
    try {
      const result = await store.appendBatch(batch.map(item => item.event));
      assert.equal(result.appended, batch.length, 'All queued audit events must be written');
      appended += result.appended;
      const now = performance.now();
      for (const item of batch) { pendingBytes -= item.bytes; lagMs.push(now - item.at); }
      appendMs.push(now - start);
    } catch (caught) { error = caught; }
    finally { active = false; if (pending.length && !error) timer = setTimeout(flush, 0); }
  }
  return {
    enqueue(event) {
      const size = Buffer.byteLength(JSON.stringify(event)) + 1;
      rows.push(descriptor(event));
      pending.push({ event, bytes: size, at: performance.now() });
      pendingBytes += size; bytes += size; enqueued++;
      maxEvents = Math.max(maxEvents, enqueued - appended);
      maxBytes = Math.max(maxBytes, pendingBytes);
      if (!active && !timer && !error) timer = setTimeout(flush, 10);
    },
    snapshot,
    async drain() {
      const deadline = performance.now() + 30000, start = performance.now();
      while (active || pending.length || timer) {
        if (error) throw error;
        assert(performance.now() < deadline, 'Audit writer failed to drain within 30s');
        await sleep(10);
      }
      if (error) throw error;
      assert.equal(appended, enqueued, 'Audit enqueue/append counts differ');
      return { enqueued, appended, bytes, maxEvents, maxBytes, final: snapshot(),
        drainMs: round(performance.now() - start), appendMs: stats(appendMs),
        enqueueToAppendMs: stats(lagMs) };
    }
  };
}

function validateSnapshot(result) {
  assert(result && result.version !== undefined && result.summary && result.meta,
    'Dashboard response contract is incomplete');
  assert(Number.isFinite(Date.parse(result.since)) && Number.isFinite(Date.parse(result.until)),
    'Dashboard must return valid since/until');
  assert(Array.isArray(result.points), 'Dashboard points must be an array');
  assert(Number.isInteger(result.summary.requests) && result.summary.requests >= 0);
}
function expectedCount(rows, result, query) {
  const since = Date.parse(result.since), until = Date.parse(result.until);
  return rows.filter(row => row.timestamp >= since && row.timestamp < until
    && (!query.model || row.model === query.model)
    && (!query.provider || row.provider === query.provider)
    && (!query.keyHash || row.keyHash === query.keyHash)).length;
}
const complete = result => !result.meta.partial && !result.meta.updating && !result.meta.stale
  && Number(result.meta.backlogBytes || 0) === 0;
async function ready(board, query, rows, timeout = config.readyTimeoutMs) {
  const start = performance.now();
  // A cached snapshot may be self-consistent but end before the latest append.
  // Require its time horizon to advance past every event before claiming catch-up.
  const latestTimestamp = rows.reduce((latest, row) => Math.max(latest, row.timestamp), -Infinity);
  let calls = 0, result;
  do {
    result = await board.query('overview', query); calls++;
    validateSnapshot(result);
    if (complete(result) && Date.parse(result.until) > latestTimestamp
      && result.summary.requests === expectedCount(rows, result, query)) {
      return { ms: round(performance.now() - start), calls, requests: result.summary.requests,
        version: result.version, meta: result.meta };
    }
    await sleep(250);
  } while (performance.now() - start < timeout);
  throw new Error(`Dashboard did not catch up: ${JSON.stringify({ query,
    expected: expectedCount(rows, result, query), actual: result.summary.requests, meta: result.meta })}`);
}
function pageQueries(kind) {
  if (kind === 'mixed-pages') return Array.from({ length: config.pages }, (_, i) => [
    { minutes: 20 }, { minutes: 60 }, { minutes: 360 },
    { minutes: 360, model: models[0] }, { minutes: 60, keyHash: keyHash(1) },
    { minutes: 360, provider: providers[2] },
    { minutes: 20, model: models[3] }, { minutes: 360, keyHash: keyHash(0), model: models[0] }
  ][i % 8]);
  return Array.from({ length: kind === 'same-pages' ? config.pages : 1 }, () => ({ minutes: 360 }));
}

async function dashboardActor(board, queries, stopped) {
  const queryMs = [], sameQueryBursts = [];
  let calls = 0, errors = 0, maxBacklogBytes = 0, maxScannedBytes = 0;
  let firstCompleteMetaMs = null, lastMeta = null;
  const start = performance.now();
  do {
    const began = performance.now();
    const responses = await Promise.all(queries.map(async query => {
      const at = performance.now(); calls++;
      const result = await board.query('overview', query);
      queryMs.push(performance.now() - at);
      validateSnapshot(result);
      maxBacklogBytes = Math.max(maxBacklogBytes, Number(result.meta.backlogBytes || 0));
      maxScannedBytes = Math.max(maxScannedBytes, Number(result.meta.scannedBytes || 0));
      lastMeta = result.meta;
      if (complete(result) && firstCompleteMetaMs === null) firstCompleteMetaMs = round(performance.now() - start);
      return result;
    })).catch(error => { errors++; throw error; });
    if (queries.length > 1 && queries.every(q => JSON.stringify(q) === JSON.stringify(queries[0]))) {
      sameQueryBursts.push({ calls: responses.length, uniqueSnapshotObjects: new Set(responses).size,
        uniqueVersions: new Set(responses.map(r => JSON.stringify(r.version))).size });
    }
    if (stopped()) break;
    await sleep(Math.max(1, config.pollMs - (performance.now() - began)));
  } while (!stopped());
  return { calls, errors, queryMs: stats(queryMs), firstCompleteMetaMs, maxBacklogBytes,
    maxScannedBytes, lastMeta, sameQueryBursts,
    coalescingEvidence: sameQueryBursts.length
      ? 'uniqueSnapshotObjects=1 demonstrates shared returned snapshots; versions alone do not prove one physical scan'
      : 'not applicable' };
}

async function fixedRate(origin, agent, seconds, rate, idPrefix) {
  const count = Math.max(1, Math.floor(seconds * rate)), start = performance.now();
  const responseMs = [], arrivalToResponseMs = [], schedulingLagMs = [], jobs = [];
  let responses = 0;
  for (let i = 0; i < count; i++) {
    const target = start + i * 1000 / rate;
    const wait = target - performance.now();
    if (wait > 0) await sleep(wait);
    const sent = performance.now();
    schedulingLagMs.push(Math.max(0, sent - target));
    jobs.push(new Promise((resolve, reject) => {
      const req = http.get(`${origin}/synthetic/${idPrefix}/${i}`, { agent }, res => {
        res.resume();
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, 200);
            responses++; responseMs.push(performance.now() - sent);
            arrivalToResponseMs.push(performance.now() - target); resolve();
          } catch (error) { reject(error); }
        });
        res.on('error', reject);
      });
      req.setTimeout(15000, () => req.destroy(new Error('Loopback request timeout')));
      req.on('error', reject);
    }));
    // Attach rejection handlers immediately, even if a later launch is delayed.
    jobs.at(-1).catch(() => {});
  }
  await Promise.all(jobs);
  assert.equal(responses, count, 'All scheduled loopback requests must finish');
  return { scheduled: count, responses, elapsedMs: round(performance.now() - start),
    achievedRps: round(count * 1000 / (performance.now() - start)),
    responseMs: stats(responseMs), arrivalToResponseMs: stats(arrivalToResponseMs),
    schedulingLagMs: stats(schedulingLagMs) };
}

async function runScenario(kind, AuditDashboard, root) {
  const dir = path.join(root, kind), rows = [];
  const store = new RequestAuditStore({ dir, archiveDir: path.join(dir, 'archived-large'),
    maxFileBytes: 32 * 1024 * 1024 });
  const seedEnd = Date.now() - 5000, seedStart = seedEnd - 358 * 60000;
  let seedBytes = 0;
  for (let i = 0; i < config.records; i += 256) {
    const events = Array.from({ length: Math.min(256, config.records - i) }, (_, j) => {
      const index = i + j;
      const event = fixture(index, seedStart + index / Math.max(1, config.records - 1)
        * (seedEnd - seedStart), 'seed');
      seedBytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      rows.push(descriptor(event)); return event;
    });
    assert.equal((await store.appendBatch(events)).appended, events.length);
  }
  const writer = auditWriter(store, rows), agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  let serverRequests = 0, board = null;
  const server = http.createServer((_req, res) => {
    writer.enqueue(fixture(config.records + serverRequests++, Date.now(), 'live'));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const results = [], queries = pageQueries(kind);
  try {
    if (kind !== 'off' && kind !== 'cold-start') {
      board = new AuditDashboard({ dir: store.dir, archiveDir: store.archiveDir });
      for (const query of queries) await ready(board, query, rows);
    }
    for (let n = 0; n < config.rounds; n++) {
      await fixedRate(origin, agent, 1, config.rate, `warmup-${n}`);
      await writer.drain();
      if (kind === 'cold-start') { await board?.close(); board = null; }
      const loop = monitorEventLoopDelay({ resolution: 10 }); loop.enable();
      const utilization = performance.eventLoopUtilization(), rssStart = process.memoryUsage().rss;
      let rssPeak = rssStart, queuePeakEvents = 0, queuePeakBytes = 0, stopped = false;
      const sampler = setInterval(() => {
        rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
        const backlog = writer.snapshot();
        queuePeakEvents = Math.max(queuePeakEvents, backlog.events);
        queuePeakBytes = Math.max(queuePeakBytes, backlog.bytes);
      }, 50);
      // Launch traffic before construction/query to include cold startup contention.
      const traffic = fixedRate(origin, agent, config.seconds, config.rate, `round-${n}`);
      if (kind === 'cold-start') board = new AuditDashboard({ dir: store.dir, archiveDir: store.archiveDir });
      const polling = board ? dashboardActor(board, queries, () => stopped) : Promise.resolve(null);
      polling.catch(() => {});
      let load, dashboard, trafficError, pollingError, loopUtilization;
      try { load = await traffic; }
      catch (error) { trafficError = error; }
      finally {
        stopped = true;
        rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
        loopUtilization = performance.eventLoopUtilization(utilization).utilization;
        clearInterval(sampler); loop.disable();
      }
      try { dashboard = await polling; } catch (error) { pollingError = error; }
      if (trafficError || pollingError) throw trafficError || pollingError;
      const write = await writer.drain();
      const loopDelayMs = { p50: round(loop.percentile(50) / 1e6), p95: round(loop.percentile(95) / 1e6),
        p99: round(loop.percentile(99) / 1e6), max: round(loop.max / 1e6) };
      // Final exact counts distinguish a stale cache from actual completed catch-up.
      const catchup = [];
      if (board) for (const query of queries) catchup.push({ query, ...await ready(board, query, rows) });
      const result = { round: n + 1, load, dashboard, catchup, writer: write,
        eventLoop: { delayMs: loopDelayMs, utilization: round(loopUtilization) },
        rss: { startBytes: rssStart, peakBytes: rssPeak, endBytes: process.memoryUsage().rss,
          sampledEveryMs: 50 }, measuredQueuePeak: { events: queuePeakEvents, bytes: queuePeakBytes } };
      results.push(result);
      console.error(JSON.stringify({ scenario: kind, round: n + 1, responseP99Ms: load.responseMs.p99,
        loopP99Ms: loopDelayMs.p99, auditAppended: write.appended, dashboardCalls: dashboard?.calls || 0 }));
    }
    const audit = await writer.drain();
    assert.equal(serverRequests, audit.appended, 'HTTP handler and audit append counts differ');
    // Read back persisted data using the real store, including rotated archives.
    let persisted = 0;
    for (const file of await store.listFiles()) for await (const _event of store.readEvents(file)) persisted++;
    assert.equal(persisted, config.records + serverRequests, 'Persisted audit count differs');
    return { scenario: kind, seed: { records: config.records, bytes: seedBytes,
      averageBytes: round(seedBytes / config.records), spanMinutes: 358,
      files: (await store.listFiles()).length }, serverRequests, persisted, results };
  } finally {
    agent.destroy();
    await new Promise(resolve => server.close(resolve));
    try { await writer.drain(); } finally { await board?.close(); }
  }
}

const root = await mkdtemp(path.join(os.tmpdir(), 'request-audit-dashboard-bench-'));
let report;
try {
  // The baseline does not load the dashboard.
  const AuditDashboard = config.baselineOnly ? null
    : (await import('../src/runtime/audit-dashboard.js')).AuditDashboard;
  const scenarios = config.baselineOnly ? ['off']
    : ['off', 'cold-start', 'refresh-one', 'same-pages', 'mixed-pages'];
  report = { generatedAt: new Date().toISOString(), node: process.version, platform: process.platform,
    config, notes: [
      'Synthetic loopback traffic and real RequestAuditStore; no upstream requests or production configs.',
      'Historical timestamps cover ~6h with a small boundary margin; every scenario uses a fresh store.',
      'Warmup is excluded from measured HTTP latency. Write totals are cumulative and include warmup.',
      'RSS includes V8 retention, client/server, synthetic queue and dashboard; scenario order can affect RSS.',
      'responseMs starts at actual launch; arrivalToResponseMs includes fixed-rate scheduling delay.',
      'writer is a serialized synthetic queue; dashboard meta.backlogBytes is a separate read backlog.',
      'No timing thresholds. Small custom runs are smoke tests, not reliable P99 estimates.',
      'Snapshot identity is coalescing evidence; physical I/O deduplication requires backend counters.'
    ], scenarios: [] };
  for (const kind of scenarios) report.scenarios.push(await runScenario(kind, AuditDashboard, root));
  const baseline = report.scenarios[0].results;
  report.comparison = report.scenarios.map(item => ({ scenario: item.scenario,
    rounds: item.results.map((result, i) => ({ round: i + 1,
      responseP95DeltaMs: round(result.load.responseMs.p95 - baseline[i].load.responseMs.p95),
      responseP99DeltaMs: round(result.load.responseMs.p99 - baseline[i].load.responseMs.p99),
      arrivalP99DeltaMs: round(result.load.arrivalToResponseMs.p99 - baseline[i].load.arrivalToResponseMs.p99),
      loopP99DeltaMs: round(result.eventLoop.delayMs.p99 - baseline[i].eventLoop.delayMs.p99) })) }));
} finally {
  // Only remove the uniquely-created OS temporary directory, even on failure.
  assert(path.dirname(root) === path.resolve(os.tmpdir())
    && path.basename(root).startsWith('request-audit-dashboard-bench-'));
  await rm(root, { recursive: true });
}
report.cleanedTemporaryDirectory = true;
console.log(JSON.stringify(report, null, 2));
