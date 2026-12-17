// Browser -> real route handler -> worker -> isolated SQLite. No server or external calls.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GptRequestStore } from '../src/plugins/request-audit/gpt-request-store.js';
import { handleAuditReport } from '../src/ui-modules/audit-report-api.js';
import { setGptRequestStore } from '../src/plugins/request-audit/api-routes.js';
const { chromium }=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const dir=mkdtempSync(path.join(tmpdir(),'audit-browser-'));
const dbPath=path.join(dir,'report.sqlite');
const store=await new GptRequestStore({dbPath}).init();
setGptRequestStore(store);
let browser;
try {
    const now=Date.now();
    store.appendBatch(['openai-custom','gemini',null,null].map((provider,i)=>({
        requestId:'sample-'+i,timestamp:new Date(now-[10000,10000,80000,3600000][i]).toISOString(),
        request:{path:'/v1/chat/completions',toProvider:provider,model:['gpt-test','gemini-test'][i] || 'unknown'},
        status:{outcome:provider?'success':'client_aborted',httpStatus:provider?200:499},
        response:{durationMs:100},usage:{totalTokens:provider?25:0}
    })));
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
    const page=await browser.newPage({viewport:{width:1440,height:1000}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.addInitScript(()=>localStorage.setItem('authToken','mock-only'));
    await page.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if (url.hostname!=='audit.test') return route.fulfill({body:''});
        if (['/api/request-audit/summary','/api/request-audit/requests'].includes(url.pathname)) {
            let status,body;
            await handleAuditReport('GET',url.pathname,{url:url.href},{writeHead(s){status=s;},end(b){body=b;}},
                {_requestAuditSkipAuth:true,_requestAuditAnalysisStore:{readDiagnostics:async()=>({}),readFreshness:async()=>({})}});
            if(status!==200) errors.push([status,body]);
            return route.fulfill({status,body,contentType:'application/json'});
        }
        if(url.pathname.startsWith('/api/'))return route.fulfill({json:{success:true,data:{keys:[]}}});
        const file=path.resolve('static','.'+url.pathname);
        assert.ok(file.startsWith(path.resolve('static')+path.sep));
        try {return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'text/javascript'});}
        catch {return route.fulfill({status:404,body:''});}
    });
    const verify=async (count,rows=count)=>{
        await page.waitForFunction(([n,m])=>document.getElementById('requestCount').innerText===String(n)
            && document.querySelector('.request-card').getAttribute('aria-busy')==='false'
            && window.__auditRequests?.length===m,[count,rows]);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    };
    await page.goto('http://audit.test/request-audit.html');
    await verify(3);
    await page.locator('[data-range-minutes="1440"]').click();
    await verify(4);
    await page.locator('#providerFilter').selectOption('unknown');
    await verify(2);
    assert.deepEqual(await page.evaluate(()=>window.__auditRequests.map(e=>e.requestId)),['sample-2','sample-3']);
    await page.locator('[data-dash-category="failed"][title$=" 1"]').last().click();
    await verify(2,1);
    await page.locator('#clearMinute').click();
    await verify(2);
    await page.setViewportSize({width:390,height:844});
    await page.locator('#providerFilter').selectOption('gemini');
    await verify(1);
    assert.equal(await page.evaluate(()=>window.__auditRequests[0].requestId),'sample-1');
    assert.deepEqual(errors,[]);
    console.log('PASS Chrome + SQLite: 20m, 24h, unassigned, minute, mobile Gemini');
} finally {
    await browser?.close();
    setGptRequestStore(null);
    await store.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
}
