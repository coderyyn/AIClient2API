import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import axios from 'axios';
import logger from '../src/utils/logger.js';
import { getPluginManager } from '../src/core/plugin-manager.js';
import { mergeAttemptUsage, extractUsage } from '../src/utils/usage-normalizer.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';
import { REQUEST_ABORT_SIGNAL } from '../src/runtime/request-abort.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import requestContext from '../src/utils/context.js';
import { handleUnaryRequest } from '../src/utils/common.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import { getNoContentPolicy, NO_CONTENT_POLICY, isReplayableText, readObservedCodexResponse } from '../src/runtime/codex-no-content.js';
import { getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { activateLunaDeadline } from '../src/runtime/luna-deadline.js';
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager:()=>({executeHook:mockExecuteHook}) }));
const mockExecuteHook=jest.fn();
jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule:true, default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()} }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry:jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager:()=>null, getCodexNoContentAlternative:jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({configureTLSSidecar:jest.fn(c=>c),isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
const services=[];
const config={MODEL_PROVIDER:'openai-codex-oauth',potluckKeyData:{routingMode:'pool',queueTimeoutMs:40000},CODEX_NO_CONTENT_TIMEOUT_MS:25};
function service(uuid='a', extra={}) { const s=new CodexApiService({...config,uuid,...extra});s.isInitialized=true;s.accessToken='offline';s.isExpiryDateNear=()=>false;services.push(s);return s; }
const frame=e=>'data: '+JSON.stringify(e)+'\r\n\r\n';
const completed=(output=[])=>({type:'response.completed',response:{status:'completed',model:'gpt-6-sol',output}});
const text=()=>completed([{type:'message',role:'assistant',content:[{type:'output_text',text:'你好'}]}]);
const response=(events)=>({status:200,data:Readable.from(events.map(frame))});
const overload=()=>({type:'response.failed',response:{status:'failed',output:[],error:{code:'server_is_overloaded',type:'service_unavailable_error',message:'synthetic overload'}}});
afterEach(()=>{services.splice(0).forEach(s=>s.stopCacheCleanup());axios.request.mockReset();getCodexNoContentAlternative.mockReset();mockExecuteHook.mockReset();});

test('Luna deadline after partial downstream headers never writes a second response or replays',async()=>{
 jest.useFakeTimers({doNotFake:['nextTick']});
 try{await requestContext.run({requestEnteredAt:performance.now()-109900,requestAudit:{}},async()=>{
  const deadline=activateLunaDeadline({model:'gpt-6-luna'},config);
  const body={input:'synthetic'},data=new Readable({read(){}});
  axios.request.mockResolvedValue({status:200,data});
  const res=responseObject();res.headersSent=true;res.destroy=jest.fn(()=>{res.destroyed=true;});
  const end=jest.spyOn(res,'end'),manager={releaseAccountSlot:jest.fn()};
  const result=handleUnaryRequest(res,service(),'gpt-6-luna',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:config});
  data.push(frame({type:'response.output_text.delta',delta:'synthetic'}));
  await jest.advanceTimersByTimeAsync(101);await result;
  expect(res.destroy).toHaveBeenCalledTimes(1);expect(end).not.toHaveBeenCalled();
  expect(manager.releaseAccountSlot).toHaveBeenCalledTimes(1);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
  expect(requestContext.get('lunaDeadlineExpired')).toBe(true);
  expect(getRequestAttempts(body)[0]).toMatchObject({status:'error',errorCode:'LUNA_DEADLINE_EXCEEDED'});
  deadline.clear();
 });}finally{jest.useRealTimers();}
});

test.each(['empty','mirror','conflicting','unrecognized'])('28 observes terminal tier before early exit: %s',async kind=>{
 const policy={startedAt:performance.now(),timeoutMs:1000,sends:0},attempt={serviceTier:'priority'};
 const end=kind==='empty'?completed([]):hintedFailure();
 end.response.service_tier=kind==='unrecognized'?'private-marker':'default';
 const events=kind==='empty'?[end]:[{type:'error',error:hintedError()},end];
 if(kind==='conflicting')end.response.error.code='different_error';
 const observed=readObservedCodexResponse(async()=>response(events),{},policy,attempt);
 if(kind==='empty')await expect(observed).rejects.toMatchObject({isCodexNoContent:true});
 else await observed;
 expect(attempt.serviceTier).toBe('priority');
 expect(attempt.upstreamServiceTier).toBe(['empty','mirror'].includes(kind)?'default':undefined);
});

const hintedError=()=>({code:'server_is_overloaded',type:'service_unavailable_error',param:null,message:'synthetic overload',headers:{'retry-after':'1','retry-after-ms':'1000'}});
const hintedFailure=()=>({type:'response.failed',response:{id:'synthetic',model:'gpt-6-sol',status:'failed',output:[],usage:{output_tokens:0},error:hintedError()}});
test.each(['single','error','mirror'])('numeric terminal retry hints permit only known %s overload shape',async kind=>{
 const policy={startedAt:performance.now(),timeoutMs:100,sends:0},attempt={};
 const events=kind==='single'?[hintedFailure()]:kind==='error'?[{type:'error',error:hintedError()}]:[{type:'error',error:hintedError()},hintedFailure()];
 await readObservedCodexResponse(async()=>response(events),{},policy,attempt);
 expect(policy.preOutputOverload).toBe(true);expect(attempt).toMatchObject({replayDisabled:false,noContentReplaySafety:'pre_output_overload'});
});

test.each([
 ['reverse', p=>p.reverse()], ['third', p=>[...p,p[1]]], ['duplicate-error', p=>[p[0],p[0]]],
 ['duplicate-failed',p=>[p[1],p[1]]], ['completed-after',p=>[...p,completed([])]],
 ['message-conflict',p=>{p[1].response.error.message='different synthetic';return p;}],
 ['identity-conflict',p=>{p[0].response={id:'other'};return p;}],
 ['dual-error-conflict',p=>{p[1].error={...hintedError(),code:'insufficient_quota'};return p;}],
 ['tool-error-type',p=>{p[0].error.type='function_call';return p;}],
 ['tool-error-param',p=>{p[0].error.param='function_call';return p;}],
 ['tool-error-message',p=>{p[0].error.message={type:'function_call'};return p;}],
 ['error-extra',p=>{p[0].error.tool_calls=[];return p;}],
 ['header-tool',p=>{p[0].error.headers['retry-after']={type:'function_call'};return p;}],
 ['header-array',p=>{p[0].error.headers['retry-after']=['1'];return p;}],
 ['header-number',p=>{p[0].error.headers['retry-after']=1;return p;}],
 ['header-negative',p=>{p[0].error.headers['retry-after']='-1';return p;}],
 ['no-more',p=>{p[0].error.headers['x-retry-metadata']='NO_MORE_RETRY';return p;}],
 ['top-veto',p=>{p[0].headers={'x-should-retry':'false'};return p;}],
 ['response-veto',p=>{p[1].response.headers={'x-retry-metadata':'NO_MORE_RETRY'};return p;}],
 ['message-veto',p=>{p[0].error.message='synthetic NO_MORE_RETRY';return p;}],
 ['null-output',p=>{p[1].response.output=null;return p;}],
 ['tokens',p=>{p[1].response.usage.output_tokens=1;return p;}],
 ['unknown-usage',p=>{p[1].response.usage.future={type:'function_call'};return p;}],
 ['tool-tools',p=>{p[1].response.tools=[{type:'function'}];return p;}],
 ['tool-choice',p=>{p[1].response.tool_choice={type:'function',name:'synthetic'};return p;}],
 ['tool-metadata',p=>{p[1].response.metadata={nested:{type:'function_call'}};return p;}],
 ['tool-text',p=>{p[1].response.text={format:{type:'text',tool_calls:[]}};return p;}],
 ['tool-reasoning',p=>{p[1].response.reasoning={effort:{type:'function_call'}};return p;}],
 ['unknown-top',p=>{p[0].future={type:'function_call'};return p;}],
 ['unknown-response',p=>{p[1].response.future={type:'function_call'};return p;}],
 ['missing-first-error',p=>{delete p[0].error;return p;}],
 ['first-quota',p=>{p[0].error.code='insufficient_quota';return p;}],
 ['sequence-conflict',p=>{p[0].sequence_number=3;p[1].sequence_number=2;return p;}],
 ['created-after',p=>[...p,{type:'response.created',response:{id:'synthetic',output:[]}}]],
 ['conversation',p=>{p[1].response.conversation={id:'synthetic'};return p;}],
 ['prompt-tool',p=>{p[1].response.prompt={variables:{nested:{type:'function_call'}}};return p;}],
 ['output-text',p=>{p[1].response.output_text='synthetic';return p;}],
 ['visible',p=>[{type:'response.output_text.delta',delta:'synthetic'},...p]],
 ['tool-event',p=>[{type:'response.output_item.added',item:{type:'function_call'}},...p]],
])('terminal mirror rejects %s without replay or payload diagnostics',async(_name,mutate)=>{
 const policy={startedAt:performance.now(),timeoutMs:100,sends:0},attempt={};
 const events=mutate([{type:'error',error:hintedError()},hintedFailure()]);
 await readObservedCodexResponse(async()=>response(events),{},policy,attempt);
 expect(policy.preOutputOverload).toBe(false);
 expect(attempt.replayDisabled||policy.hasContent).toBe(true);
 expect(attempt).not.toHaveProperty('headers');expect(attempt).not.toHaveProperty('error');
});

test('adapter preserves first error semantics when later failed mirror conflicts',async()=>{
 const s=service(),first=hintedError();first.code='insufficient_quota';first.message='synthetic first quota';
 expect(()=>s.parseNonStreamResponse(frame({type:'error',error:first})+frame(hintedFailure()),{redactError:true})).toThrow('synthetic first quota');
});

test('official failed response scalar/null subset remains safe',async()=>{
 const end=hintedFailure();Object.assign(end.response,{conversation:null,prompt:null,output_text:'',completed_at:null,store:false,
  instructions:null,metadata:{synthetic:'fixture'},reasoning:{effort:'high',summary:null},text:{format:{type:'text'},verbosity:'medium'}});
 const policy={startedAt:performance.now(),timeoutMs:100,sends:0};
 await readObservedCodexResponse(async()=>response([end]),{},policy,{});expect(policy.preOutputOverload).toBe(true);
});

test('terminal diagnostics contain fixed reasons and are rate bounded',async()=>{
 const clock=jest.spyOn(performance,'now').mockReturnValue(1000000000);
 const run=async()=>{
  const end=hintedFailure();end.response.future={type:'function_call'};
  await readObservedCodexResponse(async()=>response([end]),{},{startedAt:performance.now(),timeoutMs:100,sends:0},{});
 };
 try {
  const before=logger.warn.mock.calls.filter(([m])=>m.startsWith('[Codex] No-content terminal safety:')).length;
  await run();await run();
  expect(logger.warn.mock.calls.filter(([m])=>m.startsWith('[Codex] No-content terminal safety:')).slice(before)).toEqual([
   ['[Codex] No-content terminal safety: response_field']]);
  clock.mockReturnValue(1000010001);await run();
  expect(logger.warn.mock.calls.filter(([m])=>m.startsWith('[Codex] No-content terminal safety:')).slice(before)).toHaveLength(2);
 } finally {clock.mockRestore();}
});

test.each(['codex.rate_limits','response.metadata','codex.response.metadata','keepalive'])('known bounded %s prelude permits explicit overload alternative selection',async type=>{
 const body={input:'synthetic'};
 axios.request.mockResolvedValueOnce(response([{type,response:{id:'synthetic'}},overload()])).mockResolvedValueOnce(response([text()]));
 await expect(service('a',{CODEX_OVERLOAD_RETRY_DELAY_MS:0}).generateContent('gpt-6-luna',body)).rejects.toMatchObject({isCodexPreOutputOverload:true});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(getRequestAttempts(body).map(a=>a.status)).toEqual(['error']);
 expect(getRequestAttempts(body)[0]).toMatchObject({replayDisabled:false,noContentReplaySafety:'pre_output_overload'});
});

test.each([
 [{type:'future_event',body:'never retained'},'unknown_event'],
 [{type:'codex.rate_limits',future:'never retained'},'unknown_metadata_field'],
 [{type:'codex.rate_limits',response:{id:'synthetic',output:[]}},'unknown_metadata_field'],
 [{type:'response.output_item.added',item:{type:'function_call',name:'synthetic',arguments:'{}'}},'side_effect'],
 [{type:'response.output_item.added',item:{type:'future_item'}},'unknown_item'],
 [{type:'response.content_part.added',part:{type:'future_part'}},'unknown_part'],
])('overload after unsafe %j remains terminal',async(event,reason)=>{
 const body={input:'synthetic'};axios.request.mockResolvedValue(response([event,overload()]));
 await expect(service('a',{CODEX_OVERLOAD_RETRY_DELAY_MS:0}).generateContent('gpt-6-luna',body)).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(getRequestAttempts(body)[0]).toMatchObject({replayDisabled:true,noContentReplaySafety:reason});
});

test.each(['unknown-terminal-field'])('metadata without exact overload proof (%s) never replays',async kind=>{
 const body={input:'synthetic'},end=kind==='completed'?completed([]):kind==='incomplete'?{type:'response.incomplete',response:{output:[]}}:overload();
 if(kind==='quota')end.response.error.code='insufficient_quota';
 if(kind==='unknown-terminal-field')end.response.future='unknown';
 axios.request.mockResolvedValue(response([{type:'codex.rate_limits',response:{id:'synthetic'}},end]));
 try{await service('a',{CODEX_OVERLOAD_RETRY_DELAY_MS:0}).generateContent('gpt-6-luna',body);}catch(error){expect(error.skipRetry).toBe(true);}
 expect(axios.request).toHaveBeenCalledTimes(1);expect(body[NO_CONTENT_POLICY].replayDisabled).toBe(true);
});

test('known protocol metadata preserves no-content timeout and empty-output recovery',async()=>{
 for(const empty of [true,false]){
  const policy={startedAt:performance.now(),timeoutMs:10,sends:0},attempt={};
  const data=empty?response([{type:'response.metadata',response_id:'synthetic',metadata:{}},completed([])]).data:
   new Readable({read(){this.push(frame({type:'response.metadata',response_id:'synthetic',metadata:{}}));this._read=()=>{};}});
  await expect(readObservedCodexResponse(async()=>({data}),{},policy,attempt)).rejects.toMatchObject({isCodexNoContent:true,shouldSwitchCredential:true});
  expect(attempt).toMatchObject({replayDisabled:false,noContentReplaySafety:'known_metadata'});
 }
});

test('legacy overload shared cap refuses second RPM debit and wire request',async()=>requestContext.run({},async()=>{
 const body={input:'synthetic'},s=service('a',{MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1,CODEX_OVERLOAD_RETRY_DELAY_MS:0});
 const rpm=jest.spyOn(s,'consumeProviderRpm').mockResolvedValue(undefined);
 axios.request.mockResolvedValue(response([{type:'codex.rate_limits',response:{id:'synthetic'}},overload()]));
 await expect(s.generateContent('gpt-6-luna',body)).rejects.toMatchObject({isCodexPreOutputOverload:true});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(rpm).toHaveBeenCalledTimes(1);
}));

test('legacy alternative second send is counted once with an exact two-attempt cap',async()=>requestContext.run({},async()=>{
 const body={input:'synthetic'},extra={MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:2};
 axios.request.mockResolvedValueOnce(response([completed([])])).mockResolvedValueOnce(response([text()]));
 getCodexNoContentAlternative.mockImplementation(async()=>({service:service('b',extra),uuid:'b',serviceConfig:{codexAccountKey:'other'}}));
 const res=responseObject();
 await handleUnaryRequest(res,service('a',extra),'gpt-6-luna',body,'openai-codex-oauth','openai-codex-oauth','none',null,{releaseAccountSlot:jest.fn(),markProviderRequestSucceeded:jest.fn()},'a',null,{CONFIG:{...config,...extra}});
 expect(res.status).toBe(200);expect(axios.request).toHaveBeenCalledTimes(2);expect(requestContext.get('upstreamAttempts')).toBe(2);
}));

test.each(['strict','legacy'])('%s refusal after metadata is content and cannot replay an overload',async retryPolicy=>{
 const body={input:'synthetic'};axios.request.mockResolvedValue(response([{type:'response.metadata',response_id:'synthetic',metadata:{}},
  {type:'response.refusal.delta',delta:'synthetic refusal'},overload()]));
 await expect(service('a',{retryPolicy,CODEX_OVERLOAD_RETRY_DELAY_MS:0}).generateContent('gpt-6-luna',body)).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(getRequestAttempts(body)[0].ttftMs).toBeGreaterThanOrEqual(0);
});

test.each([
 {input:'hello',tools:[]},{input:'hello',previous_response_id:'x'},
 {input:[{type:'function_call_output',call_id:'x',output:'x'}]},
 {messages:[{role:'assistant',content:'x',tool_calls:[]}]},
 {input:[{role:'user',content:[{type:'input_image',image_url:'offline'}]}]},
 {input:[{role:'user',content:[{type:'input_audio',data:'offline'}]}]}
])('excludes unsafe request %j',body=>expect(isReplayableText(body)).toBe(false));

test('first timeout aborts only transport, awaits reader exit, releases account then switches once',async()=>requestContext.run({requestEnteredAt:performance.now(),providerQueueDeadlineAt:Date.now()-5000},async()=>{
 const body={input:'offline'},events=[];let transport;
 axios.request.mockImplementationOnce(async c=>{transport=c.signal;return {status:200,data:new Readable({read(){},destroy(err,cb){events.push('transport_exit');cb(err);}})};})
  .mockResolvedValueOnce(response([text()]));
 const releaseAccountSlot=jest.fn(async(t,id)=>events.push('release:'+id));
 const manager={releaseAccountSlot,markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn()};
 getCodexNoContentAlternative.mockImplementation(async()=>{events.push('select');expect(transport.aborted).toBe(true);return {service:service('b'),uuid:'b',serviceConfig:{codexAccountKey:'other'}};});
 const res=Object.assign(new EventEmitter(),{writableEnded:false,headersSent:false,setHeader(){},writeHead(status){this.status=status},end(s){this.body=s;this.writableEnded=true}});
 await handleUnaryRequest(res,service(),'gpt-6-luna',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:config},'first');
 expect(axios.request).toHaveBeenCalledTimes(2);expect(events.slice(0,3)).toEqual(['transport_exit','release:a','select']);
 expect(releaseAccountSlot.mock.calls.map(x=>x[1])).toEqual(['a','b']);expect(manager.markProviderUnhealthy).not.toHaveBeenCalled();
 expect(getRequestAttempts(body).map(x=>x.status)).toEqual(['error','success']);expect(res.status).toBe(200);
}));

test('UTF8 split chunks, CRLF and a final frame keep original aggregation',async()=>{
 const bytes=Buffer.from(frame({type:'response.output_item.added',item:{id:'i',type:'message',role:'assistant'}})+frame({type:'response.output_text.delta',item_id:'i',delta:'你好'})+frame(completed([])).trimEnd());
 axios.request.mockResolvedValue({status:200,data:Readable.from([...bytes].map(x=>Buffer.from([x])))});
 const result=await service().generateContent('gpt-6-sol',{input:'offline'});
 expect(result.response.output[0].content[0].text).toBe('你好');
});

test.each(['response.failed','response.incomplete'])('valid text followed by %s never replays',async type=>{
 const body={input:'offline'};axios.request.mockResolvedValue(response([{type:'response.output_text.delta',item_id:'i',delta:'visible'}, {type,response:{error:{code:'server_error',message:'offline failure'},incomplete_details:{reason:'server_error'}}}]));
 await expect(service().generateContent('gpt-6-sol',body)).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false});expect(axios.request).toHaveBeenCalledTimes(1);
});

test('reasoning-only completed is an explicit empty error with known usage',async()=>{
 const body={input:'offline'};const end=completed([{type:'reasoning',summary:[]}]);end.response.usage={input_tokens:7,output_tokens:2,total_tokens:9};axios.request.mockResolvedValue(response([end]));
 await expect(service().generateContent('gpt-6-sol',body)).rejects.toMatchObject({isCodexNoContent:true,noContentReason:'completed_empty',skipErrorCount:true});
 expect(getRequestAttempts(body)[0]).toMatchObject({reasoningProgress:true,usage:end.response.usage});
});

test.each(['function_call','image_generation_call','future_item'])('%s disables replay permanently',async type=>{
 const body={input:'offline'};axios.request.mockResolvedValue(response([{type:'response.output_item.added',item:{type,id:'i'}},completed([])]));
 await service().generateContent('gpt-6-sol',body);expect(body[NO_CONTENT_POLICY].replayDisabled).toBe(true);
});

test('refusal is effective content and disarms no-content deadline',async()=>{
 const body={input:'offline'};axios.request.mockResolvedValue(response([completed([{type:'message',content:[{type:'refusal',refusal:'cannot'}]}])]));
 await service().generateContent('gpt-6-sol',body);expect(getRequestAttempts(body)[0].ttftMs).toBeGreaterThanOrEqual(0);
});

test('initial queue time consumes monotonic 110s budget; no send with insufficient second-attempt time',async()=>requestContext.run({requestEnteredAt:performance.now()-110001},async()=>{
 axios.request.mockResolvedValue(response([text()]));await expect(service().generateContent('gpt-6-sol',{input:'offline'})).rejects.toMatchObject({noContentReason:'attempt_budget'});expect(axios.request).not.toHaveBeenCalled();
}));

test('initial queue time consumes the Luna monotonic 110s budget before any send',async()=>requestContext.run({requestEnteredAt:performance.now()-110001},async()=>{
 axios.request.mockResolvedValue(response([text()]));await expect(service().generateContent('gpt-6-luna',{input:'offline'})).rejects.toMatchObject({code:'LUNA_DEADLINE_EXCEEDED'});expect(axios.request).not.toHaveBeenCalled();
}));

test('nested rejected-field and overload retries cannot send a third request',async()=>{
 const body={input:'offline',temperature:1};axios.request.mockRejectedValue(Object.assign(new Error('overloaded'),{isCodexOverload:true,response:{status:503}}));
 await expect(service('a',{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0}).generateContent('gpt-6-sol',body)).rejects.toMatchObject({skipRetry:true});expect(axios.request).toHaveBeenCalledTimes(2);
});

test('content can run beyond no-content budget without a hard cutoff',async()=>{
 const policy={startedAt:performance.now()-109950,timeoutMs:20,sends:0};const attempt={};
 const send=async()=>({data:Readable.from((async function*(){yield frame({type:'response.output_text.delta',delta:'yes'});await new Promise(r=>setTimeout(r,70));yield frame(text());})())});
 await expect(readObservedCodexResponse(send,{},policy,attempt)).resolves.toBeDefined();expect(policy.hasContent).toBe(true);
});


function responseObject() { return Object.assign(new EventEmitter(),{writableEnded:false,headersSent:false,setHeader(){},writeHead(status){this.status=status},end(s){this.body=s;this.writableEnded=true}}); }
test('failed usage is retained, success selects its own billing usage, and no success hook is forged',async()=>requestContext.run({},async()=>{
 const body={input:'offline'},first=completed([]),second=text();first.response.usage={input_tokens:7,output_tokens:2,total_tokens:9};second.response.usage={input_tokens:10,output_tokens:5,total_tokens:15};
 axios.request.mockResolvedValueOnce(response([first])).mockResolvedValueOnce(response([second]));
 getCodexNoContentAlternative.mockResolvedValue({service:service('b'),uuid:'b',serviceConfig:{codexAccountKey:'other'}});
 const manager={releaseAccountSlot:jest.fn(),markProviderRequestSucceeded:jest.fn()};
 await handleUnaryRequest(responseObject(),service(),'gpt-6-sol',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:{...config,_monitorRequestId:'offline-meter'}});
 const hooks=mockExecuteHook.mock.calls.filter(([name])=>['onStreamChunk','onUnaryResponse'].includes(name));
 expect(hooks.map(x=>x[0])).toEqual(['onStreamChunk','onUnaryResponse']);
 let state={};for(const [name,args] of hooks) state=mergeAttemptUsage(state,extractUsage(args.nativeChunk||args.nativeResponse),args.usageAttempt);
 expect(state.usage.totalTokens).toBe(15);expect(state.usageAttempts.map(a=>a.usage.totalTokens)).toEqual([9,15]);expect(state.usageAttempts.map(a=>a.status)).toEqual(['error','success']);
}));

test.each(['waiting','selection','second'])('external cancellation during %s stops further sends and releases owned slots once',async phase=>requestContext.run({},async()=>{
 const controller=new AbortController(),body={input:'offline',[REQUEST_ABORT_SIGNAL]:controller.signal};
 if(phase==='waiting') axios.request.mockImplementation(async c=>{const data=new Readable({read(){}});setTimeout(()=>controller.abort(),5);c.signal.addEventListener('abort',()=>data.destroy(new Error('cancel')),{once:true});return {data};});
 else {axios.request.mockResolvedValueOnce(response([completed([])]));
 getCodexNoContentAlternative.mockImplementation(async()=>{if(phase==='selection'){controller.abort();throw new Error('cancel');}return {service:service('b'),uuid:'b',serviceConfig:{codexAccountKey:'other'}};});
 if(phase==='second')axios.request.mockImplementationOnce(async()=>response([completed([])])).mockImplementationOnce(async c=>{controller.abort();throw new Error('cancel');});}
 const manager={releaseAccountSlot:jest.fn(),markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn()};
 await handleUnaryRequest(responseObject(),service(),'gpt-6-sol',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:config});
 expect(axios.request.mock.calls.length).toBeLessThanOrEqual(phase==='second'?2:1);
 const released=manager.releaseAccountSlot.mock.calls.map(x=>x[1]);expect(new Set(released).size).toBe(released.length);
}));

test('no immediately idle account returns explicit error without an extra upstream call',async()=>requestContext.run({},async()=>{
 axios.request.mockResolvedValueOnce(response([completed([])]));getCodexNoContentAlternative.mockRejectedValue(Object.assign(new Error('no immediate account'),{status:504,noContentReason:'no_immediate_account'}));
 const res=responseObject(),body={input:'offline'},manager={releaseAccountSlot:jest.fn()};
 await handleUnaryRequest(res,service(),'gpt-6-sol',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:config});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(res.status).toBe(504);expect(getRequestAttempts(body)[0].noContentRetryResult).toBe('no_immediate_account');
}));


test.each(['gpt-6-sol','gpt-6.1-sol-fast','gpt-6.2-sol','gpt-6.3-astra','gpt-6-astra-ultrafast'])(
 '%s waits for slow reasoning and keeps empty-result diagnostics',async model=>{
 jest.useFakeTimers({doNotFake:['nextTick']});
 try{
  const policy=getNoContentPolicy({input:'offline',model},config);
  expect(policy.deadlineMode).toBe('observe');
  const data=new Readable({read(){}}),attempt={};
  const result=readObservedCodexResponse(async()=>({data}),{},policy,attempt);
  data.push(frame({type:'response.reasoning_text.delta',delta:'offline'}));
  await jest.advanceTimersByTimeAsync(120000);
  expect(data.destroyed).toBe(false);
  data.push(frame(text()));data.push(null);
  await result;expect(attempt.reasoningProgress).toBe(true);
  expect(attempt.ttftMs).toBeGreaterThanOrEqual(120000);
  const empty=getNoContentPolicy({input:'offline',model},config);
  await expect(readObservedCodexResponse(async()=>response([completed([])]),{},empty,{}))
   .rejects.toMatchObject({noContentReason:'completed_empty'});
 }finally{jest.useRealTimers();}
});
test.each([['gpt-6-luna',40000],['gpt-6-luna-fast',40000],['gpt-5.6-luna',55000],['gpt-5.6-luna-ultrafast',55000]])(
 '%s uses the model deadline before any text and never aborts the client',async(model,ms)=>{
 jest.useFakeTimers({doNotFake:['nextTick']});
 try{
  const external=new AbortController(),attempt={};
  const policy=getNoContentPolicy({input:'offline',model},{...config,CODEX_NO_CONTENT_TIMEOUT_MS:undefined});
  expect(policy.timeoutMs).toBe(ms);
  const data=new Readable({read(){}});
  const result=readObservedCodexResponse(async()=>({data}),{},policy,attempt,external.signal).catch(e=>e);
  await jest.advanceTimersByTimeAsync(ms-1);expect(data.destroyed).toBe(false);
  await jest.advanceTimersByTimeAsync(2);
  expect(await result).toMatchObject({noContentReason:'timeout',shouldSwitchCredential:true});
  expect(external.signal.aborted).toBe(false);
 }finally{jest.useRealTimers();}
});

test('default 45s no-content timer can fire after a 40s queue deadline without aborting the request',async()=>{
 jest.useFakeTimers();
 try {
  const external=new AbortController(),body={input:'offline'};
  const policy=getNoContentPolicy(body,{...config,CODEX_NO_CONTENT_TIMEOUT_MS:undefined});expect(policy.timeoutMs).toBe(45000);
  const queueDeadline=Date.now()+40000,attempt={};
  const result=readObservedCodexResponse(async()=>({data:new Readable({read(){}})}),{},policy,attempt,external.signal).catch(e=>e);
  await jest.advanceTimersByTimeAsync(45001);
  expect(Date.now()).toBeGreaterThan(queueDeadline);expect(await result).toMatchObject({code:'CODEX_NO_CONTENT_TIMEOUT',shouldSwitchCredential:true});expect(external.signal.aborted).toBe(false);
 } finally {jest.useRealTimers();}
});

test('runtime bridge retains failed and successful unary attempt usage and serializes only success for billing',async()=>{
 const published=[],bridge=new RuntimeHookBridge({send:e=>published.push(e)}),requestId='offline-runtime-unary';
 const failed={attemptId:'a',sequence:1,status:'error',toProvider:'openai-codex-oauth',providerUuid:'a',isStream:false};
 await bridge.handle('onStreamChunk',{requestId,nativeChunk:{usage:{input_tokens:6,output_tokens:3,total_tokens:9}},usageAttempt:failed});
 await bridge.handle('onUnaryResponse',{requestId,nativeResponse:{usage:{input_tokens:10,output_tokens:5,total_tokens:15}},usageAttempt:{...failed,attemptId:'b',sequence:2,status:'success',providerUuid:'b'}});
 await bridge.handle('onRequestCompleted',{requestId,_requestAuditLifecycle:true});
 const context=JSON.parse(JSON.stringify(published[0])).args[0];expect(context._runtimeUsage.total_tokens).toBe(15);
 expect(context._runtimeUsageAttempts.map(a=>[a.status,a.usage.totalTokens,a.isStream])).toEqual([['error',9,false],['success',15,false]]);
});

test('rejected max_output_tokens followed by overload still consumes no more than two sends',async()=>{
 const body={input:'offline',max_output_tokens:100};
 axios.request.mockRejectedValueOnce(Object.assign(new Error('Unsupported parameter: max_output_tokens'),{response:{status:400,data:{error:{param:'max_output_tokens',message:'Unsupported parameter: max_output_tokens'}}}}));
 axios.request.mockRejectedValueOnce(Object.assign(new Error('overloaded'),{isCodexOverload:true,response:{status:503}}));
 const s=service('a',{CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0});
 // The current sanitizer drops this field. Inject it into the prepared body
 // to exercise the independent nested retry guard against future allowlisting.
 const prepare=s.prepareRequestBody.bind(s);s.prepareRequestBody=async(...args)=>({...await prepare(...args),max_output_tokens:100});
 await expect(s.generateContent('gpt-6-sol',body)).rejects.toMatchObject({skipRetry:true});
 expect(axios.request).toHaveBeenCalledTimes(2);
});


test('a second attempt requires its full configured no-content window after initial queue time',async()=>{
 const policy={startedAt:performance.now()-60000,timeoutMs:60000,sends:1};const send=jest.fn();
 await expect(readObservedCodexResponse(send,{},policy,{})).rejects.toMatchObject({noContentReason:'attempt_budget'});expect(send).not.toHaveBeenCalled();
});

test.each(['busy','half-frame','second-half','second-valid'])(
 'Luna buffered text keeps absolute deadline without a further replay for %s',async kind=>{
 jest.useFakeTimers({doNotFake:['nextTick']});
 try{
  const policy={startedAt:performance.now(),deadlineMode:'completion',timeoutMs:40000,
   sends:kind.startsWith('second')?1:0,canReplaceBufferedText:()=>kind!=='busy'};
  const data=new Readable({read(){}}),attempt={};
  const result=readObservedCodexResponse(async()=>({data}),{},policy,attempt).catch(e=>e);
  data.push(frame({type:'response.output_text.delta',delta:'synthetic'}));
  if(kind.includes('half'))data.push('data: {"type":"response.output_item.');
  await jest.advanceTimersByTimeAsync(40001);expect(data.destroyed).toBe(false);
  await jest.advanceTimersByTimeAsync(70000);
  expect(data.destroyed).toBe(true);
  expect(await result).toMatchObject({code:'LUNA_DEADLINE_EXCEEDED',shouldSwitchCredential:false});
  expect(policy.outputObserved).toBe(true);
  if(kind.includes('half'))expect(attempt.noContentReplaySafety).toBe('incomplete_line');
 }finally{jest.useRealTimers();}
});

test.each([
 ['tool',{type:'response.output_item.added',item:{type:'function_call',arguments:'{}'}}],
 ['hidden item',{type:'response.output_text.delta',delta:'x',item:{type:'function_call'}}],
 ['opaque delta',{type:'response.output_text.delta',delta:{type:'function_call'}}],
 ['refusal',{type:'response.refusal.delta',delta:'no'}],
 ['unknown',{type:'response.created',response:{future_private_marker:true}}],
 ['metadata veto',{type:'response.metadata',headers:{'x-should-retry':'false'}}],
 ['strict',null],
])('Luna cannot replace buffered text after %s',async(kind,event)=>{
 jest.useFakeTimers({doNotFake:['nextTick']});
 try{
  const policy={startedAt:performance.now(),deadlineMode:'completion',timeoutMs:40000,sends:0};
  const data=new Readable({read(){}}),attempt={codexPolicy:{retryPolicy:kind==='strict'?'strict':'legacy'}};
  const result=readObservedCodexResponse(async()=>({data}),{},policy,attempt);
  data.push(frame({type:'response.output_text.delta',delta:'synthetic'}));
  if(event)data.push(frame(event));
  await jest.advanceTimersByTimeAsync(41000);expect(data.destroyed).toBe(false);
  data.push(frame(text()));data.push(null);
  await result;expect(policy.sends).toBe(1);expect(policy.hasContent).toBe(true);
 }finally{jest.useRealTimers();}
});


test('a terminal quota failure without text preserves the original terminal error instead of empty-output retry',async()=>{
 const body={input:'offline'};axios.request.mockResolvedValue(response([{type:'response.failed',response:{error:{code:'insufficient_quota',type:'insufficient_quota',message:'offline quota failure'}}}]));
 try {await service().generateContent('gpt-6-sol',body);throw new Error('expected failure');}catch(error){expect(error.isCodexNoContent).toBeUndefined();expect(error.message).toContain('offline quota failure');}
 expect(axios.request).toHaveBeenCalledTimes(1);expect(getRequestAttempts(body)[0].noContentReason).toBeNull();
});

test('reasoning-only incomplete output cannot become an empty successful unary response',async()=>{
 axios.request.mockResolvedValue(response([{type:'response.incomplete',response:{status:'incomplete',output:[{type:'reasoning',summary:[]}],usage:{output_tokens:2}}}]));
 await expect(service().generateContent('gpt-6-sol',{input:'offline'})).rejects.toMatchObject({isCodexNoContent:true,noContentReason:'completed_empty'});
});


test('trusted entry already includes edge admission time and is never deducted twice',async()=>requestContext.run({requestEnteredAt:performance.now()-70000,edgeAdmissionLease:{verified:true,waitedMs:40000}},async()=>{
 const body={input:'offline'},policy=getNoContentPolicy(body,{...config,CODEX_NO_CONTENT_TIMEOUT_MS:45000});
 expect(policy.startedAt).toBe(requestContext.get('requestEnteredAt'));policy.sends=1;
 const send=jest.fn();await expect(readObservedCodexResponse(send,{},policy,{})).rejects.toMatchObject({noContentReason:'attempt_budget'});expect(send).not.toHaveBeenCalled();
 expect(getNoContentPolicy(body,config)).toBe(policy);
}));


test('unknown unary success usage remains absent in attempt metadata instead of becoming a synthetic zero',()=>{
 const failed={attemptId:'a',sequence:1,status:'error',usageKnown:true};
 let state=mergeAttemptUsage({},extractUsage({usage:{total_tokens:9,input_tokens:6,output_tokens:3}}),failed);
 state=mergeAttemptUsage(state,extractUsage({}),{attemptId:'b',sequence:2,status:'success',usageKnown:false});
 expect(state.usageAttempts[0].usage.totalTokens).toBe(9);
 expect(state.usageAttempts[1]).not.toHaveProperty('usage');expect(state.selectedUsageAttempt.attemptId).toBe('b');expect(state.usage).toBeUndefined();
});


// Conditional integration: both retry contracts must hold on the merged tree.
test.each(['completed_empty', 'timeout'])('strict pool %s never selects another account', async reason => requestContext.run({}, async () => {
 const body={input:'synthetic'},s=service('strict-a',{retryPolicy:'strict'});
 if(reason==='timeout')axios.request.mockImplementation(async()=>({status:200,data:new Readable({read(){}})}));
 else axios.request.mockResolvedValue(response([completed([])]));
 const manager={releaseAccountSlot:jest.fn(),markProviderUnhealthy:jest.fn()},res=responseObject();
 await handleUnaryRequest(res,s,'gpt-6-luna',body,'openai-codex-oauth','openai-codex-oauth','none',null,manager,'strict-a',null,{CONFIG:config});
 expect(axios.request).toHaveBeenCalledTimes(1);expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
 expect(getRequestAttempts(body)[0]).toMatchObject({status:'error',noContentReason:reason});
 expect(requestContext.get('upstreamAttempts')).toBe(1);expect(requestContext.get('upstreamAttemptReservations')).toBe(0);
 expect(res.status).toBe(504);expect(manager.markProviderUnhealthy).not.toHaveBeenCalled();
}));

test('strict no-content send cap stops before another RPM debit',async()=>requestContext.run({},async()=>{
 const s=service('strict-a',{retryPolicy:'strict',MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:5,CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:5,CODEX_OVERLOAD_RETRY_DELAY_MS:0});
 const rpm=jest.spyOn(s,'consumeProviderRpm').mockResolvedValue(undefined);
 axios.request.mockImplementation(async()=>{throw Object.assign(new Error('synthetic overload'),{isCodexOverload:true,response:{status:503}})});
 await expect(s.generateContent('gpt-6-luna',{input:'synthetic'})).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false});
 expect(axios.request).toHaveBeenCalledTimes(2);expect(rpm).toHaveBeenCalledTimes(2);
 expect(requestContext.get('upstreamAttempts')).toBe(2);expect(requestContext.get('upstreamAttemptReservations')).toBe(0);
}));

test('strict visible text followed by quota remains terminal in the adapter',async()=>requestContext.run({},async()=>{
 axios.request.mockResolvedValue(response([{type:'response.output_text.delta',item_id:'i',delta:'synthetic'},
 {type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded',message:'synthetic quota',resets_in_seconds:3601}}}]));
 await expect(service('strict-a',{retryPolicy:'strict'}).generateContent('gpt-6-luna',{input:'synthetic'})).rejects.toMatchObject({
  codexRetryPolicy:'strict',codexErrorClass:'quota_exhausted',skipRetry:true,shouldSwitchCredential:false,retryAfterMs:3601000});
 expect(axios.request).toHaveBeenCalledTimes(1);
}));

test('legacy empty output respects the shared request attempt cap before alternative selection',async()=>requestContext.run({},async()=>{
 const s=service('legacy-a',{MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1}),body={input:'synthetic'};
 axios.request.mockResolvedValue(response([completed([])]));
 getCodexNoContentAlternative.mockResolvedValue({service:service('legacy-b'),uuid:'legacy-b',serviceConfig:{codexAccountKey:'different'}});
 await handleUnaryRequest(responseObject(),s,'gpt-6-luna',body,'openai-codex-oauth','openai-codex-oauth','none',null,{releaseAccountSlot:jest.fn()},'legacy-a',null,{CONFIG:{...config,MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1}});
 expect(getCodexNoContentAlternative).not.toHaveBeenCalled();expect(axios.request).toHaveBeenCalledTimes(1);expect(requestContext.get('upstreamAttempts')).toBe(1);
}));
