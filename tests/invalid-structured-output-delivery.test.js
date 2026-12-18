import { CodexApiService } from '../src/providers/openai/codex-core.js';
import http from 'node:http';
import { hashSecret } from '../src/plugins/request-audit/audit-event.js';
import { createRequestHandler } from '../src/handlers/request-handler.js';
import { createErrorResponse, handleError } from '../src/utils/common.js';
import { getApiServiceWithFallback, getCodexNoContentAlternative, getProviderPoolManager } from '../src/services/service-manager.js';
import modelUsageStats from '../src/plugins/model-usage-stats/index.js';
import { recordUnaryUsage, finalizeRequest } from '../src/plugins/model-usage-stats/stats-manager.js';
import potluck from '../src/plugins/api-potluck/index.js';
import { beginRequestAttempt, finishRequestAttempt } from '../src/utils/request-attempts.js';
import '../src/converters/register-converters.js';

const mockHooks = [];
let mockThrowAtConversion = false;
const message = 'Upstream response did not contain a single complete JSON answer.';
const expected = { error: { type: 'upstream_output_error', code: 'invalid_structured_output', message } };
function mockOutputError() {
    return Object.assign(new Error('private-invalid-output-canary'), {
        code: 'invalid_structured_output', status: 502, statusCode: 502, skipRetry: true,
        response: { status: 502, data: { secret: 'private-invalid-output-canary' } }
    });
}
jest.mock('../src/convert/convert.js', () => {
    const actual = jest.requireActual('../src/convert/convert.js');
    return { ...actual, convertData: (...args) => {
        if (mockThrowAtConversion && args[1] === 'response') {
            if (mockThrowAtConversion === 'exception') throw new TypeError('private-invalid-output-canary');
            if (mockThrowAtConversion === 'serialization') return {choices:[],opaque:1n};
            throw mockOutputError();
        }
        return actual.convertData(...args);
    } };
});
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({ refreshCodexTokensWithRetry: jest.fn() }));
jest.mock('../src/utils/proxy-utils.js', () => ({ configureTLSSidecar: c => c, configureAxiosProxy: c => c,
    isTLSSidecarEnabledForProvider: () => false, getProxyConfigForProvider: () => null }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
    getCurrentRequestId: () => null, runWithContext: (_id, fn) => fn()
} }));
jest.mock('../src/ui-modules/auth.js', () => ({ checkAuth: async () => true }));
jest.mock('../src/services/ui-manager.js', () => ({ handleUIApiRequests: async () => false, serveStaticFiles: async () => false }));
jest.mock('../src/utils/grok-assets-proxy.js', () => ({ handleGrokAssetsProxy: jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {}, PROMPT_LOG_FILENAME: null }));
jest.mock('../src/plugins/model-usage-stats/stats-manager.js', () => ({
    getAccountKey: jest.fn(), recordUnaryUsage: jest.fn(), finalizeRequest: jest.fn()
}));
jest.mock('../src/services/service-manager.js', () => ({ getProviderPoolManager: jest.fn(() => null),
    getApiService: jest.fn(), getProviderStatus: jest.fn(), getApiServiceWithFallback: jest.fn(), getCodexNoContentAlternative: jest.fn() }));
jest.mock('../src/core/plugin-manager.js', () => ({ getPluginManager: () => ({
    isPublicRoute: () => false, isPluginStaticPath: () => false,
    executeRoutes: async () => false, executeAuth: async () => ({ authorized: true }),
    executeMiddleware: async () => ({ handled: false }),
    executeHook: async (name, args) => { mockHooks.push([name, args]); }
}) }));

beforeEach(() => { jest.clearAllMocks(); mockHooks.length = 0; mockThrowAtConversion = false; });

test.each(['openai', 'openaiResponses'])('dedicated %s error envelope excludes upstream payload and private messages', protocol => {
    expect(createErrorResponse(mockOutputError(), protocol)).toEqual(expected);
});

test('generic HTTP error handler preserves the same dedicated 502 envelope', () => {
    const res = { writeHead: jest.fn(), end: jest.fn() };
    handleError(res, mockOutputError());
    expect(res.writeHead).toHaveBeenCalledWith(502, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0])).toEqual(expected);
});

test.each(['service', 'conversion', 'real-schema','real-json','real-success','real-observed',
    'real-log','real-null','real-null-part','real-malformed-message','real-truncated','real-event-length','real-conflicting-limit',
    'real-null-usage','real-bad-text','real-bad-only','real-bad-with-progress','real-codex-bad-only','real-lost-phase','real-exception','real-plain-exception','real-serialization'])('HTTP %s respects delivery, failure accounting and replay boundaries', async point => {
    mockThrowAtConversion = point === 'conversion';
    if (point.endsWith('-exception')) mockThrowAtConversion = 'exception';
    if (point === 'real-serialization') mockThrowAtConversion = 'serialization';
    const direct = ['real-log','real-null','real-null-part','real-malformed-message','real-truncated',
        'real-bad-text','real-bad-only','real-bad-with-progress','real-plain-exception','real-serialization'].includes(point);
    const plain = ['real-log','real-bad-text','real-bad-only','real-bad-with-progress','real-codex-bad-only','real-lost-phase',
        'real-plain-exception','real-serialization'].includes(point);
    const envelope = plain
        ? {error:{code:'invalid_upstream_output',type:'upstream_output_error',message:'Unable to deliver the upstream Chat response.'}}
        : expected;
    const type = direct ? 'openaiResponses-custom' : 'openai-codex-oauth';
    const service = { generateContent: jest.fn(async (_model, body) => {
        if (direct) {
            // A direct Responses call already has a generic attempt from the HTTP entry.
            if (point === 'real-bad-only' || point === 'real-bad-with-progress') {
                const output = [{type:'message',role:'assistant',phase:'final_answer',
                    content:[{type:'output_text',text:{toString:null}}]}];
                if (point === 'real-bad-with-progress') output.unshift({type:'message',role:'assistant',
                    phase:'commentary',content:[{type:'output_text',text:'progress'}]});
                return {status:'completed',output,usage:{total_tokens:7}};
            }
            if (point === 'real-bad-text') return {status:'completed',output:[
                {type:'message',role:'assistant',content:[
                    {type:'output_text',text:{toString:null}}, {type:'output_text',text:'plain answer'}
                ]}],usage:{total_tokens:7}};
            if (point === 'real-log') return {status:'completed',output:[null,
                {type:'message',role:'assistant',content:[{type:'output_text',text:'plain answer'}]}],usage:{total_tokens:7}};
            const output = point === 'real-null' ? [null]
                : [{type:'message',id:'m',role:'assistant',phase:'final_answer',content:
                    point === 'real-null-part' ? [null] : point === 'real-malformed-message' ? {bad:true}
                    : [{type:'output_text',text:'{}'}]}];
            return {id:'rsp',status:'completed',output,usage:{total_tokens:7},
                ...(point === 'real-truncated' ? {finish_reason:'length'} : {})};
        }
        const attempt = beginRequestAttempt(body, { providerType: type, providerUuid: 'offline-account' });
        finishRequestAttempt(attempt, { status: 'success', httpStatus: 200, usage: point.startsWith('real-') ? undefined : { total_tokens: 7 } });
        if (point === 'service') throw mockOutputError();
        if (point.startsWith('real-')) {
            const text = ['real-codex-bad-only','real-lost-phase'].includes(point) ? {toString:null}
                : point === 'real-json' ? 'Step 1 {}' : ['real-schema','real-observed'].includes(point) ? '{}' : '{"ok":true}';
            const item = (id,phase,value) => ({type:'message',id,phase,status:'completed',role:'assistant',
                content:[{type:'output_text',text:value}]});
            const output = [{type:'reasoning',id:'r'}, item('a','commentary','Step 1'),
                {id:'w',type:'web_search_call',status:'completed'},item('b','final_answer',text)];
            const events = [...output.map((item,output_index)=>({type:'response.output_item.done',item,output_index})),
                {type:'response.completed',response:{id:'rsp',status:'completed',output,usage:{total_tokens:7}}}];
            if (point === 'real-lost-phase') {
                // The terminal can omit a phase already supplied by item.done.
                events.at(-1).response.output = output.map(({phase,...part}) => part);
            }
            if (point === 'real-null-usage') {
                events.at(-1).response.usage = null;
                events.at(-1).response.finish_reason = 'length';
            }
            if (point === 'real-event-length') events.at(-1).finish_reason = 'length';
            if (point === 'real-conflicting-limit') events.at(-1).response.incomplete_details = {reason:'max_output_tokens'};
            return Object.create(CodexApiService.prototype).parseNonStreamResponse(
                events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));
        }
        return { id: 'offline', output: [], usage: { total_tokens: 7 } };
    }) };
    const fallback = {generateContent:jest.fn(async () => ({
        status:'completed',output:[{id:'fallback',type:'message',role:'assistant',content:[{type:'output_text',text:'{}'}]}],
        usage:{total_tokens:11}
    }))};
    getApiServiceWithFallback.mockResolvedValueOnce({service,uuid:'offline-account',actualProviderType:type})
        .mockResolvedValue({service:fallback,uuid:'second-account',actualProviderType:type});
    const manager = {
        releaseAccountSlot: jest.fn(), markProviderRequestSucceeded: jest.fn(),
        markProviderUnhealthy: jest.fn(), markProviderUnhealthyImmediately: jest.fn(),
        markProviderUnhealthyWithRecoveryTime: jest.fn()
    };
    const server = http.createServer(createRequestHandler({ ...(point === 'real-schema' ? {CODEX_CHAT_SCHEMA_ENFORCE_KEY_HASHES:[hashSecret('key')]} : {}),
        potluckKeyData: {id:'key'}, MODEL_PROVIDER: type, UI_ENABLED: false, PROMPT_LOG_MODE: point === 'real-log' ? 'console' : 'none' }, manager));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-6-sol', stream: false,
                response_format: point.startsWith('real-') && !plain ? {type:'json_schema',json_schema:{
                    name:'check',strict:true,schema:{type:'object',required:['ok']}}} : undefined,
                messages: [{ role: 'user', content: 'synthetic' }] })
        });
        if (point === 'real-log' || point === 'real-bad-text') {
            expect(response.status).toBe(200);
            expect((await response.json()).choices[0].message.content).toBe('plain answer');
            expect(fallback.generateContent).not.toHaveBeenCalled();
            expect(service.generateContent).toHaveBeenCalledTimes(1);
            expect(manager.markProviderUnhealthy).not.toHaveBeenCalled();
            return;
        }
        if (['real-success','real-schema','real-observed'].includes(point)) {
            expect(response.status).toBe(200);
            expect((await response.json()).choices[0].message.content).toBe(point === 'real-success' ? '{"ok":true}' : '{}');
            expect(service.generateContent).toHaveBeenCalledTimes(1);
            return;
        }
        expect(fallback.generateContent).not.toHaveBeenCalled();
        expect(response.status).toBe(502);
        expect(response.headers.get('x-should-retry')).toBe('false');
        expect(await response.json()).toEqual(envelope);
        for (let i = 0; i < 100 && !mockHooks.some(([name]) => name === 'onRequestCompleted'); i++) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(service.generateContent).toHaveBeenCalledTimes(1);
        expect(getApiServiceWithFallback).toHaveBeenCalledTimes(1);
        expect(getCodexNoContentAlternative).not.toHaveBeenCalled();
        for (const name of ['markProviderRequestSucceeded', 'markProviderUnhealthy', 'markProviderUnhealthyImmediately', 'markProviderUnhealthyWithRecoveryTime']) {
            expect(manager[name]).not.toHaveBeenCalled();
        }
        expect(manager.releaseAccountSlot).toHaveBeenCalledTimes(1);
        expect(mockHooks.filter(([name]) => ['onUnaryResponse', 'onContentGenerated'].includes(name))).toHaveLength(0);
        const completions = mockHooks.filter(([name]) => name === 'onRequestCompleted');
        expect(completions).toHaveLength(1);
        expect(completions[0][1]).toMatchObject({errorClass:envelope.error.code,
            failure:envelope.error, requestAttempts:[{status:'error',errorCode:envelope.error.code,httpStatus:502}]});
        expect(JSON.stringify(completions)).not.toContain('private-invalid-output-canary');
        const chunks = mockHooks.filter(([name]) => name === 'onStreamChunk');
        const [attempt] = completions[0][1].requestAttempts;
        if (point === 'real-null-usage') {
            expect(attempt.usage).toBeUndefined();
            expect(chunks).toHaveLength(0);
            return;
        }
        expect(attempt.usage).toMatchObject(point.startsWith('real-') ? {totalTokens:7} : { total_tokens: 7 });
        // Exercise the actual consumers of the failed attempt, not just its audit record.
        expect(chunks).toHaveLength(1);
        expect(chunks[0][1].usageAttempt).toMatchObject({
            attemptId: completions[0][1].requestAttempts[0].attemptId,
            providerUuid:'offline-account', status:'error', isStream:false, usageKnown:true
        });
        const coordination = { releasePotluckDailyQuota: jest.fn(), settlePotluckDailyQuota: jest.fn() };
        getProviderPoolManager.mockReturnValue({ coordination });
        try {
            for (const [name, context] of mockHooks) {
                if (!['onStreamChunk','onRequestCompleted'].includes(name)) continue;
                await modelUsageStats.hooks[name](context);
                await potluck.hooks[name]({...context, potluckQuotaReservationId:'synthetic-reservation'});
            }
        } finally { getProviderPoolManager.mockReturnValue(null); }
        expect(recordUnaryUsage).toHaveBeenCalledTimes(1);
        expect(recordUnaryUsage.mock.calls[0][0]).toMatchObject({
            provider:type, providerUuid:'offline-account', model:'gpt-6-sol', isStream:false,
            nativeResponse:{usage:{totalTokens:7}}
        });
        expect(finalizeRequest).toHaveBeenCalledTimes(1);
        expect(coordination.releasePotluckDailyQuota).toHaveBeenCalledTimes(1);
        expect(coordination.settlePotluckDailyQuota).not.toHaveBeenCalled();
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
});
