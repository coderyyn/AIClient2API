import http from 'node:http';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import requestContext from '../src/utils/context.js';
import { getProviderLeaseScope, registerProviderLease } from '../src/runtime/provider-lease-scope.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { mergeAttemptUsage, extractUsage } from '../src/utils/usage-normalizer.js';
import '../src/converters/register-converters.js';

const mockHooks=[];
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null,runWithContext:(_id,fn)=>fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/ui-modules/auth.js',()=>({checkAuth:async()=>true}));
jest.mock('../src/services/ui-manager.js',()=>({handleUIApiRequests:async()=>false,serveStaticFiles:async()=>false}));
jest.mock('../src/utils/grok-assets-proxy.js',()=>({handleGrokAssetsProxy:jest.fn()}));
jest.mock('../src/core/config-manager.js',()=>({CONFIG:{},PROMPT_LOG_FILENAME:null}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>null,getApiService:jest.fn(),getProviderStatus:jest.fn(),getApiServiceWithFallback:jest.fn(),getCodexNoContentAlternative:jest.fn()}));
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
beforeEach(()=>{mockHooks.length=0;jest.clearAllMocks();});
async function post(f,path,body,signal){return fetch(f.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal});}
function source(path,extra={}){return {model,stream:false,metadata:{synthetic:'fixture'},...(path.includes('/chat/')?{messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]}:{input:'synthetic'}),...extra};}

test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>[0,1,2].map(group=>[path,group])))('known echo pair restores only eligible HTTP %s group %s',async(path,group)=>{
 const f=await fixture({timeout:1000,upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.end(n===1?syntheticEchoPair(group).map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path));await res.text();
  if(process.env.CODEX_ECHO_BASELINE_CONTROL==='1'){
   expect(res.status).toBe(503);expect(f.wires.map(w=>w.account)).toEqual(['a']);return;
  }
  expect(res.status).toBe(200);
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
  expect(f.wires.map(w=>w.body.model)).toEqual([model,model]);
  expect(f.wires.map(w=>w.body.tools ?? [])).toEqual([[],[]]);
  expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error','success']);
 } finally {await f.close();}
});

// Same HTTP harness and actual adapters; no upstream network is used.
test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>echoVariants.map(([name,mutate])=>[path,name,mutate])))('echo HTTP %s boundary %s remains a single send',async(path,name,mutate)=>{
 const f=await fixture({timeout:1000,upstream:wire=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream',...(name==='http-veto'?{'X-Should-Retry':'false'}:{})});
  wire.res.end(mutate(syntheticEchoPair()).map(frame).join(''));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path));await res.text();
  expect(res.status).toBe(503);expect(f.wires).toHaveLength(1);
  expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error']);
 } finally {await f.close();}
});

test.each(['strict','disabled','second-fails'])('echo policy boundary %s preserves actual send limit',async kind=>{
 const f=await fixture({timeout:1000,retryPolicy:kind==='strict'?'strict':'legacy',upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.end((n===1||kind==='second-fails')?syntheticEchoPair().map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:kind==='disabled'?0:1,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,'/v1/responses',source('/responses'));await res.text();
  if(kind==='second-fails'){
   expect(res.status).toBe(503);expect(f.wires.map(w=>w.account)).toEqual(['a','b']);
   expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error','error']);
  }else if(kind==='disabled'){expect(res.status).toBe(503);expect(f.wires.map(w=>w.account)).toEqual(['a']);}
  else {expect(f.wires.every(w=>w.account==='a')).toBe(true);expect(f.wires.length).toBeLessThanOrEqual(2);}
  expect(f.wires.every(w=>w.body.model===model)).toBe(true);
  if(kind!=='second-fails')expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 } finally {await f.close();}
});


const passingModeration=()=>({openai_chatgpt_moderation_metadata:{prompt:{omnimod:{protection_type:'omnimod',outputs:[{results:[{category_flags:{violence:false,'sexual/minors':false}}],is_blocked:false}]}}}});
const officialMetadata=kind=>{
 const value=kind==='rate'?{type:'codex.rate_limits',plan_type:'plus',rate_limits:{allowed:true,limit_reached:false,primary:{used_percent:1,window_minutes:300,reset_at:1700000000},secondary:null},credits:{has_credits:false,unlimited:false,balance:'0'},metered_limit_name:'codex'}
 :kind==='headers'?{type:'codex.response.metadata',response_id:'synthetic',headers:{'openai-model':model,'x-models-etag':'synthetic'},safety_buffering:false}
 :{type:'response.metadata',response_id:'synthetic',metadata:kind==='empty'?{}:passingModeration(),safety_buffering:false};
 if(kind==='blocked')value.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].is_blocked=true;
 if(kind==='flagged')value.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].results[0].category_flags.violence=true;
 if(kind==='unknown-layer')value.metadata.openai_chatgpt_moderation_metadata.other={is_blocked:false};
 if(kind==='unknown-payload')value.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.action='synthetic';
 if(kind==='no-more')value.metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0].results[0].category_flags.NO_MORE_RETRY=false;
 return value;
};
const metadataPair=kind=>{
 const e=syntheticEchoPair();e[2]=officialMetadata(kind);if(kind==='rate-moderation'||kind==='rate-blocked')e.splice(2,1,officialMetadata('rate'),officialMetadata(kind==='rate-blocked'?'blocked':'moderation'));if(kind==='no-more-error'){e[3].error.message='synthetic NO_MORE_RETRY';e[4].response.error.message='synthetic NO_MORE_RETRY';}return e.map((event,i)=>({...event,sequence_number:i+1}));
};
test.each(['/v1/chat/completions','/v1/responses'].flatMap(path =>
 ['one-code','compact','flagged','blocked','mixed','too-many','veto','duplicate-header'].map(kind=>[path,kind])))
 ('compact flags and combined retry headers %s %s',async(path,kind)=>{
 const events=metadataPair('moderation');
 const result=events[2].metadata.openai_chatgpt_moderation_metadata.prompt.omnimod.outputs[0];
 const codes=[...Array.from({length:39},(_,i)=>'A'+(i+1)), 'S3+', 'IMG-SH', 'TXT-C3'];
 const flags=Object.fromEntries(codes.map(code=>[code,false]));
 if(kind==='flagged') flags['S3+']=true;
 if(kind==='blocked') result.is_blocked=true;
 if(kind==='mixed') flags.action=false;
 if(kind==='too-many') for(let i=0;i<23;i++) flags['B'+i]=false;
 if(kind!=='duplicate-header') result.results[0].category_flags=kind==='one-code'?{A1:false}:flags;
 const headers=kind==='veto'?{'X-Should-Retry':['true','FaLsE']}:kind==='duplicate-header'?{'X-Should-Retry':['false','false']}:{};
 const f=await fixture({timeout:1000,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream',...(n===1?headers:{})});
  res.end(n===1?events.map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const r=await post(f,path,source(path)); await r.text();
  const allowed=kind==='one-code'||kind==='compact';
  expect(f.wires.map(w=>w.account)).toEqual(allowed?['a','b']:['a']);
  expect(r.status).toBe(allowed?200:503);
 } finally {await f.close();}
});
test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>['empty','rate','headers','moderation','blocked','flagged','unknown-layer','unknown-payload','no-more','no-more-error','rate-moderation','rate-blocked'].map(kind=>[path,kind])))
 ('sequenced official metadata %s %s respects explicit safety evidence',async(path,kind)=>{
 const allowed=['empty','rate','headers','moderation','rate-moderation'].includes(kind);
 const f=await fixture({timeout:250,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(n===1?metadataPair(kind).map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const r=await post(f,path,source(path));await r.text();expect(r.status).toBe(allowed?200:503);
  expect(f.wires.map(w=>w.account)).toEqual(allowed?['a','b']:['a']);
 }finally{await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>['empty','timeout','text','quota','reset'].map(kind=>[path,kind])))
 ('extended active control %s %s preserves ordinary recovery',async(path,kind)=>{
 let timer;
 const f=await fixture({timeout:120,upstream:({res},n)=>{
  res.writeHead(200,{'content-type':'text/event-stream'});if(n>1)return res.end(frame(completed()));
  const active=syntheticEchoPair().slice(0,2);res.write(active.map(frame).join(''));
  if(kind==='timeout')return;
  if(kind==='reset'){timer=setTimeout(()=>res.destroy(),30);return;}
  const terminal=completed(kind==='text'?'synthetic-marker':'',kind==='text'?undefined:{input_tokens:0,output_tokens:0,total_tokens:0});
  terminal.response.id='synthetic';terminal.sequence_number=3;
  if(kind==='quota'){
   terminal.type='response.failed';terminal.response.status='failed';terminal.response.error={code:'insufficient_quota',type:'insufficient_quota',message:'synthetic quota',resets_in_seconds:3601};
  }
  res.end(frame(terminal));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const r=await post(f,path,source(path)),body=await r.text();
  expect(r.status).toBe(kind==='reset'?500:200);
  expect(f.wires.map(w=>w.account)).toEqual(['text','reset'].includes(kind)?['a']:['a','b']);
  if(kind==='text')expect(body).toContain('synthetic-marker');
 }finally{clearTimeout(timer);await f.close();}
});

test.each(['/v1/chat/completions','/v1/responses'].flatMap(path=>[401,429,503].flatMap(status=>['header-false','header-no-more','body-veto','interrupted'].map(kind=>[path,status,kind]))))
 ('non2xx veto %s %s %s closes both recovery paths without billing output',async(path,status,kind)=>{
 let timer;
 const f=await fixture({timeout:140,upstream:({res})=>{
  res.writeHead(status,{'content-type':'application/json',...(kind==='header-false'?{'X-Should-Retry':'false'}:kind==='header-no-more'?{'X-Retry-Metadata':'NO_MORE_RETRY'}:{})});
  const data={error:{code:status===429?'insufficient_quota':status===503?'server_is_overloaded':'invalid_api_key',type:status===503?'service_unavailable_error':'authentication_error',message:'synthetic',...(kind==='body-veto'?{headers:{'x-should-retry':false}}:{})}};
  res.write(JSON.stringify(data));if(kind==='interrupted')timer=setTimeout(()=>res.destroy(),30);else res.end();
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:2,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try{
  const r=await post(f,path,source(path));await r.text();expect(r.status).toBe(status);
  expect(f.wires.map(w=>w.account)).toEqual(['a']);
  await until(()=>mockHooks.some(([n])=>n==='onRequestCompleted'));
  expect(f.stores[0].requestAudit.attempts).toHaveLength(1);expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({status:'error',replayDisabled:false});
  expect(mockHooks.filter(([n])=>['onContentGenerated','onUnaryResponse'].includes(n))).toHaveLength(0);
 }finally{clearTimeout(timer);await f.close();}
});
