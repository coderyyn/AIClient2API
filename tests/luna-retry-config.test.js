import { Readable } from 'node:stream';
import { CONFIG, initializeConfig } from '../src/core/config-manager.js';
import { handleGetConfig, handleUpdateConfig, reloadConfig } from '../src/ui-modules/config-api.js';
import { normalizeLunaRetryConfig, lunaRetrySettings } from '../src/runtime/luna-retry-config.js';
import { buildCodexRuntimeConfigEvent, applyCodexRuntimeConfigEvent, resetCodexRuntimeConfigSyncForTests, CODEX_RUNTIME_CONFIG_SYNC_TYPE } from '../src/runtime/codex-runtime-config-sync.js';
import { atomicWriteFile } from '../src/utils/file-lock.js';
const mockFiles=new Map();
jest.mock('fs',()=>{
    const actual=jest.requireActual('fs');
    return {...actual,existsSync:p=>mockFiles.has(p),readFileSync:(p,...args)=>mockFiles.has(p)?mockFiles.get(p):actual.readFileSync(p,...args),
        promises:{...actual.promises,readFile:async p=>{if(mockFiles.has(p))return mockFiles.get(p);throw Object.assign(new Error('synthetic absent'),{code:'ENOENT'});}}};
});
jest.mock('../src/utils/file-lock.js',()=>({withFileLock:jest.requireActual('../src/utils/file-lock.js').withFileLock,atomicWriteFile:jest.fn(async(p,text)=>mockFiles.set(p,text)),atomicWriteFileSync:jest.fn()}));
jest.mock('../src/utils/logger.js',()=>({__esModule:true,default:{info:jest.fn(),warn:jest.fn(),error:jest.fn(),debug:jest.fn(),initialize:jest.fn(),cleanupOldLogs:jest.fn()}}));
jest.mock('../src/ui-modules/event-broadcast.js',()=>({broadcastEvent:jest.fn()}));
jest.mock('../src/ui-modules/auth.js',()=>({validateCredentials:async()=>false}));
jest.mock('../src/services/service-manager.js',()=>({initApiService:jest.fn(),getProviderPoolManager:()=>null}));
jest.mock('../src/providers/adapter.js',()=>({serviceInstances:{},getRegisteredProviders:()=>[],getServiceAdapter:jest.fn(),invalidateServiceAdapter:jest.fn()}));

let previous,role,send;
const response=()=>({writeHead:jest.fn(),end:jest.fn()});
const request=body=>{const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.headers={};return req;};
beforeEach(()=>{
    previous={...CONFIG};role=process.env.RUNTIME_WORKER_ROLE;send=process.send;
    for(const key of Object.keys(CONFIG))delete CONFIG[key];
    mockFiles.clear();mockFiles.set('configs/config.json','{}');
    process.env.RUNTIME_WORKER_ROLE='control';process.send=jest.fn();
    resetCodexRuntimeConfigSyncForTests();jest.clearAllMocks();
});
afterEach(()=>{
    for(const key of Object.keys(CONFIG))delete CONFIG[key];Object.assign(CONFIG,previous);
    if(role===undefined)delete process.env.RUNTIME_WORKER_ROLE;else process.env.RUNTIME_WORKER_ROLE=role;
    process.send=send;
});

test.each([undefined,null,{},{egressMode:'shadow',budgetMode:'shadow'}])('missing retry exit preference defaults to prefer without being written back %p',value=>{
    expect(lunaRetrySettings({lunaRetry:value}).retryEgressMode).toBe('prefer');
    expect(normalizeLunaRetryConfig(value)||{}).not.toHaveProperty('retryEgressMode');
    expect(lunaRetrySettings({lunaRetry:{...value,retryEgressMode:'off'}}).retryEgressMode).toBe('off');
});

test.each([undefined,null,{}])('missing file settings never implicitly enable health or budget policies %p',value=>{
    expect(lunaRetrySettings({lunaRetry:value})).toMatchObject({egressMode:'off',budgetMode:'off'});
});

test.each([false,'enforce',[],{egressMode:true},{egressMode:'ENFORCE'},{budgetMode:'enforce',retryBurst:99},{budgetMode:'enforce',maxRetryRatio:'0.1'},{budgetMode:'enforce',unknown:true}])('invalid file settings turn every policy off %p',value=>{
    const settings=lunaRetrySettings({lunaRetry:value});
    expect(settings.egressMode).toBe('off');expect(settings.budgetMode).toBe('off');expect(settings.retryEgressMode).toBe('off');
});

test.each([false,[],{budgetMode:'on'},{retryEgressMode:'enforce'},{egressMode:'enforce',failureAccounts:1},{budgetMode:'enforce',retryBurst:1.5},{maxCooldownMs:1000,cooldownMs:2000},
    {windowMs:1000.5},{cooldownMs:1000.5},{maxCooldownMs:1000.5},{redisTimeoutMs:20.5},{probeTtlMs:1000.5}])('invalid API value %p rejects before changing any config or file',async value=>{
    const config={MAX_ERROR_COUNT:10,lunaRetry:{egressMode:'shadow'}};
    const original=JSON.stringify(config),files=[...mockFiles.entries()],res=response();
    await handleUpdateConfig(request({MAX_ERROR_COUNT:99,lunaRetry:value}),res,config);
    expect(res.writeHead.mock.calls[0][0]).toBe(400);
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('invalid_luna_retry_config');
    expect(JSON.stringify(config)).toBe(original);expect([...mockFiles.entries()]).toEqual(files);
    expect(process.send).not.toHaveBeenCalled();
});

test('unrelated save and config GET preserve the file-managed policy without adding UI controls',async()=>{
    const config={lunaRetry:{egressMode:'shadow',budgetMode:'enforce',maxRetryRatio:0.2}};
    const res=response();await handleUpdateConfig(request({MAX_ERROR_COUNT:8}),res,config);
    expect(res.writeHead.mock.calls[0][0]).toBe(200);
    const expected=normalizeLunaRetryConfig(config.lunaRetry);
    expect(JSON.parse(mockFiles.get('configs/config.json')).lunaRetry).toEqual(expected);
    const get=response();await handleGetConfig({},get,config);
    expect(JSON.parse(get.end.mock.calls[0][0]).lunaRetry).toEqual(expected);
});

test('serialized control update synchronizes a detached validated policy and null resets execution state',async()=>{
    const config={},res=response();
    await handleUpdateConfig(request({lunaRetry:{budgetMode:'enforce'}}),res,config);
    const event=JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    const worker={};expect(applyCodexRuntimeConfigEvent(event,worker).applied).toBe(true);
    expect(lunaRetrySettings(worker)).toMatchObject({egressMode:'off',budgetMode:'enforce'});
    config.lunaRetry.budgetMode='off';expect(worker.lunaRetry.budgetMode).toBe('enforce');
    await handleUpdateConfig(request({lunaRetry:null}),response(),config);
    const reset=JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    expect(reset.resetLunaRetry).toBe(true);expect(applyCodexRuntimeConfigEvent(reset,worker).applied).toBe(true);
    expect(worker).not.toHaveProperty('lunaRetry');expect(JSON.parse(mockFiles.get('configs/config.json'))).not.toHaveProperty('lunaRetry');
});

test('disk removal on reload resets both control and execution; malformed disk cannot activate policy',async()=>{
    mockFiles.set('configs/config.json',JSON.stringify({lunaRetry:{egressMode:'enforce',budgetMode:'enforce'}}));
    await initializeConfig([], 'configs/config.json');
    const worker={};applyCodexRuntimeConfigEvent(buildCodexRuntimeConfigEvent(CONFIG),worker);
    expect(worker.lunaRetry.egressMode).toBe('enforce');
    mockFiles.set('configs/config.json','{}');await reloadConfig();
    expect(CONFIG.lunaRetry).toBeUndefined();
    const reset=JSON.parse(JSON.stringify(process.send.mock.calls.at(-1)[0]));
    expect(reset.resetLunaRetry).toBe(true);applyCodexRuntimeConfigEvent(reset,worker);
    expect(worker).not.toHaveProperty('lunaRetry');
    mockFiles.set('configs/config.json',JSON.stringify({lunaRetry:{budgetMode:'enforce',maxRetryRatio:'oops'}}));
    await reloadConfig();expect(lunaRetrySettings(CONFIG)).toMatchObject({egressMode:'off',budgetMode:'off'});
});

test('older partial events preserve policy, stale resets are ignored, and malformed new policy fails closed',()=>{
    const worker={lunaRetry:normalizeLunaRetryConfig({budgetMode:'enforce'})};
    const old={type:CODEX_RUNTIME_CONFIG_SYNC_TYPE,revision:1,config:{CODEX_CLOAKING_ENABLED:false}};
    expect(applyCodexRuntimeConfigEvent(old,worker).applied).toBe(true);expect(worker.lunaRetry.budgetMode).toBe('enforce');
    expect(applyCodexRuntimeConfigEvent({...old,resetLunaRetry:true},worker).applied).toBe(false);
    expect(worker.lunaRetry.budgetMode).toBe('enforce');
    applyCodexRuntimeConfigEvent({...old,revision:2,config:{lunaRetry:{budgetMode:true}}},worker);
    expect(lunaRetrySettings(worker)).toMatchObject({egressMode:'off',budgetMode:'off'});
});

test('inherited mode/policy properties cannot implicitly enable a missing rollout field',()=>{
    expect(lunaRetrySettings({lunaRetry:Object.create({egressMode:'enforce',budgetMode:'enforce'})}))
        .toMatchObject({egressMode:'off',budgetMode:'off'});
    const inherited=Object.create({lunaRetry:{budgetMode:'enforce'}});
    expect(buildCodexRuntimeConfigEvent(inherited).config).not.toHaveProperty('lunaRetry');
    const worker={};applyCodexRuntimeConfigEvent({type:CODEX_RUNTIME_CONFIG_SYNC_TYPE,revision:Date.now()+100,config:inherited},worker);
    expect(worker).not.toHaveProperty('lunaRetry');
});

test('concurrent real request snapshots cannot resurrect a null-reset policy during an unrelated save',async()=>{
    CONFIG.lunaRetry=normalizeLunaRetryConfig({budgetMode:'enforce'});
    const firstSnapshot={...CONFIG},staleSnapshot={...CONFIG},worker={...CONFIG};
    let release,entered;const gate=new Promise(resolve=>{release=resolve;});const writing=new Promise(resolve=>{entered=resolve;});
    atomicWriteFile.mockImplementationOnce(async(p,text)=>{entered();await gate;mockFiles.set(p,text);});
    const first=handleUpdateConfig(request({lunaRetry:null}),response(),firstSnapshot);
    await writing;
    const secondRes=response(),second=handleUpdateConfig(request({MAX_ERROR_COUNT:17}),secondRes,staleSnapshot);
    release();await Promise.all([first,second]);
    for(const [event]of process.send.mock.calls)applyCodexRuntimeConfigEvent(JSON.parse(JSON.stringify(event)),worker);
    expect(secondRes.writeHead.mock.calls[0][0]).toBe(200);
    expect(JSON.parse(mockFiles.get('configs/config.json')).MAX_ERROR_COUNT).toBe(17);
    expect(JSON.parse(mockFiles.get('configs/config.json'))).not.toHaveProperty('lunaRetry');
    expect(CONFIG.lunaRetry).toBeUndefined();expect(worker.lunaRetry).toBeUndefined();
});
