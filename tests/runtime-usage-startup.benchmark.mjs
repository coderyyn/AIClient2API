// Synthetic, isolated distribution benchmark. No production database is opened.
import Database from 'better-sqlite3';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createUsageEventStore } from '../src/runtime/usage-event-store.js';

const directory = path.resolve(process.argv[2] || 'Temp/aiclient-followup-20261211');
const workerPath = process.argv[3] && path.resolve(process.argv[3]);
const scale = Number(process.argv[4] || 50000);
const label = process.argv[5] || 'baseline';
const stabilize = process.argv.includes('--stabilize');
fs.mkdirSync(directory, {recursive:true});
async function open(dbPath) {
    if (!workerPath) return createUsageEventStore({dbPath});
    const worker = new Worker(workerPath, {workerData:{dbPath}});
    let id=0;
    const calls=new Map();
    worker.on('message',m=>{const c=calls.get(m.id);if(!c)return;calls.delete(m.id);m.error?c.reject(new Error(m.error.message)):c.resolve(m.result);});
    worker.on('error',error=>{for(const c of calls.values())c.reject(error);});
    const call=(action,payload={})=>new Promise((resolve,reject)=>{const key=++id;calls.set(key,{resolve,reject});worker.postMessage({id:key,action,payload});});
    return {snapshot:()=>call('snapshot'),prune:p=>call('prune',p),appendBatch:events=>call('appendBatch',{events}),close:async()=>{await call('close');await worker.terminate();}};
}
const rows=[];
for (const distribution of ['dedupe','raw']) {
    const dbPath=path.join(directory,`${label}-${distribution}-${scale}.sqlite`);
    if(fs.existsSync(dbPath))throw new Error(`Refuse to overwrite fixture: ${dbPath}`);
    // Seed the old schema even when benchmarking a newer worker.
    const seed=createUsageEventStore({dbPath});await seed.snapshot();await seed.close();
    const db=new Database(dbPath);db.pragma('journal_mode=WAL');
    for(const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'runtime_usage_%'").all()) db.exec(`DROP TRIGGER ${row.name}`);
    db.exec('DROP TABLE IF EXISTS runtime_usage_store_meta');
    for(const name of ['runtime_usage_events_projected_sequence_idx','runtime_usage_events_pending_sequence_idx','runtime_usage_projections_last_state_idx','runtime_usage_projections_lag_idx'])db.exec(`DROP INDEX IF EXISTS ${name}`);
    const dedupe=db.prepare('INSERT INTO runtime_usage_event_dedupe VALUES (?,?)');
    const raw=db.prepare(`INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json,projected_at) VALUES (?,'onContentGenerated',?,'2026-06-01',?,?)`);
    const projection=db.prepare(`INSERT INTO runtime_usage_projections(event_id,projection_name,status) VALUES (?,?,?)`);
    const payload=JSON.stringify({eventId:'synthetic',hookName:'onContentGenerated',args:[],padding:'x'.repeat(1024)});
    db.transaction(()=>{
        for(let i=0;i<scale;i++){
            const id=`synthetic-${i}`;dedupe.run(id,'2026-06-01T00:00:00.000Z');
            if(distribution==='raw'||i<2){
                raw.run(id,'2026-06-01T00:00:00.000Z',payload,i<2?null:'2026-06-01');
                for(const name of ['api-potluck','model-usage-stats','request-audit'])projection.run(id,name,i<2?'pending':'completed');
            }
        }
    })();db.close();
    for(let run=1;run<=2;run++){
        const started=performance.now(),store=await open(dbPath);
        const snapshot=await store.snapshot(),readyMs=performance.now()-started;
        const appendStart=performance.now();await store.appendBatch([{eventId:`probe-${run}`,hookName:'onContentGenerated',args:[]}]);
        const ackMs=performance.now()-appendStart;
        let pruneMs=null, maintenanceAckMs=null, ackBeforePrune=null, backgroundDrainMs=null;
        if(run===1 && stabilize){
            const t=performance.now();let state=await store.snapshot();
            while(state.rawEvents>state.pending){await new Promise(r=>setTimeout(r,5));state=await store.snapshot();}
            backgroundDrainMs=performance.now()-t;
        }
        if(run===2){
            const t=performance.now();let finished=false;
            const pruning=store.prune({before:'2026-07-01'}).then(r=>{finished=true;return r;});
            const ackStart=performance.now();await store.appendBatch([{eventId:'ack-during-prune',hookName:'onContentGenerated',args:[]}]);
            maintenanceAckMs=performance.now()-ackStart;ackBeforePrune=!finished;
            await pruning;pruneMs=performance.now()-t;
        }
        const afterMaintenance=await store.snapshot();
        await store.close();
        rows.push({label,distribution,scale,run,readyMs,ackMs,pruneMs,maintenanceAckMs,ackBeforePrune,backgroundDrainMs,phaseMs:snapshot.phaseMs,maintenance:afterMaintenance.maintenance,finalPhaseMs:afterMaintenance.phaseMs,events:snapshot.events,rawEvents:snapshot.rawEvents,pending:snapshot.pending,databaseBytes:snapshot.databaseBytes});
    }
}
const output=path.join(directory,`${label}-${scale}.json`);fs.writeFileSync(output,JSON.stringify(rows,null,2));console.log(JSON.stringify(rows,null,2));
