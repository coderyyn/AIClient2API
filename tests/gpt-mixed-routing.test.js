import { jest, test, expect, beforeEach } from '@jest/globals';
import requestContext from '../src/utils/context.js';
import { handleError, isImageGenerationRequest } from '../src/utils/common.js';
import { mixedCandidateRejection, normalizeMixedModel, isLunaModel, isMixedTextModel,
    selectMixedRoute, prepareMixedRequest, validateMixedSend, bindMixedResponse, MIXED_KEY, MIXED_CODEX } from '../src/services/gpt-mixed-routing.js';
import { normalizeProviderConfigFields } from '../src/utils/provider-config-normalizer.js';
import { createCredentialManifest, fingerprintCredentialManifest } from '../src/runtime/credential-manifest.js';

const model = 'gpt-6-sol';
const provider = (uuid, extra = {}) => ({ uuid, isHealthy: true, supportedModels: [model], ...extra });
function manager(codex = [], keys = []) {
    const m = { providerStatus: { [MIXED_CODEX]: codex.map(config => ({ config })), [MIXED_KEY]: keys.map(config => ({ config })) },
        _hydrateCodexPoolSnapshot: jest.fn(async () => {}),
        coordination: { getMixedResponseBinding: jest.fn(async () => null), setMixedResponseBinding: jest.fn(async () => {}),
            acquire: jest.fn(async cs => ({ providerType: cs[0].providerType, uuid: cs[0].uuid, leaseId: 'test-lease', mixedReason: 'EQUAL_SHARE' })),
            release: jest.fn(async () => {}) } };
    m._getHealthyProvidersForType = async type => m.providerStatus[type];
    m._findProvider = (type, uuid) => m.providerStatus[type]?.find(p => p.config.uuid === uuid);
    return m;
}
const config = () => ({ MODEL_PROVIDER: MIXED_CODEX, GPT_MIXED_ROUTING_ENABLED: true, potluckKeyData: { id: 'client-key', routingMode: 'pool' } });

beforeEach(() => requestContext.getStore().gptMixedState = null);

test.each(['gpt-6-sol','gpt-6.1-terra','gpt-6.3-astra'])('independent weights reach the lease for %s', async name => requestContext.run({}, async () => {
    const m = manager([provider('old',{providerWeight:25}), provider('new',{nonLunaWeight:7}),
        provider('off',{codexAllowNonLuna:false,nonLunaWeight:100})]);
    const cfg = config();
    prepareMixedRequest(cfg, name, {}, '/v1/responses');
    await selectMixedRoute(m, cfg, name);
    expect(m.coordination.acquire.mock.calls[0][0].map(c => [c.uuid,c.nonLunaWeight])).toEqual([['old',1],['new',7]]);
}));

test('weight edits are bounded and change worker identity independently of providerWeight', () => {
    const manifest = extra => fingerprintCredentialManifest(createCredentialManifest({[MIXED_CODEX]:[provider('a',{providerWeight:25,...extra})]}));
    expect(manifest({})).toBe(manifest({nonLunaWeight:1}));
    expect(manifest({})).not.toBe(manifest({nonLunaWeight:2}));
    const team = weight => fingerprintCredentialManifest(createCredentialManifest({
        [MIXED_CODEX + '-team']:[provider('a',{nonLunaWeight:weight})]
    }));
    expect(team(1)).not.toBe(team(7));
    for (const nonLunaWeight of [0,-1,101,1.2,'3',false,null]) {
        expect(() => normalizeProviderConfigFields({nonLunaWeight})).toThrow(/nonLunaWeight/);
    }
});

test('classifies Luna aliases and excludes images', () => {
    expect(normalizeMixedModel('openai-codex-oauth:gpt-5.3-codex-spark')).toBe('gpt-6-luna');
    expect(isLunaModel('gpt-6-luna-fast')).toBe(true);
    expect(isMixedTextModel('gpt-image-2')).toBe(false);
    expect(isMixedTextModel('gemini-2.5-flash')).toBe(false);
});

test('old Codex config participates; disabled, Luna-only, remapped and unknown-catalog candidates are excluded', () => {
    expect(mixedCandidateRejection(MIXED_CODEX, provider('old'), model)).toBeNull();
    expect(mixedCandidateRejection(MIXED_CODEX, provider('off', { codexAllowNonLuna: false }), model)).toBe('LUNA_ONLY');
    expect(mixedCandidateRejection(MIXED_CODEX, provider('off', { codexAllowNonLuna: false }), 'gpt-6-luna')).toBeNull();
    expect(mixedCandidateRejection(MIXED_CODEX, provider('remap', { codexGpt6OverrideEnabled: true }), model)).toBe('MODEL_REMAP_CONFLICT');
    expect(mixedCandidateRejection(MIXED_KEY, provider('empty', { supportedModels: [] }), model)).toBe('MODEL_CATALOG_UNAVAILABLE');
    expect(mixedCandidateRejection(MIXED_KEY, provider('disabled', { isDisabled: true }), model)).toBe('DISABLED');
});

test('provider flag is strict boolean and changes the worker manifest', () => {
    expect(() => normalizeProviderConfigFields({ codexAllowNonLuna: 'false' })).toThrow();
    const manifest = flag => fingerprintCredentialManifest(createCredentialManifest({ [MIXED_CODEX]: [provider('a', { codexAllowNonLuna: flag })] }));
    expect(manifest(true)).not.toBe(manifest(false));
});

test.each(['concurrency', 'rpm'])('group %s capacity 429 falls back only for pool keys', async reason => {
    await requestContext.run({}, async () => {
        const cfg = config();
        const m = manager([provider('Test-1', { nonLunaConcurrencyLimit: 1, nonLunaRpmLimit: 2 })], [provider('Test-2')]);
        m.coordination.acquire.mockRejectedValueOnce(Object.assign(new Error('synthetic group full'), {
            status: 429, code: reason === 'rpm' ? 'PROVIDER_RPM_LIMIT_EXCEEDED' : 'PROVIDER_CONCURRENCY_EXHAUSTED'
        }));
        prepareMixedRequest(cfg, model, {}, '/v1/responses');
        expect((await selectMixedRoute(m, cfg, model)).selection.providerType).toBe(MIXED_KEY);
        expect(m.coordination.acquire.mock.calls[0][0][0]).toMatchObject({ limitGroup: 'nonLuna', groupConcurrencyLimit: 1, groupRpmLimit: 2 });
        for (const routingMode of ['fixed', 'restricted']) {
            m.coordination.acquire.mockClear();
            const scoped = { ...config(), potluckKeyData: { routingMode, fixedCredential: { uuid: 'Test-1' }, restrictedCredentialUuids: ['Test-1', 'Test-3'] } };
            prepareMixedRequest(scoped, model, {}, '/v1/responses');
            expect(await selectMixedRoute(m, scoped, model)).toBeNull();
            expect(m.coordination.acquire).not.toHaveBeenCalled();
        }
    });
});

test.each(['PROVIDER_CONCURRENCY_EXHAUSTED', 'PROVIDER_RPM_LIMIT_EXCEEDED'])(
    'Luna candidate filtering retains %s without selecting an official Key', async code => requestContext.run({}, async () => {
        const cfg = config();
        const requested = 'gpt-6-luna';
        const m = manager([provider('Test-1')], [provider('Test-2', { supportedModels: [requested] })]);
        const full = Object.assign(new Error('synthetic group full'), { status: 429, code, filterReasons: { concurrency_capacity: 1 } });
        m._getHealthyProvidersForType = jest.fn(async type => {
            if (type === MIXED_CODEX) throw full;
            return m.providerStatus[type];
        });
        prepareMixedRequest(cfg, requested, {}, '/v1/responses');
        await expect(selectMixedRoute(m, cfg, requested)).rejects.toBe(full);
        expect(m.coordination.acquire).not.toHaveBeenCalled();
    })
);

test('a non-Luna local group RPM 429 can fall back even without quota filter diagnostics', async () => requestContext.run({}, async () => {
    const cfg = config();
    const m = manager([provider('Test-1')], [provider('Test-2')]);
    m._getHealthyProvidersForType = async type => {
        if (type === MIXED_CODEX) throw Object.assign(new Error('synthetic group RPM full'), { status: 429, code: 'PROVIDER_RPM_LIMIT_EXCEEDED' });
        return m.providerStatus[type];
    };
    prepareMixedRequest(cfg, model, {}, '/v1/responses');
    expect((await selectMixedRoute(m, cfg, model)).selection.providerType).toBe(MIXED_KEY);
}));

test('mixed selection combines eligible types, preserves restricted routes and observes send-time disablement', async () => requestContext.run({}, async () => {
    const cfg = config();const m = manager([provider('a')], [provider('b')]);
    prepareMixedRequest(cfg, model, {}, '/v1/responses');
    const selected = await selectMixedRoute(m, cfg, model, {});
    expect(m.coordination.acquire.mock.calls[0][0].map(c => c.providerType)).toEqual([MIXED_CODEX]);
    expect(selected.selection.uuid).toBe('a');
    m.providerStatus[MIXED_CODEX][0].config.codexAllowNonLuna = false;
    await expect(validateMixedSend(MIXED_CODEX, 'a')).rejects.toMatchObject({ code: 'PROVIDER_POLICY_CHANGED', skipErrorCount: true });
    expect(await selectMixedRoute(m, { ...config(), potluckKeyData: { routingMode: 'fixed' } }, model)).toBeNull();
    expect(await selectMixedRoute(m, { ...config(), GPT_MIXED_ROUTING_ENABLED: false }, model)).toBeNull();
}));

test('mixed entry requires full input while explicit custom entry keeps native continuation', async () => requestContext.run({}, async () => {
    const cfg = config(); const m = manager([], [provider('b')]);
    prepareMixedRequest(cfg, model, {previous_response_id: 'old'}, '/v1/responses');
    await expect(selectMixedRoute(m, cfg, model)).rejects.toMatchObject({status: 400, code: 'FULL_CONTEXT_REQUIRED'});
    expect(m.coordination.acquire).not.toHaveBeenCalled();
    const direct = {...cfg, MODEL_PROVIDER: MIXED_KEY};
    prepareMixedRequest(direct, model, {previous_response_id: 'old'}, '/v1/responses');
    expect(await selectMixedRoute(m, direct, model)).toBeNull();
}));

test('image endpoints and explicit provider entries keep their existing routing', async () => requestContext.run({}, async () => {
    const cfg = config();
    const m = manager([provider('a')], [provider('b')]);
    prepareMixedRequest(cfg, model, {}, '/v1/images/generations');
    expect(await selectMixedRoute(m, cfg, model)).toBeNull();
    prepareMixedRequest(cfg, model, {}, '/v1/responses');
    expect(await selectMixedRoute(m, { ...cfg, MODEL_PROVIDER: MIXED_KEY }, model)).toBeNull();
    expect(m.coordination.acquire).not.toHaveBeenCalled();
}));

test('Responses image-generation tools and internal image routing never enter mixed text routing', async () => requestContext.run({}, async () => {
    const cfg = config();
    const m = manager([provider('a')], [provider('b')]);
    const body = { model, tools: [{ type: 'image_generation' }] };
    const path = '/v1/responses';
    prepareMixedRequest(cfg, model, body, path, isImageGenerationRequest({ requestPath: path, model, body }));
    expect(await selectMixedRoute(m, cfg, model)).toBeNull();
    prepareMixedRequest(cfg, model, {}, path);
    expect(await selectMixedRoute(m, cfg, model, { routingStrategy: 'image-round-robin' })).toBeNull();
    expect(m.coordination.acquire).not.toHaveBeenCalled();
}));

test('disabled mixing rejects custom-bound continuation but preserves direct custom calls', async () => requestContext.run({}, async () => {
    const cfg={...config(),GPT_MIXED_ROUTING_ENABLED:false};const m=manager([provider('a')],[provider('b')]);
    m.coordination.getMixedResponseBinding.mockResolvedValue({providerType:MIXED_KEY,uuid:'b'});
    prepareMixedRequest(cfg,model,{previous_response_id:'old'},'/v1/responses');
    await expect(selectMixedRoute(m,cfg,model)).rejects.toMatchObject({code:'GPT_CONTINUATION_UNAVAILABLE'});
    prepareMixedRequest({...cfg,MODEL_PROVIDER:MIXED_KEY},model,{previous_response_id:'old'},'/v1/responses');
    expect(await selectMixedRoute(m,{...cfg,MODEL_PROVIDER:MIXED_KEY},model)).toBeNull();
    prepareMixedRequest(cfg,model,{},'/v1/responses');
    expect(await selectMixedRoute(m,cfg,model)).toBeNull();
    expect(m.coordination.acquire).not.toHaveBeenCalled();
}));

for (const field of ['promptCacheKey','threadId','sessionId','installationId',null]) {
    test(`mixed affinity ${field} never restricts selection to Codex`, async () => requestContext.run({}, async () => {
        const cfg={...config(),potluckApiKey:'fixture',CODEX_POTLUCK_STICKY_PROVIDER_ENABLED:true,_codexCacheAffinityScope:field?{[field]:'scope'}:{}};
        const m=manager([provider('a', {codexAllowNonLuna:false})],[provider('b')]);
        prepareMixedRequest(cfg,model,{},'/v1/responses');
        expect((await selectMixedRoute(m,cfg,model)).selection.providerType).toBe(MIXED_KEY);
        const options=m.coordination.acquire.mock.calls[0][1];
        expect(Boolean(options.affinityKey)).toBe(['promptCacheKey','threadId','sessionId'].includes(field));
        expect(options.affinityKey).not.toContain('fixture');
        await expect(validateMixedSend(MIXED_KEY,'b')).resolves.toBeUndefined();
    }));
}
test('mixed session affinity is isolated by business key', async () => requestContext.run({}, async () => {
    const m=manager([], [provider('b')]);
    for (const key of ['one','two']) {
        requestContext.set('gptMixedState', null);
        const cfg={...config(),potluckApiKey:key,CODEX_POTLUCK_STICKY_PROVIDER_ENABLED:true,_codexCacheAffinityScope:{threadId:'same'}};
        prepareMixedRequest(cfg,model,{},'/v1/responses');
        await selectMixedRoute(m,cfg,model);
    }
    expect(m.coordination.acquire.mock.calls[0][1].affinityKey).not.toBe(m.coordination.acquire.mock.calls[1][1].affinityKey);
}));
test('session headers alone do not enable affinity', async () => requestContext.run({},async()=>{
    const cfg={...config(),potluckApiKey:'fixture',CODEX_POTLUCK_STICKY_PROVIDER_ENABLED:false,_codexCacheAffinityScope:{threadId:'thread'}};
    const m=manager([],[provider('b')]);prepareMixedRequest(cfg,model,{},'/v1/responses');
    expect((await selectMixedRoute(m,cfg,model)).selection.providerType).toBe(MIXED_KEY);
}));

test('HTTP error response retains the full-context contract code', () => {
    const res = {writeHead: jest.fn(), end: jest.fn()};
    handleError(res, Object.assign(new Error('Submit complete input'), {status:400, code:'FULL_CONTEXT_REQUIRED'}));
    expect(res.writeHead.mock.calls[0][0]).toBe(400);
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('FULL_CONTEXT_REQUIRED');
});

test('mixed candidates use the same following-day noon for the 72-hour priority tier', async () => requestContext.run({}, async () => {
    const clock=jest.spyOn(Date,'now').mockReturnValue(Date.parse('2026-11-12T03:59:59Z'));
    try {
        const cfg=config();const m=manager([], [provider('reset-11',{quotaResetDay:11,quotaResetTimezone:'Asia/Shanghai'})]);
        prepareMixedRequest(cfg,model,{},'/v1/responses');await selectMixedRoute(m,cfg,model);
        expect(m.coordination.acquire.mock.calls[0][0][0].mixedResetAt).toBe(Date.parse('2026-11-12T04:00:00Z'));
        requestContext.set('gptMixedState',null);clock.mockReturnValue(Date.parse('2026-11-12T04:00:00Z'));
        prepareMixedRequest(cfg,model,{},'/v1/responses');await selectMixedRoute(m,cfg,model);
        expect(m.coordination.acquire.mock.calls[1][0][0].mixedResetAt).toBe(Date.parse('2026-12-12T04:00:00Z'));
    } finally {clock.mockRestore();}
}));

test.each([model, 'gpt-6.2-sol'])('OAuth capacity exhaustion falls back to the same %s', async requested => {
    await requestContext.run({}, async () => {
        const cfg = config();
        const m = manager([provider('oauth')], [provider('key', { supportedModels: [requested] })]);
        m.coordination.acquire.mockRejectedValueOnce(Object.assign(new Error('full'), { status: 429 }));
        prepareMixedRequest(cfg, requested, {}, '/v1/responses');
        const selected = await selectMixedRoute(m, cfg, requested);
        expect(selected.selection).toMatchObject({ providerType: MIXED_KEY, model: requested });
        expect(m.coordination.acquire.mock.calls.map(([entries]) => entries[0].uuid)).toEqual(['oauth', 'key']);
    });
});

test.each(['gpt-6-luna'])('%s keeps the native Codex path while an OAuth candidate exists', async requested => {
    await requestContext.run({}, async () => {
        const cfg = config();
        const m = manager([provider('oauth')], [provider('key', { supportedModels: [requested] })]);
        prepareMixedRequest(cfg, requested, {}, '/v1/responses');
        const policy = requestContext.get('gptRequestPolicy');
        policy.codexAffinityOnly = true;
        expect(await selectMixedRoute(m, cfg, requested)).toBeNull();
        expect(policy.codexAffinityOnly).toBe(true);
        prepareMixedRequest(cfg, requested, { previous_response_id: 'old' }, '/v1/responses');
        expect(await selectMixedRoute(m, cfg, requested)).toBeNull();
        expect(m.coordination.acquire).not.toHaveBeenCalled();
    });
});

test.each(['gpt-6-luna', 'gpt-6.2-sol'])('%s uses an official Key only when no OAuth candidate exists', async requested => {
    await requestContext.run({}, async () => {
        const cfg = config();
        const oauth = provider('oauth', requested === 'gpt-6-luna' ? { isHealthy: false } : { codexAllowNonLuna: false });
        const m = manager([oauth], [provider('key', { supportedModels: [requested] })]);
        prepareMixedRequest(cfg, requested, {}, '/v1/responses');
        const selected = await selectMixedRoute(m, cfg, requested);
        expect(selected.selection).toMatchObject({ providerType: MIXED_KEY, model: requested });
    });
});

test('missing Key catalog and exhausted pools never produce a lease', async () => requestContext.run({}, async () => {
    const cfg = config();
    const requested = 'gpt-6.2-sol';
    prepareMixedRequest(cfg, requested, {}, '/v1/responses');
    for (const m of [manager([], [provider('key')]), manager([], [])]) {
        await expect(selectMixedRoute(m, cfg, requested)).rejects.toBeDefined();
        expect(m.coordination.acquire).not.toHaveBeenCalled();
    }
    // With no mixed candidate, Luna returns to the native path and keeps its original error.
    for (const m of [manager([], [provider('key')]), manager([], [])]) {
        expect(await selectMixedRoute(m, cfg, 'gpt-6-luna')).toBeNull();
        expect(m.coordination.acquire).not.toHaveBeenCalled();
    }
    const m = manager([], [provider('key', { supportedModels: [requested] })]);
    cfg.potluckKeyData.routingMode = 'restricted';
    expect(await selectMixedRoute(m, cfg, requested)).toBeNull();
    expect(m.coordination.acquire).not.toHaveBeenCalled();
}));
