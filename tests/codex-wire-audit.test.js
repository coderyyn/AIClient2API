import { jest, test, expect } from '@jest/globals';
import { Readable } from 'node:stream';
import axios from 'axios';
import requestContext from '../src/utils/context.js';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import { CODEX_FINGERPRINT_CONTEXT_KEY } from '../src/providers/openai/codex-fingerprint.js';

// Adapter fixtures follow the frozen outputs/b7-c562541a-1218/frozen baseline.
jest.mock('axios', () => ({ request: jest.fn(), create: jest.fn() }));
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: new Proxy({}, { get: () => () => {} }) }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/services/ui-manager.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn(() => { throw Error('offline refresh forbidden'); }) }));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: () => null, autoLinkProviderConfigs: jest.fn(), replaceProviderCredentialPath: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c, isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null, configureAxiosProxy: c => c, parseProxyUrl: () => null }));

const model = 'gpt-6-sol';
const clone = value => JSON.parse(JSON.stringify(value));
const user = { role: 'user', content: 'synthetic offline fixture' };
const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic ok' }] }];
const terminal = (type = 'completed', fields = {}) => ({
    type: `response.${type}`,
    response: { id: 'resp_wire_audit', model, status: type, output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, ...fields }
});

import { reasoningUpdate, terminalTier } from '../src/utils/codex-wire-audit.js';
import { modelRejectionFields, rememberModelRejection } from '../src/providers/openai/codex-limit.js';

test.each([true,false])('28 buffered mirror reports a tier only for matching errors (match=%s)', async match => {
    const error = { code:'synthetic', message:'first' };
    const mirror = terminal('failed',{service_tier:'default',output:[],error:match?error:{...error,message:'different'}});
    const result = await send({events:[{type:'error',error},mirror]});
    expect(result.error.message).toContain('first');
    expect(result.attempt.upstreamServiceTier).toBe(match?'default':undefined);
});

test.each([
    ['missing message', {}, 2, 'default'],
    ['different raw message', {message:'synthetic'}, 2, undefined],
    ['invalid sequence', {message:'synthetic'}, {toString:null}, undefined],
    ['reversed', {}, 0, undefined],
    ['invalid string sequence', {message:'synthetic'}, '2', undefined]
])('28 diagnostic lookahead preserves the first failure: %s', async (_label,fields,sequence,expected) => {
    const error = {code:'synthetic',...(_label.startsWith('invalid') ? {message:'synthetic'} : {})};
    const first = {type:'error',sequence_number:1,error};
    const next = {...terminal('failed',{error:{...error,...fields},service_tier:'default'}),sequence_number:sequence};
    const result = await send({events:[first,next,terminal()]});
    expect(result.error?.response?.status).toBe(400);
    expect(result.attempt.status).toBe('error');
    expect(result.attempt.upstreamServiceTier).toBe(expected);
});

const update = value => ({type:'message',role:'developer',content:[{type:'input_text',
    text:'<configuration_update>\n<reasoning_effort>'+value+'</reasoning_effort>\n</configuration_update>'}]});
test.each([
    ['two changes', [update('low'),update('high'),user], 'high'],
    ['max overrides low', [update('low'),update('max'),user], 'max'],
    ['unknown overrides low', [update('low'),user,update('future')], undefined],
    ['unknown compound', [update('low'),update('future-2'),user], undefined],
    ['empty latest', [update('low'),update(''),user], undefined],
    ['known after unknown', [update('future'),update('max'),user], 'max'],
    ['tool continuation',[update('medium'),user,{type:'function_call'},{type:'function_call_output'}], 'medium'],
    ['history',[update('low'),user,{role:'assistant',type:'message'},user],undefined],
    ['no user',[update('high')],undefined],
    ['user quotes',[{...update('high'),role:'user'}],undefined],
    ['invalid',[update('private-value'),user],undefined],
    ['disabled',[update('none'),user],'none'],
    ['unwrapped',[{...update('high'),content:'quoted '+update('high').content[0].text},user],undefined]
])('22 update boundary %s',(_label,input,expected)=>{
    expect(reasoningUpdate(input).outboundReasoningUpdate).toBe(expected);
});

test.each([
    [{error:{code:'model_not_supported',param:'reasoning.effort'}},false],
    [{error:{code:'model_not_supported',param:'model'}},true],
    [{detail:"The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account."},true],
    [{detail:"The 'another' model is not supported when using Codex with a ChatGPT account."},false],
    [{error:{message:'tool not supported with this model'}},false]
])('26 only complete native model rejections %#',(data,expected)=>{
    const error={response:{status:400,data}};
    expect(!!modelRejectionFields(error,model).modelAccountMismatch).toBe(expected);
    const cut={response:{status:400,data}};
    rememberModelRejection(cut,data,false);
    for (const rejected of [cut,{...error,origin:'upstream_codex'},{...error,origin:'local_provider_policy'},{response:{status:404,data}}])
        expect(modelRejectionFields(rejected,model)).toEqual({});
});

test.each(['default','ultrafast','priority','flex'])('28 failed event accepts a bounded tier %s',tier=>{
    expect(terminalTier(terminal('failed',{service_tier:tier}))).toEqual({upstreamServiceTier:tier});
    expect(terminalTier(terminal('created',{service_tier:tier}))).toEqual({});
    expect(terminalTier(terminal('completed',{service_tier:'private-value'}))).toEqual({});
});

async function send({ body = {}, stream = false, fingerprint = false, events = [terminal()], errorCode } = {}) {
    axios.request.mockReset();
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'synthetic-wire-audit',
        codexAccountKey: 'synthetic-wire-audit', codexFingerprintMode: fingerprint ? 'session' : 'off' });
    service.isInitialized = true;
    service.accessToken = 'synthetic-not-a-real-token';
    service.accountId = 'synthetic-account';
    service.expiresAt = new Date(Date.now() + 3600000);
    const request = { model, prompt_cache_key: 'synthetic-session', input: [clone(user)], ...clone(body) };
    const before = clone(request);
    const requestAudit = {};
    let wire;
    axios.request.mockImplementation(async config => {
        wire = { headers: clone(config.headers), body: clone(config.data) };
        delete wire.headers.authorization;
        delete wire.headers.Authorization;
        if (errorCode) {
            const payload = { error: { code: errorCode, message: 'synthetic upstream rejection' } };
            throw Object.assign(new Error('synthetic HTTP 400'), { response: { status: 400, headers: {},
                data: stream ? Readable.from([JSON.stringify(payload)]) : payload } });
        }
        const sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
        return { status: 200, headers: {}, data: stream ? Readable.from([sse]) : sse };
    });
    let error;
    try {
        await requestContext.run({ requestAudit }, async () => {
            try {
                if (stream) {
                    for await (const event of service.generateContentStream(model, request)) { void event; }
                } else await service.generateContent(model, request);
            } catch (caught) { error = caught; }
        });
        expect(axios.request).toHaveBeenCalledTimes(1);
        expect(requestAudit.attempts).toHaveLength(1);
        expect(wire).toBeDefined();
        return { wire, attempt: requestAudit.attempts[0], error, request, before };
    } finally { service.stopCacheCleanup(); }
}

test.each([false, true].flatMap(stream => [false, true].map(fingerprint => [stream, fingerprint])))(
    '13 removes case-insensitive Lite markers on final wire (stream=%s fingerprint=%s)', async (stream, fingerprint) => {
        const lower = 'x-openai-internal-codex-responses-lite';
        const mixed = 'X-OpenAI-Internal-Codex-Responses-Lite';
        const body = { client_metadata: { [lower]: 'true', [mixed]: 'false', keep: 'synthetic', nested: { keep: true } },
            metadata: { keep: 'synthetic-metadata' }, input: [clone(user)],
            [CODEX_FINGERPRINT_CONTEXT_KEY]: { originalClientSessionId: 'synthetic-session',
                inboundCodexHeaders: { [lower]: 'true', [mixed]: 'false', originator: 'codex_cli_rs', version: '0.169.0' } } };
        const result = await send({ body, stream, fingerprint });
        expect(result.error).toBeUndefined();
        expect(Object.keys(result.wire.headers).filter(key => key.toLowerCase() === lower)).toEqual([]);
        expect(Object.keys(result.wire.body.client_metadata).filter(key => key.toLowerCase() === lower)).toEqual([]);
        expect(result.wire.body.client_metadata).toMatchObject({ keep: 'synthetic', nested: { keep: true } });
        expect(result.wire.body.metadata).toBeUndefined(); // Top-level metadata is local-only.
        expect(result.wire.body.input).toEqual(body.input);
        expect(result.request.client_metadata).toEqual(result.before.client_metadata);
        expect(result.request[CODEX_FINGERPRINT_CONTEXT_KEY].inboundCodexHeaders)
            .toEqual(result.before[CODEX_FINGERPRINT_CONTEXT_KEY].inboundCodexHeaders);
    }
);

test.each([false, true])('22 audits developer reasoning update from final input (stream=%s)', async stream => {
    const update = { type: 'message', role: 'developer', content: '<configuration_update>\n<reasoning_effort>high</reasoning_effort>\n</configuration_update>' };
    const input = [update, clone(user)];
    const result = await send({ stream, body: { input } });
    expect(result.error).toBeUndefined();
    expect(result.wire.body.input).toEqual(input);
    expect(result.attempt.outboundReasoningUpdate).toBe('high');
});

test.each([false, true].flatMap(stream => ['completed', 'incomplete', 'missing', 'created-only'].map(kind => [stream, kind])))(
    '28 records only terminal upstream tier while retaining outbound priority (stream=%s %s)', async (stream, kind) => {
        const created = terminal('created', { output: [], service_tier: 'default' });
        const events = kind === 'created-only' ? [created]
            : [created, terminal(kind === 'incomplete' ? 'incomplete' : 'completed', {
                ...(kind === 'missing' ? {} : { service_tier: 'default' }),
                ...(kind === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {})
            })];
        const result = await send({ stream, events, body: { service_tier: 'priority' } });
        if (kind !== 'created-only') expect(result.error).toBeUndefined();
        expect(result.wire.body.service_tier).toBe('priority');
        expect(result.attempt.serviceTier).toBe('priority');
        if (['completed', 'incomplete'].includes(kind)) expect(result.attempt.upstreamServiceTier).toBe('default');
        else expect(result.attempt).not.toHaveProperty('upstreamServiceTier');
    }
);

test.each([false, true].flatMap(stream => ['model_not_supported', 'invalid_parameter'].map(code => [stream, code])))(
    '26 audits native HTTP400 account mismatch precisely (stream=%s code=%s)', async (stream, errorCode) => {
        const result = await send({ stream, errorCode });
        expect(result.error).toBeDefined();
        expect(result.error.response.status).toBe(400);
        if (errorCode === 'model_not_supported') expect(result.attempt.modelAccountMismatch).toBe(true);
        else expect(result.attempt).not.toHaveProperty('modelAccountMismatch');
    }
);
