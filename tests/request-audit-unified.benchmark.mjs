// Local, synthetic, file-backed benchmark. Run with node tests/request-audit-unified.benchmark.mjs [rows].
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { AuditReports } from '../src/plugins/request-audit/audit-reports.js';

const dir=mkdtempSync(join(tmpdir(),'audit-load-'));
const dbPath=join(dir,'report.sqlite');
const store=await new GptRequestStore({dbPath}).init();
const reports=new AuditReports(dbPath);
const size=Number(process.argv[2]||335000);
const now=Date.now(), day=86400000;
const iso=value=>new Date(value).toISOString();
try {
    const started=performance.now();
    for(let j=0;j<size;j+=250) {
        store.appendBatch(Array.from({length:Math.min(250,size-j)},(_,k)=>{
            const i=j+k;
            const failed=i%20===0;
            return {requestId:'synthetic-'+i,timestamp:iso(now-day+Math.floor(i*day/size)),
                request:{path:'/v1/chat/completions',requestedModel:i%3?'gpt-test':'other',toProvider:failed?null:'openai-custom'},
                potluckKey:{hash:'sha256:'+String(i%40).padStart(16,'0')},
                status:{outcome:failed?'client_aborted':'success',httpStatus:failed?499:200},
                response:{durationMs:i%50000},timeline:{milestones:{clientFirstOutputMs:i%2000}},
                usage:{promptTokens:800,cachedTokens:400,completionTokens:200,totalTokens:1000},
                cost:{usd:0.01,actualUsd:0.01},parameters:{padding:'x'.repeat(1000)}};
        }));
    }
    console.log({size,writeMs:Math.round(performance.now()-started),dbMB:Math.round(statSync(dbPath).size/1e6)});
    for (const provider of [undefined,'unknown']) {
        const filters={since:iso(now-day),until:iso(now),provider};
        const options=new URLSearchParams();
        const start=performance.now();
        const result=await reports.query('summary',filters,options);
        const middle=performance.now();
        options.set('snapshot',result.snapshot);
        const page=await reports.query('requests',filters,options);
        assert.equal(result.summary.requestCount,provider?Math.ceil(size/20):size);
        assert.equal(page.total,result.summary.requestCount);
        console.log({provider,matched:page.total,summaryMs:Math.round(middle-start),pageMs:Math.round(performance.now()-middle)});
    }
} finally {
    await reports.close();
    await store.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
}
