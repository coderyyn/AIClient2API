import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, mkdir, rename, rm, truncate, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RequestAuditStore } from '../src/plugins/request-audit/audit-store.js';
import { DashboardIndex } from '../src/plugins/request-audit/dashboard-index.js';

const end = Date.parse('2026-12-16T00:05:30.000Z');
const iso = ms => new Date(ms).toISOString();
const hashA = 'sha256:0123456789abcdef', hashB = 'sha256:fedcba9876543210';
function event(id, fields = {}) {
    return {
        requestId: id, eventId: 'e-' + id, timestamp: iso(end - 35_000),
        request: { path: '/v1/messages', model: 'claude-text', toProvider: 'claude-kiro' },
        potluckKey: { hash: hashA }, status: { outcome: 'success', httpStatus: 200 },
        response: { durationMs: 750 }, ...fields
    };
}
async function setup(t, config = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'audit-board-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new RequestAuditStore({ dir });
    const index = new DashboardIndex({ dir, ...config });
    return { dir, store, index, file: store.getFilePath(iso(end)) };
}

test('dashboard detail applies the same read-only correction as audit detail after a channel retry', async t => {
    const { store, index } = await setup(t);
    await store.appendBatch([event('long-retry', {
        request: { path: '/v1/responses', model: 'gpt-6.3-astra', billingModel: 'gpt-6.3-astra-fast', toProvider: 'openaiResponses-custom' },
        attempts: [{ status: 'error', providerType: 'openaiResponses-custom' }, { status: 'success', providerType: 'openai-codex-oauth' }],
        usage: { promptTokens: 300000, cachedTokens: 260000, completionTokens: 1000, totalTokens: 301000 },
        cost: { usd: 1.816, actualUsd: 1.816 }
    })]);
    const { version } = await index.overview({ minutes: 20 }, end);
    const [row] = index.requests({ version }).requests;
    const { request } = await index.detail({ version, id: row.id });
    assert.ok(Math.abs(request.cost.usd - 0.928) < 1e-10);
});

test('all model families and unaffiliated local rejections share a filtered minute snapshot', async t => {
    const { store, index } = await setup(t);
    await store.appendBatch([
        event('claude'),
        event('gemini', { request: { path:'/v1beta/models/gemini-test:generateContent', requestedModel:'gemini-test', model:'gemini-image', toProvider:'gemini-antigravity' }, potluckKey:{hash:hashB} }),
        event('gpt', { request:{ path:'/v1/responses', requestedModel:'gpt-test', toProvider:'openai-custom' } }),
        event('edge', { request:{path:'/v1/images/edits'}, status:{httpStatus:429,outcome:'admission_rejected'} }),
        event('diagnostic', {request:{path:'/internal/gpt-diagnostics'} }),
        event('list', {request:{method:'GET',path:'/v1/models'}}),
        event('usage', {request:{path:'/api/potluckuser/usage'}})
    ]);
    const view = await index.overview({ minutes:20 }, end);
    assert.equal(view.summary.requests, 4);
    assert.equal(view.summary.admission429, 1);
    assert.equal(view.summary.success, 3);
    assert.equal(view.points.length, 20);
    assert.equal(view.points.reduce((n,p) => n + p.requests, 0), 4);
    assert.ok(view.options.models.includes('gemini-image'));
    assert.ok(view.options.providers.includes('unknown'));
    const gem = await index.overview({ minutes:20, model:'gemini-test', provider:'gemini-antigravity', keyHash:hashB, outcome:'success' }, end);
    assert.equal(gem.summary.requests,1);
    assert.equal(gem.meta.scannedBytes,0);
    const page = index.requests({ version:gem.version, minute:gem.points.at(-2).minute });
    assert.equal(page.total,1);
    assert.equal(page.requests[0].requestId,'gemini');
    const detail = await index.detail({ version:gem.version,id:page.requests[0].id });
    assert.equal(detail.request.requestId,'gemini');
    assert.equal((await index.overview({ minutes:20, keyHash:hashA, model:'gemini-image' }, end)).summary.requests, 0);
});

test('rotation to a larger file, replay across midnight and split writes do not create holes or duplicates', async t => {
    const { store, index, file } = await setup(t);
    const before = event('before', { timestamp:iso(end-7*60000) });
    await store.appendBatch([before,event('first')]);
    const initial = await index.overview({ minutes:20 }, end);
    assert.equal(initial.summary.requests,2);
    const rotated = await store.getArchivePath(file);
    await mkdir(store.archiveDir);
    await rename(file,rotated);
    const split = JSON.stringify(event('split',{request:{model:'图像模型'}}));
    const data = Buffer.from(split+'\n');
    const at = data.indexOf('图')+1;
    await writeFile(file,[event('new1'),event('new2'),event('new3'),event('before')].map(e=>JSON.stringify(e)).join('\n')+'\n');
    await appendFile(file,data.subarray(0,at));
    const next = await index.overview({minutes:20},end+1000);
    assert.equal(next.summary.requests,5);
    assert.equal(next.meta.skippedLines,0);
    assert.equal(index.requests({version:initial.version}).total,2);
    assert.equal((await index.detail({version:initial.version,id:index.requests({version:initial.version}).requests[0].id})).request.requestId,'first');
    await appendFile(file,data.subarray(at));
    const complete = await index.overview({minutes:20},end+2000);
    assert.equal(complete.summary.requests,6);
    assert.ok(complete.options.models.includes('图像模型'));
    assert.equal(complete.meta.skippedLines,0);
    const cold = new DashboardIndex({dir:store.dir});
    const replay = await cold.overview({minutes:20},end+2000);
    assert.deepEqual(replay.points,complete.points);
});

test('terminal status, upstream sends, cancellation and retry recoveries do not use the same counter', async t => {
    const { store, index } = await setup(t);
    const failure = {status:'error',httpStatus:429,providerUuidHash:hashA};
    const ok = {status:'success',httpStatus:200,providerUuidHash:hashB};
    const reject = (id,code,extra = {}) => event(id,{status:{httpStatus:429,outcome:'http_error',errorClass:code}, ...extra});
    await store.appendBatch([
        event('retry',{attempts:[failure,{status:'not_sent'},ok]}),
        event('many-images',{attempts:[ok,{...ok, providerUuidHash:hashA}]}),
        event('child',{attempts:[{...failure,imageEditChild:1},{...ok,imageEditChild:2}]}),
        event('fake',{attempts:[failure,{status:'not_sent',httpStatus:429}],status:{httpStatus:200,outcome:'stream_error',retryCount:1}}),
        reject('upstream','rate_limit',{attempts:[failure,failure]}),
        reject('at-key','POTLUCK_KEY_CONCURRENCY_LIMIT'),
        reject('at-edge','EDGE_ADMISSION_REJECTED'),
        reject('at-pool','PROVIDER_CONCURRENCY_EXHAUSTED'),
        reject('cooldown','x',{status:{httpStatus:429,outcome:'http_error',cooldownApplied:true}}),
        reject('unattributed',null),
        event('stream-timeout',{status:{httpStatus:200,serverHttpStatus:504,outcome:'deadline_exceeded'}}),
        event('cancelled',{status:{httpStatus:200,outcome:'client_aborted'}}),
        event('capture',{capture:{status:'failed'}})
    ]);
    const result = await index.overview({minutes:20},end);
    const expected = {
        requests:12,success:3,failed:9,serverErrors:1,rateLimited:6,
        upstream429:1,key429:1,pool429:1,admission429:1,cooldown429:1,other429:1,
        retried:2,recovered:1,switched:1,streamErrors:1,cancelled:1,timeouts:1
    };
    for (const [category,value] of Object.entries(expected)) {
        assert.equal(result.summary[category],value,category);
        const page = index.requests({version:result.version,category});
        assert.equal(page.total,value,category);
        assert.equal(page.requests.length,value,category);
    }
    assert.equal(result.summary.upstream429Attempts,5);
    assert.equal(result.summary.retries,2);
    assert.equal(result.summary.switches,1);
    assert.equal(result.meta.captureFailures,1);
    assert.equal(result.meta.partial,true);
    assert.deepEqual(index.requests({version:result.version,category:'recovered'}).requests.map(r=>r.requestId),['retry']);
    assert.throws(()=>index.requests({version:result.version,category:'unknownStatus'}),{statusCode:400});
});

test('a late projection updates only the new snapshot, with window P95 from individual samples', async t => {
    const {store,index} = await setup(t);
    await store.appendBatch(Array.from({length:20},(_,i)=>event('short-'+i,{
        response:{durationMs:i},runtime:{stages:{clientFirstOutputMs:i===0 ? 0 : ' '}}
    })));
    const first = await index.overview({minutes:20},end);
    const anchor = end-600_000;
    await store.append(event('late',{
        timestamp:iso(end+1),correlation:{applicationStartedAt:iso(anchor-9000)},response:{durationMs:9000}
    }));
    const second = await index.overview({minutes:20},end+1000);
    assert.equal(second.points.find(p=>p.minute===iso(Math.floor(anchor/60000)*60000)).requests,1);
    assert.equal(second.summary.duration.p95,19);
    assert.deepEqual(second.summary.firstOutput,{count:1,average:0,p95:0});
    assert.equal(second.meta.timestampFallbacks,20);
    assert.equal(index.requests({version:first.version}).total,20);
    const page = offset => index.requests({version:second.version,limit:10,offset}).requests;
    assert.equal(new Set([...page(0), ...page(10), ...page(20)].map(r=>r.requestId)).size,21);
    assert.equal(page(20)[0].requestId,'late');
});

test('gzip, garbage, overlong lines, bounded slices and no-op refresh', async t => {
    const {store,index,file} = await setup(t,{maxBytes:40000});
    await mkdir(store.archiveDir);
    const archive = await store.getArchivePath(file)+'.gz';
    await writeFile(archive,gzipSync(JSON.stringify(event('archived'))+'\n'));
    await writeFile(file,'broken\n'+'z'.repeat(1024*1024+1)+'\n'+JSON.stringify(event('live'))+'\n');
    let result = await index.overview({minutes:20},end);
    assert.ok(result.meta.updating && result.meta.backlogBytes>0);
    for(let i=1;result.meta.updating && i<40;i++) result=await index.overview({minutes:20},end+i);
    assert.equal(result.meta.updating,false);
    assert.equal(result.meta.skippedLines,2);
    assert.equal(result.summary.requests,2);
    const row=index.requests({version:result.version}).requests.find(r=>r.requestId==='archived');
    assert.equal((await index.detail({version:result.version,id:row.id})).request.requestId,'archived');
    assert.equal((await index.overview({minutes:20},end+100)).meta.scannedBytes,0);
    await truncate(file,0);
    await writeFile(file,JSON.stringify(event('only'))+'\n');
    const after=await index.overview({minutes:20},end+200);
    assert.deepEqual(index.requests({version:after.version}).requests.map(r=>r.requestId).sort(),['archived','only']);
    assert.throws(()=>index.requests({version:result.version}),{statusCode:409});
});

test('row pressure is visible and a damaged or empty snapshot cannot advertise full coverage', async t => {
    const {store,index}=await setup(t,{maxRows:3});
    await store.appendBatch([0,1,2,3,4].map(i=>event('p'+i,{timestamp:iso(end-(5-i)*60000)})));
    const view=await index.overview({minutes:20},end);
    assert.equal(view.summary.requests,3);
    assert.equal(view.meta.evicted,2);
    assert.ok(view.meta.partial);
    assert.equal(view.summary.firstOutput.p95,null);
    assert.throws(()=>index.requests({version:'wrong'}),{statusCode:409});
});

test('worker starts on demand, coalesces scans, sheds load and rejects orphaned snapshots', async t => {
    const { AuditDashboard } = await import('../src/runtime/audit-dashboard.js');
    const {dir,store} = await setup(t);
    const now = Date.now();
    await store.append(event('worker',{timestamp:iso(now-45000)}));
    let pressure = 900;
    const board = new AuditDashboard({dir,backlog:()=>pressure,losses:()=>2});
    t.after(()=>board.close());
    assert.equal(board.worker,null);
    await assert.rejects(board.query('overview',{minutes:20}),{statusCode:503});
    assert.equal(board.worker,null);
    pressure = 0;
    const burst = await Promise.all(Array.from({length:24},()=>board.query('overview',{minutes:20})));
    assert.equal(new Set(burst).size,1);
    const [view] = burst;
    assert.equal(view.summary.requests,1);
    assert.equal(view.meta.scanCount,1);
    assert.equal(view.meta.lossCount,2);
    const other = await board.query('overview',{minutes:20, model:'claude-text'});
    assert.equal(other.meta.scannedBytes,0);
    assert.equal(other.meta.scanCount,1);
    pressure = 501;
    const stale = await board.query('overview',{minutes:60});
    assert.equal(stale.meta.stale,true);
    assert.equal(stale.meta.scannedBytes,0);
    assert.equal(stale.until,view.until);
    const page = await board.query('requests',{version:view.version});
    const detail = await board.query('detail',{version:view.version,id:page.requests[0].id});
    assert.equal(detail.request.requestId,'worker');
    const worker = board.worker;
    await worker.terminate();
    await assert.rejects(board.query('requests',{version:view.version}),{statusCode:409});
    pressure = 0;
    const next = await board.query('overview',{minutes:20});
    assert.notEqual(next.version,view.version);
    assert.equal(next.summary.requests,1);
    await board.close();
    await assert.rejects(board.query('overview',{minutes:20}),{statusCode:503});
});

test('worker queue cap, idle release and shutdown while a read is outstanding', async t => {
    const { AuditDashboard } = await import('../src/runtime/audit-dashboard.js');
    const {dir} = await setup(t);
    const board = new AuditDashboard({dir,idleMs:70});
    t.after(()=>board.close());
    const loaded = await Promise.allSettled(Array.from({length:12},(_,i)=>board.query('overview',{minutes:20,model:'m'+i})));
    assert.equal(loaded.filter(r=>r.status==='fulfilled').length,8);
    assert.equal(loaded.filter(r=>r.reason?.statusCode===503).length,4);
    assert.equal(loaded[7].value.meta.scanCount,1);
    const expires = Date.now()+3000;
    while (board.worker && Date.now()<expires) await new Promise(r=>setTimeout(r,20));
    assert.equal(board.worker,null);
    const pending=assert.rejects(board.query('overview',{minutes:20}),{statusCode:503});
    await board.close();
    await pending;
    assert.equal(board.pending.size,0);
});

test('only hash references and bounded filters are accepted by the API', async () => {
    const {dashboardFilters} = await import('../src/runtime/audit-dashboard.js');
    const parse=(query,op='overview')=>dashboardFilters(op,new URLSearchParams(query));
    assert.deepEqual(parse('minutes=60&model=gemini&keyHash='+hashA),{minutes:60,model:'gemini',keyHash:hashA});
    for (const query of ['keyHash=private','key=raw','minutes=1440','minutes=20&minutes=60','model=x%00','__proto__=broken']) {
        assert.throws(()=>parse(query),{statusCode:400});
    }
    const version = 'version=99999999-0000-0000-0000-000000000000';
    for (const query of ['&minute=not-a-date','&category=toString','&offset=-1','&limit=101','&model=foo']) {
        assert.throws(()=>parse(version+query,'requests'),{statusCode:400});
    }
    assert.throws(()=>parse(version+'&id=../file','detail'),{statusCode:400});
});

test('interleaved image children count the retry and credential switch on the correct child', async t => {
    const {store,index}=await setup(t);
    await store.append(event('parallel',{attempts:[
        {imageEditChild:1,providerUuidHash:hashA,httpStatus:520,status:'error'},
        {imageEditChild:2,providerUuidHash:hashB,httpStatus:200,status:'success'},
        {imageEditChild:1,providerUuidHash:hashB,httpStatus:200,status:'success'}
    ]}));
    const {summary, version}=await index.overview({minutes:20},end);
    assert.equal(summary.retries,1);
    assert.equal(summary.recovered,1);
    assert.equal(summary.switches,1);
    index.versions.get(version).expires=0;
    assert.throws(()=>index.requests({version}),{statusCode:409});
});

test('when canonical archive is removed, its duplicate in the surviving file becomes visible', async t => {
    const {store,index,file}=await setup(t);
    await mkdir(store.archiveDir);
    const archive=await store.getArchivePath(file);
    await writeFile(archive,JSON.stringify(event('dup',{timestamp:iso(end-120000)}))+'\n');
    await store.append(event('dup'));
    assert.equal((await index.overview({minutes:20},end)).summary.requests,1);
    await rm(archive);
    const next=await index.overview({minutes:20},end+1);
    assert.equal(next.summary.requests,1);
    assert.equal(next.meta.partial,false);
    assert.equal(index.requests({version:next.version}).requests[0].at,iso(end-35000));
});

test('host dashboard starts and reads audit files with the real application security policy loaded', async t => {
    const {dir,store}=await setup(t);
    await store.append(event('secure',{timestamp:iso(Date.now()-10000)}));
    const {spawnSync}=await import('node:child_process');
    const code=`
      await import('./src/core/security-hardening.js');
      const {configureAuditDashboard,handleAuditDashboard,closeAuditDashboard}=await import('./src/ui-modules/audit-dashboard-api.js');
      configureAuditDashboard({REQUEST_AUDIT_DIR:process.argv[1],_requestAuditRuntimeHookBacklog:async()=>0},()=>({}));
      try {
        const url='/api/request-audit/dashboard';
        let body;
        await handleAuditDashboard('GET',url,{url},{writeHead(){},end(v){body=JSON.parse(v)}});
        if(body?.data?.summary?.requests!==1) throw new Error('dashboard failed with hardening active');
      } finally { await closeAuditDashboard(); }
    `;
    const result=spawnSync(process.execPath,['-e','(async()=>{'+code+'})()',dir],{encoding:'utf8',timeout:15000});
    assert.equal(result.status,0,result.stderr+result.stdout);
});
