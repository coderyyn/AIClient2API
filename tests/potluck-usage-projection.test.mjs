import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { ProjectionMutationQueue } from '../src/runtime/projection-mutation-queue.js';

const file = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(file));

async function scenario(name, dir) {
    process.chdir(dir);
    mkdirSync('configs', { recursive: true });
    Object.assign(process.env, {
        USAGE_EVENT_DB_PATH: path.join(dir, 'usage.sqlite'), USAGE_PROJECTION_ENABLED: 'true',
        USAGE_PROJECTION_PRODUCER_EPOCH: 'synthetic-stable-epoch', RUNTIME_WORKER_ROLE: 'control',
        RUNTIME_MULTI_WORKER_ENABLED: 'true', RUNTIME_WORKER_ID: 'synthetic-control',
        RUNTIME_DEPLOYMENT_EPOCH: `synthetic:${path.basename(dir)}`
    });
    const { initializeUsageProjectionCompatibility, usageProjectionDigest, usageCounterBaseline } = await import('../src/runtime/usage-projection-migration.js');
    if (!existsSync(process.env.USAGE_EVENT_DB_PATH)) {
        if (name === 'existing-baseline') writeFileSync('configs/api-potluck-keys.json', JSON.stringify({ keys: {
            'synthetic-existing-key': { id: 'synthetic-existing-key', name: 'synthetic-existing', enabled: true,
                dailyLimit: 100, monthlyUsdLimit: 0, totalTokens: 100, totalUsage: 7 }
        } }));
        const initial = new Database(process.env.USAGE_EVENT_DB_PATH);
        const baseline = name === 'existing-baseline' ? {
            potluck: usageCounterBaseline(JSON.parse(readFileSync('configs/api-potluck-keys.json', 'utf8')).keys), modelSummary: {}
        } : null;
        const baselineHash = usageProjectionDigest(baseline || { synthetic: true });
        let manifest = null;
        if (['quota-history', 'channel-cache-rollover', 'existing-baseline'].includes(name)) {
            const cutoff = Date.now() - (name === 'existing-baseline' ? 0 : 3 * 24 * 60 * 60 * 1000);
            manifest = {
                producerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH, previousEpoch: 'synthetic-old',
                cutoff: new Date(cutoff).toISOString(), baselineHash,
                sourceFence: { streamHash: baselineHash, spoolHash: baselineHash, bridgeHash: baselineHash, admissionStopped: true, oldProducersStopped: true },
                samples: [2, 1].map(seconds => ({ at: new Date(cutoff - seconds * 1000).toISOString(),
                    baselineHash, writerStopped: true, flushComplete: true, inFlight: 0, pendingProjections: 0,
                    durablePending: 0, spooled: 0, unacked: 0, redisPending: 0, persistenceBacklog: 0, runtimeSpooled: 0
                }))
            };
        }
        initializeUsageProjectionCompatibility(initial, {
            producerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH, baselineHash, baseline, manifest, hasLegacyState: name === 'existing-baseline'
        });
        initial.close();
    }
    const { createRuntimeCoordination } = await import('../src/runtime/runtime-coordination.js');
    const coordination = createRuntimeCoordination();
    const { initApiService, getProviderPoolManager } = await import('../src/services/service-manager.js');
    const lateManager = ['late-manager', 'missing-manager'].includes(name);
    const initializeManager = async () => {
        const { admitProviderFile } = await import('../src/runtime/provider-runtime-admission.js');
        const file = path.join(dir, 'configs', 'test-pools.json');
        if (!existsSync(file)) writeFileSync(file, '{}');
        const { pools, proof } = await admitProviderFile({ file, role: 'control' });
        return initApiService({ providerPools: pools, MODEL_PROVIDER: 'openai-codex-oauth' }, false,
            { coordination, persistenceEnabled: false, runtimeAdmission: proof });
    };
    if (!lateManager) await initializeManager();
    const { default: plugin } = await import('../src/plugins/api-potluck/index.js');
    const keys = await import('../src/plugins/api-potluck/key-manager.js');
    const { PluginManager } = await import('../src/core/plugin-manager.js');
    if (lateManager) {
        assert.equal(getProviderPoolManager(), null);
        // A monthly-limited key makes init's republish resolve coordination before manager creation.
        await keys.createKey('synthetic-startup', 100, { monthlyUsdLimit: 100 });
    }
    await plugin.init({ API_POTLUCK_PERSIST_INTERVAL: name === 'timer-after-publish-fault' ? 15 : 60_000, API_POTLUCK_MAX_DIRTY_AGE: 60_000 });
    if (lateManager) {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(getProviderPoolManager(), null);
        if (name === 'late-manager') await initializeManager();
    }
    const existing = JSON.parse(readFileSync('configs/api-potluck-keys.json', 'utf8')).keys;
    const id = Object.keys(existing)[0] || (await keys.createKey('synthetic-isolated', 100, { monthlyUsdLimit: 0 })).id;
    const manager = new PluginManager();
    plugin._enabled = true;
    manager.plugins.set(plugin.name, plugin);
    const db = plugin.usageProjection.store.db;
    const day = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const reserve = request => coordination.reservePotluckDailyQuota(id, 100, day, request);
    const makeEvent = (eventId, request, total, reservationId, hookName = 'onContentGenerated') => ({
        eventId, hookName, usageProducerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH,
        sourceWorkerId: 'synthetic-worker', createdAt: new Date().toISOString(), args: [{
            requestId: request, _monitorRequestId: request, potluckApiKey: id,
            potluckQuotaReservationId: reservationId, potluckQuotaMode: 'distributed-strict',
            toProvider: 'openai-codex-oauth', model: 'synthetic-model',
            _runtimeUsage: { prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total },
            response: { httpStatus: 200 }
        }]
    });
    const project = (events, signal) => manager.executeUsageProjectionBatch(plugin.name, events, { signal });
    const tokens = async () => (await keys.getKey(id)).totalTokens;
    const quota = () => coordination.getPotluckDailyQuota(id, day);
    let report;
    let modelPlugin;
    try {
        if (lateManager) {
            modelPlugin = (await import('../src/plugins/model-usage-stats/index.js')).default;
            await modelPlugin.init({});
            modelPlugin._enabled = true;
            manager.plugins.set(modelPlugin.name, modelPlugin);
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH });
            const reservation = await reserve('synthetic-startup-request');
            assert.ok(reservation.reservationId);
            const content = makeEvent('synthetic-startup-content', 'synthetic-startup-request', 3, reservation.reservationId);
            const completed = makeEvent('synthetic-startup-completed', 'synthetic-startup-request', 5, reservation.reservationId, 'onRequestCompleted');
            let fatals = 0;
            const projector = new RuntimeUsageProjector({ store,
                executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args),
                onFatalProjectionError() { fatals++; }
            });
            try {
                await store.appendBatch([content, completed]);
                await projector.schedule();
                if (name === 'missing-manager') {
                    assert.equal(fatals, 1);
                    assert.match(projector.fatalError.message, /Potluck quota coordination unavailable/);
                    assert.equal((await store.snapshot()).pending, 2);
                    assert.equal(await tokens(), 0);
                    assert.deepEqual(await quota(), { admitted: 0, reserved: 1 });
                } else {
                    assert.equal(fatals, 0, projector.fatalError?.stack);
                    assert.equal((await store.snapshot()).pending, 0);
                    assert.equal(await tokens(), 5);
                    assert.equal((await keys.getKey(id)).totalUsage, 1);
                    assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
                    assert.equal((await project([content, completed])).failed.length, 0);
                    assert.equal(await tokens(), 5);
                    assert.equal((await keys.getKey(id)).totalUsage, 1);
                }
                report = { scenario: name, fatalCalls: fatals, pending: (await store.snapshot()).pending, tokens: await tokens(), quota: await quota() };
            } finally { await projector.close({ drain: false }); await store.close(); }
        } else if (name === 'codex-stream-late') {
            const first = await reserve('cancel');
            const abort = makeEvent('cancel-end', 'cancel', 0, first.reservationId, 'onRequestCompleted');
            abort.args[0].response.clientAborted = true;
            assert.equal((await project([abort])).failed.length, 0);
            const late = makeEvent('cancel-content', 'cancel', 15, first.reservationId);
            late.args[0].isStream = true;
            const next = await reserve('success');
            const good = makeEvent('success-content','success',3,next.reservationId);
            for (const batch of [[late,good],[good,late]]) {
                assert.equal((await project(batch)).failed.length,0);
                assert.equal(await tokens(),3);
                assert.equal((await keys.getKey(id)).todayUsage,1);
                assert.deepEqual(await quota(),{admitted:1,reserved:0});
                assert.equal(db.prepare("SELECT count(*) AS n FROM potluck_quota_receipts WHERE status='released'").get().n,1);
            }
            report = { retainedRelease:true };
        } else if (name.startsWith('codex-stream-')) {
            const request = `synthetic-${name}`;
            const { reservationId } = await reserve(request);
            assert.ok(reservationId);
            assert.deepEqual(await quota(), { admitted: 0, reserved: 1 });
            const completed = makeEvent(`${request}-completed`, request, 15, reservationId, 'onRequestCompleted');
            const releasing = name === 'codex-stream-release';
            Object.assign(completed.args[0].response, {
                codexStreamSettlement: releasing ? 'release' : 'settle',
                ...(releasing ? {} : { clientAborted: true })
            });
            const assertState = async () => {
                const expected = releasing ? 0 : 1;
                assert.equal(await tokens(), expected * 15);
                const key = await keys.getKey(id);
                assert.equal(key.totalUsage, expected);
                assert.equal(key.todayUsage, expected);
                assert.equal(key.todayTotalTokens, expected * 15);
                assert.deepEqual(await quota(), { admitted: expected, reserved: 0 });
                const counters = JSON.parse(db.prepare('SELECT counters_json FROM potluck_usage_counters').get().counters_json);
                assert.equal(counters.totalUsage, expected);
                assert.equal(counters.totalTokens, expected * 15);
                const watermarks = db.prepare('SELECT usage_json FROM potluck_request_watermarks').all();
                assert.equal(watermarks.length, expected);
                if (expected) assert.equal(JSON.parse(watermarks[0].usage_json).totalTokens, 15);
                assert.equal(db.prepare('SELECT COALESCE(SUM(success_count), 0) AS n FROM potluck_request_rate_buckets').get().n, 0,
                    'stream release and client cancellation must never count as successful requests');
                const receipt = db.prepare('SELECT status FROM potluck_quota_receipts').get().status;
                assert.ok((releasing ? ['released'] : ['settled', 'already-settled']).includes(receipt), receipt);
            };
            if (releasing) {
                // HTTP 200 and observed tokens cannot turn a release into billable usage.
                // No onContentGenerated event is emitted for this request.
                assert.equal((await project([completed])).failed.length, 0);
                await assertState();
                assert.equal((await project([completed, completed])).failed.length, 0);
            } else {
                const content = makeEvent(`${request}-content`, request, 15, reservationId);
                assert.equal(Object.hasOwn(content.args[0].response, 'codexStreamSettlement'), false);
                const events = name.endsWith('content-first') ? [content, completed] : [completed, content];
                if (name.includes('-batch-')) {
                    assert.equal((await project([...events, ...events])).failed.length, 0);
                } else {
                    for (const event of events) {
                        assert.equal((await project([event])).failed.length, 0);
                        await assertState();
                    }
                }
                await assertState();
                // Replaying the exact event IDs in reverse order must remain idempotent.
                assert.equal((await project([...events].reverse())).failed.length, 0);
            }
            await assertState();
            report = { scenario: name, tokens: await tokens(), requests: (await keys.getKey(id)).totalUsage, quota: await quota() };
        } else if (name === 'channel-cache-rollover') {
            const { readSqliteRowsForDates } = await import('../src/plugins/api-potluck/ledger-range-stats.js');
            const midnight = Date.parse(day + 'T00:00:00+08:00');
            const prior = new Date(midnight - 1000).toISOString().slice(0, 10);
            const { reservationId } = await reserve('rollover');
            const post = async (id, offset, prompt, cached, output) => {
                const row = makeEvent(id, 'rollover', prompt + output, reservationId, offset < 0 ? 'onContentGenerated' : 'onRequestCompleted');
                row.createdAt = new Date(midnight + offset).toISOString();
                Object.assign(row.args[0], { toProvider: 'openaiResponses-custom', model: 'gpt-6.3-astra',
                    providerUuid: 'api', _runtimeUsage: { prompt_tokens: prompt, completion_tokens: output,
                        total_tokens: prompt + output, cached_tokens: cached } });
                assert.equal((await project([row])).failed.length, 0);
            };
            await post('early', -1000, 260000, 100000, 100);
            await post('late', 1000, 300000, 260000, 1000);
            await post('duplicate', 2000, 300000, 260000, 1000);
            const rows = readSqliteRowsForDates(process.env.USAGE_EVENT_DB_PATH, [prior, day], {});
            assert.equal(rows.length, 2);
            const before = rows.find(r => r.date === prior), after = rows.find(r => r.date === day);
            assert.equal(before.usage.cachedTokens, 100000);
            assert.equal(after.usage.cachedTokens, 160000);
            assert.ok(Math.abs(before.cost.actualUsd - 0.822) < 1e-10);
            assert.ok(Math.abs(after.cost.actualUsd - 0.086) < 1e-10);
            assert.ok(Math.abs((await keys.getKey(id)).cost.usd - 0.908) < 1e-10);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            report = { rows: rows.length };
        } else if (name === 'channel-correction') {
            const { readSqliteRowsForDates } = await import('../src/plugins/api-potluck/ledger-range-stats.js');
            const usd = () => readSqliteRowsForDates(process.env.USAGE_EVENT_DB_PATH, [day], {})
                .reduce((sum, row) => sum + row.cost.actualUsd, 0);
            const { reservationId } = await reserve('late');
            const postedAt = Date.now();
            const post = async (id, provider, output, terminal, second = 0) => {
                const row = makeEvent(id, 'late', 300000 + output, reservationId, terminal ? 'onRequestCompleted' : 'onContentGenerated');
                row.createdAt = new Date(postedAt + second * 1000).toISOString();
                Object.assign(row.args[0], { toProvider: provider, model: 'gpt-6.3-astra', providerUuid: provider,
                    accountEmail: 'late@example.invalid', _runtimeUsage: { prompt_tokens: 300000,
                        completion_tokens: output, total_tokens: 300000 + output, cached_tokens: 260000 } });
                assert.equal((await project([row])).failed.length, 0);
            };
            await post('first', 'openai-codex-oauth', 1000, false);
            assert.ok(Math.abs(usd() - 0.464) < 1e-10);
            await post('terminal', 'openaiResponses-custom', 1000, true);
            assert.ok(Math.abs(usd() - 0.908) < 1e-10);
            await post('reordered', 'openai-codex-oauth', 1000, false);
            assert.ok(Math.abs(usd() - 0.908) < 1e-10);
            await post('more', 'openaiResponses-custom', 1100, true, 2);
            assert.ok(Math.abs(usd() - 0.914) < 1e-10);
            await post('smaller-terminal', 'openai-codex-oauth', 1000, true, 3);
            assert.ok(Math.abs(usd() - 0.914) < 1e-10);
            await post('older-terminal', 'openai-codex-oauth', 1100, true, 1);
            assert.ok(Math.abs(usd() - 0.914) < 1e-10);
            assert.equal((await keys.getKey(id)).totalUsage, 1);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            report = { usd: usd() };
        } else if (name === 'channel-pricing') {
            const { readSqliteRowsForDates, createLedgerRangeAggregator } = await import('../src/plugins/api-potluck/ledger-range-stats.js');
            const model = 'gpt-6.3-astra-fast';
            const sample = async (request, provider, inputs) => {
                const { reservationId } = await reserve(request);
                for (const [index, input] of inputs.entries()) {
                    const row = makeEvent(request + index, request, input + 1000, reservationId, index ? 'onRequestCompleted' : 'onContentGenerated');
                    Object.assign(row.args[0], { toProvider: provider, model: 'gpt-6.3-astra', usagePricingModel: model,
                        providerUuid: provider, accountEmail: 'same@example.invalid',
                        _runtimeUsage: { prompt_tokens: input, completion_tokens: 1000, total_tokens: input + 1000, cached_tokens: 260000 } });
                    assert.equal((await project([row, row])).failed.length, 0);
                }
            };
            await sample('synthetic-sub', 'openai-codex-oauth', [300000]);
            await sample('synthetic-key', 'openaiResponses-custom', [260000, 300000, 280000]);
            await sample('synthetic-short', 'openaiResponses-custom', [260000]);
            const rows = readSqliteRowsForDates(process.env.USAGE_EVENT_DB_PATH, [day], {});
            const aggregator = createLedgerRangeAggregator();
            rows.forEach(row => aggregator.addRow(row));
            const result = aggregator.result();
            assert.equal(result.summary.requestCount, 3);
            assert.equal(result.summary.cost.estimatedPriceTokens, 0);
            assert.ok(Math.abs(result.models[model].cost.actualUsd - 3.032) < 1e-10);
            assert.ok(Math.abs((await keys.getKey(id)).cost.usd - 3.032) < 1e-10);
            assert.ok(Math.abs(keys.getKeyMonthlyUsd(id) - 2.144) < 1e-10);
            assert.deepEqual(await quota(), { admitted: 3, reserved: 0 });
            report = { requestCount: result.summary.requestCount, usd: result.summary.cost.usd };
        } else if (name === 'existing-baseline') {
            assert.equal(await tokens(), 100);
            const reservation = await reserve('synthetic-first-new-epoch');
            assert.equal((await project([makeEvent('synthetic-first-new', 'synthetic-first-new-epoch', 3, reservation.reservationId)])).failed.length, 0);
            assert.equal(await tokens(), 103);
            assert.equal((await keys.getKey(id)).totalUsage, 8);
            assert.equal((await project([makeEvent('synthetic-next-new', 'synthetic-first-new-epoch', 5, reservation.reservationId)])).failed.length, 0);
            assert.equal(await tokens(), 105);
            assert.equal((await keys.getKey(id)).totalUsage, 8);
            report = { baseline: 100, firstNew: 103, maxDelta: 105, totalRequests: 8 };
        } else if (name === 'fault-and-delta') {
            const reservation = await reserve('synthetic-request');
            const event = makeEvent('synthetic-first', 'synthetic-request', 3, reservation.reservationId);
            const nativePrepare = db.prepare.bind(db);
            let injected;
            db.prepare = sql => {
                if (sql.includes('INSERT INTO potluck_usage_counters')) {
                    try { nativePrepare('SELECT * FROM synthetic_absent_table').get(); } catch (error) { injected = error; throw error; }
                }
                return nativePrepare(sql);
            };
            const failed = await project([event]);
            assert.equal(failed.error, injected);
            assert.equal(failed.error.code, 'SQLITE_ERROR');
            assert.equal(failed.requiresRestart, true);
            assert.equal(await tokens(), 0);
            for (const table of ['potluck_usage_history', 'potluck_applied_events', 'potluck_usage_counters', 'potluck_request_watermarks', 'potluck_quota_receipts']) {
                assert.equal(nativePrepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, table === 'potluck_usage_counters' ? 1 : 0, table);
            }
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            db.prepare = nativePrepare;
            assert.equal((await project([event])).failed.length, 0);
            assert.equal(await tokens(), 3);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            assert.equal((await project([event, event])).failed.length, 0);
            assert.equal(await tokens(), 3);
            const completed = makeEvent('synthetic-completed', 'synthetic-request', 5, reservation.reservationId, 'onRequestCompleted');
            assert.equal((await project([completed])).failed.length, 0);
            assert.equal(await tokens(), 5);
            assert.equal((await keys.getKey(id)).totalUsage, 1);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            assert.equal(JSON.parse(db.prepare('SELECT usage_json FROM potluck_request_watermarks').get().usage_json).totalTokens, 5);
            report = { rollbackTokens: 0, replayTokens: 3, completedTokens: 5, admitted: 1 };
        } else if (['fault-before-commit', 'fault-after-commit', 'fault-publish', 'fault-finalize'].includes(name)) {
            const reservation = await reserve('synthetic-phase-request');
            const event = makeEvent('synthetic-phase', 'synthetic-phase-request', 3, reservation.reservationId);
            const original = Object.assign(new Error(`synthetic ${name}`), { code: 'SYNTHETIC_PHASE' });
            const nativeExec = db.exec.bind(db);
            const publish = plugin.usageProjection.publish;
            const finalize = plugin.usageProjection.finalize;
            if (name.includes('commit')) db.exec = sql => {
                if (sql === 'COMMIT') {
                    if (name === 'fault-after-commit') nativeExec(sql);
                    throw original;
                }
                return nativeExec(sql);
            };
            if (name === 'fault-publish') plugin.usageProjection.publish = () => { throw original; };
            if (name === 'fault-finalize') plugin.usageProjection.finalize = async () => { throw original; };
            const result = await project([event]);
            assert.equal(result.error, original);
            assert.equal(result.requiresRestart, true);
            const committed = name !== 'fault-before-commit';
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM potluck_usage_counters').get().n, 1);
            assert.equal(db.prepare('SELECT revision FROM potluck_usage_counters').get().revision, committed ? 1 : 0);
            assert.equal(await tokens(), name === 'fault-finalize' ? 3 : 0);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            db.exec = nativeExec;
            plugin.usageProjection.publish = publish;
            plugin.usageProjection.finalize = finalize;
            // Reconstructing a fatal worker is required in service. For this
            // local assertion the next draft reloads the last committed counters.
            assert.equal((await project([event])).failed.length, 0);
            assert.equal(await tokens(), 3);
            await keys.resetKeyTokenStats(id); // finish must have released the mutation lease.
            assert.equal(await tokens(), 0);
            report = { phase: name, committed, admitted: 1, replayTokens: 3, resetAfterFailure: 0 };
        } else if (name === 'timer-after-publish-fault') {
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH });
            await store.snapshot();
            const first = await reserve('synthetic-stale-first');
            const second = await reserve('synthetic-stale-second');
            const event = makeEvent('synthetic-stale-second', 'synthetic-stale-second', 5, second.reservationId);
            writeFileSync(path.join(dir, 'synthetic-event.json'), JSON.stringify(event));
            const read = () => ({
                counter: JSON.parse(db.prepare('SELECT counters_json FROM potluck_usage_counters').get().counters_json).totalTokens,
                history: JSON.parse(db.prepare('SELECT day_json FROM potluck_usage_history').get().day_json).summary.totalTokens,
                models: JSON.parse(db.prepare('SELECT usage_json FROM potluck_usage_model_totals').get().usage_json).totalTokens,
                watermarks: db.prepare('SELECT usage_json FROM potluck_request_watermarks').all().reduce((n, row) => n + JSON.parse(row.usage_json).totalTokens, 0)
            });
            assert.equal((await project([makeEvent('synthetic-stale-first', 'synthetic-stale-first', 3, first.reservationId)])).failed.length, 0);
            await store.appendBatch([event]);
            plugin.usageProjection.publish = () => { throw new Error('synthetic committed publish failure'); };
            const nativeFail = store.failProjections.bind(store);
            let before;
            store.failProjections = async items => {
                before = read();
                await new Promise(resolve => setTimeout(resolve, 150));
                return nativeFail(items);
            };
            let fatalCalls = 0;
            const projector = new RuntimeUsageProjector({ store,
                executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args),
                onFatalProjectionError() { fatalCalls++; }
            });
            await projector.schedule();
            assert.equal(fatalCalls, 1);
            assert.equal(await tokens(), 3, 'injected publish intentionally leaves live behind');
            assert.deepEqual(before, { counter: 8, history: 8, models: 8, watermarks: 8 });
            assert.deepEqual(read(), before, 'real timer must never rewind committed SQL');
            assert.equal(JSON.parse(readFileSync('configs/api-potluck-keys.json', 'utf8')).keys[id].totalTokens, 8);
            console.log(`RESULT ${JSON.stringify({ before, after: read(), staleLive: 3, durableJson: 8, fatalCalls })}`);
            process.exit(74);
        } else if (name === 'recover-stale-publish') {
            const event = JSON.parse(readFileSync(path.join(dir, 'synthetic-event.json'), 'utf8'));
            assert.equal(await tokens(), 8);
            assert.equal((await project([event])).failed.length, 0);
            assert.equal(await tokens(), 8);
            assert.equal(JSON.parse(db.prepare('SELECT day_json FROM potluck_usage_history').get().day_json).summary.totalTokens, 8);
            assert.equal(JSON.parse(db.prepare('SELECT usage_json FROM potluck_usage_model_totals').get().usage_json).totalTokens, 8);
            report = { restartedTokens: 8, history: 8, modelTotals: 8 };
        } else if (name === 'fault-ledger') {
            modelPlugin = (await import('../src/plugins/model-usage-stats/index.js')).default;
            await modelPlugin.init({}); modelPlugin._enabled = true; manager.plugins.set(modelPlugin.name, modelPlugin);
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH });
            const reservation = await reserve('synthetic-ledger-request');
            const event = makeEvent('synthetic-ledger', 'synthetic-ledger-request', 3, reservation.reservationId);
            let projector;
            try {
                await store.appendBatch([event]);
                const originalComplete = store.completeProjections.bind(store);
                const original = new Error('synthetic ledger ACK lost');
                store.completeProjections = async () => { throw original; };
                let fatals = 0;
                projector = new RuntimeUsageProjector({ store,
                    executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args),
                    onFatalProjectionError(error) { fatals++; assert.equal(error, original); }
                });
                await projector.schedule();
                assert.equal(fatals, 1);
                assert.equal(await tokens(), 3);
                assert.equal((await store.snapshot()).pending, 1);
                await projector.close({ drain: false });
                store.completeProjections = originalComplete;
                projector = new RuntimeUsageProjector({ store,
                    executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args)
                });
                await projector.schedule();
                assert.equal(await tokens(), 3);
                assert.equal((await store.snapshot()).pending, 0);
                report = { fatalCalls: fatals, pendingBeforeReplay: 1, pendingAfterReplay: 0, tokens: 3 };
            } finally { await projector?.close({ drain: false }); await store.close(); }
        } else if (name === 'crash-before-publish') {
            const reservation = await reserve('synthetic-crash-request');
            const event = makeEvent('synthetic-crash', 'synthetic-crash-request', 3, reservation.reservationId);
            // Only synthetic files inside the test tmpdir, never a real key.
            writeFileSync(path.join(dir, 'synthetic-event.json'), JSON.stringify(event));
            plugin.usageProjection.publish = () => process.exit(73);
            await project([event]);
            assert.fail('must exit after real SQL commit');
        } else if (name === 'recover-before-publish') {
            const event = JSON.parse(readFileSync(path.join(dir, 'synthetic-event.json'), 'utf8'));
            assert.equal(await tokens(), 3, 'durable counters must restore stale JSON before replay');
            // Durable receipt proves the already committed settlement even if Redis disappears.
            coordination.settlePotluckDailyQuota = () => { assert.fail('committed quota receipt must avoid another settlement'); };
            assert.equal((await project([event])).failed.length, 0);
            const next = makeEvent('synthetic-crash-next', 'synthetic-crash-request', 5, event.args[0].potluckQuotaReservationId);
            assert.equal((await project([next])).failed.length, 0);
            assert.equal(await tokens(), 5);
            assert.equal((await keys.getKey(id)).totalUsage, 1);
            report = { restoredBeforeReplay: 3, nextEventTokens: 5, requests: 1 };
        } else if (name === 'quota-history') {
            const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
            const yesterdayDay = new Date(yesterday.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
            const historical = makeEvent('synthetic-history', 'synthetic-history-request', 3, `${yesterdayDay}:synthetic-expired`);
            historical.createdAt = yesterday.toISOString();
            assert.equal((await project([historical])).failed.length, 0);
            assert.equal((await project([historical])).failed.length, 0);
            assert.equal(await tokens(), 3);
            assert.equal((await keys.getKey(id)).todayUsage, 0);
            assert.equal((await keys.getKey(id)).todayTotalTokens, 0);
            assert.deepEqual(await quota(), { admitted: 0, reserved: 0 });
            assert.equal(db.prepare('SELECT status FROM potluck_quota_receipts').get().status, 'expired-history');
            const unknown = makeEvent('synthetic-old-format-missing', 'synthetic-unknown-request', 5, 'synthetic-old-opaque-reservation');
            unknown.createdAt = yesterday.toISOString();
            assert.equal((await project([unknown])).error.code, 'POTLUCK_QUOTA_RESERVATION_MISSING');
            const reservation = await reserve('synthetic-legacy-request');
            const oldId = 'synthetic-legacy-opaque';
            await coordination.redis.command(['RENAME', `${coordination.namespace}:potluck:reservation:${reservation.reservationId}`, `${coordination.namespace}:potluck:reservation:${oldId}`]);
            assert.equal((await project([makeEvent('synthetic-legacy-present', 'synthetic-legacy-request', 2, oldId)])).failed.length, 0);
            assert.equal(await tokens(), 5);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            report = { historicalTodayUsage: 0, historicalTodayTokens: 0, expired: 'expired-history', unknownLegacy: 'pending', liveLegacy: 'settled' };
        } else if (name === 'cancel-prepare') {
            const reservation = await reserve('synthetic-cancel-request');
            const event = makeEvent('synthetic-cancel', 'synthetic-cancel-request', 3, reservation.reservationId);
            const controller = new AbortController();
            await coordination.redis.command(['CLIENT', 'PAUSE', '250', 'ALL']);
            const projecting = project([event], controller.signal);
            setTimeout(() => controller.abort(new Error('synthetic prepare cancelled')), 20);
            const result = await projecting;
            assert.equal(result.error, controller.signal.reason);
            assert.equal(result.retryable, true);
            assert.equal(await tokens(), 0);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM potluck_usage_counters').get().n, 1);
            assert.equal(db.prepare('SELECT revision FROM potluck_usage_counters').get().revision, 0);
            await keys.resetKeyTokenStats(id);
            assert.equal((await project([event])).failed.length, 0);
            assert.equal(await tokens(), 3);
            assert.deepEqual(await quota(), { admitted: 1, reserved: 0 });
            report = { cancelledBeforeSql: true, successorReset: true, replayTokens: 3, admitted: 1 };
        } else if (name === 'reset-and-missing') {
            const reservation = await reserve('synthetic-reset-request');
            const event = makeEvent('synthetic-reset-first', 'synthetic-reset-request', 3, reservation.reservationId);
            await coordination.redis.command(['CLIENT', 'PAUSE', '250', 'ALL']);
            const start = performance.now();
            const phases = [];
            const nativeExec = db.exec.bind(db);
            db.exec = sql => { phases.push({ sql, ms: performance.now() - start }); return nativeExec(sql); };
            const projection = project([event]);
            await new Promise(resolve => setTimeout(resolve, 20));
            let resetReturned = false;
            const resetting = keys.resetKeyTokenStats(id).then(() => { resetReturned = true; });
            await new Promise(resolve => setTimeout(resolve, 20));
            assert.equal(resetReturned, false);
            assert.equal((await projection).failed.length, 0);
            await resetting;
            assert.equal(await tokens(), 0);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM potluck_request_watermarks').get().n, 1);
            assert.ok(db.prepare('SELECT 1 FROM potluck_applied_events WHERE event_id=?').get(event.eventId));
            assert.equal((await project([makeEvent('synthetic-reset-next', 'synthetic-reset-request', 5, reservation.reservationId)])).failed.length, 0);
            assert.equal(await tokens(), 2, 'reset retains max watermark; only new delta applies');
            const missing = makeEvent('synthetic-missing', 'synthetic-missing-request', 7, `${day}:synthetic-absent`);
            const result = await project([missing]);
            assert.equal(result.error.code, 'POTLUCK_QUOTA_RESERVATION_MISSING');
            assert.equal(await tokens(), 2);
            assert.equal(db.prepare('SELECT 1 FROM potluck_applied_events WHERE event_id=?').get(missing.eventId), undefined);
            report = { phases, resetTokens: 0, deltaAfterReset: 2, missing: result.error.code };
        } else throw new Error('Unknown scenario');
    } finally {
        await modelPlugin?.destroy();
        await plugin.destroy();
        getProviderPoolManager()?.shutdownRefreshQueue();
        await coordination.redis.close();
    }
    console.log(`RESULT ${JSON.stringify(report)}`);
}

if (process.argv[2] === '--scenario') {
    await scenario(process.argv[3], process.argv[4]);
} else {
    const available = Boolean(process.env.REDIS_URL);
    function run(name, dir, expected = 0) {
        const result = spawnSync(process.execPath, [file, '--scenario', name, dir], {
            cwd: root, env: process.env, encoding: 'utf8', timeout: 20_000
        });
        assert.equal(result.status, expected, `${name}: ${result.stderr}\n${result.stdout}`);
        const line = result.stdout.split('\n').find(value => value.startsWith('RESULT '));
        return line ? JSON.parse(line.slice(7)) : null;
    }
    test('cancelled queue waiter cannot let its successor overtake the active lease', async () => {
        const queue = new ProjectionMutationQueue();
        const first = await queue.acquire();
        const abort = new AbortController();
        const second = queue.acquire(abort.signal);
        abort.abort(new Error('synthetic queued cancellation'));
        await assert.rejects(second, error => error === abort.signal.reason);
        let thirdRan = false;
        const third = queue.run(() => { thirdRan = true; });
        await Promise.resolve(); await Promise.resolve();
        assert.equal(thirdRan, false);
        first(); first();
        await third;
        assert.equal(thirdRan, true);
    });
    for (const name of ['codex-stream-late','codex-stream-release', 'codex-stream-separate-completed-first', 'codex-stream-separate-content-first',
        'codex-stream-batch-completed-first', 'codex-stream-batch-content-first',
        'late-manager', 'missing-manager', 'channel-pricing', 'channel-correction', 'channel-cache-rollover', 'existing-baseline', 'fault-and-delta', 'reset-and-missing', 'fault-before-commit', 'fault-after-commit', 'fault-publish', 'fault-finalize', 'fault-ledger', 'quota-history', 'cancel-prepare']) {
        test(`real Potluck + SQLite + Redis: ${name}`, { skip: !available }, t => {
            const dir = mkdtempSync(path.join(tmpdir(), 'potluck-projection-'));
            t.after(() => rmSync(dir, { recursive: true }));
            assert.ok(run(name, dir));
        });
    }
    test('real process crash after SQL commit restores counters and request max before JSON/publish', { skip: !available }, t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'potluck-projection-'));
        t.after(() => rmSync(dir, { recursive: true }));
        run('crash-before-publish', dir, 73);
        assert.deepEqual(run('recover-before-publish', dir), { restoredBeforeReplay: 3, nextEventTokens: 5, requests: 1 });
    });
    test('real timer during delayed fatal ledger ACK cannot overwrite newer SQL after publish failure', { skip: !available }, t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'potluck-projection-'));
        t.after(() => rmSync(dir, { recursive: true }));
        const first = run('timer-after-publish-fault', dir, 74);
        assert.deepEqual(first.after, { counter: 8, history: 8, models: 8, watermarks: 8 });
        assert.deepEqual(run('recover-stale-publish', dir), { restartedTokens: 8, history: 8, modelTotals: 8 });
    });
}
