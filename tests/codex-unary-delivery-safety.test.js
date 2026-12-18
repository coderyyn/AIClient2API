import http from 'node:http';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import requestContext from '../src/utils/context.js';
import { getProviderLeaseScope, registerProviderLease } from '../src/runtime/provider-lease-scope.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { mergeAttemptUsage, extractUsage } from '../src/utils/usage-normalizer.js';
import '../src/converters/register-converters.js';

const mockHooks=[];
let mockCoordinationManager=null;
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null,runWithContext:(_id,fn)=>fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/ui-modules/auth.js',()=>({checkAuth:async()=>true}));
jest.mock('../src/services/ui-manager.js',()=>({handleUIApiRequests:async()=>false,serveStaticFiles:async()=>false}));
jest.mock('../src/utils/grok-assets-proxy.js',()=>({handleGrokAssetsProxy:jest.fn()}));
jest.mock('../src/core/config-manager.js',()=>({CONFIG:{},PROMPT_LOG_FILENAME:null}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>mockCoordinationManager,getApiService:jest.fn(),getProviderStatus:jest.fn(),getApiServiceWithFallback:jest.fn(),getCodexNoContentAlternative:jest.fn()}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,configureAxiosProxy:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
jest.mock('../src/core/plugin-manager.js',()=>({getPluginManager:()=>({isPublicRoute:()=>false,isPluginStaticPath:()=>false,
 executeRoutes:async()=>false,executeAuth:async()=>({authorized:true}),executeMiddleware:async()=>({handled:false}),
 executeHook:async(name,args)=>{mockHooks.push([name,args]);}})}));

import { toolFreeEchoPair as syntheticEchoPair, echoVariants } from './codex-overload-echo-fixture.js';

const type='openai-codex-oauth',model='gpt-6-luna';
const frame=event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n';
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

async function fixture({timeout=60,retryPolicy='legacy',upstream,entry}={}) {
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
 for(const uuid of ['a','b']){
  const a=new CodexApiServiceAdapter({...config,uuid,identity:'fixed',retryPolicy,session:'off',timeContext:'native',CODEX_BASE_URL:`http://127.0.0.1:${upstreamServer.address().port}`});
  const s=a.codexApiService;s.isInitialized=true;s.accessToken='synthetic';s.accountId=uuid;s.isExpiryDateNear=()=>false;
  s._applySidecar=c=>{c.proxy=false;return c;};s.triggerBackgroundRefresh=jest.fn();adapters.push(a);
 }
 const release=jest.fn(async id=>{events.push('release:'+id);return true;});
 const keyRelease=jest.fn(async()=>{events.push('key-release');return true;});
 const select=async index=>{
  const store=requestContext.getStore();
  if(index===0){stores.push(store);store.potluckKeyConcurrencyLease={release:keyRelease};store.providerQueueDeadlineAt=Date.now()+40000;entry?.(store);}
  else {expect(store.potluckKeyConcurrencyLease).toBeDefined();expect(release).toHaveBeenCalledWith('a');}
  await registerProviderLease(getProviderLeaseScope(),{release},{leaseId:index?'b':'a',providerType:type,uuid:index?'b':'a'},model);
  return {service:adapters[index],uuid:index?'b':'a',actualProviderType:type,serviceConfig:{codexAccountKey:index?'canonical-b':'canonical-a'}};
 };
 getApiServiceWithFallback.mockImplementation(()=>select(0));
 getCodexNoContentAlternative.mockImplementation(async(_config,_model,options)=>{events.push('select-b');expect(options.providerType).toBe(type);return select(1);});
 const manager={releaseAccountSlot:async(t,id)=>{
  const {releaseProviderLease}=await import('../src/runtime/provider-lease-scope.js');return releaseProviderLease(t,id);
 },markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn(),markProviderUnhealthyImmediately:jest.fn(),markProviderUnhealthyWithRecoveryTime:jest.fn()};
 const server=http.createServer(createRequestHandler(config,manager));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {wires,events,stores,release,keyRelease,manager,adapters,config,url:`http://127.0.0.1:${server.address().port}`,
  close:async()=>{server.closeAllConnections();upstreamServer.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstreamServer.close(r))]);adapters.forEach(a=>a.codexApiService.stopCacheCleanup());}};
}
beforeEach(()=>{mockCoordinationManager=null;mockHooks.length=0;jest.clearAllMocks();});
async function post(f,path,body,signal){return fetch(f.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal});}
function source(path,extra={}){return {model,stream:false,metadata:{synthetic:'fixture'},...(path.includes('/chat/')?{messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]}:{input:'synthetic'}),...extra};}

import testLogger from '../src/utils/logger.js';
const paths=['/v1/chat/completions','/v1/responses'];
const metadataBlock=()=>({type:'response.metadata',sequence_number:3,response_id:'synthetic',metadata:{openai_chatgpt_moderation_metadata:{prompt:{omnimod:{protection_type:'omnimod',outputs:[{is_blocked:true,results:[{category_flags:{violence:true}}]}]}}}}});
test.each(paths.flatMap(path=>['legacy','strict'].flatMap(mode=>['http-empty','meta-empty','http-timeout','http-overload','http-quota','blocked-empty','unknown-active-empty','legacy-blocked','text-veto','tool-failure'].map(kind=>[path,mode,kind]))))
 ('unary safety %s %s %s separates retry from delivered output',async(path,mode,kind)=>{
 let watchdog,watchdogFired=false;
 const f=await fixture({timeout:100,retryPolicy:mode,upstream:({res},n)=>{
  const head={'content-type':'text/event-stream',...(kind.startsWith('http-')||kind==='text-veto'?{'X-Should-Retry':['false','false']}:{})};
  res.writeHead(200,head);const e=syntheticEchoPair();
  const empty=completed('',{input_tokens:7,output_tokens:0,total_tokens:7});empty.response.id='synthetic';empty.sequence_number=4;
  if(n>1)return res.end(frame(completed('unexpected-retry')));
  if(kind==='text-veto')return res.end(frame(completed('visible')));
  if(kind==='http-empty')return res.end(frame(empty));
  if(kind==='meta-empty')return res.end(frame({type:'response.metadata',metadata:{headers:{'X-Should-Retry':'false'}}})+frame(empty));
  if(kind==='http-timeout'){res.write(e.slice(0,2).map(frame).join(''));watchdog=setTimeout(()=>{watchdogFired=true;res.destroy();},700);return;}
  if(kind==='http-overload')return res.end(e.map(frame).join(''));
  if(kind==='http-quota'){empty.type='response.failed';empty.response.status='failed';empty.response.error={code:'insufficient_quota',type:'insufficient_quota',message:'synthetic quota',resets_in_seconds:3601};return res.end(frame(empty));}
  if(kind==='blocked-empty')return res.end([...e.slice(0,2),metadataBlock(),empty].map(frame).join(''));
  if(kind==='unknown-active-empty'){e[0].response.future=null;return res.end([e[0],empty].map(frame).join(''));}
  const last=overload();last.sequence_number=5;
  if(kind==='tool-failure')return res.end(frame({type:'response.output_item.added',item:{id:'t',type:'function_call',name:'synthetic',arguments:'{}'}})+frame(last));
  res.end([metadataBlock(),{type:'error',sequence_number:4,error:last.response.error},last].map(frame).join(''));
 }});
 f.manager.markCodexQuotaBucketUnhealthy=jest.fn();
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 const started=performance.now();
 try{
  const r=await post(f,path,source(path)),body=await r.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted')&&f.keyRelease.mock.calls.length===1);
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(f.keyRelease).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(1);
  const hooks=name=>mockHooks.filter(([n])=>n===name),ctx=hooks('onRequestCompleted')[0][1];
  expect(hooks('onRequestCompleted')).toHaveLength(1);
  if(kind==='text-veto'){
   expect(r.status).toBe(200);expect(body).toContain('visible');expect(hooks('onUnaryResponse')).toHaveLength(1);expect(hooks('onContentGenerated')).toHaveLength(1);expect(ctx.requestAttempts[0].status).toBe('success');
  }else{
   expect(r.status).toBe(kind==='http-quota'?429:['http-overload','legacy-blocked','tool-failure'].includes(kind)?503:504);
   expect(body).not.toBe('null');expect(ctx.requestAttempts).toHaveLength(1);expect(ctx.requestAttempts[0].status).toBe('error');
   expect(hooks('onUnaryResponse')).toHaveLength(0);expect(hooks('onContentGenerated')).toHaveLength(kind==='tool-failure'?1:0);
   if(['http-empty','meta-empty','http-quota','blocked-empty','unknown-active-empty'].includes(kind)){
    expect(hooks('onStreamChunk')).toHaveLength(1);expect(hooks('onStreamChunk')[0][1]).toMatchObject({usageAttempt:{status:'error',usageKnown:true},nativeChunk:{usage:{total_tokens:7}}});
   }
   if(kind==='http-timeout'){expect(watchdogFired).toBe(false);expect(performance.now()-started).toBeGreaterThanOrEqual(90);expect(performance.now()-started).toBeLessThan(600);}
   if(kind==='http-quota')expect(f.manager.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
   if(kind!=='tool-failure'){
    const release=jest.fn().mockResolvedValue({status:'released'}),settle=jest.fn();
    mockCoordinationManager={coordination:{releasePotluckDailyQuota:release,settlePotluckDailyQuota:settle}};
    const potluck=(await import('../src/plugins/api-potluck/index.js')).default;
    for(const [,args] of hooks('onStreamChunk'))await potluck.hooks.onStreamChunk(args);
    await potluck.hooks.onRequestCompleted({...ctx,potluckQuotaReservationId:'synthetic-veto-reservation'});
    expect(potluck.getRuntimeMetrics().pendingUsage).toBe(0);expect(release.mock.calls).toEqual([['synthetic-veto-reservation']]);expect(settle).not.toHaveBeenCalled();
   }
  }
 }finally{clearTimeout(watchdog);await f.close();}
});


test.each(paths.flatMap(path=>['legacy','strict'].flatMap(mode=>
 ['tool','tool-usage','visible','unknown','first-error','later-usage','veto','malformed'].map(kind=>[path,mode,kind]))))
 ('non2xx SSE %s %s %s never grants replay or echoes the error body',async(path,mode,kind)=>{
 const marker='synthetic-private-upstream-message';
 const f=await fixture({timeout:1000,retryPolicy:mode,upstream:({res},n)=>{
  if(n>1){res.writeHead(200,{'content-type':'text/event-stream'});return res.end(frame(completed()));}
  res.writeHead(503,{'content-type':'text/event-stream; charset=utf-8',...(kind==='veto'?{'X-Should-Retry':'false'}:{})});
  const events=syntheticEchoPair();
  const failed=events.at(-1).response;
  events.at(-2).error.message=failed.error.message=marker;
  failed.usage={input_tokens:7,output_tokens:0,total_tokens:7};
  if(kind==='tool') failed.output=[{type:'web_search_call',status:'completed'}];
  if(kind==='tool-usage') for(const item of events) if(item.response) item.response.tool_usage.web_search.num_requests=1;
  if(kind==='visible') failed.output=completed('visible').response.output;
  if(kind==='unknown') events.unshift({type:'future.unknown',executed:true});
  if(kind==='first-error') events.unshift({type:'error',code:'invalid_api_key',message:marker});
  if(kind==='later-usage') events.push({type:'future.unknown',response:{usage:{total_tokens:0}}});
  if(kind==='malformed') return res.end('data: {'+marker+'\r\n\r\n');
  res.end(events.map(frame).join(''));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const r=await post(f,path,source(path));const body=await r.text();
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a']);expect(r.status).toBe(503);
  expect(body).not.toContain(marker);
  const hooks=name=>mockHooks.filter(([n])=>n===name);
  const attempts=hooks('onRequestCompleted')[0][1].requestAttempts;
  expect(attempts).toHaveLength(1);expect(attempts[0].status).toBe('error');
  expect(hooks('onContentGenerated')).toHaveLength(0);expect(hooks('onUnaryResponse')).toHaveLength(0);
  if(kind==='first-error') expect(attempts[0].errorCode).toBe('invalid_api_key');
  else if(kind!=='malformed'){
   expect(attempts[0]).toMatchObject({errorCode:'server_is_overloaded',usage:{total_tokens:7}});
   expect(hooks('onStreamChunk')).toHaveLength(1);
   expect(hooks('onStreamChunk')[0][1].nativeChunk.usage.total_tokens).toBe(7);
  }
 }finally{await f.close();}
});

test.each(paths.flatMap(path=>['legacy','strict'].flatMap(mode=>[401,429,503].flatMap(status=>['body-false','body-no-more','body-comma','http-false'].map(kind=>[path,mode,status,kind])))))
 ('non2xx SSE safety %s %s %s %s preserves original failure and known usage',async(path,mode,status,kind)=>{
 const f=await fixture({timeout:200,retryPolicy:mode,upstream:({res},n)=>{
  if(n>1){res.writeHead(200,{'content-type':'text/event-stream'});return res.end(frame(completed('unexpected-retry')));}
  res.writeHead(status,{'content-type':'text/event-stream',...(kind==='http-false'?{'X-Should-Retry':['false','false']}:{})});
  const error={code:status===429?'insufficient_quota':status===503?'server_is_overloaded':'invalid_api_key',type:status===429?'insufficient_quota':status===503?'service_unavailable_error':'authentication_error',message:kind==='body-no-more'?'synthetic NO_MORE_RETRY':'synthetic failure',resets_in_seconds:3601,
   headers:kind==='body-false'?{'x-should-retry':'false'}:kind==='body-comma'?{'X-Should-Retry':'true, FALSE, true'}:{}};
  const record={type:'response.failed',response:{status:'failed',error,usage:{input_tokens:7,output_tokens:0,total_tokens:7}}};
  // Multi-line SSE data with CRLF, plus a non-output metadata frame.
  res.end('event: response.metadata\r\ndata: {"type":"response.metadata","metadata":{}}\r\n\r\n'
   +'event: response.failed\r\ndata: {"type":"response.failed",\r\ndata: "response":'+JSON.stringify(record.response)+'}\r\n\r\n');
 }});
 f.manager.markCodexQuotaBucketUnhealthy=jest.fn();
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const r=await post(f,path,source(path));await r.text();expect(r.status).toBe(status);expect(f.wires.map(w=>w.account)).toEqual(['a']);
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted')&&f.keyRelease.mock.calls.length===1);
  const hooks=name=>mockHooks.filter(([n])=>n===name),ctx=hooks('onRequestCompleted')[0][1];
  expect(ctx.requestAttempts).toHaveLength(1);expect(ctx.requestAttempts[0]).toMatchObject({status:'error',httpStatus:status,errorCode:status===429?'insufficient_quota':status===503?'server_is_overloaded':'invalid_api_key',usage:{total_tokens:7}});
  expect(hooks('onContentGenerated')).toHaveLength(0);expect(hooks('onUnaryResponse')).toHaveLength(0);
  expect(hooks('onStreamChunk')).toHaveLength(1);expect(hooks('onStreamChunk')[0][1]).toMatchObject({nativeChunk:{usage:{total_tokens:7}},usageAttempt:{status:'error',usageKnown:true}});
  expect(f.keyRelease).toHaveBeenCalledTimes(1);expect(f.release).toHaveBeenCalledTimes(1);
  if(status===429)expect(f.manager.markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
 }finally{await f.close();}
});

test.each(paths.flatMap(path=>['lf','cr','crlf'].flatMap(eol=>['incomplete','overload','malformed'].map(kind=>[path,eol,kind]))))
 ('unary privacy %s %s %s never logs upstream canary',async(path,eol,kind)=>{
 const marker='synthetic-private-canary',sep=eol==='lf'?'\n':eol==='cr'?'\r':'\r\n';
 const f=await fixture({timeout:100,upstream:({res})=>{
  res.writeHead(200,{'content-type':'text/event-stream'});
  let payload;
  if(kind==='overload'){
   const rec=overload();rec.response.error.message=marker;payload=frame(rec);
  }else if(kind==='incomplete'){
   const rec=completed('',{input_tokens:7,output_tokens:0,total_tokens:7});rec.type='response.incomplete';rec.response.status='incomplete';rec.response.instructions=marker;rec.response.incomplete_details={reason:'max_output_tokens'};payload=frame(rec);
  }else payload='data: {"synthetic":"'+marker+'",broken}\n\n';
  res.end(payload.replaceAll('\n',sep));
 }});
 try{
  const r=await post(f,path,source(path));const body=await r.text();expect(r.status).toBeGreaterThanOrEqual(400);expect(body).not.toContain(marker);
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  // Also exercise the parser outside observer eligibility, including its missing-completion branch.
  try{f.adapters[0].codexApiService.parseNonStreamResponse('data: {"synthetic":"'+marker+'",broken}'+sep+sep);}catch{}
  for(const level of ['error','debug','warn','info'])expect(JSON.stringify(testLogger[level].mock.calls)).not.toContain(marker);
  if(kind==='overload')expect(mockHooks.find(([n])=>n==='onRequestCompleted')[1].requestAttempts[0].errorMessage).toBe(marker);
 }finally{await f.close();}
});
