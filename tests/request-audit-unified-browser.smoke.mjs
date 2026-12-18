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
    const keys=['Alpha','Beta','Unused',...Array.from({length:101},(_,i)=>'Idle '+i)]
        .map((name,i)=>({name,keyRef:'sha256:'+String(i).padStart(16,'0'),maskedKey:'demo…'+i}));
    store.appendBatch(['openai-custom','gemini',null,null].map((provider,i)=>({
        potluckKey:i<2?{hash:keys[i].keyRef}:undefined,requestId:'sample-'+i,timestamp:new Date(now-[10000,10000,80000,3600000][i]).toISOString(),
        request:{...(i===0?{requestedModel:'test-a',actualModel:'test-b',plannedModel:'test-c',outboundModel:'test-d'}:{}),path:'/v1/chat/completions',toProvider:provider,model:['gpt-test','gemini-test'][i] || 'unknown'},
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
        if(url.pathname.startsWith('/api/'))return route.fulfill({json:{success:true,data:{keys}}});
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
    await page.locator('#providerFilter').click();
    const provider = value => page.locator('#scope-provider input[type=checkbox]').and(page.locator('[value="'+value+'"]'));
    await provider('unknown').check();
    await verify(2);
    await provider('gemini').check();
    await verify(3);
    assert.deepEqual(new URL(page.url()).searchParams.getAll('provider').sort(),['gemini','unknown']);
    await page.reload();
    await verify(3);
    await page.locator('#providerFilter').click();
    assert.equal(await provider('gemini').isChecked(),true);
    assert.match(await page.locator('#scope-provider').innerText(),/openai-custom/);
    await provider('gemini').uncheck();
    await page.keyboard.press('Escape');
    await verify(2);
    assert.deepEqual(await page.evaluate(()=>window.__auditRequests.map(e=>e.requestId)),['sample-2','sample-3']);
    await page.locator('[data-dash-category="failed"][title$=" 1"]').last().click();
    await verify(2,1);
    await page.locator('#clearMinute').click();
    await verify(2);
    await page.setViewportSize({width:390,height:844});
    await page.locator('#providerFilter').click();
    await provider('gemini').check();
    await provider('unknown').uncheck();
    await page.keyboard.press('Escape');
    await verify(1);
    assert.equal(await page.evaluate(()=>window.__auditRequests[0].requestId),'sample-1');
    await page.locator('#clearScope').click();
    await verify(4);
    await page.locator('#keySelect').click();
    const keyRow = name => page.locator('#scope-keyHash label').filter({hasText:name});
    assert.equal(await keyRow('Unused').locator('small').innerText(),'0');
    const issues=[];
    const idle=keyRow('Idle 99').locator('input');
    await idle.scrollIntoViewIfNeeded();
    const locationInList=()=>idle.evaluate(box=>{
        const list=box.closest('.scope-list'), rect=box.getBoundingClientRect(), bounds=list.getBoundingClientRect();
        return {index:[...list.querySelectorAll('input')].indexOf(box),scroll:list.scrollTop,
            visible:rect.top>=bounds.top && rect.bottom<=bounds.bottom};
    });
    const before=await locationInList();
    assert.ok(before.visible && before.scroll>0);
    await idle.check();
    await verify(0);
    const after=await locationInList();
    if(!after.visible || before.index!==after.index || before.scroll!==after.scroll) issues.push('selection moved');
    if(!await idle.evaluate(box=>document.activeElement===box)) issues.push('focus lost');
    await page.locator('#scopeSearch').fill('Idle 99');
    assert.equal(await page.locator('#scope-keyHash label').count(),1);
    await page.locator('#scopeSearch').clear();
    assert.equal((await locationInList()).index,before.index);
    await idle.uncheck();
    await verify(4);
    await keyRow('Alpha').click();
    await keyRow('Beta').click();
    await verify(2);
    assert.deepEqual(new URL(page.url()).searchParams.getAll('keyHash').sort(),keys.slice(0,2).map(k=>k.keyRef));
    assert.doesNotMatch(await page.locator('#scopeTags').innerText(),/sha256/);
    await page.keyboard.press('Escape');
    for(const width of [390,360,320,1440]){
        await page.setViewportSize({width,height:844});
        await page.evaluate(()=>new Promise(requestAnimationFrame));
        const summary=await page.locator('#keySelect').innerText();
        if(width<=600 ? !/已选\s*2/.test(summary)||summary.includes('Alpha') : !summary.includes('Alpha')) issues.push('summary '+width);
        if(width<=600 && !await page.locator('#keySelect b').evaluate(el=>el.scrollWidth<=el.clientWidth)) issues.push('clipped '+width);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
        const reachable=await page.locator('#modelFilter').evaluate(async button=>{
            window.scrollTo({top:document.documentElement.scrollHeight,behavior:'instant'});
            await new Promise(requestAnimationFrame);
            button.scrollIntoView({block:'nearest',behavior:'instant'});
            const r=button.getBoundingClientRect();
            return r.top>=document.querySelector('.audit-navbar').getBoundingClientRect().bottom
                && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        });
        if(!reachable) issues.push('covered '+width);
    }
    assert.deepEqual(issues,[]);
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await verify(2);
    await page.locator('#modelFilter').click();
    const boxes=page.locator('#scope-model input[type=checkbox]');
    assert.equal(await boxes.count(),6);
    for (let i=0;i<5;i++) await boxes.nth(i).check();
    assert.equal(await boxes.nth(5).isDisabled(),true);
    await page.keyboard.press('Escape');
    await page.locator('#scopeTags button').filter({hasText:'Alpha'}).click();
    await page.locator('#clearScope').click();
    await verify(4);
    assert.equal(new URL(page.url()).searchParams.has('model'),false);
    assert.deepEqual(errors,[]);
    console.log('PASS Chrome + SQLite: 20m, 24h, unassigned, minute, mobile Gemini');
} finally {
    await browser?.close();
    setGptRequestStore(null);
    await store.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
}
