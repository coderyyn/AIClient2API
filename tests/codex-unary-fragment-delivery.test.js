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
 },markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn(),markProviderUnhealthyImmediately:jest.fn(),markProviderUnhealthyWithRecoveryTime:jest.fn(),markCodexQuotaBucketUnhealthy:jest.fn()};
 const server=http.createServer(createRequestHandler(config,manager));
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 return {wires,events,stores,release,keyRelease,manager,adapters,config,url:`http://127.0.0.1:${server.address().port}`,
  close:async()=>{server.closeAllConnections();upstreamServer.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstreamServer.close(r))]);adapters.forEach(a=>a.codexApiService.stopCacheCleanup());}};
}
beforeEach(()=>{mockHooks.length=0;mockCoordinationManager=null;jest.clearAllMocks();});
async function post(f,path,body,signal){return fetch(f.url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal});}
function source(path,extra={}){return {model,stream:false,metadata:{synthetic:'fixture'},...(path.includes('/chat/')?{messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]}:{input:'synthetic'}),...extra};}


const deliveryPaths=['/v1/chat/completions','/v1/responses'];
const fragment=(kind,value,extra={})=>({type:`response.${kind}`, ...extra,
 ...(kind.endsWith('.delta')?{delta:value}:kind.startsWith('refusal')?{refusal:value}:{text:value})});
const message=(id,content)=>({id,type:'message',role:'assistant',content});
const textPart=text=>({type:'output_text',text});
const refusalPart=refusal=>({type:'refusal',refusal});
test.each(deliveryPaths.flatMap(path=>['other-id','other-index','added-item','late-incomplete'].map(kind=>[path,kind])))
 ('unary delivery rejects conflicting fragment ownership %s %s',async(path,kind)=>{
 const delta=(id,index,value)=>fragment('output_text.delta',value,{item_id:id,output_index:index,content_index:0});
 const f=await fixture({timeout:1500,upstream:({res})=>{
  const end=completed('',{input_tokens:7,output_tokens:2,total_tokens:9});
  end.type='response.incomplete';end.response.status='incomplete';
  end.response.incomplete_details={reason:'max_output_tokens'};
  end.response.output=[message('a',[textPart('A')]),message('b',[textPart('')])];
  const events=kind==='late-incomplete'
   ? [completed('',{input_tokens:0,output_tokens:0,total_tokens:0}),end]
   : [delta('a',0,'A'),kind==='other-index'?delta('b',2,'X'):delta('x',1,'X'),
      kind==='added-item'?{type:'response.output_item.added',output_index:1,item:message('b',[])}:delta('b',1,'B'),end];
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(frame).join(''));
 }});
 try{
  const r=await post(f,path,source(path));const body=await r.json();
  expect(f.wires).toHaveLength(1);
  if(kind==='late-incomplete'){
   expect(r.status).toBe(504);
   expect(mockHooks.filter(([name])=>name==='onUnaryResponse'||name==='onContentGenerated')).toHaveLength(0);
   return;
  }
  expect(r.status).toBe(200);expect(body.usage.total_tokens).toBe(9);
  const text=path.includes('/chat/')?body.choices[0].message.content:body.output.flatMap(item=>item.content).map(p=>p.text).join('');
  expect(text).toBe(kind==='added-item'?'A':'AB');
 }finally{await f.close();}
});
test.each(deliveryPaths.flatMap(path=>['late','late-error','late-empty','partial','wrong-id','done-and-delta','delta-and-done'].map(kind=>[path,kind])))
 ('unary terminal boundary %s %s',async(path,kind)=>{
 const delta=(id,index,value,slot=0)=>fragment('output_text.delta',value,{item_id:id,output_index:index,content_index:slot});
 const f=await fixture({timeout:1500,upstream:({res})=>{
  const end=completed('',{input_tokens:7,output_tokens:2,total_tokens:9});
  const a=message('a',[textPart('A')]), events=[delta('a',0,'A')];
  if(kind==='late-empty'){
   events.length=0;
   end.response.usage={input_tokens:0,output_tokens:0,total_tokens:0};
  }else if(kind==='done-and-delta'){
   events.push({type:'response.output_item.done',output_index:0,item:a},delta('b',1,'B'));
  }else if(kind==='delta-and-done'){
   events.push({type:'response.output_item.done',output_index:1,item:message('b',[textPart('B')])});
  }else if(kind==='partial'||kind==='wrong-id'){
   events.push(delta('b',1,'B'));
   end.type='response.incomplete';end.response.status='incomplete';
   end.response.incomplete_details={reason:'max_output_tokens'};
   end.response.output=[a,message(kind==='partial'?'b':'different',[textPart('')])];
  }else end.response.output=[a];
  events.push(end);
  if(kind.startsWith('late')) events.push(delta('a',0,'LATE',1),fragment('refusal.done','LATE',{item_id:'a',content_index:2}));
  if(kind==='late-error') events.push(overload());
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(events.map(frame).join(''));
 }});
 try{
  const r=await post(f,path,source(path));const body=await r.json();
  expect(f.wires).toHaveLength(1);
  if(kind==='late-error'){expect(r.status).toBe(503);return;}
  if(kind==='late-empty'){
   expect(r.status).toBe(504);
   expect(mockHooks.filter(([name])=>name==='onUnaryResponse'||name==='onContentGenerated')).toHaveLength(0);
   return;
  }
  expect(r.status).toBe(200);expect(body.usage.total_tokens).toBe(9);
  expect(JSON.stringify(body)).not.toContain('LATE');
  const text=path.includes('/chat/')?body.choices[0].message.content:body.output.flatMap(item=>item.content).map(p=>p.text).join('');
  expect(text).toBe(['partial','done-and-delta','delta-and-done'].includes(kind)?'AB':'A');
  if(kind==='partial'||kind==='wrong-id'){
   if(path.includes('/chat/'))expect(body.choices[0].finish_reason).toBe('length');
   else expect(body).toMatchObject({status:'incomplete',incomplete_details:{reason:'max_output_tokens'}});
  }
 }finally{await f.close();}
});
const cases=[
 {name:'refusal delta without item_id after two active frames',events:[{type:'response.created',response:{status:'in_progress',output:[]}},{type:'response.in_progress',response:{status:'in_progress',output:[]}},fragment('refusal.delta','declined')],refusal:'declined'},
 {name:'refusal done without item_id',events:[fragment('refusal.done','declined')],refusal:'declined'},
 {name:'text delta without item_id',events:[fragment('output_text.delta','visible')],text:'visible'},
 {name:'text done without item_id',events:[fragment('output_text.done','visible')],text:'visible'},
 {name:'refusal keeps its type in an empty placeholder',events:[fragment('refusal.delta','declined',{item_id:'m'})],output:[message('m',[textPart('')])],refusal:'declined'},
 {name:'text fills only one empty placeholder',events:[fragment('output_text.delta','visible',{item_id:'m'})],output:[message('m',[textPart(''),textPart('')])],text:'visible'},
 {name:'refusal delta plus repeated done is not duplicated',events:[fragment('refusal.delta','de',{item_id:'m'}),fragment('refusal.delta','clined',{item_id:'m'}),fragment('refusal.done','declined',{item_id:'m'}),fragment('refusal.done','declined',{item_id:'m'})],refusal:'declined'},
 {name:'text delta plus done and final is not duplicated',events:[fragment('output_text.delta','vis',{item_id:'m'}),fragment('output_text.delta','ible',{item_id:'m'}),fragment('output_text.done','visible',{item_id:'m'})],output:[message('m',[textPart('visible')])],text:'visible'},
 {name:'authoritative final refusal wins',events:[fragment('refusal.delta','partial',{item_id:'m'})],output:[message('m',[refusalPart('final refusal')])],refusal:'final refusal'},
 {name:'authoritative final text wins',events:[fragment('output_text.delta','partial',{item_id:'m'})],output:[message('m',[textPart('final text')])],text:'final text'},
 {name:'distinct content parts retain order',events:[fragment('output_text.delta','one|',{item_id:'m',content_index:0}),fragment('output_text.delta','two',{item_id:'m',content_index:1})],text:'one|two'},
 {name:'multiple items retain output index order',events:[fragment('output_text.done','two',{item_id:'b',output_index:1}),fragment('output_text.done','one|',{item_id:'a',output_index:0})],text:'one|two'},
 {name:'final text without an item id wins over identified fragments',events:[fragment('output_text.delta','partial',{item_id:'m'})],output:[{type:'message',role:'assistant',content:[textPart('final text')]}],text:'final text'},
 {name:'empty unnamed message accepts identified refusal',events:[fragment('refusal.delta','declined',{item_id:'m'})],output:[{type:'message',role:'assistant',content:[]}],refusal:'declined'},
 {name:'final tools win over identified fragments',events:[fragment('output_text.delta','partial',{item_id:'m'})],output:[{type:'function_call',id:'f',call_id:'c',name:'lookup',arguments:'{}'}],tool:true},
 {name:'later explicit done fills its single slot',events:[fragment('output_text.delta','one|',{item_id:'m'}),fragment('output_text.done','one|',{item_id:'m',content_index:0})],output:[message('m',[textPart(''),textPart('kept')])],text:'one|kept'},
 {name:'added items retain their declared order',events:[{type:'response.output_item.added',output_index:1,item:message('b',[])},fragment('output_text.done','two',{item_id:'b',output_index:1}),{type:'response.output_item.added',output_index:0,item:message('a',[])},fragment('output_text.done','one|',{item_id:'a',output_index:0})],text:'one|two'},
 {name:'completed tools take priority over unidentified fragments',events:[fragment('output_text.delta','partial')],output:[{type:'function_call',id:'f',call_id:'c',name:'lookup',arguments:'{}'}],tool:true}
];
test.each(deliveryPaths.flatMap(path=>cases.map(c=>[path,c])))('unary fragments %s $name',async(path,c)=>{
 const usage={input_tokens:7,output_tokens:2,total_tokens:9};
 const f=await fixture({timeout:1500,upstream:({res})=>{const end=completed('',usage);end.response.output=c.output||[];res.writeHead(200,{'content-type':'text/event-stream'});res.end([...c.events,end].map(frame).join(''));}});
 try{const r=await post(f,path,source(path)),body=await r.json();expect(r.status).toBe(200);expect(f.wires).toHaveLength(1);
  if(path.includes('/chat/')){const m=body.choices[0].message;expect(m.content).toBe(c.text||null);if(c.refusal)expect(m.refusal).toBe(c.refusal);else expect(m.refusal).toBeUndefined();if(c.tool)expect(m.tool_calls).toHaveLength(1);expect(body.usage).toMatchObject({prompt_tokens:7,completion_tokens:2,total_tokens:9});}
  else{const parts=body.output.filter(i=>i.type==='message').flatMap(i=>i.content);expect(parts.filter(p=>p.type==='output_text').map(p=>p.text).join('')).toBe(c.text||'');expect(parts.filter(p=>p.type==='refusal').map(p=>p.refusal).join('')).toBe(c.refusal||'');if(c.tool)expect(body.output[0].type).toBe('function_call');expect(body.usage).toMatchObject(usage);}
 }finally{await f.close();}
});
test.each(deliveryPaths.flatMap(path=>['failed','reset','missing-terminal','empty-incomplete'].map(kind=>[path,kind])))('unary fragments %s %s never manufacture success',async(path,kind)=>{
 const f=await fixture({timeout:1500,upstream:({res})=>{res.writeHead(200,{'content-type':'text/event-stream'});res.flushHeaders();res.write(frame(fragment('output_text.delta','partial',{item_id:'m'})));if(kind==='reset'){setTimeout(()=>res.destroy(),15);return;}if(kind==='failed')res.end(frame(overload()));else if(kind==='empty-incomplete')res.end(frame({type:'response.incomplete',response:{id:'m',status:'incomplete',incomplete_details:{reason:'max_output_tokens'},output:[]}}));else res.end();}});
 try{const r=await post(f,path,source(path));await r.text();expect(r.status).not.toBe(200);expect(f.wires).toHaveLength(1);}finally{await f.close();}
});
