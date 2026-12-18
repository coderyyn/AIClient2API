import { jest, test, expect } from '@jest/globals';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { convertData } from '../src/convert/convert.js';
import '../src/converters/register-converters.js';

test('25 factory restores overlapping Chat tool names per request in unary and stream replies',async()=>{
 const chat='openai-custom',codex='openai-codex-oauth';
 await Promise.all(['a_b','a.b','tool_'+ 'x'.repeat(90)].map((name,i)=>requestContext.run({},async()=>{
  const tools=[...(i===2?[]:[fn(i?'a_b':'a.b')]),fn(name)];
  const request=convertData({model,messages:[user],tools,tool_choice:{type:'function',name}},'request',chat,codex);
  const selected=request.tool_choice.name;
  if(i!==2)expect(selected).toBe('a_b_1');
  await Promise.resolve();
  const item={type:'function_call',call_id:'call-roundtrip',name:selected,arguments:'{}'};
  const response={id:'resp_'+i,model,output:[item]};
  const delivered=convertData({type:'response.completed',response},'response',codex,chat,model);
  expect(delivered.choices[0].message.tool_calls[0].function.name).toBe(name);
  const stream=chunk=>convertData(chunk,'streamChunk',codex,chat,model,'wire-'+i);
  stream({type:'response.created',response:{...response,output:[]}});
  const delta=stream({type:'response.output_item.done',item,output_index:0});
  expect(delta.choices[0].delta.tool_calls[0].function.name).toBe(name);
  stream({type:'response.completed',response});
 })));
});

import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { OpenAIConverter } from '../src/converters/strategies/OpenAIConverter.js';
import { OpenAIResponsesConverter } from '../src/converters/strategies/OpenAIResponsesConverter.js';
jest.mock('axios', () => ({ request: jest.fn(), create: jest.fn() }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: new Proxy({}, {get:()=>()=>{}}) }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/services/ui-manager.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn(()=>{throw Error('offline refresh forbidden');}) }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: ()=>null, autoLinkProviderConfigs: jest.fn(), replaceProviderCredentialPath: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar:c=>c, isTLSSidecarEnabledForProvider:()=>false, getProxyConfigForProvider:()=>null, configureAxiosProxy:c=>c, parseProxyUrl:()=>null }));
const model='gpt-6-sol';
const clone=x=>JSON.parse(JSON.stringify(x));
const fn=(name,description='v1')=>({type:'function',name,description,parameters:{type:'object',properties:{}}});
const user={role:'user',content:'synthetic offline fixture'};
function makeService(){
 const svc=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth',uuid:'synthetic-b56',codexAccountKey:'synthetic-b56'});
 svc.isInitialized=true; svc.accessToken='synthetic-not-a-real-token';svc.accountId='synthetic-account';svc.expiresAt=new Date(Date.now()+3600000);
 return svc;
}
async function send(body,stream=false,output=[{type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic ok'}]}],shared=null) {
 const svc=shared||makeService();
 const event={type:'response.completed',response:{id:'resp_synthetic',status:'completed',model,output,usage:{input_tokens:1,output_tokens:1,total_tokens:2}}};
 const sse='data: '+JSON.stringify(event)+'\n\n';
 let wire;
 axios.request.mockImplementationOnce(async c=>{wire={headers:clone(c.headers),body:clone(c.data)};delete wire.headers.authorization;delete wire.headers.Authorization;return {status:200,headers:{},data:stream?(async function*(){yield Buffer.from(sse);})():sse};});
 try { const request={model,prompt_cache_key:'synthetic-session',input:[user],...clone(body)};
 let delivered;if(stream){delivered=[];for await(const c of svc.generateContentStream(model,request))delivered.push(c);}else delivered=await svc.generateContent(model,request);
 expect(wire).toBeDefined(); return {wire,delivered};
 }finally{if(!shared)svc.stopCacheCleanup();}
}

test.each(['add','remove','same-name'])('12 preserves second round %s declarations and search on final wire',async variant=>{
 const c=new OpenAIResponsesConverter(), svc=makeService();
 const first=[fn('alpha')], second=variant==='add'?[fn('alpha'),fn('beta')]:variant==='remove'?[]:[fn('alpha','v2')];
 try { for(const tools of [first,second]) {
 const declaration={type:'additional_tools',id:'decl-with-hyphens',role:'developer',tools};
 const search=[{type:'tool_search_call',id:'search-with-hyphens',call_id:'search-call',arguments:'{}'}, {type:'tool_search_output',call_id:'search-call',tools:[fn('discovered')],output:'synthetic'}];
 const id='call-'+ 'x'.repeat(90);
 const history=[{type:'function_call',call_id:id,name:'alpha',arguments:'{}'},{type:'function_call_output',call_id:id,output:'ok'}];
 const input=[user,{role:'system',content:'duplicate'},{type:'message',role:'developer',content:'duplicate'},declaration,...search,...history];
 const converted=c.toCodexRequest({model,instructions:'base',tools,input});
 const r=await send(converted,false,undefined,svc);
 expect(r.wire.body.input.find(x=>x.type==='additional_tools')).toEqual(declaration);
 expect(r.wire.body.input.filter(x=>x.type?.startsWith('tool_search'))).toEqual(search);
 expect(r.wire.body.input.filter(x=>['system','developer'].includes(x.role))).toEqual([declaration]);
 expect(r.wire.body.tools.filter(x=>x.type==='function').map(x=>[x.name,x.description])).toEqual(tools.map(x=>[x.name,x.description]));
 const pair=r.wire.body.input.filter(x=>x.type?.startsWith('function_call'));
 expect(pair[0].call_id).toBe(pair[1].call_id);expect(pair[0].call_id.length).toBeLessThanOrEqual(64);
 }}finally{svc.stopCacheCleanup();}
});
test.each([
 ['nested',{function:{name:'alpha'},name:'ignored'},{function:{name:'alpha'},name:'ignored'},'alpha'],
 ['flat',{name:'alpha'},{name:'alpha'},'alpha'],
 ['empty nested',{name:'alpha',function:{}},{name:'alpha',function:{}},'alpha'],
 ['long flat',{name:'tool_'+ 'x'.repeat(90)},{name:'tool_'+ 'x'.repeat(90)},'tool_'+ 'x'.repeat(90)],
 ['long nested',{function:{name:'tool_'+ 'x'.repeat(90)}},{function:{name:'tool_'+ 'x'.repeat(90)}},'tool_'+ 'x'.repeat(90)],
 ['collision',{name:'a_b'},{name:'a_b'},'a_b'],
 ['long collision',{name:'tool_'+ 'x'.repeat(90)+'b'},{name:'tool_'+ 'x'.repeat(90)+'b'},'tool_'+ 'x'.repeat(90)+'b']
])('25 %s selector matches declaration and response restores name',async(_label,tool,choice,name)=>{
 const c=new OpenAIConverter();
 const tools=[...(_label==='collision'?[fn('a.b')]:_label==='long collision'?[fn('tool_'+ 'x'.repeat(90)+'a')]:[]),{type:'function',...tool}];
 const converted=c.toCodexRequest({model,messages:[user],tools,tool_choice:{type:'function',...choice}});
 const r=await send(converted);
 const selected=r.wire.body.tools.filter(x=>x.type==='function').at(-1).name;
 expect(r.wire.body.tool_choice).toEqual({type:'function',name:selected});
 expect(selected.length).toBeLessThanOrEqual(64);
 const delivered=c.codexConverter.toOpenAIResponse({type:'response.completed',response:{id:'resp_fixture',model,output:[{type:'function_call',call_id:'call-roundtrip',name:selected,arguments:'{}'}]}},model);
 expect(delivered.choices[0].message.tool_calls[0]).toMatchObject({id:'call-roundtrip',function:{name}});
});
test.each([{type:'function'}, {type:'function',function:{}}, {type:'function',function:{name:''}}])('25 missing selector fails locally without send', choice=>{
 axios.request.mockClear();
 let error;try{new OpenAIConverter().toCodexRequest({model,messages:[user],tools:[fn('alpha')],tool_choice:choice});}catch(e){error=e;}
 expect(error).toMatchObject({status:400,skipRetry:true,skipErrorCount:true,shouldSwitchCredential:false});
 expect(axios.request).not.toHaveBeenCalled();
});
test.each(['auto','none','required'])('25 preserves %s',async choice=>{
 const converted=new OpenAIConverter().toCodexRequest({model,messages:[user],tools:[fn('alpha')],tool_choice:choice});
 expect((await send(converted)).wire.body.tool_choice).toBe(choice);
});
test('25 native Responses selector remains unchanged',async()=>{
 const choice={type:'function',name:'native_tool'};
 const converted=new OpenAIResponsesConverter().toCodexRequest({model,input:[user],tools:[fn('native_tool')],tool_choice:choice});
 expect((await send(converted)).wire.body.tool_choice).toEqual(choice);
});

test('12 preserves instructions-free messages and explicit non-message roles',async()=>{
 const c=new OpenAIResponsesConverter();
 const declaration={type:'additional_tools',role:'system',id:'decl-native',tools:[fn('discovered')]};
 const input=[{role:'system',content:'base'},declaration];
 const without=c.toCodexRequest({model,input});
 expect((await send(without)).wire.body.input).toEqual([{type:'message',role:'developer',content:'base'},declaration]);
 const withInstructions=c.toCodexRequest({model,instructions:'base',input});
 expect((await send(withInstructions)).wire.body.input).toEqual([declaration]);
});
