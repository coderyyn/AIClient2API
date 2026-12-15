import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import requestContext from '../src/utils/context.js';
import {createRequestHandler} from '../src/handlers/request-handler.js';
import {handleContentGenerationRequest, ENDPOINT_TYPE} from '../src/utils/common.js';
import {activateLunaDeadline,withLunaDeadline} from '../src/runtime/luna-deadline.js';
import {handleAPIRequests} from '../src/services/api-manager.js';
import {getProviderLeaseScope,registerProviderLease} from '../src/runtime/provider-lease-scope.js';
import '../src/converters/register-converters.js';

const mockHooks=[];
jest.mock('open',()=>({__esModule:true,default:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),runWithContext:(_id,fn)=>fn()}}));
jest.mock('../src/ui-modules/auth.js',()=>({checkAuth:async()=>true}));
jest.mock('../src/services/ui-manager.js',()=>({handleUIApiRequests:async()=>false,serveStaticFiles:async()=>false}));
jest.mock('../src/services/api-manager.js',()=>({handleAPIRequests:jest.fn()}));
jest.mock('../src/services/service-manager.js',()=>({getProviderPoolManager:()=>null,getApiService:jest.fn(),getProviderStatus:jest.fn()}));
jest.mock('../src/utils/grok-assets-proxy.js',()=>({handleGrokAssetsProxy:jest.fn()}));
jest.mock('../src/core/config-manager.js',()=>({CONFIG:{},PROMPT_LOG_FILENAME:null}));
jest.mock('../src/providers/adapter.js',()=>({getRegisteredProviders:()=>['openai-codex-oauth'],isRegisteredProvider:type=>type==='openai-codex-oauth'}));
jest.mock('../src/core/plugin-manager.js',()=>({getPluginManager:()=>({isPublicRoute:()=>false,isPluginStaticPath:()=>false,
 executeRoutes:async()=>false,executeAuth:async()=>({authorized:true}),executeMiddleware:async()=>({handled:false}),
 executeHook:async(name,args)=>{mockHooks.push([name,args]);}})}));

class PendingResponse extends EventEmitter {
 constructor(){super();this.statusCode=200;this.headers={};this.headersSent=false;this.writableEnded=false;this.writableFinished=false;this.destroyed=false;}
 setHeader(name,value){this.headers[name]=value;}
 writeHead(status){this.statusCode=status;this.headersSent=true;return this;}
 write(){this.headersSent=true;return false;}
 end(body){this.body=body;this.writableEnded=true;return this;}
 destroy(){if(this.destroyed)return;this.destroyed=true;this.emit('close');}
}

test.each(['deadline','finish','close','error','early-error','unwritten'])('HTTP Luna clock survives content return until actual %s',async terminal=>{
 jest.useFakeTimers({doNotFake:['nextTick','setImmediate']});mockHooks.length=0;
 const res=new PendingResponse(), release=jest.fn(async()=>true), keyRelease=jest.fn(async()=>true);
 let store,done=false;
 const config={MODEL_PROVIDER:'openai-codex-oauth',UI_ENABLED:false,PROMPT_LOG_MODE:'none',potluckKeyData:{routingMode:'pool'}};
 handleAPIRequests.mockImplementationOnce(async(_method,_path,req,response,current)=>{
  store=requestContext.getStore();store.potluckKeyConcurrencyLease={release:keyRelease};
  await registerProviderLease(getProviderLeaseScope(),{release},{leaseId:'a',providerType:'openai-codex-oauth',uuid:'a'},'gpt-6-luna');
  if(terminal==='unwritten'){
   activateLunaDeadline({model:'gpt-6-luna'},current);
   await withLunaDeadline(()=>new Promise(()=>{}));
   return true;
  }
  await handleContentGenerationRequest(req,response,{generateContent:async()=>({model:'gpt-6-luna',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'synthetic'}]}]})},ENDPOINT_TYPE.OPENAI_RESPONSES,current,null,null,null);
  if(terminal==='early-error')response.emit('error',new Error('synthetic early downstream error'));
  return true;
 });
 const req=Object.assign(Readable.from([Buffer.from(JSON.stringify({model:'gpt-6-luna',input:'synthetic'}))]),{method:'POST',url:'/v1/responses',headers:{host:'localhost'},socket:{remoteAddress:'127.0.0.1'},complete:true});
 const running=createRequestHandler(config,null)(req,res).then(()=>{done=true;});
 try{
  await jest.advanceTimersByTimeAsync(10);
  if(res.statusCode!==200)throw new Error(res.body);
  expect(res.writableEnded).toBe(terminal!=='unwritten');
  if(terminal!=='early-error'){expect(done).toBe(false);expect(keyRelease).not.toHaveBeenCalled();}
  if(terminal==='finish'){res.writableFinished=true;res.emit('finish');}
  if(terminal==='close')res.destroy();
  if(terminal==='error')res.emit('error',new Error('synthetic downstream error'));
  await jest.advanceTimersByTimeAsync(110000);
  if(['deadline','unwritten'].includes(terminal)){
   expect(res.destroyed).toBe(true);expect(store.lunaDeadlineExpired).toBe(true);expect(res.statusCode).toBe(terminal==='unwritten'?504:200);
  }
  await running;
  expect(release).toHaveBeenCalledTimes(1);expect(keyRelease).toHaveBeenCalledTimes(1);
  if(['deadline','unwritten'].includes(terminal)){
   const completed=mockHooks.find(([name])=>name==='onRequestCompleted')[1];
   expect(completed.response).toMatchObject({httpStatus:terminal==='unwritten'?504:200,serverHttpStatus:504,clientAborted:false});
   expect(completed.errorClass).toBe('LUNA_DEADLINE_EXCEEDED');
  }else expect(store.lunaDeadlineExpired).not.toBe(true);
 }finally{
  if(!done){res.destroy();await running;}
  jest.useRealTimers();
 }
});
