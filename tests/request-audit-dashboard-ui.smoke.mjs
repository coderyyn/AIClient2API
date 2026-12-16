import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright');
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
const page=await browser.newPage();
const calls=[],errors=[]; let generation=0,expired=false,empty=false,delayed=false;
const hash='sha256:1234567890abcdef',minute='2026-12-16T01:00:00.000Z';
page.on('pageerror',e=>errors.push(e.message));
await page.addInitScript(()=>localStorage.setItem('authToken','mock-only'));
await page.route('**/*',async route=>{
 const u=new URL(route.request().url());
 const send=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify({success:status===200,data})});
 if(u.hostname!=='audit.test')return route.fulfill({body:''});
 if(u.pathname.startsWith('/api/')){
  calls.push({path:u.pathname,params:Object.fromEntries(u.searchParams)});
  if(u.pathname==='/api/potluck/key-options')return send({keys:[{name:'业务 A',maskedKey:'synthetic…1234',keyRef:hash}]});
  if(u.pathname==='/api/request-audit/dashboard'){
   const model=u.searchParams.get('model');if(delayed)await new Promise(r=>setTimeout(r,200));if(model==='slow')await new Promise(r=>setTimeout(r,300));
   return send({version:model||`v${++generation}`,since:minute,until:'2026-12-16T01:20:00Z',options:{keys:[hash,'unknown'],models:['slow','fast'],providers:['p1','unknown'],outcomes:['success','stream_error']},summary:{requests:empty?0:model==='fast'?77:125,success:100,failed:25,rateLimited:10,upstream429Attempts:15,retried:20,retries:30,recovered:10,switched:5,switches:8,duration:{count:125,average:200,p95:500},firstOutput:{count:1,average:0,p95:0}},points:u.searchParams.get('minutes')==='360'?Array.from({length:360},(_,i)=>({minute:new Date(Date.parse(minute)+i*60000).toISOString(),requests:i%3?0:125,failed:i%3?0:25})):[{minute,requests:125,failed:25}],meta:{partial:true,stale:true,timestampFallbacks:2}});
  }
  if(u.pathname.endsWith('/dashboard/requests'))return send({total:125,requests:[{id:'opaque-1',requestId:'req-1',at:minute,model:'demo',provider:'unknown',keyHash:hash,outcome:'stream_error',httpStatus:200,retries:1,switches:0,durationMs:500}]},expired?409:200);
  if(u.pathname.endsWith('/dashboard/detail'))return send({request:{requestId:'req-1',timestamp:minute,request:{model:'demo'},status:{outcome:'stream_error',httpStatus:200}}});
  if(u.pathname.endsWith('/summary'))return send({summary:{},meta:{}});
  return send({requests:[],pagination:{supported:true}});
 }
 try{return route.fulfill({body:await readFile(path.resolve('static',u.pathname.slice(1))),contentType:u.pathname.endsWith('.html')?'text/html':u.pathname.endsWith('.css')?'text/css':'text/javascript'});}catch{return route.fulfill({status:404,body:''});}
});
const settled=()=>page.waitForFunction(()=>document.querySelector('#dashboardWorkspace')?.getAttribute('aria-busy')==='false');
try{
 await page.goto(`http://audit.test/request-audit.html?keyHash=${hash}#dashboard`);await settled();
 assert.equal(new URL(page.url()).hash,'#audit');assert.equal(await page.locator('#openDashboard').count(),0);assert.ok(calls.some(c=>c.path==='/api/request-audit/requests'),'GPT list loads alongside the shared trend section');
 assert.equal(calls.find(c=>c.path.endsWith('/dashboard')).params.keyHash,hash);
 assert.match(await page.locator('#dashNotice').innerText(),/未完整/);assert.match(await page.locator('#dashNotice').innerText(),/陈旧/);
 console.log('PASS legacy #dashboard deep link maps to the merged view and shows quality flags');
 await page.fill('#modelFilter','slow');await page.locator('#load').click();await page.waitForTimeout(40);await page.fill('#modelFilter','fast');await page.locator('#load').click();await settled();await page.waitForTimeout(350);
 assert.equal(await page.locator('[data-dash-metric="requests"] strong').innerText(),'77');
 console.log('PASS stale filter response cannot replace newer snapshot');
 await page.locator('[data-dash-metric="failed"]').click();await page.waitForSelector('#dashRows [data-dash-id]');
 assert.equal(calls.at(-1).params.category,'failed');await page.locator('#dashNext').click();await page.waitForTimeout(50);assert.equal(calls.at(-1).params.offset,'50');
 await page.locator('#dashRows [data-dash-id]').focus();await page.keyboard.press('Enter');await page.waitForFunction(()=>document.querySelector('#detailDrawer').getAttribute('aria-hidden')==='false');await page.keyboard.press('Escape');
 console.log('PASS metric detail pagination and keyboard original drawer');
 expired=true;await page.locator('#dashPrev').click();await page.waitForTimeout(80);assert.match(await page.locator('#dashDetailStatus').innerText(),/过期.*刷新/);
 console.log('PASS expired snapshot asks refresh');
 expired=false;await page.locator('#dashCloseList').click();await page.waitForTimeout(100);assert.equal(await page.locator('#auditListCard.dash-open').count(),0);assert.equal(await page.locator('#dashList').isVisible(),false);assert.equal(new URL(page.url()).searchParams.get('model'),'fast');assert.equal(await page.locator('#dashboardWorkspace').isVisible(),true);
 console.log('PASS closing the drill-down restores the GPT list and shared filters persist');
 await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.locator('#themeToggle').click();assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
 console.log('PASS mobile no overflow and theme');
 await page.clock.install();
 const dashboardCalls=()=>calls.filter(c=>c.path==='/api/request-audit/dashboard').length;
 await page.locator('#dashAuto').check();const autoBefore=dashboardCalls();await page.clock.fastForward(60010);await settled();assert.equal(dashboardCalls(),autoBefore+1);
 await page.locator('[data-dash-minute]').first().click();await page.waitForSelector('#dashRows [data-dash-id]');const pausedBefore=dashboardCalls();await page.clock.fastForward(120000);assert.equal(dashboardCalls(),pausedBefore);
 assert.equal(calls.filter(c=>c.path.endsWith('/dashboard/requests')).at(-1).params.minute,minute);
 await page.locator('#dashCloseList').click();await page.clock.fastForward(60010);await settled();assert.equal(dashboardCalls(),pausedBefore+1);
 const hiddenBefore=dashboardCalls();await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});await page.clock.fastForward(120000);assert.equal(dashboardCalls(),hiddenBefore);await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));});
 console.log('PASS timed refresh, hidden page and minute drill-down pause automatic updates');
 await page.locator('#dashAuto').uncheck();
 delayed=true;const overlapBefore=dashboardCalls();await page.evaluate(()=>{const b=document.getElementById('dashRefresh');b.click();b.click();b.click();});await settled();assert.equal(dashboardCalls(),overlapBefore+2);delayed=false;
 console.log('PASS overlapping refreshes merge into one pending refresh');
 await page.locator('[data-range-minutes="360"]').click();await page.locator('#load').click();await settled();assert.equal(await page.locator('[data-dash-minute]').count(),720);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));console.log('PASS six-hour empty-minute bars remain bounded on mobile');
 empty=true;await page.locator('#dashRefresh').click();await settled();assert.match(await page.locator('#dashNotice').innerText(),/无已记录请求/);
 console.log('PASS empty data coverage is explicit');
 assert.deepEqual(errors,[]);console.log('PASS no browser page errors');
}finally{await browser.close();}
