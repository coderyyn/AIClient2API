import {Readable} from 'node:stream';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import {CodexApiService} from '../src/providers/openai/codex-core.js';
import {getRequestAttempts} from '../src/utils/request-attempts.js';
import {reserveLunaInternalRetry} from '../src/runtime/luna-retry-guard.js';
import {REQUEST_ABORT_SIGNAL} from '../src/runtime/request-abort.js';
jest.mock('axios',()=>({request:jest.fn()}));
jest.mock('../src/runtime/luna-retry-guard.js',()=>({...jest.requireActual('../src/runtime/luna-retry-guard.js'),reserveLunaInternalRetry:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()}}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>null}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
const frame=e=>`data: ${JSON.stringify(e)}\n\n`;
const response=e=>({status:200,data:Readable.from([frame(e)])});
const overload={type:'response.failed',response:{status:'failed',output:[],usage:{input_tokens:7,output_tokens:0,total_tokens:7},error:{code:'server_is_overloaded',type:'service_unavailable_error',message:'synthetic overload'}}};
const success={type:'response.completed',response:{status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic'}]}]}};
afterEach(()=>{axios.request.mockReset();reserveLunaInternalRetry.mockReset();});
test.each(['denied','allowed','cancelled','rpm-failed','sol'])(
 'same-account retry admission precedes the second RPM debit: %s',async mode=>requestContext.run({},async()=>{
  const service=new CodexApiService({MODEL_PROVIDER:'openai-codex-oauth',uuid:'same-account',identity:'fixed',retryPolicy:'strict',
   potluckKeyData:{routingMode:'pool'},CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:3,CODEX_OVERLOAD_RETRY_DELAY_MS:0});
  service.isInitialized=true;service.accessToken='synthetic';service.isExpiryDateNear=()=>false;
  const rpm=jest.spyOn(service,'consumeProviderRpm').mockResolvedValue(undefined),release=jest.fn(async()=>{}),controller=new AbortController();
  const body={input:'synthetic',[REQUEST_ABORT_SIGNAL]:controller.signal};
  axios.request.mockResolvedValueOnce(response(overload)).mockResolvedValueOnce(response(success));
  reserveLunaInternalRetry.mockImplementation(async options=>{
   expect(options.providerUuid).toBe('same-account');expect(options.signal).toBeDefined();
   expect(rpm).toHaveBeenCalledTimes(1);expect(axios.request).toHaveBeenCalledTimes(1);
   if(mode==='cancelled')controller.abort();
   return {allowed:mode!=='denied',reason:'retry_amplification_budget',release};
  });
  if(mode==='rpm-failed')rpm.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('synthetic RPM'),{origin:'local_provider_rpm'}));
  try{
   const result=await service.generateContent(mode==='sol'?'gpt-6-sol':'gpt-6-luna',body).catch(e=>e);
   if(mode==='denied'){
    expect(result).toMatchObject({isCodexOverload:true,skipRetry:true,shouldSwitchCredential:false});
    expect(getRequestAttempts(body)).toHaveLength(1);expect(getRequestAttempts(body)[0].usage.total_tokens).toBe(7);
   }
   if(mode==='cancelled')expect(result.code).toBe('REQUEST_ABORTED');
   expect(axios.request).toHaveBeenCalledTimes(['allowed','sol'].includes(mode)?2:1);
   expect(rpm).toHaveBeenCalledTimes(['allowed','rpm-failed','sol'].includes(mode)?2:1);
   expect(reserveLunaInternalRetry).toHaveBeenCalledTimes(mode==='sol'?0:1);
   if(mode!=='sol')expect(release).toHaveBeenCalledTimes(1);
  }finally{service.stopCacheCleanup();}
 })
);
