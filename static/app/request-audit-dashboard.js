/* The host owns shared filters, summary snapshot and cursor pagination. */
(() => {
  const root = document.getElementById('dashboardWorkspace');
  const $ = id => document.getElementById(id), esc = escapeHtml;
  const labels = {requests:'请求数',success:'成功',failed:'未成功',rateLimited:'最终 429',admission429:'应用准入 429',key429:'Key 容量 429',pool429:'号池并发 429',cooldown429:'账号冷却 429',upstream429:'上游 429',other429:'其他 429',upstream429Attempts:'上游 429 尝试次数',retried:'重试请求',retries:'重试次数',recovered:'重试恢复',switched:'换号请求',switches:'换号次数',serverErrors:'服务错误 5xx',cancelled:'已取消',streamErrors:'流错误',timeouts:'超时'};
  const countsOnly = new Set(['retries','switches','upstream429Attempts']);
  const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  const ms = n => Number.isFinite(n) ? `${number(Math.round(n))} ms` : '未记录';
  const time = v => new Date(v).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
  const day = v => { const d=new Date(v); return String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0'); };
  const seriesLabels = {all:'全部',requests:'请求数',failed:'未成功',rate:'失败率'};
  const rate = p => p.requests ? p.failed/p.requests*100 : null;
  const percent = p => p.requests ? rate(p).toFixed(2)+'%' : '—';
  let snapshot, timer, latestMeta = {}, points = [], size = 60000, series = 'all', plot = null, hovered = -1, aimed = -1;
  root.innerHTML = `
    <div class="dash-heading"><div><div class="dash-title"><h3>趋势与异常</h3><span class="scope-badge">共用上方全部筛选</span></div><p>指标点击后筛选整个页面；点击图中时段只缩小下方明细，保留汇总与趋势。</p></div><div class="dash-refresh"><label><input type="checkbox" id="dashAuto"> 每 60 秒刷新</label><button id="dashRefresh" class="btn btn-secondary" type="button">刷新</button></div></div>
    <p id="dashStatus" role="status" class="dash-status"></p><div id="dashNotice" role="status" class="dash-notice" hidden></div>
    <section id="dashKpis" class="dash-kpis" aria-label="异常指标"></section>
    <section class="dash-card"><div class="dash-section-head"><h3 id="dashTrendTitle">请求趋势</h3><span id="dashTrendHint" class="muted mini"></span></div><div id="dashSeries" class="dash-series" role="group" aria-label="趋势指标">${Object.entries(seriesLabels).map(([k,v])=>`<button type="button" data-series="${k}" aria-pressed="${k==='all'}">${v}</button>`).join('')}</div><div class="dash-plot"><div id="dashChart" class="dash-chart" role="group" tabindex="0" aria-label="请求趋势，左右方向键选择时段，回车查看明细"></div><div id="dashTip" class="dash-tip" role="status" hidden></div></div><div id="dashMinuteSummary" class="dash-minute-summary"></div></section>
    <details class="dash-card dash-more"><summary>429 归因、重试与延迟明细</summary><div class="dash-columns"><section><h3>429 归因</h3><p class="muted mini">上游 429 尝试包括重试后成功的请求，不能与最终 429 相加。</p><div id="dash429" class="dash-metrics"></div></section><section><h3>重试、异常与延迟</h3><div id="dashRetry" class="dash-metrics"></div><div id="dashLatency" class="dash-latency"></div></section></div></details>`;
  function metric(key, summary) {
    return `<button type="button" class="dash-metric${!summary[key]?' dash-zero':''}" data-dash-metric="${key}" ${countsOnly.has(key)?'disabled':''} aria-pressed="${window.auditUnified.currentCategory()===key}"><span>${labels[key]}</span><strong>${number(summary[key])}</strong>${countsOnly.has(key)?'<small>次数，非请求数</small>':''}</button>`;
  }
  function period(value) {
    const start=Date.parse(value);
    return day(start)+' '+time(start)+(size>60000?'–'+time(start+size):'');
  }
  // The strip shows the selected period, or the one with most failures.
  function paint() {
    const strip=$('dashMinuteSummary'), selected=window.auditUnified.currentMinute();
    strip.hidden=!points.length;
    if(!points.length) return strip.replaceChildren();
    const chosen=points.find(p=>p.minute===selected), point=chosen || points.reduce((best,p)=>p.failed>=best.failed?p:best);
    const caption=chosen?'明细已缩小到':point.failed?'未成功最多的时段':'最近时段';
    strip.innerHTML=`<span>${caption}</span><strong>${esc(period(point.minute))}</strong>`+['requests','failed'].map(k=>`<button type="button" data-point="${esc(point.minute)}" data-kind="${k}">${labels[k]} <b>${number(point[k])}</b></button>`).join('')+`<span>失败率 <b>${percent(point)}</b></span>`+(chosen?'<button type="button" data-clear-point>清除 ×</button>':'');
    cursor();
  }
  // Highlights the hovered period, otherwise the selected one.
  function cursor() {
    const mark=$('dashCursor'), index=hovered>=0?hovered:points.findIndex(p=>p.minute===window.auditUnified.currentMinute());
    if(!mark) return;
    mark.setAttribute('width', index<0?0:Math.max(2,plot.step));
    if(index>=0) mark.setAttribute('x', plot.left+index*plot.step);
  }
  function hover(index) {
    hovered=index;
    const tip=$('dashTip'), point=points[index];
    tip.hidden=!point;
    // Never rebuild the strip here: blur fires between press and click on its buttons.
    cursor();
    if(!point) return;
    tip.innerHTML=`<strong>${esc(period(point.minute))}</strong><span>请求数 <b>${number(point.requests)}</b></span><span>未成功 <b>${number(point.failed)}</b></span><span>失败率 <b>${percent(point)}</b></span>`;
    const x=plot.left+(index+.5)*plot.step;
    tip.style.left=(x+12+tip.offsetWidth>plot.width?Math.max(0,x-12-tip.offsetWidth):x+12)+'px';
  }
  function axisTop(value, percentage) {
    const floor=percentage?1:2, unit=10**Math.floor(Math.log10(Math.max(floor,value)));
    const tops=[1,1.2,1.6,2,3,4,5,6,8,10].map(n=>Math.round(n*unit*100)/100);
    return Math.max(floor, tops.find(n=>n>=value && (percentage || n%2===0 || n<floor)));
  }
  // Ticks sit on local round times and gain a date whenever the day changes.
  function ticks(start, end, limit) {
    const step=[1,2,5,10,15,30,60,120,180,360,720,1440,2880,7200,10080].find(n=>(end-start)/60000/n<=limit+.1) || 10080;
    const at=new Date(start), result=[];
    at.setHours(0,0,0,0);
    while(at<end) {
      if(at>=start) result.push(at.getTime());
      if(step>=1440) at.setDate(at.getDate()+step/1440); else at.setMinutes(at.getMinutes()+step);
    }
    let previous=day(start)===day(end-1)?day(start):'';
    return result.map(t=>{const date=day(t), text=step>=1440?date:(date===previous?'':date+' ')+time(t); previous=date; return [t,text];});
  }
  function draw() {
    const box=$('dashChart'), width=box.clientWidth;
    if(!width) return;
    if(!points.length) { plot=null; box.innerHTML='<p class="dash-empty">当前条件无请求</p>'; return; }
    const left=54, top=10, height=200, base=top+height, step=(width-left)/points.length, start=Date.parse(points[0].minute);
    const value=series==='failed'?p=>p.failed:series==='rate'?rate:p=>p.requests, scale=axisTop(Math.max(0,...points.map(p=>value(p)||0)),series==='rate');
    const y=v=>(base-v/scale*height).toFixed(1), x=i=>(left+i*step).toFixed(2), gap=step>3?Math.min(4,step*.2):0;
    let bars='';
    points.forEach((p,i)=>{ const v=value(p); if(!v) return; const from=(left+i*step+gap/2).toFixed(2), to=(left+(i+1)*step-gap/2).toFixed(2); bars+=`M${from} ${base}V${y(v)}H${to}V${base}Z`; });
    plot={left,step,width};
    box.innerHTML=`<svg width="${width}" height="${base+26}" viewBox="0 0 ${width} ${base+26}" aria-hidden="true"><rect id="dashCursor" y="${top}" height="${height}" width="0"/>`
      +[0,scale/2,scale].map(v=>`<line class="dash-grid" x1="${left}" x2="${width}" y1="${y(v)}" y2="${y(v)}"/><text x="${left-8}" y="${Number(y(v))+4}" text-anchor="end">${number(v)}${series==='rate'?'%':''}</text>`).join('')
      +`<path class="dash-fill${series==='all'||series==='requests'?'':' dash-fill-failed'}" d="${bars}"/>`
      +(series==='all'?`<path class="dash-line" d="M${points.map((p,i)=>(left+(i+.5)*step).toFixed(2)+' '+y(p.failed)).join('L')}h.01"/>`:'')
      +ticks(start,start+points.length*size,width<480?4:8).map(([t,text])=>{ const at=left+(t-start)/size*step, half=text.length*3.2; return `<line class="dash-tick" x1="${at}" x2="${at}" y1="${base}" y2="${base+4}"/><text x="${Math.min(Math.max(at,half),width-half)}" y="${base+19}" text-anchor="middle">${text}</text>`; }).join('')+'</svg>';
  }
  function render(data) {
    snapshot = data;
    const s=data.summary || {}, meta=data.meta || {};
    $('dashKpis').innerHTML=['failed','rateLimited','serverErrors','recovered'].map(k=>metric(k,s)).join('');
    $('dash429').innerHTML=['admission429','key429','pool429','cooldown429','upstream429','other429','upstream429Attempts'].map(k=>metric(k,s)).join('');
    $('dashRetry').innerHTML=['retried','retries','switched','switches','cancelled','streamErrors','timeouts'].map(k=>metric(k,s)).join('');
    $('dashLatency').innerHTML=['duration','firstOutput'].map((k,i)=>{const v=s[k]||{};return `<div><b>${i?'首输出延迟':'请求耗时'}</b><span>平均 ${ms(v.average)} · P95 ${ms(v.p95)}</span><small>有效样本 ${number(v.count)}${!v.count?' · 无样本':v.count<20?' · 样本不足，P95 仅供参考':''}</small></div>`;}).join('');
    const warnings=[];
    if(meta.optionsLimited) warnings.push('筛选选项仅显示前 1,000 项');
    if(!s.requests) warnings.push('当前条件无已记录请求，未覆盖的入口流量不在统计内');
    $('dashNotice').textContent=warnings.join(' · '); $('dashNotice').hidden=!warnings.length;
    $('dashStatus').textContent=`${shortTime(data.since)} — ${shortTime(data.until)} · ${Intl.DateTimeFormat().resolvedOptions().timeZone} · 与汇总、明细使用同一快照`;
    points=data.points || []; size=(data.bucketMinutes || 1)*60000; hovered=aimed=-1; $('dashTip').hidden=true;
    $('dashTrendTitle').textContent='请求趋势 · '+(size===60000?'每分钟':size===3600000?'每小时':`每 ${size/60000} 分钟`);
    $('dashTrendHint').textContent='点击时段查看明细'+(window.auditUnified.rolling() || Date.parse(data.since)<=Date.now() && Date.now()<Date.parse(data.until)?' · 当前时段只统计到加载时':'');
    draw(); paint();
    root.setAttribute('aria-busy','false');
  }
  root.addEventListener('click', e=>{
    if(root.getAttribute('aria-busy') === 'true') return;
    const metric=e.target.closest('[data-dash-metric]'), tab=e.target.closest('[data-series]'), point=e.target.closest('[data-point]');
    if(metric&&!metric.disabled) window.auditUnified.category(metric.dataset.dashMetric);
    if(tab) { series=tab.dataset.series; for(const button of $('dashSeries').children) button.setAttribute('aria-pressed',String(button===tab)); draw(); paint(); }
    if(e.target.closest('#dashChart') && plot) { open(aimed>=0?aimed:indexAt(e)); aimed=-1; }
    if(e.target.closest('[data-clear-point]')) { window.auditUnified.minute('',''); $('dashChart').focus(); }
    if(point) window.auditUnified.minute(point.dataset.point,point.dataset.kind);
  });
  const indexAt=e=>Math.max(0,Math.min(points.length-1,Math.floor((e.clientX-$('dashChart').getBoundingClientRect().left-plot.left)/plot.step)));
  // The failure views open failed requests; the others open the whole period.
  const open=index=>window.auditUnified.minute(points[index].minute,['failed','rate'].includes(series)?'failed':'requests');
  // Click coordinates are rounded to whole pixels, so a click opens the period last aimed at, as shown in the tip.
  for(const type of ['pointermove','pointerdown']) $('dashChart').addEventListener(type,e=>{if(plot)hover(aimed=indexAt(e));});
  for(const type of ['pointerleave','blur']) $('dashChart').addEventListener(type,()=>{if(plot)hover(-1);});
  $('dashChart').addEventListener('keydown',e=>{
    if(!plot || !['ArrowLeft','ArrowRight','Enter'].includes(e.key) || root.getAttribute('aria-busy')==='true') return;
    e.preventDefault();
    if(e.key==='Enter') { if(hovered>=0) open(hovered); return; }
    hover(aimed=hovered<0?points.length-1:Math.max(0,Math.min(points.length-1,hovered+(e.key==='ArrowLeft'?-1:1))));
  });
  new ResizeObserver(()=>{if($('dashChart').clientWidth!==plot?.width){draw();hover(-1);}}).observe($('dashChart'));
  function cancel(){clearTimeout(timer);root.setAttribute('aria-busy','true');paint();}
  function schedule(meta=latestMeta){
    clearTimeout(timer); latestMeta=meta;
    if(window.auditUnified.active()&&!window.auditUnified.paused()&&(meta.updating||$('dashAuto').checked)) timer=setTimeout(()=>window.auditUnified.refresh(),meta.updating?3000:60000);
  }
  $('dashAuto').onchange=()=>schedule(); $('dashRefresh').onclick=()=>window.auditUnified.refresh();
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTimeout(timer);else if(window.auditUnified.active()&&!window.auditUnified.paused()&&($('dashAuto').checked||latestMeta.updating))window.auditUnified.refresh();});
  window.addEventListener('audit-view-change',()=>schedule());
  new MutationObserver(()=>schedule()).observe($('detailDrawer'),{attributes:true,attributeFilter:['aria-hidden']});
  window.auditDashboard={render,schedule,cancel,paint,period};
  if(window.__auditDashboardData)render(window.__auditDashboardData);
})();
