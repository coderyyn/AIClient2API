import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import requestContext from '../src/utils/context.js';
import { PotluckKeyConcurrencyLimiter } from '../src/plugins/api-potluck/key-concurrency-limiter.js';

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        getCurrentRequestId: () => null
    }
}));

jest.mock('../src/providers/adapter.js', () => ({
    getServiceAdapter: jest.fn(config => ({ providerUuid: config.uuid })),
    getRegisteredProviders: jest.fn(() => ['openai-codex-oauth', 'openai-custom']),
    invalidateServiceAdapter: jest.fn(),
    serviceInstances: {}
}));

import {
    getCodexNoContentAlternative,
    getApiServiceWithFallback,
    getProviderPoolManager,
    initApiService
} from '../src/services/service-manager.js';

const providerType = 'openai-codex-oauth';
const MODEL = 'gpt-6-sol';
let tempDir;

function provider(uuid, overrides = {}) {
    return {
        uuid,
        customName: uuid,
        codexAccountKey: `account-${uuid}`,
        lastKnownCodexPlan: 'pro',
        supportedModels: ['gpt-6-sol', 'gpt-6-luna'],
        ...overrides
    };
}

function allProviders() {
    return ['codex-a', 'codex-b', 'codex-c', 'codex-d'].map(uuid => provider(uuid));
}

function createConfig({
    providers = allProviders(),
    keyId = 'key-1',
    keyData = {},
    sessionId = 'session-a'
} = {}) {
    return {
        MODEL_PROVIDER: providerType,
        PROVIDER_POOLS_FILE_PATH: path.join(tempDir, 'provider-pools.json'),
        CODEX_POTLUCK_STICKY_PROVIDER_ENABLED: true,
        CODEX_RETRY_AUDIT_DIR: path.join(tempDir, 'retry-audit'),
        potluckApiKey: 'maki_test_secret_not_persisted',
        potluckKeyData: {
            id: keyId,
            name: keyId,
            routingMode: 'pool',
            fixedCredential: null,
            manualLock: false,
            ...keyData
        },
        _codexCacheAffinityScope: sessionId ? { sessionId } : {},
        _codexOverloadFailoverKey: sessionId ? `session:${sessionId}` : null,
        providerPools: { [providerType]: providers }
    };
}

async function initialize(config) {
    await initApiService(config, false, { persistenceEnabled: false });
    return getProviderPoolManager();
}

// A follow-up request that shares the provider pool (and so health/load state) with `base`.
function nextRequest(base, sessionId) {
    return createConfig({
        providers: base.providerPools[providerType],
        keyId: base.potluckKeyData.id,
        keyData: base.potluckKeyData,
        sessionId
    });
}

function setHealthy(manager, uuid, isHealthy) {
    manager.providerStatus[providerType].find(p => p.uuid === uuid).config.isHealthy = isHealthy;
}

beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiclient2api-key-routing-'));
});

test.each([
    ['gemini-antigravity', 'pool', 60000],
    ['openai-codex-oauth', 'pool', undefined],
    ['openai-codex-oauth', 'restricted', 60000],
    ['openai-codex-oauth', 'fixed', 60000]
])('retry after 60 seconds retains prior selection behavior for %s/%s timeout=%s', async (type, routingMode, queueTimeoutMs) => {
    const model = type === providerType ? MODEL : 'gemini-2.5-flash';
    const config = createConfig({ sessionId: null, keyData: { routingMode, queueTimeoutMs,
        fixedCredential: { providerType, uuid: 'codex-b' }, restrictedCredentialUuids: ['codex-a', 'codex-b'] } });
    config.MODEL_PROVIDER = type;
    config.providerPools = { [type]: [provider('codex-a', { supportedModels: [model] }), provider('codex-b', { supportedModels: [model] })] };
    const manager = await initialize(config);
    const now = Date.now();
    const store = {};
    await requestContext.run(store, async () => {
        await getApiServiceWithFallback(config, model, { acquireSlot: true });
        jest.spyOn(Date, 'now').mockReturnValue(now + 61000);
        await expect(getApiServiceWithFallback(config, model, { acquireSlot: true, excludeProviderUuids: ['codex-a'] })).resolves.toBeDefined();
    });
    // Scope cleanup is deliberately local to this test; no shared timer changes.
    const { closeProviderLeaseScope } = await import('../src/runtime/provider-lease-scope.js');
    await closeProviderLeaseScope(store);
});

afterEach(() => {
    jest.restoreAllMocks();
    const manager = getProviderPoolManager();
    if (manager?.saveTimer) {
        clearTimeout(manager.saveTimer);
        manager.saveTimer = null;
    }
    manager?.pendingSaves?.clear();
    fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Codex key routing without credential groups', () => {
    describe('routing modes', () => {
        test.each([
            ['pool', { routingMode: 'pool' }],
            ['legacy auto with a primary group', { routingMode: 'auto', primaryGroupId: 'group-a' }],
            ['missing routing fields', { routingMode: undefined }]
        ])('%s uses the whole pool with a session sticky key', async (_label, keyData) => {
            const config = createConfig({ keyData });
            const manager = await initialize(config);
            const selectSpy = jest.spyOn(manager, 'selectProviderWithFallback');

            await getApiServiceWithFallback(config, MODEL);

            expect(selectSpy).toHaveBeenCalledTimes(1);
            const options = selectSpy.mock.calls[0][2];
            expect(options.allowedProviderUuids).toBeUndefined();
            expect(options.stickyProviderKey).toEqual(expect.any(String));
            expect(config._codexRouting).toMatchObject({
                routingMode: 'pool',
                selectedGroupId: null,
                affinitySource: 'session_id'
            });
        });

        test('fixed keys use their credential without needing a group', async () => {
            const fixedCredential = { providerType, uuid: 'codex-c' };
            const config = createConfig({ keyData: { routingMode: 'fixed', fixedCredential } });
            await initialize(config);

            const result = await getApiServiceWithFallback(config, MODEL);

            expect(result.uuid).toBe('codex-c');
            expect(config._codexRouting.routingMode).toBe('fixed');
        });

        test('restricted keys stay inside their credential set', async () => {
            const restrictedCredentialUuids = ['codex-c', 'codex-d'];
            const config = createConfig({ keyData: { routingMode: 'restricted', restrictedCredentialUuids } });
            await initialize(config);

            for (let i = 0; i < 8; i += 1) {
                const result = await getApiServiceWithFallback(nextRequest(config, `r-${i}`), MODEL);
                expect(restrictedCredentialUuids).toContain(result.uuid);
            }
        });
    });

    describe('candidate set and diagnostics', () => {
        test('can pick any healthy credential when one is unhealthy', async () => {
            const config = createConfig();
            const manager = await initialize(config);
            setHealthy(manager, 'codex-a', false);

            const result = await getApiServiceWithFallback(config, MODEL);

            expect(['codex-b', 'codex-c', 'codex-d']).toContain(result.uuid);
            expect(config._codexRouting).toMatchObject({
                selectedGroupId: null,
                selectedProviderUuid: result.uuid
            });
            expect(config._codexRouteResult).toMatchObject({
                selectedProviderUuid: result.uuid,
                providerSwitchCount: 0,
                consistencyStatus: 'consistent'
            });
        });

        test('honours the credential-level notSupportedModels exclusion', async () => {
            const providers = allProviders().map(p =>
                p.uuid === 'codex-b' ? { ...p, notSupportedModels: [MODEL] } : p);
            const config = createConfig({ providers });
            await initialize(config);

            const seen = new Set();
            for (let i = 0; i < 12; i += 1) {
                seen.add((await getApiServiceWithFallback(nextRequest(config, `s-${i}`), MODEL)).uuid);
            }

            expect(seen.has('codex-b')).toBe(false);
        });
    });

    describe('session stickiness and spreading', () => {
        test('keeps one session on one credential across requests', async () => {
            const base = createConfig({ sessionId: 'long-session' });
            await initialize(base);

            const picked = [];
            for (let i = 0; i < 6; i += 1) {
                picked.push((await getApiServiceWithFallback(nextRequest(base, 'long-session'), MODEL)).uuid);
            }

            expect(new Set(picked).size).toBe(1);
        });

        test('spreads distinct new sessions over every healthy credential', async () => {
            const base = createConfig();
            await initialize(base);

            const counts = {};
            for (let i = 0; i < 24; i += 1) {
                const res = await getApiServiceWithFallback(nextRequest(base, `new-session-${i}`), MODEL);
                counts[res.uuid] = (counts[res.uuid] || 0) + 1;
            }

            expect(Object.keys(counts).sort()).toEqual(['codex-a', 'codex-b', 'codex-c', 'codex-d']);
            expect(Math.max(...Object.values(counts))).toBeLessThanOrEqual(12);
        });

        test('moves a session to another credential once its bound credential is unhealthy', async () => {
            const base = createConfig({ sessionId: 'sticky-failover' });
            const manager = await initialize(base);

            const first = await getApiServiceWithFallback(nextRequest(base, 'sticky-failover'), MODEL);
            setHealthy(manager, first.uuid, false);
            const second = await getApiServiceWithFallback(nextRequest(base, 'sticky-failover'), MODEL);

            expect(second.uuid).not.toBe(first.uuid);
        });

        test('never routes to unhealthy credentials', async () => {
            const base = createConfig();
            const manager = await initialize(base);
            setHealthy(manager, 'codex-a', false);
            setHealthy(manager, 'codex-b', false);

            const seen = new Set();
            for (let i = 0; i < 10; i += 1) {
                seen.add((await getApiServiceWithFallback(nextRequest(base, `h-${i}`), MODEL)).uuid);
            }

            expect([...seen].sort()).toEqual(['codex-c', 'codex-d']);
        });
    });
});


describe('provider RPM routing boundaries', () => {
    test.each([
        { routingMode: 'fixed', fixedCredential: { providerType, uuid: 'codex-a' } },
        { routingMode: 'restricted', fixedCredential: { providerType, uuid: 'codex-b' }, restrictedCredentialUuids: ['codex-a', 'codex-b'] }
    ])('preserves local RPM error for $routingMode without expanding authorized candidates', async keyData => {
        const { createProviderRpmError } = await import('../src/runtime/provider-rpm.js');
        const config = createConfig({ keyData });
        const pool = await initialize(config);
        const failure = createProviderRpmError({ limit: 180, used: 180, retryAfterMs: 1000 });
        const acquire = jest.spyOn(pool, 'acquireSlotWithFallback').mockRejectedValue(failure);
        await expect(getApiServiceWithFallback(config, MODEL, { acquireSlot: true }))
            .rejects.toMatchObject({ code: 'PROVIDER_RPM_LIMIT_EXCEEDED', status: 429 });
        expect(acquire).toHaveBeenCalledTimes(1);
        expect(acquire.mock.calls[0][2]).toMatchObject({ allowedProviderUuids: keyData.restrictedCredentialUuids || ['codex-a'], disableProviderFallback: true });
    });
    test('an RPM-rejected account stays excluded even when later upstream retries allow reuse', async () => {
        const { default: context } = await import('../src/utils/context.js');
        const config = createConfig();
        const pool = await initialize(config);
        const select = jest.spyOn(pool, 'selectProviderWithFallback');
        await context.run({ providerRpmExcludedUuids: ['codex-a'] }, async () => {
            const result = await getApiServiceWithFallback(config, MODEL, { allowExcludedProviderFallback: true });
            expect(result.uuid).not.toBe('codex-a');
        });
        expect(select.mock.calls[0][2].excludeProviderUuids).toContain('codex-a');
    });
});


describe('verified Edge leases and the application key limiter', () => {
    test.each([
        ['openai-codex-oauth', false], ['openai-codex-oauth', true],
        ['gemini-antigravity', false], ['gemini-antigravity', true]
    ])('%s bypasses application key concurrency only when verified=%s', async (type, verified) => {
        const config = createConfig({ keyData: { concurrencyLimit: 1, concurrencyMode: 'enforce' } });
        config.MODEL_PROVIDER = type;
        if (type === 'gemini-antigravity') config.providerPools = { [type]: [{ uuid: 'gemini-test', isHealthy: true }] };
        const pool = await initialize(config);
        const acquire = jest.spyOn(PotluckKeyConcurrencyLimiter.prototype, 'acquire').mockResolvedValue({ release: jest.fn().mockResolvedValue(true) });
        jest.spyOn(pool, 'acquireSlotWithFallback').mockRejectedValue(new Error('fixture selection stopped'));
        await requestContext.run({ edgeAdmissionLease: { leaseId: 'untrusted-header', ...(verified ? { verified: true } : {}) } }, async () => {
            await expect(getApiServiceWithFallback(config, type === 'gemini-antigravity' ? 'gemini-2.5-flash' : MODEL, { acquireSlot: true })).rejects.toThrow('fixture selection stopped');
        });
        expect(acquire).toHaveBeenCalledTimes(verified ? 0 : 1);
    });
});

import { closeProviderLeaseScope } from '../src/runtime/provider-lease-scope.js';
import { selectWithCodexPoolWait } from '../src/runtime/codex-pool-wait.js';

describe('pool admission retains the original request deadline', () => {
    test.each(['release', 'cooldown'])('rechecks pool eligibility after %s and retains a single Key lease', async kind => {
        const config = createConfig({ providers: [provider('codex-a', { concurrencyLimit: 1, queueLimit: 1 })], keyData: { concurrencyLimit: 1, queueLimit: 1, queueTimeoutMs: 40000 } });
        const pool = await initialize(config);
        const account = pool.providerStatus[providerType][0];
        if (kind === 'release') account.state.activeCount = 1;
        else pool.markCodexRateLimitCooldown(providerType, { uuid: 'codex-a' }, 'general', 'offline 429', new Date(Date.now()+120));
        const store = {};
        await requestContext.run(store, async () => {
            const pending = getApiServiceWithFallback(config, MODEL, { acquireSlot: true });
            if (kind === 'release') setTimeout(() => { pool.releaseAccountSlot(providerType, 'codex-a'); }, 120);
            const start = Date.now();
            const result = await pending;
            expect(result.uuid).toBe('codex-a');
            expect(Date.now()-start).toBeLessThan(2000);
            expect(store.providerQueueDeadlineAt).toBeLessThanOrEqual(start+40000);
            expect(store.potluckKeyConcurrencyLease).toBeTruthy();
            const releaseKey = jest.spyOn(store.potluckKeyConcurrencyLease, 'release');
            await pool.releaseAccountSlot(providerType, 'codex-a');
            expect(account.state.activeCount).toBe(0);
            expect(releaseKey).not.toHaveBeenCalled();
            await closeProviderLeaseScope(store);
            expect(releaseKey).toHaveBeenCalledTimes(1);
        });
    });
    test('does not extend the original 40000ms deadline when the whole pool remains full', async () => {
        const config=createConfig({providers:[provider('codex-a',{concurrencyLimit:1,queueLimit:1})],keyData:{queueTimeoutMs:40000}});
        const pool=await initialize(config);pool.providerStatus[providerType][0].state.activeCount=1;
        jest.useFakeTimers();
        try {
            await requestContext.run({},async()=>{
                const start=Date.now();const pending=getApiServiceWithFallback(config,MODEL,{acquireSlot:true}).catch(e=>e);
                await jest.advanceTimersByTimeAsync(39999);
                let settled=false;pending.then(()=>{settled=true;});await Promise.resolve();expect(settled).toBe(false);
                await jest.advanceTimersByTimeAsync(101);
                expect(await pending).toMatchObject({status:429,providerQueueOutcome:'timeout'});
                expect(Date.now()-start).toBeLessThanOrEqual(40100);
            });
        } finally {jest.useRealTimers();}
    });
    test('abortSignal cancels full-pool waiting immediately with 499',async()=>{
        const config=createConfig({providers:[provider('codex-a',{concurrencyLimit:1,queueLimit:1})],keyData:{queueTimeoutMs:40000}});
        const pool=await initialize(config);pool.providerStatus[providerType][0].state.activeCount=1;
        const controller=new AbortController();
        await requestContext.run({},async()=>{
            const start=Date.now();const pending=getApiServiceWithFallback(config,MODEL,{acquireSlot:true,abortSignal:controller.signal});
            setTimeout(()=>controller.abort(),20);
            await expect(pending).rejects.toMatchObject({status:499,code:'REQUEST_ABORTED'});
            expect(Date.now()-start).toBeLessThan(500);
            expect(pool.providerStatus[providerType][0].state.activeCount).toBe(1);
        });
    });
    test('without configured waiting the existing immediate capacity failure is retained',async()=>{
        const config=createConfig({providers:[provider('codex-a',{concurrencyLimit:1,queueLimit:0})]});
        const pool=await initialize(config);pool.providerStatus[providerType][0].state.activeCount=1;
        const start=Date.now();
        await requestContext.run({},async()=>{
            await expect(getApiServiceWithFallback(config,MODEL,{acquireSlot:true})).rejects.toMatchObject({status:429});
        });
        expect(Date.now()-start).toBeLessThan(500);
    });
});

import { EventEmitter } from 'node:events';
import { getServiceAdapter } from '../src/providers/adapter.js';
import { handleUnaryRequest, handleStreamRequest, applyProviderRateLimitCooldown } from '../src/utils/common.js';
class OfflinePoolResponse extends EventEmitter {
    constructor(){super();this.body='';this.headersSent=false;this.writableEnded=false;}
    writeHead(status){this.statusCode=status;this.headersSent=true;}
    setHeader(){}
    write(chunk){this.body+=String(chunk);return true;}
    end(chunk=''){this.body+=String(chunk);this.writableEnded=true;}
}
function offlineRateLimit(){return Object.assign(new Error('offline upstream 429'),{
    response:{status:429,headers:{'retry-after':'0.2'}},origin:'upstream_codex',isCodexRateLimit:true,
    shouldSwitchCredential:true,skipErrorCount:true,details:{reason:'UPSTREAM_RATE_LIMIT'}
});}
describe('pool retry end-to-end with local account slots',()=>{
    test.each(['unary','stream'])('%s all accounts 429 waits for cooldown, succeeds and holds only one account and Key',async mode=>{
        const config=createConfig({keyId:`retry-${mode}`,providers:['codex-a','codex-b'].map(uuid=>provider(uuid,{concurrencyLimit:1})),keyData:{concurrencyLimit:1,queueLimit:1,queueTimeoutMs:40000}});
        const pool=await initialize(config);pool.providerStatus[providerType].forEach(p=>{p.state.activeCount=0;});const seen=new Set();const res=new OfflinePoolResponse();
        const acquireKey=jest.spyOn(PotluckKeyConcurrencyLimiter.prototype,'acquire');
        getServiceAdapter.mockImplementation(()=>({
            async generateContent(){if(seen.size<2){seen.add(config._codexRouting.selectedProviderUuid);throw offlineRateLimit();}return {id:'recovered'};},
            async *generateContentStream(){if(seen.size<2){seen.add(config._codexRouting.selectedProviderUuid);throw offlineRateLimit();}yield {id:'recovered',choices:[{delta:{content:'recovered'},finish_reason:'stop'}]};}
        }));
        const release=jest.spyOn(pool,'releaseAccountSlot');const originalRelease=release.getMockImplementation();
        release.mockImplementation((...args)=>{expect(pool.providerStatus[providerType].reduce((sum,p)=>sum+p.state.activeCount,0)).toBeLessThanOrEqual(1);return originalRelease.apply(pool,args);});
        await requestContext.run({requestAudit:{}},async()=>{
            const first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});
            const started=Date.now();
            await (mode==='unary'?handleUnaryRequest:handleStreamRequest)(res,first.service,MODEL,{},providerType,providerType,'none',null,pool,first.uuid,null,{CONFIG:config,maxRetries:2});
            expect(seen.size).toBe(2);expect(res.body).toContain('recovered');expect(Date.now()-started).toBeGreaterThanOrEqual(190);
            expect(acquireKey).toHaveBeenCalledTimes(1);expect(pool.providerStatus[providerType].every(p=>p.state.activeCount===0)).toBe(true);
            expect(release).toHaveBeenCalledTimes(3);await closeProviderLeaseScope(requestContext.getStore());
        });
    });
    test('repeated upstream 429s stop at the ordinary retry cap before the deadline',async()=>{
        const config=createConfig({keyId:'deadline-429',providers:[provider('codex-a',{concurrencyLimit:1})],keyData:{queueTimeoutMs:40000}});
        const pool=await initialize(config);pool.providerStatus[providerType].forEach(p=>{p.state.activeCount=0;});const res=new OfflinePoolResponse();let attempts=0;
        getServiceAdapter.mockImplementation(()=>({async generateContent(){attempts++;throw offlineRateLimit();}}));
        jest.useFakeTimers();
        try{
            await requestContext.run({},async()=>{
                const first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});const start=Date.now();
                let settled=false;const pending=handleUnaryRequest(res,first.service,MODEL,{},providerType,providerType,'none',null,pool,first.uuid,null,{CONFIG:config,maxRetries:1}).then(()=>{settled=true;});
                await jest.advanceTimersByTimeAsync(39999);expect(settled).toBe(true);
                await jest.advanceTimersByTimeAsync(101);await pending;
                expect(attempts).toBe(2);expect(res.statusCode).toBe(429);expect(Date.now()-start).toBeLessThanOrEqual(40100);
                expect(pool.providerStatus[providerType][0].state.activeCount).toBe(0);await closeProviderLeaseScope(requestContext.getStore());
            });
        }finally{jest.useRealTimers();}
    });
});

describe('review regressions: pool recovery feasibility',()=>{
 test.each(['eligible','runtime','unsupported'])('pool wait combines temporary health and pre-excluded sharing deadlines %s',async kind=>{
  const config=createConfig({providers:[provider('codex-a'),provider('codex-b')],keyData:{queueTimeoutMs:40000}});
  const pool=await initialize(config),now=Date.now(),early=new Date(now+300000).toISOString();
  const a=pool.providerStatus[providerType][0].config;
  Object.assign(a,{isHealthy:false,scheduledRecoveryTime:early});
  if(kind==='runtime')pool.unprovenRuntimeProviders.add(providerType+'/'+a.uuid);
  if(kind==='unsupported')a.notSupportedModels=[MODEL];
  pool.markCodexQuotaBucketUnhealthy(providerType,{uuid:'codex-b'},'general','test',new Date(now+7200000),'subscription_sharing_usage_limit_exceeded');
  await requestContext.run({},async()=>{
   try{await expect(getApiServiceWithFallback(config,MODEL,{acquireSlot:true})).rejects.toMatchObject({status:429,nextRecoveryTime:kind==='eligible'?early:new Date(now+7200000).toISOString()});}
   finally{
    if(kind==='runtime')pool.unprovenRuntimeProviders.delete(providerType+'/'+a.uuid);
    await closeProviderLeaseScope(requestContext.getStore());
   }
  });
 });
 test('pre-queue exclusion and filtered aliases count the same account once',async()=>{
  const config=createConfig({providers:[provider('codex-a',{codexAccountKey:'one-account'}),provider('codex-b',{codexAccountKey:'one-account'})],keyData:{queueTimeoutMs:40000}});
  const pool=await initialize(config),reset=new Date(Date.now()+60000);
  pool.markCodexRateLimitCooldown(providerType,{uuid:'codex-b'},'general','private upstream',reset);
  await requestContext.run({codexPoolRateLimitCooldowns:new Map([['codex-a',reset.getTime()]])},async()=>{
   try{await expect(getApiServiceWithFallback(config,MODEL,{acquireSlot:true})).rejects.toMatchObject({status:429,code:429,nextRecoveryTime:reset.toISOString(),details:{reason:'CODEX_RATE_LIMITED',candidateProviderCount:1,unavailableProviderCount:1}});}
   finally{await closeProviderLeaseScope(requestContext.getStore());}
  });
 });
 test.each(['quota','rate','mixed'])('pre-queue exclusions preserve %s reason and counts',async kind=>{
  const config=createConfig({providers:[provider('codex-a'),provider('codex-b')],keyData:{queueTimeoutMs:40000}});
  const pool=await initialize(config),reset=new Date(Date.now()+60000);
  if(kind!=='rate')pool.markCodexQuotaBucketUnhealthy(providerType,{uuid:'codex-a'},'general','private upstream',reset,'subscription_sharing_usage_limit_exceeded');
  if(kind==='quota')pool.markCodexQuotaBucketUnhealthy(providerType,{uuid:'codex-b'},'general','private upstream',reset,'subscription_sharing_usage_limit_exceeded');
  if(kind==='mixed')pool.markCodexRateLimitCooldown(providerType,{uuid:'codex-b'},'general','private upstream',reset);
  await requestContext.run({codexPoolRateLimitCooldowns:kind==='rate'?new Map([['codex-a',reset.getTime()],['codex-b',reset.getTime()]]):new Map()},async()=>{
   try{
    await expect(getApiServiceWithFallback(config,MODEL,{acquireSlot:true})).rejects.toMatchObject({status:429,code:429,nextRecoveryTime:reset.toISOString(),details:{reason:kind==='quota'?'CODEX_QUOTA_EXHAUSTED':kind==='rate'?'CODEX_RATE_LIMITED':'CODEX_POOL_UNAVAILABLE',candidateProviderCount:2,unavailableProviderCount:2}});
   }finally{await closeProviderLeaseScope(requestContext.getStore());}
  });
 });
 test('pool capacity diagnostics reset between wait turns',async()=>{
  jest.useFakeTimers();
  try{
   const diagnostics={},deadline=Date.now()+40000;let calls=0,settled=false;
   const pending=selectWithCodexPoolWait(async()=>{if(++calls===1)diagnostics.capacityExhausted=true;return null;},{selectionDiagnostics:diagnostics},deadline).then(()=>{settled=true;});
   await jest.advanceTimersByTimeAsync(600);expect(settled).toBe(true);expect(calls).toBe(2);await pending;
  }finally{jest.useRealTimers();}
 });
 test('pending weighted acquire retains its waiter until external cancellation',async()=>{
  jest.useFakeTimers();
  const controller=new AbortController();
  try{
   const deadline=Date.now()+40000;let disabled=false,settled=false,calls=0;
   const pending=selectWithCodexPoolWait(({signal})=>{calls++;return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(Object.assign(new Error('cancelled'),{status:499})),{once:true}));},{selectionDiagnostics:{},signal:controller.signal},deadline,async()=>{},()=>disabled?Infinity:deadline).catch(error=>{settled=true;return error;});
   await jest.advanceTimersByTimeAsync(150);expect(calls).toBe(1);disabled=true;
   await jest.advanceTimersByTimeAsync(150);expect(settled).toBe(false);expect(calls).toBe(1);
   controller.abort();expect(await pending).toMatchObject({status:499,code:'REQUEST_ABORTED'});
  }finally{controller.abort();jest.useRealTimers();}
 });
 test.each(['long-cooldown','free','disabled-during-wait','quota-during-wait'])('B2 %s returns promptly with original selection semantics',async kind=>{
  const config=createConfig({providers:[provider('codex-a',{concurrencyLimit:1})],keyData:{concurrencyLimit:1,queueTimeoutMs:40000}});
  const pool=await initialize(config),account=pool.providerStatus[providerType][0];
  pool._codexQuotaFilterSnapshots.clear();pool._codexPoolExhaustedSnapshots.clear();
  if(kind==='long-cooldown')pool.markCodexRateLimitCooldown(providerType,{uuid:'codex-a'},'general','offline',new Date(Date.now()+3600000));
  else if(kind==='free')account.config.lastKnownCodexPlan='free';
  else account.state.activeCount=1;
  jest.useFakeTimers();const controller=new AbortController();
  try{await requestContext.run({},async()=>{
   let outcome;
   const pending=getApiServiceWithFallback(config,MODEL,{acquireSlot:true,signal:controller.signal}).then(r=>{outcome=r;},e=>{outcome=e;});
   if(kind==='disabled-during-wait')setTimeout(()=>{account.config.isDisabled=true;},150);
   if(kind==='quota-during-wait')setTimeout(()=>{pool.markCodexQuotaBucketUnhealthy(providerType,{uuid:'codex-a'},'general','offline quota',new Date(Date.now()+432000000));},150);
   await jest.advanceTimersByTimeAsync(600);
   try{
    expect(outcome).toBeDefined();
    expect(outcome.code).not.toBe('PROVIDER_CONCURRENCY_EXHAUSTED');
    if(['long-cooldown','free','quota-during-wait'].includes(kind))expect(outcome).toMatchObject({status:429,code:429,details:{reason:kind==='long-cooldown'?'CODEX_RATE_LIMITED':kind==='free'?'CODEX_POOL_UNAVAILABLE':'CODEX_QUOTA_EXHAUSTED'}});
    expect(requestContext.get('potluckKeyConcurrencyLease')).toBeFalsy();
   }finally{controller.abort();await pending;await closeProviderLeaseScope(requestContext.getStore());account.state.activeCount=0;}
  });}finally{jest.useRealTimers();}
 });
 test.each([false,true])('B3 pool 429 with cooldown=%s preserves fixed-key behavior',async enabled=>{
  const config=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}});config.RATE_LIMIT_COOLDOWN_ENABLED=enabled;
  const pool=await initialize(config);
  await requestContext.run({},async()=>{
   applyProviderRateLimitCooldown({error:offlineRateLimit(),config:{...config,_codexRouting:{routingMode:'pool'}},providerPoolManager:pool,providerType,providerUuid:'codex-a',requestedModel:MODEL});
   const fixed=createConfig({providers:config.providerPools[providerType],keyData:{routingMode:'fixed',fixedCredential:{uuid:'codex-a',providerType}}});
   if(enabled)await expect(getApiServiceWithFallback(fixed,MODEL)).rejects.toMatchObject({code:'FIXED_CREDENTIAL_UNAVAILABLE'});
   else expect((await getApiServiceWithFallback(fixed,MODEL)).uuid).toBe('codex-a');
  });
 });
});

describe('review regressions: upstream attempt measurements',()=>{
 test.each(['0',undefined])('B1 Retry-After=%s stays within budget and cooldown minimum',async header=>{
  const config=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}});
  Object.assign(config,{RATE_LIMIT_COOLDOWN_ENABLED:true,RATE_LIMIT_COOLDOWN_MS:3000,RATE_LIMIT_COOLDOWN_JITTER_MS:5000});
  const pool=await initialize(config),calls=[];
  getServiceAdapter.mockImplementation(()=>({async generateContent(){calls.push(Date.now());const error=offlineRateLimit();error.response.headers={'retry-after':header};throw error;}}));
  jest.useFakeTimers();let seed=11;jest.spyOn(Math,'random').mockImplementation(()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;});
  try{await requestContext.run({},async()=>{
   const first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});
   const pending=handleUnaryRequest(new OfflinePoolResponse(),first.service,MODEL,{},providerType,providerType,'none',null,pool,first.uuid,null,{CONFIG:config,maxRetries:2});
   await jest.advanceTimersByTimeAsync(40000);await pending;
   expect(calls).toHaveLength(3);expect(calls[1]-calls[0]).toBeGreaterThanOrEqual(3000);expect(calls[2]-calls[1]).toBeGreaterThanOrEqual(3000);
   expect(pool.providerStatus[providerType][0].state.activeCount).toBe(0);await closeProviderLeaseScope(requestContext.getStore());
  });}finally{jest.useRealTimers();}
 });
 test.each(['usage_limit_reached','insufficient_quota'])('B1 %s dispatches once before five-day reset',async reason=>{
  const config=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}});config.RATE_LIMIT_COOLDOWN_ENABLED=true;
  const pool=await initialize(config);let attempts=0;
  getServiceAdapter.mockImplementation(()=>({async generateContent(){attempts++;const error=offlineRateLimit();error.response.data={error:{type:reason,resets_in_seconds:432000}};throw error;}}));
  jest.useFakeTimers();
  try{await requestContext.run({},async()=>{
   const start=Date.now(),first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});
   const pending=handleUnaryRequest(new OfflinePoolResponse(),first.service,MODEL,{},providerType,providerType,'none',null,pool,first.uuid,null,{CONFIG:config,maxRetries:5});
   await jest.advanceTimersByTimeAsync(1000);await pending;
   expect(attempts).toBe(1);expect(Date.parse(pool.providerStatus[providerType][0].config.codexQuotaHealth.general.scheduledRecoveryTime)-start).toBe(432000000);
   await closeProviderLeaseScope(requestContext.getStore());
  });}finally{jest.useRealTimers();}
 });
 test('B1 twenty concurrent callers spread retry wakeups across 100ms windows',async()=>{
  const base=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}});
  Object.assign(base,{RATE_LIMIT_COOLDOWN_ENABLED:true,RATE_LIMIT_COOLDOWN_MS:3000,RATE_LIMIT_COOLDOWN_JITTER_MS:5000});
  const pool=await initialize(base),calls=[];
  getServiceAdapter.mockImplementation(()=>({async generateContent(){calls.push({at:Date.now(),caller:requestContext.get('offlineCaller')});await new Promise(r=>setTimeout(r,500));const error=offlineRateLimit();error.response.headers={'retry-after':'0'};throw error;}}));
  jest.useFakeTimers();let seed=7;jest.spyOn(Math,'random').mockImplementation(()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;});
  try{
   const start=Date.now();
   const pending=Array.from({length:20},(_,caller)=>requestContext.run({offlineCaller:caller},async()=>{
    const config={...nextRequest(base,`burst-${caller}`),RATE_LIMIT_COOLDOWN_ENABLED:true,RATE_LIMIT_COOLDOWN_MS:3000,RATE_LIMIT_COOLDOWN_JITTER_MS:5000};
    const first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});
    await handleUnaryRequest(new OfflinePoolResponse(),first.service,MODEL,{},providerType,providerType,'none',null,pool,first.uuid,null,{CONFIG:config,maxRetries:2});
    await closeProviderLeaseScope(requestContext.getStore());
   }));
   await jest.advanceTimersByTimeAsync(40000);await Promise.all(pending);
   const retryCalls=calls.filter(call=>call.at>start+500);
   const peak=entries=>Math.max(0,...entries.map(call=>entries.filter(other=>other.at>=call.at&&other.at<call.at+100).length));
   const metrics={callers:20,upstreamDelayMs:500,windowMs:40000,calls:calls.length,initialBurst:peak(calls),retryBurst:peak(retryCalls)};
   if(process.env.RETRY_REVIEW_METRICS_PATH)fs.writeFileSync(process.env.RETRY_REVIEW_METRICS_PATH,JSON.stringify(metrics,null,2));
   expect(calls.length).toBeLessThanOrEqual(60);expect(retryCalls.length).toBeGreaterThan(0);expect(metrics.retryBurst).toBeLessThan(10);
   expect(pool.providerStatus[providerType][0].state.activeCount).toBe(0);
  }finally{jest.useRealTimers();}
 });
 test('selection diagnostic history is bounded',async()=>{
  const config=createConfig({providers:[provider('codex-a')]});const pool=await initialize(config),selectionDiagnostics={};
  for(let i=0;i<80;i++)await pool.selectProvider(providerType,MODEL,{selectionDiagnostics,skipUsageCount:true});
  expect(selectionDiagnostics.attempts.length).toBeLessThanOrEqual(32);
 });
});

describe('B5 quota recovery regressions', () => {
 function mockUsage(percent = 0) {
  const target = path.resolve('configs/usage-cache.json');
  let revision = 1;
  const cache = () => JSON.stringify({timestamp:new Date(Date.now()+revision).toISOString(),providers:{[providerType]:{instances:[{uuid:'codex-a',success:true,usage:{summary:{plan:'Pro'},items:[{id:'primary_window',percent,unit:'percent'},{id:'secondary_window',percent:0,unit:'percent'}]}}]}}});
  const exists = fs.existsSync.bind(fs), stat = fs.statSync.bind(fs), read = fs.readFileSync.bind(fs);
  const matches = p => typeof p === 'string' && path.resolve(p) === target;
  jest.spyOn(fs,'existsSync').mockImplementation(p=>matches(p)?true:exists(p));
  jest.spyOn(fs,'statSync').mockImplementation((p,...args)=>matches(p)?{mtimeMs:revision,size:cache().length}:stat(p,...args));
  jest.spyOn(fs,'readFileSync').mockImplementation((p,...args)=>matches(p)?cache():read(p,...args));
  return value => {percent=value;revision++;};
 }
 async function selectAndRelease(config,pool) {
  return requestContext.run({},async()=>{
   try {
    const result=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true});
    await pool.releaseAccountSlot(providerType,result.uuid);
    return result;
   }
   finally { await closeProviderLeaseScope(requestContext.getStore()); }
  });
 }
 test('B5 local 100 percent then 0 percent selects again',async()=>{
  const updateUsage=mockUsage(100);
  const config=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}}),pool=await initialize(config);
  await expect(selectAndRelease(config,pool)).rejects.toMatchObject({status:429});
  expect(pool.providerStatus[providerType][0].config.codexQuotaHealth.general).toMatchObject({isHealthy:false,scheduledRecoveryTime:null});
  updateUsage(0);pool._codexQuotaFilterSnapshots.clear();pool._codexPoolExhaustedSnapshots.clear();
  expect((await selectAndRelease(nextRequest(config,'recovered'),pool)).uuid).toBe('codex-a');
  expect(pool.providerStatus[providerType][0].state.activeCount).toBe(0);
 });
 test.each([null,undefined,'invalid'])('B5 persisted reset-less quota marker %s is reevaluated',async recovery=>{
  mockUsage(0);
  const persisted=JSON.parse(JSON.stringify(provider('codex-a',{codexQuotaHealth:{general:{isHealthy:false,scheduledRecoveryTime:recovery}}})));
  const config=createConfig({providers:[persisted],keyData:{queueTimeoutMs:40000}}),pool=await initialize(config);
  expect((await selectAndRelease(config,pool)).uuid).toBe('codex-a');
  expect(pool.providerStatus[providerType][0].config.codexQuotaHealth.general.isHealthy).toBe(true);
 });
 test('B5 upstream quota without reset recovers for a request one hour later',async()=>{
  mockUsage(0);
  const config=createConfig({providers:[provider('codex-a')],keyData:{queueTimeoutMs:40000}}),pool=await initialize(config);
  const error=offlineRateLimit();error.response.data={error:{type:'usage_limit_reached'}};delete error.response.headers;
  const start=Date.now();
  await requestContext.run({},()=>applyProviderRateLimitCooldown({error,config:{...config,_codexRouting:{routingMode:'pool'}},providerPoolManager:pool,providerType,providerUuid:'codex-a',requestedModel:MODEL}));
  const recovery=pool.providerStatus[providerType][0].config.codexQuotaHealth.general.scheduledRecoveryTime;
  jest.spyOn(Date,'now').mockReturnValue(start+3600000);
  pool._codexQuotaFilterSnapshots.clear();pool._codexPoolExhaustedSnapshots.clear();
  expect((await selectAndRelease(nextRequest(config,'one-hour-later'),pool)).uuid).toBe('codex-a');
  expect(Date.parse(recovery)).toBeGreaterThanOrEqual(start+30000);
  expect(Date.parse(recovery)).toBeLessThanOrEqual(start+30100);
 });
 test('B5 slow mixed-pool selection survives transient infeasibility and returns its grant',async()=>{
  jest.useFakeTimers();
  try {
   const deadline=Date.now()+40000,result={config:{uuid:'slow-mixed-candidate'}},release=jest.fn();let feasible=true;
   const select=jest.fn(({signal})=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>resolve(result),2000);
    signal.addEventListener('abort',()=>{clearTimeout(timer);reject(Object.assign(new Error('aborted'),{status:499}));},{once:true});
   }));
   const pending=selectWithCodexPoolWait(select,{},deadline,release,()=>feasible?deadline:Infinity);
   await jest.advanceTimersByTimeAsync(50);feasible=false;
   await jest.advanceTimersByTimeAsync(2000);
   expect(await pending).toBe(result);expect(select).toHaveBeenCalledTimes(1);expect(release).not.toHaveBeenCalled();
  }finally{jest.useRealTimers();}
 });
 test('B5 quota exhaustion during wait returns the original 429 object',async()=>{
  jest.useFakeTimers();
  try {
   const deadline=Date.now()+40000,error=Object.assign(new Error('original quota rejection'),{status:429,code:429,details:{reason:'CODEX_QUOTA_EXHAUSTED'}});let feasible=true;
   const select=jest.fn().mockRejectedValueOnce(error).mockImplementation(({signal})=>new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>resolve(null),1000);
    signal.addEventListener('abort',()=>{clearTimeout(timer);reject(Object.assign(new Error('aborted'),{status:499}));},{once:true});
   }));
   const pending=selectWithCodexPoolWait(select,{},deadline,async()=>{},()=>feasible?deadline:Infinity).catch(e=>e);
   await jest.advanceTimersByTimeAsync(600);feasible=false;
   await jest.advanceTimersByTimeAsync(1100);expect(await pending).toBe(error);
  }finally{jest.useRealTimers();}
 });
});


test('no-content immediate alternative excludes every UUID of the same canonical account and keeps expired deadline', async () => {
    const config = createConfig({ sessionId: null, providers: [provider('a', {codexAccountKey:'same'}), provider('alias', {codexAccountKey:'SAME'}), provider('b')], keyData: {queueTimeoutMs:40000} });
    const manager = await initialize(config);
    const store = {providerQueueDeadlineAt:Date.now()-5000,providerSelectionStarted:true};
    await requestContext.run(store, async () => {
        const deadline=store.providerQueueDeadlineAt;
        const result=await getCodexNoContentAlternative(config, MODEL, {providerType,providerUuid:'a',allowExpiredDeadline:true});
        expect(result.uuid).toBe('b');expect(store.providerQueueDeadlineAt).toBe(deadline);
        expect(config._codexRouteResult).toMatchObject({selectedProviderUuid:'b',consistencyStatus:'consistent',actualModel:MODEL});
        await manager.releaseAccountSlot(providerType,result.uuid);
    });
});

test('failed alternate adapter construction releases only its acquired local slot', async () => {
    const config = createConfig({ sessionId:null, providers:[provider('a'),provider('b')], keyData:{queueTimeoutMs:40000} });
    const manager = await initialize(config);
    const {getServiceAdapter} = await import('../src/providers/adapter.js');
    await requestContext.run({},async()=>{
        await manager.acquireSlot(providerType,MODEL,{allowedProviderUuids:['a']});
        getServiceAdapter.mockImplementationOnce(()=>{throw new Error('synthetic adapter failure');});
        await expect(getCodexNoContentAlternative(config,MODEL,{providerType,providerUuid:'a'}))
            .rejects.toMatchObject({noContentReason:'no_immediate_account'});
        const active = uuid => manager.providerStatus[providerType].find(p=>p.uuid===uuid).state.activeCount;
        expect(active('a')).toBe(1);
        expect(active('b')).toBe(0);
        await manager.releaseAccountSlot(providerType,'a');
    });
});

test('no-content alternative cannot wait, cross provider, or downgrade when the only different account is busy', async () => {
    const config=createConfig({sessionId:null,providers:[provider('a'),provider('b',{concurrencyLimit:1})],keyData:{queueTimeoutMs:40000}});
    const manager=await initialize(config);
    await requestContext.run({providerQueueDeadlineAt:Date.now()-5000},async()=>{
        await manager.acquireSlot(providerType,MODEL,{allowedProviderUuids:['b']});
        const started=Date.now();
        await expect(getCodexNoContentAlternative(config,MODEL,{providerType,providerUuid:'a',allowExpiredDeadline:true})).rejects.toMatchObject({noContentReason:'no_immediate_account'});
        expect(Date.now()-started).toBeLessThan(500);
        await manager.releaseAccountSlot(providerType,'b');
    });
});


test('completed-empty replay does not borrow the timeout-only expired deadline exception',async()=>{
    const config=createConfig({sessionId:null,keyData:{queueTimeoutMs:40000}});await initialize(config);
    await requestContext.run({providerQueueDeadlineAt:Date.now()-1},async()=>{
        await expect(getCodexNoContentAlternative(config,MODEL,{providerType,providerUuid:'codex-a'})).rejects.toMatchObject({noContentReason:'queue_deadline'});
    });
});


test('no-content account handoff keeps the original Key lease until request scope closes',async()=>{
    const config=createConfig({sessionId:null,providers:[provider('a'),provider('b')],keyData:{queueTimeoutMs:40000,concurrencyLimit:1}});
    const manager=await initialize(config),store={};
    await requestContext.run(store,async()=>{
        try {
            const first=await getApiServiceWithFallback(config,MODEL,{acquireSlot:true,allowedProviderUuids:['a']});
            const keyLease=store.potluckKeyConcurrencyLease;expect(keyLease).toBeTruthy();
            await manager.releaseAccountSlot(providerType,first.uuid);
            store.providerQueueDeadlineAt=Date.now()-1;
            const next=await getCodexNoContentAlternative(config,MODEL,{providerType,providerUuid:first.uuid,allowExpiredDeadline:true});
            expect(next.uuid).toBe('b');expect(store.potluckKeyConcurrencyLease).toBe(keyLease);
            expect(manager.providerStatus[providerType].find(p=>p.uuid==='a').state.activeCount).toBe(0);
            expect(manager.providerStatus[providerType].find(p=>p.uuid==='b').state.activeCount).toBe(1);
        } finally { await closeProviderLeaseScope(store); }
        expect(store.potluckKeyConcurrencyLease).toBeNull();
    });
});
