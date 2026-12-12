import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {exportRollback,rollbackSnapshot} from '../scripts/usage-projection/export-rollback.mjs';
import {initializeUsageProjectionCompatibility,usageProjectionDigest as digest,assertUsageProjectionCompatibility} from '../src/runtime/usage-projection-migration.js';
const file=fileURLToPath(import.meta.url);
async function scenario(name,dir) {
 process.chdir(dir);fs.mkdirSync('configs',{recursive:true});
 const options={db:path.join(dir,'usage.sqlite'),keys:path.join(dir,'configs/api-potluck-keys.json'),model:path.join(dir,'configs/model-usage-stats.json'),state:path.join(dir,'export'),evidence:path.join(dir,'evidence.json')};
 Object.assign(process.env,{USAGE_EVENT_DB_PATH:options.db,USAGE_PROJECTION_ENABLED:'true',USAGE_PROJECTION_PRODUCER_EPOCH:'synthetic-export',RUNTIME_WORKER_ROLE:'control'});
 let db=new Database(options.db);initializeUsageProjectionCompatibility(db,{producerEpoch:'synthetic-export',baselineHash:digest({synthetic:true})});db.close();
 const pot=(await import('../src/plugins/api-potluck/index.js')).default;
 const mod=(await import('../src/plugins/model-usage-stats/index.js')).default;
 const keys=await import('../src/plugins/api-potluck/key-manager.js');
 const stats=await import('../src/plugins/model-usage-stats/stats-manager.js');
 const sql=await import('../src/plugins/api-potluck/usage-history-store.js');
 const modelSql=await import('../src/plugins/model-usage-stats/sqlite-store.js');
 await pot.init({});await mod.init({});const key=await keys.createKey('synthetic-export',100);await stats.getStats();
 const unused=name==='new-key' ? await keys.createKey('synthetic-unused',100) : null;
 const ledger=new (await import('../src/runtime/usage-event-store.js')).UsageEventStore({dbPath:options.db});await ledger.snapshot();await ledger.close();
 sql.savePotluckCounters(key.id,{totalTokens:7,totalUsage:1,todayUsage:1},1);
 sql.persistUsageHistory(key.id,{'2026-12-12':{totalTokens:7}},{synthetic:{totalTokens:7}});
 const modelState={updatedAt:null,summary:{totalTokens:7,requestCount:1},providers:{},accounts:{'synthetic:account':{summary:{totalTokens:7},models:{}}},daily:{},accountUsageEvents:{'synthetic:account':[{timestamp:'2026-12-12T00:00:00Z',totalTokens:4}]}};
 modelSql.persistModelUsageState(modelState);
 modelSql.persistModelUsageEvent('synthetic-attempt',modelState,{accountKey:'synthetic:account',accountEvent:{timestamp:'2026-12-12T00:00:01Z',totalTokens:3}});
 sql.savePotluckWatermark(key.id,'synthetic-watermark',{totalTokens:7},'2026-12-12T00:00:00Z');sql.recordPotluckProjectionMarker(key.id,'synthetic-marker');
 // Shut down without letting stale live state become the authority.
 await mod.destroy();await pot.destroy();sql.closeUsageHistoryStore?.();modelSql.closeModelUsageStore();
 db=new Database(options.db);
 const snapshot=rollbackSnapshot(db,options.keys);
 const zero={inFlight:0,pendingProjections:0,durablePending:0,spooled:0,unacked:0,redisPending:0,persistenceBacklog:0,runtimeSpooled:0,writerStopped:true,flushComplete:true,baselineHash:snapshot.sourceHash};
 const evidence={producerEpoch:'synthetic-export',previousEpoch:'synthetic-old',baselineHash:snapshot.sourceHash,cutoff:'2026-12-12T01:00:00Z',sourceFence:{streamHash:digest('stream'),spoolHash:digest('spool'),bridgeHash:digest('bridge'),admissionStopped:true,oldProducersStopped:true},samples:[{...zero,at:'2026-12-12T00:00:00Z'},{...zero,at:'2026-12-12T00:00:01Z'}]};
 fs.writeFileSync(options.evidence,JSON.stringify(evidence));
 const original=fs.readFileSync(options.keys,'utf8');
 const hostileTmp=options.keys+'.export-tmp', victim=path.join(dir,'victim.json');
 if(['tmp-public','tmp-symlink','tmp-hardlink'].includes(name)){
  fs.writeFileSync(victim,'sentinel',{mode:0o644});
  if(name==='tmp-public')fs.writeFileSync(hostileTmp,'pre-existing',{mode:0o644});
  else if(name==='tmp-symlink')fs.symlinkSync(victim,hostileTmp);
  else fs.linkSync(victim,hostileTmp);
 }
 if(name==='drain'){
  evidence.samples[1].redisPending=1;fs.writeFileSync(options.evidence,JSON.stringify(evidence));
  await assert.rejects(exportRollback(options),/not drained/);assert.equal(fs.readFileSync(options.keys,'utf8'),original);
 }else if(name==='schema'){
  db.exec('ALTER TABLE potluck_usage_counters ADD COLUMN future INTEGER');await assert.rejects(exportRollback(options),/unsupported schema/);
 }else if(name==='pending'){
  db.exec("INSERT INTO runtime_usage_events(event_id,hook_name,created_at,billing_date,payload_json) VALUES('pending','test','2026-12-12','2026-12-12','{}')");
  await assert.rejects(exportRollback(options),/durable pending/);assert.equal(fs.readFileSync(options.keys,'utf8'),original);
 }else {
  const phase=name==='after-json'?'json-written':name==='after-commit'?'sql-committed':name==='before-commit'?'before-commit':null;
  if(phase){const child=spawnSync(process.execPath,[file,'export-child',JSON.stringify(options),phase],{encoding:'utf8',timeout:20000});assert.equal(child.status,73,child.stderr+child.stdout);
   assert.notEqual(JSON.parse(fs.readFileSync(path.join(options.state,'intent.json'))).body.phase,'complete');}
  assert.equal((await exportRollback(options)).complete,true);
  assert.equal((await exportRollback(options)).complete,true);
  for(const target of [options.keys,options.model,path.join(options.state,'intent.json')]){
   assert.ok(fs.lstatSync(target).isFile());assert.equal(fs.statSync(target).mode&0o777,0o600);
  }
  if(['tmp-public','tmp-symlink','tmp-hardlink'].includes(name)){
   assert.equal(fs.readFileSync(victim,'utf8'),'sentinel');
   assert.equal(fs.readFileSync(hostileTmp,'utf8'),name==='tmp-public'?'pre-existing':'sentinel');
   if(name==='tmp-symlink')assert.ok(fs.lstatSync(hostileTmp).isSymbolicLink());
  }
  const output=JSON.parse(fs.readFileSync(options.keys));assert.equal(output.keys[key.id].totalTokens,7);
  if(unused){assert.equal(output.keys[unused.id].totalTokens,0);assert.equal(output.keys[unused.id].totalUsage,0);}
  const modelOutput=JSON.parse(fs.readFileSync(options.model));assert.equal(modelOutput.summary.totalTokens,7);
  assert.equal(modelOutput.accountUsageEvents['synthetic:account'].reduce((n,e)=>n+e.totalTokens,0),7);
  assert.equal(db.prepare('SELECT count(*) n FROM potluck_request_watermarks').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM potluck_applied_events').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM model_usage_applied_events').get().n,1);
  assert.throws(()=>assertUsageProjectionCompatibility(db,'synthetic-export'),/explicit import/);
  assert.equal(JSON.parse(db.prepare('SELECT state_json FROM model_usage_state').get().state_json).summary.totalTokens,7);
  if(name==='old-writer'||unused){
   const child=spawnSync(process.execPath,[file,'old',dir,key.id,unused?.id||''],{encoding:'utf8',timeout:20000});
   assert.equal(child.status,0,child.stderr+child.stdout);
   const before=fs.readFileSync(options.keys,'utf8');
   assert.throws(()=>assertUsageProjectionCompatibility(db,'synthetic-export'),/explicit import/);
   await assert.rejects(exportRollback(options),/explicit migration/);
   assert.equal(fs.readFileSync(options.keys,'utf8'),before);
   assert.ok(db.prepare('SELECT legacy_write_revision n FROM usage_projection_compat').get().n>0);
  }
 }
 db.close();console.log('RESULT '+JSON.stringify({name,passed:true}));
}
async function old(dir,id,unused){
 process.chdir(dir);Object.assign(process.env,{USAGE_EVENT_DB_PATH:path.join(dir,'usage.sqlite'),USAGE_PROJECTION_ENABLED:'false',RUNTIME_WORKER_ROLE:'control'});
 const root=process.env.OLD_USAGE_SOURCE;assert.ok(root,'OLD_USAGE_SOURCE must point to fixed old source');
 const pot=(await import(root+'/plugins/api-potluck/index.js')).default,mod=(await import(root+'/plugins/model-usage-stats/index.js')).default;
 const keys=await import(root+'/plugins/api-potluck/key-manager.js');const stats=await import(root+'/plugins/model-usage-stats/stats-manager.js');
 await pot.init({});await mod.init({});assert.equal((await keys.getKey(id)).totalTokens,7);
 if(unused){assert.equal((await keys.getKey(unused)).totalTokens,0);assert.equal((await keys.getKey(unused)).totalUsage,0);}
 await keys.incrementUsage(id,'synthetic','synthetic',{promptTokens:3,totalTokens:3,requestCount:1},'old-increment');
 assert.equal((await keys.getKey(id)).totalTokens,10);
 assert.equal((await stats.getStats()).summary.totalTokens,7);
 const context={requestId:'old-model-increment',_monitorRequestId:'old-model-increment',model:'synthetic',toProvider:'synthetic',providerUuid:'synthetic',isStream:false};
 await mod.hooks.onUnaryResponse({...context,nativeResponse:{usage:{prompt_tokens:3,total_tokens:3}}});
 await mod.hooks.onContentGenerated(context);
 assert.equal((await stats.getStats()).summary.totalTokens,10,'fixed f1 modelstats real hook must increment exported baseline');
 await keys.resetAllTokenStats();await stats.resetTokenStats();assert.equal((await keys.getKey(id)).totalTokens,0);
 assert.equal((await stats.getStats()).summary.totalTokens,0,'fixed f1 modelstats reset must zero incremented state');
 await mod.destroy();await pot.destroy();
}
if(process.argv[2]==='scenario')await scenario(process.argv[3],process.argv[4]);
else if(process.argv[2]==='export-child')await exportRollback(JSON.parse(process.argv[3]),{afterPhase(p){if(p===process.argv[4])process.exit(73);}});
else if(process.argv[2]==='old')await old(process.argv[3],process.argv[4],process.argv[5]);
else for(const name of ['drain','schema','pending','tmp-public','tmp-symlink','tmp-hardlink','after-json','before-commit','after-commit','old-writer','new-key'])test(`rollback export ${name}`,()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rollback-export-'));
 try{const child=spawnSync(process.execPath,[file,'scenario',name,dir],{encoding:'utf8',timeout:30000});assert.equal(child.status,0,child.stderr+child.stdout);assert.match(child.stdout,/RESULT/);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
