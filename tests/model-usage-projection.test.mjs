import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, promises as pfs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';

const file = fileURLToPath(import.meta.url);
async function scenario(name, dir) {
    process.chdir(dir); mkdirSync('configs', { recursive: true });
    Object.assign(process.env, { USAGE_PROJECTION_ENABLED: 'true', USAGE_PROJECTION_PRODUCER_EPOCH: 'synthetic-model-epoch',
        RUNTIME_WORKER_ROLE: 'control', RUNTIME_WORKER_ID: 'synthetic-model-control', USAGE_EVENT_DB_PATH: path.join(dir, 'usage.sqlite') });
    if (name === 'legacy-hooks') process.env.USAGE_PROJECTION_ENABLED = 'false';
    if (!existsSync(process.env.USAGE_EVENT_DB_PATH)) {
        const migration = await import('../src/runtime/usage-projection-migration.js');
        const initial = new Database(process.env.USAGE_EVENT_DB_PATH);
        migration.initializeUsageProjectionCompatibility(initial, { producerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH,
            baselineHash: migration.usageProjectionDigest({ synthetic: true }) });
        initial.close();
    }
    const { default: plugin } = await import('../src/plugins/model-usage-stats/index.js');
    const stats = await import('../src/plugins/model-usage-stats/stats-manager.js');
    const { PluginManager } = await import('../src/core/plugin-manager.js');
    if (name === 'startup-failure') {
        const broken = new Database(process.env.USAGE_EVENT_DB_PATH);
        broken.exec('CREATE TABLE model_usage_meta(singleton INTEGER PRIMARY KEY)'); broken.close();
        const manager = new PluginManager(); manager.plugins.set(plugin.name, plugin);
        manager.plugins.set('api-potluck', (await import('../src/plugins/api-potluck/index.js')).default);
        manager.loadConfig = async () => { manager.pluginsConfig = { plugins: { [plugin.name]: { enabled: true } } }; };
        const init = plugin.init;
        let nativeError;
        plugin.init = async function (config) { try { return await init.call(this, config); } catch (error) { nativeError = error; throw error; } };
        let original;
        await assert.rejects(manager.initAll({}), error => { original = error; return error.code === 'SQLITE_ERROR'; });
        assert.equal(original, nativeError);
        assert.equal(manager.initialized, false); assert.equal(plugin._enabled, false);
        await assert.rejects(stats.getStats(), error => error.code === 'SQLITE_ERROR');
        const { closeModelUsageStore } = await import('../src/plugins/model-usage-stats/sqlite-store.js'); closeModelUsageStore();
        console.log(`RESULT ${JSON.stringify({ initialized: false, emptyFallback: false, code: original.code })}`);
        return;
    }
    await plugin.init({ MODEL_USAGE_STATS_PERSIST_DEBOUNCE_MS: ['json-order', 'timer-after-publish'].includes(name) ? 15 : 60_000 });
    const manager = new PluginManager(); plugin._enabled = true; manager.plugins.set(plugin.name, plugin);
    const db = plugin.usageProjection?.store.db;
    const attempt = (id, total, extra = {}) => ({ attemptId: id, sequence: 1, status: 'success',
        model: 'synthetic-model', toProvider: 'openaiResponses-custom', providerUuid: 'synthetic-account',
        usage: { promptTokens: total, completionTokens: 0, reasoningTokens: 0, totalTokens: total, cachedTokens: 0 }, ...extra });
    const event = (id, attempts, hookName = 'onContentGenerated') => ({ eventId: id, hookName,
        usageProducerEpoch: process.env.USAGE_PROJECTION_PRODUCER_EPOCH, sourceWorkerId: 'synthetic-worker', createdAt: new Date().toISOString(),
        args: [{ requestId: 'synthetic-request', _monitorRequestId: 'synthetic-request', _runtimeUsageAttempts: attempts }] });
    const project = events => manager.executeUsageProjectionBatch(plugin.name, events);
    const current = () => stats.getStats();
    const tokens = async () => (await current()).summary.totalTokens;
    let report;
    let potluckPlugin;
    let originalSetTimeout, releasePersistenceTimer;
    try {
        if (['ledger-ack', 'timer-after-publish'].includes(name)) {
            potluckPlugin = (await import('../src/plugins/api-potluck/index.js')).default;
            await potluckPlugin.init({}); potluckPlugin._enabled = true; manager.plugins.set(potluckPlugin.name, potluckPlugin);
        }
        if (name === 'channel-pricing') {
            const { estimateUsageCost } = await import('../src/plugins/api-potluck/cost-estimator.js');
            const model = 'gpt-6.3-astra';
            for (const [id, total] of [['long', 300000], ['short', 1000]]) {
                const item = event('synthetic-' + id, [attempt(id, total, { model })]);
                item.args[0].requestId = item.args[0]._monitorRequestId = id;
                assert.equal((await project([item])).failed.length, 0);
            }
            const day = Object.values((await current()).daily)[0];
            const account = Object.values(day.accounts)[0];
            const amount = estimateUsageCost(account.models[model], model, { provider: account.provider });
            assert.ok(Math.abs(amount.actualUsd - 4.808) < 1e-10);
            assert.equal(amount.estimatedPriceTokens, 0);
            report = { usd: amount.usd };
        } else if (name === 'availability') {
            const missing = new PluginManager(); missing.loadConfig = async () => {};
            await assert.rejects(missing.initAll({}), error => error.code === 'USAGE_PROJECTION_PLUGIN_REQUIRED');
            assert.equal(missing.initialized, false);
            const disabled = new PluginManager(); disabled.loadConfig = async () => {
                disabled.pluginsConfig = { plugins: { 'model-usage-stats': { enabled: false } } };
            };
            disabled.plugins.set(plugin.name, plugin);
            disabled.plugins.set('api-potluck', (await import('../src/plugins/api-potluck/index.js')).default);
            await assert.rejects(disabled.initAll({}), error => error.code === 'USAGE_PROJECTION_PLUGIN_REQUIRED');
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH });
            await store.appendBatch([event('synthetic-unavailable', [attempt('synthetic-unavailable-attempt', 3)])]);
            manager.plugins.delete(plugin.name);
            let acknowledgements = 0;
            const complete = store.completeProjections.bind(store);
            store.completeProjections = async items => { acknowledgements++; return complete(items); };
            let fatal;
            const projector = new RuntimeUsageProjector({ store, executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args),
                onFatalProjectionError(error) { fatal = error; } });
            await projector.schedule();
            assert.equal(fatal.code, 'USAGE_PROJECTION_PLUGIN_REQUIRED'); assert.equal(acknowledgements, 0);
            assert.equal((await store.snapshot()).pending, 1);
            await projector.close({ drain: false }); await store.close();
            delete process.env.RUNTIME_WORKER_ROLE;
            const standalone = new PluginManager(); standalone.loadConfig = async () => {};
            await assert.rejects(standalone.initAll({}), error => error.code === 'USAGE_PROJECTION_PLUGIN_REQUIRED');
            process.env.USAGE_PROJECTION_ENABLED = 'false';
            const legacy = new PluginManager(); legacy.loadConfig = async () => {};
            legacy.plugins.set('api-potluck', { name: 'api-potluck', async init() { throw new Error('synthetic legacy init failure'); } });
            await legacy.initAll({}); assert.equal(legacy.initialized, true);
            process.env.USAGE_PROJECTION_ENABLED = 'true';
            const execution = new PluginManager(); execution.runtimeRole = 'execution'; execution.loadConfig = async () => {};
            await execution.initAll({}); assert.equal(execution.initialized, true);
            process.env.RUNTIME_WORKER_ROLE = 'control';
            report = { missingAndDisabledRejected: true, acknowledgements: 0, pending: 1, legacyTolerated: true, executionSkipped: true };
        } else if (name === 'legacy-hooks') {
            assert.equal(plugin.usageProjection, undefined);
            const metadata = { requestId: 'synthetic-legacy', model: 'synthetic-model', toProvider: 'openaiResponses-custom', providerUuid: 'synthetic-account' };
            await plugin.hooks.onUnaryResponse({ ...metadata, nativeResponse: { usage: { prompt_tokens: 3, completion_tokens: 0, total_tokens: 3 } } });
            await plugin.hooks.onContentGenerated({ ...metadata, _monitorRequestId: metadata.requestId });
            assert.equal(await tokens(), 3); await stats.flushStatsPersistence();
            assert.equal(JSON.parse(readFileSync('configs/model-usage-stats.json', 'utf8')).summary.totalTokens, 3);
            await stats.resetTokenStats(); assert.equal(await tokens(), 0); assert.equal((await current()).summary.requestCount, 1);
            report = { legacyHooksTokens: 3, legacyResetTokens: 0, requestsRetained: 1 };
        } else if (name === 'attempts-and-hooks') {
            const attempts = [attempt('synthetic-a', 3), attempt('synthetic-empty-failure', 0, { sequence: 2, status: 'failed' }),
                attempt('synthetic-failed-with-usage', 2, { sequence: 3, status: 'failed' }),
                attempt('synthetic-not-sent', 9, { sequence: 4, status: 'not_sent' }),
                attempt('synthetic-b', 4, { sequence: 5, model: 'synthetic-other', providerUuid: 'synthetic-account-b' })];
            const content = event('synthetic-content', attempts);
            content.args[0]._requestAuditLifecycle = true;
            assert.equal((await project([content])).failed.length, 0);
            assert.equal(await tokens(), 0);
            const completed = event('synthetic-completed', attempts, 'onRequestCompleted');
            assert.equal((await project([completed])).failed.length, 0);
            assert.equal(await tokens(), 9);
            assert.equal((await current()).summary.requestCount, 1);
            const view = await current();
            assert.equal(view.providers['openaiResponses-custom'].summary.totalTokens, 9);
            assert.equal(view.providers['openaiResponses-custom'].models['synthetic-model'].totalTokens, 5);
            assert.equal(view.providers['openaiResponses-custom'].models['synthetic-model'].requestCount, 1);
            assert.equal(view.accounts['openaiResponses-custom:synthetic-account'].summary.totalTokens, 5);
            assert.equal(view.accounts['openaiResponses-custom:synthetic-account-b'].summary.totalTokens, 4);
            assert.equal(Object.values(view.daily)[0].totalTokens, 9);
            assert.equal((stats.getAccountTokenUsageSummary('openaiResponses-custom', 'synthetic-account')).totalTokens, 5);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_usage_applied_events').get().n, 3);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_usage_account_event_rows').get().n, 3);
            assert.equal((await project([event('synthetic-repeat-content', attempts), completed])).failed.length, 0);
            assert.equal(await tokens(), 9);
            assert.equal((await current()).summary.requestCount, 1);
            report = { tokens: 9, requests: 1, attempts: 3 };
        } else if (name === 'partial-sql-and-pending') {
            const captured = attempt('synthetic-pending', 3);
            await plugin.hooks.onStreamChunk({ requestId: 'synthetic-request', usageAttempt: captured, nativeChunk: { usage: captured.usage } });
            const input = event('synthetic-pending-content', undefined);
            const nativePrepare = db.prepare.bind(db);
            let inject = true;
            let original;
            db.prepare = sql => {
                const statement = nativePrepare(sql);
                if (sql.includes('INSERT INTO model_usage_applied_events')) {
                    const nativeRun = statement.run.bind(statement);
                    statement.run = (...args) => {
                        const result = nativeRun(...args);
                        if (inject) try { nativePrepare('SELECT * FROM synthetic_absent').get(); } catch (error) { original = error; throw error; }
                        return result;
                    };
                }
                return statement;
            };
            const result = await project([input]);
            assert.equal(result.error, original); assert.equal(original.code, 'SQLITE_ERROR');
            assert.equal(await tokens(), 0);
            for (const table of ['model_usage_meta', 'model_usage_providers', 'model_usage_accounts', 'model_usage_daily', 'model_usage_account_event_rows', 'model_usage_applied_events']) {
                assert.equal(nativePrepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
            }
            assert.equal((await current()).summary.maxQps, 0);
            inject = false;
            assert.equal((await project([input])).failed.length, 0);
            assert.equal(await tokens(), 3, 'pending attempt must survive rollback');
            assert.equal((await project([event('synthetic-after-publish', undefined)])).failed.length, 0);
            assert.equal(await tokens(), 3, 'published pending attempt must be removed');
            report = { rollback: 0, pendingRecovered: 3, afterPublish: 3 };
        } else if (name === 'partial-sql-existing') {
            await project([event('synthetic-existing-first', [attempt('synthetic-existing-first-attempt', 3)])]);
            const before = await current();
            const nativePrepare = db.prepare.bind(db);
            // The cached event statement was prepared for the first request;
            // fail a later dynamic counters serialization statement instead.
            const apply = plugin.usageProjection.applySql;
            const original = new Error('synthetic partial model SQL on existing branches');
            plugin.usageProjection.applySql = draft => { apply(draft); throw original; };
            const failed = await project([event('synthetic-existing-next', [attempt('synthetic-existing-next-attempt', 5)])]);
            assert.equal(failed.error, original);
            const after = await current();
            for (const branch of ['summary', 'providers', 'accounts', 'daily']) {
                // Instantaneous rates advance with wall time; persisted token,
                // count and peak buckets must stay exactly at the published baseline.
                const normalize = value => JSON.parse(JSON.stringify(value, (key, item) => ['qps','tps','rpm'].includes(key) ? undefined : item));
                assert.deepEqual(normalize(after[branch]), normalize(before[branch]), branch);
            }
            assert.equal(JSON.parse(nativePrepare('SELECT summary_json FROM model_usage_meta').get().summary_json).totalTokens, 3);
            plugin.usageProjection.applySql = apply;
            report = { existingBranchesRemain: 3, rollbackAtomic: true };
        } else if (name === 'reset-fault') {
            const input = event('synthetic-seed', [attempt('synthetic-seed-attempt', 3)]);
            await project([input]);
            const nativeExec = db.exec.bind(db);
            const original = new Error('synthetic reset COMMIT fault');
            db.exec = sql => { if (sql === 'COMMIT') throw original; return nativeExec(sql); };
            await assert.rejects(stats.resetTokenStats(), error => error === original);
            assert.equal(await tokens(), 3);
            assert.equal(JSON.parse(db.prepare('SELECT summary_json FROM model_usage_meta').get().summary_json).totalTokens, 3);
            db.exec = nativeExec;
            await stats.resetTokenStats();
            assert.equal(await tokens(), 0); assert.equal((await current()).summary.requestCount, 1);
            await project([input]); assert.equal(await tokens(), 0);
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_usage_applied_events').get().n, 1);
            db.exec = sql => { if (sql === 'COMMIT') throw original; return nativeExec(sql); };
            await assert.rejects(stats.resetStats(), error => error === original);
            assert.equal((await current()).summary.requestCount, 1);
            db.exec = nativeExec;
            await stats.resetStats(); assert.equal((await current()).summary.requestCount, 0);
            await project([input]); assert.equal((await current()).summary.requestCount, 0);
            report = { failedResetKeptTokens: 3, tokenResetRequests: 1, fullResetRequests: 0, markerRetained: true };
        } else if (name === 'commit-before' || name === 'commit-after') {
            const input = event('synthetic-commit', [attempt('synthetic-commit-attempt', 3)]);
            writeFileSync(path.join(dir, 'synthetic-event.json'), JSON.stringify(input));
            const nativeExec = db.exec.bind(db);
            let original;
            db.exec = sql => {
                if (sql === 'COMMIT') {
                    if (name === 'commit-after') nativeExec(sql);
                    try { db.prepare('SELECT * FROM synthetic_commit_absent').get(); } catch (error) { original = error; throw error; }
                }
                return nativeExec(sql);
            };
            const result = await project([input]);
            assert.equal(result.error, original); assert.equal(original.code, 'SQLITE_ERROR');
            assert.equal(original.phase, 'commit'); assert.equal(result.requiresRestart, true);
            assert.equal(await tokens(), 0);
            const row = db.prepare('SELECT summary_json FROM model_usage_meta').get();
            assert.equal(row ? JSON.parse(row.summary_json).totalTokens : 0, name === 'commit-after' ? 3 : 0);
            process.exit(name === 'commit-after' ? 76 : 75);
        } else if (name === 'recover-commit-before' || name === 'recover-commit-after') {
            const input = JSON.parse(readFileSync(path.join(dir, 'synthetic-event.json'), 'utf8'));
            const restored = await tokens();
            assert.equal(restored, name === 'recover-commit-after' ? 3 : 0);
            assert.equal((await project([input])).failed.length, 0);
            assert.equal(await tokens(), 3); assert.equal((await current()).summary.requestCount, 1);
            report = { restored, replayed: 3, requests: 1 };
        } else if (name === 'crash-before-publish') {
            const input = event('synthetic-crash', [attempt('synthetic-crash-attempt', 3)]);
            writeFileSync(path.join(dir, 'synthetic-event.json'), JSON.stringify(input));
            plugin.usageProjection.publish = () => process.exit(73);
            await project([input]); assert.fail('must exit after real commit');
        } else if (name === 'recover-before-publish') {
            const input = JSON.parse(readFileSync(path.join(dir, 'synthetic-event.json'), 'utf8'));
            assert.equal(await tokens(), 3);
            await project([input]); assert.equal(await tokens(), 3);
            const combined = event('synthetic-after-restart', [...input.args[0]._runtimeUsageAttempts, attempt('synthetic-next-attempt', 4, { sequence: 2 })], 'onRequestCompleted');
            await project([combined]); assert.equal(await tokens(), 7); assert.equal((await current()).summary.requestCount, 1);
            report = { restored: 3, nextAttemptTokens: 7, requests: 1 };
        } else if (name === 'ledger-ack') {
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH });
            await store.appendBatch([event('synthetic-ledger', [attempt('synthetic-ledger-attempt', 3)])]);
            const complete = store.completeProjections.bind(store);
            const original = new Error('synthetic model ledger ACK failed');
            store.completeProjections = async () => { throw original; };
            let fatals = 0;
            let projector = new RuntimeUsageProjector({ store,
                executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args),
                onFatalProjectionError(error) { fatals++; assert.equal(error, original); }
            });
            await projector.schedule(); assert.equal(fatals, 1); assert.equal((await store.snapshot()).pending, 1); assert.equal(await tokens(), 3);
            await projector.close({ drain: false }); store.completeProjections = complete;
            projector = new RuntimeUsageProjector({ store, executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args) });
            await projector.schedule(); assert.equal((await store.snapshot()).pending, 0); assert.equal(await tokens(), 3);
            assert.equal((await current()).summary.requestCount, 1);
            await projector.close({ drain: false }); await store.close();
            report = { fatalCalls: 1, pendingRecovered: 0, tokens: 3, requests: 1 };
        } else if (name === 'timer-after-publish') {
            // The real persistence timer may otherwise finish before the second
            // ledger append under load, missing the fault window entirely.
            const timerMayPersist = new Promise(resolve => { releasePersistenceTimer = resolve; });
            originalSetTimeout = globalThis.setTimeout;
            globalThis.setTimeout = (callback, delay, ...args) => originalSetTimeout(
                delay === 15 ? (...values) => timerMayPersist.then(() => callback(...values)) : callback,
                delay, ...args);
            const { UsageEventStore } = await import('../src/runtime/usage-event-store.js');
            const { RuntimeUsageProjector } = await import('../src/runtime/runtime-usage-projector.js');
            const store = new UsageEventStore({ dbPath: process.env.USAGE_EVENT_DB_PATH }); await store.snapshot();
            await project([event('synthetic-first', [attempt('synthetic-first-attempt', 3)])]);
            const second = event('synthetic-second', [attempt('synthetic-second-attempt', 5)]);
            await store.appendBatch([second]);
            const publish = plugin.usageProjection.publish;
            plugin.usageProjection.publish = () => { throw new Error('synthetic model publish fault'); };
            const nativeFail = store.failProjections.bind(store);
            store.failProjections = async items => { releasePersistenceTimer(); await new Promise(resolve => setTimeout(resolve, 150)); return nativeFail(items); };
            let fatals = 0;
            const projector = new RuntimeUsageProjector({ store,
                executeProjectionBatch: (...args) => manager.executeUsageProjectionBatch(...args), onFatalProjectionError() { fatals++; }
            });
            await projector.schedule();
            assert.equal(fatals, 1); assert.equal(await tokens(), 3);
            assert.equal(JSON.parse(db.prepare('SELECT summary_json FROM model_usage_meta').get().summary_json).totalTokens, 8);
            assert.equal(JSON.parse(db.prepare('SELECT state_json FROM model_usage_providers').get().state_json).summary.totalTokens, 8);
            assert.equal(JSON.parse(db.prepare('SELECT state_json FROM model_usage_daily').get().state_json).totalTokens, 8);
            assert.equal(JSON.parse(readFileSync('configs/model-usage-stats.json', 'utf8')).summary.totalTokens, 8);
            plugin.usageProjection.publish = publish;
            // A queued reset must start from committed SQL, preserving both request counts.
            await stats.resetTokenStats(); assert.equal((await current()).summary.requestCount, 2);
            assert.equal(await tokens(), 0);
            await projector.close({ drain: false }); await store.close();
            report = { staleLive: 3, sql: 8, durableJson: 8, resetRequests: 2, fatals: 1 };
        } else if (name === 'json-order') {
            const nativeRename = pfs.rename;
            let release;
            let entered;
            const started = new Promise(resolve => { entered = resolve; });
            const gate = new Promise(resolve => { release = resolve; });
            let blocked = false;
            pfs.rename = async (source, target) => {
                if (!blocked && target.endsWith('model-usage-stats.json')) { blocked = true; entered(); await gate; }
                return nativeRename(source, target);
            };
            try {
                await project([event('synthetic-json-first', [attempt('synthetic-json-first-attempt', 3)])]);
                let timer;
                await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('JSON timer not entered')), 3000); })])
                    .finally(() => clearTimeout(timer));
                let published = false;
                const next = project([event('synthetic-json-next', [attempt('synthetic-json-next-attempt', 5)])]).then(result => { published = true; return result; });
                await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(published, false);
                release(); assert.equal((await next).failed.length, 0); assert.equal(await tokens(), 8);
                await stats.flushStatsPersistence();
                assert.equal(JSON.parse(readFileSync('configs/model-usage-stats.json', 'utf8')).summary.totalTokens, 8);
                report = { oldWriteOrdered: true, latestJson: 8, latestSql: 8 };
            } finally { release(); pfs.rename = nativeRename; }
        } else throw new Error('unknown scenario');
    } finally { releasePersistenceTimer?.(); if (originalSetTimeout) globalThis.setTimeout = originalSetTimeout; await potluckPlugin?.destroy(); await plugin.destroy(); }
    console.log(`RESULT ${JSON.stringify(report)}`);
}

if (process.argv[2] === '--scenario') await scenario(process.argv[3], process.argv[4]);
else {
    function run(name, dir, expected = 0) {
        const result = spawnSync(process.execPath, [file, '--scenario', name, dir], { encoding: 'utf8', env: process.env, timeout: 15_000 });
        assert.equal(result.status, expected, `${name}: ${result.stderr}\n${result.stdout}`);
        const line = result.stdout.split('\n').find(value => value.startsWith('RESULT '));
        return line ? JSON.parse(line.slice(7)) : null;
    }
    for (const name of ['startup-failure', 'channel-pricing', 'availability', 'legacy-hooks', 'attempts-and-hooks', 'partial-sql-and-pending', 'partial-sql-existing', 'reset-fault', 'timer-after-publish', 'json-order', 'ledger-ack']) test(`real modelstats + SQLite: ${name}`, t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'model-projection-')); t.after(() => rmSync(dir, { recursive: true })); assert.ok(run(name, dir));
    });
    test('real modelstats process crash after commit restores attempt marker and request counts', t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'model-projection-')); t.after(() => rmSync(dir, { recursive: true }));
        run('crash-before-publish', dir, 73);
        assert.deepEqual(run('recover-before-publish', dir), { restored: 3, nextAttemptTokens: 7, requests: 1 });
    });
    for (const phase of ['before', 'after']) test(`real modelstats native COMMIT ${phase} fault and process restart`, t => {
        const dir = mkdtempSync(path.join(tmpdir(), 'model-projection-')); t.after(() => rmSync(dir, { recursive: true }));
        run(`commit-${phase}`, dir, phase === 'before' ? 75 : 76);
        assert.deepEqual(run(`recover-commit-${phase}`, dir), { restored: phase === 'before' ? 0 : 3, replayed: 3, requests: 1 });
    });
}
