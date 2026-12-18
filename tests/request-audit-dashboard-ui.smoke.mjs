// Mock-only unified contract verification; no upstream calls or credentials.
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const output=process.argv[2]; if(output)await mkdir(output,{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
const page=await browser.newPage({viewport:{width:1440,height:1000}});
const errors=[],calls=[],snapshots=new Map(); let mode='',sequence=0,delayed=false;
const minute='2026-12-17T02:00:00.000Z';
const fixture={requestId:'mock-request',timestamp:minute,request:{model:'gemini-test',toProvider:'unknown'},status:{outcome:'truncated',httpStatus:200,retryCount:2},response:{durationMs:120},usage:{promptTokens:12,cachedTokens:0,completionTokens:3,totalTokens:15}};
page.on('pageerror',e=>errors.push(e.message));
await page.addInitScript(()=>localStorage.setItem('authToken','mock-only'));
await page.clock.install();
const send=(route,data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(status===200?{success:true,data}:{success:false,error:{message:'模拟失败'}})});
await page.route('**/*',async route=>{
 const url=new URL(route.request().url());
 if(url.hostname!=='audit.test')return route.fulfill({body:''});
 if(url.pathname.startsWith('/api/')){
  const p=Object.fromEntries(url.searchParams); calls.push({path:url.pathname,p});
  if(url.pathname==='/api/gpt-diagnostics/capabilities')return send(route,{models:['gpt-test'],maxTargets:3,perCredential:{requestCount:3,maxOutputTokens:100}});
  if(url.pathname.endsWith('/key-options'))return send(route,{keys:[]});
  if(url.pathname.endsWith('/summary')){
   if(mode==='summary503')return send(route,{},503);
   const snapshot='snapshot-'+(++sequence);snapshots.set(snapshot,p);
   if(delayed&&p.provider==='slow')await new Promise(r=>setTimeout(r,200));
   return send(route,{snapshot,summary:{requestCount:mode==='empty'?0:p.provider==='slow'?99:3,promptTokens:12,cachedTokens:0,completionTokens:3,totalTokens:15,cacheHitRatio:0},outcomeCounts:{success:2},cost:{},timing:{average:120,p95:180},meta:{complete:mode!=='luna',lunaDetailHours:24,retentionDays:7,historicalPartial:mode==='historical'},analysisFreshness:{status:'missing'},captureFailures:{count:1,requests:[{requestId:'capture-failure'}]},dashboard:{since:p.since,until:p.until,optionCounts:{providers:{unknown:3}},options:{models:['gemini-test','gpt-test'],providers:['unknown','slow','fast'],outcomes:['success','truncated']},summary:{requests:mode==='empty'?0:3,failed:1,rateLimited:0,serverErrors:0,recovered:1,retried:1,retries:2,switched:0,switches:0,cancelled:0,streamErrors:1,timeouts:0},points:mode==='empty'?[]:[{minute,requests:3,failed:1}],meta:{}}});
  }
  if(url.pathname==='/api/request-audit/requests/old-id') return send(route,{request:{...fixture,requestId:'old-id',timestamp:'2026-12-01T00:00:00Z'}});
  if(url.pathname.endsWith('/requests')){
   assert.equal(p.unified,'1');assert.ok(p.snapshot,'list requires successful summary snapshot');
   const normalized={...p};for(const k of ['limit','cursor','minute','minuteCategory','snapshot'])delete normalized[k];assert.deepEqual(normalized,snapshots.get(p.snapshot),'shared filter query must match snapshot');
   if(mode==='list409')return send(route,{},409);
   return send(route,{requests:mode==='empty'?[]:[fixture],nextCursor:p.cursor?null:'cursor2',pagination:{supported:true}});
  }
  return send(route,{});
 }
 try{const relative=url.pathname.slice(1)||'request-audit.html',file=path.resolve('static',relative);assert.ok(file.startsWith(path.resolve('static')+path.sep));return route.fulfill({body:await readFile(file),contentType:relative.endsWith('.html')?'text/html':relative.endsWith('.css')?'text/css':'text/javascript'});}catch{return route.fulfill({status:404,body:''});}
});
const settled=()=>page.waitForFunction(()=>document.querySelector('.stats-grid')?.getAttribute('aria-busy')==='false'&&document.querySelector('.request-card')?.getAttribute('aria-busy')==='false');
const summaryCalls=()=>calls.filter(c=>c.path.endsWith('/summary'));
const listCalls=()=>calls.filter(c=>c.path.endsWith('/requests'));
const layout=async()=>{
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'page overflow');
 const result=await page.locator('#themeToggle').evaluate(el=>{const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {w:r.width,h:r.height,hit:hit===el||el.contains(hit)};});
 assert.equal(result.w,result.h,'theme must be round');assert.ok(result.hit,'theme action reachable');
};
try{
 await page.goto('http://audit.test/request-audit.html');await settled();
 assert.equal(await page.locator('#requestCount').innerText(),'3');assert.match(await page.locator('#requestCountLabel').innerText(),/本页 1 条/);
 assert.match(await page.locator('#requestRows').innerText(),/输出截断/);assert.match(await page.locator('#requestRows').innerText(),/重试 2 次/);
 assert.match(await page.locator('#captureFailures').innerText(),/采集故障 1 条/);
 assert.equal(await page.locator('#retryList').isVisible(),false);assert.equal(await page.locator('#retrySummary').isVisible(),false);
 assert.ok(!calls.some(c=>c.path.includes('/dashboard')));await layout();
 console.log('PASS unified snapshot, single count, actual terminal, retry, capture failures');
 await page.locator('#providerFilter').click();
 await page.locator('#scope-provider input[value="unknown"]').check();
 await page.keyboard.press('Escape');await settled();assert.equal(summaryCalls().at(-1).p.provider,'unknown');
 await page.locator('#modelFilter').click();
 await page.locator('#scope-model input[value="gemini-test"]').check();
 await page.keyboard.press('Escape');await settled();assert.equal(summaryCalls().at(-1).p.model,'gemini-test');
 await page.locator('#outcome').click();
 await page.locator('#scope-outcome input[value="truncated"]').check();
 await page.keyboard.press('Escape');await settled();assert.equal(summaryCalls().at(-1).p.outcome,'truncated');
 await page.locator('[data-dash-metric="failed"]').click();await settled();assert.equal(summaryCalls().at(-1).p.category,'failed');
 const beforeMinute=summaryCalls().length;await page.locator('#dashMinuteSummary [data-kind="failed"]').click();await settled();assert.equal(summaryCalls().length,beforeMinute);assert.equal(listCalls().at(-1).p.minute,minute);assert.equal(listCalls().at(-1).p.minuteCategory,'failed');
 await page.locator('#nextPage').click();await settled();assert.equal(listCalls().at(-1).p.cursor,'cursor2');
 await page.locator('#clearMinute').click();await settled();assert.ok(!listCalls().at(-1).p.minute);assert.ok(!listCalls().at(-1).p.cursor);
 console.log('PASS shared select filters, global category, minute-only list and cursor');
 await page.locator('#requestRows tr').first().click();await page.waitForSelector('#detailDrawer.open');assert.match(await page.locator('#detailDrawerContent').innerText(),/上游调用时间线/);await page.locator('#closeDetailDrawer').click();
 await page.locator('#dashAuto').check();const autoBefore=summaryCalls().length;await page.clock.fastForward(60010);await settled();assert.equal(summaryCalls().length,autoBefore+1);
 await page.locator('#dashChart').click();await settled();assert.ok(!listCalls().at(-1).p.minuteCategory);const paused=summaryCalls().length;await page.clock.fastForward(120000);await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await settled();assert.equal(summaryCalls().length,paused);assert.equal(await page.evaluate(()=>auditMinute),minute);await page.locator('#clearMinute').click();await settled();await page.locator('#dashAuto').uncheck();
 console.log('PASS original details, automatic refresh and drill-down pause');
 mode='luna';await page.locator('#dashRefresh').click();await settled();assert.equal(await page.locator('#summaryFeedback').isVisible(),false);assert.equal(await page.locator('#dataSourceBadge').innerText(),'SQLite 完整汇总');
 mode='historical';await page.locator('#dashRefresh').click();await settled();assert.match(await page.locator('#summaryFeedback').innerText(),/历史覆盖不完整/);assert.equal(await page.getByText(/历史覆盖不完整，/).filter({visible:true}).count(),1);
 mode='list409';await page.locator('#dashRefresh').click();await settled();assert.match(await page.locator('#listFeedback').innerText(),/快照已过期/);assert.equal(await page.locator('#retryList').isVisible(),true);
 mode='summary503';await page.locator('#dashRefresh').click();await settled();assert.match(await page.locator('#summaryFeedback').innerText(),/SQLite 暂不可用/);assert.equal(await page.locator('#retrySummary').isVisible(),true);
 await page.locator('#providerFilter').click();
 assert.equal(await page.locator('#scope-provider label:has(input[value="unknown"]) small').innerText(),'—');
 await page.keyboard.press('Escape');
 mode='';await page.locator('#retrySummary').click();await settled();assert.equal(await page.locator('#retrySummary').isVisible(),false);
 console.log('PASS Luna retention, historical partial, 409, 503 and recovery');
 delayed=true;await page.evaluate(()=>{scope.replace('provider','slow');loadAudit();});await page.waitForTimeout(10);await page.evaluate(()=>{scope.replace('provider','fast');loadAudit();});await settled();await page.waitForTimeout(250);assert.equal(await page.locator('#requestCount').innerText(),'3');assert.equal(listCalls().at(-1).p.provider,'fast');delayed=false;
 console.log('PASS delayed stale response cannot overwrite newer filter');
 for(const width of [1440,390,360]){await page.setViewportSize({width,height:1000});await layout();if(output)await page.screenshot({path:path.join(output,`unified-${width}.png`),fullPage:true});}
 mode='empty';await page.locator('#dashRefresh').click();await settled();assert.match(await page.locator('#dashNotice').innerText(),/无已记录请求/);await layout();
 console.log('PASS desktop/mobile layout and empty state');
 mode='';await page.goto('http://audit.test/request-audit.html?requestId=old-id');await settled();await page.waitForSelector('#detailDrawer.open');
 assert.match(await page.locator('#detailDrawerSubtitle').innerText(),/old-id/);
 assert.ok(!summaryCalls().at(-1).p.requestId);assert.ok(!listCalls().at(-1).p.requestId);
 assert.equal((await page.evaluate(()=>window.__auditRequests)).length,1);
 assert.equal(new URL(page.url()).searchParams.has('since'),false);
 await page.reload();await settled();await page.waitForSelector('#detailDrawer.open');
 console.log('PASS old requestId deep link uses isolated legacy detail, including reload');
 assert.equal(await page.locator('a[href*="gpt-diagnostics"]').count(),0);
 assert.deepEqual(errors,[]);console.log('PASS no standalone quality entry and no browser errors');
 if(output)await writeFile(path.join(output,'checks.json'),JSON.stringify({checks:'passed',requests:calls.length,viewports:[1440,390,360],errors},null,2));
}finally{await browser.close();}
