import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { handleAuditReport } from '../src/ui-modules/audit-report-api.js';
import { setGptRequestStore } from '../src/plugins/request-audit/api-routes.js';

const now = Date.now();
const iso = offset => new Date(now + offset).toISOString();
const window = { since: iso(-86400000), until: iso(0) };
function event(id, fields = {}) {
    return { requestId:id, timestamp:iso(-1000), request:{method:'POST',path:'/v1/messages',toProvider:'anthropic',model:'claude'},
        status:{outcome:'success',httpStatus:200}, response:{durationMs:10}, usage:{totalTokens:20}, ...fields };
}
async function setup(t, options={}) {
    const dir = mkdtempSync(join(tmpdir(),'audit-report-'));
    const store = await new GptRequestStore({dbPath:join(dir,'audit.db'),clock:()=>now,...options}).init();
    setGptRequestStore(store);
    t.after(async () => {
        setGptRequestStore(null);
        await store.close();
        rmSync(dir,{recursive:true,force:true,maxRetries:5});
    });
    return store;
}
async function query(path, params={}, expected=200) {
    const route = '/api/request-audit/'+path;
    const url = route+'?'+new URLSearchParams({...window,unified:1,...params});
    let status, result;
    const res = {writeHead(code){status=code;},end(body){result=JSON.parse(body);}};
    await handleAuditReport('GET',route,{url},res,{_requestAuditSkipAuth:true,
        _requestAuditAnalysisStore:{readFreshness:async()=>({}),readDiagnostics:async()=>({})}});
    assert.equal(status,expected,JSON.stringify(result).slice(0,180));
    return result.data;
}
test('Gemini dispatcher suffixes reach summary, minute trend and snapshot, excluding token counters',async t=>{
    const store=await setup(t);
    const paths=['/v1beta/models/gemini:generateContent/suffix',
        '/embedded/prefix/v1beta/models/gemini:streamGenerateContent/suffix',
        '/internal/v1beta/models/gemini:generateContent/suffix',
        '/internal/v1beta/models/gemini:streamGenerateContent/suffix',
        '/api/potluckuser/v1beta/models/gemini:streamGenerateContent/suffix',
        '/v1beta/models/gemini:generateContent/count_tokens','/v1/messages/count_tokens',
        '/v1beta/models/gemini:countTokens','/internal/gpt-diagnostics','/api/potluckuser/usage'];
    store.appendBatch(paths.map((path,i)=>event('route'+i,{request:{method:'POST',path,toProvider:'gemini-antigravity'}})));
    const filters={model:'gemini'};
    const data=await query('summary',filters);
    assert.equal(data.summary.requestCount,5);
    assert.equal(data.dashboard.points.reduce((sum,p)=>sum+p.requests,0),5);
    const page=await query('requests',{...filters,snapshot:data.snapshot});
    assert.deepEqual(page.requests.map(e=>e.requestId).sort(),['route0','route1','route2','route3','route4']);
    assert.equal(store.db.prepare('SELECT count(*) FROM gpt_requests').pluck().get(),5);
});

test('one cohort for generation requests, capture faults, unassigned, retry and advanced filters',async t=>{
    const store=await setup(t);
    const failed=event('abort',{request:{path:'/v1/chat/completions'},status:{outcome:'client_aborted',httpStatus:499},
        network:{clientIp:'192.0.2.1'},routing:{keyQueueOutcome:'timeout'}});
    store.appendBatch([failed,event('ok'),event('ok',{eventId:'late',timestamp:iso(-500)}),
        event('list',{request:{method:'GET',path:'/v1/models',toProvider:'openai-custom'}}),
        event('bad',{capture:{status:'failed',missingFields:['usage']}}),
        event('gpt',{request:{path:'/v1/responses',requestedModel:'gpt-test'},attempts:[
            {attemptId:'a',sequence:1,status:'failed',httpStatus:429},{attemptId:'b',sequence:2,status:'success'}]})]);
    const data=await query('summary');
    assert.equal(data.summary.requestCount,3);
    assert.equal(data.dashboard.summary.recovered,1);
    assert.equal(data.dashboard.points.reduce((n,p)=>n+p.requests,0),3);
    assert.equal(data.captureFailures.count,1);
    assert.equal(store.querySummary(window).summary.requestCount,1);
    const filters={provider:'unknown',category:'failed',httpStatus:499,clientIp:'192.0.2.1',queueOutcome:'timeout'};
    const {snapshot,summary}=await query('summary',filters);
    assert.equal(summary.requestCount,1);
    assert.deepEqual((await query('requests',{...filters,snapshot})).requests.map(r=>r.requestId),['abort']);
    await query('requests',{snapshot},409);
});
test('snapshot freezes same-time pagination, late arrivals and minute drill-down',async t=>{
    const store=await setup(t);
    store.appendBatch([event('a'),event('b'),event('c',{timestamp:iso(-90000)})]);
    const {snapshot,dashboard}=await query('summary');
    const first=await query('requests',{snapshot,limit:1});
    store.append(event('late'));
    const next=await query('requests',{snapshot,cursor:first.nextCursor});
    assert.equal(new Set([...first.requests,...next.requests].map(e=>e.requestId)).size,3);
    const minute=dashboard.points.find(p=>p.requests===2).minute;
    assert.equal((await query('requests',{snapshot,minute})).requests.length,2);
    store.append(event('a',{status:{outcome:'failed'}}));
    await query('requests',{snapshot,minute},409);
});

test('rollback writers, restart, cleanup and a failed batch cannot leave phantom metrics',async t=>{
    const store=await setup(t);
    const db=store.db;
    db.exec("CREATE TRIGGER break_stats BEFORE INSERT ON audit_metrics WHEN new.request_id='broken' BEGIN SELECT RAISE(ABORT,'test'); END");
    assert.throws(()=>store.appendBatch([event('first'),event('broken')]),/test/);
    assert.equal(store.get('first'),null);
    assert.equal(db.prepare('SELECT count(*) FROM audit_metrics').pluck().get(),0);
    store.appendBatch([event('old'),event('retained')]);
    const insert=db.prepare('INSERT INTO gpt_requests(event_id,request_id,timestamp,payload_json) VALUES(?,?,?,?)');
    db.exec("DELETE FROM gpt_requests WHERE request_id='old'");
    insert.run('rollback','rollback',iso(-2000),JSON.stringify(event('rollback',{timestamp:iso(-2000)})));
    await store.close();
    await store.init();
    for(let i=0;i<100 && store.db.prepare('SELECT 1 FROM audit_dirty').get();i++) await pause(10);
    const {snapshot,summary}=await query('summary');
    assert.equal(summary.requestCount,2);
    assert.deepEqual((await query('requests',{snapshot})).requests.map(r=>r.requestId),['retained','rollback']);
    await store.cleanup(new Date(now+8*86400000));
    assert.equal((await query('summary')).summary.requestCount,0);
});

test('bounded historical backfill resumes and reports its coverage separately from Luna sampling',async t=>{
    const store=await setup(t);
    store.appendBatch(Array.from({length:290},(_,i)=>event('history'+i)));
    store.db.exec('DELETE FROM audit_metrics; UPDATE audit_progress SET high=290,cursor=0');
    await store.close();
    await store.init();
    store.append(event('live'));
    for(let i=0;i<100 && store.projection.progress.cursor===0;i++) await pause(5);
    await store.close();
    await store.init();
    for(let i=0;i<100 && store.projection.progress.cursor<290;i++) await pause(10);
    const data=await query('summary');
    assert.equal(data.summary.requestCount,291);
    assert.equal(data.meta.updating,false);
    assert.equal(data.meta.historicalPartial,true);
    assert.equal((await query('summary',{since:iso(0),until:iso(10000)})).meta.complete,true);
});

test('completion time, non-GPT model aliases, missing cost, category and minute intersection',async t=>{
    const store=await setup(t);
    const request={path:'/v1beta/models/gemini-test:generateContent',toProvider:'gemini',actualModel:'gemini-image',requestedModel:'gemini-test'};
    store.appendBatch([event('alt',{request,correlation:{applicationStartedAt:iso(-100000)},cost:{usd:0.5,estimatedUsd:0.5}}),
        event('dropped',{request,status:{outcome:'geo_rejected',httpStatus:403},cost:{pricingSource:'missing'}}),
        event('ignore',{request:{path:'/v1/messages/count_tokens'}})]);
    const filters={model:'gemini-image'};
    const data=await query('summary',filters);
    assert.equal(data.summary.requestCount,2);
    assert.equal(data.cost.estimatedRequestCount,1);
    assert.equal(data.cost.missingPriceRequestCount,1);
    assert.equal(data.cost.usd,0.5);
    const minute=data.dashboard.points.find(p=>p.failed===1).minute;
    const list=await query('requests',{...filters,snapshot:data.snapshot,minute,minuteCategory:'failed'});
    assert.deepEqual(list.requests.map(e=>e.requestId),['dropped']);
    assert.equal((await query('summary',{...filters,since:iso(-60000)})).summary.requestCount,1);
    await query('summary',{category:'constructor'},400);
});

test('Luna sampling preserves retry metrics and marks only the affected history incomplete',async t=>{
    const store=await setup(t,{lunaRetention:true});
    const rows=Array.from({length:5},(_,i)=>event('sample'+i,{
        timestamp:iso(100+i),request:{path:'/v1/responses',requestedModel:'gpt-6-luna',toProvider:'openai-custom'},
        network:{clientIp:'192.0.2.3'},routing:{providerQueueOutcome:'granted'},
        status:{outcome:'success',httpStatus:200,retryCount:1},
        attempts:[{attemptId:'fail'+i,sequence:1,status:'failed',httpStatus:429},
            {attemptId:'sent'+i,sequence:2,status:'success',httpStatus:200}]
    }));
    store.appendBatch(rows);
    assert.equal(store.get('sample4').detailLevel,'luna-exception-summary');
    const filters={since:iso(0),until:iso(1000),category:'recovered'};
    const data=await query('summary',filters);
    assert.equal(data.meta.complete,true);
    assert.equal(data.dashboard.summary.recovered,5);
    assert.equal((await query('requests',{...filters,snapshot:data.snapshot})).requests.length,5);
    const evidence=()=>store.db.prepare("SELECT seq,retries,upstream,client_ip,provider_queue FROM audit_metrics WHERE request_id='sample4'").get();
    const original=evidence();
    assert.equal(original.retries,1);
    store.append(event('sample4',{eventId:'later',timestamp:iso(700)}));
    assert.deepEqual(evidence(),original);
    store.removeEvent('later');
    assert.deepEqual(evidence(),original);
    store.db.exec('UPDATE audit_progress SET high=(SELECT max(rowid) FROM gpt_requests),cursor=0');
    // A rolled-back writer only touches gpt_requests, including later duplicates.
    store.db.prepare('INSERT OR REPLACE INTO gpt_requests(event_id,request_id,timestamp,payload_json) VALUES(?,?,?,?)')
        .run('legacy-later','sample4',iso(700),JSON.stringify(event('sample4',{eventId:'legacy-later',timestamp:iso(700)})));
    await store.close();
    await store.init();
    for(let i=0;i<100 && store.projection.progress.cursor===0;i++) await pause(10);
    assert.deepEqual(evidence(),original);
    store.removeEvent('legacy-later');
    await store.cleanup(new Date(now+86410000));
    assert.equal((await query('summary',filters)).summary.requestCount,3);
});

test('a rollback replacement of the winning event invalidates only its own projection',async t=>{
    const store=await setup(t);
    store.append(event('changed'));
    const replacement=event('changed',{status:{outcome:'client_aborted',httpStatus:499}});
    store.db.prepare('INSERT OR REPLACE INTO gpt_requests(event_id,request_id,timestamp,payload_json) VALUES(?,?,?,?)')
        .run('request:changed','changed',replacement.timestamp,JSON.stringify(replacement));
    await store.close();
    await store.init();
    for(let i=0;i<100 && store.db.prepare('SELECT 1 FROM audit_dirty').get();i++) await pause(10);
    assert.equal((await query('summary')).dashboard.summary.cancelled,1);
});

test('Luna compaction keeps IP filtering on plugin single and batch writes',async t=>{
    const {default:plugin}=await import('../src/plugins/request-audit/index.js');
    const store=await setup(t);
    await plugin.init({REQUEST_AUDIT_ANALYZER_ENABLED:false,REQUEST_AUDIT_COMPACT_LUNA:true,
        _requestAuditStore:{append:async()=>{},appendBatch:async()=>{}},_gptRequestStore:store,
        _gptDiagnosticsRunner:{},_requestAuditRawCaptureStore:{cleanup:async()=>{}}});
    try {
        for (const id of ['single','batch']) {
            if(id==='batch') plugin.beginUsageProjectionBatch();
            await plugin.hooks.onRequestCompleted({requestId:id,_runtimeEventId:id,model:'gpt-6-luna',path:'/v1/chat/completions',
                clientIp:'192.0.2.1',errorClass:'PROVIDER_CONCURRENCY_EXHAUSTED',outcome:'stream_error',
                response:{completed:true,httpStatus:429},failure:{source:'internal',code:'PROVIDER_CONCURRENCY_EXHAUSTED'}});
            if(id==='batch') await plugin.commitUsageProjectionBatch();
            assert.equal(store.get(id).detailLevel,'luna-summary');
            assert.equal(store.get(id).network,undefined);
        }
        const data=await query('summary',{clientIp:'192.0.2.1',until:iso(60000)});
        assert.equal(data.summary.requestCount,2);
    } finally { await plugin.destroy(); }
});

test('missing store fails explicitly; snapshot eviction never silently changes a page',async t=>{
    const store=await setup(t);
    store.append(event('one'));
    const {snapshot}=await query('summary');
    for (let i=0;i<6;i++) await query('summary',{model:'test-'+i});
    await query('requests',{snapshot},409);
    setGptRequestStore(null);
    await query('summary',{},503);
});

test('query latency does not shorten Luna coverage',async t=>{
    let time=now-86400000;
    const store=await setup(t,{lunaRetention:true,clock:()=>time});
    time=now;
    await query('summary');
    const run=store.reports.query.bind(store.reports);
    store.reports.query=(...args)=>{time+=3000;return run(...args);};
    assert.equal((await query('summary')).meta.complete,true);
    assert.equal((await query('summary')).meta.historicalPartial,true);
});
