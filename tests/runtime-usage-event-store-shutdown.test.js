import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createUsageEventStore } from '../src/runtime/usage-event-store.js';

test('close interrupts active prune between batches, acknowledges accepted writes and exits cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-shutdown-'));
    const dbPath = path.join(dir, 'usage.sqlite');
    let store;
    let worker;
    let reader;
    try {
        store = createUsageEventStore({ dbPath });
        await store.snapshot();
        await store.close();
        const seed = new Database(dbPath);
        const insert = seed.prepare('INSERT INTO runtime_usage_event_dedupe VALUES (?,?)');
        const total = 100000;
        seed.transaction(() => {
            for (let i = 0; i < total; i++) insert.run(`expired-${i}`, '2026-01-01');
        })();
        seed.close();

        worker = new Worker(path.resolve('src/runtime/usage-event-store-worker.js'), { workerData: { dbPath } });
        const errors = [];
        worker.on('error', error => errors.push(error));
        const exited = new Promise(resolve => worker.once('exit', resolve));
        const pending = new Map();
        let nextId = 0;
        worker.on('message', message => {
            const { id, started, result, error } = message;
            if (started || (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error'))) return;
            const request = pending.get(id);
            pending.delete(id);
            if (error) request.reject(new Error(error.message));
            else request.resolve(result);
        });
        const call = (action, payload = {}) => new Promise((resolve, reject) => {
            const id = ++nextId;
            pending.set(id, { resolve, reject });
            worker.postMessage({ id, action, payload });
        });
        await call('snapshot');
        let pruneFinished = false;
        const pruning = call('prune', { before: '2026-07-01' }).then(result => {
            pruneFinished = true;
            return result;
        });
        // Observe actual committed progress, rather than sleeping and assuming
        // the close arrives during cleanup. Each snapshot yields to the worker.
        let progress;
        for (let attempt = 0; attempt < 100; attempt++) {
            progress = await call('snapshot');
            if (progress.events < total) break;
        }
        expect(progress.events).toBeLessThan(total);
        expect(progress.events).toBeGreaterThan(0);
        expect(pruneFinished).toBe(false);
        const append = call('appendBatch', { events: [{ eventId: 'accepted-before-close', hookName: 'test', createdAt: '2026-01-01' }] });
        const startedAt = performance.now();
        const close = call('close');
        const repeatedClose = call('close');
        const rejected = call('appendBatch', { events: [{ eventId: 'after-close' }] });
        // Attach the rejection handler before waiting on any other response.
        const rejectedAssertion = expect(rejected).rejects.toThrow(/clos/i);
        repeatedClose.catch(() => {});
        rejectedAssertion.catch(() => {});
        expect(await append).toMatchObject({ inserted: 1, pendingEventIds: ['accepted-before-close'] });
        expect(await pruning).toMatchObject({ interrupted: true });
        expect(await close).toMatchObject({ closed: true, checkpoint: [{ busy: 0 }] });
        expect(await repeatedClose).toMatchObject({ closed: true, checkpoint: [{ busy: 0 }] });
        await rejectedAssertion;
        expect(await exited).toBe(0);
        expect(performance.now() - startedAt).toBeLessThan(5000);
        expect(errors).toEqual([]);
        expect(pending.size).toBe(0);

        reader = new Database(dbPath);
        const remaining = reader.prepare('SELECT COUNT(*) AS n FROM runtime_usage_event_dedupe').get().n;
        expect(remaining).toBeGreaterThan(1);
        expect(remaining).toBeLessThan(total + 1);
        console.info('active prune shutdown', { total, remaining, closeMs: Math.round(performance.now() - startedAt) });
        expect(reader.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_count'").get().value).toBe(remaining);
        expect(reader.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events WHERE projected_at IS NULL').get().n).toBe(1);
        expect(reader.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events').get().n).toBe(1);
        expect(reader.prepare("SELECT COUNT(*) AS n FROM runtime_usage_projections WHERE status='pending'").get().n).toBe(3);
        expect(reader.pragma('integrity_check', { simple: true })).toBe('ok');
        reader.close();
        reader = null;
        store = createUsageEventStore({ dbPath });
        expect(await store.snapshot()).toMatchObject({ events: remaining, rawEvents: 1, pending: 1 });
        expect(await store.appendBatch([{ eventId: 'accepted-before-close' }])).toMatchObject({ inserted: 0, duplicates: 1 });
        expect((await store.prune({ before: '2026-07-01' })).deleted).toBe(remaining - 1);
        expect(await store.countEvents()).toBe(1);
        const closing = store.close();
        await Promise.all([closing, store.close()]);
    } finally {
        reader?.close();
        await worker?.terminate();
        await store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}, 30000);

test('public close stops active compact/drainCompact, shares completion and preserves unfinished cleanup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-compact-shutdown-'));
    const dbPath = path.join(dir, 'usage.sqlite');
    let store;
    let db;
    try {
        store = createUsageEventStore({ dbPath });
        await store.snapshot();
        await store.close();
        db = new Database(dbPath);
        const insert = db.prepare(`INSERT INTO runtime_usage_events
            (event_id,hook_name,created_at,billing_date,payload_json,projected_at)
            VALUES (?,'test','2026-01-01','2026-01-01','{}','2026-01-01')`);
        const projection = db.prepare(`INSERT INTO runtime_usage_projections(event_id,projection_name,status)
            VALUES (?,'api-potluck','completed')`);
        const total = 20000;
        db.transaction(() => {
            for (let i = 0; i < total; i++) {
                const id = `compact-${i}`;
                insert.run(id);
                projection.run(id);
            }
        })();
        db.close();
        db = null;
        store = createUsageEventStore({ dbPath });
        const errors = [];
        store.worker.on('error', error => errors.push(error));
        const exited = new Promise(resolve => store.worker.once('exit', resolve));
        const progress = await store.snapshot();
        expect(progress.rawEvents).toBeGreaterThan(0);
        expect(progress.rawEvents).toBeLessThan(total);
        const pruning = store.prune({ before: '2026-07-01' });
        const append = store.appendBatch([{ eventId: 'pending-during-compact', hookName: 'test' }]);
        const startedAt = performance.now();
        const closing = store.close();
        expect(store.close()).toBe(closing);
        await expect(store.appendBatch([{ eventId: 'public-after-close' }])).rejects.toThrow(/closed/);
        expect(await append).toMatchObject({ inserted: 1 });
        expect(await pruning).toMatchObject({ interrupted: true });
        await closing;
        expect(await exited).toBe(0);
        expect(performance.now() - startedAt).toBeLessThan(5000);
        expect(errors).toEqual([]);
        expect(store.pending.size).toBe(0);
        db = new Database(dbPath);
        const projected = db.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events WHERE projected_at IS NOT NULL').get().n;
        expect(projected).toBeGreaterThan(0);
        expect(projected).toBeLessThan(total);
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events WHERE projected_at IS NULL').get().n).toBe(1);
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_usage_projections').get().n).toBe(projected + 3);
        expect(db.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_count'").get().value).toBe(total + 1);
        expect(db.pragma('foreign_key_check')).toEqual([]);
        console.info('active compact shutdown', { total, projectedRemaining: projected, closeMs: Math.round(performance.now() - startedAt) });
        db.close();
        db = null;
        store = createUsageEventStore({ dbPath });
        await store.prune({ before: '2026-07-01' });
        expect(await store.snapshot()).toMatchObject({ events: 1, rawEvents: 1, pending: 1 });
    } finally {
        db?.close();
        await store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}, 30000);
