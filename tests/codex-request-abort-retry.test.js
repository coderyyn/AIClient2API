import { EventEmitter } from 'events';
import { jest } from '@jest/globals';
import requestContext from '../src/utils/context.js';
import { PotluckKeyConcurrencyLimiter } from '../src/plugins/api-potluck/key-concurrency-limiter.js';
const mockSelect = jest.fn();
jest.mock('../src/services/service-manager.js', () => ({ getApiServiceWithFallback: (...args) => mockSelect(...args) }));
jest.mock('../src/utils/logger.js', () => ({ __esModule:true, default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null} }));
import { handleUnaryRequest, handleStreamRequest, handleError, applyProviderRateLimitCooldown } from '../src/utils/common.js';
class Response extends EventEmitter {
    constructor(){super();this.body='';this.writableEnded=false;this.headersSent=false;}
    writeHead(){this.headersSent=true;}
    write(value){this.body+=String(value);return true;}
    end(value=''){this.body+=String(value);this.writableEnded=true;}
    setHeader(){}
}
const type='openai-codex-oauth';
function limited(){return Object.assign(new Error('rate limited'),{response:{status:429,headers:{'retry-after':'0.1'}},origin:'upstream_codex',isCodexRateLimit:true,shouldSwitchCredential:true,skipErrorCount:true,details:{reason:'UPSTREAM_RATE_LIMIT'}});}
function pool(){return {releaseSlot:jest.fn(),releaseAccountSlot:jest.fn(),markProviderHealthy:jest.fn(),markProviderUnhealthy:jest.fn(),markProviderUnhealthyWithRecoveryTime:jest.fn(),markCodexRateLimitCooldown:jest.fn()};}
beforeEach(()=>mockSelect.mockReset());
test('unlimited aborted admission never reports key concurrency 429',async()=>{
 const c=new AbortController();c.abort();
 await expect(new PotluckKeyConcurrencyLimiter().acquire('test',{maxConcurrency:0,signal:c.signal})).resolves.toBeDefined();
});
test('bounded cancelled admission uses REQUEST_ABORTED',async()=>{
 const c=new AbortController();c.abort();
 await expect(new PotluckKeyConcurrencyLimiter().acquire('test',{maxConcurrency:1,signal:c.signal})).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});
});
test('handleError preserves client_aborted audit terminal',()=>requestContext.run({requestAudit:{terminal:{outcome:'client_aborted',errorClass:'client_aborted'}}},()=>{
 const res=new Response();handleError(res,limited());
 expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
}));
test.each(['unary','stream'])('%s pool switch releases account once before selection, retains key lease and skips fixed sleep',async mode=>{
 const manager=pool(),res=new Response(),keyRelease=jest.fn();
 const second= mode==='unary'?{generateContent:jest.fn().mockResolvedValue({id:'ok'})}:{async *generateContentStream(){yield {id:'ok',choices:[{delta:{content:'ok'},finish_reason:'stop'}]};}};
 const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(limited())}:{async *generateContentStream(){throw limited();}};
 const config={potluckKeyData:{routingMode:'pool',queueTimeoutMs:40000},_codexRouting:{routingMode:'pool',selectedProviderUuid:'a',selectedGroupId:null,actualProviderGroupId:null},CREDENTIAL_SWITCH_MAX_RETRIES:2};
 await requestContext.run({potluckKeyConcurrencyLease:{release:keyRelease}},async()=>{
  mockSelect.mockImplementation(async()=>{
   expect(manager.releaseAccountSlot).toHaveBeenCalledTimes(1);
   expect(keyRelease).not.toHaveBeenCalled();
   config._codexRouting.selectedProviderUuid='b';
   return {service:second,uuid:'b',actualProviderType:type,serviceConfig:{}};
  });
  const start=Date.now();
  await (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-5.5',{},type,type,'none',null,manager,'a',null,{CONFIG:config,maxRetries:2});
  expect(Date.now()-start).toBeLessThan(1000);
  expect(mockSelect).toHaveBeenCalledTimes(1);
  expect(manager.releaseAccountSlot.mock.calls).toEqual([[type,'a'],[type,'b']]);
  expect(keyRelease).not.toHaveBeenCalled();
 });
});
test.each(['unary','stream'])('%s disconnect during backoff cancels selection',async mode=>{
 const manager=pool(),res=new Response(),controller=new AbortController();
 const error=limited();error.nextRecoveryTime=new Date(Date.now()+1000).toISOString();
 const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
 await requestContext.run({requestAudit:{}},async()=>{
  const pending=(mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-5.5',{},type,type,'none',null,manager,'a',null,{CONFIG:{CODEX_GROUP_RATE_LIMIT_WAIT_MS:1000},abortSignal:controller.signal});
  setTimeout(()=>{controller.abort();res.emit('close');},20);
  await pending;
  expect(mockSelect).not.toHaveBeenCalled();
  expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
 });
});

test('stream with visible output never switches credentials on later 429',async()=>{
 const manager=pool(),res=new Response();
 const first={async *generateContentStream(){yield {id:'visible',choices:[{delta:{content:'first'},finish_reason:null}]};throw limited();}};
 await requestContext.run({},()=>handleStreamRequest(res,first,'gpt-5.5',{},type,type,'none',null,manager,'a',null,{CONFIG:{},maxRetries:3}));
 expect(res.body).toContain('first');expect(mockSelect).not.toHaveBeenCalled();expect(manager.releaseAccountSlot).toHaveBeenCalledTimes(1);
});
test.each(['unary','stream'])('%s response close alone cancels backoff without an external controller',async mode=>{
 const manager=pool(),res=new Response(),error=limited();error.nextRecoveryTime=new Date(Date.now()+1000).toISOString();
 const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
 await requestContext.run({requestAudit:{}},async()=>{
  const pending=(mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-5.5',{},type,type,'none',null,manager,'a',null,{CONFIG:{CODEX_GROUP_RATE_LIMIT_WAIT_MS:1000}});
  setTimeout(()=>res.emit('close'),20);await pending;
  expect(mockSelect).not.toHaveBeenCalled();expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
 });
});

describe('review regressions: cooldown and cancellation state',()=>{
 test.each(['unary','stream'])('%s cancelled local RPM rejection does not start fallback selection',async mode=>{
  const manager=pool(),res=new Response(),controller=new AbortController();
  const error=Object.assign(new Error('offline local rpm'),{origin:'local_provider_rpm',code:'PROVIDER_RPM_LIMIT_EXCEEDED',status:429});
  const fail=()=>{controller.abort();throw error;};
  const service=mode==='unary'?{generateContent:jest.fn(fail)}:{async *generateContentStream(){fail();}};
  await requestContext.run({requestAudit:{}},async()=>{
   await (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,service,'gpt-6-sol',{},type,type,'none',null,manager,'a',null,{CONFIG:{},abortSignal:controller.signal});
   expect(mockSelect).not.toHaveBeenCalled();expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
   expect(manager.releaseAccountSlot).toHaveBeenCalledTimes(1);
  });
 });
 test.each(['unary','stream'])('%s pool without waiting preserves baseline switch backoff',async mode=>{
  jest.useFakeTimers();
  try{
   const manager=pool(),res=new Response(),error=limited();
   const config={CODEX_GROUP_RATE_LIMIT_WAIT_MS:1000,_codexRouting:{routingMode:'pool',selectedProviderUuid:'a',selectedGroupId:null,actualProviderGroupId:null}};
   const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
   mockSelect.mockRejectedValue(new Error('offline selection stopped'));
   await requestContext.run({},async()=>{
    const pending=(mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-6-sol',{},type,type,'none',null,manager,'a',null,{CONFIG:config,maxRetries:1});
    await jest.advanceTimersByTimeAsync(999);expect(mockSelect).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);await pending;expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(manager.markCodexRateLimitCooldown).not.toHaveBeenCalled();
   });
  }finally{jest.useRealTimers();}
 });
 test.each(['0','-1','Wed, 01 Jan 2020 00:00:00 GMT',undefined,'garbage'])('B1 invalid Retry-After %s uses configured cooldown plus jitter',header=>{
  const manager=pool(),error=limited();error.response.headers={'retry-after':header};
  const random=jest.spyOn(Math,'random').mockReturnValue(0.5);
  const now=Date.now();
  applyProviderRateLimitCooldown({error,config:{potluckKeyData:{queueTimeoutMs:40000},RATE_LIMIT_COOLDOWN_ENABLED:true,RATE_LIMIT_COOLDOWN_MS:3000,RATE_LIMIT_COOLDOWN_JITTER_MS:5000,_codexRouting:{routingMode:'pool'}},providerPoolManager:manager,providerType:type,providerUuid:'a',requestedModel:'gpt-6-sol'});
  expect(manager.markCodexRateLimitCooldown.mock.calls[0][4].getTime()-now).toBeGreaterThanOrEqual(5500);
  random.mockRestore();
 });
 test('B1 quota reset is preserved for five days rather than capped at 300 seconds',()=>{
  const manager={...pool(),markCodexQuotaBucketUnhealthy:jest.fn()},error=limited();
  error.response.data={error:{type:'usage_limit_reached',resets_in_seconds:432000}};delete error.response.headers;
  const now=Date.now();
  applyProviderRateLimitCooldown({error,config:{potluckKeyData:{queueTimeoutMs:40000},RATE_LIMIT_COOLDOWN_ENABLED:true,_codexRouting:{routingMode:'pool'}},providerPoolManager:manager,providerType:type,providerUuid:'a',requestedModel:'gpt-6-sol'});
  expect(manager.markCodexQuotaBucketUnhealthy.mock.calls[0][4].getTime()-now).toBeGreaterThanOrEqual(432000000);
 });
 test.each(['unary','stream'])('B4 %s preserves provider marks after disconnect',async mode=>{
  for(const provider of [type,'openaiResponses-custom','gemini-cli-oauth','gemini-antigravity']){
   const manager={...pool(),markQuotaExhaustedUntilReset:jest.fn(()=>true),markCodexQuotaBucketUnhealthy:jest.fn()},res=new Response(),controller=new AbortController();
   const error=limited();error.response.data={error:{type:'insufficient_quota',code:'insufficient_quota',resets_in_seconds:432000}};
   const fail=()=>{controller.abort();throw error;};
   const service=mode==='unary'?{generateContent:jest.fn(fail)}:{async *generateContentStream(){fail();}};
   await requestContext.run({requestAudit:{}},async()=>{
    await (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,service,'gpt-6-sol',{},provider,provider,'none',null,manager,'a',null,{CONFIG:{RATE_LIMIT_COOLDOWN_ENABLED:true},abortSignal:controller.signal});
    expect(provider===type?manager.markCodexQuotaBucketUnhealthy:manager.markQuotaExhaustedUntilReset).toHaveBeenCalledTimes(1);
    expect(requestContext.get('requestAudit').terminal.outcome).toBe('client_aborted');
   });
  }
 });
 test.each(['unary','stream'])('B1 %s pool retry obeys maxRetries',async mode=>{
  const manager=pool(),res=new Response(),error=limited();
  const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
  mockSelect.mockRejectedValue(new Error('offline selection stopped at budget boundary'));
  // Start at the cap: a pool retry must not initiate any further selection.
  await requestContext.run({},()=> (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-6-sol',{},type,type,'none',null,manager,'a',null,{CONFIG:{potluckKeyData:{queueTimeoutMs:40000},_codexRouting:{routingMode:'pool',selectedProviderUuid:'a',selectedGroupId:null,actualProviderGroupId:null}},currentRetry:1,maxRetries:1}));
  expect(mockSelect).not.toHaveBeenCalled();
 });
 test.each(['unary','stream'])('B1 %s pool retry respects exhausted upstream and time budgets',async mode=>{
  for(const budget of ['attempts','window']){
   const manager=pool(),res=new Response(),error=limited();
   const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
   const config={MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1,CODEX_RETRY_MAX_DURATION_MS:100,potluckKeyData:{queueTimeoutMs:40000},_codexRouting:{routingMode:'pool',selectedProviderUuid:'a',selectedGroupId:null,actualProviderGroupId:null}};
   if(budget==='window')config.MAX_UPSTREAM_ATTEMPTS_PER_REQUEST=3;
   await requestContext.run({},()=> (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-6-sol',{},type,type,'none',null,manager,'a',null,{CONFIG:config,retryStartedAt:Date.now()-1000,maxRetries:5}));
   expect(mockSelect).not.toHaveBeenCalled();
  }
 });
 test.each(['unary','stream'])('B1 %s releases a selected account if the retry window expired while waiting',async mode=>{
  jest.useFakeTimers();
  try{
   const manager=pool(),res=new Response(),error=limited(),next=jest.fn();
   const first=mode==='unary'?{generateContent:jest.fn().mockRejectedValue(error)}:{async *generateContentStream(){throw error;}};
   const config={CODEX_RETRY_MAX_DURATION_MS:100,potluckKeyData:{queueTimeoutMs:40000},_codexRouting:{routingMode:'pool',selectedProviderUuid:'a',selectedGroupId:null,actualProviderGroupId:null}};
   mockSelect.mockImplementation(async()=>{await new Promise(r=>setTimeout(r,150));config._codexRouting.selectedProviderUuid='b';return {service:{generateContent:next,generateContentStream:next},uuid:'b',actualProviderType:type};});
   await requestContext.run({},async()=>{
    const pending=(mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first,'gpt-6-sol',{},type,type,'none',null,manager,'a',null,{CONFIG:config,retryStartedAt:Date.now(),maxRetries:2});
    await jest.advanceTimersByTimeAsync(200);await pending;
    expect(next).not.toHaveBeenCalled();expect(manager.releaseAccountSlot.mock.calls).toEqual([[type,'a'],[type,'b']]);
   });
  }finally{jest.useRealTimers();}
 });
});
