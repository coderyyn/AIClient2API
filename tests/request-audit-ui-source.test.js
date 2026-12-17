import { readFileSync } from 'fs';

describe('request audit workspace source', () => {
  const html = readFileSync('static/request-audit.html', 'utf8');

  test('date input conversion preserves empty and invalid data without display labels', () => {
    const source = html.slice(html.indexOf('    const localDatetimeToIso ='), html.indexOf('    const setDefaultTimeRange ='));
    const convert = new Function(`${source}; return localDatetimeToIso;`)();
    expect(convert('')).toBe('');
    expect(convert(null)).toBe('');
    expect(convert('invalid-date')).toBe('invalid-date');
    expect(convert('2026-09-23T08:00:02Z')).toBe('2026-09-23T08:00:02.000Z');
  });

  test('uses the Potluck design system and compact admin workspace layout', () => {
    expect(html).toContain('href="app/base.css"');
    expect(html).toContain('class="audit-navbar"');
    expect(html).toContain('class="workspace"');
    expect(html).toContain('class="stats-grid"');
    expect(html).toContain('id="themeToggle"');
    expect(html).toContain('id="advancedFilters"');
    expect(html).toContain('无需开启原始请求采集');
    expect(html).toContain('最近 20 分钟 · 全部 Key');
    expect(html).toContain('value="100"');
  });

  test('keeps filters compact and moves request details into an accessible drawer', () => {
    for (const id of ['keySelect', 'modelFilter', 'outcome', 'since', 'until', 'clientIp', 'requestPath', 'credential', 'providerFilter', 'modelMismatch']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('class="request-table"');
    expect(html).toContain('Provider / 账号');
    expect(html).toContain('id="detailDrawer"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('function openRequestDetail');
    expect(html).toContain('上游调用时间线');
    expect(html).toContain('失败详情');
    expect(html).toContain('上游失败 ${escapeHtml(upstreamStatus)}');
    expect(html).toContain('缓存命中诊断');
    expect(html).not.toContain('旧记录没有 attempt 明细');
    expect(html).toContain('上游错误原文');
    expect(html).toContain('attempt.errorMessage');
    // [turn-state-disabled 2026-09-23] expect(html).toContain('Turn-State');
    expect(html).toContain('路由、计费与安全元数据');
    expect(html).not.toContain('colspan="13"');
  });

  test('uses real session status and hash-bound selection in the themed capture workspace', () => {
    for (const text of ['id="captureWorkspace"', 'id="toolsDrawer"', '/api/request-audit/capture-session',
      'id="captureSearch"', 'data-add-hash', 'name="duration"', '原文保留期', '按相同设置新建',
      '旧版未采集', 'data-body-tab', 'fa-shield-halved', 'var(--primary-10)', "'#capture'"]) {
      expect(html).toContain(text);
    }
    for (const stale of ['rawCaptureKeyInput', 'maxFiles: 100', 'ttlMinutes', '高风险操作与日常审计隔离']) {
      expect(html).not.toContain(stale);
    }
  });

  test('authenticates every audit request, auto-loads, and supports responsive keyboard interaction', () => {
    expect(html).toContain('const { auth = true');
    expect(html).toContain("localStorage.getItem('authToken')");
    expect(html).toContain('response.status === 401');
    expect(html).toContain('/login.html?returnUrl=');
    expect(html).toContain('loadKeyOptions();');
    expect(html).toContain('/api/potluck/key-options');
    expect(html).toContain('syncFilterUrl(params)');
    expect(html).toContain('data-lazy-body');
    expect(html).toContain('65536');
    expect(html).toContain('node.inert = true');
    expect(html).toContain("setAttribute('aria-pressed', String(theme === 'dark'))");
    expect(html).toContain("event.key === 'Escape'");
    expect(html).toContain("event.key === 'Tab'");
    expect(html).toContain('@media (max-width: 860px)');
    expect(html).toContain('@media (prefers-reduced-motion: reduce)');
    expect(html).toContain('mobile-request-list');
  });

  test('renders complete-window source metadata and existing audit evidence', () => {
    expect(html).toContain('/api/request-audit/summary');
    expect(html).toContain('/api/request-audit/requests');
    expect(html).toContain('SQLite 完整汇总');
    expect(html).toContain('历史覆盖不完整');
    expect(html).not.toContain("meta.complete ? '' : '降级汇总");
    expect(html).toContain('outcomeCounts');
    expect(html).toContain('cacheHitRatio');
    expect(html).toContain('averageLatency');
    expect(html).not.toContain('class="insights-grid"');
    expect(html).not.toContain('id="cacheGauge"');
    expect(html).not.toContain('id="contextStack"');
    expect(html).toContain('输入（含缓存）');
    expect(html).toContain('model-chain-compact');
    expect(html).toContain('toFixed(seconds < 100 ? 1 : 0)');
    expect(html).toContain('clientFirstOutputMs');
    expect(html).toContain('costDisplay');
    expect(html).toContain('modelEvidence');
  });
});


describe('request audit executable rendering regressions', () => {
  const html = readFileSync('static/request-audit.html', 'utf8');
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const outcomeSource = html.slice(html.indexOf('    function outcomePill('), html.indexOf('    function modelEvidence('));
  const outcomePill = new Function('escapeHtml', `${outcomeSource}; return outcomePill;`)(escapeHtml);

  test.each([
    [429, '429·边缘准入'],
    [403, '403·准入租约缺失或无效'],
    [503, '503·准入协调服务不可用'],
    [null, '未记录·边缘准入拒绝']
  ])('renders actual admission HTTP status %s', (httpStatus, label) => {
    const rendered = outcomePill({status:{outcome:'admission_rejected', httpStatus}});
    expect(rendered).toContain(`>${label}</span>`);
    if (httpStatus !== 429) expect(rendered).not.toContain('429');
  });

  test('missing duration and other basic metrics are unrecorded while zero is preserved', () => {
    const helpers = html.slice(html.indexOf('    const fmt ='), html.indexOf('    const pad2 ='));
    const {formatDuration, fmt, fmtTokensM, fmtPct, fmtUsd, costDisplay} = new Function(`${helpers}; return {formatDuration, fmt, fmtTokensM, fmtPct, fmtUsd, costDisplay};`)();
    for (const value of [null, undefined, '', NaN, -1]) expect(formatDuration(value)).toBe('未记录');
    expect(formatDuration(0)).toBe('0ms');
    for (const formatter of [fmt, fmtTokensM, fmtPct, fmtUsd]) expect(formatter(undefined)).toBe('未记录');
    expect(costDisplay(undefined).main).toBe('未记录');
  });

  test('offers only bounded shortcuts and today, preserving manual time fields', () => {
    expect([...html.slice(html.indexOf('id="timeHelp"'), html.indexOf('id="advancedFilters"')).matchAll(/data-range-minutes="(\d+)"/g)].map(m => Number(m[1]))).toEqual([20,60,360,1440]);
    expect(html).toContain('data-range-today="true"');
    expect(html).toContain('id="since"');
    expect(html).toContain('id="until"');
  });

  // Execute the actual lazy-render functions with text-node append semantics.
  function renderBody(value) {
    const chunks = [];
    const button = {hidden:false};
    const node = {querySelector: selector => selector === 'pre' ? {append: text => chunks.push(text)} : button};
    const document = {querySelector: () => node, createTextNode: text => text};
    const source = html.slice(html.indexOf('    const lazyBodies ='), html.indexOf("    cap('detailDrawerContent').addEventListener('toggle'"));
    const api = new Function('document', `${source}; return {capBody, loadBody};`)(document);
    const markup = api.capBody(value);
    expect(markup).toContain('按字符分段');
    expect(markup).not.toContain('64KB');
    expect(chunks).toEqual([]);
    for (let i = 0; !button.hidden && i < 20; i++) api.loadBody('1');
    expect(button.hidden).toBe(true);
    for (const chunk of chunks) {
      expect(Array.from(chunk).length).toBeLessThanOrEqual(65536);
      expect(chunk.isWellFormed()).toBe(true);
    }
    return chunks;
  }

  test('expanded JSON retains two-space indentation', () => {
    const value = {array:[{text:'中😀'},true],empty:{}};
    expect(renderBody(value).join('')).toBe(JSON.stringify(value,null,2));
  });

  test('Chinese text spans character chunks without data loss', () => {
    const value = {text:'中'.repeat(140000)};
    const chunks = renderBody(value);
    expect(chunks.length).toBeGreaterThan(2);
    expect(JSON.parse(chunks.join(''))).toEqual(value);
  });

  test('emoji at JSON token and rendered chunk boundaries preserve surrogate pairs', () => {
    const value = {text:'a'.repeat(16383) + '😀' + 'a'.repeat(49141) + '😀' + '尾'.repeat(70000)};
    expect(JSON.parse(renderBody(value).join(''))).toEqual(value);
    const raw = 'a'.repeat(65535) + '😀' + '尾';
    const chunks = renderBody(raw);
    expect(chunks[0]).toBe('a'.repeat(65535) + '😀');
    expect(chunks.join('')).toBe(raw);
  });

  test('backslash escapes across token and rendered boundaries reassemble exactly', () => {
    for (const padding of [16383, 65522]) {
      const value = {text:'a'.repeat(padding) + String.fromCharCode(92) + 'n' + String.fromCharCode(0) + '中'.repeat(70000)};
      const chunks = renderBody(value);
      expect(JSON.parse(chunks.join(''))).toEqual(value);
      if (padding === 65522) {
        expect(chunks[0].endsWith(String.fromCharCode(92))).toBe(true);
        expect(chunks[1].startsWith(String.fromCharCode(92))).toBe(true);
      }
    }
  });
});


describe('unified request audit contract', () => {
  const html = readFileSync('static/request-audit.html', 'utf8');
  test('uses unified summary and snapshot list with shared filters', () => {
    expect(html).toContain("params.set('unified', '1')");
    expect(html).toContain("params.set('snapshot', auditSnapshot)");
    expect(html).toContain('data.dashboard');
    expect(html).toContain('minuteCategory');
    expect(html).not.toContain('GPT 请求汇总');
    expect(html).toContain('本页 ${fmt(requests?.length || 0)} 条');
  });
});
