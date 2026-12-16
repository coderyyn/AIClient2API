/* All-model dashboard. Admin-only, hash-only keys; every drill-down uses a frozen version. */
(() => {
  const root = document.getElementById('dashboardWorkspace');
  const $ = id => document.getElementById(id);
  const esc = escapeHtml;
  const labels = {requests:'请求数',success:'成功',failed:'未成功',rateLimited:'最终 429',admission429:'应用准入 429',key429:'Key 容量 429',pool429:'号池并发 429',cooldown429:'账号冷却 429',upstream429:'上游 429',other429:'其他 429',upstream429Attempts:'上游 429 尝试次数',retried:'重试请求',retries:'重试次数',recovered:'重试恢复',switched:'换号请求',switches:'换号次数',serverErrors:'服务错误 5xx',cancelled:'已取消',streamErrors:'流错误',timeouts:'超时'};
  const countsOnly = new Set(['retries','switches','upstream429Attempts']);
  const validKey = v => v === 'unknown' || /^sha256:[a-f0-9]{16}$/.test(v);
  const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  const ms = n => Number.isFinite(n) ? `${number(Math.round(n))} ms` : '未记录';
  const time = v => new Date(v).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
  let snapshot = null, generation = 0, controller, busy = false, queued = false, timer;
  let listGeneration = 0, listController, detailGeneration = 0, detailController, listOpen = false, listBusy = false;
  let offset = 0, total = 0, selectedMinute = '', category = '', keyLabels = new Map(), lastSignature = '', keyError = false;
  const initial = new URLSearchParams(window.__legacyDashboardSearch || '');
  let supported = false, lastSync = '';
  root.innerHTML = `
    <div class="dash-heading"><div><div class="dash-title"><h3>全模型趋势与异常</h3><span class="scope-badge">全部模型 · 审计日志</span></div><p>按请求完成时间统计，含非 GPT 模型，不含应用外拒绝。Key、模型与时间窗口和上方筛选共用，Provider 与终态仅作用于本区。</p></div><div class="dash-refresh"><label>Provider<select id="dashProvider"><option value="">全部 Provider</option></select></label><label>终态<select id="dashOutcome"><option value="">全部终态</option></select></label><label><input type="checkbox" id="dashAuto"> 每 60 秒刷新</label><button id="dashRefresh" class="btn btn-secondary" type="button">刷新</button></div></div>
    <div id="dashUnsupported" class="dash-notice" hidden>趋势与异常仅支持「20 分钟 / 最近 1 小时 / 最近 6 小时」三个窗口；选择其中之一即可查看，其余窗口只显示上方 GPT 汇总与下方明细。</div>
    <div hidden><select id="dashMinutes"><option value="20">20</option><option value="60">60</option><option value="360">360</option></select><input id="dashKeySearch" type="search"><select id="dashKey"><option value="">全部 Key</option></select><select id="dashModel"><option value="">全部模型</option></select></div>
    <div id="dashBody">
    <p id="dashStatus" role="status" class="dash-status"></p><div id="dashNotice" role="status" class="dash-notice" hidden></div>
    <section id="dashKpis" class="dash-kpis" aria-label="请求概览"></section>
    <section class="dash-card"><div class="dash-section-head"><h3>每分钟请求趋势</h3><span class="muted mini">点击柱条在下方查看该分钟的全模型明细 · 当前分钟仍在更新</span></div><div id="dashChart" class="dash-chart" aria-label="每分钟双排柱状图"></div><div id="dashMinuteSummary" class="dash-minute-summary"></div></section>
    <details class="dash-card dash-more"><summary>429 归因、重试与延迟明细</summary><div class="dash-columns"><section><h3>429 归因</h3><p class="muted mini">上游 429 尝试包括重试后成功的请求，不能与最终 429 相加。</p><div id="dash429" class="dash-metrics"></div></section><section><h3>重试、异常与延迟</h3><div id="dashRetry" class="dash-metrics"></div><div id="dashLatency" class="dash-latency"></div></section></div></details>
    </div>
    <section id="dashList" class="dash-card" hidden aria-label="全模型异常明细"><div class="dash-section-head"><h3 id="dashListTitle" tabindex="-1">请求明细</h3><button id="dashCloseList" class="btn btn-secondary" type="button">← 返回 GPT 明细</button></div><p id="dashDetailStatus" role="status"></p><div class="dash-table-wrap"><table class="dash-table"><thead><tr><th>时间 / 请求</th><th>模型 / 最终 Provider</th><th>业务 Key</th><th>终态 / HTTP</th><th>重试 / 换号</th><th>耗时 / 首输出</th></tr></thead><tbody id="dashRows"></tbody></table></div><div class="dash-pager"><span id="dashPageInfo"></span><button id="dashPrev" class="btn btn-secondary" type="button">上一页</button><button id="dashNext" class="btn btn-secondary" type="button">下一页</button></div></section>`;
  document.getElementById('auditListSlot')?.append($('dashList'));
  function fillOptions(id, values, all, selected = $(id).value) {
    const select = $(id), search = $('dashKeySearch').value.toLowerCase();
    const items = [...new Set(values.filter(v => typeof v === 'string' && (id !== 'dashKey' || validKey(v))))];
    if (selected && !items.includes(selected)) items.push(selected);
    select.replaceChildren(new Option(all,''));
    for (const value of items) {
      const label = value === 'unknown' ? '未知' : id === 'dashKey' ? keyLabels.get(value) || value : value;
      if (id === 'dashKey' && search && value !== selected && !`${label} ${value}`.toLowerCase().includes(search)) continue;
      select.add(new Option(label,value));
    }
    select.value = selected;
  }
  function updateOptions() {
    const options = snapshot?.options || {};
    fillOptions('dashKey',[...(options.keys || []), ...keyLabels.keys()],'全部 Key');
    fillOptions('dashModel',options.models || [],'全部模型');
    fillOptions('dashProvider',options.providers || [],'全部 Provider');
    fillOptions('dashOutcome',options.outcomes || [],'全部终态');
  }
  for (const [name,id] of [['keyHash','dashKey'],['model','dashModel'],['provider','dashProvider'],['outcome','dashOutcome']]) {
    const value = initial.get(name);
    if (value && (/^(?:maki_|sk-|Bearer )/i.test(value.trim()) || value.length>256)) continue;
    if (value && (name !== 'keyHash' || validKey(value))) $(id).add(new Option(value==='unknown'?'未知':value,value,true,true));
  }
  if (['20','60','360'].includes(initial.get('minutes'))) $('dashMinutes').value = initial.get('minutes');
  function params() {
    const p = new URLSearchParams({minutes:$('dashMinutes').value});
    for (const [name,id] of [['keyHash','dashKey'],['model','dashModel'],['provider','dashProvider'],['outcome','dashOutcome']]) if ($(id).value) p.set(name,$(id).value);
    return p;
  }
  const active = () => supported && !root.closest('[hidden]') && !document.hidden && !!localStorage.getItem('authToken');
  const paused = () => !active() || listOpen || !!document.querySelector('.drawer.open');
  function schedule() {
    clearTimeout(timer);
    if (!paused() && (snapshot?.meta?.updating || $('dashAuto').checked)) timer=setTimeout(()=>refresh(),snapshot?.meta?.updating?3000:60000);
  }
  function metric(key, summary, note = '') {
    const value = key === 'success' ? (summary.requests ? (100*summary.success/summary.requests).toFixed(2)+'%' : '—') : number(summary[key]);
    const zero=key!=='success'&&key!=='requests'&&!countsOnly.has(key)&&!Number(summary[key]);
    return `<button type="button" class="dash-metric${zero?' dash-zero':''}" data-dash-metric="${key}" ${countsOnly.has(key)?'disabled':''} aria-pressed="${category===key && listOpen}"><span>${key==='success'?'最终成功率':labels[key]}</span><strong>${value}</strong>${note ? `<small>${esc(note)}</small>` : ''}${countsOnly.has(key)?'<small>次数，非请求数</small>':''}</button>`;
  }
  function render() {
    const s=snapshot.summary||{}, meta=snapshot.meta||{};
    updateOptions();
    const elapsed = (Date.parse(snapshot.until)-Date.parse(snapshot.since))/60000;
    const notes = {
      requests:elapsed > 0 ? (s.requests/elapsed).toFixed(1)+' RPM' : '',
      success:number(s.success)+' 次成功',
      failed:'含取消 '+number(s.cancelled)+' 次',
      rateLimited:'号池并发 '+number(s.pool429)+' 次',
      serverErrors:'含内部 503 / 504',
      recovered:s.retried ? '恢复率 '+(100*s.recovered/s.retried).toFixed(1)+'%' : '无已记录重试'
    };
    $('dashKpis').innerHTML=Object.keys(notes).map(k=>metric(k,s,notes[k])).join('');
    $('dash429').innerHTML=['admission429','key429','pool429','cooldown429','upstream429','other429','upstream429Attempts'].map(k=>metric(k,s)).join('');
    $('dashRetry').innerHTML=['retried','retries','switched','switches','cancelled','streamErrors','timeouts'].map(k=>metric(k,s)).join('');
    $('dashLatency').innerHTML=['duration','firstOutput'].map((k,i)=>{const v=s[k]||{};return `<div><b>${i?'首输出延迟':'请求耗时'}</b><span>平均 ${ms(v.average)} · P95 ${ms(v.p95)}</span><small>有效样本 ${number(v.count)}${!v.count?' · 无样本':v.count<20?' · 样本不足，P95 仅供参考':''}</small></div>`;}).join('');
    const warnings=[];
    if(keyError)warnings.push('业务 Key 名称读取失败，仍可按哈希选择');
    if(meta.partial)warnings.push('记录未完整，当前统计可能偏低');
    if(meta.optionsLimited)warnings.push('筛选选项仅显示前 1,000 项');
    if(meta.pendingLine)warnings.push('部分日志仍在写入');
    if(meta.updating)warnings.push('正在分批读取记录，每 3 秒更新');
    if(meta.stale)warnings.push('数据陈旧，写入繁忙时暂停更新');
    for(const [k,label] of Object.entries({skippedLines:'跳过行',evicted:'已淘汰记录',captureFailures:'采集失败',lossCount:'进程累计丢失'}))if(meta[k])warnings.push(`${label} ${number(meta[k])}`);
    if(meta.backlogBytes)warnings.push('待读取约 '+(meta.backlogBytes/1048576).toFixed(1)+' MB');
    if(!s.requests)warnings.push('当前条件无已记录请求，未覆盖的入口流量不在统计内');
    $('dashNotice').textContent=warnings.join(' · ');$('dashNotice').hidden=!warnings.length;
    $('dashStatus').textContent=`${shortTime(snapshot.since)} — ${shortTime(snapshot.until)} · ${Intl.DateTimeFormat().resolvedOptions().timeZone} · ${meta.timestampFallbacks ? number(meta.timestampFallbacks)+' 条使用审计时间' : '按完成时间'}${listOpen?' · 查看明细，自动刷新已暂停':''}`;
    const points=snapshot.points||[];
    $('dashChart').innerHTML = ['requests','failed'].map(key => {
      const max = Math.max(1,...points.map(p=>Number(p[key]) || 0));
      const stride = Math.max(1,Math.ceil(points.length / (matchMedia('(max-width: 600px)').matches ? 4 : 10)));
      const bars = points.map((point,i) => {
        const text = esc(shortTime(point.minute)+' · '+labels[key]+' '+number(point[key]));
        const height = Math.max(0,Math.min(100,(point[key]||0)/max*100));
        return `<button type="button" data-dash-minute="${esc(point.minute)}" data-dash-category="${key}" aria-pressed="${selectedMinute===point.minute}" title="${text}" aria-label="${text}" style="--bar:${height}%"><span class="dash-bar ${key==='failed'?'dash-bar-failed':''}"></span>${key==='failed' && i%stride===0 ? `<small>${time(point.minute)}</small>`:''}</button>`;
      }).join('');
      return `<div class="dash-chart-row"><b>${labels[key]}<small>0–${number(max)}</small></b><div class="dash-bars" style="--dash-gap:${points.length>100?0:2}px;--points:${points.length}">${bars}</div></div>`;
    }).join('');
    const point = points.find(p=>p.minute===selectedMinute) || points.reduce((best,p)=>!best || p.failed>=best.failed ? p : best, null);
    if(point) showMinute(point);
  }
  function showMinute(point) {
    $('dashMinuteSummary').innerHTML = `<strong>${time(point.minute)}</strong>`+
      ['requests','failed','rateLimited','serverErrors','recovered'].map(k=>
        `<button type="button" data-point="${esc(point.minute)}" data-kind="${k}">${labels[k]} <b>${number(point[k])}</b></button>`).join('');
  }
  $('dashChart').addEventListener('pointerover', e => {
    const minute=e.target.closest('[data-dash-minute]')?.dataset.dashMinute;
    const point=minute && snapshot?.points.find(p=>p.minute===minute);
    if(point) showMinute(point);
  });
  $('dashMinuteSummary').onclick=e=>{
    const target=e.target.closest('[data-point]');
    if(target) openList(target.dataset.point,target.dataset.kind);
  };
  function closeList() {
    listOpen=false;listGeneration++;detailGeneration++;listController?.abort();detailController?.abort();$('dashList').hidden=true;category='';selectedMinute='';
    window.dispatchEvent(new CustomEvent('dash-list-state',{detail:{open:false}}));
    if(snapshot&&!busy)render();schedule();
  }
  async function refresh(changed=false) {
    if(!active())return;
    clearTimeout(timer);
    const p=params(),signature=p.toString();
    if(busy && signature===lastSignature && !changed){queued=true;return;}
    controller?.abort(); const own=++generation; controller=new AbortController();lastSignature=signature;busy=true;queued=false;
    if(changed) {
      snapshot=null;
      for(const id of ['dashKpis','dash429','dashRetry','dashLatency','dashChart','dashMinuteSummary','dashNotice']) $(id).replaceChildren();
      $('dashNotice').hidden=true;
    }
    closeList();root.setAttribute('aria-busy','true');$('dashStatus').textContent='正在读取审计记录…';
    try {
      const result=await fetchJson(`/api/request-audit/dashboard?${p}`,{signal:controller.signal,cache:'no-store'});
      if(own!==generation||!active())return;
      snapshot=result.data;render();
    } catch(e){if(own===generation&&e.name!=='AbortError')$('dashStatus').textContent=`看板读取失败：${e.message}。${snapshot?'当前显示上次快照，请稍后刷新。':'请刷新重试。'}`;}
    finally{if(own===generation){busy=false;root.setAttribute('aria-busy','false');if(queued){queued=false;refresh();}else schedule();}}
  }
  async function loadList(nextOffset=0) {
    if(!snapshot||busy)return;
    listController?.abort();detailController?.abort();detailGeneration++;const own=++listGeneration,version=snapshot.version;
    listController=new AbortController();listBusy=true;clearTimeout(timer);$('dashPrev').disabled=$('dashNext').disabled=true;
    $('dashPageInfo').textContent='';$('dashDetailStatus').textContent='正在读取快照明细…';$('dashRows').replaceChildren();
    const p=new URLSearchParams({version,offset:String(nextOffset),limit:'50'});if(selectedMinute)p.set('minute',selectedMinute);if(category)p.set('category',category);
    try{
      const result=await fetchJson(`/api/request-audit/dashboard/requests?${p}`,{signal:listController.signal,cache:'no-store'});
      if(own!==listGeneration||version!==snapshot?.version||!active())return;
      offset=nextOffset;total=result.data.total;
      $('dashRows').innerHTML=(result.data.requests||[]).map(r=>`<tr tabindex="0" role="button" data-dash-id="${esc(r.id)}" aria-label="查看请求 ${esc(r.requestId||r.id)}"><td>${esc(shortTime(r.at))}<small>${esc(r.requestId||'无请求 ID')}</small></td><td>${esc(r.model||'未知')}<small>${esc(r.provider==='unknown'?'未知':r.provider||'未知')}</small></td><td>${esc(keyLabels.get(r.keyHash)|| (validKey(r.keyHash)?r.keyHash==='unknown'?'未知':r.keyHash:'未知'))}</td><td>${esc(r.outcome||'未知')} · ${esc(r.httpStatus??'未知')}<small>${esc([labels[r.reason] || r.reason,r.errorClass].filter(Boolean).join(' · '))}</small></td><td>${number(r.retries)} / ${number(r.switches)}</td><td>${ms(r.durationMs)}<small>${ms(r.firstOutputMs)}</small></td></tr>`).join('');
      $('dashDetailStatus').textContent=total?'同一快照 · 点击请求查看原有详情':'此筛选没有请求';
      $('dashPageInfo').textContent=`第 ${Math.floor(offset/50)+1} 页 · 共 ${number(total)} 请求`;
    }catch(e){if(own===listGeneration&&e.name!=='AbortError'){$('dashDetailStatus').textContent=e.status===409?'快照已过期，请刷新看板后重新选择明细。':`明细读取失败：${e.message}，可重新点击指标重试。`;total=0;}}
    finally{if(own===listGeneration){listBusy=false;$('dashPrev').disabled=offset===0||total===0;$('dashNext').disabled=offset+50>=total;}}
  }
  function openList(minute,metricName) {
    if(!snapshot||busy||countsOnly.has(metricName))return;
    selectedMinute=minute;category=metricName;offset=0;listOpen=true;$('dashList').hidden=false;
    window.dispatchEvent(new CustomEvent('dash-list-state',{detail:{open:true}}));
    $('dashListTitle').textContent=`${minute?shortTime(minute):'整个窗口'} · ${labels[category]||'全部请求'}`;
    render();loadList();$('dashListTitle').focus({preventScroll:true});$('dashList').scrollIntoView({block:'nearest'});
  }
  root.addEventListener('click',e=>{const metric=e.target.closest('[data-dash-metric]'),bar=e.target.closest('[data-dash-minute]');if(metric)openList('',metric.dataset.dashMetric);if(bar)openList(bar.dataset.dashMinute,bar.dataset.dashCategory);});
  async function openDetail(row) {
    if(!row||listBusy||busy)return;
    detailController?.abort();detailController=new AbortController();const own=++detailGeneration,version=snapshot.version;
    $('dashDetailStatus').textContent='正在读取请求详情…';
    try{
      const result=await fetchJson(`/api/request-audit/dashboard/detail?${new URLSearchParams({version,id:row.dataset.dashId})}`,{signal:detailController.signal,cache:'no-store'});
      if(own!==detailGeneration||!active()||version!==snapshot?.version)return;
      openRequestDetail(result.data.request,row);
      // Snapshot drill-down must not mutate the legacy query through drawer shortcuts.
      $('detailDrawerContent').querySelectorAll('[data-filter],[data-reset],[data-expand]').forEach(b=>b.remove());
      $('dashDetailStatus').textContent='同一快照 · 点击请求查看原有详情';
    }catch(e){if(own===detailGeneration&&e.name!=='AbortError')$('dashDetailStatus').textContent=e.status===409?'快照已过期，请刷新看板。':`详情读取失败：${e.message}`;}
  }
  $('dashRows').addEventListener('click',e=>openDetail(e.target.closest('[data-dash-id]')));
  $('dashRows').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openDetail(e.target.closest('[data-dash-id]'));}});
  $('dashPrev').onclick=()=>loadList(Math.max(0,offset-50));$('dashNext').onclick=()=>loadList(offset+50);$('dashCloseList').onclick=closeList;
  $('dashRefresh').onclick=()=>refresh();$('dashAuto').onchange=schedule;
  for(const id of ['dashProvider','dashOutcome'])$(id).onchange=()=>refresh(true);
  $('dashKeySearch').oninput=updateOptions;
  function leave(){clearTimeout(timer);generation++;controller?.abort();listGeneration++;listController?.abort();detailGeneration++;detailController?.abort();busy=false;queued=false;root.setAttribute('aria-busy','false');}
  // The host re-syncs filters (and so refreshes) when the audit view returns; here we only stop work while hidden.
  window.addEventListener('audit-view-change',()=>{if(!active())leave();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)leave();else if(active()){ensureKeys();if(listOpen)loadList(offset);else if(!snapshot||$('dashAuto').checked||snapshot.meta?.updating)refresh();else schedule();}});
  new MutationObserver(schedule).observe($('detailDrawer'),{attributes:true,attributeFilter:['aria-hidden']});
  async function loadKeys(){
    try{const result=await fetchJson('/api/potluck/key-options');for(const k of result.data?.keys||[])if(validKey(k.keyRef))keyLabels.set(k.keyRef,[k.name,k.maskedKey,k.keyRef].filter(Boolean).join(' · '));updateOptions();}
    catch{keyError=true;if(active()){if(snapshot)render();else{$('dashNotice').hidden=false;$('dashNotice').textContent='业务 Key 名称读取失败，仍可按哈希选择。';}}}
  }
  let keysLoaded=false;
  const ensureKeys=()=>{if(!keysLoaded&&active()){keysLoaded=true;loadKeys();}};
  window.addEventListener('audit-view-change',ensureKeys);
  // Key / model / window are owned by the host's shared filter bar.
  const hostValue=v=>typeof v==='string'&&v.length<=256&&!/[\x00-\x1f]/.test(v)&&!/^(?:maki_|sk-|Bearer )/i.test(v.trim())?v.trim():'';
  function setSelect(id,value,label){
    const select=$(id);
    if(!value){select.value='';return;}
    if(![...select.options].some(o=>o.value===value))select.add(new Option(label||value,value));
    select.value=value;
  }
  function sync({minutes,keyHash,model}={}) {
    supported=['20','60','360'].includes(String(minutes));
    $('dashUnsupported').hidden=supported;$('dashBody').hidden=!supported;
    if(!supported){closeList();leave();snapshot=null;lastSync='';return;}
    const key=validKey(keyHash)?keyHash:'';
    $('dashMinutes').value=String(minutes);
    setSelect('dashKey',key,key==='unknown'?'未知':keyLabels.get(key));
    setSelect('dashModel',hostValue(model));
    const signature=params().toString(),changed=signature!==lastSync;
    lastSync=signature;
    ensureKeys();
    if(changed||!snapshot)refresh(true);
    else if(!listOpen)refresh();
  }
  window.auditDashboard={sync,closeList};
  if(window.__dashSyncArgs)sync(window.__dashSyncArgs);
})();
