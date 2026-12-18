// Shared by the audit summary and its snapshot-backed list. Search never changes the query.
function createAuditScope({labels, keyOptionLabel, retry, changed}) {
  const root = document.getElementById('auditScope');
  const tags = document.getElementById('scopeTags');
  const reset = document.getElementById('clearScope');
  const manual = document.getElementById('keyInput');
  const fields = {keyHash:'keys', provider:'providers', model:'models', outcome:'outcomes'};
  const names = Object.keys(fields);
  const selected = Object.fromEntries(names.map(name => [name, new Set()]));
  const buttons = new Map();
  const keyLabels = new Map();
  const openOrder = new Map();
  const compact = matchMedia('(max-width: 600px)');
  const navbar = document.querySelector('.audit-navbar');
  new ResizeObserver(() => {
    root.style.setProperty('--audit-nav-height', navbar.offsetHeight + 'px');
  }).observe(navbar);
  let dashboard = {}, open = '', keyError = false;
  const panel = document.createElement('div');
  panel.className = 'audit-options';
  panel.hidden = true;
  panel.innerHTML = `<input type="search" autocomplete="off" id="scopeSearch">
    <div class="scope-list" role="group"></div>
    <button type="button" class="scope-retry" hidden>业务 Key 读取失败，重试</button>
    <footer><button type="button">清除此项</button><span></span></footer>`;
  root.append(panel);
  const search = panel.querySelector('input');
  const list = panel.querySelector('.scope-list');
  const retryButton = panel.querySelector('.scope-retry');
  const clearButton = panel.querySelector('footer button');
  const limit = name => name === 'model' ? 5 : 100;
  const valid = (name, v) => typeof v === 'string' && v && v.length <= 256
    && !/[\x00-\x1f]/.test(v) && !/^(?:maki_|sk-|Bearer )/i.test(v.trim())
    && (name !== 'keyHash' || /^(?:unknown|sha256:[0-9a-f]{16})$/i.test(v));

  function label(name, value) {
    if (value === 'unknown') return ({keyHash:'未分配 Key',provider:'未分配',model:'未知模型',outcome:'未知终态'})[name];
    if (name === 'keyHash') return keyLabels.get(value) || '历史 Key · …' + value.slice(-8);
    if (name === 'outcome') return value === 'failed' ? '请求失败 (failed)' : Object.hasOwn(labels,value) ? labels[value] : value;
    return value;
  }

  function renderButton(name) {
    const {button} = buttons.get(name);
    const texts = [...selected[name]].map(v => label(name,v));
    const multiple = texts.length > 1;
    button.dataset.active = String(!!texts.length);
    button.dataset.multiple = String(multiple);
    button.querySelector('b').textContent = multiple && compact.matches ? '已选 ' + texts.length : texts[0] || '全部';
    const suffix = button.querySelector('small');
    suffix.hidden = !multiple || compact.matches;
    suffix.textContent = suffix.hidden ? '' : '等 ' + texts.length + ' 个';
    button.title = texts.join('、');
  }

  compact.addEventListener('change', () => {
    names.forEach(renderButton);
    position();
  });

  function render() {
    tags.replaceChildren();
    for (const [name, {title}] of buttons) {
      renderButton(name);
      for (const value of selected[name]) {
        const tag = document.createElement('button');
        tag.type = 'button';
        tag.title = title + ' · ' + label(name,value);
        tag.setAttribute('aria-label','移除' + tag.title);
        tag.textContent = tag.title + ' ×';
        tag.onclick = () => { selected[name].delete(value); commit(name); };
        tags.append(tag);
      }
    }
    reset.hidden = !tags.childElementCount;
    if (open) renderList();
  }

  function renderList() {
    const name = open, field = fields[name], picked = selected[name];
    const counts = dashboard.optionCounts?.[field];
    const count = v => Object.hasOwn(counts || {}, v) ? counts[v] : counts && !dashboard.meta?.optionsLimited ? 0 : null;
    const values = new Set([...picked, ...(dashboard.options?.[field] || [])]);
    if (name === 'keyHash') for (const hash of keyLabels.keys()) values.add(hash);
    if (name === 'provider' || name === 'keyHash') values.add('unknown');
    const term = search.value.trim().toLowerCase();
    // Keep ranks across searches and async count updates until this panel closes.
    const candidates = [...values].filter(v => valid(name,v));
    const incoming = candidates.filter(v => !openOrder.has(v));
    incoming.sort((a,b) => (count(b) ?? -1) - (count(a) ?? -1));
    for (const v of incoming) openOrder.set(v,openOrder.size);
    const matches = candidates.filter(v => (label(name,v)+' '+v).toLowerCase().includes(term));
    matches.sort((a,b) => openOrder.get(a) - openOrder.get(b));
    const focus = list.contains(document.activeElement) ? document.activeElement.value : null;
    const scroll = list.scrollTop;
    const fragment = document.createDocumentFragment();
    let focusTarget;
    for (const v of matches) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = v;
      box.checked = picked.has(v);
      box.disabled = !box.checked && picked.size >= limit(name);
      const text = document.createElement('span');
      text.textContent = label(name,v);
      const total = document.createElement('small');
      total.textContent = count(v)?.toLocaleString() ?? '—';
      row.append(box,text,total);
      fragment.append(row);
      if (focus === v) focusTarget = box;
    }
    if (!matches.length) fragment.append(term ? '没有匹配项' : '当前条件下暂无选项');
    list.replaceChildren(fragment);
    focusTarget?.focus({preventScroll:true});
    list.scrollTop = scroll;
    retryButton.hidden = name !== 'keyHash' || !keyError;
    clearButton.disabled = !picked.size && !(name === 'keyHash' && manual.value);
    panel.querySelector('footer span').textContent = picked.size >= limit(name) ? '已达上限 ' + limit(name) + ' 个'
      : '选中即生效 · 数量按其他条件统计' + (name === 'model' ? ' · 最多 5 个' : '');
    position();
  }

  function position() {
    if (!open) return;
    const r = buttons.get(open).button.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(r.left, innerWidth - panel.offsetWidth - 8)) + 'px';
    const above = innerHeight - r.bottom < 260 && r.top > innerHeight - r.bottom;
    panel.style.maxHeight = Math.max(130, (above ? r.top : innerHeight - r.bottom) - 16) + 'px';
    panel.style.top = (above ? r.top - panel.offsetHeight - 6 : r.bottom + 6) + 'px';
  }

  function close() {
    if (open) buttons.get(open).button.setAttribute('aria-expanded','false');
    openOrder.clear();
    panel.hidden = true;
    open = '';
  }

  function commit(name) {
    if (name === 'keyHash') manual.value = '';
    render();
    changed();
  }

  function clear() {
    close();
    for (const name of names) selected[name].clear();
    manual.value = '';
    render();
  }

  for (const button of root.querySelectorAll('[data-scope]')) {
    const name = button.dataset.scope, title = button.textContent;
    buttons.set(name,{button,title});
    button.append(document.createElement('b'),document.createElement('small'));
    button.setAttribute('aria-expanded','false');
    button.onclick = () => {
      const toggle = open === name;
      close();
      if (toggle) return;
      open = name;
      button.setAttribute('aria-expanded','true');
      panel.id = 'scope-' + name;
      search.value = '';
      search.placeholder = '搜索' + title + (name === 'keyHash' ? '名称、掩码或 Hash' : '');
      search.setAttribute('aria-label',search.placeholder);
      list.setAttribute('aria-label',title);
      panel.hidden = false;
      renderList();
      list.scrollTop = 0;
      search.focus({preventScroll:true});
    };
  }
  list.onchange = event => {
    const box = event.target, values = selected[open];
    if (box.checked) values.add(box.value);
    else values.delete(box.value);
    commit(open);
  };
  search.oninput = () => { renderList(); list.scrollTop = 0; };
  retryButton.onclick = retry;
  clearButton.onclick = () => { selected[open].clear(); commit(open); search.focus(); };
  reset.onclick = () => { clear(); changed(); };
  document.addEventListener('click', e => { if (!e.composedPath().includes(root)) close(); });
  document.addEventListener('keydown', e => {
    if (open && e.key === 'Escape') { e.preventDefault(); buttons.get(open).button.focus(); close(); }
  });
  document.addEventListener('focusin', e => { if (!root.contains(e.target)) close(); });
  window.addEventListener('resize',position);
  window.addEventListener('scroll',position,true);
  return {
    names, clear,
    keys(keys, error = false) {
      keyError = error;
      keyLabels.clear();
      for (const key of keys) {
        const hash = key.keyRef || key.audit?.keyHash;
        if (valid('keyHash',hash)) keyLabels.set(hash,keyOptionLabel(key));
      }
      render();
    },
    update(data) { dashboard = data; render(); },
    invalidateCounts() {
      dashboard = {options:dashboard.options};
      if (open) renderList();
    },
    append(params) {
      for (const name of names) for (const value of selected[name]) params.append(name,value);
    },
    replace(name,value) {
      selected[name].clear();
      if (valid(name,value)) selected[name].add(value);
      if (name === 'keyHash' && value) manual.value = '';
      render();
    },
    restore(params) {
      for (const name of names) for (const value of params.getAll(name)) {
        if (valid(name,value.trim())) selected[name].add(name === 'keyHash' ? value.trim().toLowerCase() : value.trim());
      }
      render();
    }
  };
}
