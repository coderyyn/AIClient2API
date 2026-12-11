import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import {randomUUID} from 'node:crypto';
import axios from 'axios';
import {RedisRespClient} from '../src/runtime/redis-resp-client.js';
import {RedisLeaseCoordinator} from '../src/runtime/redis-lease-coordinator.js';
import {providerRpmState} from '../src/runtime/provider-rpm.js';
import context from '../src/utils/context.js';
import { REQUEST_ABORT_SIGNAL } from '../src/runtime/request-abort.js';
let mockManager;
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('axios',()=>({request:jest.fn()}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>mockManager}));
jest.mock('../src/auth/oauth-handlers.js',()=>({refreshCodexTokensWithRetry:jest.fn()}));
jest.mock('../src/utils/proxy-utils.js',()=>({configureTLSSidecar:c=>c,isTLSSidecarEnabledForProvider:()=>false,getProxyConfigForProvider:()=>null}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),getCurrentRequestId:()=>null}}));
const suite = process.env.RPM_TEST_REDIS_PORT ? describe : describe.skip;
const type = 'openai-codex-oauth';
const observations = [];
suite('request attempt reservations with real isolated Redis RPM', () => {
 let redis, coordination, config, services;
 beforeEach(async () => {
  axios.request.mockReset(); services = [];
  redis = new RedisRespClient({port:Number(process.env.RPM_TEST_REDIS_PORT)});
  const epoch = `reservation-${randomUUID()}`;
  coordination = new RedisLeaseCoordinator({redis,epoch,workerId:'reservation',providerRpmNamespace:`aiclient2api:${epoch}:rpm`});
  config = {MODEL_PROVIDER:type,uuid:'synthetic',retryPolicy:'strict',MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1,rpmLimit:20,nonLunaRpmLimit:20,lunaRpmLimit:20};
  mockManager = {coordination,providerStatus:{[type]:[{config}]}};
  await coordination.synchronize();
  await redis.command(['SET',coordination.providerRpmNamespace+':epoch','0']);
 });
 afterEach(async () => {
  for (const api of services) api.stopCacheCleanup();
  for (const timer of coordination.renewTimers.values()) clearInterval(timer);
  const owned = await redis.command(['KEYS',`${coordination.namespace}:*`]);
  if (owned.length) await redis.command(['DEL',...owned]);
  expect(await redis.command(['KEYS',`${coordination.providerRpmNamespace}:*`])).toEqual([]);
  expect((await coordination.listProviderLeases()).total).toBe(0);
  await redis.close();
 });
 afterAll(() => {
  if (process.env.EGRESS_TEST_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.EGRESS_TEST_EVIDENCE_DIR, 'rpm-observations.json'),JSON.stringify(observations,null,2));
 });
 function adapter(cap = 1) {
  const a = new CodexApiServiceAdapter({...config,MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:cap});
  const api = a.codexApiService; api.isInitialized = true; api.isExpiryDateNear = () => false; services.push(api);return a;
 }
 function edit(extra = {}) { return {signal:new AbortController().signal,responseStarted:()=>false,deadline:Date.now()+120000,
  minRemainingMs:60000,onSend:jest.fn(),on520:jest.fn(),hasSeen520:()=>false,...extra}; }
 function reply(model,stream) {
  const data = model === 'gpt-image-2.6' ? (stream ? 'data: {"type":"image_generation.completed","b64_json":"AA=="}\n\n' : {data:[{b64_json:'AA=='}]})
   : 'data: {"type":"response.completed","response":{"output":[]}}\n\n';
  return {status:200,data:stream?Readable.from([data]):data};
 }
 async function run(a,model,stream,options) {
  if(stream) { for await(const _event of a.generateContentStream(model,{input:'synthetic',[REQUEST_ABORT_SIGNAL]:options?.signal})) {} }
  else return a.generateContent(model,{input:'synthetic'},options);
 }
 async function rpm(model) { return providerRpmState(coordination,type,config.uuid,20,false,{group:model==='gpt-image-2'?'luna':'nonLuna',limit:20}); }
 test.each(['gpt-image-2','gpt-image-2.6'].flatMap(m=>[1,2].flatMap(c=>[false,true].flatMap(stream=>[false,true].map(cross=>[m,c,stream,cross])))))
 ('parallel %s cap%s stream=%s crossAdapter=%s',async(model,cap,stream,cross)=>{
  const a=adapter(cap),b=cross?adapter(cap):a, options=edit();
  // Both HTTP sends must be able to enter before either response completes (no HTTP serialization).
  let release; const pending = new Promise(r=>release=r); let entered=0;
  axios.request.mockImplementation(async()=>{ entered++; if(entered===cap) release(); await pending; return reply(model,stream); });
  await context.run({},async()=>{
   const results=await Promise.allSettled([run(a,model,stream,options),run(b,model,stream,options)]);
   expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(cap);
   for(const result of results.filter(r=>r.status==='rejected')) expect(result.reason).toMatchObject({code:'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED',skipRetry:true,shouldSwitchCredential:false});
   expect(axios.request).toHaveBeenCalledTimes(cap); expect(context.get('upstreamAttempts')).toBe(cap);
   expect(context.get('upstreamAttemptReservations')).toBe(0);
   if(!stream) expect(options.onSend).toHaveBeenCalledTimes(cap);
   const state=await rpm(model); expect(state.used).toBe(cap);expect(state.groupUsed).toBe(cap);
   observations.push({model,cap,stream,cross,sends:entered,attempts:context.get('upstreamAttempts'),reserved:context.get('upstreamAttemptReservations'),rpm:state});
  });
 });
 test.each(['gpt-image-2','gpt-image-2.6'].flatMap(m=>['cancel','rpm-rejected','onSend','deadline','response-started'].flatMap(kind=>(['cancel','rpm-rejected'].includes(kind)?[false,true]:[false]).map(stream=>[m,kind,stream]))))
 ('%s releases reservation on %s stream=%s without replay',async(model,kind,stream)=>{
  const a=adapter(),api=a.codexApiService,abort=new AbortController(); const options=edit({signal:abort.signal});
  if(kind==='onSend') options.onSend.mockImplementation(()=>{throw Object.assign(new Error('synthetic edit gate'),{code:'EDIT_GATE_REJECTED'});});
  if(kind==='deadline') Object.assign(options,{isReplay:true,deadline:Date.now(),hasSeen520:()=>true});
  if(kind==='response-started') Object.assign(options,{isReplay:true,responseStarted:()=>true,hasSeen520:()=>true});
  const original=coordination._eval.bind(coordination);
  if(kind==='cancel') coordination._eval=async(...args)=>{const result=await original(...args); if(args[0]==='provider-rpm' && args[2]?.[2]==='consume') abort.abort(); return result;};
  // Exhaust the actual RPM group before the test request; its rejected debit must not add entries.
  if(kind==='rpm-rejected') { config.rpmLimit=1;config.nonLunaRpmLimit=1;config.lunaRpmLimit=1;
   api.config.rpmLimit=1;api.config.nonLunaRpmLimit=1;api.config.lunaRpmLimit=1;
   await api.consumeProviderRpm(model === 'gpt-image-2' ? 'gpt-6-luna' : model); }
  axios.request.mockImplementation(async()=>reply(model,false));
  await context.run({},async()=>{
   const result=await run(a,model,stream,options).then(()=>null,e=>e);
   expect(result).toBeTruthy(); expect(axios.request).not.toHaveBeenCalled();
   expect(context.get('upstreamAttempts')||0).toBe(0);expect(context.get('upstreamAttemptReservations')).toBe(0);
   expect(result.shouldSwitchCredential).not.toBe(true); expect(result.skipRetry).toBe(true);
   if(kind==='rpm-rejected') expect(result).toMatchObject({code:'PROVIDER_RPM_LIMIT_EXCEEDED',skipRetry:true,shouldSwitchCredential:false});
   if(kind==='cancel') expect(result).toMatchObject({code:'REQUEST_ABORTED',status:499,skipRetry:true});
   const state=await rpm(model);expect(state.used).toBe(1);expect(state.groupUsed).toBe(1);
   observations.push({model,kind,stream,sends:0,attempts:0,reserved:context.get('upstreamAttemptReservations'),rpm:state,code:result.code});
  });
 });
 test.each(['gpt-image-2','gpt-image-2.6'])('%s budget rejected before RPM has zero debit',async model=>{
  const a=adapter();axios.request.mockImplementation(async()=>reply(model,false));
  await context.run({upstreamAttempts:1},async()=>{
   await expect(run(a,model,false,edit())).rejects.toMatchObject({code:'UPSTREAM_ATTEMPT_LIMIT_EXCEEDED',skipRetry:true,shouldSwitchCredential:false});
   expect(axios.request).not.toHaveBeenCalled();const state=await rpm(model);expect(state.used).toBe(0);expect(state.groupUsed).toBe(0);
   expect(context.get('upstreamAttemptReservations')||0).toBe(0);observations.push({model,kind:'budget-rejected',sends:0,rpm:state});
  });
 });
 test('reservation commit/release are idempotent, context-free state fallback is bounded',()=>{
  const a=adapter(),api=a.codexApiService,state={policy:{retryPolicy:'strict',config:api.config}};
  const first=api.reserveStrictAttempt(state,'gpt-image-2.6');
  expect(()=>api.reserveStrictAttempt(state,'gpt-image-2.6')).toThrow('Total upstream attempt limit');
  first.release();first.release();first.commit();expect(state.upstreamAttemptReservations).toBe(0);expect(state.upstreamAttempts).toBeUndefined();
  const second=api.reserveStrictAttempt(state,'gpt-image-2.6');second.commit();second.commit();second.release();
  expect(state.upstreamAttemptReservations).toBe(0);expect(state.dispatchedAttempts).toBe(1);expect(state.upstreamAttempts).toBe(1);
 });
});
