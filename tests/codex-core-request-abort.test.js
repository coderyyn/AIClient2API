import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import axios from 'axios';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import requestContext from '../src/utils/context.js';
import { getProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { REQUEST_ROUTING_MODE, REQUEST_POOL_WAIT_ENABLED } from '../src/runtime/request-abort.js';
import { getRequestAttempts } from '../src/utils/request-attempts.js';
import { handleUnaryRequest, handleStreamRequest } from '../src/utils/common.js';
jest.mock('axios', () => ({ request: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule:true, default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()} }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry:jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager:()=>null }));
jest.mock('../src/utils/proxy-utils.js', () => ({configureTLSSidecar:jest.fn(c=>c),isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
const services=[];
function service(config={}) {
 const s=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth',...config});s.isInitialized=true;s.accessToken='offline';s.isExpiryDateNear=()=>false;services.push(s);return s;
}
const rateError=()=>Object.assign(new Error('Too many requests'),{response:{status:429,headers:{'retry-after':'30'},data:{error:{code:'rate_limit_exceeded'}}}});
async function run(s,mode,body={input:'offline'}) {
 if(mode==='unary')return s.generateContent('gpt-6-sol',body);
 const events=[];for await(const e of s.generateContentStream('gpt-6-sol',body))events.push(e);return events;
}
afterEach(()=>{services.splice(0).forEach(s=>s.stopCacheCleanup());axios.request.mockReset();});
test.each(['unary','stream'])('%s pool does not retry the same 429 credential or sleep',async mode=>{
 const s=service({potluckKeyData:{routingMode:'pool',queueTimeoutMs:40000}});axios.request.mockRejectedValue(rateError());
 const started=Date.now();await expect(run(s,mode)).rejects.toMatchObject({isCodexRateLimit:true});
 expect(Date.now()-started).toBeLessThan(1000);expect(axios.request).toHaveBeenCalledTimes(1);
});

test.each(['unary','stream'])('%s pool without waiting preserves baseline same-credential retry',async mode=>{
 const s=service({potluckKeyData:{routingMode:'pool'},CODEX_RATE_LIMIT_RETRY_DELAY_MS:1,CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS:1});axios.request.mockRejectedValue(rateError());
 await expect(run(s,mode)).rejects.toMatchObject({isCodexRateLimit:true});expect(axios.request).toHaveBeenCalledTimes(2);
});
test.each(['unary','stream'])('%s legacy same-credential delay aborts without another upstream call',async mode=>{
 await requestContext.run({},async()=>{
  const scope=getProviderLeaseScope();const s=service();axios.request.mockImplementation(async()=>{setTimeout(()=>scope.abortController.abort(),20);throw rateError();});
  const started=Date.now();await expect(run(s,mode)).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});
  expect(Date.now()-started).toBeLessThan(1000);expect(axios.request).toHaveBeenCalledTimes(1);
 });
});
test.each(['unary','stream'])('%s pre-aborted scope never dispatches',async mode=>requestContext.run({},async()=>{
 getProviderLeaseScope().abortController.abort();await expect(run(service(),mode)).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});expect(axios.request).not.toHaveBeenCalled();
}));
test.each(['unary','stream'])('%s per-request non-pool mode wins over cached pool config and preserves retry',async mode=>{
 const s=service({potluckKeyData:{routingMode:'pool',queueTimeoutMs:40000},CODEX_RATE_LIMIT_RETRY_DELAY_MS:1,CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS:1});
 const body={input:'offline',[REQUEST_ROUTING_MODE]:'legacy'};axios.request.mockRejectedValue(rateError());
 await expect(run(s,mode,body)).rejects.toMatchObject({isCodexRateLimit:true});expect(axios.request).toHaveBeenCalledTimes(2);
});

test.each([false,true])('request wait flag %s overrides cached service wait configuration',async enabled=>{
 const s=service({potluckKeyData:{routingMode:'pool',queueTimeoutMs:enabled?0:40000},CODEX_RATE_LIMIT_RETRY_DELAY_MS:1,CODEX_RATE_LIMIT_RETRY_MAX_DELAY_MS:1});
 axios.request.mockRejectedValue(rateError());
 await expect(run(s,'unary',{input:'offline',[REQUEST_ROUTING_MODE]:'pool',[REQUEST_POOL_WAIT_ENABLED]:enabled})).rejects.toMatchObject({isCodexRateLimit:true});
 expect(axios.request).toHaveBeenCalledTimes(enabled?1:2);
});

test.each(['unary','stream'])('%s abort during upstream call finalizes the audit attempt',async mode=>requestContext.run({},async()=>{
 const scope=getProviderLeaseScope(),body={input:'offline'};
 axios.request.mockImplementation(async()=>{scope.abortController.abort();throw rateError();});
 await expect(run(service(),mode,body)).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});
 expect(getRequestAttempts(body)).toEqual([expect.objectContaining({status:'client_aborted',completedAt:expect.any(String)})]);
}));

test.each(['unary','stream'])('B4 actual Codex %s adapter retains known quota failure while reporting abort',async mode=>requestContext.run({requestAudit:{}},async()=>{
 const scope=getProviderLeaseScope(),markCodexQuotaBucketUnhealthy=jest.fn();
 axios.request.mockImplementation(async()=>{scope.abortController.abort();const error=rateError();error.response.data={error:{type:'insufficient_quota',resets_in_seconds:432000}};throw error;});
 const res=Object.assign(new EventEmitter(),{writableEnded:false,headersSent:false,setHeader(){},writeHead(){},write(){return true;},end(){this.writableEnded=true;}});
 const manager={markCodexQuotaBucketUnhealthy,releaseAccountSlot:jest.fn(),markProviderUnhealthy:jest.fn()};
 await (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,service(), 'gpt-6-sol',{},'openai-codex-oauth','openai-codex-oauth','none',null,manager,'a',null,{CONFIG:{RATE_LIMIT_COOLDOWN_ENABLED:true}});
 expect(markCodexQuotaBucketUnhealthy).toHaveBeenCalledTimes(1);
 expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
}));

test.each(['text','edit-replay'])('tool throttle audit keeps structured code for %s',async mode=>requestContext.run({},async()=>{
 const code='tool_rate_limit_exceeded',body={input:'offline'};
 const error=Object.assign(new Error('synthetic'),{code:'ERR_BAD_REQUEST',response:{
  status:429,headers:{'retry-after':'2'},data:JSON.stringify({error:{code}})}});
 axios.request.mockRejectedValueOnce(error);
 const edit=mode==='edit-replay'?{signal:new AbortController().signal,onSend:jest.fn(),isReplay:true,
  hasSeen520:()=>true,responseStarted:()=>false,deadline:Date.now()+60000,minRemainingMs:500}:undefined;
 await expect(service().generateContent('gpt-6-sol',body,edit)).rejects.toMatchObject({
  skipRetry:true,shouldSwitchCredential:false,retryAfterMs:2000});
 expect(getRequestAttempts(body)).toEqual([expect.objectContaining({status:'error',errorCode:code,httpStatus:429})]);
 expect(axios.request).toHaveBeenCalledTimes(1);
}));

test('image edit abort finalizes its existing attempt',async()=>requestContext.run({},async()=>{
 const controller=new AbortController(),body={input:'offline'};
 axios.request.mockImplementation(async()=>{controller.abort();throw rateError();});
 const imageEdit={signal:controller.signal,onSend:jest.fn(),isReplay:false,hasSeen520:()=>false};
 await expect(service().generateContent('gpt-6-sol',body,imageEdit)).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});
 expect(getRequestAttempts(body)).toEqual([expect.objectContaining({status:'client_aborted',completedAt:expect.any(String)})]);
}));
