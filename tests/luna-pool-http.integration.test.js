import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { RedisRespClient } from '../src/runtime/redis-resp-client.js';
import { RedisLeaseCoordinator } from '../src/runtime/redis-lease-coordinator.js';
import { providerRpmState } from '../src/runtime/provider-rpm.js';
import { initApiService, getProviderPoolManager } from '../src/services/service-manager.js';
import { CodexApiServiceAdapter } from '../src/providers/adapter.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import mockRequestContext from '../src/utils/context.js';
import { extractUsage, mergeAttemptUsage } from '../src/utils/usage-normalizer.js';
import { candidate } from '../scripts/ops/luna-capacity-model.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { proxyRouteHash } from '../src/utils/proxy-pool-store.js';
import '../src/converters/register-converters.js';

// Only authentication/adapter construction and unrelated UI/plugin plumbing are
// replaced. Selection, retry decisions, RPM and all provider leases stay real.
let mockAdapterFactory;
let mockMiddleware;
const mockHooks = [];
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
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar:c=>c, configureAxiosProxy:c=>c,
    isTLSSidecarEnabledForProvider:()=>false, getProxyConfigForProvider:()=>null }));
jest.mock('../src/providers/adapter.js', () => ({ ...jest.requireActual('../src/providers/adapter.js'),
    getServiceAdapter:config=>mockAdapterFactory(config), invalidateServiceAdapter:jest.fn(), serviceInstances:{} }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager:()=>({
    isPublicRoute:()=>false, isPluginStaticPath:()=>false, executeRoutes:async()=>false,
    executeAuth:async()=>({ authorized:true }),
    executeMiddleware:async()=>{ mockMiddleware?.(); return { handled:false }; },
    executeHook:async(name, args)=>{ mockHooks.push({ name, args, store:mockRequestContext.getStore() }); }
}) }));

const TYPE = 'openai-codex-oauth', MODEL = 'gpt-6-luna';
const isolated = process.env.LUNA_POOL_HTTP_ISOLATED === 'true';
const suite = isolated ? describe : describe.skip;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeoutMs = 5000) {
    const end = performance.now() + timeoutMs;
    while (performance.now() < end) { if (await check()) return; await sleep(10); }
    throw new Error(`Isolated Luna condition failed: ${label}`);
}
const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
const completed = () => ({ type:'response.completed', response:{ id:'luna-synthetic-response', object:'response',
    status:'completed', model:MODEL, output:[{ id:'message', type:'message', role:'assistant',
        content:[{ type:'output_text', text:'luna-synthetic-ok' }] }],
    usage:{ input_tokens:10, output_tokens:5, total_tokens:15 } } });
const source = extra => ({ model:MODEL, stream:false, input:'synthetic fixture', ...extra });
function assertIsolation() {
    if (!isolated || !/^luna-smoke-int-[a-z0-9-]+$/.test(process.env.LUNA_POOL_REDIS_CONTAINER || '')
        || process.env.LUNA_POOL_REDIS_HOST !== '127.0.0.1' || process.env.LUNA_POOL_REDIS_PORT !== '6379'
        || Object.values(os.networkInterfaces()).flat().some(n=>!n.internal)) {
        throw new Error('Use the exclusive offline fixture runner; only private Redis 127.0.0.1:6379 is allowed');
    }
}

suite('Luna pool HTTP / exclusive offline Redis', () => {
    let f;
    const rpmNamespace='aiclient2api:luna-http-rpm-'+randomUUID();
    beforeAll(async()=>{
        assertIsolation();
        const redis=new RedisRespClient({host:'127.0.0.1',port:6379});
        try {
            if(await redis.command(['GET','luna-pool-http:isolated-owner'])!==process.env.LUNA_POOL_REDIS_CONTAINER) throw new Error('Exclusive Redis owner mismatch');
            const warm=new RedisLeaseCoordinator({redis,epoch:'luna-http-warm-'+randomUUID(),providerRpmNamespace:rpmNamespace});
            await warm.synchronize();
            // A fresh Redis legitimately starts with a 60s RPM safety window.
            // Wait it out on the real clock; do not bypass or edit limiter keys.
            const wait=Math.max(0,Number(await redis.command(['GET',rpmNamespace+':epoch']))-Date.now())+25;
            console.info(JSON.stringify({kind:'synthetic-rpm-natural-warmup',waitMs:wait}));
            await sleep(wait);
        } finally { await redis.close(); }
    },75000);
    beforeEach(async () => { mockHooks.length = 0; });
    afterEach(async () => { await f?.close(); f = null; });

    async function fixture({ scenario='ok', timeout=250, enteredAgoMs=0, upstreamDelay=0 } = {}) {
        const internal = scenario.startsWith('strict-overload');
        // A caller cannot redirect this test to another Redis or use a live URL.
        assertIsolation();
        const redis = new RedisRespClient({ host:'127.0.0.1', port:6379 });
        if (await redis.command(['GET', 'luna-pool-http:isolated-owner']) !== process.env.LUNA_POOL_REDIS_CONTAINER) {
            await redis.close(); throw new Error('Exclusive Redis owner marker mismatch');
        }
        const epoch = 'luna-http-' + randomUUID();
        const coordination = new RedisLeaseCoordinator({ redis, epoch, providerRpmNamespace:rpmNamespace, workerId:'synthetic-worker' });
        const wires=[], stores=[], adapters=new Map(), timers=new Set(), releases=[],keyReleases=[];
        const later = (fn, ms) => { const t=setTimeout(()=>{timers.delete(t); fn();}, ms); timers.add(t); };
        const upstream = http.createServer(async(req,res)=>{
            for await (const _chunk of req) { /* discard the fixed synthetic input */ }
            const uuid = req.headers['chatgpt-account-id'];
            const wire = { uuid, group:uuid?.[0], at:performance.now(), closed:false };
            wires.push(wire); res.on('close', ()=>{wire.closed=true;});
            const first = wires.length === 1;
            if (first && scenario === 'reset') return res.destroy();
            res.writeHead(200, {'content-type':'text/event-stream'});
            if (['max_output_tokens','content_filter'].includes(scenario)) {
                return res.end(frame({type:'response.incomplete', response:{...completed().response,
                    status:'incomplete', incomplete_details:{reason:scenario}}}));
            }
            if (first && internal) {
                return res.end(frame({type:'response.failed',sequence_number:3,response:{
                    id:'synthetic',object:'response',created_at:1700000000,status:'failed',background:false,
                    incomplete_details:null,user:null,metadata:{},usage:null,output:[],model:MODEL,tools:[],
                    tool_choice:'auto',parallel_tool_calls:true,previous_response_id:null,max_output_tokens:null,
                    max_tool_calls:null,text:{format:{type:'text'}},reasoning:{effort:'high',summary:'auto'},
                    store:false,temperature:1,top_p:1,truncation:'disabled',
                    error:{code:'server_is_overloaded',type:'service_unavailable_error',param:null,message:'synthetic overload',
                        headers:{'retry-after':'1','retry-after-ms':'1000'}}
                }}));
            }
            if (first && ['timeout','abort'].includes(scenario)) {
                res.write(frame({ type:'response.created', response:{ status:'in_progress', output:[] } })); return;
            }
            if (first && ['tool','delivered'].includes(scenario)) {
                res.write(frame(scenario === 'tool'
                    ? { type:'response.output_item.added', item:{ id:'tool', type:'function_call', name:'synthetic', arguments:'{}' } }
                    : { type:'response.output_text.delta', item_id:'message', delta:'synthetic delivered' }));
                later(()=>res.destroy(), 45); return;
            }
            const finish=()=>res.end(frame(completed()));
            if(upstreamDelay) later(finish,upstreamDelay); else finish();
        });
        await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
        const runtimeDir = fs.mkdtempSync(path.join('tests/fixtures/', 'luna-pool-runtime-'));
        const proxyPath = path.resolve(runtimeDir, 'proxies.json');
        fs.writeFileSync(proxyPath, JSON.stringify(['A','B','C','D'].map(group=>{
            const p={id:`synthetic-${group}`,url:`http://127.0.0.1:${upstream.address().port}`,enabled:true};
            return {...p,geo:{status:'verified',routeHash:proxyRouteHash(p),countryCode:'US',ip:'127.0.0.1',timezone:'UTC'}};
        })));
        const config = { MODEL_PROVIDER:TYPE, UI_ENABLED:false, PROMPT_LOG_MODE:'none',
            PROXY_POOLS_FILE_PATH:proxyPath, CODEX_BASE_URL:`http://127.0.0.1:${upstream.address().port}`,
            CODEX_NO_CONTENT_TIMEOUT_MS:timeout, CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS:internal?1:0,
            CODEX_OVERLOAD_RETRY_DELAY_MS:0,
            lunaRetry:{egressMode:'enforce',budgetMode:'enforce',
                ...(internal ? {maxRetryRatio:0,retryBurst:scenario==='strict-overload-allow'?1:0} : {})},
            potluckKeyData:{id:'synthetic-luna-key',routingMode:'pool',queueTimeoutMs:40000,concurrencyLimit:214,queueLimit:1200},
            providerPools:{[TYPE]:candidate('phase1').accounts.map(a=>({uuid:a.id,customName:a.id,
                isHealthy:true, lastKnownCodexPlan:'pro', codexAccountKey:`synthetic-${a.id.toLowerCase()}`,
                codexAllowNonLuna:a.nonLunaText, PROXY_ID:`synthetic-${a.group}`,
                concurrencyLimit:a.total,lunaConcurrencyLimit:a.luna,nonLunaConcurrencyLimit:a.nonLuna,
                providerWeight:a.weight,rpmLimit:180,lunaRpmLimit:180,nonLunaRpmLimit:180,
                identity:'fixed',retryPolicy:internal?'strict':'legacy',session:'off',timeContext:'native'}))} };
        mockAdapterFactory = nodeConfig => {
            if (adapters.has(nodeConfig.uuid)) return adapters.get(nodeConfig.uuid);
            const adapter = new CodexApiServiceAdapter(nodeConfig), service=adapter.codexApiService;
            service.isInitialized=true; service.accessToken='synthetic-not-a-credential'; service.accountId=nodeConfig.uuid;
            service.isExpiryDateNear=()=>false;
            service._applySidecar=c=>{ c.proxy=false; return c; };
            service.triggerBackgroundRefresh=()=>{};
            adapters.set(nodeConfig.uuid,adapter); return adapter;
        };
        await coordination.synchronize();
        await initApiService(config,false,{persistenceEnabled:false,coordination});
        const manager=getProviderPoolManager();
        // Exercise the actual reload path, then check the field the scheduler reads.
        await initApiService(config,false,{persistenceEnabled:false,coordination});
        expect(manager.providerStatus[TYPE].map(p=>({uuid:p.uuid,weight:p.config.providerWeight})))
            .toEqual(candidate('phase1').accounts.map(a=>({uuid:a.id,weight:a.weight})));
        // Observe the real release; never replace its lease implementation.
        const release = coordination.release.bind(coordination);
        coordination.release=async id=>{releases.push({id,at:performance.now()});return release(id);};
        const releaseKey=coordination.releasePotluckKeyLease.bind(coordination);
        coordination.releasePotluckKeyLease=async lease=>{
            keyReleases.push(typeof lease==='object'?lease.leaseId:lease); return releaseKey(lease);
        };
        mockMiddleware=()=>{const s=mockRequestContext.getStore(); if(!stores.includes(s)){
            stores.push(s); if(enteredAgoMs)s.requestEnteredAt=performance.now()-enteredAgoMs;
        }};
        const server=http.createServer(createRequestHandler(config,manager));
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        f={config,manager,coordination,redis,wires,stores,releases,keyReleases,adapters,url:`http://127.0.0.1:${server.address().port}`,
            post:async(extra={},signal)=>{
                try { return await fetch(f.url+'/v1/responses',{method:'POST',headers:{'content-type':'application/json'},
                    body:JSON.stringify(source(extra)),signal:signal||AbortSignal.timeout(Math.max(8000,timeout+5000))}); }
                catch(error){
                    if(signal?.aborted)throw error;
                    const log=jest.requireMock('../src/utils/logger.js').default;
                    console.info(JSON.stringify({kind:'synthetic-http-failure',wires:wires.length,stores:stores.length,
                        ready:coordination.ready,queue:await coordination.providerQueueSnapshot(),
                        logs:[...log.warn.mock.calls,...log.error.mock.calls].map(c=>String(c[0])).slice(-8)}));
                    throw error;
                }
            },
            close:async()=>{
                mockMiddleware=null;
                timers.forEach(clearTimeout);
                server.closeAllConnections(); upstream.closeAllConnections();
                await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>upstream.close(r))]);
                await Promise.all(stores.map(s=>closeProviderLeaseScope(s)));
                clearTimeout(manager.saveTimer); manager.pendingSaves?.clear();
                coordination.providerQueue?.close(); coordination.renewTimers.forEach(clearInterval);
                adapters.forEach(a=>a.codexApiService.stopCacheCleanup());
                await coordination.drainPending(); await redis.close();
                fs.rmSync(runtimeDir,{recursive:true});
            }};
        f.rpmBefore=await rpmUsed();
        return f;
    }

    function hooks(name,store=f.stores[0]) { return mockHooks.filter(h=>h.name===name&&h.store===store); }
    function assertReleasedStore(s) {
        expect(s.lunaRetryReleaseUncertain).not.toBe(true);
        expect(s.lunaRetryTelemetryFailed).not.toBe(true);
        expect(s.lunaDeadline).toBeDefined();
        expect(hooks('onRequestCompleted',s)).toHaveLength(1);
    }
    async function released(checkedCount = 0) {
        await until(()=>f.stores.every(s=>s.providerLeaseScope?.closed&&s.providerLeaseScope.pending.size===0),'request scope release');
        expect((await f.coordination.listProviderLeases()).total).toBe(0);
        expect((await f.coordination.providerQueueSnapshot()).total).toBe(0);
        expect(f.coordination.activeLeases.size).toBe(0);
        expect(f.coordination.activePotluckKeyLeases.size).toBe(0);
        expect(new Set(f.keyReleases).size).toBe(f.keyReleases.length);
        expect(f.keyReleases).toHaveLength(checkedCount + f.stores.filter(s=>!s.lunaDeadlineExpired).length);
        expect(new Set(f.releases.map(r=>r.id)).size).toBe(f.releases.length);
        const root=f.coordination.namespace+':luna-retry:v1';
        expect(Number(await f.redis.command(['ZCARD',root+':active']))).toBe(0);
        expect(await f.redis.command(['KEYS',root+':reservation:*'])).toEqual([]);
        for(const s of f.stores) assertReleasedStore(s);
    }
    function metering(store=f.stores[0]) {
        let usage={};
        for(const h of mockHooks.filter(h=>h.store===store&&['onUnaryResponse','onStreamChunk'].includes(h.name))) {
            usage=mergeAttemptUsage(usage,extractUsage(h.args.nativeResponse,h.args.clientResponse,h.args.nativeChunk,h.args.chunkToSend),h.args.usageAttempt);
        }
        return usage.usage || {};
    }
    async function rpmUsed() {
        let used=0;
        for(const a of candidate('phase1').accounts){
            const hash=createHash('sha256').update(`${TYPE}:${a.id}`).digest('hex');
            used+=Number(await f.redis.command(['ZCARD',`${f.coordination.providerRpmNamespace}:${hash}:window`]));
        }
        return used-(f.rpmBefore||0);
    }

    test('normal unary request completes through real pool admission and releases exactly one lease',async()=>{
        await fixture(); const response=await f.post(); const body=await response.json();
        expect(response.status).toBe(200); expect(body.output[0].content[0].text).toBe('luna-synthetic-ok');
        await released(); expect(f.wires).toHaveLength(1); expect(f.releases).toHaveLength(1);
        expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['success']);
        expect(hooks('onUnaryResponse')).toHaveLength(1); expect(metering().totalTokens).toBe(15);
        expect(await rpmUsed()).toBe(1);
    });

    test.each([['content_filter','incomplete'],['max_output_tokens','truncated']])(
        'HTTP 200 with %s preserves usage without reporting a full delivery',async(scenario,terminal)=>{
            await fixture({scenario});
            const response=await f.post();
            expect(response.status).toBe(200);
            expect((await response.json()).status).toBe('incomplete');
            await released();
            const audit=buildRequestAuditEvent(hooks('onRequestCompleted')[0].args);
            expect(audit.response).toMatchObject({httpStatus:200,upstreamTerminal:terminal,deliveryOutcome:terminal});
            expect(audit.status.outcome).toBe(terminal);
            expect(metering().totalTokens).toBe(15);
            expect(f.wires).toHaveLength(1);
        });

    test.each(['reset','timeout'])('first empty %s switches immediately across egress groups with no duplicate usage',async scenario=>{
        await fixture({scenario}); const response=await f.post(); const body=await response.json();
        expect(response.status).toBe(200); expect(body.output[0].content[0].text).toBe('luna-synthetic-ok');
        await released(); expect(f.wires).toHaveLength(2); expect(f.wires[0].group).not.toBe(f.wires[1].group);
        expect(f.releases).toHaveLength(2); expect(f.releases[0].at).toBeLessThanOrEqual(f.wires[1].at);
        expect(f.wires[1].at-f.wires[0].at).toBeLessThan(2000);
        expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(['error','success']);
        expect(f.stores[0].requestAudit.attempts[0]).toMatchObject(scenario==='reset'?{errorCode:'ECONNRESET'}:{noContentReason:'timeout'});
        expect(hooks('onUnaryResponse')).toHaveLength(1); expect(metering().totalTokens).toBe(15);
        expect(await rpmUsed()).toBe(2);
    });

    test.each([false,true])('strict same-account overload shares the physical retry budget, allowed=%s', async allowed=>{
        await fixture({scenario:allowed?'strict-overload-allow':'strict-overload-deny',timeout:40000});
        const response=await f.post();
        await response.text();
        await released();
        expect(response.status).toBe(allowed?200:503);
        expect(f.wires).toHaveLength(allowed?2:1);
        expect(new Set(f.wires.map(w=>w.uuid)).size).toBe(1);
        expect(f.releases).toHaveLength(1);
        expect(await rpmUsed()).toBe(allowed?2:1);
        expect(f.stores[0].requestAudit.attempts.map(a=>a.status)).toEqual(allowed?['error','success']:['error']);
        expect(hooks('onUnaryResponse')).toHaveLength(allowed?1:0);
        const ledger=f.coordination.namespace+':luna-retry:v1:retries';
        expect(Number(await f.redis.command(['ZCARD',ledger]))).toBe(allowed?1:0);
    });

    test.each(['tools-input','tool','delivered'])('%s prevents cross-account replay and releases the original lease',async scenario=>{
        await fixture({scenario:scenario==='tools-input'?'reset':scenario});
        const response=await f.post(scenario==='tools-input'?{tools:[]}:{}); await response.text();
        expect(response.status).toBeGreaterThanOrEqual(400);
        await released(); expect(f.wires).toHaveLength(1); expect(f.releases).toHaveLength(1);
        expect(f.stores[0].requestAudit.attempts).toHaveLength(1);
        expect(hooks('onUnaryResponse')).toHaveLength(0); expect(metering().totalTokens||0).toBe(0);
        expect(await rpmUsed()).toBe(1);
    });

    test('client disconnect cancels the upstream and reclaims the real lease without metering twice',async()=>{
        await fixture({scenario:'abort',timeout:2000}); const controller=new AbortController();
        const pending=f.post({},controller.signal).catch(e=>e);
        await until(()=>f.wires.length===1,'first upstream send');
        expect((await f.coordination.listProviderLeases()).total).toBe(1);
        controller.abort(); await pending;
        await until(()=>f.wires[0].closed,'upstream socket closed');
        await released(); expect(f.wires).toHaveLength(1); expect(f.releases).toHaveLength(1);
        expect(metering().totalTokens||0).toBe(0); expect(await rpmUsed()).toBe(1);
    });

    test('expired original 110s Luna intent never selects or sends',async()=>{
        await fixture({enteredAgoMs:110001}); const response=await f.post(); await response.text();
        expect(response.status).toBe(504); await released();
        expect(f.wires).toHaveLength(0); expect(f.releases).toHaveLength(0); expect(await rpmUsed()).toBe(0);
        expect(f.stores[0].lunaDeadlineExpired).toBe(true);
    });

    test('all 214 phase1 slots occupied: HTTP waits without sending, then a real release wakes admission',async()=>{
        await fixture(); const held=[];
        try {
            for(const a of candidate('phase1').accounts)for(let i=0;i<a.luna;i++){
                held.push(await f.coordination.acquire([{providerType:TYPE,uuid:a.id,concurrencyLimit:a.total,
                    limitGroup:'luna',groupConcurrencyLimit:a.luna,rpmLimit:180,groupRpmLimit:180}]));
            }
            expect(held).toHaveLength(214); expect((await f.coordination.listProviderLeases()).total).toBe(214);
            const pending=f.post();
            await until(async()=>Number((await f.coordination.providerQueueSnapshot()).total)===1,'real pool queue entry');
            expect(f.wires).toHaveLength(0);
            await f.coordination.release(held.shift().leaseId);
            const response=await pending; await response.text(); expect(response.status).toBe(200);
        } finally { await Promise.all(held.map(lease=>f.coordination.release(lease.leaseId))); }
        await released(); expect(f.wires).toHaveLength(1); expect(await rpmUsed()).toBe(1);
    });

    test('a queued Luna HTTP request waits for the diagnostic on the next slot and is sent exactly once', async () => {
        await fixture({timeout:40000});
        const accounts=candidate('phase1').accounts;
        const first=accounts[0];
        const waitId=randomUUID();
        const target={providerType:TYPE,uuid:first.id,concurrencyLimit:first.total,
            groupConcurrencyLimit:first.nonLuna,rpmLimit:180,groupRpmLimit:180};
        const held=[];
        let diagnostic, pending;
        try {
            for (const a of accounts) for (let i=0;i<a.luna;i++) {
                held.push(await f.coordination.acquire([{providerType:TYPE,uuid:a.id,concurrencyLimit:a.total,
                    limitGroup:'luna',groupConcurrencyLimit:a.luna,rpmLimit:180,groupRpmLimit:180}]));
            }
            pending=f.post();
            await until(async()=>Number((await f.coordination.providerQueueSnapshot()).total)===1,'queued HTTP request');
            expect(await f.coordination.acquireNativeQuality(target,{reportBusy:true,waitId,waitMs:5000})).toEqual({busy:true});
            expect(await rpmUsed()).toBe(0);
            expect(await f.coordination.release(held.shift().leaseId)).toBe(true);
            await sleep(180);
            expect(f.wires).toHaveLength(0);
            expect((await f.coordination.providerQueueSnapshot()).total).toBe(1);
            diagnostic=await f.coordination.acquireNativeQuality(target,{reportBusy:true,waitId,waitMs:4800});
            expect(diagnostic?.uuid).toBe(first.id);
            expect(await rpmUsed()).toBe(1);
            expect((await f.coordination.listProviderLeases()).total).toBe(214);
            expect(await f.coordination.release(diagnostic.leaseId)).toBe(true);
            diagnostic=null;
            const response=await pending;
            expect(response.status).toBe(200);
            expect((await response.json()).status).toBe('completed');
        } finally {
            await f.coordination.cancelNativeQualityWait(target,waitId);
            if (diagnostic?.leaseId) await f.coordination.release(diagnostic.leaseId);
            await Promise.all(held.map(lease=>f.coordination.release(lease.leaseId)));
            await pending?.catch(()=>{});
        }
        await released();
        expect(f.wires).toHaveLength(1);
        expect(f.wires[0].uuid).toBe(first.id);
        expect(f.releases).toHaveLength(216);
        expect(f.keyReleases).toHaveLength(1);
        expect(metering().totalTokens).toBe(15);
        expect(await rpmUsed()).toBe(2);
    });

    const loadTest=process.env.LUNA_POOL_HTTP_REALTIME_600==='true'?test:test.skip;
    const minutes=Number(process.env.LUNA_POOL_HTTP_MINUTES || 1);
    const windowMs=minutes*60000;
    loadTest('opt-in real-clock 600/min: completion, RPM accounting and complete lease release',async()=>{
        expect(Number.isInteger(minutes) && minutes>=1 && minutes<=30).toBe(true);
        await fixture({timeout:40000,upstreamDelay:13490});
        const start=performance.now(), pending=[], latency=[], statuses={},peakByAccount={};
        const offered=minutes*600;
        let checkedCount=0, checkedTokens=0;
        // Do not retain every response, hook payload and request context for a
        // long run. Check each settled request before dropping its references.
        function collectCompleted() {
            const done=new Set(f.stores.filter(s=>s.providerLeaseScope?.closed &&
                !s.providerLeaseScope.pending.size && hooks('onRequestCompleted',s).length));
            for (const s of done) {
                assertReleasedStore(s);
                expect(s.lunaDeadlineExpired).not.toBe(true);
                const tokens=metering(s).totalTokens;
                expect(tokens).toBe(15);
                checkedTokens+=tokens;
                checkedCount++;
            }
            const retain=items=>items.filter(item=>!done.has(item.store || item));
            f.stores.splice(0,f.stores.length,...retain(f.stores));
            mockHooks.splice(0,mockHooks.length,...retain(mockHooks));
            const log=jest.requireMock('../src/utils/logger.js').default;
            for (const level of ['debug','info','warn','error']) log[level].mockClear();
        }
        let peakLeases=0,invalidResponses=0,transportErrors=0;
        const sampler=setInterval(()=>{
            peakLeases=Math.max(peakLeases,f.coordination.activeLeases.size);
            const current={};
            for(const lease of f.coordination.activeLeases.values()){
                const uuid=lease.providerKey?.split(':').at(-1); current[uuid]=(current[uuid]||0)+1;
            }
            for(const [uuid,count] of Object.entries(current))peakByAccount[uuid]=Math.max(peakByAccount[uuid]||0,count);
        },20);
        sampler.unref();
        try {
        for(let i=0;i<offered;i++){
            if(i>0 && i%600===0){
                collectCompleted();
                console.info(JSON.stringify({kind:'luna-minute',offered:i,completed:latency.length,invalidResponses,
                    transportErrors,peakLeases,active:f.coordination.activeLeases.size,queue:(await f.coordination.providerQueueSnapshot()).total}));
            }
            await sleep(Math.max(0,start+i*100-performance.now()));
            pending.push((async()=>{
                const at=performance.now(); const r=await f.post();
                statuses[r.status]=(statuses[r.status]||0)+1;
                try {
                    const body=await r.json();
                    if(body.object!=='response'||body.status!=='completed'||body.output?.[0]?.content?.[0]?.text!=='luna-synthetic-ok'
                        ||body.usage?.total_tokens!==15) invalidResponses++;
                } catch { invalidResponses++; }
                latency.push(performance.now()-at);
            })().catch(()=>{transportErrors++;}));
        }
        await Promise.all(pending); await sleep(Math.max(0,start+windowMs-performance.now()));
        await released(checkedCount);
        expect(checkedCount+f.stores.length).toBe(offered);
        const accounts=[];
        for(const a of candidate('phase1').accounts){
            const times=f.wires.filter(w=>w.uuid===a.id).map(w=>w.at); let left=0,maxRollingSends=0;
            for(let right=0;right<times.length;right++){
                while(times[left]<=times[right]-60000)left++;
                maxRollingSends=Math.max(maxRollingSends,right-left+1);
            }
            const rpm=await providerRpmState(f.coordination,TYPE,a.id,180,false,{group:'luna',limit:180});
            accounts.push({uuid:a.id,weight:a.weight,sends:times.length,peakLeases:peakByAccount[a.id]||0,maxRollingSends,
                rpmWindowUsed:rpm.used});
        }
        latency.sort((a,b)=>a-b);
        console.info(JSON.stringify({kind:'synthetic-luna-http-600',offered,offerWindowMs:windowMs,
            elapsedMs:Math.round(performance.now()-start),syntheticUpstreamMs:13490,peakLeases,
            statuses,invalidResponses,transportErrors,p95Ms:Math.round(latency[Math.ceil(offered*.95)-1]),p99Ms:Math.round(latency[Math.ceil(offered*.99)-1]),
            activeLeases:0,activeKeyLeases:0,queue:0,accounts}));
        expect(statuses).toEqual({'200':offered}); expect(invalidResponses).toBe(0); expect(transportErrors).toBe(0);
        expect(f.wires).toHaveLength(offered); expect(f.releases).toHaveLength(offered); expect(f.keyReleases).toHaveLength(offered);
        expect(peakLeases).toBeGreaterThanOrEqual(100); expect(peakLeases).toBeLessThanOrEqual(214);
        expect(f.stores.reduce((n,s)=>n+(metering(s).totalTokens||0),checkedTokens)).toBe(offered*15);
        for(const result of accounts){
            const a=candidate('phase1').accounts.find(a=>a.id===result.uuid);
            expect(result.sends).toBeGreaterThan(0); expect(result.peakLeases).toBeGreaterThan(0);
            expect(result.peakLeases).toBeLessThanOrEqual(Math.min(a.total,a.luna));
            expect(result.maxRollingSends).toBeLessThanOrEqual(180); expect(result.rpmWindowUsed).toBeLessThanOrEqual(180);
        }
        } finally { clearInterval(sampler); }
    },windowMs+45000);
});
