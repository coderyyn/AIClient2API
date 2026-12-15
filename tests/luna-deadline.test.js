import { EventEmitter } from 'node:events';
import requestContext from '../src/utils/context.js';
import { activateLunaDeadline, assertLunaDeadline, withLunaDeadline } from '../src/runtime/luna-deadline.js';
import { getRequestAbortSignal, requestAbortedError, waitWithAbort } from '../src/runtime/request-abort.js';
import { getRequestBody } from '../src/utils/common.js';

const config = {MODEL_PROVIDER:'openai-codex-oauth', potluckKeyData:{routingMode:'pool'}};
afterEach(() => jest.useRealTimers());

test.each(['gpt-6-sol','gpt-6.3-astra','gpt-image-2.6-flare', undefined])(
    'unknown/non-Luna %s does not activate the clock', model => requestContext.run({}, () => {
        expect(activateLunaDeadline({model}, config)).toBeNull();
        expect(requestContext.get('lunaDeadline')).toBeUndefined();
    })
);

test.each([{stream:true},{model:'gpt-6-luna',stream:true}])('stream intent %j is excluded', body => requestContext.run({}, () => {
    expect(activateLunaDeadline(body, config)).toBeNull();
}));

test('trusted ingress delay is consumed once, including before activation', async () => {
    jest.useFakeTimers();
    await requestContext.run({requestEnteredAt:performance.now()-70000, edgeAdmissionLease:{verified:true,waitedMs:40000},requestAudit:{}}, async () => {
        const state = activateLunaDeadline({model:'gpt-6-luna'}, config);
        expect(state.startedAt).toBe(requestContext.get('requestEnteredAt'));
        await jest.advanceTimersByTimeAsync(39999);
        expect(state.controller.signal.aborted).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        expect(requestContext.get('lunaDeadlineExpired')).toBe(true);
        expect(requestContext.get('requestAudit').luna).toMatchObject({deadlineExceeded:true,remainingMs:0});
        expect(() => assertLunaDeadline()).toThrow('deadline exceeded');
        state.clear();
    });
});

test('already expired original intent rejects synchronously before selection', () => requestContext.run({requestEnteredAt:performance.now()-110001}, () => {
    const send = jest.fn();
    expect(() => { activateLunaDeadline({model:'gpt-5.6-luna',tools:[]},config);send(); }).toThrow('deadline exceeded');
    expect(send).not.toHaveBeenCalled();
}));

test('deadline abort reaches actual waits and preserves server 504 attribution', async () => {
    jest.useFakeTimers();
    await requestContext.run({requestEnteredAt:performance.now()-109950}, async () => {
        const state = activateLunaDeadline({model:'gpt-6-luna'}, config);
        const signal = getRequestAbortSignal({});
        const wait = waitWithAbort(10000,signal).catch(e=>e);
        const selection = withLunaDeadline(() => new Promise(()=>{})).catch(e=>e);
        await jest.advanceTimersByTimeAsync(50);
        expect(await wait).toMatchObject({code:'LUNA_DEADLINE_EXCEEDED',status:504});
        expect(await selection).toBe(state.controller.signal.reason);
        expect(requestAbortedError(signal)).toBe(state.controller.signal.reason);
        state.clear();
    });
});

test('normal completion cleanup removes the timer without inventing an expiry', async () => {
    jest.useFakeTimers();
    await requestContext.run({}, async () => {
        const state = activateLunaDeadline({model:'gpt-6-luna'}, config);
        expect(await withLunaDeadline(async()=>42)).toBe(42);
        requestContext.get('clearLunaDeadline')();
        await jest.advanceTimersByTimeAsync(120000);
        expect(state.controller.signal.aborted).toBe(false);
    });
});

test('expiry between preflight and preprocessing microtask prevents the operation from starting',async()=>{
    await requestContext.run({},async()=>{
        const state=activateLunaDeadline({model:'gpt-6-luna'},config), operation=jest.fn();
        const pending=withLunaDeadline(operation).catch(e=>e);
        state.expire();
        expect(await pending).toMatchObject({code:'LUNA_DEADLINE_EXCEEDED',status:504});
        expect(operation).not.toHaveBeenCalled();state.clear();
    });
});

test('a coordination cancellation remains 503 rather than being rewritten as client 499',async()=>requestContext.run({},async()=>{
    const scopeController=new AbortController();
    requestContext.set('providerLeaseScope',{abortController:scopeController});
    const state=activateLunaDeadline({model:'gpt-6-luna'},config),signal=getRequestAbortSignal({});
    const pending=waitWithAbort(10000,signal).catch(e=>e);
    const failure=Object.assign(new Error('synthetic coordination failure'),{code:'COORDINATION_UNAVAILABLE',status:503});
    scopeController.abort(failure);
    expect(await pending).toBe(failure);expect(requestAbortedError(signal).status).toBe(503);
    state.clear();
}));

test('body phases are individually marked and a long read consumes the original budget', async () => {
    jest.useFakeTimers();
    const marks=[];
    await requestContext.run({requestEnteredAt:performance.now(),runtimeRequest:{mark:name=>marks.push(name)}}, async () => {
        const req = new EventEmitter();req.headers={};
        const body = getRequestBody(req);
        req.emit('data',Buffer.from('{"model":"gpt-6-luna",'));
        await jest.advanceTimersByTimeAsync(120000);
        expect(requestContext.get('lunaDeadline')).toBeUndefined();
        req.emit('data',Buffer.from('"stream":false,"tools":[]}'));req.emit('end');
        const parsed = await body;
        expect(marks).toEqual(['bodyReadStart','bodyFirstChunk','bodyReadEnd','bodyParseStart','bodyParsed']);
        expect(()=>activateLunaDeadline(parsed,config)).toThrow('deadline exceeded');
    });
});

test.each(['aborted','close','signal'])('interrupted body %s rejects promptly instead of leaving a pending read',async mode=>{
    const req=new EventEmitter();req.headers={};req.destroy=jest.fn();
    const controller=new AbortController();
    const body=getRequestBody(req,{signal:controller.signal}).catch(e=>e);
    req.emit('data',Buffer.from('{"model":'));
    if(mode==='signal')controller.abort();else req.emit(mode);
    expect(await body).toMatchObject({code:'REQUEST_ABORTED',status:499});
    expect(req.destroy).toHaveBeenCalledTimes(1);
});
