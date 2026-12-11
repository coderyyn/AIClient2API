import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runMaintenanceBatch} from '../src/runtime/sqlite-maintenance-retry.js';

function fixture(t) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'maintenance-lock-'));
 const a=new Database(path.join(dir,'test.sqlite'));a.pragma('journal_mode=WAL');a.pragma('busy_timeout=5000');
 a.exec('CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1)');
 const b=new Database(path.join(dir,'test.sqlite'));
 t.after(()=>{if(b.inTransaction)b.exec('ROLLBACK');b.close();a.close();fs.rmSync(dir,{recursive:true});});
 return {a,b};
}

test('real two-connection deferred read upgrade reproduces SQLITE_BUSY_SNAPSHOT',t=>{
 const {a,b}=fixture(t);a.exec('BEGIN');a.prepare('SELECT * FROM items').all();b.exec('INSERT INTO items VALUES (2)');
 assert.throws(()=>a.exec('DELETE FROM items'),e=>e.code==='SQLITE_BUSY_SNAPSHOT');a.exec('ROLLBACK');
});
test('whole immediate batch retries lock release, retains atomicity and normal timeout',async t=>{
 const {a,b}=fixture(t);b.exec('BEGIN IMMEDIATE');b.exec('INSERT INTO items VALUES (2)');
 const controller=new AbortController();setTimeout(()=>b.exec('COMMIT'),120);
 const count=await runMaintenanceBatch(a,a.transaction(()=>a.prepare('DELETE FROM items').run().changes),[],controller.signal);
 assert.equal(count,2);assert.equal(a.pragma('busy_timeout',{simple:true}),5000);
});
test('permanent lock has finite budget and structured SQLite code; non-lock errors are not retried',async t=>{
 const {a,b}=fixture(t);b.exec('BEGIN IMMEDIATE');
 const start=performance.now();await assert.rejects(runMaintenanceBatch(a,a.transaction(()=>a.exec('DELETE FROM items')),[],new AbortController().signal),e=>e.code==='SQLITE_BUSY'&&e.maintenance.attempts===7&&e.maintenance.budgetMs===3000);
 assert.ok(performance.now()-start<3100);assert.equal(a.prepare('SELECT count(*) n FROM items').get().n,1);
 b.exec('ROLLBACK');let calls=0;await assert.rejects(runMaintenanceBatch(a,a.transaction(()=>{calls++;throw Object.assign(new Error('bad'),{code:'SQLITE_CONSTRAINT'});}),[],new AbortController().signal),{code:'SQLITE_CONSTRAINT'});assert.equal(calls,1);
});
test('close signal interrupts lock backoff without waiting for SQLite busy_timeout',async t=>{
 const {a,b}=fixture(t);b.exec('BEGIN IMMEDIATE');const controller=new AbortController();
 setTimeout(()=>controller.abort(),60);const start=performance.now();
 await assert.rejects(runMaintenanceBatch(a,a.transaction(()=>a.exec('DELETE FROM items')),[],controller.signal),{name:'AbortError'});
 assert.ok(performance.now()-start<300);assert.equal(a.pragma('busy_timeout',{simple:true}),5000);
});
import {createUsageEventStore} from '../src/runtime/usage-event-store.js';

test('real worker prune retries, preserves pending and ACK/count/dedupe, and is singleflight',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-lock-'));const dbPath=path.join(dir,'usage.sqlite');
 let store=createUsageEventStore({dbPath});await store.snapshot();const b=new Database(dbPath);
 t.after(async()=>{if(b.inTransaction)b.exec('ROLLBACK');b.close();await store.close();fs.rmSync(dir,{recursive:true});});
 await store.appendBatch([{eventId:'pending',createdAt:'2026-01-01'}]);
 b.exec("INSERT INTO runtime_usage_event_dedupe VALUES ('expired','2026-01-01'); BEGIN IMMEDIATE");
 const one=store.prune({before:'2026-07-01'});const two=store.prune({before:'2026-07-01'});
 setTimeout(()=>b.exec('COMMIT'),150);
 assert.deepEqual(await one,{deleted:1});assert.deepEqual(await two,{deleted:1});
 const ack=await store.appendBatch([{eventId:'after-lock'}]);assert.equal(ack.inserted,1);
 assert.equal((await store.appendBatch([{eventId:'pending'}])).duplicates,1);
 const snap=await store.snapshot();assert.equal(snap.events,2);assert.equal(snap.pending,2);
 assert.equal(b.prepare('SELECT count(*) n FROM runtime_usage_event_dedupe').get().n,2);
 b.exec("INSERT INTO runtime_usage_event_dedupe VALUES ('close-expired','2026-01-01'); BEGIN IMMEDIATE");const pruning=store.prune({before:'2027-01-01'});
 await new Promise(r=>setTimeout(r,100));const start=performance.now();const closed=await store.close();
 assert.ok(performance.now()-start<500);assert.equal((await pruning).interrupted,true);
 assert.equal(closed.closed,true);assert.equal(closed.checkpoint[0].busy,1);
});

test('worker lock exhaustion transports code and committed progress without reporting success',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-budget-'));const dbPath=path.join(dir,'usage.sqlite');
 const store=createUsageEventStore({dbPath});await store.snapshot();const b=new Database(dbPath);
 t.after(async()=>{if(b.inTransaction)b.exec('ROLLBACK');b.close();await store.close();fs.rmSync(dir,{recursive:true});});
 b.exec("INSERT INTO runtime_usage_event_dedupe VALUES ('expired','2026-01-01'); BEGIN IMMEDIATE");
 await assert.rejects(store.prune({before:'2026-07-01'}),e=>e.code==='SQLITE_BUSY'&&e.maintenance.deleted===0&&e.maintenance.exhausted);
 b.exec('ROLLBACK');assert.equal((await store.snapshot()).maintenance.lastError.code,'SQLITE_BUSY');
 assert.deepEqual(await store.prune({before:'2026-07-01'}),{deleted:1});
});

test('failed prune batch retains already committed cursor/deleted progress and exact counters',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-progress-'));const dbPath=path.join(dir,'usage.sqlite');
 const store=createUsageEventStore({dbPath});await store.snapshot();const b=new Database(dbPath);
 t.after(async()=>{if(b.inTransaction)b.exec('ROLLBACK');b.close();await store.close();fs.rmSync(dir,{recursive:true});});
 const total=100000;const insert=b.prepare("INSERT INTO runtime_usage_event_dedupe VALUES (?,'2026-01-01')");
 b.transaction(()=>{for(let i=0;i<total;i++)insert.run(`expired-${i}`);})();
 const pruning=store.prune({before:'2026-07-01'}).catch(e=>e);
 const read=b.prepare('SELECT value FROM runtime_usage_store_meta WHERE name=\'dedupe_count\'');
 const deadline=performance.now()+1500;
 while(read.get().value===total&&performance.now()<deadline)await new Promise(r=>setImmediate(r));
 b.exec('BEGIN IMMEDIATE');const result=await pruning;
 assert.equal(result.code,'SQLITE_BUSY');assert.equal(result.maintenance.phase,'prune');
 assert.ok(result.maintenance.deleted>0);assert.ok(result.maintenance.cursor>0);
 assert.equal(read.get().value,total-result.maintenance.deleted);
 b.exec('ROLLBACK');assert.equal((await store.countEvents()),total-result.maintenance.deleted);
 const remainder=await store.prune({before:'2026-07-01'});assert.equal(remainder.deleted,total-result.maintenance.deleted);
 assert.equal(await store.countEvents(),0);
});

import {createUsageMaintenanceBatches} from '../src/runtime/usage-maintenance-batches.js';

test('retained scan and empty compact finish under independent writer without acquiring it',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'empty-maint-'));const dbPath=path.join(dir,'usage.sqlite');
 const store=createUsageEventStore({dbPath});await store.snapshot();const b=new Database(dbPath);
 t.after(async()=>{if(b.inTransaction)b.exec('ROLLBACK');b.close();await store.close();fs.rmSync(dir,{recursive:true});});
 const add=b.prepare("INSERT INTO runtime_usage_event_dedupe VALUES (?,'2026-12-01')");
 b.transaction(()=>{for(let i=0;i<501;i++)add.run(`retained-${i}`);})();
 b.exec('BEGIN IMMEDIATE');const start=performance.now();
 assert.deepEqual(await store.prune({before:'2026-07-01'}),{deleted:0});
 assert.ok(performance.now()-start<500);assert.equal((await store.snapshot()).events,501);
});

test('scan releases snapshot; revalidation protects inserted raw, changed retention and reused rowid',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'scan-recheck-'));const dbPath=path.join(dir,'usage.sqlite');
 const store=createUsageEventStore({dbPath});await store.snapshot();const a=new Database(dbPath),b=new Database(dbPath);
 t.after(async()=>{a.close();b.close();await store.close();fs.rmSync(dir,{recursive:true});});
 const batches=createUsageMaintenanceBatches(a);
 b.exec("INSERT INTO runtime_usage_event_dedupe VALUES ('raw','2026-01-01'),('retention','2026-01-01'),('replaced','2026-01-01')");
 const rows=batches.scanPrune(0,3);assert.equal(a.inTransaction,false);
 b.exec("INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json) VALUES ('raw','test','2026-01-01','2026-01-01','{}'); UPDATE runtime_usage_event_dedupe SET created_at='2026-12-01' WHERE event_id='retention'; DELETE FROM runtime_usage_event_dedupe WHERE event_id='replaced'; INSERT INTO runtime_usage_event_dedupe VALUES ('replacement','2026-01-01')");
 assert.equal(await runMaintenanceBatch(a,batches.prune,[batches.pruneCandidates(rows,'2026-07-01'),'2026-07-01'],new AbortController().signal),0);
 assert.equal(b.prepare('SELECT count(*) n FROM runtime_usage_event_dedupe').get().n,3);
 b.exec("UPDATE runtime_usage_events SET projected_at='done' WHERE event_id='raw'; INSERT INTO potluck_applied_events(event_id,key_ref) VALUES ('raw','fixture'); INSERT INTO model_usage_applied_events VALUES ('raw','done')");
 const compact=batches.scanCompact();assert.equal(a.inTransaction,false);
 b.exec("UPDATE runtime_usage_events SET projected_at=NULL WHERE event_id='raw'");
 assert.equal(await runMaintenanceBatch(a,batches.compact,[compact],new AbortController().signal),0);
 assert.equal(b.prepare('SELECT count(*) n FROM potluck_applied_events').get().n,1);
 b.exec("UPDATE runtime_usage_events SET projected_at='done' WHERE event_id='raw'");
 const again=batches.scanCompact();
 b.exec("DELETE FROM runtime_usage_events WHERE event_id='raw'; INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json,projected_at) VALUES ('raw','test','2026-01-01','2026-01-01','{}','done')");
 assert.equal(await runMaintenanceBatch(a,batches.compact,[again],new AbortController().signal),0);
 assert.equal(b.prepare('SELECT count(*) n FROM model_usage_applied_events').get().n,1);
 assert.equal(await runMaintenanceBatch(a,batches.compact,[batches.scanCompact()],new AbortController().signal),1);
 assert.equal(b.prepare('SELECT count(*) n FROM model_usage_applied_events').get().n,0);
 assert.equal((await store.snapshot()).rawEvents,0);
});

test('million retained rows scan without fixed sleeps while append ACK and close remain responsive', async t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'worker-retained-million-'));const file=path.join(dir,'usage.sqlite');
 const store=createUsageEventStore({dbPath:file});await store.snapshot();const seed=new Database(file);
 seed.exec("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000000) INSERT INTO runtime_usage_event_dedupe SELECT 'retained-'||i,'2099-01-01' FROM n");
 seed.close();t.after(async()=>{await store.close();fs.rmSync(dir,{recursive:true});});
 let stopped=false,appends=0,maxACK=0;
 const producer=(async()=>{while(!stopped){const start=performance.now();await store.appendBatch([{eventId:`append-${appends++}`,createdAt:'2099-01-01'}]);maxACK=Math.max(maxACK,performance.now()-start);await new Promise(r=>setTimeout(r,2));}})();
 const start=performance.now();assert.deepEqual(await store.prune({before:'2026-07-01'}),{deleted:0});const elapsed=performance.now()-start;
 stopped=true;await producer;
 const state=await store.snapshot();assert.equal(state.events,1000000+appends);assert.equal(state.pending,appends);assert.ok(appends>0);assert.ok(maxACK<2000);assert.ok(elapsed<15000,`retained scan ${elapsed}ms must avoid 40s fixed sleeps`);
 const closeStart=performance.now();await store.close();assert.ok(performance.now()-closeStart<2000);
 console.log(JSON.stringify({fixture:'retained-million',elapsed,appends,maxACK,closeMs:performance.now()-closeStart,pruneBatches:state.maintenance.pruneBatches}));
});
