import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { ProjectionWriteStore } from '../src/runtime/projection-write-store.js';
import { PluginManager } from '../src/core/plugin-manager.js';
import { RuntimeUsageProjector } from '../src/runtime/runtime-usage-projector.js';
import { projectionErrorDiagnostics } from '../src/runtime/projection-error.js';
import { UsageEventStore } from '../src/runtime/usage-event-store.js';

function fixture(t, { autoCleanup = true } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'projection-protocol-'));
    const db = new Database(path.join(dir, 'test.sqlite'));
    db.exec('CREATE TABLE counter (n INTEGER); INSERT INTO counter VALUES (0)');
    const writer = new ProjectionWriteStore(db, { initialized: true });
    const cleanup = () => { db.close(); rmSync(dir, { recursive: true }); };
    if (autoCleanup) t.after(cleanup);
    return { db, writer, dir, cleanup };
}
const item = { eventId: 'synthetic-1', projectionName: 'synthetic', args: [{}] };
function manager(protocol) {
    const pm = new PluginManager();
    pm.plugins.set('synthetic', { name: 'synthetic', _enabled: true, usageProjection: protocol });
    return pm;
}

test('finish runs exactly once after finalize, including undefined prepare result', async () => {
    let finishCalls = 0;
    let unblock;
    const finalizing = new Promise(resolve => { unblock = resolve; });
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const pm = manager({
        async prepare() { return undefined; },
        store: { runProjectionWrite() { return {}; } },
        buildDraft() {}, applySql() {}, publish() {},
        async finalize() { entered(); await finalizing; },
        finish(prepared) { assert.equal(prepared, undefined); finishCalls++; }
    });
    const running = pm.executeUsageProjectionBatch('synthetic', [item]);
    await started;
    assert.equal(finishCalls, 0);
    unblock();
    assert.deepEqual((await running).completed, [item]);
    assert.equal(finishCalls, 1);
});

test('finish releases a queued management successor on abort between prepare and transaction', async () => {
    const abort = new AbortController();
    let release;
    let finishes = 0;
    const queueLease = new Promise(resolve => { release = resolve; });
    let resetRan = false;
    const reset = queueLease.then(() => { resetRan = true; });
    const pm = manager({
        prepare() { abort.abort(new Error('synthetic stop')); return { release }; },
        store: { runProjectionWrite() { assert.fail('cancelled prepare must not write'); } },
        finish(prepared) { finishes++; prepared.release(); }
    });
    const result = await pm.executeUsageProjectionBatch('synthetic', [item], { signal: abort.signal });
    await reset;
    assert.equal(resetRan, true);
    assert.equal(finishes, 1);
    assert.equal(result.retryable, true);
    assert.equal(result.error, abort.signal.reason);
});

for (const fault of ['safe-begin', 'fatal-begin', 'buildDraft', 'applySql', 'commit', 'publish', 'finalize']) {
    test(`finish releases once after ${fault} while keeping original error`, async t => {
        const { writer } = fixture(t);
        const original = Object.assign(new Error(`synthetic ${fault}`), { code: 'SYNTHETIC' });
        let finishes = 0;
        const protocol = {
            prepare() { return { lease: true }; }, store: writer,
            buildDraft() { if (fault === 'buildDraft') throw original; return {}; },
            applySql() { if (fault === 'applySql') throw original; },
            publish() { if (fault === 'publish') throw original; },
            async finalize() { if (fault === 'finalize') throw original; },
            finish(prepared) { assert.equal(prepared.lease, true); finishes++; }
        };
        if (fault.endsWith('begin') || fault === 'commit') {
            protocol.store = { runProjectionWrite() {
                if (fault === 'safe-begin') original.safeToRetry = true;
                throw original;
            } };
        }
        const result = await manager(protocol).executeUsageProjectionBatch('synthetic', [item]);
        assert.equal(result.error, original);
        assert.equal(result.retryable, fault === 'safe-begin');
        assert.equal(finishes, 1);
    });
}

test('prepare throw owns its cleanup; manager never calls finish for an unreturned lease', async () => {
    let released = 0;
    const original = new Error('synthetic prepare fault');
    const pm = manager({
        async prepare() { try { throw original; } finally { released++; } },
        finish() { assert.fail('prepare did not return'); }
    });
    assert.equal((await pm.executeUsageProjectionBatch('synthetic', [item])).error, original);
    assert.equal(released, 1);
});

for (const kind of ['throw', 'thenable', 'async']) {
    test(`finish ${kind} is fatal, preserves original error and prevents safe retry`, async () => {
        const original = Object.assign(new Error('synthetic BEGIN'), { safeToRetry: true });
        const cleanup = new Error('synthetic cleanup');
        let thenCalls = 0;
        let finishCalls = 0;
        const pm = manager({
            prepare() { return {}; },
            store: { runProjectionWrite() { throw original; } },
            buildDraft() {}, applySql() {}, publish() {},
            finish: kind === 'async' ? async function () { assert.fail('async finish must not start'); }
                : function () { finishCalls++; if (kind === 'throw') throw cleanup; return { then() { thenCalls++; } }; }
        });
        const result = await pm.executeUsageProjectionBatch('synthetic', [item]);
        assert.equal(result.error, original);
        assert.equal(result.retryable, false);
        assert.equal(result.requiresRestart, true);
        assert.equal(original.safeToRetry, false);
        assert.equal(original.cleanupError, kind === 'throw' ? cleanup : original.cleanupError);
        assert.equal(original.cleanupError.phase, 'finish');
        assert.equal(thenCalls, 0);
        assert.equal(finishCalls, kind === 'async' ? 0 : 1);
        assert.ok(projectionErrorDiagnostics(original).cleanupError);
    });
}

test('cleanup failure after commit is fatal and emits one callback even if ledger ACK fails', async () => {
    const cleanup = new Error('synthetic cleanup after commit');
    const pm = manager({
        prepare() { return {}; }, store: { runProjectionWrite() { return {}; } },
        buildDraft() {}, applySql() {}, publish() {},
        finish() { throw cleanup; }
    });
    let fatalCalls = 0;
    const projector = new RuntimeUsageProjector({
        store: {
            async listPendingProjections() { return [item]; },
            async failProjections() { throw new Error('synthetic ledger fail'); }
        }, executeProjectionBatch: (...args) => pm.executeUsageProjectionBatch(...args),
        onFatalProjectionError(error) { fatalCalls++; assert.equal(error, cleanup); }
    });
    await projector.schedule();
    assert.equal(fatalCalls, 1);
    await projector.close({ drain: false });
});

test('prepare has no writer; draft through publish stays in one synchronous stack', async t => {
    const { db, writer } = fixture(t);
    const order = [];
    const pm = manager({ store: writer,
        async prepare() { assert.equal(db.inTransaction, false); await Promise.resolve(); return 3; },
        buildDraft(_items, prepared) { assert.equal(db.inTransaction, true); queueMicrotask(() => order.push('microtask')); return prepared; },
        applySql(draft) { db.prepare('UPDATE counter SET n = ?').run(draft); order.push('sql'); },
        publish(draft) { assert.equal(db.inTransaction, false); order.push(`publish:${draft}`); },
        async finalize() { order.push('finalize'); }
    });
    const result = await pm.executeUsageProjectionBatch('synthetic', [item]);
    assert.deepEqual(result.completed, [item]);
    assert.deepEqual(order.slice(0, 2), ['sql', 'publish:3']);
    assert.equal(db.prepare('SELECT n FROM counter').get().n, 3);
});

test('only pristine BEGIN SQLITE_BUSY is safe to retry, including native wait cost', t => {
    const { db, writer, dir } = fixture(t);
    const blocker = new Database(path.join(dir, 'test.sqlite'));
    t.after(() => blocker.close());
    db.pragma('busy_timeout = 20'); blocker.exec('BEGIN IMMEDIATE');
    let called = false;
    assert.throws(() => writer.runProjectionWrite({ buildDraft() { called = true; } }), e => {
        assert.equal(e.code, 'SQLITE_BUSY'); assert.equal(e.phase, 'begin');
        assert.equal(e.safeToRetry, true); assert.ok(e.attemptDurationMs >= 15); return true;
    });
    assert.equal(called, false); assert.equal(db.inTransaction, false);
    blocker.exec('ROLLBACK');
    db.exec('BEGIN');
    assert.throws(() => writer.runProjectionWrite({}), e => e.requiresRestart && !e.safeToRetry);
    db.exec('ROLLBACK');
});

for (const phase of ['buildDraft', 'applySql', 'commit', 'publish']) {
    test(`${phase} fault is fatal, atomic before commit, and keeps native identity/cause`, t => {
        const { db, writer } = fixture(t);
        const root = new Error('root'); const error = Object.assign(new Error('synthetic fault', { cause: root }), { code: 'SQLITE_IOERR' });
        let published = false;
        const originalExec = db.exec.bind(db);
        if (phase === 'commit') db.exec = sql => { if (sql === 'COMMIT') throw error; return originalExec(sql); };
        assert.throws(() => writer.runProjectionWrite({
            buildDraft() { if (phase === 'buildDraft') throw error; return 2; },
            applySql() { db.prepare('UPDATE counter SET n=2').run(); if (phase === 'applySql') throw error; },
            publish() { if (phase === 'publish') throw error; published = true; }
        }), e => { assert.equal(e, error); assert.equal(e.cause, root); assert.equal(e.phase, phase); assert.equal(e.requiresRestart, true); return true; });
        assert.equal(published, false);
        assert.equal(db.prepare('SELECT n FROM counter').get().n, phase === 'publish' ? 2 : 0);
    });
}

test('rollback failure supplements original error and async transaction callbacks are rejected', t => {
    const { db, writer } = fixture(t); const root = new Error('sql'); const rollback = new Error('rollback');
    const exec = db.exec.bind(db);
    db.exec = sql => { if (sql === 'ROLLBACK') throw rollback; return exec(sql); };
    assert.throws(() => writer.runProjectionWrite({ buildDraft() { throw root; } }), e => e === root && e.rollbackError === rollback);
    db.exec = exec; db.exec('ROLLBACK');
    assert.throws(() => writer.runProjectionWrite({ buildDraft: async () => 1 }), /must be synchronous/);
});

for (const phase of ['buildDraft', 'applySql', 'publish']) {
    test(`${phase} rejects lazy thenable without starting post-rollback SQL`, async t => {
        const { db, writer } = fixture(t);
        let thenCalls = 0; let gets = 0;
        const lazy = { get then() {
            gets++;
            return () => { thenCalls++; db.exec('UPDATE counter SET n=2'); };
        } };
        const protocol = {
            buildDraft() { if (phase === 'buildDraft') { db.exec('UPDATE counter SET n=1'); return lazy; } return 1; },
            applySql() { db.exec('UPDATE counter SET n=1'); if (phase === 'applySql') return lazy; },
            publish() { if (phase === 'publish') return lazy; }
        };
        const result = await manager({ store: writer, ...protocol }).executeUsageProjectionBatch('synthetic', [item]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(result.requiresRestart, true); assert.equal(result.retryable, false);
        assert.equal(result.error.phase, phase); assert.deepEqual(result.completed, []);
        assert.equal(thenCalls, 0); assert.equal(gets, 1);
        assert.equal(db.inTransaction, false);
        assert.equal(db.prepare('SELECT n FROM counter').get().n, phase === 'publish' ? 1 : 0);
    });
}

test('manager rejects lazy store runner result without assimilation or finalize', async () => {
    let calls = 0; let gets = 0; let finalized = false;
    const pm = manager({ store: { runProjectionWrite() { return { get then() { gets++; return () => { calls++; }; } }; } },
        buildDraft() {}, applySql() {}, publish() {}, finalize() { finalized = true; } });
    const result = await pm.executeUsageProjectionBatch('synthetic', [item]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result.requiresRestart, true); assert.equal(result.retryable, false);
    assert.equal(result.error.phase, 'transaction'); assert.equal(finalized, false);
    assert.equal(calls, 0); assert.equal(gets, 1);
});

test('native and cross-realm rejected promises are observed without reading overridden then', async t => {
    const { writer } = fixture(t);
    let gets = 0;
    for (const foreign of [false, true]) {
        const makePromise = () => {
            const promise = foreign ? vm.runInNewContext('Promise.reject(new Error("already started"))') : Promise.reject(new Error('already started'));
            Object.defineProperty(promise, 'then', { get() { gets++; throw new Error('must not read overridden then'); } });
            return promise;
        };
        assert.throws(() => writer.runProjectionWrite({ buildDraft: makePromise }), /must be synchronous/);
        const pm = manager({ store: { runProjectionWrite: makePromise }, buildDraft() {}, applySql() {}, publish() {} });
        const result = await pm.executeUsageProjectionBatch('synthetic', [item]);
        assert.equal(result.requiresRestart, true); assert.match(result.error.message, /must be synchronous/);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(gets, 0); // node:test also fails on any unhandled rejection.
});

test('promise proxy is rejected without invoking its custom then', async t => {
    const { writer } = fixture(t); let calls = 0; let gets = 0;
    const proxy = new Proxy(Promise.resolve(), { get(target, key, receiver) {
        if (key === 'then') { gets++; return () => { calls++; }; }
        return Reflect.get(target, key, receiver);
    } });
    assert.throws(() => writer.runProjectionWrite({ buildDraft: () => proxy }), /must be synchronous/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0); assert.equal(gets, 1);
});

test('observing a fulfilled native promise does not assimilate its mutated fulfillment value', async t => {
    const { writer } = fixture(t); let calls = 0;
    const value = {};
    const started = Promise.resolve(value);
    value.then = () => { calls++; };
    assert.throws(() => writer.runProjectionWrite({ buildDraft: () => started }), /must be synchronous/);
    const pm = manager({ store: { runProjectionWrite() { return started; } }, buildDraft() {}, applySql() {}, publish() {} });
    assert.equal((await pm.executeUsageProjectionBatch('synthetic', [item])).requiresRestart, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 0);
});

test('new protocol never completes a partial batch; manager preserves error', async t => {
    const { db, writer } = fixture(t); const error = new Error('partial');
    const pm = manager({ store: writer, buildDraft: () => 1, applySql() { db.exec('UPDATE counter SET n=1'); throw error; }, publish() {} });
    const result = await pm.executeUsageProjectionBatch('synthetic', [item, { ...item, eventId: 'second' }]);
    assert.deepEqual(result.completed, []); assert.equal(result.failed.length, 2);
    assert.equal(result.error, error); assert.equal(result.error.projectionName, 'synthetic');
});

test('fatal notifies exactly once even if ledger ACK fails and stops subsequent plugins', async () => {
    const error = Object.assign(new Error('original'), { code: 'SQLITE_IOERR', phase: 'commit', requiresRestart: true });
    const ack = new Error('ack failed'); let calls = 0; const seen = [];
    const store = { async listPendingProjections() { return [item, { ...item, projectionName: 'later' }]; }, async failProjections() { throw ack; } };
    const projector = new RuntimeUsageProjector({ store, executeProjectionBatch: async () => { calls++; return { completed: [], failed: [item], requiresRestart: true, error }; }, onFatalProjectionError: e => seen.push(e) });
    await projector.schedule(); await projector.schedule();
    assert.equal(calls, 1); assert.deepEqual(seen, [error]); assert.equal(error.ledgerError, ack);
    await assert.rejects(projector.drain(), /original/);
    await projector.close({ drain: false });
});

test('safe BEGIN retry wakes without traffic, singleflight and close clears timer', async () => {
    let pending = [item]; let calls = 0;
    const store = { async listPendingProjections() { return pending; }, async failProjections() {}, async completeProjections() { pending = []; } };
    const projector = new RuntimeUsageProjector({ store, retryDelayMs: 5,
        executeProjectionBatch: async () => ++calls === 1 ? { completed: [], failed: [item], retryable: true, attemptDurationMs: 5000 } : { completed: [item], failed: [] } });
    await projector.schedule();
    await new Promise(resolve => setTimeout(resolve, 35));
    assert.equal(calls, 2); assert.equal(pending.length, 0);
    await projector.close(); assert.equal(projector.retryTimer, null);
    await assert.rejects(projector.schedule(), /closed/);
});

test('close cancels prepare signal and waits for its completion before returning', async () => {
    let started; const ready = new Promise(r => { started = r; }); let finished = false;
    const store = { async listPendingProjections() { return [item]; }, async failProjections() {} };
    const projector = new RuntimeUsageProjector({ store, executeProjectionBatch: async (_name, items, { signal }) => {
        started(); await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        finished = true; return { completed: [], failed: items, retryable: true };
    } });
    const run = projector.schedule(); await ready; await projector.close({ drain: false }); await run;
    assert.equal(finished, true); assert.equal(projector.retryTimer, null); assert.equal(projector.running, null);
});

test('ambiguous COMMIT and extended busy codes are fatal, never safe retry', t => {
    const { db, writer } = fixture(t);
    const exec = db.exec.bind(db);
    const error = Object.assign(new Error('commit acknowledgement lost'), { code: 'SQLITE_BUSY' });
    db.exec = sql => { const result = exec(sql); if (sql === 'COMMIT') throw error; return result; };
    assert.throws(() => writer.runProjectionWrite({ buildDraft: () => 1, applySql: () => exec('UPDATE counter SET n=1'), publish() {} }), e => e === error && e.requiresRestart && !e.safeToRetry);
    assert.equal(db.prepare('SELECT n FROM counter').get().n, 1);
    db.exec = () => { throw Object.assign(new Error('extended busy'), { code: 'SQLITE_BUSY_SNAPSHOT' }); };
    assert.throws(() => writer.runProjectionWrite({}), e => e.requiresRestart && !e.safeToRetry);
    db.exec = exec;
    const uninitialized = new ProjectionWriteStore(db);
    assert.throws(() => uninitialized.runProjectionWrite({}), e => e.requiresRestart && !e.safeToRetry);
});

test('reported five-second BEGIN cost exhausts attempt budget and enters low-frequency recovery', async () => {
    let calls = 0;
    const projector = new RuntimeUsageProjector({ retryDelayMs: 1, retryBudgetMs: 5000, recoveryDelayMs: 100,
        store: { async listPendingProjections() { return [item]; }, async failProjections() {} },
        executeProjectionBatch: async () => { calls++; return { completed: [], failed: [item], retryable: true, attemptDurationMs: 5000 }; } });
    await projector.schedule();
    assert.equal(projector.snapshot().retryState, 'recovery');
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(calls, 1);
    await projector.close({ drain: false });
    await new Promise(resolve => setTimeout(resolve, 110)); assert.equal(calls, 1);
});

test('actual native five-second busy_timeout is included in projector retry budget', async t => {
    const { db, writer, dir } = fixture(t);
    const blocker = new Database(path.join(dir, 'test.sqlite'));
    t.after(() => blocker.close());
    db.pragma('busy_timeout = 5000'); blocker.exec('BEGIN IMMEDIATE');
    const pm = manager({ store: writer, buildDraft: () => 1, applySql() {}, publish() {} });
    const result = await pm.executeUsageProjectionBatch('synthetic', [item]);
    blocker.exec('ROLLBACK');
    assert.equal(result.error.code, 'SQLITE_BUSY'); assert.ok(result.attemptDurationMs >= 4900);
    const projector = new RuntimeUsageProjector({ retryBudgetMs: 4900,
        store: { async listPendingProjections() { return [item]; }, async failProjections() {} },
        executeProjectionBatch: async () => result });
    await projector.schedule();
    assert.equal(projector.snapshot().retryState, 'recovery');
    assert.ok(projector.snapshot().retryCostMs >= 4900);
    await projector.close({ drain: false });
});

test('real SQLite BEGIN busy and real durable ledger recover automatically without new traffic', async t => {
    const { db, writer, dir, cleanup } = fixture(t, { autoCleanup: false });
    const store = new UsageEventStore({ dbPath: path.join(dir, 'test.sqlite') });
    await store.snapshot();
    await store.appendBatch([{ eventId: 'real-ledger', hookName: 'onContentGenerated', args: [{}] }]);
    const blocker = new Database(path.join(dir, 'test.sqlite'));
    blocker.exec('BEGIN IMMEDIATE'); db.pragma('busy_timeout = 20');
    let prepares = 0; const seen = [];
    const pm = manager({ store: writer, async prepare() { prepares++; }, buildDraft: () => 1,
        applySql() { db.exec('UPDATE counter SET n=n+1'); }, publish() {} });
    pm.plugins.set('api-potluck', pm.plugins.get('synthetic'));
    let release;
    const projector = new RuntimeUsageProjector({ store, retryDelayMs: 5,
        executeProjectionBatch: async (name, items, options) => {
            if (name !== 'api-potluck') return { completed: items, failed: [] };
            const result = await pm.executeUsageProjectionBatch(name, items, options);
            if (result.retryable) release = setTimeout(() => blocker.exec('ROLLBACK'), 5);
            return result;
        }, onFatalProjectionError: error => seen.push(error) });
    t.after(async () => { clearTimeout(release); await projector.close({ drain: false }); await store.close(); if (blocker.inTransaction) blocker.exec('ROLLBACK'); blocker.close(); cleanup(); });
    await projector.schedule();
    await projector.drain({ timeoutMs: 1000 });
    assert.equal((await store.snapshot()).pending, 0);
    assert.equal(prepares, 2); assert.equal(db.prepare('SELECT n FROM counter').get().n, 1);
    assert.deepEqual(seen, []);
});

test('wake received during final empty read cannot lose newly appended work', async () => {
    let release; let reads = 0; let completed = 0;
    const firstRead = new Promise(resolve => { release = resolve; });
    const store = { async listPendingProjections() { reads++; if (reads === 1) return firstRead; return reads === 2 ? [item] : []; },
        async completeProjections() { completed++; } };
    const projector = new RuntimeUsageProjector({ store, executeProjectionBatch: async () => ({ completed: [item], failed: [] }) });
    const run = projector.schedule(); assert.equal(projector.schedule(), run); release([]); await run;
    assert.equal(completed, 1); await projector.close();
});

test('ledger completion failure is fatal with original cause, without repeating committed projection', async () => {
    const error = Object.assign(new Error('ledger I/O', { cause: new Error('disk') }), { code: 'SQLITE_IOERR' });
    let calls = 0; const seen = [];
    const projector = new RuntimeUsageProjector({ store: { async listPendingProjections() { return [item]; }, async completeProjections() { throw error; } },
        executeProjectionBatch: async () => { calls++; return { completed: [item], failed: [] }; }, onFatalProjectionError: e => seen.push(e) });
    await projector.schedule(); await projector.schedule();
    assert.equal(calls, 1); assert.equal(seen[0], error); assert.equal(error.phase, 'ledger');
    await projector.close({ drain: false });
});

test('fatal ledger ACK wait is bounded; close cannot succeed while ACK is outstanding', async () => {
    const error = new Error('fatal SQL'); let release; const ack = new Promise(resolve => { release = resolve; }); const seen = [];
    const projector = new RuntimeUsageProjector({ ledgerTimeoutMs: 10,
        store: { async listPendingProjections() { return [item]; }, failProjections() { return ack; } },
        executeProjectionBatch: async () => ({ completed: [], failed: [item], requiresRestart: true, error }), onFatalProjectionError: e => seen.push(e) });
    await projector.schedule(); assert.equal(seen[0], error); assert.match(error.ledgerError.message, /ACK timed out/);
    await assert.rejects(projector.close({ drain: false, timeoutMs: 10 }), /timed out/);
    assert.equal(projector.closed, false); release(); await projector.close({ drain: false });
    assert.equal(projector.closed, true); assert.equal(projector.ledgerOperations.size, 0);
});

test('drain cannot report success with delayed durable pending, then close waits for ACK', async () => {
    const projector = new RuntimeUsageProjector({ store: { async listPendingProjections() { return []; }, async snapshot() { return { pending: 1 }; } } });
    await assert.rejects(projector.drain({ timeoutMs: 10 }), /timed out/);
    await projector.close({ drain: false });
});

test('real protocol prepare cancellation leaves pending without fatal or transaction', async t => {
    const { db, writer } = fixture(t); let ready; const started = new Promise(resolve => { ready = resolve; });
    const pm = manager({ store: writer, async prepare(_items, { signal }) {
        ready(); await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }, buildDraft() { throw new Error('must not execute'); } });
    const seen = [];
    const projector = new RuntimeUsageProjector({ store: { async listPendingProjections() { return [item]; }, async failProjections() {} },
        executeProjectionBatch: (...args) => pm.executeUsageProjectionBatch(...args), onFatalProjectionError: e => seen.push(e) });
    const run = projector.schedule(); await started; await projector.close({ drain: false }); await run;
    assert.equal(db.inTransaction, false); assert.equal(seen.length, 0);
});

test('diagnostics includes native fields and cause but excludes payload/key/body', () => {
    const error = Object.assign(new Error('safe', { cause: new Error('root') }), { code: 'SQLITE_FULL', phase: 'applySql', projectionName: 'synthetic', payload: 'excluded', key: 'excluded', body: 'excluded' });
    const result = projectionErrorDiagnostics(error);
    assert.equal(result.code, 'SQLITE_FULL'); assert.equal(result.name, 'Error'); assert.equal(result.cause.message, 'root');
    assert.ok(result.stack); assert.equal(result.payload, undefined); assert.equal(result.key, undefined); assert.equal(result.body, undefined);
});

test('close racing a drain cancels its wait and leaves no timers or DB calls after success', async () => {
    let reads = 0;
    const store = { async listPendingProjections() { reads++; return []; }, async snapshot() { return { pending: 1 }; } };
    const projector = new RuntimeUsageProjector({ store });
    const draining = projector.drain({ timeoutMs: 1000 });
    const rejectedDrain = assert.rejects(draining, /closed/);
    await new Promise(resolve => setTimeout(resolve, 5));
    await projector.close({ drain: false }); await rejectedDrain;
    const readsAtClose = reads;
    assert.equal(projector.pauseWaiters.size, 0); assert.equal(projector.draining, null);
    assert.equal(projector.ledgerOperations.size, 0); assert.equal(projector.retryTimer, null);
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(reads, readsAtClose);
});

test('timed-out drain remains tracked through delayed snapshot and close cannot leave a pause behind', async t => {
    let release; let entered; let reads = 0; let snapshots = 0;
    const delayed = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { entered = resolve; });
    const projector = new RuntimeUsageProjector({ store: {
        async listPendingProjections() { reads++; return []; },
        snapshot() { snapshots++; entered(); return delayed; }
    } });
    t.after(() => { release({ pending: 1 }); for (const done of projector.pauseWaiters) done(); });
    const draining = projector.drain({ timeoutMs: 20 });
    const rejected = assert.rejects(draining, /timed out/);
    await ready; await rejected;
    const remainedTracked = projector.draining !== null;
    await assert.rejects(projector.close({ drain: false, timeoutMs: 10 }), /timed out/);
    assert.equal(projector.closed, false);
    const closing = projector.close({ drain: false, timeoutMs: 500 });
    assert.equal(projector.close({ drain: false }), closing);
    release({ pending: 1 }); await closing;
    assert.equal(projector.pauseWaiters.size, 0);
    assert.equal(remainedTracked, true);
    assert.equal(projector.draining, null); assert.equal(projector.drainTask, null);
    assert.equal(projector.ledgerOperations.size, 0); assert.equal(projector.retryTimer, null);
    assert.equal(projector.running, null); assert.equal(projector.closed, true);
    const counts = [reads, snapshots];
    await projector.close(); projector._notifyFatal(new Error('late fatal'));
    await assert.rejects(projector.schedule(), /closed/);
    await assert.rejects(projector.drain(), /closed/);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual([reads, snapshots], counts);
    assert.equal(projector.retryState, 'closed');
});

test('close waits for post-commit finalize and ledger ACK, rather than cancelling them', async t => {
    const { db, writer } = fixture(t); let release; let entered;
    const finalized = new Promise(resolve => { release = resolve; }); const ready = new Promise(resolve => { entered = resolve; });
    const order = [];
    const pm = manager({ store: writer, buildDraft: () => 1, applySql() { db.exec('UPDATE counter SET n=1'); }, publish() { order.push('publish'); },
        async finalize(_draft, _prepared, options) { assert.equal(options, undefined); entered(); await finalized; order.push('finalize'); } });
    const projector = new RuntimeUsageProjector({ store: { async listPendingProjections() { return [item]; }, async completeProjections() { order.push('ACK'); } }, executeProjectionBatch: (...args) => pm.executeUsageProjectionBatch(...args) });
    const run = projector.schedule(); await ready;
    let closed = false; const closing = projector.close({ drain: false }).then(() => { closed = true; order.push('close'); });
    await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
    release(); await closing; await run; assert.deepEqual(order, ['publish', 'finalize', 'ACK', 'close']);
});

function safeLedgerBusy() {
    return Object.assign(new Error('synthetic native BEGIN busy'), { code: 'SQLITE_BUSY', phase: 'begin', safeToRetry: true });
}

test('ACK retry retains partial hooks and complete success while retrying fail only, including recovery budget', async () => {
    const other = { ...item, eventId: 'synthetic-failed' };
    let hooks = 0, reads = 0, completes = 0, failures = 0, attempts = 0;
    const projector = new RuntimeUsageProjector({ retryDelayMs: 5, retryBudgetMs: 15, recoveryDelayMs: 100,
        store: {
            async listPendingProjections() { reads++; return attempts ? [] : [item, other]; },
            async completeProjections() { completes++; },
            async failProjections() {
                failures++;
                // Node timers can fire just before their nominal duration. Keep
                // this synthetic ACK cost at least 20ms, as asserted below.
                const started = performance.now();
                while (performance.now() - started < 20) {
                    await new Promise(r => setTimeout(r, Math.max(1, Math.ceil(20 - (performance.now() - started)))));
                }
                if (failures < 3) throw safeLedgerBusy(); attempts++;
            },
            async snapshot() { return { pending: attempts ? 0 : 2 }; }
        },
        executeProjectionBatch: async () => { hooks++; return { completed: [item], failed: [other] }; }
    });
    await projector.schedule();
    assert.equal(projector.retryState, 'recovery');
    assert.ok(projector.retryCostMs >= 20);
    assert.equal(projector.currentACK.stage, 'fail');
    await projector.drain({ timeoutMs: 2000 });
    assert.equal(hooks, 1); assert.equal(completes, 1); assert.equal(failures, 3); assert.equal(attempts, 1);
    assert.equal(projector.currentACK, null); assert.equal(projector.fatalError, null); assert.ok(reads <= 3);
    await projector.close();
});

test('ACK queue and execution clocks are independent; unresolved ACK never replays hooks', async () => {
    let start, reply, calls = 0, hooks = 0;
    const started = new Promise(r => { start = r; });
    const ack = new Promise(r => { reply = r; }); ack.started = started;
    const projector = new RuntimeUsageProjector({ ledgerTimeoutMs: 30, ledgerQueueTimeoutMs: 150,
        store: { async listPendingProjections() { return calls ? [] : [item]; }, completeProjections() { calls++; return ack; } },
        executeProjectionBatch: async () => { hooks++; return { completed: [item] }; }
    });
    const run = projector.schedule();
    const direct = projector.drainOnce();
    assert.equal(projector.drainOnce(), direct);
    await new Promise(r => setTimeout(r, 50)); assert.equal(projector.fatalError, null);
    start(); await new Promise(r => setTimeout(r, 10));
    assert.equal(projector.schedule(), run); assert.equal(hooks, 1);
    reply(); await run; assert.equal(projector.fatalError, null); assert.equal(calls, 1);
    await projector.close({ drain: false });
});

for (const kind of ['queue-timeout', 'exec-timeout', 'unknown-commit', 'worker-exit']) {
    test(`ACK ${kind} remains fatal once and late success cannot replay hooks`, async () => {
        let release, hooks = 0, callbacks = 0;
        const ack = new Promise(r => { release = r; });
        if (kind === 'queue-timeout') ack.started = new Promise(() => {});
        const error = Object.assign(new Error(kind), { code: kind === 'unknown-commit' ? 'SQLITE_BUSY' : 'WORKER_EXIT', phase: 'commit' });
        const projector = new RuntimeUsageProjector({ ledgerTimeoutMs: 10, ledgerQueueTimeoutMs: 10,
            store: { async listPendingProjections() { return [item]; }, completeProjections() { return kind.endsWith('timeout') ? ack : Promise.reject(error); } },
            executeProjectionBatch: async () => { hooks++; return { completed: [item] }; },
            onFatalProjectionError() { callbacks++; }
        });
        await projector.schedule(); await projector.schedule(); assert.equal(callbacks, 1); assert.equal(hooks, 1);
        if (kind.endsWith('timeout')) {
            await assert.rejects(projector.close({ drain: false, timeoutMs: 10 }), /timed out/);
            assert.equal(projector.closed, false); release();
        }
        await projector.close({ drain: false }); assert.equal(hooks, 1); assert.equal(callbacks, 1);
    });
}

test('real worker ACK BEGIN BUSY is explicitly safe and carries phase without losing pending tracking', async t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ack-native-'));
    const file = path.join(dir, 'usage.sqlite');
    const store = new UsageEventStore({ dbPath: file });
    await store.appendBatch([{ eventId: 'native-ack', args: [] }]);
    const blocker = new Database(file); blocker.exec('BEGIN IMMEDIATE');
    t.after(async () => { if (blocker.inTransaction) blocker.exec('ROLLBACK'); blocker.close(); await store.close(); rmSync(dir, { recursive: true }); });
    const operation = store.completeProjections([{ eventId: 'native-ack', projectionName: 'api-potluck' }]);
    await operation.started; assert.equal(store.pending.size, 1);
    await assert.rejects(operation, e => e.code === 'SQLITE_BUSY' && e.phase === 'begin' && e.safeToRetry === true);
    assert.equal(store.pending.size, 0); blocker.exec('ROLLBACK');
    const db = new Database(file); const before = db.prepare('SELECT status,attempts FROM runtime_usage_projections WHERE projection_name=?').get('api-potluck');
    assert.deepEqual(before, { status: 'pending', attempts: 0 }); db.close();
    await store.completeProjections([{ eventId: 'native-ack', projectionName: 'api-potluck' }]);
});

test('real ACK retry budget expires during native wait then recovers without traffic or hook replay', async t => {
    const { Worker } = await import('node:worker_threads');
    const dir = mkdtempSync(path.join(tmpdir(), 'ack-budget-'));
    const file = path.join(dir, 'usage.sqlite'); const store = new UsageEventStore({ dbPath: file });
    await store.appendBatch([{ eventId: 'budget-native', args: [] }]);
    const writer = new Worker(`const {parentPort,workerData}=require('node:worker_threads');const Database=require(workerData.module);const db=new Database(workerData.file);db.exec('BEGIN IMMEDIATE');parentPort.postMessage('locked');setTimeout(()=>{db.exec('ROLLBACK');db.close();parentPort.close();},6200);`, { eval: true, workerData: { module: '/app/node_modules/better-sqlite3', file } });
    const exited = new Promise(r => writer.once('exit', r)); await new Promise(r => writer.once('message', r));
    let hooks = 0; const projector = new RuntimeUsageProjector({ store, retryBudgetMs: 100, recoveryDelayMs: 100,
        executeProjectionBatch: async (name, items) => { hooks++; return { completed: items }; } });
    t.after(async () => { await exited; await projector.close({ drain: false }); await store.close(); rmSync(dir, { recursive: true }); });
    await projector.schedule(); assert.equal(projector.retryState, 'recovery'); assert.ok(projector.retryCostMs >= 4900);
    assert.equal(projector.currentACK.stage, 'complete'); assert.equal(hooks, 3);
    await projector.drain({ timeoutMs: 5000 }); await exited;
    assert.equal(projector.fatalError, null); assert.equal(hooks, 3); assert.equal((await store.snapshot()).pending, 0);
    const db = new Database(file); assert.equal(db.prepare('SELECT COALESCE(SUM(attempts),0) n FROM runtime_usage_projections').get().n, 0); db.close();
});

test('actual ledger worker exit after lost ACK is fatal and store close rejects', async t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ack-worker-exit-')); const file = path.join(dir, 'usage.sqlite');
    const store = new UsageEventStore({ dbPath: file }); await store.appendBatch([{ eventId: 'exit-native', args: [] }]);
    let entered, ackId; const lostReply = new Promise(r => { entered = r; });
    const complete = store.completeProjections.bind(store); const handle = store._handleMessage.bind(store);
    store.completeProjections = items => { ackId = store.nextMessageId; return complete(items); };
    // Drop only the terminal ACK after the worker has left native SQLite code.
    // Terminating inside native busy_timeout crashes this Node/addon combination.
    store._handleMessage = message => { if (message.id === ackId && !message.started) { entered(); return; } handle(message); };
    let hooks = 0, fatal = 0; const projector = new RuntimeUsageProjector({ store,
        executeProjectionBatch: async (name, items) => { hooks++; return { completed: items }; }, onFatalProjectionError() { fatal++; } });
    t.after(async () => { await store.worker.terminate(); rmSync(dir, { recursive: true }); });
    const run = projector.schedule(); await lostReply; assert.equal(store.pending.size, 1);
    await store.worker.terminate(); await run;
    assert.equal(fatal, 1); assert.equal(hooks, 3); assert.match(projector.fatalError.message, /worker exited/);
    await projector.schedule(); assert.equal(fatal, 1); assert.equal(hooks, 3); assert.equal(store.pending.size, 0);
    await assert.rejects(store.close(), /worker exited/); await projector.close({ drain: false });
});
