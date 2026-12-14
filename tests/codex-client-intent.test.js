import requestContext from '../src/utils/context.js';
import { convertData } from '../src/convert/convert.js';
import { captureCodexClientIntent, getNoContentPolicy, isReplayableText } from '../src/runtime/codex-no-content.js';
import { handleContentGenerationRequest, ENDPOINT_TYPE } from '../src/utils/common.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import '../src/converters/register-converters.js';

jest.mock('../src/utils/logger.js', () => ({ __esModule:true, default:{ info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn() } }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager:()=>({ executeHook:jest.fn() }) }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager:()=>null }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry:jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null }));

const provider='openai-codex-oauth';
const config={ MODEL_PROVIDER:provider, PROMPT_LOG_MODE:'none',potluckKeyData:{routingMode:'pool',queueTimeoutMs:40000} };

test.each([['openai',ENDPOINT_TYPE.OPENAI_CHAT],['openaiResponses',ENDPOINT_TYPE.OPENAI_RESPONSES]])(
 'real %s entry preserves omitted/false client stream while keeping internal SSE',async (source,endpoint)=>{
  for(const stream of [undefined,false]) await requestContext.run({},async()=>{
   const body={model:'gpt-6-luna', ...(stream===undefined?{}:{stream}),metadata:{synthetic:'test'},
    ...(source==='openai'?{messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]}:{input:'synthetic'})};
   const service=new CodexApiService(config);
   const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{headers:{},socket:new EventEmitter(),complete:true});
   const res=Object.assign(new EventEmitter(),{setHeader(){},writeHead(){},end(){this.writableEnded=true;}});
   let policy,converted;
   service.generateContent=async(_model,data)=>{converted=data;policy=getNoContentPolicy(data,config);return {type:'response.completed',response:{model:'gpt-6-luna',output:[]}};};
   try{await handleContentGenerationRequest(req,res,service,endpoint,config,'',null,'a');
    expect(converted.stream).toBe(true);expect(policy).not.toBeNull();expect(policy.timeoutMs).toBe(40000);
   }finally{service.stopCacheCleanup();}
  });
 });

test('a directly converted streaming body has no trusted client intent',()=>requestContext.run({},()=>{
 const converted=convertData({model:'gpt-6-luna',messages:[{role:'user',content:'synthetic'}]},'request','openai',provider);
 expect(getNoContentPolicy(converted,config)).toBeNull();
}));

test.each([
 {tools:[]},{functions:[]},{tool_choice:'none'},{previous_response_id:'offline'},
 {conversation:'offline'},{turn_state:'offline'},{background:true},
 {reasoning:{experimental:{persistent:{deadline:'24h'}}}},{reasoning:{experimental:{future_mode:true}}},
 {reasoning_effort:'persistent'},{reasoning:{future_state:{}}},
 {audio:{format:'wav'}},{modalities:['text']},{future_side_effect:{}},
 {_codexClientTextIntent:{replayable:true}},{stream:true},
 {messages:[{role:'assistant',content:'synthetic',tool_calls:[]}]},
 {input:[{role:'user',content:[{type:'input_image',image_url:'offline'}]}]},
 {input:[{role:'user',content:[{type:'input_audio',data:'offline'}]}]},
 {input:'synthetic',messages:[{role:'tool',content:'synthetic',tool_call_id:'offline'}]}
])('raw semantics cannot disappear into a replayable converted body: %j',extra=>requestContext.run({},()=>{
 const source={model:'gpt-6-luna',messages:[{role:'user',content:'synthetic'}],...extra};
 captureCodexClientIntent(source,{fromProvider:'openai',isStream:source.stream});
 // Deliberately model even a converter dropping every unsafe field.
 expect(getNoContentPolicy({input:'synthetic',stream:true},config)).toBeNull();
}));

test('inbound turn state and experimental persistent reasoning never activate replay',()=>requestContext.run({},()=>{
 captureCodexClientIntent({input:'synthetic'},{fromProvider:'openaiResponses',inboundHeaders:{'x-codex-turn-state':'offline'}});
 expect(getNoContentPolicy({input:'synthetic',stream:true},config)).toBeNull();
 expect(isReplayableText({input:'synthetic',reasoning:{experimental:{persistent:{deadline:'24h'}}}})).toBe(false);
}));

test.each(['fixed','restricted'])('%s is outside the pool policy',routingMode=>requestContext.run({},()=>{
 captureCodexClientIntent({input:'synthetic'},{fromProvider:'openaiResponses'});
 expect(getNoContentPolicy({input:'synthetic',stream:true},{...config,potluckKeyData:{routingMode}})).toBeNull();
}));

test('converted unsafe content is checked after trusted original intent',()=>requestContext.run({},()=>{
 captureCodexClientIntent({input:'synthetic'},{fromProvider:'openaiResponses'});
 expect(getNoContentPolicy({input:[{role:'user',content:[{type:'input_image',image_url:'offline'}]}],stream:true},config)).toBeNull();
 expect(getNoContentPolicy({input:'synthetic',stream:true},{...config,MODEL_PROVIDER:'openaiResponses-custom'})).toBeNull();
}));
