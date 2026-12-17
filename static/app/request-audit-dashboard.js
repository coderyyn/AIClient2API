/* The host owns shared filters, summary snapshot and cursor pagination. */
(() => {
  const root = document.getElementById('dashboardWorkspace');
  const $ = id => document.getElementById(id), esc = escapeHtml;
  const labels = {requests:'请求数',success:'成功',failed:'未成功',rateLimited:'最终 429',admission429:'应用准入 429',key429:'Key 容量 429',pool429:'号池并发 429',cooldown429:'账号冷却 429',upstream429:'上游 429',other429:'其他 429',upstream429Attempts:'上游 429 尝试次数',retried:'重试请求',retries:'重试次数',recovered:'重试恢复',switched:'换号请求',switches:'换号次数',serverErrors:'服务错误 5xx',cancelled:'已取消',streamErrors:'流错误',timeouts:'超时'};
  const countsOnly = new Set(['retries','switches','upstream429Attempts']);
  const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  const ms = n => Number.isFinite(n) ? `${number(Math.round(n))} ms` : '未记录';
  const time = v => new Date(v).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
  let snapshot, timer, latestMeta = {};
  root.innerHTML = `
    <div class="dash-heading"><div><div class="dash-title"><h3>趋势与异常</h3><span class="scope-badge">共用上方全部筛选</span></div><p>指标点击后筛选整个页面；柱条只缩小下方明细，保留汇总与趋势。</p></div><div class="dash-refresh"><label><input type="checkbox" id="dashAuto"> 每 60 秒刷新</label><button id="dashRefresh" class="btn btn-secondary" type="button">刷新</button></div></div>
    <p id="dashStatus" role="status" class="dash-status"></p><div id="dashNotice" role="status" class="dash-notice" hidden></div>
    <section id="dashKpis" class="dash-kpis" aria-label="异常指标"></section>
    <section class="dash-card"><div class="dash-section-head"><h3>每分钟请求趋势</h3><span class="muted mini">点击柱条查看该分钟明细 · 当前分钟仍在更新</span></div><div id="dashChart" class="dash-chart" aria-label="每分钟双排柱状图"></div><div id="dashMinuteSummary" class="dash-minute-summary"></div></section>
    <details class="dash-card dash-more"><summary>429 归因、重试与延迟明细</summary><div class="dash-columns"><section><h3>429 归因</h3><p class="muted mini">上游 429 尝试包括重试后成功的请求，不能与最终 429 相加。</p><div id="dash429" class="dash-metrics"></div></section><section><h3>重试、异常与延迟</h3><div id="dashRetry" class="dash-metrics"></div><div id="dashLatency" class="dash-latency"></div></section></div></details>`;
  function metric(key, summary) {
    return `<button type="button" class="dash-metric${!summary[key]?' dash-zero':''}" data-dash-metric="${key}" ${countsOnly.has(key)?'disabled':''} aria-pressed="${window.auditUnified.currentCategory()===key}"><span>${labels[key]}</span><strong>${number(summary[key])}</strong>${countsOnly.has(key)?'<small>次数，非请求数</small>':''}</button>`;
  }
  function showMinute(point) {
    $('dashMinuteSummary').innerHTML = `<strong>${time(point.minute)}</strong>` + ['requests','failed'].map(k=>`<button type="button" data-point="${esc(point.minute)}" data-kind="${k}">${labels[k]} <b>${number(point[k])}</b></button>`).join('');
  }
  function render(data) {
    snapshot = data;
    const s=data.summary || {}, meta=data.meta || {};
    $('dashKpis').innerHTML=['failed','rateLimited','serverErrors','recovered'].map(k=>metric(k,s)).join('');
    $('dash429').innerHTML=['admission429','key429','pool429','cooldown429','upstream429','other429','upstream429Attempts'].map(k=>metric(k,s)).join('');
    $('dashRetry').innerHTML=['retried','retries','switched','switches','cancelled','streamErrors','timeouts'].map(k=>metric(k,s)).join('');
    $('dashLatency').innerHTML=['duration','firstOutput'].map((k,i)=>{const v=s[k]||{};return `<div><b>${i?'首输出延迟':'请求耗时'}</b><span>平均 ${ms(v.average)} · P95 ${ms(v.p95)}</span><small>有效样本 ${number(v.count)}${!v.count?' · 无样本':v.count<20?' · 样本不足，P95 仅供参考':''}</small></div>`;}).join('');
    const warnings=[];
    if(meta.historicalPartial) warnings.push('历史覆盖不完整，部分模型历史未收录');
    else if(meta.partial) warnings.push('记录未完整，当前统计可能偏低');
    if(meta.updating) warnings.push('数据更新中');
    if(meta.optionsLimited) warnings.push('筛选选项仅显示前 1,000 项');
    if(!s.requests) warnings.push('当前条件无已记录请求，未覆盖的入口流量不在统计内');
    $('dashNotice').textContent=warnings.join(' · '); $('dashNotice').hidden=!warnings.length;
    $('dashStatus').textContent=`${shortTime(data.since)} — ${shortTime(data.until)} · ${Intl.DateTimeFormat().resolvedOptions().timeZone} · 与汇总、明细使用同一快照`;
    const points=data.points || [];
    $('dashChart').style.setProperty('--dash-points', String(points.length));
    $('dashChart').innerHTML=['requests','failed'].map(key=>{
      const max=Math.max(1,...points.map(p=>Number(p[key])||0)), stride=Math.max(1,Math.ceil(points.length/(matchMedia('(max-width:600px)').matches?4:10)));
      return `<div class="dash-chart-row"><b>${labels[key]}<small>0–${number(max)}</small></b><div class="dash-bars" style="--dash-gap:${points.length>100?0:2}px">`+points.map((p,i)=>`<button type="button" data-dash-minute="${esc(p.minute)}" data-dash-category="${key}" title="${esc(shortTime(p.minute)+' · '+labels[key]+' '+number(p[key]))}" aria-label="${esc(shortTime(p.minute)+' · '+labels[key]+' '+number(p[key]))}" style="--bar:${Math.max(0,Math.min(100,(p[key]||0)/max*100))}%"><span class="dash-bar ${key==='failed'?'dash-bar-failed':''}"></span>${key==='failed'&&i%stride===0?`<small>${time(p.minute)}</small>`:''}</button>`).join('')+'</div></div>';
    }).join('');
    $('dashChart').scrollLeft = $('dashChart').scrollWidth - $('dashChart').clientWidth;
    $('dashMinuteSummary').replaceChildren();
    if(points.length) showMinute(points.reduce((best,p)=>!best||p.failed>=best.failed?p:best,null));
    root.setAttribute('aria-busy','false');
  }
  root.addEventListener('click', e=>{
    if(root.getAttribute('aria-busy') === 'true') return;
    const metric=e.target.closest('[data-dash-metric]'), bar=e.target.closest('[data-dash-minute]'), point=e.target.closest('[data-point]');
    if(metric&&!metric.disabled) window.auditUnified.category(metric.dataset.dashMetric);
    if(bar) window.auditUnified.minute(bar.dataset.dashMinute,bar.dataset.dashCategory);
    if(point) window.auditUnified.minute(point.dataset.point,point.dataset.kind);
  });
  $('dashChart').addEventListener('pointerover', e=>{const minute=e.target.closest('[data-dash-minute]')?.dataset.dashMinute, point=snapshot?.points?.find(p=>p.minute===minute); if(point) showMinute(point);});
  function cancel(){clearTimeout(timer);root.setAttribute('aria-busy','true');}
  function schedule(meta=latestMeta){
    clearTimeout(timer); latestMeta=meta;
    if(window.auditUnified.active()&&!window.auditUnified.paused()&&(meta.updating||$('dashAuto').checked)) timer=setTimeout(()=>window.auditUnified.refresh(),meta.updating?3000:60000);
  }
  $('dashAuto').onchange=()=>schedule(); $('dashRefresh').onclick=()=>window.auditUnified.refresh();
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearTimeout(timer);else if(window.auditUnified.active()&&($('dashAuto').checked||latestMeta.updating))window.auditUnified.refresh();});
  window.addEventListener('audit-view-change',()=>schedule());
  new MutationObserver(()=>schedule()).observe($('detailDrawer'),{attributes:true,attributeFilter:['aria-hidden']});
  window.auditDashboard={render,schedule,cancel};
  if(window.__auditDashboardData)render(window.__auditDashboardData);
})();
