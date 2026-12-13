import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { captureOfficialDirectEntry, getOfficialDirectModelList } from '../src/services/openai-official-direct.js';
jest.mock('../src/utils/tls-sidecar.js',()=>({getTLSSidecar:()=>({isReady:()=>false})}));
jest.mock('axios',()=>({request:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn()}}));
let count=0;
async function catalog(overrides={},selectedMutation=null){
 const type='openaiResponses-custom';const p={uuid:'fixture-'+(++count),isHealthy:true,OPENAI_API_KEY:'fixture-upstream',OPENAI_BASE_URL:'https://api.openai.com/v1',supportedModels:['old-model'],...overrides};
 const config={MODEL_PROVIDER:type,potluckApiKey:'fixture-caller',potluckKeyData:{id:'fixture-caller',enabled:true,routingMode:'pool'},...overrides};
 const manager={globalConfig:config,providerStatus:{[type]:[{config:p}]},selectProvider:async()=>{selectedMutation?.(p,config);return p;},_findProvider:()=>({config:p})};
 return requestContext.run({},async()=>{captureOfficialDirectEntry(config,{header:type,normalizedPath:'/v1/models'},()=>true);return getOfficialDirectModelList(config,manager);});
}
beforeEach(()=>{axios.request.mockReset().mockResolvedValue({data:{data:[{id:'fixture-model'}]}});});
test('configured global proxy is preserved on directory transport',async()=>{
 await catalog({PROXY_URL:'http://127.0.0.1:19999',PROXY_ENABLED_PROVIDERS:['openaiResponses-custom']});
 expect(axios.request).toHaveBeenCalledTimes(1);const cfg=axios.request.mock.calls[0][0];expect(cfg.proxy).toBe(false);expect(cfg.httpsAgent).toBeDefined();expect(cfg.maxRedirects).toBe(0);
});
test('configured provider-bound proxy is preserved on directory transport',async()=>{
 await catalog({ipNodeProxy:{getProxyUrl:()=> 'socks5://127.0.0.1:19998'}});expect(axios.request.mock.calls[0][0].httpsAgent).toBeDefined();
});
test.each([
 {PROXY_URL:'malformed-proxy',PROXY_ENABLED_PROVIDERS:['openaiResponses-custom']},
 {PROXY_ID:'fixture-missing'},
 {ipNodeProxy:{getProxyUrl:()=>{throw new Error('fixture-private-binding-error');}}},
 {TLS_SIDECAR_ENABLED:true,TLS_SIDECAR_ENABLED_PROVIDERS:['openaiResponses-custom']}
])('unsatisfied configured transport rejects before outbound (%p)',async overrides=>{
 await expect(catalog(overrides)).rejects.toBeDefined();expect(axios.request).not.toHaveBeenCalled();
});
test('disabled proxy retains direct policy without environment fallback',async()=>{
 await catalog({PROXY_URL:'http://127.0.0.1:19999',PROXY_ENABLED_PROVIDERS:['another-provider']});const cfg=axios.request.mock.calls[0][0];expect(cfg.proxy).toBe(false);expect(cfg.httpsAgent).toBeUndefined();
});

test('incremental: catalog preserves selected custom proxy pool file exactly as POST',async()=>{
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'official-proxy-file-'));const originalCwd=process.cwd();
 const configured=path.join(dir,'custom.json');const defaultFile=path.join(dir,'configs','proxy-pools.json');fs.mkdirSync(path.join(dir,'configs'));
 fs.writeFileSync(configured,JSON.stringify([{id:'fixture-proxy',url:'http://127.0.0.1:19992',enabled:true}]));fs.writeFileSync(defaultFile,JSON.stringify([{id:'fixture-proxy',url:'http://127.0.0.1:19991',enabled:true}]));process.chdir(dir);
 try{const overrides={PROXY_ID:'fixture-proxy',PROXY_POOLS_FILE_PATH:configured};const utils=await import('../src/utils/proxy-utils.js');const post=utils.getRequiredProxyConfigForProvider(overrides,'openaiResponses-custom');await catalog(overrides);expect(Number(post.httpsAgent.proxy.port)).toBe(19992);expect(axios.request.mock.calls[0][0].httpsAgent.proxy.port).toBe(post.httpsAgent.proxy.port);}finally{process.chdir(originalCwd);fs.rmSync(configured);fs.rmSync(defaultFile);fs.rmdirSync(path.join(dir,'configs'));fs.rmdirSync(dir);}
});

test.each(['path','contents'])('incremental: directory refuses selected proxy %s hot changes before outbound',async change=>{
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'official-proxy-change-'));const a=path.join(dir,'a.json');const b=path.join(dir,'b.json');
 const entry=port=>JSON.stringify([{id:'fixture-proxy',url:`http://127.0.0.1:${port}`,enabled:true}]);fs.writeFileSync(a,entry(19992));fs.writeFileSync(b,entry(19993));
 try{await expect(catalog({PROXY_ID:'fixture-proxy',PROXY_POOLS_FILE_PATH:a},node=>{if(change==='path')node.PROXY_POOLS_FILE_PATH=b;else fs.writeFileSync(a,entry(19994));})).rejects.toMatchObject({code:'OFFICIAL_OPENAI_ROUTE_CHANGED'});expect(axios.request).not.toHaveBeenCalled();}finally{fs.rmSync(a);fs.rmSync(b);fs.rmdirSync(dir);}
});

test.each(['path','contents'])('incremental: directory drops a response if proxy %s changed in flight',async change=>{
 const fs=await import('node:fs');const os=await import('node:os');const path=await import('node:path');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'official-proxy-flight-'));const a=path.join(dir,'a.json');const b=path.join(dir,'b.json');const entry=port=>JSON.stringify([{id:'fixture-proxy',url:`http://127.0.0.1:${port}`,enabled:true}]);fs.writeFileSync(a,entry(19992));fs.writeFileSync(b,entry(19993));let selected;
 axios.request.mockImplementationOnce(async()=>{if(change==='path')selected.PROXY_POOLS_FILE_PATH=b;else fs.writeFileSync(a,entry(19994));return {data:{data:[{id:'fixture-private-directory'}]}};});
 try{await expect(catalog({PROXY_ID:'fixture-proxy',PROXY_POOLS_FILE_PATH:a},node=>{selected=node;})).rejects.toMatchObject({code:'OFFICIAL_OPENAI_ROUTE_CHANGED'});expect(axios.request).toHaveBeenCalledTimes(1);}finally{fs.rmSync(a);fs.rmSync(b);fs.rmdirSync(dir);}
});
