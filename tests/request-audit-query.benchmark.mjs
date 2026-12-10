import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { performance } from 'node:perf_hooks';
// Synthetic data only. Index experiments are isolated to this in-memory database.
const store = await new GptRequestStore({ dbPath: ':memory:' }).init();
const start = Date.parse('2026-12-01T00:00:00.000Z');
const count = 300000;
const insert = store.db.prepare(`INSERT INTO gpt_requests(event_id,request_id,timestamp,provider,outcome,http_status,payload_json) VALUES(?,?,?,?,?,?,?)`);
store.db.transaction(() => {
  for (let i = 0; i < count; i++) {
    const timestamp = new Date(start + i * 7 * 86400000 / count).toISOString();
    const event = { requestId: `synthetic-${i}`, timestamp, request: { toProvider: 'openai-custom', model: 'gpt-synthetic' },
      status: { httpStatus: i % 10 ? 200 : 429, outcome: i % 10 ? 'success' : 'http_error', errorClass: i % 10 ? null : 'PROVIDER_CONCURRENCY_EXHAUSTED' },
      routing: { providerQueueOutcome: i % 20 ? 'direct' : 'timeout' },
      response: {durationMs: i % 20000}, usage: {promptTokens:1000,completionTokens:100,totalTokens:1100,cachedTokens:500},
      account: {providerNameDisplay:'synthetic'}, cost:{usd:0.001}, syntheticPadding: 'x'.repeat(512) };
    insert.run(`synthetic-${i}`, event.requestId, timestamp, 'openai-custom', event.status.outcome, event.status.httpStatus, JSON.stringify(event));
  }
})();
const results = [];
for (const indexed of [false, true]) {
  if (indexed) store.db.exec('CREATE INDEX benchmark_http_status ON gpt_requests(http_status,timestamp DESC,request_id DESC)');
  for (const hours of [24,168]) {
    for (const extra of [{}, {errorClass:'PROVIDER_CONCURRENCY_EXHAUSTED'}, {queueOutcome:'timeout'}, {httpStatus:429}, {httpStatus:429,errorClass:'PROVIDER_CONCURRENCY_EXHAUSTED',queueOutcome:'timeout'}]) {
      const filters = {since:new Date(start+(168-hours)*3600000).toISOString(),until:new Date(start+168*3600000).toISOString(),...extra};
      const {clauses,params} = store.buildFilter(filters, {includeCursor:false});
      const explain = store.db.prepare(`EXPLAIN QUERY PLAN SELECT payload_json FROM gpt_requests WHERE ${clauses.join(' AND ')} ORDER BY timestamp DESC,request_id DESC LIMIT 51`).all(params).map(row=>row.detail);
      const samples = [];
      for (let run=0;run<3;run++) {
        const t=performance.now(); store.querySummary(filters); const summaryMs=performance.now()-t;
        const q=performance.now(); const list=store.query({...filters,limit:50}); const listMs=performance.now()-q;
        samples.push({summaryMs:+summaryMs.toFixed(2),listMs:+listMs.toFixed(2),rows:list.requests.length});
      }
      results.push({indexed,hours,filters:extra,samples,maxSummaryMs:Math.max(...samples.map(s=>s.summaryMs)),maxListMs:Math.max(...samples.map(s=>s.listMs)),explain});
    }
  }
}
console.log(JSON.stringify({count,window:{since:new Date(start).toISOString(),until:new Date(start+168*3600000).toISOString()},payloadBytes:store.db.prepare('SELECT length(payload_json) n FROM gpt_requests LIMIT 1').get().n,results},null,2));
store.close();
