import { Readable } from 'node:stream';
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { CodexApiService } from '../src/providers/openai/codex-core.js';
import requestContext from '../src/utils/context.js';
import { prepareChatDelivery } from '../src/runtime/codex-chat-schema.js';
import axios from 'axios';
import { createCodexFrames } from '../src/utils/codex-sse.js';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.js';
import { isDefinitiveProviderAuthFailure, applyProviderRateLimitCooldown, captureSafeUpstreamErrorDiagnostic } from '../src/utils/common.js';

jest.mock('axios', () => ({
    request: jest.fn()
}));

jest.mock('../src/utils/logger.js', () => ({
    __esModule: true,
    default: {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn()
    }
}));

jest.mock('../src/auth/oauth-handlers.js', () => ({
    refreshCodexTokensWithRetry: jest.fn()
}));

jest.mock('../src/services/service-manager.js', () => ({
    getProviderPoolManager: jest.fn(() => null)
}));

jest.mock('../src/utils/proxy-utils.js', () => ({
    configureTLSSidecar: jest.fn(config => config),
    isTLSSidecarEnabledForProvider: jest.fn(() => false),
    getProxyConfigForProvider: jest.fn(() => null)
}));

const services = [];

function createService() {
    const service = new CodexApiService({ MODEL_PROVIDER: 'openai-codex-oauth', CODEX_OVERLOAD_RETRY_DELAY_MS: 0 });
    services.push(service);
    return service;
}

function failedEvent(error) {
    return {
        type: 'response.failed',
        response: { error }
    };
}

async function consumeStream(generator) {
    const events = [];
    for await (const event of generator) {
        events.push(event);
    }
    return events;
}

afterEach(() => {
    axios.request.mockReset();
    while (services.length > 0) {
        services.pop().stopCacheCleanup();
    }
});

describe('Codex terminal Responses errors', () => {
    test.each(['legacy', 'strict'].flatMap(policy => ['rate_limit_exceeded','server_is_overloaded'].map(code => [policy,code])))(
        '%s stream completion closes replay before a late failure (%s)', async (retryPolicy,code) => {
        const service = createService();
        Object.assign(service.config, {retryPolicy});
        service.isInitialized = true;
        service.accessToken = 'synthetic';
        service.isExpiryDateNear = () => false;
        const events = [
            {type:'response.completed',response:{id:'one',status:'completed',output:[]}},
            {type:'error',error:{code,message:'synthetic'}}
        ];
        axios.request.mockImplementation(async () => ({status:200, data:Readable.from(
            events.map(item => 'data: ' + JSON.stringify(item) + '\n\n')
        )}));
        await expect(consumeStream(service.generateContentStream('gpt-6-sol',{input:'fixture'})))
            .rejects.toMatchObject({skipRetry:true, shouldSwitchCredential:false,
                response:{status:code === 'rate_limit_exceeded' ? 429 : 503}});
        expect(axios.request).toHaveBeenCalledTimes(1);
    });
    test.each(['legacy', 'strict'].flatMap(policy =>
        ['overload', 'rate', 'field', 'other-id', 'refusal', 'incomplete'].map(kind => [policy, kind])))(
        '%s never replays a buffered answer followed by a late failure (%s)', async (retryPolicy, kind) => {
            const service = createService();
            Object.assign(service.config, { retryPolicy, CODEX_OVERLOAD_RETRY_MAX_ATTEMPTS: 1 });
            service.isInitialized = true;
            service.accessToken = 'synthetic';
            service.isExpiryDateNear = () => false;
            const first = { type: 'response.completed', response: {
                id: 'one', status: 'completed', usage: {input_tokens: 8, output_tokens: 4, total_tokens: 12},
                output: [{type: 'message', role: 'assistant', content: [kind === 'refusal'
                    ? {type: 'refusal', refusal: 'synthetic'} : {type: 'output_text', text: '{}'}]}]
            }};
            if (kind === 'incomplete') {
                first.type = 'response.incomplete';
                first.response.status = 'incomplete';
                first.response.incomplete_details = {reason: 'max_output_tokens'};
            }
            const error = kind === 'rate' ? {code: 'rate_limit_exceeded', message: 'limited'}
                : kind === 'field' ? {code: 'invalid_request_error', param: 'max_output_tokens',
                    message: "Unsupported parameter: 'max_output_tokens'."}
                : {code: 'server_is_overloaded', message: 'busy'};
            const late = {type: 'response.failed', response: {id: kind === 'other-id' ? 'two' : 'one',
                status: 'failed', error, usage: {input_tokens: 500}}};
            const frame = event => 'data: ' + JSON.stringify(event) + '\n\n';
            axios.request.mockResolvedValueOnce({status: 200, data: frame(first) + frame(late)})
                .mockResolvedValue({status: 200, data: frame(first)});
            const audit = {};
            const result = await requestContext.run({requestAudit: audit}, async () => {
                prepareChatDelivery({response_format:{type:'json_schema',json_schema:{strict:true}}},
                    {isChat:true, isStream:false});
                return service.generateContent('gpt-6-sol', {input:'fixture', max_output_tokens: 100})
                    .catch(e => e);
            });
            expect(axios.request).toHaveBeenCalledTimes(1);
            expect(result).toMatchObject({skipRetry:true, shouldSwitchCredential:false, retrySameCredential:false,
                response:{status:kind === 'field' ? 400 : kind === 'rate' ? 429 : 503}});
            expect(audit.attempts).toHaveLength(1);
            expect(audit.attempts[0]).toMatchObject({status:'error', usage:{totalTokens:12}});
            if (kind === 'rate') expect(result.codexErrorClass).toBe('rate_limit');
        });
    test.each([503,529].flatMap(status=>['legacy','strict'].flatMap(retryPolicy=>
        ['html','nested','truncated','interrupted','long-overload'].map(kind=>[status,retryPolicy,kind]))))(
        '%s %s bases credential decisions on complete JSON, never a diagnostic snippet (%s)', async(status,retryPolicy,kind)=>{
            const code=kind==='long-overload'?'server_is_overloaded':'token_invalidated';
            const message='x'.repeat(kind==='truncated'?70000:4200);
            const payload=JSON.stringify({response:{error:{code,message,headers:{'retry-after':'300'}}}});
            const wire=kind==='html'?'<html>example {"code":"token_invalidated"}</html>':payload;
            const data=Readable.from((async function*(){
                yield Buffer.from(wire);
                if(kind==='interrupted') throw new Error('synthetic disconnect');
            })());
            const error=Object.assign(new Error('transport'),{response:{status,headers:{},data}});
            await captureSafeUpstreamErrorDiagnostic(error);
            createService().applyRequestRetryPolicy(error,{retryPolicy});
            expect(isDefinitiveProviderAuthFailure(error)).toBe(kind==='nested');
            if(kind==='long-overload') expect(error.retryAfterMs).toBe(300000);
        });
    test.each([503,529].flatMap(status=>['legacy','strict'].flatMap(policy=>
        ['token_invalidated','authentication_error','unknown_vendor','insufficient_quota'].map(code=>[status,policy,code]))))(
        'HTTP %s %s text JSON preserves explicit %s independently of misleading messages', (status,retryPolicy,code)=>{
            const service=createService();
            const message='model capacity exhausted; invalid token; usage limit has been reached';
            const error=Object.assign(new Error('transport failure'),{code:'ERR_BAD_RESPONSE',
                response:{status,headers:{},data:JSON.stringify({error:{code,message}})}});
            service.applyRequestRetryPolicy(error,{retryPolicy});
            expect(isDefinitiveProviderAuthFailure(error)).toBe(['token_invalidated','authentication_error'].includes(code));
            if (code==='unknown_vendor') {
                expect(applyProviderRateLimitCooldown({error,config:{RATE_LIMIT_COOLDOWN_ENABLED:true},
                    providerPoolManager:{markCodexRateLimitCooldown:jest.fn(),markCodexQuotaBucketUnhealthy:jest.fn()},
                    providerType:'openai-codex-oauth',providerUuid:'test',requestedModel:'gpt-6-sol'})).toBe(false);
            }
        });
    const terminalFailure = (service, event) => {
        try { service.parseNonStreamResponse('data: '+JSON.stringify(event)+'\n\n'); }
        catch (error) { return error; }
        throw new Error('A terminal error was expected');
    };
    test.each(['strict','legacy'].flatMap(policy=>[true,false].map(stream=>[policy,stream])))(
        '%s stream=%s waits for the longest short overload hint before a second dispatch', async (policy,stream)=>{
            const service=createService();
            Object.assign(service.config,{retryPolicy:policy,CODEX_RETRY_MAX_DURATION_MS:4000});
            service.isInitialized=true;
            service.accessToken='synthetic';
            service.isExpiryDateNear=()=>false;
            const times=[];
            const failed=failedEvent({code:'server_is_overloaded',headers:{'retry-after-ms':'20'}});
            const success={type:'response.completed',response:{status:'completed',output:[]}};
            axios.request.mockImplementation(async()=>{
                times.push(performance.now());
                const wire=JSON.stringify(times.length===1?failed:success)+'\n';
                return {status:200,headers:{'Retry-After-Ms':'85'},data:stream?Readable.from([wire]):wire};
            });
            const request={input:'fixture'};
            if(stream) await consumeStream(service.generateContentStream('gpt-6-sol',request));
            else await service.generateContent('gpt-6-sol',request);
            expect(times).toHaveLength(2);
            expect(times[1]-times[0]).toBeGreaterThanOrEqual(84);
        });
    test.each(['server_error','service_unavailable_error'])('a custom 503 with %s cannot authorize replay',type=>{
        const error=terminalFailure(createService(),failedEvent({type,code:'unknown_vendor',status:503,message:'please retry'}));
        expect(error).toMatchObject({response:{status:503},skipRetry:true,shouldSwitchCredential:false});
        expect(error.isCodexOverload).not.toBe(true);
    });
    test.each(['interrupted','content_filter','max_output_tokens','length'])(
        'empty explicit %s is terminal, not an overload or an account failure', reason => {
            const service=createService();
            const event={type:'response.incomplete',response:{id:'synthetic',status:'incomplete',
                incomplete_details:{reason},usage:{input_tokens:7,output_tokens:0},output:[]}};
            const error=terminalFailure(service,event);
            expect(error).toMatchObject({responseId:'synthetic',skipRetry:true,skipErrorCount:true,
                shouldSwitchCredential:false,upstreamTerminal:['length','max_output_tokens'].includes(reason)?'truncated':'incomplete'});
            expect(error.response.data.error.code).toBe(reason);
            expect(error.isCodexOverload).not.toBe(true);
            expect(error.responseSnapshot.usage.input_tokens).toBe(7);
        });
    test.each([
        [{status:503},503], [{status_code:503},503], [{status:'503'},400],
        [{status:401},400], [{status:429},400], [{message:'upstream 503, retry later'},400]
    ])('structured failure status %j maps to %i without inferring retries', (fields,status)=>{
        const error=terminalFailure(createService(),failedEvent({code:'upstream_unavailable',...fields}));
        expect(error.response.status).toBe(status);
        expect(error.isCodexOverload).not.toBe(true);
        if(status===503) expect(error).toMatchObject({skipRetry:true,skipErrorCount:true,shouldSwitchCredential:false});
    });
    test.each(['strict','legacy'].flatMap(policy=>[true,false].flatMap(stream=>
        ['nested','milliseconds','event','envelope','http','veto','event-seconds','response-seconds'].map(shape=>[policy,stream,shape]))))(
        '%s stream=%s %s cannot shorten a long overload pause or replay a veto',async(policy,stream,shape)=>{
            const service=createService();
            Object.assign(service.config,{retryPolicy:policy,CODEX_RETRY_MAX_DURATION_MS:120000});
            service.isInitialized=true;
            service.accessToken='synthetic';
            service.isExpiryDateNear=()=>false;
            const e={code:'server_is_overloaded',message:'synthetic'};
            const event=failedEvent(e);
            const headers={'retry-after':'300'};
            if(shape==='event') event.headers=headers;
            if(shape==='event-seconds') event.retry_after=300;
            if(shape==='response-seconds') event.response.retry_after=300;
            if(shape==='envelope') event.response.headers=headers;
            if(shape==='nested') e.headers=headers;
            if(shape==='milliseconds') e.headers={'retry-after-ms':'300000'};
            if(shape==='veto') e.headers={'x-should-retry':'false'};
            const res=(v)=>({status:200,data:stream?Readable.from([JSON.stringify(v)+'\n']):JSON.stringify(v)});
            if(shape==='http') axios.request.mockRejectedValueOnce(Object.assign(new Error('synthetic'),
                {response:{status:503,headers,data:{error:e}}}));
            else axios.request.mockResolvedValueOnce(res(event));
            axios.request.mockResolvedValue(res({type:'response.completed',response:{status:'completed',output:[]}}));
            const request={input:'fixture'};
            const run=stream?consumeStream(service.generateContentStream('gpt-6-sol',request)):service.generateContent('gpt-6-sol',request);
            await expect(run).rejects.toMatchObject({skipRetry:true,shouldSwitchCredential:false,
                ...(shape==='veto'?{}:{retryAfterMs:300000})});
            expect(axios.request).toHaveBeenCalledTimes(1);
        });
    test.each([false,true].flatMap(id=>[false,true].flatMap(repaired=>['Denied also','Denied','Declined'].map(second=>[id,repaired,second]))))
    ('anonymous final done cannot reuse a previous slot (named=%s repaired=%s second=%s)', async (named,repaired,second) => {
        const service=createService(), converter=new CodexConverter();
        const output=['Denied',second].map((refusal,i)=>({type:'message',...(named?{id:'m'+i}:{}),
            content:[{type:'refusal',refusal}]}));
        const frames=output.flatMap((item,i)=>[
            {type:'response.refusal.delta',output_index:i+1,delta:'De'},
            {type:'response.output_item.done',...(i?{}:{output_index:1}),item}
        ]);
        frames.push({type:'response.completed',response:{status:'completed',output:repaired?[]:output}});
        const sent=[];
        for await (const e of service.parseSSEStream(Readable.from(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n')))) {
            const result=converter.toOpenAIStreamChunk(e,'model','req');
            for (const c of [result].flat()) if(c?.choices[0].delta.refusal) sent.push(c.choices[0].delta.refusal);
        }
        expect(sent.join('')).toBe('Denied'+second);
    });
    test.each([false,true].flatMap(identified=>[false,true].flatMap(indexed=>[false,true].map(repaired=>[identified,indexed,repaired]))))
    ('partial refusal plus done (identified=%s indexed=%s repaired=%s) delivers each suffix once', async (identified,indexed,repaired) => {
        const service=createService(), converter=new CodexConverter();
        const output=[
            {type:'message',id:'text',content:[{type:'output_text',text:'OK'}]},
            {type:'message',...(identified?{id:'b'}:{}),content:[{type:'refusal',refusal:'Denied'}]}
        ];
        const frames=[
            {type:'response.output_item.done',output_index:1,item:output[0]},
            {type:'response.refusal.delta',output_index:2,content_index:0,delta:'De'},
            {type:'response.output_item.done',...(indexed?{output_index:2}:{}),item:output[1]},
            {type:'response.completed',response:{output:repaired?[]:output,status:'completed'}}
        ];
        const wire=frames.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('');
        const sent=[];
        for await(const event of service.parseSSEStream(Readable.from([wire]))) {
            const result=converter.toOpenAIStreamChunk(event,'model','req');
            for(const c of [result].flat()) if(c?.choices[0].delta.refusal) sent.push(c.choices[0].delta.refusal);
        }
        expect(sent).toEqual(['De','nied']);
    });
    test.each([false,true].flatMap(named=>[false,true].flatMap(repaired=>[false,true].map(reverse=>[named,repaired,reverse]))))
    ('sparse mixed messages (named=%s repaired=%s reversed=%s) deliver the refusal once', async (named,repaired,reverse) => {
        const service=createService(), converter=new CodexConverter();
        const output=[
            {type:'message', ...(named?{id:'t'}:{}), content:[{type:'output_text',text:'OK'}]},
            {type:'message', content:[{type:'refusal',refusal:'Denied'}]}
        ];
        if(reverse) output.reverse();
        const frames=output.map((item,i)=>({type:'response.output_item.done',output_index:i+1,item}));
        frames.push({type:'response.completed',response:{output:repaired?[]:output,status:'completed'}});
        const wire=frames.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('');
        const sent=[];
        for await(const event of service.parseSSEStream(Readable.from([wire]))) {
            const result=converter.toOpenAIStreamChunk(event,'model','req');
            for(const c of [result].flat()) if(c?.choices[0].delta.refusal) sent.push(c.choices[0].delta.refusal);
        }
        expect(sent).toEqual(['Denied']);
    });
    test.each(['event: response.failed','id','event','retry','data','x-trace: 42','other field','扩展: 区域',
        '3gpp-trace: 42','-trace: 42','123','{"type":"response.completed"}','}','null'])
    ('field %s between data lines does not hide a failure after visible output', async field => {
        const service = createService();
        const wire = 'data: {"type":"response.output_text.delta","delta":"x"}\n\n'
            + 'data: {"type":"response.failed",\n' + field + '\n'
            + 'data: "response":{"error":{"code":"server_is_overloaded","message":"busy"}}}\n\n';
        await expect(consumeStream(service.parseSSEStream(Readable.from([wire]))))
            .rejects.toMatchObject({response:{status:503},skipRetry:true});
        expect(()=>service.parseNonStreamResponse(wire)).toThrow('busy');
    });
    test.each(['\r', '\r\n', '\n'])('single lines dispatch before the separator, incomplete frames wait (%j)', newline => {
        const frames = createCodexFrames();
        const events = input => [...frames.push(input)].map(frame=>frame.event?.type);
        expect(events('data: {"type":"response.created"}'+newline)).toEqual(['response.created']);
        expect(events('data: {'+newline)).toEqual([]);
        expect(frames.pending).toBe(true);
        expect(events('data: "type":"response.failed"}'+newline)).toEqual(['response.failed']);
        expect(frames.pending).toBe(false);
        expect([...frames.push('data: {',true)]).toEqual([{malformed:true}]);
    });

    test('invalid prefix cannot hide a following error or promote an inner success', async () => {
        const service = createService();
        const failure = failedEvent({code:'server_is_overloaded',message:'synthetic error'});
        const wire = 'data: {\ndata: {"type":"response.completed"}\ndata: '+JSON.stringify(failure)+'\n\n';
        await expect(consumeStream(service.parseSSEStream(Readable.from([wire])))).rejects.toMatchObject({
            skipRetry:true, upstreamTerminal:'failed', response:{status:503}
        });
        expect(() => service.parseNonStreamResponse(wire)).toThrow(/synthetic error/);
    });

    test('oversize fragmented frames fail closed', () => {
        const frames = createCodexFrames({maxBytes: 32});
        expect([...frames.push('data: {\n')]).toEqual([]);
        expect(() => [...frames.push('data: "text":"'+ 'x'.repeat(24))]).toThrow('exceeds limit');
    });
    test.each(['data: ', ''])('multiline failure with continuation prefix %j survives UTF-8 splits and EOF', async prefix => {
        const service = createService();
        const failure = failedEvent({ code: 'server_is_overloaded', message: '稍后再试 {data:}' });
        const text = 'event: response.failed\r\ndata: ' + JSON.stringify(failure, null, 2).split('\n').join('\r\n' + prefix);
        const bytes = Buffer.from(text);
        const chunks = Array.from(bytes, (_, i) => bytes.subarray(i, i + 1));
        await expect(consumeStream(service.parseSSEStream(Readable.from(chunks)))).rejects.toMatchObject({
            message: expect.stringContaining('稍后再试'), response: { status: 503 }, skipRetry: true
        });
        expect(() => service.parseNonStreamResponse(text)).toThrow(/稍后再试/);
    });

    test('a nested object on its own data line is never emitted as a top-level event', async () => {
        const service = createService();
        const item = { type: 'message', content: [{ type: 'output_text', text: '中文 } {' }] };
        const wire = 'data: {"type":"response.completed","response":{"output":[\n: comment\ndata: '
            + JSON.stringify(item) + '\ndata: ]}}\n\ndata: [DONE]';
        const events = await consumeStream(service.parseSSEStream(Readable.from([wire])));
        expect(events).toEqual([{type:'response.completed',response:{output:[item]}}]);
        expect(service.parseNonStreamResponse(wire).response.output).toEqual([item]);
    });

    test('preserves response.failed invalid request details as a 400 error', () => {
        const service = createService();
        const payload = failedEvent({
            type: 'invalid_request_error',
            code: 'invalid_request_error',
            message: 'A hosted tool conflicts with a function tool.'
        });

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify(payload));
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toContain('A hosted tool conflicts with a function tool.');
        expect(thrown.response).toEqual(expect.objectContaining({ status: 400 }));
        expect(thrown.shouldSwitchCredential).not.toBe(true);
        expect(thrown.skipErrorCount).not.toBe(true);
    });

    test('maps usage_limit_reached to retryable credential-switch metadata', () => {
        const service = createService();
        const payload = failedEvent({
            type: 'usage_limit_reached',
            message: 'The usage limit has been reached.',
            resets_in_seconds: 37
        });

        let thrown;
        try {
            service.parseNonStreamResponse(`data:${JSON.stringify(payload)}`);
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(429);
        expect(thrown.shouldSwitchCredential).toBe(true);
        expect(thrown.skipErrorCount).toBe(true);
        expect(thrown.retryAfterMs).toBe(37000);
    });

    test('maps insufficient_quota to a retryable Codex quota error', () => {
        const service = createService();
        const payload = failedEvent({
            type: 'insufficient_quota',
            code: 'insufficient_quota',
            message: 'The 7 day usage limit has been reached.',
            resets_in_seconds: 91
        });

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify(payload));
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(429);
        expect(thrown.shouldSwitchCredential).toBe(true);
        expect(thrown.skipErrorCount).toBe(true);
        expect(thrown.retryAfterMs).toBe(91000);
    });

    test.each([
        'The selected model is at capacity.',
        'Model is at capacity. Please try a different model.'
    ])('maps model capacity to credential-switch metadata: %s', (message) => {
        const service = createService();

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify(failedEvent({ message })));
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(429);
        expect(thrown.shouldSwitchCredential).toBe(true);
        expect(thrown.skipErrorCount).toBe(true);
        expect(thrown.isCodexModelCapacity).toBe(true);
        expect(thrown.origin).toBe('upstream_codex');
    });

    test('treats empty response.incomplete as an upstream failure', () => {
        const service = createService();
        const payload = {
            type: 'response.incomplete',
            response: {
                id: 'resp_empty_incomplete',
                status: 'incomplete',
                output: [],
                usage: { output_tokens: 0 }
            }
        };

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify(payload));
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toContain('Codex API error');
        expect(thrown.isCodexOverload).toBe(true);
        expect(thrown.retrySameCredential).toBe(true);
        expect(thrown.responseId).toBe('resp_empty_incomplete');
    });

    test('does not treat a completed empty response as an incomplete failure', () => {
        const service = createService();
        const payload = {
            type: 'response.completed',
            response: { id: 'resp_completed_empty', output: [] }
        };

        expect(service.parseNonStreamResponse(JSON.stringify(payload))).toEqual(payload);
    });

    test('maps retryable server_error messages to same-credential overload retry', () => {
        const service = createService();

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify({
                type: 'error',
                error: {
                    type: 'server_error',
                    message: 'The server had an error while processing your request. You can retry your request.'
                }
            }));
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(503);
        expect(thrown.isCodexOverload).toBe(true);
        expect(thrown.retrySameCredential).toBe(true);
        expect(thrown.origin).toBe('upstream_codex');
    });

    test('keeps non-retryable server_error as a terminal 400', () => {
        const service = createService();

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify({
                type: 'error',
                error: {
                    type: 'server_error',
                    message: 'Internal error without retry advice'
                }
            }));
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(400);
        expect(thrown.isCodexOverload).not.toBe(true);
    });

    test('maps server overload to transient same-credential retry metadata', () => {
        const service = createService();

        let thrown;
        try {
            service.parseNonStreamResponse(JSON.stringify(failedEvent({
                type: 'service_unavailable_error',
                code: 'server_is_overloaded',
                message: 'Our servers are currently overloaded. Please try again later.'
            })));
        } catch (error) {
            thrown = error;
        }

        expect(thrown.response.status).toBe(503);
        expect(thrown.isCodexOverload).toBe(true);
        expect(thrown.retrySameCredential).toBe(true);
        expect(thrown.recordProviderForNextRequest).toBe(true);
        expect(thrown.shouldSwitchCredential).toBe(true);
        expect(thrown.skipErrorCount).toBe(true);
        expect(thrown.origin).toBe('upstream_codex');
    });

    test('parses data without a space and throws the final response.failed buffer', async () => {
        const service = createService();
        const payload = failedEvent({
            type: 'invalid_request_error',
            message: 'Final buffer failure'
        });
        const stream = Readable.from([
            'event: response.failed\n',
            'id: evt_1\n',
            'retry: 1000\n',
            `data:${JSON.stringify(payload)}`
        ]);

        await expect(consumeStream(service.parseSSEStream(stream))).rejects.toMatchObject({
            message: expect.stringContaining('Final buffer failure'),
            response: expect.objectContaining({ status: 400 })
        });
    });

    test('accepts a bare JSON completed event in the streaming parser', async () => {
        const service = createService();
        const completed = {
            type: 'response.completed',
            response: { id: 'resp_1', output: [] }
        };
        const stream = Readable.from([`${JSON.stringify(completed)}\n`]);

        await expect(consumeStream(service.parseSSEStream(stream))).resolves.toEqual([completed]);
    });

    test('retries three times on the same credential before surfacing overload', async () => {
        const service = createService();
        service.isInitialized = true;
        service.accessToken = 'token';
        service.accountId = 'account';

        const overload = failedEvent({
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
            message: 'Our servers are currently overloaded. Please try again later.'
        });
        const completed = { type: 'response.completed', response: { id: 'resp_2', output: [] } };

        axios.request
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'codex.rate_limits', response: { id: 'resp_1' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_1b' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_1c' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_2' } })}\n`,
                    `data:${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n`,
                    `data:${JSON.stringify(completed)}\n`
                ])
            });

        await expect(consumeStream(service.generateContentStream('gpt-6-sol', { input: 'hello' })))
            .resolves.toEqual(expect.arrayContaining([
                expect.objectContaining({ type: 'response.output_text.delta', delta: 'ok' }),
                completed
            ]));
        expect(axios.request).toHaveBeenCalledTimes(4);
    });

    test('surfaces overload after three same-credential retries and preserves response metadata', async () => {
        const service = createService();
        service.isInitialized = true;
        service.accessToken = 'token';
        service.accountId = 'account';

        const overload = failedEvent({
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
            message: 'Our servers are currently overloaded. Please try again later.'
        });
        axios.request
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_first', created_at: 100, model: 'gpt-5.4-mini' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_second', created_at: 150, model: 'gpt-5.4-mini' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_third', created_at: 175, model: 'gpt-5.4-mini' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            })
            .mockResolvedValueOnce({
                data: Readable.from([
                    `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_fourth', created_at: 200, model: 'gpt-5.4-mini' } })}\n`,
                    `data:${JSON.stringify(overload)}\n`
                ])
            });

        await expect(consumeStream(service.generateContentStream('gpt-6-sol', { input: 'hello' })))
            .rejects.toMatchObject({
                isCodexOverload: true,
                responseId: 'resp_fourth',
                responseSnapshot: expect.objectContaining({
                    id: 'resp_fourth',
                    created_at: 200,
                    model: 'gpt-5.4-mini'
                })
            });
        expect(axios.request).toHaveBeenCalledTimes(4);
    });

    test('retries a non-stream request three times on the same credential after overload', async () => {
        const service = createService();
        service.isInitialized = true;
        service.accessToken = 'token';
        service.accountId = 'account';

        const overload = failedEvent({
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
            message: 'Our servers are currently overloaded. Please try again later.'
        });
        const completed = { type: 'response.completed', response: { id: 'resp_non_stream', output: [] } };

        axios.request
            .mockResolvedValueOnce({ data: `data:${JSON.stringify(overload)}` })
            .mockResolvedValueOnce({ data: `data:${JSON.stringify(overload)}` })
            .mockResolvedValueOnce({ data: `data:${JSON.stringify(overload)}` })
            .mockResolvedValueOnce({ data: `data:${JSON.stringify(completed)}` });

        await expect(service.generateContent('gpt-6-sol', { input: 'hello' })).resolves.toEqual(completed);
        expect(axios.request).toHaveBeenCalledTimes(4);
    });

    test('does not retry the same credential after visible output was emitted', async () => {
        const service = createService();
        service.isInitialized = true;
        service.accessToken = 'token';
        service.accountId = 'account';

        const overload = failedEvent({
            type: 'service_unavailable_error',
            code: 'server_is_overloaded',
            message: 'Our servers are currently overloaded. Please try again later.'
        });
        axios.request.mockResolvedValueOnce({
            data: Readable.from([
                `data:${JSON.stringify({ type: 'response.created', response: { id: 'resp_partial' } })}\n`,
                `data:${JSON.stringify({ type: 'response.output_text.delta', delta: 'partial' })}\n`,
                `data:${JSON.stringify(overload)}\n`
            ])
        });

        const events = [];
        let thrown;
        try {
            for await (const event of service.generateContentStream('gpt-6-sol', { input: 'hello' })) {
                events.push(event);
            }
        } catch (error) {
            thrown = error;
        }

        expect(events).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'response.output_text.delta', delta: 'partial' })
        ]));
        expect(thrown).toMatchObject({ isCodexOverload: true, responseId: 'resp_partial' });
        expect(axios.request).toHaveBeenCalledTimes(1);
    });
});
