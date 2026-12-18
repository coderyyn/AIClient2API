import http from 'node:http';
import os from 'node:os';
import sharp from 'sharp';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import mockRequestContext from '../src/utils/context.js';
import { getProviderLeaseScope, registerProviderLease, releaseProviderLease } from '../src/runtime/provider-lease-scope.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative } from '../src/services/service-manager.js';
import { extractUsage, mergeAttemptUsage } from '../src/utils/usage-normalizer.js';
import { runtimeImageCapacity } from '../src/runtime/runtime-image-capacity.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import '../src/converters/register-converters.js';

// Run only in a source-only snapshot with no live configs/credentials and no
// external network interface. Do not enable this on a normal workstation.
const isolated = process.env.CORE_BUSINESS_HTTP_ISOLATED === 'true';
const suite = isolated ? describe : describe.skip;
const mockHooks = [];
let mockEntry;
jest.mock('open', () => ({ __esModule:true, default:jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule:true, default:{
    info:jest.fn(), warn:jest.fn(), error:jest.fn(), debug:jest.fn(),
    getCurrentRequestId:()=>null, runWithContext:(_id, fn)=>fn()
} }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry:jest.fn() }));
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth:async()=>true }));
jest.mock('../src/services/ui-manager.js', () => ({ handleUIApiRequests:async()=>false, serveStaticFiles:async()=>false }));
jest.mock('../src/utils/grok-assets-proxy.js', () => ({ handleGrokAssetsProxy:jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG:{}, PROMPT_LOG_FILENAME:null }));
// Selection is synthetic; adapter transport, conversions, HTTP completion,
// request-attempt accounting and the request lease scope remain real.
let mockActivePool;
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager:()=>mockActivePool,
    getApiService:jest.fn(), getProviderStatus:jest.fn(), getApiServiceWithFallback:jest.fn(), getCodexNoContentAlternative:jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar:c=>c, configureAxiosProxy:c=>c,
    isTLSSidecarEnabledForProvider:()=>false, getProxyConfigForProvider:()=>null }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager:()=>({
    isPublicRoute:()=>false, isPluginStaticPath:()=>false, executeRoutes:async()=>false,
    executeAuth:async()=>({authorized:true}), executeMiddleware:async()=>{mockEntry?.();return {handled:false};},
    executeHook:async(name, args)=>{mockHooks.push({name,args,store:mockRequestContext.getStore()});}
}) }));

const TYPE='openai-codex-oauth', UUID='synthetic-core-account';
const usage={input_tokens:10,output_tokens:5,total_tokens:15};
const frame=e=>'data: '+JSON.stringify(e)+'\n\n';
const completed=(model, output)=>({type:'response.completed',response:{
    id:'resp_synthetic_core',object:'response',status:'completed',model,output,usage
}});
const message=text=>({id:'msg_synthetic',type:'message',role:'assistant',status:'completed',
    content:[{type:'output_text',text,annotations:[]}]});
async function until(predicate) {
    for(let i=0;i<200;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}
    throw new Error('Core HTTP completion/release did not settle');
}

suite('core business HTTP / offline synthetic upstream',()=>{
    let f;
    beforeAll(()=>{
        if(Object.values(os.networkInterfaces()).flat().some(n=>!n.internal))
            throw new Error('CORE_BUSINESS_HTTP_ISOLATED requires an offline network namespace');
    });
    beforeEach(()=>{jest.clearAllMocks();mockHooks.length=0;});
    afterEach(async()=>{mockEntry=null;await f?.close();f=null;});

    async function fixture({image=false,tool=false,events=null,writeStream=null,httpError=null,retryPolicy='strict',cooldown=false,maxAttempts=1}={}) {
        const wires=[],stores=[];
        // Generate a genuine, decodable synthetic PNG rather than an arbitrary
        // base64 marker. No source images or user content are read.
        const png=await sharp({create:{width:2,height:2,channels:4,background:'#123456'}}).png().toBuffer();
        const upstream=http.createServer(async(req,res)=>{
            const chunks=[];for await(const c of req)chunks.push(c);
            const body=JSON.parse(Buffer.concat(chunks));
            wires.push({url:req.url,body,account:req.headers['chatgpt-account-id']});
            if(httpError) {
                res.writeHead(httpError.status,{'content-type':'application/json',...httpError.headers});
                return res.end(JSON.stringify(httpError.body));
            }
            if(req.url==='/images/generations') {
                res.writeHead(200,{'content-type':'application/json'});
                return res.end(JSON.stringify({created:1700000000,data:[{b64_json:png.toString('base64')}],usage}));
            }
            res.writeHead(200,{'content-type':'text/event-stream'});
            if(writeStream)return writeStream(body,res);
            if(events) return res.end(events(body).join(''));
            res.write(frame({type:'response.created',response:{id:'resp_synthetic_core',status:'in_progress',output:[]}}));
            let output;
            if(image) output=[{id:'img_synthetic',type:'image_generation_call',status:'completed',result:png.toString('base64')}];
            else if(tool && wires.length===1) {
                output=[{id:'fc_synthetic',type:'function_call',call_id:'call_synthetic',name:'lookup',arguments:'{"value":1}',status:'completed'}];
                res.write(frame({type:'response.output_item.added',output_index:0,item:output[0]}));
                res.write(frame({type:'response.output_item.done',output_index:0,item:output[0]}));
            } else {
                output=[message('synthetic core OK')];
                res.write(frame({type:'response.output_item.added',output_index:0,item:{...output[0],content:[]}}));
                res.write(frame({type:'response.output_text.delta',item_id:'msg_synthetic',output_index:0,content_index:0,delta:'synthetic core OK'}));
                res.write(frame({type:'response.output_item.done',output_index:0,item:output[0]}));
            }
            res.end(frame(completed(body.model,output)));
        });
        await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
        const config={MODEL_PROVIDER:TYPE,UI_ENABLED:false,PROMPT_LOG_MODE:'none',
            CODEX_IMAGE_HELPER_MODEL:'gpt-6-luna',CODEX_NO_CONTENT_TIMEOUT_MS:5000,CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:events||httpError?2:0,
            CODEX_OVERLOAD_RETRY_DELAY_MS:0,
            ...(cooldown?{RATE_LIMIT_COOLDOWN_ENABLED:true,MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:maxAttempts}:{}),
            potluckKeyData:{id:'synthetic-core-key',routingMode:'pool'},providerPools:{[TYPE]:[{uuid:UUID}]}};
        const adapter=new CodexApiServiceAdapter({...config,uuid:UUID,identity:'fixed',retryPolicy,session:'off',timeContext:'native',
            CODEX_BASE_URL:`http://127.0.0.1:${upstream.address().port}`});
        const service=adapter.codexApiService;
        service.isInitialized=true;service.accessToken='synthetic-not-a-credential';service.accountId=UUID;
        service.isExpiryDateNear=()=>false;service.triggerBackgroundRefresh=jest.fn();
        service._applySidecar=c=>{c.proxy=false;return c;};
        const release=jest.fn(async()=>true),keyRelease=jest.fn(async()=>true);
        mockEntry=()=>{const s=mockRequestContext.getStore();if(!stores.includes(s)){
            stores.push(s);s.potluckKeyConcurrencyLease={release:keyRelease};
        }};
        getApiServiceWithFallback.mockImplementation(async(_cfg,model)=>{
            await registerProviderLease(getProviderLeaseScope(),{release},{leaseId:'core-'+stores.length,providerType:TYPE,uuid:UUID},model);
            return {service:adapter,uuid:UUID,actualProviderType:TYPE,serviceConfig:{identity:'fixed',retryPolicy,codexAccountKey:'synthetic-core-account'}};
        });
        const manager={releaseAccountSlot:releaseProviderLease,releaseSlot:releaseProviderLease,
            markProviderRequestSucceeded:jest.fn(),markProviderUnhealthy:jest.fn(),markProviderUnhealthyImmediately:jest.fn(),
            markProviderUnhealthyWithRecoveryTime:jest.fn(),markProviderHealthy:jest.fn(),
            ...(cooldown?{markCodexRateLimitCooldown:jest.fn(),markCodexQuotaBucketUnhealthy:jest.fn()}: {})};
        mockActivePool = httpError ? manager : null;
        const server=http.createServer(createRequestHandler(config,manager));
        await new Promise(r=>server.listen(0,'127.0.0.1',r));
        f={wires,stores,png,release,keyRelease,manager,config,service,post:(path,body)=>fetch(`http://127.0.0.1:${server.address().port}`+path,{
            method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)}),
            close:async()=>{server.closeAllConnections();upstream.closeAllConnections();
                await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstream.close(r))]);service.stopCacheCleanup();}};
        return f;
    }

    async function settled(count=1) {
        await until(()=>mockHooks.filter(h=>h.name==='onRequestCompleted').length===count &&
            f.stores.every(s=>s.providerLeaseScope?.closed && s.providerLeaseScope.pending.size===0));
        expect(f.wires).toHaveLength(count);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(count);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(f.release).toHaveBeenCalledTimes(count);
        expect(f.keyRelease).toHaveBeenCalledTimes(count);
        for(const s of f.stores) {
            expect(s.providerLeaseScope.leases.size).toBe(0);
            const completion=mockHooks.filter(h=>h.name==='onRequestCompleted'&&h.store===s);
            expect(completion).toHaveLength(1);
            expect(completion[0].args.response).toMatchObject({httpStatus:200});
            expect(s.requestAudit.attempts).toHaveLength(1);
            expect(s.requestAudit.attempts[0]).toMatchObject({status:'success',providerType:TYPE,providerUuid:UUID});
            let metered={};
            for(const h of mockHooks.filter(h=>h.store===s&&['onUnaryResponse','onStreamChunk'].includes(h.name)))
                metered=mergeAttemptUsage(metered,extractUsage(h.args.nativeResponse,h.args.clientResponse,h.args.nativeChunk,h.args.chunkToSend),h.args.usageAttempt);
            expect(metered.usage).toMatchObject({totalTokens:15});
        }
        expect(f.wires.every(w=>w.account===UUID)).toBe(true);
    }

    // Both official multi-data SSE and the upstream's legacy bare continuation
    // must preserve one logical event, including terminal failures.
    const multiline=(event,shape='data')=>JSON.stringify(event,null,2).split('\n')
        .map((line,index)=>(shape==='data'||index===0?'data: ':'')+line).join('\n')+'\n\n';
    const chatEvents=text=>text.split(/\r?\n\r?\n/).flatMap(block=>{
        const data=block.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        return !data||data==='[DONE]'?[]:[JSON.parse(data)];
    });
    test.each([
        ['http',false,false],['tool-limit',false,false],['metadata',false,false],
        ['usage-failure',false,true],['usage-eof',false,true],['failed-usage',false,true],
        ['invalid',false,false],['zero',false,true],['encrypted',false,true],
        ['partial',true,true],['refusal',true,true],['cancel',true,true],
        ['tool',true,true],['reasoning-summary',true,true],['duplicate',true,true],
        ['late-error',true,true],['changed-terminal',true,true],
        ['reasoning-done',true,true],['custom-tool',true,true],['chat-separator',false,true]
    ])('27 stream settlement %s',async(mode,settle,known)=>{
        await fixture(mode==='http'?{httpError:{status:400,body:{error:{code:'invalid_parameter'}}}}:{
            writeStream:(body,res)=>{
                const write=event=>res.write(frame(event));
                if(mode==='tool-limit')return res.end(frame({type:'error',error:{code:'tool_rate_limit_exceeded'}}));
                const counts=mode==='invalid'?{input_tokens:-1,output_tokens:5}:mode==='zero'?{total_tokens:0}:usage;
                if(mode!=='failed-usage')write({type:'response.in_progress',response:{id:'resp_synthetic_core',
                    status:'in_progress',...(mode==='metadata'?{}:{usage:counts})}});
                if(mode==='usage-eof')return res.end('data: {"type":"res');
                if(mode==='encrypted')write({type:'response.output_item.done',item:{type:'reasoning',encrypted_content:'synthetic'}});
                if(mode==='tool')write({type:'response.output_item.done',item:{type:'web_search_call',id:'ws',status:'completed'}});
                if(mode==='reasoning-summary')write({type:'response.reasoning_summary_text.delta',delta:'summary'});
                if(mode==='reasoning-done')write({type:'response.reasoning_text.done',text:'summary'});
                if(mode==='custom-tool')write({type:'response.custom_tool_call_input.delta',delta:'action'});
                if(mode==='chat-separator')write({type:'response.reasoning_summary_text.done',text:''});
                if(mode==='refusal')write({type:'response.refusal.delta',delta:'refusal'});
                if(['partial','cancel','duplicate','late-error','changed-terminal'].includes(mode))write({type:'response.output_text.delta',delta:'ok'});
                if(mode==='cancel')return;
                if(mode==='duplicate'){const end=frame(completed(body.model,[message('ok')]));return res.end(end+end);}
                if(['late-error','changed-terminal'].includes(mode)){
                    write(completed(body.model,[message('ok')]));
                    const next=completed(body.model,[message('ok')]);
                    next.response.usage={input_tokens:100,output_tokens:50,total_tokens:150};
                    if(mode==='late-error'){
                        next.type='response.failed';
                        next.response.status='failed';
                        next.response.error={code:'invalid_parameter'};
                    }
                    return res.end(frame(next));
                }
                res.end(frame({type:'response.failed',response:{status:'failed',error:{code:'invalid_prompt'},
                    ...(mode==='failed-usage'?{usage}:{})}}));
            }
        });
        const chat=mode==='chat-separator';
        const r=await f.post(chat?'/v1/chat/completions':'/v1/responses',{model:'gpt-6-luna',
            ...(chat?{messages:[{role:'user',content:'synthetic'}]}:{input:'synthetic'}),stream:true,codexStreamSettlement:'settle'});
        if(mode==='cancel'){
            const reader=r.body.getReader();let received='';
            while(!received.includes('response.output_text.delta')){
                const {value,done}=await reader.read();if(done)throw Error('missing delta');
                received+=Buffer.from(value).toString();
            }
            await reader.cancel();
        }else await r.text();
        await until(()=>mockHooks.some(h=>h.name==='onRequestCompleted')&&f.release.mock.calls.length===1);
        expect(f.wires).toHaveLength(1);
        const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
        const events=[];
        const bridge=new RuntimeHookBridge({durableTransport:{publish:async e=>{events.push(e);return {acknowledged:true}}}});
        for(const h of mockHooks)await bridge.handle(h.name,h.args);
        const completedEvent=events.find(e=>e.hookName==='onRequestCompleted').args[0];
        expect(completedEvent.response.codexStreamSettlement).toBe(settle?'settle':'release');
        expect(events.filter(e=>e.hookName==='onContentGenerated')).toHaveLength(settle?1:0);
        expect(completedEvent._runtimeUsageKnown).toBe(known);
        expect(completedEvent._runtimeUsage.total_tokens).toBe(known&&mode!=='zero'?15:0);
        expect(completedEvent._runtimeUsageAttempts).toHaveLength(1);
        expect(completedEvent._runtimeUsageAttempts[0].usage.totalTokens).toBe(known&&mode!=='zero'?15:0);
        expect(f.keyRelease).toHaveBeenCalledTimes(1);
    });

    test.each(['failed','success','local_provider_rpm','local_provider_policy'])('27 internal retry preserves attempt attribution, %s',async mode=>{
        const success=mode==='success', denied=mode.startsWith('local_');
        let calls=0;
        await fixture({retryPolicy:'legacy',events:body=>{
            if(++calls===1)return [frame({type:'response.failed',response:{id:'resp_first',status:'failed',
                usage:{input_tokens:6,output_tokens:1,total_tokens:7},error:{code:'server_is_overloaded',message:'overloaded'}}})];
            return success ? [frame(completed(body.model,[message('ok')]))]
                : [frame({type:'error',error:{code:'invalid_prompt'}})];
        }});
        if(denied)jest.spyOn(f.service,'consumeProviderRpm').mockResolvedValueOnce().mockRejectedValue(
            Object.assign(new Error('synthetic admission refusal'),{origin:mode,status:429,skipRetry:true,skipErrorCount:true}));
        const response=await f.post('/v1/responses',{model:'gpt-6.2-sol',input:'synthetic',stream:true});
        await response.text();
        await until(()=>mockHooks.some(h=>h.name==='onRequestCompleted'));
        expect(f.wires).toHaveLength(denied?1:2);
        if(denied)expect(f.service.consumeProviderRpm).toHaveBeenCalledTimes(2);
        const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
        const events=[];
        const bridge=new RuntimeHookBridge({durableTransport:{publish:async e=>{events.push(e);return {acknowledged:true}}}});
        for(const h of mockHooks)await bridge.handle(h.name,h.args);
        const end=events.find(e=>e.hookName==='onRequestCompleted').args[0];
        expect(end._runtimeUsageAttempts.map(a=>a.attemptId)).toEqual(end.requestAttempts.map(a=>a.attemptId));
        expect(end._runtimeUsageAttempts.map(a=>a.usage.totalTokens)).toEqual(denied?[7]:[7,success?15:0]);
        expect(end._runtimeUsage.total_tokens).toBe(denied?7:success?15:0);
        expect(end._runtimeUsageKnown).toBe(success||denied);
        expect(end.response.codexStreamSettlement).toBe(success?'settle':'release');
    });

    test('27 plain JSON cannot forge a bridge settlement',async()=>{
        const {RuntimeHookBridge}=await import('../src/runtime/runtime-hook-bridge.js');
        const events=[];
        const bridge=new RuntimeHookBridge({durableTransport:{publish:async e=>{events.push(e);return {acknowledged:true}}}});
        await bridge.handle('onRequestCompleted',{requestId:'synthetic-forged',response:{httpStatus:200,codexStreamSettlement:'release'}});
        expect(events[0].args[0].response).not.toHaveProperty('codexStreamSettlement');
    });

    async function terminalEvidence({failed=false,stream=false,status=200,code,afterOutput=false}={}) {
        await until(()=>mockHooks.filter(h=>h.name==='onRequestCompleted').length===1 &&
            f.keyRelease.mock.calls.length===1 && f.stores.every(s=>s.providerLeaseScope?.closed&&s.providerLeaseScope.pending.size===0));
        expect(f.wires).toHaveLength(1);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(f.release).toHaveBeenCalledTimes(1);expect(f.keyRelease).toHaveBeenCalledTimes(1);
        expect(f.stores).toHaveLength(1);expect(f.stores[0].providerLeaseScope.leases.size).toBe(0);
        const hook=mockHooks.find(h=>h.name==='onRequestCompleted');
        expect(hook.args.response).toMatchObject({httpStatus:status,completed:true,clientAborted:false});
        expect(hook.args.requestAttempts).toHaveLength(1);
        const attempt=hook.args.requestAttempts[0];
        expect(attempt).toMatchObject({status:failed?'error':'success',providerType:TYPE,providerUuid:UUID});
        if (!stream) expect(attempt).toMatchObject({upstreamTerminal:failed?'failed':'completed',usage:{total_tokens:15}});
        if(code) expect(attempt.errorCode).toBe(code);
        const audit=buildRequestAuditEvent({...hook.args,isStream:stream});
        expect(audit.response).toMatchObject({upstreamOutcome:failed?'failed':'success',
            deliveryOutcome:failed?'failed':'completed'});
        if(failed) expect(['http_error','upstream_error','stream_error','failed']).toContain(audit.status.outcome);
        else expect(audit.status.outcome).toBe('success');
        if(stream) expect(hook.args.response).toMatchObject({streamObserved:true,streamTerminal:failed?'failed':'completed'});
        let metered={};
        for(const h of mockHooks.filter(h=>['onUnaryResponse','onStreamChunk'].includes(h.name)))
            metered=mergeAttemptUsage(metered,extractUsage(h.args.nativeResponse,h.args.clientResponse,h.args.nativeChunk,h.args.chunkToSend),h.args.usageAttempt);
        // Failed terminal usage remains observable even when quota is released.
        expect(metered.usage).toMatchObject({totalTokens:15});
        if(failed) {
            expect(mockHooks.filter(h=>h.name==='onUnaryResponse')).toHaveLength(0);
            expect(mockHooks.filter(h=>h.name==='onContentGenerated').length).toBe(stream&&afterOutput?1:0);
        }
    }

    test.each(['data','bare'].flatMap(shape=>['delta-refusal','terminal-refusal','partial-refusal'].map(kind=>[shape,kind])))
    ('Chat streaming %s %s delivers complete content exactly once',async(shape,kind)=>{
        const text='synthetic refusal';
        const output={...message(''),content:[{type:'refusal',refusal:text}]};
        await fixture({events:body=>[
            frame({type:'response.created',response:{id:'resp_synthetic_core',status:'in_progress',output:[]}}),
            ...(kind==='terminal-refusal'?[]:[multiline({type:'response.refusal.delta',
                item_id:'msg_synthetic',output_index:0,content_index:0,delta:kind==='partial-refusal'?'synthetic ':text},shape)]),
            multiline(completed(body.model,[output]),shape)
        ]});
        const response=await f.post('/v1/chat/completions',{model:'gpt-6-luna',stream:true,messages:[{role:'user',content:'synthetic fixture'}]});
        expect(response.status).toBe(200);const wire=await response.text(),events=chatEvents(wire);
        const content=events.flatMap(e=>e.choices||[]).map(c=>c.delta?.refusal||'').join('');
        expect(content).toBe(text);
        expect(events.flatMap(e=>e.choices||[]).filter(c=>c.finish_reason!=null)).toEqual([expect.objectContaining({finish_reason:'stop'})]);
        expect(wire.match(/data: \[DONE\]/g)).toHaveLength(1);
        expect(events.some(e=>e.error)).toBe(false);
        await terminalEvidence({stream:true});
    });

    test.each(['/v1/responses','/v1/chat/completions'].flatMap(path=>[false,true].flatMap(stream=>
        ['data','bare'].map(shape=>[path,stream,shape]))))
    ('HTTP %s stream=%s %s multiline failure preserves error and usage',async(path,stream,shape)=>{
        await fixture({events:body=>[multiline({type:'response.failed',response:{id:'resp_synthetic_core',object:'response',
            model:body.model,status:'failed',output:[],usage,error:{code:'invalid_prompt',type:'invalid_request_error',message:'synthetic rejection'}}},shape)]});
        const response=await f.post(path,{model:'gpt-6-luna',stream,...(path.includes('/chat/')?
            {messages:[{role:'user',content:'synthetic fixture'}]}:{input:'synthetic fixture'})});
        const wire=await response.text();
        expect(response.status).toBe(stream?200:400);
        // The public Chat error is sanitized. The internal attempt keeps the original code.
        expect(wire).toContain('synthetic rejection');
        expect(wire).not.toContain('"finish_reason":"stop"');expect(wire).not.toContain('response.completed');
        if(stream) {
            const events=chatEvents(wire);expect(events.some(e=>e.error||e.type==='response.failed')).toBe(true);
        } else expect(JSON.parse(wire).error).toMatchObject({type:'invalid_request_error'});
        await terminalEvidence({failed:true,stream,status:stream?200:400,code:'invalid_prompt'});
    });

    test.each(['/v1/responses','/v1/chat/completions'].flatMap(path=>['data','bare'].flatMap(shape=>
        [[false,false],[true,false],[true,true]].map(([stream,afterOutput])=>[path,shape,stream,afterOutput]))))
    ('HTTP %s %s stream=%s overload afterOutput=%s never redispatches',async(path,shape,stream,afterOutput)=>{
        await fixture({events:body=>[
            ...(afterOutput?[frame({type:'response.output_text.delta',item_id:'msg_synthetic',output_index:0,content_index:0,delta:'visible synthetic prefix'})]:[]),
            multiline({type:'response.failed',response:{id:'resp_synthetic_core',object:'response',model:body.model,status:'failed',output:[],usage,
                error:{code:'server_is_overloaded',type:'service_unavailable_error',message:'synthetic overload'}}},shape)
        ]});
        const response=await f.post(path,{model:'gpt-6-luna',stream,...(path.includes('/chat/')?
            {messages:[{role:'user',content:'synthetic fixture'}]}:{input:'synthetic fixture'})});
        const wire=await response.text();expect(response.status).toBe(stream?200:503);
        if(afterOutput)expect(wire).toContain('visible synthetic prefix');
        if(stream) {
            const events=chatEvents(wire);expect(events.some(e=>e.error||e.type==='response.failed')).toBe(true);
        } else expect(JSON.parse(wire).error).toBeTruthy();
        expect(wire).not.toContain('response.completed');expect(wire).not.toContain('"finish_reason":"stop"');
        await terminalEvidence({failed:true,stream,status:stream?200:503,code:'server_is_overloaded',afterOutput});
    });

    // Batch 3: evidence comes from the upstream socket and internal attempts,
    // never from the sanitized public Chat error code.
    const errorRequest=(path,stream)=>({model:'gpt-6-luna',stream,...(path.includes('/chat/')?
        {messages:[{role:'user',content:'synthetic error fixture'}]}:{input:'synthetic error fixture'})});
    const errorMatrix=['strict','legacy'].flatMap(policy=>['/v1/responses','/v1/chat/completions']
        .flatMap(path=>[false,true].map(stream=>[policy,path,stream])));
    async function errorEvidence({stream,response,wire,code,terminal,upstreamStatus,notOverload=false}) {
        await until(()=>mockHooks.filter(h=>h.name==='onRequestCompleted').length===1 &&
            f.keyRelease.mock.calls.length===1 && f.stores.every(s=>s.providerLeaseScope?.closed&&s.providerLeaseScope.pending.size===0));
        // Keep retries enabled: disabling the retry knob must never make these green.
        expect(f.config.CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS).toBe(2);
        expect(f.service.config.CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS).toBe(2);
        expect(f.wires).toHaveLength(1);expect(f.wires[0]).toMatchObject({url:'/responses',account:UUID});
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(f.release).toHaveBeenCalledTimes(1);expect(f.keyRelease).toHaveBeenCalledTimes(1);
        expect(f.stores).toHaveLength(1);expect(f.stores[0].providerLeaseScope.leases.size).toBe(0);
        const hook=mockHooks.find(h=>h.name==='onRequestCompleted');
        expect(hook.args.response).toMatchObject({httpStatus:response.status,completed:true,clientAborted:false});
        expect(hook.args.requestAttempts).toHaveLength(1);
        const attempt=hook.args.requestAttempts[0];
        expect(attempt).toMatchObject({status:'error',providerType:TYPE,providerUuid:UUID});
        expect(f.stores[0].requestAudit.attempts).toEqual(hook.args.requestAttempts);
        if(code)expect(attempt.errorCode).toBe(code);
        if(terminal)expect(attempt.upstreamTerminal).toBe(terminal);
        if(upstreamStatus)expect(attempt.httpStatus).toBe(upstreamStatus);
        if(notOverload) {
            expect(attempt.errorCode).not.toBe('server_is_overloaded');
            expect(attempt.errorType).not.toBe('service_unavailable_error');
            expect(wire).not.toContain('server_is_overloaded');
        }
        expect(f.manager.markProviderUnhealthy).not.toHaveBeenCalled();
        expect(f.manager.markProviderUnhealthyImmediately).not.toHaveBeenCalled();
        expect(f.manager.markProviderUnhealthyWithRecoveryTime).not.toHaveBeenCalled();
        expect(f.manager.markProviderRequestSucceeded).not.toHaveBeenCalled();
        const audit=buildRequestAuditEvent({...hook.args,isStream:stream});
        // Native HTTP failures have no Responses terminal. A zero-output
        // incomplete retains its actual reason; the client SSE still fails.
        const deliveryOutcome=stream?'failed':terminal||'failed';
        expect(audit.response).toMatchObject({upstreamOutcome:'failed',deliveryOutcome});
        expect(audit.status.outcome).not.toBe('success');
        expect(mockHooks.filter(h=>h.name==='onUnaryResponse')).toHaveLength(0);
        expect(wire).not.toContain('response.completed');expect(wire).not.toContain('"finish_reason":"stop"');
        if(stream) {
            expect(hook.args.response).toMatchObject({streamObserved:true,streamTerminal:'failed'});
            expect(chatEvents(wire).some(e=>e.error||['error','response.failed','response.incomplete'].includes(e.type))).toBe(true);
        } else expect(JSON.parse(wire).error).toBeTruthy();
    }

    const longHints=[['300s',{'retry-after':'300'}],['300000ms',{'retry-after-ms':'300000'}]];
    test.each(errorMatrix.filter(([p])=>p==='strict').flatMap(row=>[503,529].flatMap(status=>
        ['account disabled','verify your identity','invalid token','account_deactivated','quota',
            'model capacity exhausted; invalid token; usage limit has been reached'].map(trap=>[...row,status,trap]))))
    ('availability %s %s stream=%s HTTP %s message %s cannot punish or rotate a credential',async(policy,path,stream,status,trap)=>{
        const error={message:trap==='quota'?'synthetic usage_limit_reached':'synthetic '+trap};
        if(status===503) Object.assign(error,{code:'unknown_vendor',type:'service_unavailable_error'});
        await fixture({retryPolicy:policy,httpError:{status,body:{error}}});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:status);
        await errorEvidence({stream,response,wire,upstreamStatus:status,code:status===503?'unknown_vendor':undefined});
    });
    test.each(errorMatrix.flatMap(row=>longHints.flatMap(([unit,headers])=>
        ['response-error','response-top','error-nested','error-top','http'].map(envelope=>[...row,unit,headers,envelope]))))
    ('01 %s %s stream=%s hint=%s %j envelope=%s does not replay before retry hint',async(policy,path,stream,_unit,headers,envelope)=>{
        const error={code:'server_is_overloaded',type:'service_unavailable_error',message:'synthetic delayed overload'};
        await fixture({retryPolicy:policy,...(envelope==='http'?{httpError:{status:503,headers,body:{error}}}:
            {events:body=>[frame(envelope.startsWith('response-')?
                {type:'response.failed',...(envelope==='response-top'?{headers}:{}),response:{id:'resp_synthetic_core',object:'response',
                    model:body.model,status:'failed',output:[],usage,error:{...error,...(envelope==='response-error'?{headers}:{})}}}:
                {type:'error',error:{...error,...(envelope==='error-nested'?{headers}:{})},...(envelope==='error-top'?{headers}:{})})]})});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:503);
        await errorEvidence({stream,response,wire,code:error.code,upstreamStatus:503});
    });

    test.each(errorMatrix.flatMap(row=>['interrupted','content_filter','max_output_tokens'].map(reason=>[...row,reason])))
    ('06 %s %s stream=%s zero-output incomplete reason=%s is an explicit failure',async(policy,path,stream,reason)=>{
        await fixture({retryPolicy:policy,events:body=>[frame({type:'response.incomplete',response:{id:'resp_synthetic_core',object:'response',
            model:body.model,status:'incomplete',output:[],usage:{input_tokens:10,output_tokens:0,total_tokens:10},incomplete_details:{reason}}})]});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        if(stream)expect(response.status).toBe(200);else expect(response.status).toBeGreaterThanOrEqual(400);
        await errorEvidence({stream,response,wire,terminal:reason==='max_output_tokens'?'truncated':'incomplete',notOverload:true});
    });

    test.each(errorMatrix)('08 %s %s stream=%s HTTP 529 without an error code is neutral and never replayed',async(policy,path,stream)=>{
        await fixture({retryPolicy:policy,httpError:{status:529,body:{error:{message:'synthetic upstream unavailable'}}}});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:529);
        await errorEvidence({stream,response,wire,upstreamStatus:529});
        const attempt=mockHooks.find(h=>h.name==='onRequestCompleted').args.requestAttempts[0];
        // Axios may provide its own transport code, never fabricate an upstream overload.
        expect([null,'ERR_BAD_RESPONSE']).toContain(attempt.errorCode??null);
    });

    test.each(errorMatrix.flatMap(row=>['response.failed','error'].flatMap(type=>[false,true].map(textTrap=>[...row,type,textTrap]))))
    ('09 %s %s stream=%s %s textTrap=%s preserves structured nonstandard status without switching',async(policy,path,stream,type,textTrap)=>{
        const error={status:503,code:'synthetic_edge_busy',type:'synthetic_edge_error',message:textTrap?
            'synthetic account disabled; verify your identity; selected model is at capacity; please try again':
            'synthetic temporarily unavailable'};
        await fixture({retryPolicy:policy,events:body=>[frame(type==='error'?{type,error}:
            {type,response:{id:'resp_synthetic_core',object:'response',model:body.model,status:'failed',output:[],usage,error}})]});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:503);
        await errorEvidence({stream,response,wire,code:error.code,upstreamStatus:503,terminal:'failed',notOverload:true});
    });

    // Batch 4 (02/07): real loopback transport, with one outbound permitted.
    // The selector is synthetic and cannot model cooling/removing an account;
    // scheduling after cooldown is independently verified by the pool suites.
    const cooldownHints=[['milliseconds',{'retry-after-ms':'12000'}],['seconds',{'retry-after':'12'}]];
    test.each(errorMatrix.flatMap(row=>['http','error','response.failed','flat',...(row[2]?['visible']:[])].map(type=>[...row,type])))
    ('32 tool limit %s %s stream=%s %s stops without penalizing the account',async(policy,path,stream,type)=>{
        const code='tool_rate_limit_exceeded', headers={'retry-after-ms':'1200'};
        const error={code,type:'rate_limit_error',message:'synthetic tool limit'};
        await fixture({retryPolicy:policy,cooldown:true,maxAttempts:3,...(type==='http'
            ? {httpError:{status:429,headers,body:{error}}}
            : {events:body=>type==='flat' ? [frame({type:'error',code,headers})] : type==='visible'
                ? [frame({type:'response.output_text.delta',output_index:0,content_index:0,delta:'prefix'}),
                    frame(cooldownEvent('response.failed',error,headers,body.model))]
                : [frame(cooldownEvent(type,error,headers,body.model))]})});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(f.wires).toHaveLength(1);
        expect(f.manager.markCodexRateLimitCooldown).not.toHaveBeenCalled();
        expect(f.manager.markCodexQuotaBucketUnhealthy).not.toHaveBeenCalled();
        expect(response.status).toBe(stream?200:429);
        if(type==='visible')expect(wire).toContain('prefix');
        if(!stream)expect(response.headers.get('retry-after')).toBe('2');
        expect(wire).toContain(code);
        expect(wire).toMatch(/"retry_after_ms":\s*1200/);
        await errorEvidence({stream,response,wire,code,upstreamStatus:429,notOverload:true});
    });
    const cooldownEvent=(type,error,headers,model)=>type==='error'?{type,error,headers}:
        {type,headers,response:{id:'resp_synthetic_core',object:'response',model,status:'failed',output:[],usage,error}};
    async function cooldownEvidence({stream,response,wire,code,quota=false,before,upstreamStatus=429}) {
        await errorEvidence({stream,response,wire,code,upstreamStatus,notOverload:true});
        expect(f.config).toMatchObject({RATE_LIMIT_COOLDOWN_ENABLED:true,MAX_UPSTREAM_ATTEMPTS_PER_REQUEST:1});
        const selected=quota?f.manager.markCodexQuotaBucketUnhealthy:f.manager.markCodexRateLimitCooldown;
        const other=quota?f.manager.markCodexRateLimitCooldown:f.manager.markCodexQuotaBucketUnhealthy;
        expect(selected).toHaveBeenCalledTimes(1);expect(other).not.toHaveBeenCalled();
        const call=selected.mock.calls[0];
        expect(call[0]).toBe(TYPE);expect(call[1]).toMatchObject({uuid:UUID});expect(call[2]).toBe('general');
        expect(call[4]).toBeInstanceOf(Date);
        const delay=quota?7200000:12000;
        expect(call[4].getTime()).toBeGreaterThanOrEqual(before+delay-1000);
        expect(call[4].getTime()).toBeLessThanOrEqual(Date.now()+delay+1000);
        if(quota)expect(call[5]).toBe('subscription_sharing_usage_limit_exceeded');
        // Credential-wide health and refresh must not be touched by bucket cooldowns.
        expect(f.manager.markProviderHealthy).not.toHaveBeenCalled();
        expect(f.service.triggerBackgroundRefresh).not.toHaveBeenCalled();
        const hook=mockHooks.find(h=>h.name==='onRequestCompleted');
        const audit=buildRequestAuditEvent({...hook.args,isStream:stream});
        expect(audit.response.httpStatus).toBe(response.status);
        expect(audit.attempts).toHaveLength(1);
        expect(audit.attempts[0]).toMatchObject({httpStatus:upstreamStatus,errorCode:code,status:'error'});
        expect(hook.args.requestAttempts[0].httpStatus).toBe(upstreamStatus);
    }

    test.each(errorMatrix.flatMap(row=>['error','response.failed'].flatMap(type=>
        ['rate_limit_exceeded','slow_down'].flatMap(code=>cooldownHints.map(([unit,headers])=>[...row,type,code,unit,headers])))))
    ('02 %s %s stream=%s %s %s hint=%s %j is ordinary 429 and cools general once',async(policy,path,stream,type,code,_unit,headers)=>{
        const before=Date.now(),error={code,type:'rate_limit_error',message:'synthetic transient throttle'};
        await fixture({retryPolicy:policy,cooldown:true,events:body=>[frame(cooldownEvent(type,error,headers,body.model))]});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:429);
        await cooldownEvidence({stream,response,wire,code,before});
    });

    test.each(errorMatrix.flatMap(row=>['error','response.failed'].flatMap(type=>
        cooldownHints.map(([unit,headers])=>[...row,type,unit,headers]))))
    ('07 %s %s stream=%s %s hint=%s %j sharing reset overrides short hint',async(policy,path,stream,type,_unit,headers)=>{
        const before=Date.now(),code='subscription_sharing_usage_limit_exceeded';
        const error={code,type:'invalid_request_error',message:'synthetic sharing quota',resets_in_seconds:7200};
        await fixture({retryPolicy:policy,cooldown:true,events:body=>[frame(cooldownEvent(type,error,headers,body.model))]});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:429);
        await cooldownEvidence({stream,response,wire,code,quota:true,before});
    });

    test.each(errorMatrix.flatMap(row=>[400,429].flatMap(status=>
        cooldownHints.map(([unit,headers])=>[...row,status,unit,headers]))))
    ('07 %s %s stream=%s HTTP %s hint=%s %j sharing retains original audit status',async(policy,path,stream,status,_unit,headers)=>{
        const before=Date.now(),code='subscription_sharing_usage_limit_exceeded';
        await fixture({retryPolicy:policy,cooldown:true,httpError:{status,headers,body:{error:{code,
            type:'invalid_request_error',message:'synthetic sharing quota',resets_in_seconds:7200}}}});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:429);
        await cooldownEvidence({stream,response,wire,code,quota:true,before,upstreamStatus:status});
    });

    test.each(['strict','legacy'].flatMap(policy=>['/v1/responses','/v1/chat/completions'].flatMap(path=>
        ['error','response.failed'].flatMap(type=>['rate_limit_exceeded','slow_down','subscription_sharing_usage_limit_exceeded']
            .map(code=>[policy,path,type,code])))))
    ('02/07 %s %s %s %s after visible output cools once without replay',async(policy,path,type,code)=>{
        const before=Date.now(),quota=code==='subscription_sharing_usage_limit_exceeded';
        const error={code,type:quota?'invalid_request_error':'rate_limit_error',message:'synthetic post-output limit',
            ...(quota?{resets_in_seconds:7200}:{})};
        await fixture({retryPolicy:policy,cooldown:true,events:body=>[
            frame({type:'response.output_text.delta',item_id:'msg_synthetic',output_index:0,content_index:0,delta:'visible synthetic prefix'}),
            frame(cooldownEvent(type,error,{'retry-after-ms':'12000'},body.model))]});
        const response=await f.post(path,errorRequest(path,true)),wire=await response.text();
        expect(response.status).toBe(200);expect(wire).toContain('visible synthetic prefix');
        await cooldownEvidence({stream:true,response,wire,code,quota,before});
    });

    // Batch 7 (24): a native method failure belongs to the HTTP endpoint,
    // even when its free text resembles credential, quota or overload errors.
    // Keep the real adapter/loopback HTTP path and both retry policies active.
    async function methodFailureEvidence({stream,response,wire,status,deactivated=false}) {
        await until(()=>mockHooks.filter(h=>h.name==='onRequestCompleted').length===1 &&
            f.keyRelease.mock.calls.length===1 &&
            f.stores.every(s=>s.providerLeaseScope?.closed&&s.providerLeaseScope.pending.size===0));
        expect(f.config.CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS).toBe(2);
        expect(f.service.config.CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS).toBe(2);
        expect(f.wires).toHaveLength(1);
        expect(f.wires[0]).toMatchObject({url:'/responses',account:UUID});
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(f.release).toHaveBeenCalledTimes(1);
        expect(f.keyRelease).toHaveBeenCalledTimes(1);
        expect(f.stores).toHaveLength(1);
        expect(f.stores[0].providerLeaseScope.leases.size).toBe(0);
        const hook=mockHooks.find(h=>h.name==='onRequestCompleted');
        expect(hook.args.response).toMatchObject({httpStatus:response.status,completed:true,clientAborted:false});
        expect(hook.args.requestAttempts).toHaveLength(1);
        expect(hook.args.requestAttempts[0]).toMatchObject({status:'error',httpStatus:status,
            providerType:TYPE,providerUuid:UUID});
        expect(f.stores[0].requestAudit.attempts).toEqual(hook.args.requestAttempts);
        const audit=buildRequestAuditEvent({...hook.args,isStream:stream});
        expect(audit.response).toMatchObject({httpStatus:response.status,upstreamOutcome:'failed',deliveryOutcome:'failed'});
        expect(audit.status.outcome).not.toBe('success');
        expect(audit.attempts).toHaveLength(1);
        expect(audit.attempts[0]).toMatchObject({status:'error',httpStatus:status});
        if(stream) expect(hook.args.response).toMatchObject({streamObserved:true,streamTerminal:'failed'});
        expect(mockHooks.filter(h=>h.name==='onUnaryResponse')).toHaveLength(0);
        expect(wire).not.toContain('response.completed');
        expect(wire).not.toContain('"finish_reason":"stop"');
        expect(f.manager.markProviderRequestSucceeded).not.toHaveBeenCalled();
        expect(f.manager.markProviderHealthy).not.toHaveBeenCalled();
        expect(f.manager.markProviderUnhealthy).not.toHaveBeenCalled();
        expect(f.manager.markProviderUnhealthyWithRecoveryTime).not.toHaveBeenCalled();
        expect(f.service.triggerBackgroundRefresh).not.toHaveBeenCalled();
        if(deactivated) {
            expect(f.manager.markProviderUnhealthyImmediately).toHaveBeenCalled();
            expect(f.manager.markProviderUnhealthyImmediately.mock.calls[0].slice(0,2))
                .toEqual([TYPE,expect.objectContaining({uuid:UUID})]);
            expect(hook.args.requestAttempts[0].errorCode).toBe('account_deactivated');
            expect(audit.attempts[0].errorCode).toBe('account_deactivated');
        } else expect(f.manager.markProviderUnhealthyImmediately).not.toHaveBeenCalled();
    }

    test.each(errorMatrix.flatMap(row=>['error','response.failed'].map(type=>[...row,type])))
    ('24 %s %s stream=%s SSE %s preserves explicit method status',async(policy,path,stream,type)=>{
        const error={status_code:405,message:'synthetic invalid token',code:'invalid_request_error'};
        await fixture({retryPolicy:policy,events:()=>[frame(type==='error'?{type,error}:{type,response:{status:'failed',error}})]});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:405);
        if(stream) expect(chatEvents(wire).some(e=>(e.error??e.response?.error)?.status===405)).toBe(true);
        await methodFailureEvidence({stream,response,wire,status:405});
    });

    const methodErrorMessages=[
        'Method Not Allowed',
        'synthetic account disabled',
        'synthetic verify your identity',
        'synthetic invalid token; re-authenticate',
        'synthetic account_deactivated',
        'synthetic usage_limit_reached; selected model is at capacity; server_is_overloaded; please try again'
    ];
    test.each(errorMatrix.flatMap(row=>methodErrorMessages.map(text=>[...row,text])))
    ('24 %s %s stream=%s native HTTP 405 text=%s preserves method failure without punishing credentials',async(policy,path,stream,text)=>{
        await fixture({retryPolicy:policy,httpError:{status:405,body:{error:{message:text}}}});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        // Streaming has already committed 200; the error event carries the
        // original upstream status, rather than trying to rewrite HTTP headers.
        expect(response.status).toBe(stream?200:405);
        if(stream) {
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            const events=chatEvents(wire);
            const errors=path.includes('/chat/')?events.filter(e=>e.error):
                events.filter(e=>e.type==='response.failed');
            expect(errors).toHaveLength(1);
            const error=path.includes('/chat/')?errors[0].error:errors[0].response.error;
            expect(error).toMatchObject({status:405});
        } else expect(JSON.parse(wire).error).toBeTruthy();
        await methodFailureEvidence({stream,response,wire,status:405});
    });

    test.each(errorMatrix)
    ('24 control %s %s stream=%s explicit HTTP 403 deactivation still quarantines the credential',async(policy,path,stream)=>{
        await fixture({retryPolicy:policy,cooldown:true,httpError:{status:403,body:{error:{code:'account_deactivated',
            type:'invalid_request_error',message:'synthetic account_deactivated'}}}});
        const response=await f.post(path,errorRequest(path,stream)),wire=await response.text();
        expect(response.status).toBe(stream?200:403);
        if(stream) expect(chatEvents(wire).some(e=>e.error||e.type==='response.failed')).toBe(true);
        else expect(JSON.parse(wire).error).toBeTruthy();
        await methodFailureEvidence({stream,response,wire,status:403,deactivated:true});
    });

    test.each(['gpt-6-luna','gpt-5.6-luna'].flatMap(model=>[false,true].flatMap(stream=>
        ['/v1/responses','/v1/chat/completions'].map(path=>[model,stream,path]))))('%s stream=%s %s',async(model,stream,path)=>{
        await fixture();
        const response=await f.post(path,{model,stream,...(path.includes('/chat/')?{messages:[{role:'user',content:'synthetic fixture'}]}:{input:'synthetic fixture'})});
        expect(response.status).toBe(200);
        if(stream) {
            expect(response.headers.get('content-type')).toContain('text/event-stream');
            const text=await response.text();
            expect(text).toContain('synthetic core OK');
            if(path.includes('/chat/')){expect(text).toContain('[DONE]');expect(text).toContain('"finish_reason":"stop"');}
            else expect(text).toContain('response.completed');
        } else {
            const body=await response.json();
            if(path.includes('/chat/')){expect(body.choices[0].message.content).toBe('synthetic core OK');expect(body.choices[0].finish_reason).toBe('stop');}
            else {expect(body.status).toBe('completed');expect(body.output[0].content[0].text).toBe('synthetic core OK');}
            expect(body.usage.total_tokens).toBe(15);
        }
        await settled();expect(f.wires[0].url).toBe('/responses');expect(f.wires[0].body.model).toBe(model);
    });

    test.each(['gpt-image-2','gpt-image-2.6'])('/v1/images/generations %s delivers a decodable PNG',async model=>{
        await fixture({image:true});
        const response=await f.post('/v1/images/generations',{model,prompt:'synthetic fixture',n:1,response_format:'b64_json'});
        expect(response.status).toBe(200);
        const body=await response.json();expect(body.data).toHaveLength(1);
        const decoded=Buffer.from(body.data[0].b64_json,'base64');
        expect(decoded).toEqual(f.png);
        expect(await sharp(decoded).raw().toBuffer()).toHaveLength(16);
        await settled();
        expect(runtimeImageCapacity.snapshot()).toMatchObject({activeBytes:0});
        if(model==='gpt-image-2.6') {expect(f.wires[0].url).toBe('/images/generations');expect(f.wires[0].body.model).toBe(model);}
        else {expect(f.wires[0].url).toBe('/responses');expect(f.wires[0].body.model).toBe('gpt-6-luna');
            expect(f.wires[0].body.tools).toEqual(expect.arrayContaining([expect.objectContaining({type:'image_generation',model})]));}
    });

    test('Responses multi-turn function output returns to the same synthetic channel once per turn',async()=>{
        await fixture({tool:true});
        const tools=[{type:'function',name:'lookup',parameters:{type:'object',properties:{value:{type:'integer'}}}}];
        const first=await f.post('/v1/responses',{model:'gpt-6-luna',stream:false,input:'synthetic tool fixture',tools});
        expect(first.status).toBe(200);const body=await first.json();
        expect(body.status).toBe('completed');
        expect(body.output[0]).toMatchObject({type:'function_call',name:'lookup',call_id:'call_synthetic',arguments:'{"value":1}'});
        await settled();
        const input=[{role:'user',content:'synthetic tool fixture'},...body.output,{type:'function_call_output',call_id:'call_synthetic',output:'synthetic tool result'}];
        const second=await f.post('/v1/responses',{model:'gpt-6-luna',stream:false,input,tools});
        expect(second.status).toBe(200);const final=await second.json();
        expect(final.status).toBe('completed');expect(final.output[0].content[0].text).toBe('synthetic core OK');
        await settled(2);
        expect(f.wires[1].body.input).toEqual(expect.arrayContaining([expect.objectContaining({type:'function_call_output',call_id:'call_synthetic',output:'synthetic tool result'})]));
    });
    test.each([false, true].flatMap(stream => [false, true].map(prefix => [stream, prefix])))(
        'usage integrity stream=%s prior=%s preserves delivery and rejects malformed terminal usage', async (stream, prefix) => {
            await fixture({ events: body => {
                const end = completed(body.model, [message('ok')]);
                end.response.usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 99 }, output_tokens: 3.5, total_tokens: 12 };
                return [
                    ...(prefix ? [frame({ type: 'response.in_progress', response: { id: end.response.id, status: 'in_progress', usage } })] : []),
                    frame({ type: 'response.output_text.delta', delta: 'ok', output_index: 0, content_index: 0 }),
                    frame(end)
                ];
            } });
            const r = await f.post('/v1/responses', { model: 'gpt-6-luna', input: 'synthetic', stream });
            expect(r.status).toBe(200);
            expect(await r.text()).toContain('ok');
            await until(() => mockHooks.some(h => h.name === 'onRequestCompleted') && f.release.mock.calls.length === 1);
            expect(f.wires).toHaveLength(1);
            let state = {};
            for (const { name, args } of mockHooks) {
                if (name === 'onUnaryResponse' || name === 'onStreamChunk') {
                    state = mergeAttemptUsage(state, extractUsage(args.nativeResponse, args.nativeChunk, args.clientResponse, args.chunkToSend), args.usageAttempt);
                }
            }
            expect(state.usageKnown).toBe(prefix);
            expect(state.usage?.totalTokens ?? 0).toBe(prefix ? 15 : 0);
            expect(state.usage?.cachedTokens ?? 0).toBe(0);
        });

    // B7audit: selection and validation failures still complete the HTTP audit
    // and release request resources without reaching the synthetic upstream.
    async function rejectedRequestEvidence(status) {
        await until(() => mockHooks.filter(h => h.name === 'onRequestCompleted').length === 1 &&
            f.keyRelease.mock.calls.length === 1 &&
            f.stores.every(s => s.providerLeaseScope?.closed && s.providerLeaseScope.pending.size === 0));
        expect(f.stores).toHaveLength(1);
        expect(f.wires).toHaveLength(0);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        expect(f.keyRelease).toHaveBeenCalledTimes(1);
        expect(f.stores[0].potluckKeyConcurrencyLease).toBeNull();
        expect(f.stores[0].providerLeaseScope.leases.size).toBe(0);
        const { args } = mockHooks.find(h => h.name === 'onRequestCompleted');
        expect(args.response).toMatchObject({ httpStatus: status, completed: true, clientAborted: false });
        const audit = buildRequestAuditEvent(args);
        expect(audit.response).toMatchObject({ httpStatus: status, deliveryOutcome: 'failed' });
        expect(audit.status).toMatchObject({ outcome: 'stream_error', httpStatus: status });
        return { args, audit };
    }

    test.each(['/v1/responses', '/v1/chat/completions', '/v1/images/generations']
        .flatMap(path => [true, false].map(known => [path, known])))(
        'B7audit %s pool cooldown known recovery=%s returns auditable 429 without dispatch', async (path, known) => {
            const image = path.includes('/images/');
            await fixture({ image });
            const { createCodexPoolUnavailableError } = await import('../src/providers/provider-pool-manager.js');
            const reset = Date.now() + 300_000;
            getApiServiceWithFallback.mockImplementation(async () => {
                throw createCodexPoolUnavailableError({ rate_limit_cooldown: 1 }, null, null, known ? reset : null);
            });
            const beforeRequest = Date.now();
            const response = await f.post(path, image
                ? { model: 'gpt-image-2', prompt: 'synthetic fixture', n: 1, response_format: 'b64_json' }
                : errorRequest(path, false));
            const body = await response.json();
            const afterResponse = Date.now();
            expect(response.status).toBe(429);
            const retryAfter = response.headers.get('retry-after');
            if (known) {
                expect(retryAfter).toMatch(/^\d+$/);
                expect(Number(retryAfter)).toBeGreaterThanOrEqual(Math.max(1, Math.ceil((reset - afterResponse) / 1000)));
                expect(Number(retryAfter)).toBeLessThanOrEqual(Math.max(1, Math.ceil((reset - beforeRequest) / 1000)));
            } else expect(retryAfter).toBeNull();
            const recoveryTime = known ? new Date(reset).toISOString() : undefined;
            expect(body.error.next_recovery_time).toBe(recoveryTime);
            const { args, audit } = await rejectedRequestEvidence(429);
            expect(args.failure?.nextRecoveryTime).toBe(recoveryTime);
            expect(audit.failure?.nextRecoveryTime).toBe(recoveryTime);
            expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
            expect(f.release).not.toHaveBeenCalled(); // Selection failed before acquiring a provider lease.
            expect(args.requestAttempts).toHaveLength(0);
            expect(audit.attempts).toHaveLength(0);
            if (image) {
                expect(args.path).toBe('/v1/images/generations');
                expect(runtimeImageCapacity.snapshot()).toMatchObject({ activeBytes: 0 });
            }
        });

    test.each([true, false])(
        'B7audit missing tool name stream=%s returns 400 without dispatch or credential penalty', async stream => {
            await fixture();
            const path = '/v1/chat/completions';
            const response = await f.post(path, {
                ...errorRequest(path, stream),
                tools: [{ type: 'function', function: { name: 'alpha' } }],
                tool_choice: { type: 'function' }
            });
            await response.text();
            expect(response.status).toBe(400);
            await rejectedRequestEvidence(400);
            expect(f.release).toHaveBeenCalledTimes(getApiServiceWithFallback.mock.calls.length);
            expect(f.manager.markProviderUnhealthy).not.toHaveBeenCalled();
            expect(f.manager.markProviderUnhealthyImmediately).not.toHaveBeenCalled();
            expect(f.manager.markProviderUnhealthyWithRecoveryTime).not.toHaveBeenCalled();
            expect(f.service.triggerBackgroundRefresh).not.toHaveBeenCalled();
        });
    test.each([false,true])('23/30 partial terminal and next-turn input preserve opaque items stream=%s',async stream=>{
        const items=[
            {type:'compaction',id:'cmp',encrypted_content:'synthetic'},
            {type:'video_read_call',id:'read',call_id:'video',status:'completed',arguments:'{}'},
            {type:'video_read_call_output',id:'result',call_id:'video',output:'synthetic'},
            message('ok')
        ];
        await fixture({events:body=>[
            ...items.map((item,output_index)=>frame({type:'response.output_item.done',item,output_index})),
            frame(completed(body.model,[items[3]]))]});
        const path='/v1/responses', model='gpt-6-luna';
        const response=await f.post(path,{model,stream,input:'synthetic'});
        expect(response.status).toBe(200);
        const wire=await response.text();
        const events=stream?chatEvents(wire):[];
        const output=stream?events.find(e=>e.type==='response.completed')?.response.output:JSON.parse(wire).output;
        expect(output).toEqual(items);
        if(stream)expect(events.filter(e=>e.type==='response.output_item.done')).toHaveLength(items.length);
        const next=await f.post(path,{model,stream:false,input:[...output,{role:'user',content:'next'}]});
        await next.text();
        await settled(2);
        expect(f.wires[1].body.input.filter(item=>items.slice(0,3).some(x=>x.type===item.type))).toEqual(items.slice(0,3));
    });
});
