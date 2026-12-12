import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp,rm } from 'node:fs/promises';
import { GptDiagnosticsRunner } from '../src/plugins/request-audit/gpt-diagnostics.js';
import { handleRequestAuditRoutes,setGptDiagnosticsRunner } from '../src/plugins/request-audit/api-routes.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { CodexApiServiceAdapter, OpenAIApiServiceAdapter, OpenAIResponsesApiServiceAdapter } from '../src/providers/adapter.js';
import requestContext from '../src/utils/context.js';
import { getRequestAbortSignal } from '../src/runtime/request-abort.js';
import { loadModelTraceBank } from '../src/plugins/request-audit/modeltrace.js';

const mockCreators=[],mockStores=[];
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null,runWithContext:(_id,fn)=>fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/ui-modules/auth.js',()=>({checkAuth:async()=>true}));
jest.mock('../src/services/ui-manager.js',()=>({handleUIApiRequests:async()=>false,serveStaticFiles:async()=>false}));
jest.mock('../src/utils/grok-assets-proxy.js',()=>({handleGrokAssetsProxy:jest.fn()}));
jest.mock('../src/core/config-manager.js',()=>({CONFIG:{},PROMPT_LOG_FILENAME:null}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>null,getApiService:jest.fn(),getProviderStatus:jest.fn()}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,configureAxiosProxy:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
jest.mock('../src/plugins/request-audit/modeltrace.js',()=>({MODELTRACE_BANK_VERSION:'synthetic-bank',
 modelTraceChallenges:()=>[1,2,3].map(n=>({prompt:'synthetic '+n,expectedCount:1})),loadModelTraceBank:jest.fn(async()=>({})),analyzeModelTraceOutputs:()=>({valid:true})}));
jest.mock('../src/core/plugin-manager.js',()=>({getPluginManager:()=>({isPublicRoute:()=>false,isPluginStaticPath:()=>false,
 executeRoutes:async(method,url,req,res,config)=>{
  const {handleRequestAuditRoutes}=require('../src/plugins/request-audit/api-routes.js');
  if(url==='/api/gpt-diagnostics/runs'&&method==='POST'){
   const ctx=jest.requireActual('../src/utils/context.js').default.getStore();mockCreators.push(ctx);
   Object.assign(ctx,{providerQueueKey:{id:'creator-key'},codexNoContentPolicy:{sends:2},gptMixedState:{selection:{model:'creator-model'}},usage:{synthetic:true}});
  }
  return handleRequestAuditRoutes(method,url,req,res,config);
 },executeAuth:async()=>({authorized:true}),executeMiddleware:async()=>({handled:false}),executeHook:async()=>{}})}));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(predicate){for(let i=0;i<600;i++){if(predicate())return;await pause(5);}throw new Error('condition timed out');}
async function setup({timeout=1000,mode='success',providerType='openai-codex-oauth'}={}){
 const dir=await mkdtemp(path.join(os.tmpdir(),'gpt-diag-http-')),wires=[],closed=[],records=[],adapters=[];
 const upstream=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const wire=JSON.parse(Buffer.concat(chunks));wires.push(wire);res.on('close',()=>closed.push(wire));
  if(mode==='500'||mode==='backoff'){res.writeHead(500,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'offline_500',message:'synthetic upstream'}}));return;}
  if(providerType!=='openai-codex-oauth'&&mode==='success'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({model:wire.model,output_text:'synthetic'}));return;}
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(mode==='stall'){res.write('data: {"type":"response.created","response":{"output":[]}}\n\n');return;}
  res.end('data: '+JSON.stringify({type:'response.completed',response:{model:wire.model,status:'completed',output:[{id:'m',type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic'}]}]}})+'\n\n');
 });await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
 const runner=await new GptDiagnosticsRunner({dir,challengeTimeoutMs:timeout,
  providerManager:{globalConfig:{},findProviderByUuid:uuid=>({uuid,MODEL_PROVIDER:providerType})},
  recordProbe:async record=>records.push(record),adapterFactory:config=>{
   const Adapter=providerType==='openai-codex-oauth'?CodexApiServiceAdapter:providerType==='openai-custom'?OpenAIApiServiceAdapter:OpenAIResponsesApiServiceAdapter;
   const adapter=new Adapter({...config,CODEX_BASE_URL:`http://127.0.0.1:${upstream.address().port}`,
    OPENAI_BASE_URL:`http://127.0.0.1:${upstream.address().port}`,OPENAI_API_KEY:'synthetic',REQUEST_BASE_DELAY:2000,
    REQUEST_MAX_RETRIES:3,CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:0});adapters.push(adapter);
   const s=adapter.codexApiService||adapter.openAIApiService||adapter.openAIResponsesApiService;
   s.isInitialized=true;s.accessToken='synthetic';s.isExpiryDateNear=()=>false;s._applySidecar=c=>{c.proxy=false;return c;};
   const generate=adapter.generateContent.bind(adapter);adapter.generateContent=(model,body)=>{
    const store=requestContext.getStore();mockStores.push(store);
    expect(store.requestId).toMatch(/^diag_/);expect(store.diagnosticRunId).toBeDefined();
    for(const key of ['providerLeaseScope','providerQueueKey','codexNoContentPolicy','gptMixedState','usage','requestAudit','potluckKeyConcurrencyLease','runtimeRequest'])expect(store[key]).toBeUndefined();
    expect(getRequestAbortSignal(body)?.aborted).toBe(false);
    store.usage={probe:true};return generate(model,body);
   };return adapter;
  }}).init();setGptDiagnosticsRunner(runner);
 const server=http.createServer(createRequestHandler({MODEL_PROVIDER:'openai-codex-oauth',UI_ENABLED:false,_requestAuditSkipAuth:true},null));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const post=async(url,body={})=>{const response=await fetch(`http://127.0.0.1:${server.address().port}`+url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:response.status,...await response.json()};};
 const create=()=>post('/api/gpt-diagnostics/runs',{targets:[{providerUuid:'synthetic'}]});
 const settled=async id=>{await until(()=>!['running','queued'].includes(runner.get(id).status)&&!runner.active);return runner.get(id);};
 return {runner,post,create,settled,wires,closed,records,close:async()=>{
  for(const run of runner.list())await runner.cancel(run.runId);await until(()=>!runner.active);
  server.closeAllConnections();upstream.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstream.close(r))]);
  adapters.forEach(a=>a.codexApiService?.stopCacheCleanup());setGptDiagnosticsRunner(null);await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
 }};
}
beforeEach(()=>{mockCreators.length=0;mockStores.length=0;loadModelTraceBank.mockImplementation(async()=>({}));});

test('real POST 202 finish/close releases creator; every queued run and probe has an isolated context',async()=>{
 let release;const gate=new Promise(r=>{release=r;});loadModelTraceBank.mockImplementation(()=>gate);
 const f=await setup();try{
  const first=await f.create(),second=await f.create();expect(first.status).toBe(202);expect(second.status).toBe(202);
  expect(f.runner.get(second.data.run.runId).status).toBe('queued');
  await until(()=>mockCreators.every(ctx=>ctx.providerLeaseScope.abortController.signal.aborted));expect(f.wires).toHaveLength(0);
  release({});await f.settled(second.data.run.runId);
  expect(f.runner.get(first.data.run.runId).status).toBe('completed');expect(f.runner.get(second.data.run.runId).status).toBe('completed');
  expect(f.wires).toHaveLength(18);expect(f.records).toHaveLength(18);expect(new Set(mockStores).size).toBe(18);
  expect(new Set(f.records.map(r=>r.requestId)).size).toBe(18);expect(f.records.every(r=>r.response.httpStatus===200&&r.requestAttempts.length===1)).toBe(true);
 }finally{release({});await f.close();}
});

test.each(['openai-custom','openaiResponses-custom'].flatMap(providerType=>['success','stall','backoff'].map(mode=>[providerType,mode])))
('%s diagnostics %s obeys independent signals without extra requests',async(providerType,mode)=>{
 const f=await setup({providerType,mode,timeout:5000});try{
  const created=await f.create();
  if(mode!=='success'){await until(()=>f.wires.length===3);if(mode==='backoff')await pause(50);
   await f.post(`/api/gpt-diagnostics/runs/${created.data.run.runId}/cancel`);}
  const run=await f.settled(created.data.run.runId);await until(()=>f.closed.length===f.wires.length);
  expect(run.status).toBe(mode==='success'?'completed':'cancelled');expect(f.wires).toHaveLength(mode==='success'?9:3);
  for (const body of f.wires) {
   if (providerType === 'openaiResponses-custom') {
    expect(body).toMatchObject({ stream: false, store: false, max_output_tokens: 8192,
     input: [{ role: 'user', content: [{ type: 'input_text', text: expect.any(String) }] }] });
    expect(body).not.toHaveProperty('messages');
    expect(body).not.toHaveProperty('max_tokens');
   } else {
    expect(body).toMatchObject({ stream: false, max_tokens: 8192, messages: [{ role: 'user', content: expect.any(String) }] });
    expect(body).not.toHaveProperty('input');
    expect(body).not.toHaveProperty('max_output_tokens');
   }
  }
  expect(f.records).toHaveLength(mode==='success'?9:3);
  expect(f.records.every(r=>r.response.httpStatus===(mode==='success'?200:499))).toBe(true);
 }finally{await f.close();}
});

test('cancel queued job sends nothing; explicit active cancel closes all sockets and audits each started probe once as 499',async()=>{
 const f=await setup({mode:'stall'});try{
  const active=await f.create();await until(()=>f.wires.length===3);
  const queued=await f.create();await f.post(`/api/gpt-diagnostics/runs/${queued.data.run.runId}/cancel`);
  const cancel=await f.post(`/api/gpt-diagnostics/runs/${active.data.run.runId}/cancel`);expect(cancel.status).toBe(200);
  const run=await f.settled(active.data.run.runId);await until(()=>f.closed.length===3);
  expect(run.status).toBe('cancelled');expect(f.runner.get(queued.data.run.runId).status).toBe('cancelled');
  expect(f.wires).toHaveLength(3);expect(f.records).toHaveLength(3);expect(new Set(f.records.map(r=>r.requestId)).size).toBe(3);
  expect(f.records.every(r=>r.response.httpStatus===499&&r.errorClass==='DIAGNOSTIC_CANCELLED'&&r.requestAttempts.length===1&&r.requestAttempts[0].status==='client_aborted')).toBe(true);
 }finally{await f.close();}
});

test.each(['stall','500'])('%s retains timeout cancellation versus real upstream 500 classification',async mode=>{
 const f=await setup({mode,timeout:100});try{
  const created=await f.create(),run=await f.settled(created.data.run.runId);await until(()=>f.closed.length===f.wires.length);
  expect(run.status).toBe('partial');expect(f.wires).toHaveLength(9);expect(f.records).toHaveLength(9);
  expect(f.records.every(r=>r.response.httpStatus===(mode==='stall'?504:500)&&r.requestAttempts.length===1)).toBe(true);
  if(mode==='stall')expect(f.records.every(r=>r.errorClass==='DIAGNOSTIC_TIMEOUT'&&r.requestAttempts[0].status==='client_aborted')).toBe(true);
  expect(new Set(f.records.map(r=>r.requestId)).size).toBe(9);
 }finally{await f.close();}
});
