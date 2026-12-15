import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { buildRequestAuditEvent } from '../src/plugins/request-audit/audit-event.js';
import { compactAuditRecord } from '../src/plugins/request-audit/compact-luna.js';
import { normalizeUsageCandidate } from '../src/utils/usage-normalizer.js';
import { RuntimeHookBridge } from '../src/runtime/runtime-hook-bridge.js';

test('direct and durable hook audit summaries preserve safe policy metrics through SQLite', async () => {
 const store = await new GptRequestStore({dbPath: ':memory:'}).init();
 try {
  for (const transport of ['direct','hook']) for (const stream of [undefined,null,false,true]) {
   const id = `${transport}-${stream}`;
   const context = {eventId:id,requestId:id,isStream:stream,path:'/v1/responses',model:'gpt-6-luna',retryCount:0,
    originalRequestBody:{model:'gpt-6-luna',retryCount:0,input:'private input'},_codexRouting:{routingMode:'pool'},
    response:{httpStatus:200,completed:true,clientAborted:false,
      ...(stream === true ? {streamObserved:true,streamTerminal:'completed',streamTerminalObserved:true,streamObservationComplete:true} : {})},
    usage:{promptTokens:10,completionTokens:2,totalTokens:12},
    requestAttempts:[{attemptId:id,startedAt:new Date().toISOString(),status:'success',httpStatus:200,
     stream,ttftMs:12,reasoningProgress:false,noContentReason:null,noContentRetryResult:null,replayDisabled:false,
     rawOutput:'private output'}]};
   let source=context;
   if(transport==='hook') {
    const events=[];const bridge=new RuntimeHookBridge({send:()=>{},durableTransport:{publish:e=>events.push(e),snapshot:()=>({})}});
    await bridge.handle('onUnaryResponse',{...context,nativeResponse:{usage:{input_tokens:10,output_tokens:2,total_tokens:12}}});
    await bridge.handle('onRequestCompleted',context); source=JSON.parse(JSON.stringify(events[0].args[0]));source.eventId=id; source.usage=normalizeUsageCandidate(source._runtimeUsage);
   }
   const audit=buildRequestAuditEvent(source);
   // Capture completeness normally comes from the lifecycle collector.
   audit.capture={status:'complete',missingFields:[]};
   const compact=compactAuditRecord(audit,false,true);
   assert.equal(compact.detailLevel,'luna-summary',JSON.stringify(audit));
   if (stream === true) {
    const withoutTerminal=buildRequestAuditEvent({...source,response:{httpStatus:200,completed:true,clientAborted:false}});
    withoutTerminal.capture={status:'complete',missingFields:[]};
    assert.equal(withoutTerminal.status.outcome,'unknown');
    assert.equal(compactAuditRecord(withoutTerminal,false,true).detailLevel,undefined);
   }
   store.append(JSON.parse(JSON.stringify(compact)));
   const read=store.get(id);
   assert.equal(read.request.stream,typeof stream==='boolean'?stream:null);
   assert.equal(read.routing.routingMode,'pool');
   assert.deepEqual(read.attempts[0],compact.attempts[0]);
   assert.equal(read.attempts[0].stream,typeof stream==='boolean'?stream:null);
   assert.equal(read.attempts[0].ttftMs,12);
   assert.equal(read.attempts[0].noContentReason,null);
   assert.equal(read.attempts[0].noContentRetryResult,null);
   assert.ok(!JSON.stringify(read).includes('private'));
  }
 } finally {store.close();}
});

test('legacy absent policy flags stay unknown and compact records do not synthesize triggers',()=>{
 const audit=buildRequestAuditEvent({requestAttempts:[{}]});
 assert.equal(audit.request.stream,null);
 for(const key of ['stream','reasoningProgress','replayDisabled']) assert.equal(audit.attempts[0][key],null);
 assert.equal(audit.attempts[0].noContentReason,null);
});
