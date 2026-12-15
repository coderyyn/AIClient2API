import { Readable } from 'node:stream';
import { readObservedCodexResponse } from '../src/runtime/codex-no-content.js';
import requestContext from '../src/utils/context.js';
import { activateLunaDeadline } from '../src/runtime/luna-deadline.js';
import { beginRequestAttempt, finishRequestAttempt } from '../src/utils/request-attempts.js';

const frame = event => `data: ${JSON.stringify(event)}\n\n`;

test.each([5000, -60000])('local attempt duration ignores a %i ms wall clock adjustment', shift => {
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    try {
        const attempt = beginRequestAttempt({});
        jest.advanceTimersByTime(40000);
        jest.setSystemTime(Date.now() + shift);
        finishRequestAttempt(attempt, { status: 'error' });
        expect(attempt.durationMs).toBe(40000);
        expect(Date.parse(attempt.completedAt) - Date.parse(attempt.startedAt)).toBe(40000 + shift);
        const imported = beginRequestAttempt({}, { startedAt: new Date(Date.now() - 750).toISOString() });
        expect(finishRequestAttempt(imported).durationMs).toBe(750);
    } finally { jest.useRealTimers(); }
});

test('an empty retry-vetoed upstream still stops at the first deadline with no permission to replay', async () => {
    jest.useFakeTimers({doNotFake:['nextTick']});
    try {
        const stream = new Readable({read(){}});
        const send = jest.fn(async () => ({headers:{'x-should-retry':'false'}, data:stream}));
        const policy = {startedAt:performance.now(), deadlineMode:'completion', timeoutMs:40000, sends:0};
        const result = readObservedCodexResponse(send, {}, policy, {}).catch(error => error);
        await jest.advanceTimersByTimeAsync(40000);
        expect(stream.destroyed).toBe(true);
        expect(await result).toMatchObject({status:504, noContentReason:'timeout', shouldSwitchCredential:false});
        expect(send).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
});

test('observer deadline wins before the shared timer and still seals server expiry synchronously',async()=>{
    jest.useFakeTimers({doNotFake:['nextTick']});
    try {
        await requestContext.run({requestEnteredAt:performance.now()-109000,requestAudit:{}},async()=>{
            const state=activateLunaDeadline({model:'gpt-6-luna'},{potluckKeyData:{routingMode:'pool'}});
            const stream=new Readable({read(){}});
            const policy={startedAt:performance.now()-109990,deadlineMode:'completion',timeoutMs:40000,sends:0};
            const result=readObservedCodexResponse(async()=>({data:stream}),{},policy,{},state.controller.signal).catch(e=>e);
            stream.push(frame({type:'response.output_text.delta',delta:'synthetic'}));
            stream.push(frame({type:'future_event'}));
            await jest.advanceTimersByTimeAsync(10);
            expect(await result).toMatchObject({code:'LUNA_DEADLINE_EXCEEDED',status:504});
            expect(state.controller.signal.aborted).toBe(true);
            expect(requestContext.get('lunaDeadlineExpired')).toBe(true);
            expect(requestContext.get('requestAudit').luna.deadlineExceeded).toBe(true);
            state.clear();
        });
    }finally{jest.useRealTimers();}
});

test.each(['tool', 'refusal', 'unknown', 'strict', 'half-frame'])(
    'replay veto %s never disables the absolute Luna deadline', async kind => {
        jest.useFakeTimers({doNotFake:['nextTick']});
        const stream = new Readable({read(){}});
        try {
            const policy = {startedAt:performance.now(), deadlineMode:'completion', timeoutMs:40000, sends:0};
            const attempt = {codexPolicy:{retryPolicy:kind === 'strict' ? 'strict' : 'legacy'}};
            const result = readObservedCodexResponse(async () => ({data:stream}), {}, policy, attempt).catch(e => e);
            stream.push(frame({type:'response.output_text.delta', delta:'synthetic'}));
            if (kind === 'tool') stream.push(frame({type:'response.output_item.added', item:{type:'function_call'}}));
            if (kind === 'refusal') stream.push(frame({type:'response.refusal.delta', delta:'synthetic'}));
            if (kind === 'unknown') stream.push(frame({type:'future_event'}));
            if (kind === 'half-frame') stream.push('data: {"type":');
            await jest.advanceTimersByTimeAsync(110001);
            expect(stream.destroyed).toBe(true);
            expect(await result).toMatchObject({code:'LUNA_DEADLINE_EXCEEDED', status:504, shouldSwitchCredential:false});
        } finally {
            stream.destroy();
            jest.useRealTimers();
        }
    }
);

test.each([false,true])('completed Luna response bounds an idle HTTP tail; conflicting frame=%s', async conflict => {
    jest.useFakeTimers({doNotFake:['nextTick']});
    const stream = new Readable({read(){}});
    try {
        const policy={startedAt:performance.now(),deadlineMode:'completion',timeoutMs:40000,sends:0}, attempt={};
        const completed={type:'response.completed',sequence_number:1,response:{id:'one',status:'completed',output:[{type:'message',content:[{type:'output_text',text:'synthetic'}]}]}};
        const result=readObservedCodexResponse(async()=>({data:stream}),{},policy,attempt);
        stream.push(frame(completed));
        await jest.advanceTimersByTimeAsync(10);
        if(conflict)stream.push(frame({...completed,sequence_number:0,response:{...completed.response,id:'other'}}));
        await jest.advanceTimersByTimeAsync(101);
        expect((await result).data).toContain('synthetic');
        expect(stream.destroyed).toBe(true);
        if(conflict){expect(attempt.protocolGuard).toBeTruthy();expect(policy.replayDisabled).toBe(true);}
        else expect(policy.hasContent).toBe(true);
    } finally {stream.destroy();jest.useRealTimers();}
});

test('a legal completion near the absolute boundary does not spend a fixed idle tail beyond its budget',async()=>{
    jest.useFakeTimers({doNotFake:['nextTick']});
    const stream=new Readable({read(){}});
    try{
        const policy={startedAt:performance.now()-109980,deadlineMode:'completion',timeoutMs:40000,sends:0};
        const result=readObservedCodexResponse(async()=>({data:stream}),{},policy,{}).catch(e=>e);
        stream.push(frame({type:'response.completed',response:{status:'completed',output:[{type:'message',content:[{type:'output_text',text:'synthetic'}]}]}}));
        await jest.advanceTimersByTimeAsync(20);
        expect(await result).toHaveProperty('data');
        expect(policy.hasContent).toBe(true);
    }finally{stream.destroy();jest.useRealTimers();}
});

test.each(['empty','metadata','partial','tool','strict','cancelled','second'])(
    'only a safe empty first ECONNRESET can change accounts: %s',async kind=>{
        const policy={startedAt:performance.now(),deadlineMode:'completion',timeoutMs:40000,sends:kind==='second'?1:0};
        const attempt={codexPolicy:{retryPolicy:kind==='strict'?'strict':'legacy'}}, controller=new AbortController();
        const stream=new Readable({read(){}});
        const result=readObservedCodexResponse(async()=>({data:stream}),{},policy,attempt,controller.signal).catch(e=>e);
        if(kind==='metadata')stream.push(frame({type:'response.metadata',metadata:{}}));
        if(kind==='partial')stream.push('data: {');
        if(kind==='tool')stream.push(frame({type:'response.output_item.added',item:{type:'function_call'}}));
        await new Promise(resolve=>setImmediate(resolve));
        if(kind==='cancelled')controller.abort();
        else stream.destroy(Object.assign(new Error('synthetic reset'),{code:'ECONNRESET'}));
        const error=await result;
        expect(error.isCodexSafeReset===true).toBe(kind==='empty');
        if(kind==='empty')expect(error.shouldSwitchCredential).toBe(true);
    }
);
