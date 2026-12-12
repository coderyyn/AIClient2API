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

test.each(['/v1/chat/completions','/v1/responses'])('HTTP %s full overload mirror keeps account, model and channel boundaries',async path=>{
 const f=await fixture({upstream:(wire,n)=>{
  wire.res.writeHead(200,{'content-type':'text/event-stream'});
  const failed=overload();
  wire.res.end(n===1?[{type:'response.created',response:{id:'synthetic',model,status:'in_progress',output:[]}},
   {type:'error',sequence_number:2,error:{...failed.response.error}},failed].map(frame).join(''):frame(completed()));
 }});
 f.adapters.forEach(a=>Object.assign(a.codexApiService.config,{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}));
 try {
  const res=await post(f,path,source(path));expect(res.status).toBe(200);await res.text();
  await until(()=>mockHooks.some(([name])=>name==='onRequestCompleted'));
  expect(f.wires.map(w=>w.account)).toEqual(['a','b']);expect(f.wires.map(w=>w.body.model)).toEqual([model,model]);
  expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);expect(getCodexNoContentAlternative).toHaveBeenCalledTimes(1);
  expect(f.stores[0].requestAudit.attempts[0]).toMatchObject({noContentReplaySafety:'pre_output_overload',replayDisabled:false});
 } finally {await f.close();}
});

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
 ['json_object',true],['json_schema',true],['search-declaration',true],['search-defaults',true],['search-default-location',true],['nullable',true],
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
  if(kind.includes('search')||kind.includes('tool')||kind==='unknown-default')r.tools=structuredClone(wire.body.tools);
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
  expect(f.wires[0].body.tools).toEqual([{type:'web_search',external_web_access:true}]);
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
   // Existing degraded path emits the request-context hook on an unsafe failure;
   // it must not emit the successful native response/usage hook or mark success.
   expect(mockHooks.filter(([name])=>name==='onContentGenerated')).toHaveLength(1);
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

test('real 45s wall clock timeout outlives 40s selection deadline and completes on account b',async()=>{
 const f=await fixture({timeout:undefined});delete f.config.CODEX_NO_CONTENT_TIMEOUT_MS;
 // Cached adapters must see the actual default too.
 f.adapters.forEach(a=>{delete a.codexApiService.config.CODEX_NO_CONTENT_TIMEOUT_MS;});
 const started=performance.now();try{
  const response=await post(f,'/v1/chat/completions',source('/chat/'));expect(response.status).toBe(200);await response.text();
  expect(performance.now()-started).toBeGreaterThanOrEqual(44900);expect(f.wires).toHaveLength(2);
  expect(f.stores[0].providerQueueDeadlineAt).toBeLessThan(Date.now());
  expect(getCodexNoContentAlternative.mock.calls[0][2].allowExpiredDeadline).toBe(true);
 }finally{await f.close();}
},65000);

test('HTTP business disconnect aborts live transport without retry or billing',async()=>{
 const f=await fixture({timeout:500});const controller=new AbortController();
 try{const pending=post(f,'/v1/responses',source('/responses'),controller.signal).catch(e=>e);await until(()=>f.wires.length===1);controller.abort();await pending;
  await until(()=>f.keyRelease.mock.calls.length===1);expect(f.wires).toHaveLength(1);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(mockHooks.filter(([name])=>name==='onUnaryResponse')).toHaveLength(0);expect(f.stores[0].requestAudit.attempts[0].status).toBe('client_aborted');
 }finally{await f.close();}
});

test.each([401,429,503])('HTTP %i retains bounded same-channel recovery before content',async status=>{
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

test('visible text disarms the timer for a longer HTTP response',async()=>{
 let timer;const f=await fixture({timeout:30,upstream:wire=>{wire.res.writeHead(200,{'content-type':'text/event-stream'});
  wire.res.write(frame({type:'response.output_text.delta',item_id:'m',delta:'synthetic'}));timer=setTimeout(()=>wire.res.end(frame(completed())),120);}});
 try{const response=await post(f,'/v1/responses',source('/responses'));expect(response.status).toBe(200);await response.text();
  expect(f.wires).toHaveLength(1);expect(f.stores[0].requestAudit.attempts[0].ttftMs).toBeLessThan(100);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 }finally{clearTimeout(timer);await f.close();}
});


test.each(['strict', 'no-alternative', 'empty-empty', 'timeout-timeout', 'retry-error', 'retry-cancel'])(
 'undelivered active policy %s skips generation success and preserves terminal audit', async mode => {
 const f=await fixture({timeout:60,retryPolicy:mode==='strict'?'strict':'legacy',upstream:(wire,n)=>{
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
