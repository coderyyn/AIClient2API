// Synthetic Linux-only reset measurements. Always creates a private temporary DB;
// never accepts production config/DB paths. Output contains timings/counts only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawnSync} from 'node:child_process';
import {Worker} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {initializeUsageProjectionCompatibility,usageProjectionDigest} from '../../src/runtime/usage-projection-migration.js';
const file=fileURLToPath(import.meta.url),root=path.resolve(path.dirname(file),'../..');
const mode=process.argv[2];
if(['seed','measure'].includes(mode)) {
 const dir=process.argv[3],n=Number(process.argv[4]);process.chdir(dir);fs.mkdirSync('configs',{recursive:true});
 Object.assign(process.env,{USAGE_EVENT_DB_PATH:path.join(dir,'usage.sqlite'),USAGE_PROJECTION_ENABLED:'true',USAGE_PROJECTION_PRODUCER_EPOCH:'synthetic-reset-scale',RUNTIME_WORKER_ROLE:'control'});
 if(mode==='seed'){const db=new Database(process.env.USAGE_EVENT_DB_PATH);initializeUsageProjectionCompatibility(db,{producerEpoch:process.env.USAGE_PROJECTION_PRODUCER_EPOCH,baselineHash:usageProjectionDigest({synthetic:true})});db.close();}
 const pot=(await import(path.join(root,'src/plugins/api-potluck/index.js'))).default;
 const mod=(await import(path.join(root,'src/plugins/model-usage-stats/index.js'))).default;
 const keys=await import(path.join(root,'src/plugins/api-potluck/key-manager.js'));
 const stats=await import(path.join(root,'src/plugins/model-usage-stats/stats-manager.js'));
 const sql=await import(path.join(root,'src/plugins/api-potluck/usage-history-store.js'));
 const msql=await import(path.join(root,'src/plugins/model-usage-stats/sqlite-store.js'));
 await pot.init({});await mod.init({});await stats.getStats();
 if(mode==='seed'){
  const template=await keys.createKey('synthetic-reset-template',100);await mod.destroy();await pot.destroy();
  const store=JSON.parse(fs.readFileSync('configs/api-potluck-keys.json'));const value=store.keys[template.id];store.keys={};
  const db=new Database(process.env.USAGE_EVENT_DB_PATH);
  const model={updatedAt:null,summary:{totalTokens:n*30,requestCount:n*30},providers:{synthetic:{summary:{totalTokens:n*30},models:{synthetic:{totalTokens:n*30}}}},accounts:{},daily:{},accountUsageEvents:{}};
  db.transaction(()=>{
   for(let i=0;i<n;i++){
    const id=`synthetic-reset-${i}`;store.keys[id]={...value,id,totalTokens:30,totalUsage:30};
    sql.savePotluckCounters(id,{totalTokens:30,totalUsage:30},1);
    const history={};for(let d=1;d<=30;d++){const date=`2026-11-${String(d).padStart(2,'0')}`;history[date]={summary:{totalTokens:1,requestCount:1},models:{synthetic:{totalTokens:1}},providers:{synthetic:{totalTokens:1}},providerModels:{synthetic:{synthetic:{totalTokens:1}}}};
     (model.daily[date]||={totalTokens:n,requestCount:n,models:{synthetic:{totalTokens:n}},accounts:{}}).accounts[`synthetic:${i}`]={summary:{totalTokens:1},models:{synthetic:{totalTokens:1}}};}
    sql.persistUsageHistory(id,history,{synthetic:{totalTokens:30}});
    model.accounts[`synthetic:${i}`]={provider:'synthetic',providerUuid:String(i),summary:{totalTokens:30},models:{synthetic:{totalTokens:30}}};
   }
  })();
  msql.persistModelUsageState(model);fs.writeFileSync('configs/api-potluck-keys.json',JSON.stringify(store));db.close();sql.closeUsageHistoryStore();msql.closeModelUsageStore();
  console.log('SEEDED');
 }else{
  fs.writeFileSync('configs/token-store.json',JSON.stringify({tokens:{'synthetic-admin':{expiryTime:Date.now()+60000}}}));
  const pRoutes=(await import(path.join(root,'src/plugins/api-potluck/api-routes.js'))).handlePotluckApiRoutes;
  const mRoutes=(await import(path.join(root,'src/plugins/model-usage-stats/api-routes.js'))).handleModelUsageStatsRoutes;
  const worker=new Worker(`const {parentPort,workerData}=require('node:worker_threads');const Database=require(workerData.module);const db=new Database(workerData.db);db.pragma('busy_timeout=0');let busy=0,free=0,maxBlockedMs=0,first=null;const timer=setInterval(()=>{try{db.exec('BEGIN IMMEDIATE');db.exec('ROLLBACK');free++;if(first!==null){maxBlockedMs=Math.max(maxBlockedMs,performance.now()-first);first=null;}}catch(e){if(e.code!=='SQLITE_BUSY')throw e;busy++;first??=performance.now();}},2);parentPort.on('message',()=>{clearInterval(timer);if(first!==null)maxBlockedMs=Math.max(maxBlockedMs,performance.now()-first);db.close();parentPort.postMessage({busy,free,maxBlockedMs});parentPort.close();});parentPort.postMessage('ready');`,{eval:true,workerData:{db:process.env.USAGE_EVENT_DB_PATH,module:path.join(root,'node_modules/better-sqlite3')}});
  await new Promise(r=>worker.once('message',r));
  const traces=[];let route;for(const [name,db] of [['potluck',pot.usageProjection.store.db],['modelstats',mod.usageProjection.store.db]]){let start;const exec=db.exec.bind(db);db.exec=sql=>{const out=exec(sql);if(sql==='BEGIN IMMEDIATE')start=performance.now();if(sql==='COMMIT'&&start){traces.push({route,name,writerMs:performance.now()-start});start=null;}return out;};}
  const server=http.createServer(async(req,res)=>{if(req.url.startsWith('/api/potluck'))await pRoutes(req.method,req.url,req,res);else await mRoutes(req.method,req.url,req,res,{REQUIRED_API_KEY:'synthetic-admin'});});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const responses=[];
  for(route of ['/api/potluck/stats/reset-tokens','/api/model-usage-stats/reset-tokens','/api/model-usage-stats/reset']){
   const start=performance.now();const response=await fetch(`http://127.0.0.1:${server.address().port}${route}`,{method:'POST',headers:{authorization:'Bearer synthetic-admin'}});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));responses.push({route,status:response.status,httpMs:performance.now()-start});
  }
  assert.equal((await keys.getStats()).totalTokens,0);assert.equal((await stats.getStats()).summary.totalTokens,0);
  const counters=pot.usageProjection.store.db.prepare('SELECT counters_json FROM potluck_usage_counters').all();assert.equal(counters.length,n);assert.ok(counters.every(r=>JSON.parse(r.counters_json).totalTokens===0));
  const observation=new Promise(r=>worker.once('message',r));const exited=new Promise(r=>worker.once('exit',r));worker.postMessage('stop');const locks=await observation;await exited;
  await new Promise(r=>server.close(r));await mod.destroy();await pot.destroy();
  console.log('RESULT '+JSON.stringify({size:n,historyRows:n*30,dailyAccountBlocks:n*30,traces,responses,locks}));
 }
}else{
 const out=process.argv[3];assert.ok(out&&path.isAbsolute(out),'Usage: node reset-scale-probe.mjs run /absolute/report.json');
 const results=[];for(const n of [10,100,1000]){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reset-scale-'));
  try{
   for(const step of ['seed','measure']){const result=spawnSync(process.execPath,[file,step,dir,String(n)],{encoding:'utf8',timeout:120000});if(result.status!==0)throw new Error(result.stderr+result.stdout);if(step==='measure'){results.push(JSON.parse(result.stdout.match(/RESULT (.*)/)[1]));}}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
  fs.writeFileSync(out,JSON.stringify({synthetic:true,writerBudgetMs:500,results},null,2));
  if(results.at(-1).traces.some(t=>t.writerMs>500)){console.log('STOP writer budget exceeded; new reset design required');break;}
 }
 console.log(JSON.stringify(results));
}
