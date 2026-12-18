import net from 'node:net';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.js';
import { hashSecret } from '../src/plugins/request-audit/audit-event.js';
import http from 'node:http';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import requestContext from '../src/utils/context.js';
import { getProviderLeaseScope, registerProviderLease } from '../src/runtime/provider-lease-scope.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative, getCodexRpmAlternative } from '../src/services/service-manager.js';
import { mergeAttemptUsage, extractUsage } from '../src/utils/usage-normalizer.js';
import { getAccountKey } from '../src/plugins/model-usage-stats/stats-manager.js';
import '../src/converters/register-converters.js';

const mockHooks=[];
let mockCoordinationManager=null;
let mockBeforeContent=null;
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null,runWithContext:(_id,fn)=>fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/ui-modules/auth.js',()=>({checkAuth:async()=>true}));
jest.mock('../src/services/ui-manager.js',()=>({handleUIApiRequests:async()=>false,serveStaticFiles:async()=>false}));
jest.mock('../src/utils/grok-assets-proxy.js',()=>({handleGrokAssetsProxy:jest.fn()}));
jest.mock('../src/core/config-manager.js',()=>({CONFIG:{},PROMPT_LOG_FILENAME:null}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>mockCoordinationManager,getApiService:jest.fn(),getProviderStatus:jest.fn(),getApiServiceWithFallback:jest.fn(),getCodexNoContentAlternative:jest.fn(),getCodexRpmAlternative:jest.fn()}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,configureAxiosProxy:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
jest.mock('../src/core/plugin-manager.js',()=>({getPluginManager:()=>({isPublicRoute:()=>false,isPluginStaticPath:()=>false,
 executeRoutes:async()=>false,executeAuth:async()=>({authorized:true}),executeMiddleware:async()=>{mockBeforeContent?.();return {handled:false};},
 executeHook:async(name,args)=>{mockHooks.push([name,args]);}})}));

const type='openai-codex-oauth',model='gpt-6-luna';
const frame=event=>'data: '+JSON.stringify(event)+'\n\n';
const completed=(text='synthetic',usage={input_tokens:10,output_tokens:5,total_tokens:15})=>({type:'response.completed',response:{id:'offline-response',object:'response',status:'completed',model,
 output:text?[{id:'m',type:'message',role:'assistant',content:[{type:'output_text',text}]}]:[],usage}});
// Public protocol shapes from openai/codex rust-v0.177.3 rate_limits.rs and sse/responses.rs.
const metadataFrames=()=>[
 {type:'codex.rate_limits',plan_type:'plus',rate_limits:{allowed:true,limit_reached:false,primary:{used_percent:1,window_minutes:300,reset_at:1700000000},secondary:null},credits:{has_credits:false,unlimited:false,balance:'0'},metered_limit_name:'codex'},
 {type:'response.metadata',sequence_number:2,response_id:'synthetic',metadata:{openai_chatgpt_moderation_metadata:{synthetic:true}}},
 {type:'codex.response.metadata',headers:{'openai-model':model,'x-models-etag':'synthetic'}},
 {type:'responsesapi.websocket_timing',timing_metrics:{synthetic_ms:1}}];
const overload=()=>({type:'response.failed',sequence_number:3,response:{id:'synthetic',object:'response',created_at:1700000000,status:'failed',
 background:false,incomplete_details:null,user:null,metadata:{},usage:null,output:[],model,tools:[],tool_choice:'auto',parallel_tool_calls:true,
 previous_response_id:null,max_output_tokens:null,max_tool_calls:null,text:{format:{type:'text'}},reasoning:{effort:'high',summary:'auto'},
 store:false,temperature:1,top_p:1,truncation:'disabled',
 error:{code:'server_is_overloaded',type:'service_unavailable_error',param:null,message:'synthetic overload',headers:{'retry-after':'1','retry-after-ms':'1000'}}}});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate){for(let i=0;i<200;i++){if(predicate())return;await sleep(5);}throw new Error('condition did not settle');}

async function fixture({timeout=60,retryPolicy='legacy',upstream,entry,accounts=[],ids=['a','b']}={}) {
 const wires=[],events=[],stores=[],adapters=[];
 const upstreamServer=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const wire={body:JSON.parse(Buffer.concat(chunks)),account:req.headers['chatgpt-account-id'],res};wires.push(wire);
  res.on('close',()=>events.push('upstream-close:'+wire.account));
  if(upstream)return upstream(wire,wires.length);
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(wires.length===1){res.write(frame({type:'response.created',response:{status:'in_progress',output:[]}}));return;}
  res.end(frame(completed()));
 });
 await new Promise(r=>upstreamServer.listen(0,'127.0.0.1',r));
 const config={MODEL_PROVIDER:type,UI_ENABLED:false,PROMPT_LOG_MODE:'none',CODEX_NO_CONTENT_TIMEOUT_MS:timeout,
  potluckKeyData:{id:'synthetic-key',routingMode:'pool',queueTimeoutMs:40000},CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:0};
 for(const uuid of ids){
  const a=new CodexApiServiceAdapter({...config,uuid,identity:'fixed',retryPolicy,session:'off',timeContext:'native',CODEX_BASE_URL:`http://127.0.0.1:${upstreamServer.address().port}`});
  const s=a.codexApiService;s.isInitialized=true;s.accessToken='synthetic';s.accountId=uuid;s.isExpiryDateNear=()=>false;
  s._applySidecar=c=>{c.proxy=false;return c;};s.triggerBackgroundRefresh=jest.fn();adapters.push(a);
 }
 const release=jest.fn(async id=>{events.push('release:'+id);return true;});
 const keyRelease=jest.fn(async()=>{events.push('key-release');return true;});
 mockBeforeContent=()=>{
  const store=requestContext.getStore();
  if(!stores.includes(store)){stores.push(store);store.potluckKeyConcurrencyLease={release:keyRelease};store.providerQueueDeadlineAt=Date.now()+40000;entry?.(store);}
 };
 const select=async index=>{
  const store=requestContext.getStore();
  if(index===0){mockBeforeContent();}
  else {expect(store.potluckKeyConcurrencyLease).toBeDefined();expect(release).toHaveBeenCalledWith('a');}
  const uuid=ids[index];
  await registerProviderLease(getProviderLeaseScope(),{release},{leaseId:uuid,providerType:type,uuid},model);
  return {service:adapters[index],uuid,actualProviderType:type,validTarget:()=>true,
   serviceConfig:{codexAccountKey:'canonical-'+uuid,...accounts[index]}};
 };
 getApiServiceWithFallback.mockImplementation(()=>select(0));
 getCodexRpmAlternative.mockImplementation(()=>select(1));
 getCodexNoContentAlternative.mockImplementation(async(_config,_model,options)=>{events.push('select-b');expect(options.providerType).toBe(type);return select(1);});
 const manager={releaseAccountSlot:async(t,id)=>{
  const {releaseProviderLease}=await import('../src/runtime/provider-lease-scope.js');return releaseProviderLease(t,id);
 },markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn(),markProviderUnhealthyImmediately:jest.fn(),markProviderUnhealthyWithRecoveryTime:jest.fn(),markCodexQuotaBucketUnhealthy:jest.fn()};
 const server=http.createServer(createRequestHandler(config,manager));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {wires,events,stores,release,keyRelease,manager,adapters,config,select,url:`http://127.0.0.1:${server.address().port}`,
  close:async()=>{server.closeAllConnections();upstreamServer.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstreamServer.close(r))]);adapters.forEach(a=>a.codexApiService.stopCacheCleanup());}};
}
beforeEach(()=>{mockHooks.length=0;mockCoordinationManager=null;jest.clearAllMocks();});

test.each(['empty','http429'].flatMap(cause=>['throw','zero','manager-throw','ack','local-void'].map(release=>({cause,release}))))(
 'post-RPM retry requires the sent account release receipt: $cause / $release', async ({cause,release})=>{
 const f=await fixture({ids:['a','b','c'],timeout:1000,upstream:wire=>{
  if(wire.account==='b'&&cause.startsWith('http')){
   wire.res.writeHead(Number(cause.slice(4)),{'content-type':'application/json','retry-after':'1'});wire.res.end(JSON.stringify({error:{code:'offline',message:'offline'}}));return;
  }
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.end(frame(completed(wire.account==='b'?'':'synthetic')));
 }});
 try{
  const coordinator=new RedisLeaseCoordinator({redis:{evalScript:jest.fn()},epoch:'synthetic-retry-release'});
  coordinator._eval=jest.fn(async()=>{if(release==='throw')throw new Error('offline');return release==='zero'?0:1;});
  coordinator.activeLeases.set('b',{leaseId:'b',providerType:type,uuid:'b',model});
  const baseRelease=f.release.getMockImplementation();
  f.release.mockImplementation(async id=>id==='b'&&release!=='local-void'?coordinator.release(id):baseRelease(id));
  const originalRelease=f.manager.releaseAccountSlot;
  f.manager.releaseAccountSlot=async(t,id)=>{
   if(id==='b'&&release==='manager-throw')throw new Error('offline');
   const value=await originalRelease(t,id);return id==='b'&&release==='local-void'?undefined:value;
  };
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({allowed:uuid!=='a',limit:200,used:180,group:'luna',groupLimit:180,groupUsed:180,blockedGroup:'luna',retryAfterMs:1000})};
  getCodexNoContentAlternative.mockImplementation(()=>f.select(2));
  const path='/v1/responses',response=await post(f,path,source(path));
  const body=await response.json();
  const failed=['throw','zero','manager-throw'].includes(release);
  expect(response.status).toBe(failed?503:200);
  if(failed)expect(body.error.code).toBe('COORDINATION_UNAVAILABLE');
  expect(f.wires.map(w=>w.account)).toEqual(failed?['b']:['b','c']);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(failed?0:1);
  if(!failed)expect(getCodexNoContentAlternative.mock.calls[0][2].accountIdentity).toBe('canonical-b');
  expect(f.stores[0].requestAudit.attempts.map(a=>a.providerUuid)).toEqual(failed?['b']:['b','c']);
  expect(f.stores[0].upstreamAttempts).toBe(failed?1:2);
  if(cause==='http429')expect(f.manager.markProviderUnhealthyWithRecoveryTime).toHaveBeenCalled();
  if(cause==='empty')expect(mockHooks.filter(([name,args])=>name==='onStreamChunk'&&args.usageAttempt?.status==='error')).toHaveLength(1);
 }finally{await f.close();}
});

test.each(['empty','http429'].flatMap(cause=>['deadline','cancel'].map(terminal=>({cause,terminal}))))(
 'post-RPM uncertain release preserves a racing terminal: $cause / $terminal',async({cause,terminal})=>{
 const controller=new AbortController();
 const f=await fixture({ids:['a','b','c'],timeout:1000,upstream:wire=>{
  wire.res.writeHead(cause==='http429'?429:200,{'content-type':cause==='http429'?'application/json':'text/event-stream'});
  wire.res.end(cause==='http429'?JSON.stringify({error:{code:'offline',message:'offline'}}):frame(completed('')));
 }});
 try{
  f.release.mockImplementation(async id=>{
   if(id==='b'){
    await sleep(10);
    if(terminal==='deadline')f.stores[0].lunaDeadline.expire();
    else {controller.abort();await until(()=>f.stores[0].providerLeaseScope.closed);}
    return false;
   }return true;
  });
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({allowed:uuid!=='a',limit:200,used:180,group:'luna',groupLimit:180,groupUsed:180,blockedGroup:'luna',retryAfterMs:1000})};
  getCodexNoContentAlternative.mockImplementation(()=>f.select(2));
  const path='/v1/responses',pending=post(f,path,source(path),controller.signal);
  if(terminal==='cancel')await expect(pending).rejects.toThrow();
  else {const response=await pending;expect(response.status).toBe(504);expect((await response.json()).error.code).toBe('LUNA_DEADLINE_EXCEEDED');}
  await until(()=>f.keyRelease.mock.calls.length===1);
  expect(f.wires.map(w=>w.account)).toEqual(['b']);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(f.stores[0].requestAudit.terminal.errorClass).toBe(terminal==='cancel'?'client_aborted':'LUNA_DEADLINE_EXCEEDED');
 }finally{await f.close();}
});

test.each(['before','during'])('post-RPM no-content destination is rechecked at its send gate (%s)',async mode=>{
 const f=await fixture({ids:['a','b','c'],timeout:1000,upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed('')));
 }});
 try{
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({allowed:uuid!=='a',limit:200,used:180,group:'luna',groupLimit:180,groupUsed:180,blockedGroup:'luna',retryAfterMs:1000})};
  getCodexNoContentAlternative.mockImplementation(async()=>{
   let checks=0;return {...await f.select(2),validTarget:()=>mode==='during'&&++checks===1};
  });
  const path='/v1/responses',response=await post(f,path,source(path));await response.json();
  expect(response.status).toBe(504);
  expect(f.wires.map(w=>w.account)).toEqual(['b']);
  expect(f.stores[0].requestAudit.attempts.map(a=>a.providerUuid)).toEqual(['b']);
  expect(f.stores[0].upstreamAttempts).toBe(1);
  expect(f.stores[0].requestAudit.luna.retryBlockedReason).toBe('binding_changed');
 }finally{await f.close();}
});
async function post(f,path,body,signal){return fetch(f.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal});}
function source(path,extra={}){return {model,stream:false,metadata:{synthetic:'fixture'},...(path.includes('/chat/')?{messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]}:{input:'synthetic'}),...extra};}

// Keep the real cold-start path ahead of all short loopback budgets, including
// the cases that simulate a request with just 350 ms left after admission.
test('cold adapter preserves the complete overload pair with the default production deadline',
 async()=>checkOverloadMirror('/v1/chat/completions',true));

test.each(['ordinary','tools','strict','cancel','deadline','coordination','after-send','stale-before','stale-during'])(
 'Luna RPM handoff preserves delivery, budget and lifecycle (%s)', async mode=>{
 const f=await fixture({timeout:1000,retryPolicy:mode==='strict'?'strict':'legacy',upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.end(frame(completed(mode==='after-send'?'':'synthetic')));
 }});
 const controller=new AbortController();
 try {
  const denied={allowed:false,limit:200,used:180,group:'luna',groupLimit:180,groupUsed:180,blockedGroup:'luna',retryAfterMs:1300};
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>
   (mode==='after-send'?uuid==='b':uuid==='a') ? denied : {allowed:true}};
  if(mode==='coordination') getCodexRpmAlternative.mockRejectedValueOnce(Object.assign(new Error('offline'),{
   code:'COORDINATION_UNAVAILABLE',status:503,statusCode:503,origin:'local_provider_rpm'}));
  if(mode.startsWith('stale-')) getCodexRpmAlternative.mockImplementationOnce(async()=>{
   let checks=0;
   return {...await f.select(1),validTarget:()=>mode==='stale-during' && ++checks===1};
  });
  if(mode==='cancel'||mode==='deadline') getCodexRpmAlternative.mockImplementationOnce(async()=>{
   const result=await f.select(1);
   if(mode==='cancel') { controller.abort(); await until(()=>f.stores[0].providerLeaseScope.closed); }
   else f.stores[0].lunaDeadline.expire();
   return result;
  });
  const extra=mode==='tools'?{tools:[{type:'function',function:{name:'offline',parameters:{type:'object',properties:{}}}}]}:{};
  const path='/v1/chat/completions';
  const pending=post(f,path,source(path,extra),controller.signal);
  if(mode==='cancel') await expect(pending).rejects.toThrow();
  else {
   const response=await pending;
   const body=await response.json();
   const status={strict:429,coordination:503,deadline:504,'after-send':429,'stale-before':429,'stale-during':429}[mode]||200;
   expect(response.status).toBe(status);
   if(status===200) expect(body.choices[0].message.content).toBe('synthetic');
   if(status===429) expect(response.headers.get('retry-after')).toBe('2');
  }
  const recovered=mode==='ordinary'||mode==='tools';
  const selectedB=recovered||['cancel','deadline','after-send','stale-before','stale-during'].includes(mode);
  await until(()=>f.keyRelease.mock.calls.length===1&&f.release.mock.calls.length===(selectedB?2:1));
  expect(f.release.mock.calls.map(([id])=>id)).toEqual(selectedB?['a','b']:['a']);
  expect(f.wires.map(w=>w.account)).toEqual(recovered?['b']:mode==='after-send'?['a']:[]);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
  expect(getCodexRpmAlternative).toHaveBeenCalledTimes(['strict','after-send'].includes(mode)?0:1);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(mode==='after-send'?1:0);
  const store=f.stores[0];
  if(mode!=='after-send') expect(store.upstreamAttempts||0).toBe(recovered?1:0);
  if(mode.startsWith('stale-')){
   expect(store.requestAudit.providerRpmRejections).toMatchObject([{providerUuid:'a'}]);
   expect(store.requestAudit.luna.rpmSelectionOutcome).toBe('binding_changed');
  }
  if(recovered){
   expect(store.requestAudit.attempts.map(a=>[a.providerUuid,a.status])).toEqual([['b','success']]);
   expect(store.requestAudit.providerRpmRejections).toMatchObject([{providerUuid:'a',phase:'send'}]);
   expect(store.codexNoContentPolicy).toMatchObject({sends:1,retried:false});
   expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(1);
   expect(f.manager.markProviderUnhealthy).not.toHaveBeenCalled();
  }
 } finally {await f.close();}
});

test.each([true,false])('Luna pre-send admission makes at most two new selections, third ready=%s',async ready=>{
 const f=await fixture({ids:['a','b','c','d'],timeout:1000,upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed()));
 }});
 try {
  f.config.CREDENTIAL_SWITCH_MAX_RETRIES=5;
  f.config.MAX_UPSTREAM_ATTEMPTS_PER_REQUEST=1;
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({
   allowed:uuid==='d'||(uuid==='c'&&ready),used:180,limit:200,group:'luna',groupUsed:180,groupLimit:180,
   blockedGroup:'luna',retryAfterMs:1100
  })};
  let index=0;
  getCodexRpmAlternative.mockImplementation(()=>f.select(++index));
  const path='/v1/responses';
  const response=await post(f,path,source(path));
  await response.json();
  expect(response.status).toBe(ready?200:429);
  expect(getCodexRpmAlternative.mock.calls.map(c=>c[2].excludeProviderUuids)).toEqual([['a'],['a','b']]);
  expect(f.wires.map(w=>w.account)).toEqual(ready?['c']:[]);
  await until(()=>f.keyRelease.mock.calls.length===1);
  expect(f.release.mock.calls.map(([id])=>id)).toEqual(['a','b','c']);
  expect(f.stores[0].upstreamAttempts).toBe(ready?1:0);
  expect(f.stores[0].requestAudit.luna).toMatchObject({rpmRejections:ready?2:3,rpmReselections:2});
 } finally {await f.close();}
});

test.each(['tool','refusal','unknown','strict','half-frame','tools-input'])(
 'HTTP absolute deadline remains a server 504 after replay is forbidden: %s',async kind=>{
  const f=await fixture({timeout:1000,retryPolicy:kind==='strict'?'strict':'legacy',
   entry:store=>{store.requestEnteredAt=performance.now()-109650;},upstream:({res})=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(frame({type:'response.output_text.delta',delta:'synthetic'}));
    if(kind==='tool')res.write(frame({type:'response.output_item.added',item:{type:'function_call'}}));
    if(kind==='refusal')res.write(frame({type:'response.refusal.delta',delta:'synthetic'}));
    if(kind==='unknown')res.write(frame({type:'future_event'}));
    if(kind==='half-frame')res.write('data: {"type":');
   }});
  try{
   const response=await post(f,'/v1/responses',source('/responses',kind==='tools-input'?{tools:[]}:{}));
   expect(response.status).toBe(504);await response.text();
   await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
   expect(f.wires).toHaveLength(1);expect(f.release.mock.calls.map(([id])=>id)).toEqual(['a']);
   expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
   expect(mockHooks.filter(([n])=>['onContentGenerated','onUnaryResponse'].includes(n))).toHaveLength(0);
   expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',errorCode:'LUNA_DEADLINE_EXCEEDED',httpStatus:504});
   expect(f.stores[0].requestAudit.luna).toMatchObject({deadlineExceeded:true,attemptCount:1});
  }finally{await f.close();}
 }
);

test('HTTP identifies an expired original Luna intent before acquiring or sending',async()=>{
 const f=await fixture({entry:s=>{s.requestEnteredAt=performance.now()-110001;}});
 try{
  const response=await post(f,'/v1/responses',source('/responses',{tools:[]}));
  expect(response.status).toBe(504);await response.text();
  expect(f.wires).toHaveLength(0);expect(getApiServiceWithFallback).not.toHaveBeenCalled();
  expect(f.stores[0].lunaDeadlineExpired).toBe(true);
 }finally{await f.close();}
});

test.each(['gpt-6-sol','gpt-6-astra'])('HTTP trusted entry keeps non-Luna %s out of the Luna clock',async requested=>{
 const f=await fixture({entry:s=>{s.requestEnteredAt=performance.now()-70000;s.edgeAdmissionLease={verified:true,waitedMs:40000};},upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame(completed()));
 }});
 try{
  const response=await post(f,'/v1/responses',source('/responses',{model:requested}));
  expect(response.status).toBe(200);await response.text();expect(f.wires).toHaveLength(1);
  expect(f.stores[0].lunaDeadline).toBeUndefined();
 }finally{await f.close();}
});

test('HTTP body arriving past the absolute budget is rejected with zero upstream sends',async()=>{
 const f=await fixture({entry:s=>{s.requestEnteredAt=performance.now()-109950;}});
 let timer;
 try{
  const result=await new Promise((resolve,reject)=>{
   const req=http.request(f.url+'/v1/responses',{method:'POST',headers:{'content-type':'application/json'}},res=>{
    res.resume();res.on('end',()=>resolve(res));
   });req.on('error',reject);
   req.write('{"model":"gpt-6-luna",');timer=setTimeout(()=>req.end('"input":"synthetic","stream":false}'),80);
  });
  expect(result.statusCode).toBe(504);expect(f.wires).toHaveLength(0);
  expect(getApiServiceWithFallback).not.toHaveBeenCalled();
 }finally{clearTimeout(timer);await f.close();}
});

test('HTTP queued selection receives a deadline abort and sends nothing',async()=>{
 const f=await fixture({entry:s=>{s.requestEnteredAt=performance.now()-109850;}});
 let received;
 getApiServiceWithFallback.mockImplementation(async(_config,_model,options)=>{
  received=options.abortSignal;
  const {waitWithAbort}=await import('../src/runtime/request-abort.js');
  await waitWithAbort(10000,received);
 });
 try{
  const response=await post(f,'/v1/responses',source('/responses'));
  expect(response.status).toBe(504);await response.text();
  expect(received.aborted).toBe(true);expect(received.reason.code).toBe('LUNA_DEADLINE_EXCEEDED');
  expect(f.wires).toHaveLength(0);expect(f.keyRelease).toHaveBeenCalledTimes(1);
 }finally{await f.close();}
});

test('HTTP returns a local selection grant that arrives after its deadline exactly once',async()=>{
 const f=await fixture({entry:s=>{s.requestEnteredAt=performance.now()-109850;}});
 f.manager.releaseAccountSlot=jest.fn(async()=>true);
 getApiServiceWithFallback.mockImplementation(async()=>{
  await sleep(300);
  return {service:f.adapters[0],uuid:'late',actualProviderType:type};
 });
 try{
  const response=await post(f,'/v1/responses',source('/responses'));
  expect(response.status).toBe(504);await response.text();
  await until(()=>f.manager.releaseAccountSlot.mock.calls.length===1);
  expect(f.manager.releaseAccountSlot).toHaveBeenCalledWith(type,'late');
  expect(f.wires).toHaveLength(0);expect(f.keyRelease).toHaveBeenCalledTimes(1);
 }finally{await f.close();}
});

test.each(['legacy','strict'])('HTTP empty ECONNRESET immediately switches only when permitted: %s',async mode=>{
 const f=await fixture({timeout:1000,retryPolicy:mode,upstream:({res},n)=>{
  if(n===1)return res.destroy();
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame(completed('recovered')));
 }});
 const random=jest.spyOn(Math,'random').mockImplementation(()=>{throw new Error('reset retry must never jitter');});
 try{
  const response=await post(f,'/v1/responses',source('/responses'));await response.text();
  expect(response.status).toBe(mode==='strict'?500:200);
  expect(f.wires.map(w=>w.account)).toEqual(mode==='strict'?['a']:['a','b']);
  if(mode==='legacy'){
   expect(getCodexNoContentAlternative.mock.calls[0][2]).toMatchObject({retryCause:'ECONNRESET',allowExpiredDeadline:true});
   expect(f.events.indexOf('release:a')).toBeLessThan(f.events.indexOf('select-b'));
  }else expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 }finally{random.mockRestore();await f.close();}
});

test('HTTP completed response closes an idle upstream tail without changing structured output or metering',async()=>{
 const f=await fixture({timeout:1000,upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});res.write(frame(completed('{"answer":true}')));
 }});
 try{
  const response=await post(f,'/v1/chat/completions',source('/chat/',{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}));
  expect(response.status).toBe(200);expect((await response.json()).choices[0].message.content).toBe('{"answer":true}');
  expect(f.wires).toHaveLength(1);expect(mockHooks.filter(([n])=>n==='onUnaryResponse')).toHaveLength(1);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'success',usage:{total_tokens:15}});
 }finally{await f.close();}
});

test.each(['completed','incomplete'].flatMap(kind => ['same','different'].flatMap(id =>
 ['absent','prior','invalid','valid'].map(meter => [kind,id,meter]))))(
 'HTTP observed Chat freezes first-terminal usage (%s, %s id, %s usage)', async (kind,id,meter) => {
 const path='/v1/chat/completions';
 const f=await fixture({timeout:2000,upstream:({res})=>{
  const answer=completed('answer');
  if (kind==='incomplete') {
   answer.type='response.incomplete';
   answer.response.status='incomplete';
   answer.response.incomplete_details={reason:'max_output_tokens'};
  }
  if (meter!=='valid') answer.response.usage=meter==='invalid'?{input_tokens:-1}:null;
  const prefix=meter==='prior'?frame({type:'response.in_progress',response:{id:'offline-response',model,
   status:'in_progress',output:[],usage:{input_tokens:7,output_tokens:0,total_tokens:7}}}):'';
  const late=overload();
  late.response.id=id==='same'?'offline-response':'other';
  late.response.usage={input_tokens:400,output_tokens:5,total_tokens:405};
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(prefix+frame(answer)+frame(late));
 }});
 try {
  const reply=await post(f,path,source(path));
  await reply.text();
  expect(f.stores[0].codexNoContentPolicy).toBeDefined();
  expect(f.wires).toHaveLength(1);
  expect(reply.status).toBe(503);
  const expected=meter==='prior'?7:meter==='valid'?15:null;
  const usage=f.stores[0].requestAudit.attempts[0].usage;
  const charges=mockHooks.filter(([name])=>name==='onStreamChunk');
  if (expected===null) expect(usage).toBeUndefined();
  else {
   expect(extractUsage({usage}).totalTokens).toBe(expected);
   expect(extractUsage(charges[0][1].nativeChunk).totalTokens).toBe(expected);
  }
  expect(charges).toHaveLength(expected===null?0:1);
 } finally {await f.close();}
});

test.each(['legacy','strict'])('HTTP non-Luna Chat meters only the first terminal after a late failure (%s)', async retryPolicy => {
 const path='/v1/chat/completions', selected='gpt-6-sol';
 const f=await fixture({timeout:1000,retryPolicy,upstream:({res})=>{
  const first=completed('{}');
  first.response.model=selected;
  const late={type:'error',error:{code:'rate_limit_exceeded',message:'limited'}};
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(frame(first)+frame(late));
 }});
 try {
  const reply=await post(f,path,source(path,{model:selected,
   tools:[{type:'function',function:{name:'offline',parameters:{type:'object',properties:{}}}}],
   response_format:{type:'json_schema',json_schema:{name:'offline',strict:true,schema:{type:'object',properties:{},additionalProperties:false}}}}));
  await reply.text();
  expect(f.stores[0].codexNoContentPolicy).toBeUndefined();
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
  expect(reply.status).toBe(429);
  expect(reply.headers.get('x-should-retry')).toBe('false');
  const charges=mockHooks.filter(([name])=>name==='onStreamChunk');
  expect(charges).toHaveLength(1);
  expect(charges[0][1]).toMatchObject({nativeChunk:{usage:{totalTokens:15}},
   usageAttempt:{status:'error',usageKnown:true,providerUuid:'a'}});
 } finally {await f.close();}
});

test.each([true, false, undefined])('HTTP Chat preserves the JSON schema strict option %p', async strict => {
 const path = '/v1/chat/completions';
 const schema = {type:'object', properties:{answer:{type:'string'}}, required:['answer'], additionalProperties:false};
 const output = '{"answer":"synthetic"}';
 const f = await fixture({timeout:1000, upstream:({res}) => {
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.end(frame(completed(output)));
 }});
 try {
  const res = await post(f, path, source(path, {
   reasoning_effort:'none', temperature:0,
   response_format:{type:'json_schema', json_schema:{name:'answer', schema, strict}}
  }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(f.wires).toHaveLength(1);
  expect(f.wires[0].body.text.format).toStrictEqual({
   type:'json_schema', name:'answer', schema, ...(strict === undefined ? {} : {strict})
  });
  expect(f.wires[0].body).not.toHaveProperty('temperature');
  expect(body.choices[0].message.content).toBe(output);
 } finally {
  await f.close();
 }
});

test('HTTP strict Chat excludes reliable commentary and preserves all final text parts', async () => {
 const path='/v1/chat/completions';
 const terminal=completed();
 terminal.response.output=[
  {id:'comment',type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'synthetic preface'}]},
  {id:'final',type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'{"answer":'},{type:'output_text',text:'"synthetic"}'}]}
 ];
 const f=await fixture({timeout:1000,upstream:({res})=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame(terminal));}});
 try {
  const res=await post(f,path,source(path,{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}));
  expect(res.status).toBe(200);
  const body=await res.json();
  expect(body.choices[0].message.content).toBe('{"answer":"synthetic"}');
  expect(body.usage).toMatchObject({prompt_tokens:10,completion_tokens:5,total_tokens:15});
  expect(body.choices[0].finish_reason).toBe('stop');
 } finally {await f.close();}
});

test.each([
 ['retired switches', {CODEX_CHAT_SCHEMA_STRICT_ENABLED:'false',CODEX_CHAT_SCHEMA_PHASE_ENABLED:false}],
 ['retired exclusion', {CODEX_CHAT_SCHEMA_KEY_HASHES:[hashSecret('other')]}],
 ['retired field enforcement', {CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES:[hashSecret('synthetic-key')]}]
])('HTTP Chat ignores %s on input and output', async (_label, config) => {
 const path='/v1/chat/completions',terminal=completed();
 terminal.response.output=[
  {id:'c',type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'synthetic preface'}]},
  {id:'f',type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'{"answer":true}'}]}
 ];
 const f=await fixture({timeout:1000,upstream:({res})=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame(terminal));}});
 Object.assign(f.config,config);
 try {
  const schema={type:'object',required:['different']};
  const res=await post(f,path,source(path,{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}},
   _codexChatSchema:{strictEnabled:false,phaseEnabled:false},potluckKeyData:{id:'other'}}));
  expect(res.status).toBe(200);
  expect((await res.json()).choices[0].message.content).toBe('{"answer":true}');
  expect(f.wires).toHaveLength(1);
  expect(f.wires[0].body.text.format).toEqual({type:'json_schema',name:'answer',strict:true,schema});
 } finally {await f.close();}
});

test('the upstream owns schema support, and an upstream 400 is not replayed', async () => {
 const path='/v1/chat/completions';
 const f=await fixture({timeout:1000,upstream:({res})=>{
  res.writeHead(400,{'content-type':'application/json'});
  res.end(JSON.stringify({error:{type:'invalid_request_error',code:'invalid_json_schema',message:'Unsupported schema'}}));
 }});
 f.config.CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES=[hashSecret('synthetic-key')];
 try {
  const schema={$ref:'https://example.invalid/unsupported'};
  const res=await post(f,path,source(path,{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema}}}));
  expect(res.status).toBe(400);
  await res.text();
  expect(f.wires).toHaveLength(1);
  expect(f.wires[0].body.text.format.schema).toEqual(schema);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 } finally {await f.close();}
});

test('HTTP strict intent survives overload account switching',async()=>{
 const path='/v1/chat/completions',terminal=completed();
 terminal.response.output=[
  {id:'c',type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'synthetic preface'}]},
  {id:'f',type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'{"answer":true}'}]}
 ];
 const f=await fixture({timeout:1000,upstream:({res},n)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(frame(n===1?overload():terminal));}});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path,{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}));
  expect(res.status).toBe(200);expect((await res.json()).choices[0].message.content).toBe('{"answer":true}');
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  f.wires.forEach(w=>expect(w.body.text.format.strict).toBe(true));
 } finally {await f.close();}
});

test('HTTP concurrent plain and strict Chat use independent request intent',async()=>{
 const path='/v1/chat/completions',terminal=completed();
 terminal.response.output=[
  {id:'c',type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'synthetic preface'}]},
  {id:'f',type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'{"answer":true}'}]}
 ];
 const f=await fixture({timeout:1000,upstream:async({body,res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  const event=structuredClone(terminal);
  if(!body.text?.format?.strict) event.response.output[1].content[0].text='plain answer';
  await sleep(10);res.end(frame(event));
 }});
 try {
  const responses=await Promise.all([
   post(f,path,source(path,{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}})),
   post(f,path,source(path))
  ]);
  const [strict,plain]=await Promise.all(responses.map(r=>r.json()));
  expect(strict.choices[0].message.content).toBe('{"answer":true}');
  expect(plain.choices[0].message.content).toBe('plain answer');
  expect(f.wires.find(w=>!w.body.text?.format?.strict).body.tool_choice).toBe('auto');
  expect(f.wires.find(w=>w.body.text?.format?.strict).body.tool_choice).toBeUndefined();
  expect(f.wires).toHaveLength(2);
 } finally {await f.close();}
});

test.each(['non-strict', 'stream', 'Responses'])('HTTP Chat and Responses respect output phases for %s', async kind => {
 const path = kind === 'Responses' ? '/v1/responses' : '/v1/chat/completions';
 const terminal = completed();
 terminal.response.output = [
  {id:'c', type:'message', role:'assistant', phase:'commentary', content:[{type:'output_text', text:'synthetic preface'}]},
  {id:'f', type:'message', role:'assistant', phase:'final_answer', content:[{type:'output_text', text:'{"answer":true}'}]}
 ];
 const f = await fixture({timeout:1000, upstream:({res}) => {
  res.writeHead(200, {'content-type':'text/event-stream'});
  if (kind === 'stream') {
   terminal.response.output.forEach((item, index) => {
    res.write(frame({type:'response.output_item.added', output_index:index, item}));
    res.write(frame({type:'response.output_text.delta', output_index:index, item_id:item.id, content_index:0, delta:item.content[0].text}));
   });
  }
  res.end(frame(terminal));
 }});
 try {
  const request = source(path, {
   stream:kind === 'stream',
   response_format:{type:'json_schema', json_schema:{name:'answer', strict:kind !== 'non-strict', schema:{type:'object'}}}
  });
  if (kind === 'Responses') {
   delete request.response_format;
   request.text = {format:{type:'json_schema', name:'answer', strict:true, schema:{type:'object'}}};
  }
  const res = await post(f, path, request);
  expect(res.status).toBe(200);
  if (kind === 'stream') {
   const chunks = (await res.text()).split('\n')
    .filter(line => line.startsWith('data: ') && !line.includes('[DONE]'))
    .map(line => JSON.parse(line.slice(6)));
   const text = chunks.map(chunk => chunk.choices?.[0]?.delta?.content || '').join('');
   expect(text).toBe('synthetic preface{"answer":true}');
  } else {
   const body = await res.json();
   if (kind === 'Responses') expect(body.output).toEqual(terminal.response.output);
   else expect(body.choices[0].message.content).toBe('{"answer":true}');
  }
  expect(f.wires[0].body.text.format.strict).toBe(kind !== 'non-strict');
 } finally {await f.close();}
});

async function checkOverloadMirror(path, cold = false) {
 const f=await fixture({upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  const failed=overload();
  wire.res.end(n===1?[{type:'response.created',response:{id:'synthetic',model,status:'in_progress',output:[]}},
   {type:'error',sequence_number:2,error:{...failed.response.error}},failed].map(frame).join(''):frame(completed()));
 }});
 if (cold) {
  delete f.config.CODEX_NO_CONTENT_TIMEOUT_MS;
  f.adapters.forEach(a=>{delete a.codexApiService.config.CODEX_NO_CONTENT_TIMEOUT_MS;});
 }
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path));expect(res.status).toBe(200);await res.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);expect(f.wires.map(w=>w.body.model)).toEqual([model,model]);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({noContentReplaySafety:'pre_output_overload',replayDisabled:false});
 } finally {await f.close();}
}
test.each(['/v1/chat/completions','/v1/responses'])('HTTP %s full overload mirror keeps account, model and channel boundaries',
 async path=>checkOverloadMirror(path));

test.each([
 ['prior-envelope',true],['combined',true],['different-model',false],['unknown-header',false],
 ['veto',false],['error-layer',false],['hidden-action',false],['non-numeric',false],
])('HTTP overload keeps response diagnostics separate from nested retry hints: %s',async(kind,allowed)=>{
 const path='/v1/responses';
 const f=await fixture({timeout:1000,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload(),r=failed.response;
  r.headers={'openai-model':[wire.body.model],'x-processing-ms':['1']};
  if(kind==='prior-envelope')delete r.error.headers;
  if(kind==='different-model')r.headers['openai-model'].push('different-model');
  if(kind==='unknown-header')r.headers['future']='value';
  if(kind==='veto')r.headers['x-retry-metadata']='NO_MORE_RETRY';
  if(kind==='error-layer')r.error.headers['openai-model']=[wire.body.model];
  if(kind==='hidden-action')r.headers['x-processing-ms'].push({type:'function_call'});
  if(kind==='non-numeric')r.headers['x-processing-ms']=['NO_MORE_RETRY'];
  wire.res.end(metadataFrames().map(frame).join('')+frame(failed));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path));await res.text();
  expect(res.status).toBe(allowed?200:503);
  expect(f.wires.map(w=>w.account)).toEqual(allowed?['a','b']:['a']);
  expect(f.stores[0].requestAudit.attempts[0].replayDisabled).toBe(!allowed);
 } finally {await f.close();}
});

test.each([
 ['json_object',true],['json_schema',true],['search-declaration',false],['search-defaults',false],['search-default-location',false],['nullable',true],
 ['schema-changed',false],['schema-extra',false],['search-call',false],['search-action',false],
 ['extra-tool',false],['changed-tool',false],['unknown-default',false],['search-location-extra',false],['active-program',false],
])('HTTP overload distinguishes echoed request configuration from output: %s',async(kind,allowed)=>{
 const schema={type:'json_schema',name:'answer',schema:{type:'object',properties:{answer:{type:'string'}}},strict:true};
 const path='/v1/responses';
 const format=kind==='json_object'?{type:kind}:schema;
 const f=await fixture({timeout:1000,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload(),r=failed.response;
  if(kind==='nullable')Object.assign(r,{access_programs:null,moderation:null,prompt_cache_diagnostics:null});
  if(kind==='active-program')r.access_programs={unknown:true};
  if(kind.startsWith('json_')||kind.startsWith('schema-'))r.text={format:structuredClone(wire.body.text.format)};
  if(kind==='schema-changed')r.text.format.schema.properties.answer.type='number';
  if(kind==='schema-extra')r.text.format.item={type:'function_call'};
  if(kind.includes('search')||kind.includes('tool')||kind==='unknown-default')r.tools=[{type:'web_search',external_web_access:true}];
  if(kind==='search-defaults')Object.assign(r.tools[0],{search_context_size:'medium',filters:null,user_location:null});
  if(kind==='search-default-location'||kind==='search-location-extra'){
   r.tools[0].user_location={type:'approximate',country:'US',city:null,region:null,timezone:null};
   if(kind==='search-location-extra')r.tools[0].user_location.tool_calls=[];
  }
  if(kind==='search-call')r.output=[{type:'web_search_call',status:'completed'}];
  if(kind==='search-action')r.tools[0].action={type:'search'};
  if(kind==='extra-tool')r.tools.push({type:'function'});
  if(kind==='changed-tool')r.tools[0].external_web_access=false;
  if(kind==='unknown-default')r.tools[0].user_location={type:'function_call'};
  wire.res.end(frame({type:'error',sequence_number:2,error:r.error})+frame(failed));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path,{text:{format}}));await res.text();
  expect(f.wires[0].body.text.format).toEqual(format);
  expect(f.wires[0].body.tools ?? []).toEqual([]);
  expect(res.status).toBe(allowed?200:503);
  expect(f.wires.map(w=>w.account)).toEqual(allowed?['a','b']:['a']);
  expect(f.stores[0].requestAudit.attempts[0].replayDisabled).toBe(!allowed);
 } finally {await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'])('HTTP %s official metadata then overload selects a different account at most twice and bills only delivered success',async path=>{
 for(const secondFails of [false,true]){
  const f=await fixture({upstream:(wire,n)=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(metadataFrames().map(frame).join('')+frame(n===1||secondFails?overload():completed()));}});
  f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
  const rpm=f.adapters.map(a=>jest.spyOn(a.codexApiService,'consumeProviderRpm').mockResolvedValue(undefined));
  try{
   const response=await post(f,path,source(path));expect(response.status).toBe(secondFails?503:200);await response.text();
   await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
   expect(f.wires.map(w=>w.account)).toEqual(['a','b']);expect(f.wires.map(w=>w.body.model)).toEqual([model,model]);
   rpm.forEach(counter=>expect(counter).toHaveBeenCalledTimes(1));expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
   expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error',secondFails?'error':'success']);
   expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({noContentReplaySafety:'pre_output_overload',replayDisabled:false,noContentReason:null});
   expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(secondFails?0:1);
   expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(secondFails?0:1);
  }finally{await f.close();jest.clearAllMocks();mockHooks.length=0;}
 }
});

test.each(['no-alternative','attempt-cap','deadline','budget','unknown','unknown-field','tool','text','disabled','no-more','mirror-conflict','mirror-third'])(
 'HTTP explicit overload boundary %s keeps one send and original 503',async boundary=>{
 const f=await fixture({entry:store=>{
  if(boundary==='deadline')store.providerQueueDeadlineAt=Date.now()-1;
  if(boundary==='budget')store.requestEnteredAt=performance.now()-70000;
 },upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  const extra=boundary==='unknown'?{type:'future_event'}:boundary==='unknown-field'?{type:'codex.rate_limits',future:'synthetic'}:
   boundary==='tool'?{type:'response.output_item.added',item:{id:'t',type:'function_call',name:'synthetic',arguments:'{}'}}:
   boundary==='text'?{type:'response.output_text.delta',item_id:'m',delta:'synthetic'}:null;
  const failed=overload(),first={type:'error',sequence_number:2,error:{...failed.response.error,headers:{...failed.response.error.headers}}};
  if(boundary==='no-more')first.error.headers['x-retry-metadata']='NO_MORE_RETRY';
  if(boundary==='mirror-conflict')first.error.message='synthetic different first';
  const terminalFrames=['no-more','mirror-conflict','mirror-third'].includes(boundary)
   ?[first,failed,...(boundary==='mirror-third'?[failed]:[])]:[failed];
  wire.res.end(metadataFrames().map(frame).join('')+(extra?frame(extra):'')+terminalFrames.map(frame).join(''));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:boundary==='disabled'?0:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0,
  ...(boundary==='attempt-cap'?{MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1}:{}),...(boundary==='budget'?{CODEX_NO_CONTENT_TIMEOUT_MS:45000}:{})}));
 if(boundary==='attempt-cap')f.config.MAX_UPSTREAM_ATTEMPTS_PER_REQUEST=1;
 if(boundary==='no-alternative'||boundary==='deadline')getCodexNoContentAlternative.mockRejectedValue(Object.assign(new Error('synthetic unavailable'),{noContentReason:boundary==='deadline'?'queue_deadline':'no_immediate_account',status:504}));
 try{
  const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(503);await response.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires).toHaveLength(1);expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
  if(['attempt-cap','budget','unknown','unknown-field','tool','text','disabled','no-more','mirror-conflict','mirror-third'].includes(boundary))expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  if(['no-more','mirror-conflict','mirror-third'].includes(boundary)){
   // Control rejection without observed text/tool output must not settle quota.
   // Keep the same single-send, failure audit and provider-state assertions.
   expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(0);
   expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(0);
   expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error']);
   expect(f.manager.markProviderRequestSucceeded).not.toHaveBeenCalled();
  }else if(!['unknown','unknown-field','tool','text'].includes(boundary))expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(0);
 }finally{await f.close();}
});

test.each([
 ['no-overload-code',false], ['unknown-terminal',false], ['unknown-reasoning',false],
 ['hidden-tool',false], ['buffering',true], ['nested-headers',true], ['reasoning-summary',true],
 ['unknown-output',false], ['object-delta',false], ['summary-tool',false], ['object-text',false],
 ['nested-header-array',true], ['malformed-header-array',false], ['known-reasoning',true],
])('HTTP metadata safety %s with an available alternate account',async(kind,canRetry)=>{
 const f=await fixture({timeout:1000,upstream:(wire,n)=>{
  const terminal=overload();
  if(kind==='no-overload-code'||kind==='unknown-terminal')delete terminal.response.error.code;
  if(kind==='unknown-terminal')terminal.response.future_output={type:'function_call',arguments:'{}'};
  const tool={type:'function_call',name:'synthetic',arguments:'{}'};
  const extra={
   'unknown-reasoning':{type:'response.reasoning_future_tool_call',item:{type:'function_call',arguments:'{}'}},
   'hidden-tool':{type:'response.reasoning_text.delta',delta:'',item:{type:'function_call',arguments:'{}'}},
   'buffering':{type:'response.metadata',safety_buffering:{use_cases:['synthetic'],reasons:[],show_buffering_ui:true}},
   'nested-headers':{type:'response.metadata',response:{id:'synthetic',headers:{'openai-model':model}}},
   'reasoning-summary':{type:'response.reasoning_summary_part.added',part:{type:'summary_text',text:''}},
   'unknown-output':{type:'response.reasoning_text.delta',delta:'',future_output:tool},
   'object-delta':{type:'response.reasoning_text.delta',delta:tool},
   'summary-tool':{type:'response.reasoning_summary_part.added',part:{type:'summary_text',text:'',item:tool}},
   'object-text':{type:'response.reasoning_summary_text.done',text:tool},
   'nested-header-array':{type:'response.metadata',response:{id:'synthetic',headers:{'openai-model':[model]}}},
   'malformed-header-array':{type:'response.metadata',headers:{'openai-model':[model,tool]}},
   'known-reasoning':{type:'response.reasoning_summary_text.delta',delta:'synthetic',item_id:'r1',output_index:0,summary_index:0,sequence_number:2},
  }[kind];
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.end(n===1?[...metadataFrames(),...(extra?[extra]:[]),terminal].map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:1,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const response=await post(f,'/v1/responses',source('/responses'));await response.text();
  expect(f.wires.map(w=>w.account)).toEqual(canRetry?['a','b']:['a']);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(canRetry?1:0);
  expect(response.status).toBe(canRetry?200:503);
 }finally{await f.close();}
});

test.each(['strict','fixed'])('HTTP %s metadata overload keeps its existing same-account retry policy',async mode=>{
 const f=await fixture({retryPolicy:mode==='strict'?'strict':'legacy',upstream:(wire,n)=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(metadataFrames().map(frame).join('')+frame(n===1?overload():completed()));}});
 if(mode==='fixed')f.config.potluckKeyData.routingMode='fixed';
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:1,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(200);await response.text();
  expect(f.wires.map(w=>w.account)).toEqual(['a','a']);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 }finally{await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'])('HTTP %s converts client intent, aborts first transport and bills second account once',async path=>{
 const f=await fixture();try{
  const response=await post(f,path,source(path));expect(response.status).toBe(200);const result=await response.json();expect(JSON.stringify(result)).toContain('synthetic');
  await until(()=>f.keyRelease.mock.calls.length===1);
  expect(f.wires).toHaveLength(2);expect(f.wires.map(x=>x.account)).toEqual(['a','b']);expect(f.wires.every(x=>x.body.stream===true)).toBe(true);
  const attempts=f.stores[0].requestAudit.attempts;expect(attempts).toHaveLength(2);expect(attempts[0]).toMatchObject({status:'error',noContentReason:'timeout',noContentRetryResult:'switched'});
  expect(attempts[1]).toMatchObject({status:'success',outboundModel:model,noContentRetryResult:'succeeded',replayDisabled:false});expect(attempts[1].ttftMs).toBeGreaterThanOrEqual(0);
  expect(f.release.mock.calls.map(c=>c[0])).toEqual(['a','b']);expect(f.events.indexOf('release:a')).toBeLessThan(f.events.indexOf('select-b'));
  const hooks=mockHooks.filter(([name])=>['onStreamChunk','onUnaryResponse'].includes(name));
  expect(hooks.map(([name])=>name)).toEqual(['onUnaryResponse']);
  const metered=mergeAttemptUsage({},extractUsage(hooks[0][1].nativeResponse),hooks[0][1].usageAttempt);expect(metered.usage.totalTokens).toBe(15);
  expect(hooks[0][1]).toMatchObject({model,providerUuid:'b',accountIdentity:'canonical-b'});
  expect(mockHooks.find(([name])=>name==='onContentGenerated')[1]).toMatchObject({model,usagePricingModel:model});
 }finally{await f.close();}
});

test('real 40s Luna deadline outlives the selection deadline and completes on account b',async()=>{
 const f=await fixture({timeout:undefined});delete f.config.CODEX_NO_CONTENT_TIMEOUT_MS;
 // Cached adapters must see the actual default too.
 f.adapters.forEach(a=>{delete a.codexApiService.config.CODEX_NO_CONTENT_TIMEOUT_MS;});
 const started=performance.now();try{
  const response=await post(f,'/v1/chat/completions',source('/chat/'));expect(response.status).toBe(200);await response.text();
  expect(performance.now()-started).toBeGreaterThanOrEqual(39900);expect(f.wires).toHaveLength(2);
  expect(f.stores[0].requestAudit.attempts[0].durationMs).toBeLessThan(44500);
  expect(f.stores[0].providerQueueDeadlineAt).toBeLessThan(Date.now());
  expect(getCodexNoContentAlternative.mock.calls[0][2].allowExpiredDeadline).toBe(true);
 }finally{await f.close();}
},65000);

test.each(['alias','current-alias','unknown','removed','source-removed','source-unknown','source-rebound','source-generation'])(
 'after a pre-send handoff, a buffered Luna reply survives the soft deadline (%s)',async mode=>{
 let generationCurrent=true;
 const f=await fixture({timeout:150,upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.write(frame({type:'response.output_text.delta',item_id:'m',delta:'usable'}));
  const pool=f.manager.providerStatus[type];
  if(mode==='source-removed') f.manager.providerStatus[type]=pool.filter(p=>p.config.uuid!=='b');
  if(mode==='source-unknown') delete pool[1].config.codexAccountKey;
  if(mode==='source-rebound') pool[1].config.codexAccountKey='replacement-account';
  if(mode==='source-generation') generationCurrent=false;
  setTimeout(()=>{ if(!res.destroyed) res.end(frame(completed('usable final'))); },300);
 }});
 try {
  const cKey=mode.startsWith('source-')?'canonical-c':mode==='current-alias'?'CANONICAL-B':mode==='unknown'?undefined:'  CANONICAL-A ';
  f.manager.providerStatus={[type]:[
   ...(mode==='removed'?[]:[{config:{uuid:'a',codexAccountKey:'canonical-a'}}]),
   {config:{uuid:'b',codexAccountKey:'canonical-b'}},{config:{uuid:'c',codexAccountKey:cKey}}
  ]};
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({allowed:uuid!=='a',used:180,limit:200,retryAfterMs:1000})};
  getCodexRpmAlternative.mockImplementationOnce(async()=>{
   requestContext.getStore().providerRpmExcludedAccounts=new Set(['canonical-a']);
   return {...await f.select(1),validTarget:()=>generationCurrent};
  });
  getCodexNoContentAlternative.mockRejectedValue(Object.assign(new Error('no eligible account'),{status:504}));
  const path='/v1/chat/completions';
  const response=await post(f,path,source(path));
  const result=await response.json();
  expect(response.status).toBe(200);
  expect(result.choices[0].message.content).toBe('usable final');
  expect(f.wires.map(w=>w.account)).toEqual(['b']);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(f.stores[0].requestAudit.attempts).toMatchObject([{providerUuid:'b',status:'success',
   noContentRetryResult:'no_eligible_alternative'}]);
  expect(mockHooks.filter(([n])=>n==='onUnaryResponse')).toHaveLength(1);
 }finally{await f.close();}
});

test('after a pre-send handoff a distinct eligible account retains normal no-content recovery',async()=>{
 const f=await fixture({ids:['a','b','c'],timeout:170,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(n===1) res.write(frame({type:'response.output_text.delta',item_id:'m',delta:'unfinished'}));
  else res.end(frame(completed('replacement')));
 }});
 try {
  f.manager.providerStatus={[type]:['a','b','c'].map(uuid=>({config:{uuid,codexAccountKey:'canonical-'+uuid}}))};
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>({allowed:uuid!=='a',used:180,limit:200,retryAfterMs:1000})};
  getCodexRpmAlternative.mockImplementationOnce(async()=>{
   requestContext.getStore().providerRpmExcludedAccounts=new Set(['canonical-a']);
   return f.select(1);
  });
  getCodexNoContentAlternative.mockImplementationOnce(()=>f.select(2));
  const path='/v1/chat/completions';
  const response=await post(f,path,source(path));
  const result=await response.json();
  expect(response.status).toBe(200);
  expect(result.choices[0].message.content).toBe('replacement');
  expect(f.wires.map(w=>w.account)).toEqual(['b','c']);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts.map(attempt=>attempt.status)).toEqual(['error','success']);
 }finally{await f.close();}
});

test('Luna discards only buffered unfinished text, switches once and delivers only the second answer',async()=>{
 const f=await fixture({timeout:180,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(n===1){
   res.write(frame({type:'response.output_text.delta',item_id:'m',delta:'discard-me'}));
   setTimeout(()=>{if(!res.destroyed)res.end(frame(completed('late-first')));},380);
  } else setTimeout(()=>res.end(frame(completed('second-answer'))),250);
 }});
 try{
  const response=await post(f,'/v1/chat/completions',source('/chat/'));const payload=await response.text();
  expect(response.status).toBe(200);expect(payload).toContain('second-answer');expect(payload).not.toMatch(/discard-me|late-first/);
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',noContentReason:'completion_timeout',noContentRetryResult:'switched'});
  expect(mockHooks.filter(([n])=>n==='onContentGenerated')).toHaveLength(1);
  expect(mockHooks.filter(([n])=>n==='onUnaryResponse')).toHaveLength(1);
  expect(f.release.mock.calls.map(([id])=>id)).toEqual(['a','b']);
 }finally{await f.close();}
});

test('HTTP business disconnect aborts live transport without retry or billing',async()=>{
 const f=await fixture({timeout:500});const controller=new AbortController();
 try{const pending=post(f,'/v1/responses',source('/responses'),controller.signal).catch(e=>e);await until(()=>f.wires.length===1);controller.abort();await pending;
  await until(()=>f.keyRelease.mock.calls.length===1);expect(f.wires).toHaveLength(1);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(0);expect(f.stores[0].requestAudit.attempts[0].status).toBe('client_aborted');
 }finally{await f.close();}
});

test.each([401,429,502,503,504])('HTTP %i retains bounded same-channel recovery before content',async status=>{
 const f=await fixture({upstream:(wire,n)=>{if(n===1){wire.res.writeHead(status,{'content-type':'application/json','retry-after':'0'});wire.res.end(JSON.stringify({error:{code:status===401?'token_invalidated':'offline_error',message:'synthetic failure'}}));}
  else{wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed()));}}});
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(200);await response.text();expect(f.wires).toHaveLength(2);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
 }finally{await f.close();}
});

test('strict identity still observes TTFT but strict policy forbids empty-output replay',async()=>{
 const f=await fixture({retryPolicy:'strict'});try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(504);await response.text();
  expect(f.wires).toHaveLength(1);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(0);
  expect(mockHooks.find(([name])=>name==='onRequestCompleted')[1]).toMatchObject({model,fromProvider:'openaiResponses',toProvider:type,providerUuid:'a',isStream:false});
 }finally{await f.close();}
});

test.each([false,true])('empty terminal replays once; second empty=%s never sends a third request',async secondEmpty=>{
 const f=await fixture({upstream:(wire,n)=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed(n===1||secondEmpty?'':'synthetic')));}});
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(secondEmpty?504:200);await response.text();
  expect(f.wires.map(x=>x.account)).toEqual(['a','b']);expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts.map(x=>x.status)).toEqual(['error',secondEmpty?'error':'success']);
 }finally{await f.close();}
});

test('5.6 Luna retries a complete reasoning-only snapshot with the remaining budget',async()=>{
 const f=await fixture({timeout:250,entry:s=>{s.requestEnteredAt=performance.now()-109550;},
  upstream:({res},n)=>{
   res.writeHead(200,{'content-type':'text/event-stream'});
   if(n===2)return res.end(frame(completed('recovered')));
   res.write(frame({type:'response.in_progress',response_id:'r',response:{id:'r',status:'in_progress',output:[],
    usage:{input_tokens:12,output_tokens:8,total_tokens:20,output_tokens_details:{reasoning_tokens:8}}}}));
  }});
 try{
  const response=await post(f,'/v1/chat/completions',source('/chat/',{model:'gpt-5.6-luna'}));
  expect(response.status).toBe(200);expect(await response.text()).toContain('recovered');
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({reasoningProgress:true,noContentReason:'timeout',
   replayDisabled:false,usage:{total_tokens:20},noContentRetryResult:'switched'});
  expect(mockHooks.filter(([n])=>n==='onStreamChunk')).toHaveLength(1);
  expect(mockHooks.filter(([n])=>n==='onContentGenerated')).toHaveLength(1);
 }finally{await f.close();}
});

test.each(['inline','remote','tool','unknown'])('Luna protection reports or recovers %s chat input',async kind=>{
 const timers=[];
 const f=await fixture({timeout:150,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(n===2)return res.end(frame(completed()));
  res.write(frame({type:'response.created',response:{status:'in_progress',output:[]}}));
  timers.push(setTimeout(()=>{if(!res.destroyed)res.end(frame(completed()));},300));
 }});
 const payload=source('/chat/');
 if(kind==='tool')payload.tools=[];
 else if(kind==='unknown')payload.future_private_marker=true;
 else payload.messages[0].content.push({type:'image_url',image_url:{url:kind==='remote'?'https://example.invalid/x.png':
  'data:image/png;base64,'+Buffer.alloc(160000,1).toString('base64')}});
 try{
  const response=await post(f,'/v1/chat/completions',payload);await response.text();
  expect(response.status).toBe(200);
  expect(f.wires.map(w=>w.account)).toEqual(kind==='inline'?['a','b']:['a']);
  const attempt=f.stores[0].requestAudit.attempts[0];
  if(kind==='inline'){
   expect(attempt.noContentRetryResult).toBe('switched');
   expect(f.wires[0].body.input[0].content[1].image_url.length).toBeGreaterThan(200000);
   expect(f.wires[1].body.input).toEqual(f.wires[0].body.input);
  }else expect(attempt.protectionSkipped).toBe({remote:'media',tool:'tools',unknown:'request_fields'}[kind]);
 }finally{timers.forEach(clearTimeout);await f.close();}
});

test('5.6 Luna visible text disarms the timer for a longer HTTP response',async()=>{
 let timer;const f=await fixture({timeout:30,upstream:wire=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.write(frame({type:'response.output_text.delta',item_id:'m',delta:'synthetic'}));timer=setTimeout(()=>wire.res.end(frame(completed())),120);}});
 try{const response=await post(f,'/v1/responses',source('/responses',{model:'gpt-5.6-luna'}));expect(response.status).toBe(200);await response.text();
  expect(f.wires).toHaveLength(1);expect(f.stores[0].requestAudit.attempts[0].ttftMs).toBeLessThan(100);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 }finally{clearTimeout(timer);await f.close();}
});


test.each(['strict', 'no-alternative', 'empty-empty', 'timeout-timeout', 'retry-error', 'retry-cancel'])(
 'undelivered active policy %s skips generation success and preserves terminal audit', async mode => {
 const f=await fixture({timeout:60,retryPolicy:mode==='strict'?'strict':'legacy',
  entry:store=>{if(mode==='timeout-timeout')store.requestEnteredAt=performance.now()-109500;},upstream:(wire,n)=>{
  if(mode==='retry-error' && n===2){wire.res.writeHead(503,{'content-type':'application/json'});wire.res.end(JSON.stringify({error:{message:'synthetic retry failed'}}));return;}
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(mode==='timeout-timeout'||(mode==='retry-cancel'&&n===2)){wire.res.write(frame({type:'response.created',response:{output:[]}}));return;}
  wire.res.end(frame(completed('',{input_tokens:2,output_tokens:0,total_tokens:2})));
 }});
 if(mode==='no-alternative')getCodexNoContentAlternative.mockRejectedValue(Object.assign(new Error('synthetic unavailable'),{status:503,code:'NO_ALTERNATIVE'}));
 const controller=new AbortController();
 try{
  const pending=post(f,'/v1/responses',source('/responses'),controller.signal);
  if(mode==='retry-cancel'){await until(()=>f.wires.length===2);controller.abort();await expect(pending).rejects.toThrow();}
  else{const response=await pending;expect(response.status).toBe(mode==='retry-error'||mode==='no-alternative'?503:504);await response.text();}
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(0);
  const terminal=mockHooks.find(([name])=>name==='onRequestCompleted')[1];
  expect(terminal).toMatchObject({model,fromProvider:'openaiResponses',toProvider:type,isStream:false});
  expect(terminal.requestId).toBeTruthy();expect(terminal.response.httpStatus).toBe(mode==='retry-cancel'?499:mode==='retry-error'||mode==='no-alternative'?503:504);
  expect(terminal.requestAttempts).toHaveLength(['strict','no-alternative'].includes(mode)?1:2);
  expect(terminal.requestAttempts[0]).toMatchObject({status:'error',noContentReason:mode==='timeout-timeout'?'timeout':'completed_empty'});
  expect(terminal.requestAttempts[0].attemptId).toBeTruthy();
  if(mode!=='timeout-timeout')expect(terminal.requestAttempts[0].usage).toMatchObject({total_tokens:2});
  expect(f.wires.length).toBeLessThanOrEqual(2);
 }finally{await f.close();}
});

test.each([false,true])('active policy success remains generated after send failure; retry=%s',async retry=>{
 const f=await fixture(retry?{}:{upstream:wire=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed()));}});
 f.manager.markProviderRequestSucceeded.mockImplementation(()=>{throw new Error('synthetic post-send failure');});
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(200);await response.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(1);
 }finally{await f.close();}
});


test.each(['content','tool'])('observed %s followed by failure retains previous generation semantics',async kind=>{
 const f=await fixture({upstream:wire=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.write(frame(kind==='content'?{type:'response.output_text.delta',item_id:'m',delta:'synthetic'}:{type:'response.output_item.added',item:{id:'t',type:'function_call',name:'synthetic',arguments:'{}'}}));
  wire.res.end(frame({type:'response.failed',response:{status:'failed',error:{code:'server_error',message:'synthetic failure'}}}));}});
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBeGreaterThanOrEqual(400);await response.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(1);expect(f.wires).toHaveLength(1);
 }finally{await f.close();}
});

const failureTransportCases = ['/v1/chat/completions','/v1/responses'].flatMap(path =>
 ['single','mirror'].flatMap(shape => [false,true].map(eof => [path,shape,eof])));
test.each(failureTransportCases)('HTTP %s overload %s EOF=%s requires complete transport before replay',async(path,shape,eof)=>{
 const f=await fixture({timeout:100,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload();
  const frames=[{type:'error',sequence_number:2,error:failed.response.error},...(shape==='mirror'?[failed]:[])].map(frame).join('');
  if(eof)wire.res.end(frames);
  else wire.res.write(frames); // No EOF: observer must abort the live transport.
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 const rpm=f.adapters.map(a=>jest.spyOn(a.codexApiService,'consumeProviderRpm').mockResolvedValue(undefined));
 const started=performance.now();
 try{
  const response=await post(f,path,source(path));const body=await response.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(eof?['a','b']:['a']);
  expect(f.wires.every(w=>w.body.model===model)).toBe(true);
  expect(response.status).toBe(eof?200:503);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(eof?1:0);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
  expect(rpm[0]).toHaveBeenCalledTimes(1);expect(rpm[1]).toHaveBeenCalledTimes(eof?1:0);
  const attempts=f.stores[0].requestAudit.attempts;
  expect(attempts.map(a=>a.status)).toEqual(eof?['error','success']:['error']);
  expect(attempts[0]).toMatchObject({noContentReason:null,replayDisabled:false,noContentReplaySafety:'pre_output_overload',httpStatus:503,errorCode:'server_is_overloaded',errorType:'service_unavailable_error',errorMessage:'synthetic overload'});
  expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(eof?1:0);
  expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(eof?1:0);
  if(!eof){
   expect(performance.now()-started).toBeGreaterThanOrEqual(90);
   expect(JSON.parse(body).error).toMatchObject({type:'server_error',code:'server_error'});
   expect(body).toContain('[上游 Codex] 服务当前繁忙');expect(body).toContain('请稍后重试');expect(body).not.toContain('synthetic overload');
   expect(f.wires[0].res.writableEnded).toBe(false);
   await until(()=>f.events.includes('upstream-close:a'));
   expect(f.manager.markProviderRequestSucceeded).not.toHaveBeenCalled();
  }
 }finally{await f.close();}
});

test.each(['single','mirror'].flatMap(shape=>['strict','disabled'].map(mode=>[shape,mode])))(
 'HTTP timed-out overload %s preserves %s boundaries without a same-account replay',async(shape,mode)=>{
 const f=await fixture({timeout:100,retryPolicy:mode==='strict'?'strict':'legacy',upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload();wire.res.write(frame({type:'error',sequence_number:2,error:failed.response.error})+(shape==='mirror'?frame(failed):''));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:mode==='disabled'?0:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const response=await post(f,'/v1/responses',source('/responses'));const body=await response.text();
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  expect(response.status).toBe(503);expect(JSON.parse(body).error).toMatchObject({code:'server_error',type:'server_error'});
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({httpStatus:503,errorCode:'server_is_overloaded',errorType:'service_unavailable_error',errorMessage:'synthetic overload'});
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error']);
 }finally{await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'])('HTTP %s no incoming body bytes still permits the ordinary no-content retry',async path=>{
 const f=await fixture({timeout:100,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n===1){wire.res.flushHeaders();return;}
  wire.res.end(frame(completed()));
 }});
 try{
  const response=await post(f,path,source(path));expect(response.status).toBe(200);await response.text();
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',noContentReason:'timeout',replayDisabled:false,noContentReplaySafety:'no_output'});
 }finally{await f.close();}
});


test.each(['cr-only','reset'])('transport boundary %s preserves the first failure and refuses replay',async kind=>{
 const timers=[];
 const f=await fixture({timeout:210,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const first=frame({type:'error',sequence_number:2,error:overload().response.error});
  if(kind==='cr-only')wire.res.write(first.replaceAll('\n','\r'));
  else{wire.res.write(first);timers.push(setTimeout(()=>wire.res.destroy(),45));}
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const response=await post(f,'/v1/responses',source('/responses'));const body=await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  expect(response.status).toBe(503);expect(JSON.parse(body).error).toMatchObject({code:'server_error',type:'server_error'});
  expect(body).toContain('[上游 Codex] 服务当前繁忙');expect(body).toContain('请稍后重试');expect(body).not.toContain('synthetic overload');
  expect(f.stores[0].requestAudit.attempts).toHaveLength(1);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',httpStatus:503,errorCode:'server_is_overloaded',errorType:'service_unavailable_error',errorMessage:'synthetic overload',noContentReason:null});
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 }finally{timers.forEach(clearTimeout);await f.close();}
});

test.each(['legacy','strict'])('interrupted non-overload terminal scope %s',async mode=>{
 const timers=[];
 const f=await fixture({timeout:210,retryPolicy:mode,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  wire.res.write(frame({type:'error',sequence_number:2,error:{code:'insufficient_quota',type:'insufficient_quota',message:'synthetic quota'}}));
  timers.push(setTimeout(()=>wire.res.destroy(),45));
 }});
 try{
  const response=await post(f,'/v1/responses',source('/responses'));await response.text();
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  expect(response.status).toBe(429);
 }finally{timers.forEach(clearTimeout);await f.close();}
});


const transportCases=[
 ['/v1/chat/completions','legacy','cr','reset','mirror'],
 ['/v1/responses','legacy','lf','reset','single'],
 ['/v1/chat/completions','strict','split-crlf','reset','mirror'],
 ['/v1/responses','strict','cr','timeout','failed'],
 ['/v1/chat/completions','legacy','split-crlf','timeout','mirror'],
 ['/v1/responses','legacy','cr','eof','mirror'],
 ['/v1/chat/completions','strict','split-crlf','eof','failed'],
 ['/v1/responses','disabled','split-crlf','reset','mirror']
];
test.each(transportCases)('transport matrix %s %s %s %s %s retains audit, leases and known usage',async(path,mode,eol,stop,shape)=>{
 const timers=[];
 const f=await fixture({timeout:170,retryPolicy:mode==='strict'?'strict':'legacy',upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload();failed.response.usage={input_tokens:7,output_tokens:0,total_tokens:7};
  const first={type:'error',sequence_number:2,error:failed.response.error};
  const records=shape==='single'?[first]:shape==='failed'?[failed]:[first,failed];
  const bytes=records.map(frame).join('').replaceAll('\n',eol==='cr'?'\r':eol==='lf'?'\n':'\r\n');
  const finish=()=>{if(stop==='eof')wire.res.end();else if(stop==='reset')timers.push(setTimeout(()=>wire.res.destroy(),30));};
  if(eol==='split-crlf'){
   const cut=bytes.indexOf('\r')+1;wire.res.write(bytes.slice(0,cut));
   timers.push(setTimeout(()=>{wire.res.write(bytes.slice(cut));finish();},5));
  }else{wire.res.write(bytes);finish();}
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:mode==='disabled'?0:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 const rpm=f.adapters.map(a=>jest.spyOn(a.codexApiService,'consumeProviderRpm').mockResolvedValue(undefined));
 try{
  const response=await post(f,path,source(path));const body=await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted')&&f.keyRelease.mock.calls.length===1);
  const complete=stop==='eof',strict=mode==='strict';
  expect(f.wires.map(w=>w.account)).toEqual(complete?['a',strict?'a':'b']:['a']);
  expect(response.status).toBe(complete?200:503);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(complete&&!strict?1:0);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
  expect(f.release.mock.calls.map(c=>c[0])).toEqual(complete&&!strict?['a','b']:['a']);
  expect(f.keyRelease).toHaveBeenCalledTimes(1);
  expect(rpm[0]).toHaveBeenCalledTimes(complete&&strict?2:1);expect(rpm[1]).toHaveBeenCalledTimes(complete&&!strict?1:0);
  const ctx=mockHooks.find(([n])=>n==='onRequestCompleted')[1];
  const {buildRequestAuditEvent}=await import('../src/plugins/request-audit/audit-event.js');
  const event=buildRequestAuditEvent(ctx);
  expect(event.attempts[0]).toMatchObject({status:'error',httpStatus:503,errorCode:'server_is_overloaded',errorType:'service_unavailable_error',errorMessage:'synthetic overload',noContentReason:null,replayDisabled:false,noContentReplaySafety:'pre_output_overload'});
  expect(event.attempts.map(a=>a.status)).toEqual(complete?['error','success']:['error']);
  expect(mockHooks.filter(([n])=>n==='onContentGenerated')).toHaveLength(complete?1:0);
  expect(mockHooks.filter(([n])=>n==='onUnaryResponse')).toHaveLength(complete?1:0);
  if(!complete){
   expect(body).not.toContain('synthetic overload');expect(body).not.toContain('server_is_overloaded');expect(body).not.toContain('已自动重试');
   const chunks=mockHooks.filter(([n])=>n==='onStreamChunk');expect(chunks).toHaveLength(shape==='single'?0:1);
   if(chunks.length)expect(chunks[0][1]).toMatchObject({nativeChunk:{usage:{input_tokens:7,output_tokens:0,total_tokens:7}},usageAttempt:{status:'error',usageKnown:true}});
   const release=jest.fn().mockResolvedValue({status:'released'}),settle=jest.fn();
   mockCoordinationManager={coordination:{releasePotluckDailyQuota:release,settlePotluckDailyQuota:settle}};
   const potluck=(await import('../src/plugins/api-potluck/index.js')).default;
   for(const [,args] of chunks)await potluck.hooks.onStreamChunk(args);
   expect(potluck.getRuntimeMetrics().pendingUsage).toBe(chunks.length);
   await potluck.hooks.onRequestCompleted({...ctx,potluckQuotaReservationId:'synthetic-interrupted-reservation'});
   expect(potluck.getRuntimeMetrics().pendingUsage).toBe(0);
   expect(release.mock.calls).toEqual([['synthetic-interrupted-reservation']]);expect(settle).not.toHaveBeenCalled();
  }
 }finally{timers.forEach(clearTimeout);await f.close();}
});

test.each(['legacy','strict'].flatMap(mode=>[[mode,false,'reset'],[mode,true,'eof'],[mode,false,'timeout']]))(
 'quota transport %s EOF=%s stop=%s preserves classification and complete-response recovery',async(mode,eof,stop)=>{
 const timers=[];
 const f=await fixture({timeout:150,retryPolicy:mode,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const failed=overload();failed.response.error={code:'insufficient_quota',type:'insufficient_quota',message:'synthetic quota',resets_in_seconds:3601};
  failed.response.usage={input_tokens:7,output_tokens:0,total_tokens:7};
  wire.res.write(frame(failed));if(eof)wire.res.end();else if(stop==='reset')timers.push(setTimeout(()=>wire.res.destroy(),35));
 }});
 try{
  const response=await post(f,'/v1/responses',source('/responses'));await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(eof?['a','b']:['a']);expect(response.status).toBe(eof?200:429);
  const first=f.stores[0].requestAudit.attempts[0];expect(first).toMatchObject({status:'error',httpStatus:429,errorCode:'insufficient_quota',errorType:'insufficient_quota',errorMessage:'synthetic quota',noContentReason:null,replayDisabled:false,usage:{input_tokens:7,output_tokens:0,total_tokens:7}});
  expect(f.manager.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
  expect(f.manager.markCodexQuotaBucketUnhealthy).toHaveBeenCalledWith(type,{uuid:'a'},'general','Codex quota exhausted until upstream reset',expect.any(Date));
  expect(f.manager.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()).toBeGreaterThan(Date.now()+3600000);
  if(!eof){expect(getCodexNoContentAlternative).not.toHaveBeenCalled();expect(mockHooks.filter(([n])=>n==='onContentGenerated')).toHaveLength(0);}
 }finally{timers.forEach(clearTimeout);await f.close();}
});

const partialCases=[['text','timeout','legacy'],['tool','reset','legacy'],['prefix','timeout','strict'],['utf8','reset','strict']];
test.each(partialCases)('partial unframed %s %s %s is not zero-byte replay evidence',async(kind,stop,mode)=>{
 const timers=[];const path=mode==='strict'?'/v1/chat/completions':'/v1/responses';
 const f=await fixture({timeout:100,retryPolicy:mode,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return wire.res.end(frame(completed()));
  const payload=kind==='text'?frame({type:'response.output_text.delta',item_id:'m',delta:'synthetic'}).trimEnd():kind==='tool'?'data: {"type":"response.output_item.added","item":{"type":"function_call"':kind==='prefix'?'data: {"type":"respon':Buffer.from([0xe4]);
  wire.res.write(payload);if(stop==='reset')timers.push(setTimeout(()=>wire.res.destroy(),35));
 }});
 try{
  const response=await post(f,path,source(path));await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(response.status).toBeGreaterThanOrEqual(400);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  const ctx=mockHooks.find(([n])=>n==='onRequestCompleted')[1];const {buildRequestAuditEvent}=await import('../src/plugins/request-audit/audit-event.js');
  const event=buildRequestAuditEvent(ctx);expect(event.attempts).toHaveLength(1);
  expect(event.attempts[0]).toMatchObject({status:'error',noContentReplaySafety:'incomplete_line',replayDisabled:false,noContentReason:stop==='timeout'?'timeout':null});
  expect(event.attempts[0].usage).toBeUndefined();
  expect(mockHooks.filter(([n])=>['onContentGenerated','onUnaryResponse','onStreamChunk'].includes(n))).toHaveLength(0);
 }finally{timers.forEach(clearTimeout);await f.close();}
});

test.each(['unknown','text','tool','veto'])('interrupted overload retains the prior %s replay boundary',async kind=>{
 const timers=[];
 const f=await fixture({timeout:150,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});if(n>1)return wire.res.end(frame(completed()));
  const failed=overload();const extra=kind==='unknown'?{type:'future_event'}:kind==='text'?{type:'response.output_text.delta',item_id:'m',delta:'synthetic'}:kind==='tool'?{type:'response.output_item.added',item:{id:'t',type:'function_call',name:'synthetic',arguments:'{}'}}:null;
  if(kind==='veto')failed.response.error.headers['x-retry-metadata']='NO_MORE_RETRY';
  wire.res.write((extra?frame(extra):'')+frame(failed));timers.push(setTimeout(()=>wire.res.destroy(),35));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const response=await post(f,'/v1/responses',source('/responses'));await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(response.status).toBe(503);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',errorCode:'server_is_overloaded',replayDisabled:kind!=='text'});
  expect(mockHooks.filter(([n])=>n==='onUnaryResponse')).toHaveLength(0);
  expect(mockHooks.filter(([n])=>n==='onContentGenerated')).toHaveLength(['text','tool'].includes(kind)?1:0);
 }finally{timers.forEach(clearTimeout);await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'])('cancel after a known failure on %s remains terminal and retains the failure audit',async path=>{
 const controller=new AbortController();
 const f=await fixture({timeout:500,upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});const failed=overload();failed.response.usage={input_tokens:7,output_tokens:0,total_tokens:7};wire.res.write(frame(failed));
 }});
 try{
  const pending=post(f,path,source(path),controller.signal).catch(e=>e);
  await until(()=>f.stores[0]?.requestAudit?.attempts?.[0]?.usage?.total_tokens===7);
  controller.abort();await pending;
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted')&&f.keyRelease.mock.calls.length===1);
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  const ctx=mockHooks.find(([n])=>n==='onRequestCompleted')[1];expect(ctx.response.httpStatus).toBe(499);
  expect(ctx.requestAttempts[0]).toMatchObject({status:'client_aborted',httpStatus:503,errorCode:'server_is_overloaded',errorType:'service_unavailable_error',usage:{input_tokens:7,output_tokens:0,total_tokens:7}});
  expect(f.release.mock.calls).toEqual([['a']]);expect(f.keyRelease).toHaveBeenCalledTimes(1);
  expect(mockHooks.filter(([n])=>['onContentGenerated','onUnaryResponse'].includes(n))).toHaveLength(0);
 }finally{await f.close();}
});


test.each(['completed','incomplete'].flatMap(status=>['','first '].map(prefix=>[status,prefix])))
 ('unary Chat preserves every text part for %s with prefix "%s"',async(status,prefix)=>{
 const f=await fixture({timeout:1000,upstream:({res})=>{
  const record=completed('second');
  record.type='response.'+status;
  record.response.status=status;
  if(status==='incomplete') record.response.incomplete_details={reason:'max_output_tokens'};
  const item=record.response.output[0];
  item.content.unshift({type:'output_text',text:prefix});
  record.response.output.push({...item,id:'m2',content:[{type:'output_text',text:' last'}]});
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(frame(record));
 }});
 try{
  const path='/v1/chat/completions';
  const response=await post(f,path,source(path));
  expect(response.status).toBe(200);
  const payload=await response.json();
  expect(payload.choices[0].message.content).toBe(prefix+'second last');
  expect(payload.choices[0].finish_reason).toBe(status==='completed'?'stop':'length');
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
 }finally{await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'].flatMap(path =>
 ['reset','max_output_tokens','content_filter','other_reason','completed','empty'].map(kind=>[path,kind])))
 ('unary text incomplete %s %s preserves delivery and failure semantics',async(path,kind)=>{
 let timer;
 const f=await fixture({timeout:250,upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  const record=completed(kind==='empty'?'':'synthetic-marker',kind==='empty'?{input_tokens:10,output_tokens:0,total_tokens:10}:undefined);
  if(kind!=='completed'){
   record.type='response.incomplete';record.response.status='incomplete';
   record.response.incomplete_details={reason:kind==='reset'||kind==='empty'?'max_output_tokens':kind};
  }
  res.write(frame(record));
  if(kind==='reset')timer=setTimeout(()=>res.destroy(),40);else res.end();
 }});
 try{
  const response=await post(f,path,source(path)),body=await response.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted')&&f.keyRelease.mock.calls.length===1);
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  const hooks=name=>mockHooks.filter(([n])=>n===name);
  const attempt=hooks('onRequestCompleted')[0][1].requestAttempts[0];
  expect(hooks('onRequestCompleted')).toHaveLength(1);expect(f.keyRelease).toHaveBeenCalledTimes(1);
  if(kind==='reset'||kind==='empty'){
   expect(response.status).toBe(kind==='reset'?500:400);expect(body).not.toBe('null');
   expect(attempt).toMatchObject({status:'error',errorCode:kind==='reset'?'ECONNRESET':'max_output_tokens'});
   if(kind==='empty') {
    expect(attempt.upstreamTerminal).toBe('truncated');
    expect(body).not.toContain('server_is_overloaded');
   }
   expect(hooks('onUnaryResponse')).toHaveLength(0);
   expect(hooks('onStreamChunk')).toHaveLength(1);
   expect(hooks('onStreamChunk')[0][1]).toMatchObject({usageAttempt:{status:'error',usageKnown:true},nativeChunk:{usage:{total_tokens:kind==='empty'?10:15}}});
  }else{
   expect(response.status).toBe(200);expect(body).toContain('synthetic-marker');
   const payload=JSON.parse(body);expect(attempt).toMatchObject({status:'success',httpStatus:200});
   expect(hooks('onUnaryResponse')).toHaveLength(1);expect(hooks('onStreamChunk')).toHaveLength(0);
   if(path.includes('/chat/')){
    expect(payload.choices[0].message.content).toBe('synthetic-marker');
    expect(payload.choices[0].finish_reason).toBe(kind==='completed'?'stop':kind==='max_output_tokens'?'length':kind==='content_filter'?'content_filter':null);
    expect(payload.usage).toMatchObject({prompt_tokens:10,completion_tokens:5,total_tokens:15});
   }else{
    expect(payload).toMatchObject({status:kind==='completed'?'completed':'incomplete',usage:{input_tokens:10,output_tokens:5,total_tokens:15}});
    expect(payload.output[0].content[0].text).toBe('synthetic-marker');
    if(kind!=='completed')expect(payload.incomplete_details).toEqual({reason:kind});
   }
  }
 }finally{clearTimeout(timer);await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>['reset','timeout'].map(stop=>[path,stop])))
 ('capacity overlap %s %s never claims an unperformed retry',async(path,stop)=>{
 let timer;
 const f=await fixture({timeout:120,upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  const failed=overload();failed.response.error.message='Selected model is at capacity';
  res.write(frame(failed));if(stop==='reset')timer=setTimeout(()=>res.destroy(),30);
 }});
 try{
  const response=await post(f,path,source(path)),body=await response.text();
  expect(response.status).toBe(503);expect(body).toContain('容量不足');expect(body).not.toContain('已自动重试');
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(mockHooks.find(([n])=>n==='onRequestCompleted')[1].requestAttempts[0]).toMatchObject({status:'error',errorCode:'server_is_overloaded'});
 }finally{clearTimeout(timer);await f.close();}
});

test.each([
 [{},null],
 [{customName:'named-b@example.invalid'},'named-b@example.invalid'],
 [{codexEmail:'b@example.invalid'},'b@example.invalid']
])('strict 502 after a quota switch meters only the selected account: %j',async(second,email)=>{
 const f=await fixture({timeout:1500,accounts:[{codexEmail:'a@example.invalid',customName:'a@example.invalid'},second],upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  if(n>1)return res.end(frame(completed('invalid JSON',{input_tokens:5,output_tokens:2,total_tokens:7})));
  const failed=overload();
  failed.response.error={code:'insufficient_quota',type:'insufficient_quota',message:'synthetic quota',resets_in_seconds:3601};
  failed.response.usage={input_tokens:3,output_tokens:0,total_tokens:3};
  res.end(frame(failed));
 }});
 try{
  const response=await post(f,'/v1/chat/completions',source('/chat/',{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}));
  expect(response.status).toBe(502);
  expect((await response.json()).error.code).toBe('invalid_structured_output');
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  expect(f.stores[0].requestAudit.attempts.map(a=>a.httpStatus)).toEqual([429,502]);
  const chunks=mockHooks.filter(([name])=>name==='onStreamChunk').map(([,args])=>args);
  expect(chunks.map(c=>extractUsage(c.nativeChunk).totalTokens)).toEqual([3,7]);
  const [a,b]=chunks.map(c=>c.usageAttempt);
  expect(a).toMatchObject({providerUuid:'a',accountIdentity:'canonical-a',accountEmail:'a@example.invalid'});
  expect(b).toMatchObject({providerUuid:'b',accountIdentity:'canonical-b',status:'error'});
  expect(getAccountKey(type,b.providerUuid,b.accountIdentity,b.accountEmail,b.providerName)).toBe(email ? type+':'+email : null);
  expect(b.accountEmail || null).toBe(second.codexEmail || null);
  expect(b.providerName || null).toBe(second.customName || null);
  expect(mockHooks.filter(([name])=>['onUnaryResponse','onContentGenerated'].includes(name))).toHaveLength(0);
 }finally{await f.close();}
});

test.each(['empty','reasoning','conflict','idle','reset'])('strict completed turn is never replayed: %s',async kind=>{
 let timer;
 const f=await fixture({timeout:1500,upstream:({res})=>{
  const event=completed('');
  if(kind==='reasoning')event.response.output=[{type:'reasoning',id:'r',summary:[]}];
  res.writeHead(200,{'content-type':'text/event-stream'});res.write(frame(event));
  if(kind==='idle')return;
  if(kind==='reset'){timer=setTimeout(()=>res.destroy(),35);return;}
  if(kind==='conflict')res.write(frame(completed('{"answer":true}')));
  res.end();
 }});
 try{
  const response=await post(f,'/v1/chat/completions',source('/chat/',{response_format:{type:'json_schema',json_schema:{name:'answer',strict:true,schema:{type:'object'}}}}));
  const result=await response.json();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  expect(f.wires[0].body.tools ?? []).toEqual([]);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(mockHooks.filter(([name])=>['onUnaryResponse','onContentGenerated'].includes(name))).toHaveLength(0);
  expect(f.stores[0].requestAudit.attempts).toHaveLength(1);
  if(kind==='reset'){expect(response.status).toBeGreaterThanOrEqual(500);return;}
  expect(response.status).toBe(502);
  expect(result.error.code).toBe('invalid_structured_output');
  const metering=mockHooks.filter(([name])=>name==='onStreamChunk');
  expect(metering).toHaveLength(1);
  expect(metering[0][1].usageAttempt).toMatchObject({status:'error',usageKnown:true,isStream:false});
  expect(extractUsage(metering[0][1].nativeChunk).totalTokens).toBe(15);
 }finally{clearTimeout(timer);await f.close();}
});

// The RESP boundary executes the release, then drops its reply. No external Redis,
// credentials, quota mutation or service is used; HTTP entry/adapter and both
// release layers are real. The before-execution variant proves possible overlap.
test.each(['disconnect-before','disconnect-after','no-owner','acknowledged','local-undefined'])(
 'Luna initial RPM release must settle before new admission (%s)', async mode=>{
 const commands=[],remoteLeases=new Set(['a']);
 const sockets=new Set();
 const peer=net.createServer(socket=>{
  sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
  let data=Buffer.alloc(0),handled=false;
  socket.on('data',chunk=>{
   data=Buffer.concat([data,chunk]);
   // This isolated client sends one EVALSHA command with the final leaseId a.
   if(handled||!data.toString().endsWith('$1\r\na\r\n'))return;
   handled=true;commands.push(data.toString().split('\r\n')[2]);
   if(mode!=='disconnect-before')remoteLeases.delete('a');
   if(mode.startsWith('disconnect-'))socket.destroy();else socket.end(mode==='no-owner'?':0\r\n':':1\r\n');
  });
 });
 await new Promise(r=>peer.listen(0,'127.0.0.1',r));
 const redis=new RedisRespClient({host:'127.0.0.1',port:peer.address().port,commandTimeoutMs:1000});
 const coordinator=new RedisLeaseCoordinator({redis,epoch:'offline-release-receipt'});
 const original={leaseId:'a',providerType:type,uuid:'a',model};
 coordinator.activeLeases.set('a',original);
 const renewal=setInterval(()=>{},10000);coordinator.renewTimers.set('a',renewal);
 const f=await fixture({timeout:1000,upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});wire.res.end(frame(completed()));
 }});
 let releasedValue,localReturnValue;
 try {
  const denied={allowed:false,limit:200,used:180,group:'luna',groupLimit:180,groupUsed:180,blockedGroup:'luna',retryAfterMs:1300};
  mockCoordinationManager={getCodexLocalRpmState:({uuid})=>uuid==='a'?denied:{allowed:true}};
  const release=f.manager.releaseAccountSlot;
  const localState={activeCount:1,queue:[]};
  f.release.mockImplementation(async id=>{
   f.events.push('release:'+id);
   if(id!=='a')return true;
   if(mode==='local-undefined')return true;
   return coordinator.release(id);
  });
  f.manager.releaseAccountSlot=async(t,id)=>{
   if(mode==='local-undefined'&&id==='a'){
    // Exercise the real local pool return contract while also cleaning the
    // fixture's synthetic scope record (which a real local Codex slot lacks).
    await release(t,id);
    const local={coordination:null,_findProvider:()=>({state:localState}),_notifyGeminiElasticWaiters:()=>{},
     _releaseLocalAccountSlot:ProviderPoolManager.prototype._releaseLocalAccountSlot};
    releasedValue=localReturnValue=ProviderPoolManager.prototype.releaseAccountSlot.call(local,t,id);
   }else releasedValue=await release(t,id);
   return releasedValue;
  };
  const path='/v1/responses',response=await post(f,path,source(path));
  const body=await response.json();
  await until(()=>f.keyRelease.mock.calls.length===1);
  const failed=mode.startsWith('disconnect-') || mode==='no-owner';
  expect(response.status).toBe(failed?503:200);
  if(failed){
   expect(body.error.code).toBe('COORDINATION_UNAVAILABLE');
   expect(releasedValue).toBe(false);
   expect(coordinator.uncertainReleases.get('a')).toBe(original);
   expect(coordinator.unresolvedWrites).toBe(mode==='no-owner'?0:1);
   await expect(coordinator.drainPending()).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
   expect(coordinator.activeLeases.has('a')).toBe(false);
   expect(coordinator.renewTimers.has('a')).toBe(false);
   expect(getCodexRpmAlternative).not.toHaveBeenCalled();
   expect(f.wires).toHaveLength(0);
   expect(f.release.mock.calls.map(([id])=>id)).toEqual(['a']);
  }else{
   expect(getCodexRpmAlternative).toHaveBeenCalledTimes(1);
   expect(f.wires.map(w=>w.account)).toEqual(['b']);
   expect(f.release.mock.calls.map(([id])=>id)).toEqual(['a','b']);
   if(mode==='local-undefined'){expect(localReturnValue).toBeUndefined();expect(localState.activeCount).toBe(0);}
  }
  expect(commands).toEqual(mode==='local-undefined'?[]:['EVALSHA']);
  expect(f.keyRelease).toHaveBeenCalledTimes(1);
  expect(f.stores[0].providerLeaseScope.leases.size).toBe(0);
 }finally{
  clearInterval(renewal);await f.close();await redis.close();
  for(const socket of sockets)socket.destroy();await new Promise(r=>peer.close(r));
 }
});

// An established coordinator does not reject a fresh acquire just because a
// previous release was unresolved. This is why the HTTP handoff must check it.
test('Luna release receipt loss does not itself close the coordinator admission gate',async()=>{
 const remote=new Set(['a']),ops=[];
 const redis={evalScript:async(name,_script,_keys,args)=>{
  ops.push(name);
  if(name==='release-provider-lease')throw Object.assign(new Error('synthetic connection lost'),{redisUnavailable:true});
  if(name==='provider-rpm')return JSON.stringify({allowed:true,limit:180,used:0,retryAfterMs:0});
  if(name==='acquire-provider-lease'){
   const candidate=JSON.parse(args[4])[0];remote.add(candidate.uuid);
   return JSON.stringify({leaseId:args[1],providerType:candidate.providerType,uuid:candidate.uuid});
  }
  throw new Error('unexpected isolated Redis operation '+name);
 }};
 const coordinator=new RedisLeaseCoordinator({redis,epoch:'offline-release-reachability'});
 coordinator.bootId='synthetic-established-boot';
 coordinator.activeLeases.set('a',{leaseId:'a',providerType:type,uuid:'a'});
 try{
  await expect(coordinator.release('a')).rejects.toMatchObject({code:'COORDINATION_UNAVAILABLE'});
  expect(coordinator.uncertainReleases.has('a')).toBe(true);
  expect(coordinator.unresolvedWrites).toBe(1);expect(coordinator.ready).toBe(true);
  const lease=await coordinator.acquire([{providerType:type,uuid:'b',concurrencyLimit:1,rpmLimit:180}],{requestedModel:model});
  expect(lease.uuid).toBe('b');expect([...remote]).toEqual(['a','b']);
  expect(ops).toEqual(['release-provider-lease','provider-rpm','acquire-provider-lease']);
 }finally{for(const timer of coordinator.renewTimers.values())clearInterval(timer);}
});
