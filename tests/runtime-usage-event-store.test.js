import Database from 'better-sqlite3';
import { installUsageStoreMetadata } from '../src/runtime/usage-store-maintenance.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageEventStore } from '../src/runtime/usage-event-store.js';

function event(eventId, totalTokens = 10) {
    return {
        eventId,
        streamId: `${eventId}-0`,
        hookName: 'onContentGenerated',
        sourceWorkerId: 'execution-1',
        createdAt: '2026-08-16T14:00:00.000Z',
        args: [{
            requestId: `request-${eventId}`,
            potluckKeyHash: 'sha256:test-key',
            toProvider: 'openai-codex-oauth',
            model: 'gpt-5.5',
            accountEmail: 'account@example.com',
            _runtimeUsage: { requestCount: 1, totalTokens }
        }]
    };
}

describe('runtime usage event store', () => {
    let dir;
    let store;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-usage-ledger-'));
    });

    afterEach(async () => {
        await store?.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('durably inserts a batch and ignores a duplicate eventId', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        const first = await store.appendBatch([event('event-a'), event('event-b')]);
        const replay = await store.appendBatch([event('event-a')]);
        expect(first).toMatchObject({ inserted: 2, duplicates: 0 });
        expect(replay).toMatchObject({ inserted: 0, duplicates: 1 });
        expect(await store.countEvents()).toBe(2);
    });

    test('reopens after commit and still deduplicates an event replayed before ACK', async () => {
        const dbPath = path.join(dir, 'usage.sqlite');
        store = createUsageEventStore({ dbPath });
        await store.appendBatch([event('commit-before-ack', 42)]);
        await store.close();
        store = createUsageEventStore({ dbPath });
        const replay = await store.appendBatch([event('commit-before-ack', 42)]);
        expect(replay).toMatchObject({ inserted: 0, duplicates: 1 });
        expect(await store.countEvents()).toBe(1);
    });

    test('keeps a duplicate event pending until its hook projection is durably marked', async () => {
        const dbPath = path.join(dir, 'usage.sqlite');
        store = createUsageEventStore({ dbPath });
        const first = await store.appendBatch([event('projection-crash-window', 42)]);
        expect(first.pendingEventIds).toEqual(['projection-crash-window']);

        await store.close();
        store = createUsageEventStore({ dbPath });
        const replayBeforeProjection = await store.appendBatch([event('projection-crash-window', 42)]);
        expect(replayBeforeProjection).toMatchObject({ inserted: 0, duplicates: 1 });
        expect(replayBeforeProjection.pendingEventIds).toEqual(['projection-crash-window']);

        await store.markProjected(['projection-crash-window']);
        const replayAfterProjection = await store.appendBatch([event('projection-crash-window', 42)]);
        expect(replayAfterProjection.pendingEventIds).toEqual([]);
    });

    test('tracks Potluck, model usage, and audit projection state independently', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        await store.appendBatch([event('projection-state')]);

        const initial = await store.listPendingProjections({ limit: 10 });
        expect(initial.map(item => item.projectionName).sort()).toEqual([
            'api-potluck',
            'model-usage-stats',
            'request-audit'
        ]);

        await store.completeProjection({ eventId: 'projection-state', projectionName: 'api-potluck' });
        await store.failProjection({
            eventId: 'projection-state',
            projectionName: 'model-usage-stats',
            error: 'temporary model projection failure',
            retryDelayMs: 0
        });

        const remaining = await store.listPendingProjections({ limit: 10 });
        expect(remaining.map(item => item.projectionName).sort()).toEqual([
            'model-usage-stats',
            'request-audit'
        ]);
        const snapshot = await store.snapshot();
        expect(snapshot.projections['api-potluck'].lag).toBe(0);
        expect(snapshot.projections['model-usage-stats']).toMatchObject({
            lag: 1,
            lastError: 'temporary model projection failure'
        });
        expect(snapshot.projections['request-audit'].lag).toBe(1);
    });

    test('completes and fails projection batches with one durable store call', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        await store.appendBatch([event('batch-a'), event('batch-b')]);

        await store.completeProjections([
            { eventId: 'batch-a', projectionName: 'api-potluck' },
            { eventId: 'batch-b', projectionName: 'api-potluck' }
        ]);
        await store.failProjections([
            {
                eventId: 'batch-a',
                projectionName: 'model-usage-stats',
                error: 'temporary batch failure',
                retryDelayMs: 0
            },
            {
                eventId: 'batch-b',
                projectionName: 'model-usage-stats',
                error: 'temporary batch failure',
                retryDelayMs: 0
            }
        ]);

        const remaining = await store.listPendingProjections({ limit: 20 });
        expect(remaining.filter(item => item.projectionName === 'api-potluck')).toHaveLength(0);
        expect(remaining.filter(item => item.projectionName === 'model-usage-stats')).toHaveLength(2);
        const snapshot = await store.snapshot();
        expect(snapshot.projections['api-potluck'].lag).toBe(0);
        expect(snapshot.projections['model-usage-stats']).toMatchObject({
            lag: 2,
            lastError: 'temporary batch failure'
        });
    });

    test('compacts completed payloads while retaining lightweight eventId deduplication', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        await store.appendBatch([event('compact-after-projection')]);
        const pending = await store.listPendingProjections({ limit: 10 });

        await store.completeProjections(pending);

        const snapshot = await store.snapshot();
        expect(snapshot).toMatchObject({ events: 1, rawEvents: 0, pending: 0 });
        expect(Object.values(snapshot.projections).every(projection => projection.lag === 0)).toBe(true);
        const replay = await store.appendBatch([event('compact-after-projection')]);
        expect(replay).toMatchObject({ inserted: 0, duplicates: 1, pendingEventIds: [] });
        expect(await store.countEvents()).toBe(1);
    });

    test('records bounded batch and persistence metrics without serializing a key store', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        const events = Array.from({ length: 1000 }, (_, index) => event(`event-${index}`));
        await store.appendBatch(events);
        const snapshot = await store.snapshot();
        expect(snapshot.events).toBe(1000);
        expect(snapshot.commits).toBe(1);
        expect(snapshot.lastBatchSize).toBe(1000);
        expect(snapshot.bytesWritten).toBeGreaterThan(0);
        expect(snapshot.lastCommitMs).toBeGreaterThanOrEqual(0);
    });

    test('loads the durable event count once and maintains it without rescanning on snapshots', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        await store.appendBatch([
            { ...event('cached-old'), createdAt: '2026-06-01T00:00:00.000Z' },
            { ...event('cached-recent'), createdAt: '2026-08-16T00:00:00.000Z' }
        ]);

        expect(await store.snapshot()).toMatchObject({
            events: 2,
            eventCountLoads: 1,
            snapshotCount: 1,
            lastSnapshotMs: expect.any(Number),
            maxSnapshotMs: expect.any(Number)
        });
        expect(await store.snapshot()).toMatchObject({ events: 2, eventCountLoads: 1, snapshotCount: 2 });
        expect(await store.countEvents()).toBe(2);

        await store.markProjected(['cached-old']);
        await store.prune({ before: '2026-07-01T00:00:00.000Z' });

        expect(await store.snapshot()).toMatchObject({ events: 1, eventCountLoads: 1 });
        expect(await store.countEvents()).toBe(1);
    });

    test('prunes only compacted dedupe rows older than retention and never drops pending payloads', async () => {
        store = createUsageEventStore({ dbPath: path.join(dir, 'usage.sqlite') });
        await store.appendBatch([
            { ...event('old'), createdAt: '2026-06-01T00:00:00.000Z' },
            { ...event('recent'), createdAt: '2026-08-16T00:00:00.000Z' }
        ]);
        const pendingResult = await store.prune({ before: '2026-07-01T00:00:00.000Z' });
        expect(pendingResult.deleted).toBe(0);
        expect(await store.countEvents()).toBe(2);

        await store.markProjected(['old']);
        const result = await store.prune({ before: '2026-07-01T00:00:00.000Z' });
        expect(result.deleted).toBe(1);
        expect(await store.countEvents()).toBe(1);
    });
    test('resumes an interrupted atomic backfill and skips it on repeated startup', async () => {
        const dbPath = path.join(dir,'migration.sqlite');
        store=createUsageEventStore({dbPath});await store.snapshot();await store.close();
        const db=new Database(dbPath);
        for(const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").all())db.exec(`DROP TRIGGER ${row.name}`);
        db.exec('DROP TABLE runtime_usage_store_meta');
        const insert=db.prepare("INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json) VALUES (?,'onContentGenerated','2026-06-01','2026-06-01',?)");
        db.transaction(()=>{for(let i=0;i<777;i++)insert.run(`legacy-${i}`,JSON.stringify(event(`legacy-${i}`)));})();
        const meta=installUsageStoreMetadata(db);
        expect(meta.backfillBatch(17)).toEqual({done:false,rows:17});
        expect(meta.count()).toBe(17);
        expect(db.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_backfill_cursor'").get().value).toBe(17);
        db.close();
        store=createUsageEventStore({dbPath});expect(await store.snapshot()).toMatchObject({events:777,pending:777,eventCountLoads:0});await store.close();
        const check=new Database(dbPath);expect(check.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_backfill_version'").get().value).toBe(1);check.close();
        store=createUsageEventStore({dbPath});expect(await store.countEvents()).toBe(777);
    });

    test('new-old-new writes keep the exact dedupe count; missing triggers force a detectable rebuild',async()=>{
        const dbPath=path.join(dir,'rollback.sqlite');store=createUsageEventStore({dbPath});
        await store.appendBatch([event('new')]);await store.markProjected(['new']);await store.close();
        const db=new Database(dbPath);db.pragma('foreign_keys=ON');
        // The previous writer inserts dedupe separately, replays startup backfill,
        // and prunes with SQL. The durable triggers must cover all three.
        db.prepare('INSERT INTO runtime_usage_event_dedupe VALUES (?,?)').run('old','2026-06-01');
        db.prepare("INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json) VALUES (?,'onContentGenerated','2026-06-01','2026-06-01',?)").run('old',JSON.stringify(event('old')));
        db.exec('INSERT OR IGNORE INTO runtime_usage_event_dedupe SELECT event_id,created_at FROM runtime_usage_events');
        expect(db.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_count'").get().value).toBe(2);
        db.exec("DELETE FROM runtime_usage_event_dedupe WHERE event_id='new'");
        db.close();store=createUsageEventStore({dbPath});expect(await store.countEvents()).toBe(1);await store.close();
        const legacy=new Database(dbPath);legacy.exec('DROP TRIGGER runtime_usage_dedupe_insert_v1');
        legacy.prepare('INSERT INTO runtime_usage_event_dedupe VALUES (?,?)').run('untracked-old','2026-06-01');legacy.close();
        store=createUsageEventStore({dbPath});expect(await store.snapshot()).toMatchObject({events:2,eventCountLoads:1});
        expect(await store.appendBatch([event('old')])).toMatchObject({inserted:0,duplicates:1});
    });

    test('startup compact and prune yield to append ACK and preserve pending projections and counters',async()=>{
        const dbPath=path.join(dir,'bounded.sqlite');store=createUsageEventStore({dbPath});await store.snapshot();await store.close();
        const db=new Database(dbPath);const insert=db.prepare("INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json,projected_at) VALUES (?,'onContentGenerated','2026-06-01','2026-06-01',?,?)");
        const project=db.prepare('INSERT INTO runtime_usage_projections(event_id,projection_name,status) VALUES (?,?,?)');
        db.transaction(()=>{for(let i=0;i<12000;i++){
            const id=`batch-${i}`;insert.run(id,JSON.stringify(event(id)),i<2?null:'2026-06-01');
            for(const name of ['api-potluck','model-usage-stats','request-audit'])project.run(id,name,i<2?'pending':'completed');
        }})();db.close();
        store=createUsageEventStore({dbPath});const initial=await store.snapshot();expect(initial.pending).toBe(2);
        const reader=new Database(dbPath,{readonly:true});reader.exec('BEGIN');
        const observed=reader.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events').get().n;
        const order=[];const pruning=store.prune({before:'2026-07-01'}).then(r=>{order.push('prune');return r;});
        const appended=store.appendBatch([event('ack-during-maintenance')]).then(r=>{order.push('ack');return r;});
        expect((await appended).inserted).toBe(1);expect(order[0]).toBe('ack');
        expect(reader.prepare('SELECT COUNT(*) AS n FROM runtime_usage_events').get().n).toBe(observed);
        reader.exec('COMMIT');reader.close();
        expect((await pruning).deleted).toBe(11998);
        const final=await store.snapshot();expect(final).toMatchObject({events:3,rawEvents:3,pending:3});
        expect(final.maintenance.compactBatches).toBeGreaterThan(1);expect(final.maintenance.pruneBatches).toBeGreaterThan(1);
        expect(final.maintenance.maxCompactBatchRows).toBeLessThanOrEqual(250);expect(final.maintenance.maxPruneBatchRows).toBeLessThanOrEqual(250);
        expect((await store.listPendingProjections({limit:20})).length).toBe(9);
        expect(await store.appendBatch([event('batch-0')])).toMatchObject({inserted:0});
        await store.close();const check=new Database(dbPath);
        expect(check.pragma('integrity_check',{simple:true})).toBe('ok');
        expect(check.prepare('SELECT COUNT(*) AS n FROM runtime_usage_event_dedupe').get().n).toBe(3);
        expect(check.prepare("SELECT value FROM runtime_usage_store_meta WHERE name='dedupe_count'").get().value).toBe(3);check.close();
    });

});
