import {Readable} from 'node:stream';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import {CodexApiService} from '../src/providers/openai/codex-core.js';
import {getRequestAttempts} from '../src/utils/request-attempts.js';
import {buildRequestAuditEvent} from '../src/plugins/request-audit/audit-event.js';
jest.mock('axios',()=>({request:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>null}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
const frame=e=>`data: ${JSON.stringify(e)}\n\n`;
const item={id:'m',type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic'}]};
const usage={input_tokens:10,output_tokens:5,total_tokens:15};
const completed=(extra={})=>({type:'response.completed',response:{id:'r',model:'gpt-6-luna',status:'completed',output:[item],usage,...extra}});
const active=(extra={})=>({type:'response.created',response:{id:'r',model:'gpt-6-luna',status:'in_progress',output:[],future_extension:true,...extra}});
afterEach(()=>axios.request.mockReset());
test.each([
 ['completed',[completed()],'completed'],
 ['incomplete',[{type:'response.incomplete',response:{...completed().response,status:'incomplete',incomplete_details:{reason:'content_filter'}}}],'incomplete'],
 ['max tokens',[{type:'response.incomplete',response:{...completed().response,status:'incomplete',incomplete_details:{reason:'max_output_tokens'}}}],'truncated'],
 ['length',[completed({finish_reason:'length'})],'truncated'],
 ['missing status',[completed({status:undefined})],'unknown'],
 ['protocol conflict',[completed(),completed({id:'other'})],'unknown'],
 ...['max_output_tokens','content_filter'].map(reason => ['late incomplete '+reason,[completed(),
  {type:'response.incomplete',response:{...completed().response,status:'incomplete',incomplete_details:{reason},
    usage:{input_tokens:11,output_tokens:8,total_tokens:19}}}],'unknown']),
 ['active extension',[active(),completed()],'completed'],
 ['active extension then identity conflict',[active({id:'other'}),completed()],'unknown'],
 ['model conflict',[completed({model:'other-model'})],'unknown'],
 ['synthesized',[{type:'response.output_item.done',output_index:0,item}],'unknown']
])('native terminal evidence %s is retained independently of compatible HTTP success',async(_name,events,expected)=>requestContext.run({},async()=>{
 const service=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth',uuid:'a',potluckKeyData:{routingMode:'pool'}});
 service.isInitialized=true;service.accessToken='synthetic';service.isExpiryDateNear=()=>false;
 const body={input:'synthetic'};
 axios.request.mockResolvedValue({status:200,data:Readable.from(events.map(frame))});
 try{
  const response=await service.generateContent('gpt-6-luna',body);
  expect(response.response.output).toHaveLength(1);
  expect(getRequestAttempts(body)[0]).toMatchObject({status:'success',upstreamTerminal:expected});
  if (_name.startsWith('late incomplete')) {
   expect(axios.request).toHaveBeenCalledTimes(1);
   expect(response.response).toMatchObject({status:'completed',output:[item],usage});
   const attempts=getRequestAttempts(body);
   expect(attempts[0]).toMatchObject({usage,replayDisabled:true,protocolGuard:'duplicate_conflict'});
   const audit=buildRequestAuditEvent({requestId:'test',model:'gpt-6-luna',isStream:false,
    requestAttempts:attempts,response:{httpStatus:200,completed:true,clientAborted:false},usage});
   expect(audit.response).toMatchObject({httpStatus:200,upstreamTerminal:'unknown',deliveryOutcome:'unknown'});
   expect(audit.status.outcome).toBe('unknown');
  }
  if(_name==='active extension')expect(getRequestAttempts(body)[0]).toMatchObject({protocolGuard:'active_shape',replayDisabled:true});
  expect(JSON.stringify(response)).not.toContain('upstreamTerminal');
  if(_name!=='synthesized')expect(getRequestAttempts(body)[0].usage).toEqual(usage);
 }finally{service.stopCacheCleanup();}
}));

test('a genuine failed terminal remains an error and retains native failed evidence plus usage',async()=>requestContext.run({},async()=>{
 const service=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth',uuid:'a',potluckKeyData:{routingMode:'pool'}});
 service.isInitialized=true;service.accessToken='synthetic';service.isExpiryDateNear=()=>false;
 const body={input:'synthetic'};
 axios.request.mockResolvedValue(responseFixture([{type:'response.failed',response:{status:'failed',output:[],usage,error:{code:'invalid_prompt',message:'synthetic rejection'}}}]));
 try{
  await expect(service.generateContent('gpt-6-luna',body)).rejects.toHaveProperty('upstreamTerminal','failed');
  expect(getRequestAttempts(body)[0]).toMatchObject({status:'error',upstreamTerminal:'failed',usage});
 }finally{service.stopCacheCleanup();}
}));
const responseFixture=events=>({status:200,data:Readable.from(events.map(frame))});
