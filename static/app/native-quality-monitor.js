const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const when = value => Number.isFinite(value) ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '暂无证据';
const utcSlot = value => new Date(value).toISOString().slice(5, 16).replace('T', ' ');
const duration = value => Number.isFinite(value) ? value < 3600000 ? `${Math.floor(value / 60000)} 分钟` : `${(value / 3600000).toFixed(1)} 小时` : '未知';
const states = { normal: '归因正常', anomalous: '降智', pending: '待复核', recovered: '已恢复（曾异常）', unknown: '未知' };
const kinds = { matched: 'Sol 归因', mismatch: '降智', low_confidence: '待复核', invalid: '无效样本', capacity: '容量不足', error: '执行错误', missing: '缺测', cancelled: '已取消', identity_conflict: '身份冲突' };
const controllers = new WeakMap();
const retentionText = row => {
    if (!row.matured || row.retention == null) return '暂无成熟样本';
    if (row.unknown === row.matured) return '未知';
    const low = (row.retention * 100).toFixed(1);
    return row.unknown > 0 ? `${low}–${((row.retained + row.unknown) / row.matured * 100).toFixed(1)}%` : `${low}%`;
};
const recordsFor = identity => [...(identity.records || [])].sort((a, b) => a.window - b.window || a.at - b.at);
const observedAt = identity => Math.max(identity.history?.lastObservedAt ?? -Infinity, ...recordsFor(identity).map(r => r.at));

export function selectQualityIdentity(identities, currentGeneration) {
    const candidates = currentGeneration ? identities.filter(i => i.generation === currentGeneration) : identities;
    return [...candidates].sort((a, b) => observedAt(b) - observedAt(a) || (b.lastSeen || 0) - (a.lastSeen || 0)
        || (b.firstSeen || 0) - (a.firstSeen || 0) || String(a.segment).localeCompare(String(b.segment)))[0];
}

export function currentQualityIdentity(snapshot, uuid) {
    const current = snapshot?.currentBindings?.[uuid];
    if (!current?.generation || !current?.segment) return undefined;
    const matches = snapshot.identities.filter(item => item.uuids?.includes(uuid)
        && item.generation === current.generation && item.segment === current.segment);
    return matches.length === 1 ? matches[0] : undefined;
}

const legacyMismatch = result => result?.kind === 'mismatch' && /^native-sol-v[123]-/.test(result.policy);
const resultLabel = result => legacyMismatch(result) ? '偏离' : kinds[result?.kind];

export function qualityCardHtml(identity, { editable = true, uuid } = {}) {
    if (!identity) return '<p>质量指纹：未知 · 当前代际尚无观测</p>';
    const history = identity.history || {}, exposure = identity.exposure || {}, after = identity.afterBaselineExposure, records = recordsFor(identity);
    const annotation = history.annotation || {}, latest = history.lastObservation || records.at(-1);
    const attribution = history.lastAttribution || [...records].reverse().find(r => ['matched', 'mismatch'].includes(r.kind));
    const number = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未知';
    return `<details class="native-quality-details"><summary>质量指纹：${escape(latest?.kind === 'low_confidence' ? '待复核' : states[history.state] || '未知')}${annotation.label ? ` · ${escape(annotation.label)}` : ''}</summary>
        <p class="native-quality-continuous">有证据的连续正常时长 <strong>${escape(duration(history.continuousNormalMs))}</strong></p>
        <dl><dt>上次观测</dt><dd>${escape(when(latest?.at))} · ${escape(resultLabel(latest) || '未知')}</dd>
        <dt>检测阶段 / 原因</dt><dd>${escape(resultInfo(latest) || '记录未提供阶段或原因')}</dd>
        <dt>最近明确归因</dt><dd>${escape(attribution?.prediction || '未知')} · ${escape(when(attribution?.at))}</dd>
        <dt>最近缺口</dt><dd>${history.lastGap ? `${escape(when(history.lastGap.from))} 至 ${escape(when(history.lastGap.to))} · ${escape(kinds[history.lastGap.kind] || '缺测')}` : latest ? '已观测范围内未见缺口' : '未知 · 尚无观测'}</dd>
        <dt>恢复 / 复发</dt><dd>${number(history.recoveryCount)} / ${number(history.recurrences)} 次</dd></dl>
        <details class="native-quality-subdetails"><summary>基线与异常历程</summary><dl>
        <dt>正常基线建立</dt><dd>${escape(when(history.baselineAt))}</dd>
        <dt>首个异常候选</dt><dd>${escape(when(history.firstAnomalyAt))} · ${history.firstCandidateConfirmedAt == null ? '对应确认：未确认' : `对应确认：${escape(when(history.firstCandidateConfirmedAt))}`}</dd>
        <dt>首次确认异常</dt><dd>${escape(when(history.confirmedAt))}</dd>
        <dt>最近恢复</dt><dd>${escape(when(history.recoveredAt))}</dd></dl>
        <ul>${(history.episodes || []).slice(-4).reverse().map(e => `<li>${escape(when(e.candidateAt))} 候选 → ${escape(when(e.confirmedAt))} 确认（${escape(e.prediction)}）${e.recoveredAt == null ? '' : ` → ${escape(when(e.recoveredAt))} 恢复`}</li>`).join('') || '<li>暂无已确认的异常记录</li>'}</ul>
        <p>恢复不冲销历史保持失败；缺测后的正常不证明缺口内正常。</p></details>
        <details class="native-quality-subdetails"><summary>首个异常前业务观测 · 覆盖${exposure.coverage === 'known' ? '完整' : '未知'}</summary>
        <p>已收到 ${number(exposure.requests)} 次成功请求；输入 ${number(exposure.input)} / 输出 ${number(exposure.output)} / 缓存 ${number(exposure.cached)} token。</p>
        <p>${escape(when(exposure.from ?? identity.firstSeen))} 至 ${escape(when(exposure.cutoff))}。${exposure.coverage === 'known' ? '' : '覆盖未知，计数不是实际总量，零条事件也不代表零业务。'}${exposure.beforeBaselineUnknown !== false ? '基线建立前及未监测时段的质量未知。' : ''}</p></details>
        ${after ? '<details class="native-quality-subdetails"><summary>建立正常基线后至首次异常或现在</summary><p>'
            + escape(when(after.from)) + ' 至 ' + escape(when(after.cutoff)) + ' · 覆盖' + (after.coverage === 'known' ? '完整' : '未知')
            + '</p><p>已收到 ' + number(after.requests) + ' 次成功请求，输入 ' + number(after.input) + '、输出 ' + number(after.output)
            + '、缓存 ' + number(after.cached) + ' token。</p></details>' : ''}
        <details class="native-quality-subdetails"><summary>近期质量观测（UTC 窗口）</summary>
        <div class="native-quality-records" role="region" aria-label="近期质量观测" tabindex="0"><table><thead><tr><th>UTC 窗口</th><th>结果 / 归因模型</th><th>权重 / 分差</th></tr></thead><tbody>
        ${records.slice(-8).reverse().map(r => `<tr><td>${escape(utcSlot(r.window))}</td><td>${escape(resultLabel(r) || '未知')}<br>${escape(r.prediction || '—')}${resultInfo(r) ? `<br><small>${escape(resultInfo(r))}</small>` : ''}</td><td>${Number.isFinite(r.probability) && Number.isFinite(r.margin) ? `${escape(confidenceText(r.probability))} / ${(r.margin * 100).toFixed(1)}%` : '—'}</td></tr>`).join('') || '<tr><td colspan="3">暂无观测</td></tr>'}</tbody></table></div>
        <p>代际 ${escape(identity.generation)} · 分段 ${escape((identity.segment || '').slice(0, 12))} · 策略 ${escape(identity.policies?.join(' / ') || '历史未标明')}</p></details>
        ${editable ? `<form class="native-quality-annotation" data-quality-subject="${escape(identity.generation)}" data-quality-segment="${escape(identity.segment)}" data-quality-uuid="${escape(uuid || identity.uuids?.[0])}"><label>私有标签 <input name="label" maxlength="32" value="${escape(annotation.label || '')}"></label>
        <label>队列 <select name="cohort">${[['unassigned','未分组'],['normal-control','正常对照'],['excluded','排除正常基线'],['watch','单列观察']].map(([v,l]) => `<option value="${v}"${annotation.cohort === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label><input type="checkbox" name="priorFluctuation"${annotation.priorFluctuation ? ' checked' : ''}>曾波动</label><button type="submit" class="btn btn-sm">保存标签</button></form>` : '<p>历史只读；可在当前账号卡片编辑标签。</p>'}</details>`;
}

function qualityReportHtml(snapshot) {
    const rows = snapshot.retention || [];
    return `        <p>统计估计，非模型真值。缺测记为未知，恢复后仍保留历史异常。</p>
        ${snapshot.releaseUncertain ? '<p role="alert">上次检测尚未结束确认，已暂停新检测，请刷新查看。</p>' : ''}
        <div class="native-quality-retention" role="region" aria-label="成熟队列保持率" tabindex="0"><table><thead><tr><th>基线后</th><th>保持范围<br>覆盖率</th><th>保持 / 异常 / 未知</th><th>成熟分母</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td>${r.hours === 168 ? '7天' : `${r.hours}小时`}</td><td>${retentionText(r)}<br>${r.coverage == null ? '未知' : (r.coverage * 100).toFixed(1) + '%'}</td><td>${r.retained} / ${r.anomalous} / <strong>${r.unknown}</strong></td><td>${r.matured}</td></tr>`).join('') || '<tr><td colspan="4">尚无成熟队列</td></tr>'}</tbody></table></div>
        <p class="native-quality-definition">分母：全部历史策略中已到时限的正常基线账号分段，退出仍保留；同一账号不同策略分段分别计数。总体及队列汇总不代表当前策略单独保持率，请按策略分段查看。未知计入分母，显示可能保持范围；全未知不报零。</p>
        <details class="native-quality-details"><summary>历史与单列账号 · 只读</summary>
        ${(snapshot.identities || []).map(i => qualityCardHtml(i, { editable: false })).join('') || '<p>尚无本服务观测；不导入历史。</p>'}</details>
        <details class="native-quality-details"><summary>按策略分段与队列查看</summary><div class="native-quality-records" tabindex="0"><table><thead><tr><th>分段 / 队列</th><th>时限</th><th>保持 / 异常 / 未知</th></tr></thead><tbody>
        ${[...(snapshot.segments || []).map(s => ({ key: `${s.segment.slice(0, 12)} · ${s.policies?.join(' / ') || '历史未标明'}`, retention: s.retention })), ...(snapshot.cohorts || []).map(s => ({ key: ({ 'prior-fluctuation': '曾波动', watch: '单列观察', excluded: '排除对照', 'normal-control': '正常对照', unassigned: '未分组' }[s.cohort] || s.cohort), retention: s.retention }))]
            .flatMap(s => s.retention.map(r => `<tr><td>${escape(s.key)}</td><td>${r.hours === 168 ? '7天' : r.hours + '小时'}</td><td>${r.retained} / ${r.anomalous} / ${r.unknown}</td></tr>`)).join('') || '<tr><td colspan="3">暂无分段观测</td></tr>'}</tbody></table></div></details>
        <details class="native-quality-details"><summary>监测与统计口径</summary><p>每 3 小时自动检测。每号 3 题，每道失败题最多重试 3 次，已成功的题不重发。第一名置信度超过 60% 时，Sol 判为匹配，其他模型判为降智。60% 及以下待复核。自动检测单轮即可建立基线、确认降智或恢复。缺测、无效、低置信度打断连续性。</p>
        <p>保持按基线建立时点起算，只使用截止时点前已完成的样本；缺口保守未知。范围下界为保持数 / 分母，上界再计未知；覆盖率 =（保持 + 已确认异常）/ 分母。账号代际、可比策略、模型和校验库变化分段；Test-1/2 不进入正常对照。</p><p>归因权重不是身份真实性概率。无法确认当前账号及策略时显示未知，旧记录只在历史中展示。明细时间按本地时区显示，观测表窗口为 UTC。业务覆盖${snapshot.businessCoverage?.known ? '完整' : '未知'}；诊断不计业务量。每号总截止 300 秒，含验证、等槽与重试；每次传输最多 90 秒和 16 MiB，发题前每次最多等槽 60 秒，并受账号剩余时间限制；旧记录沿用当时策略。</p></details>
        ${snapshot.error ? '<p role="alert">监测执行异常，请查看脱敏状态。</p>' : ''}`;
}

const shortTime = value => Number.isFinite(value) ? new Date(value).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '暂无';
const fingerprint = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 10a9 9 0 0 1 17-3 M3 14c.2-8 6-11 12-9 6 2 6 8 5 13 M6 17c2-3-1-8 5-9 7-1 7 6 6 12 M9 20c2-3-1-9 3-9 4 0 1 7 3 11 M12 14v4"/></svg>';
const taskIdPattern = /^[a-f0-9-]{36}$/;
const taskStates = { running: '检测中', finished: '已结束', cancelled: '已取消', failed_unknown: '结果未知', abandoned_unknown: '结果未知' };
const skipReasons = { DISABLED: '账号已停用', AUTH_REQUIRED: '登录失效', QUOTA_EXHAUSTED: '额度已用完', COOLDOWN: '冷却中', UNHEALTHY: '账号暂不可用', ACCOUNT_UNAVAILABLE: '账号暂不可用', SOL_DISABLED: '检测模型不可用', INVALID_TARGET: '接口不符合检测条件', QUOTA_UNKNOWN: '额度未知', QUOTA_STALE: '额度数据已过期', IDENTITY_DRIFT: '账号身份已变化', IDENTITY_CONFLICT: '账号身份冲突' };
const resultReasons = { ...skipReasons, INSUFFICIENT_CONFIDENCE: '置信度未超过 60%', INVALID_SAMPLE: '无有效预测', SIDECAR_REQUIRED: '安全连接不可用', QUALITY_PROCESS_UNAVAILABLE: '检测进程不可用', QUALITY_GUARD_DENIED: '检测条件未满足', VERIFIED_PROXY_REQUIRED: '出口尚未验证', PROXY_GEO_UNVERIFIED: '出口位置未确认', PROXY_DRIFT: '出口已变化', CAPACITY_DRIFT: '可用容量已变化', CAPACITY_UNAVAILABLE: '可用容量不足', ACCOUNT_BUSY: '该账号检测尚未结束', ACCOUNT_DEADLINE: '账号总检测时间已到', CANCELLED: '检测已取消', INVALID_REQUEST: '检测请求无效', TIMEOUT: '检测超时', TRANSPORT_REJECTED: '检测请求被拒绝', TRANSPORT_ERROR: '网络连接失败', RESPONSE_TOO_LARGE: '响应超出大小限制', INCOMPLETE_WIRE: '响应不完整', INVALID_WIRE: '响应格式无效', INVALID_TERMINAL: '缺少有效结束结果', INVALID_OUTPUT: '检测输出无效', EMPTY_OUTPUT: '检测输出为空', POST_TERMINAL_EVENT: '响应结束状态异常', DUPLICATE_OUTPUTS: '跨题数列完全相同', COORDINATION_UNAVAILABLE: '检测协调服务不可用', PROVIDER_RPM_LIMIT_EXCEEDED: '账号请求频率已达上限' };
const resultStages = { not_sent: '未发送', dispatch_failed: '发送失败', invalid: '结果无效', complete: '已完成', unknown: '阶段未知' };
const diagnosticDetails = { NUMBER_EMPTY: '数列为空', NUMBER_FORMAT: '数列格式不符', NUMBER_RANGE: '整数超出 1–355', NUMBER_RANGE_LIMIT: '越界整数超过 1% 上限', NUMBER_RANGE_ADJACENT: '越界整数相邻', NUMBER_COUNT: '原始或有效数量偏差超过 10%', NUMBER_CONSTANT: '长数列全部相同', NUMBER_PERIODIC: '长数列完全重复短周期', OUTPUT_ENCODING: '输出含无效编码', WIRE_DELTA_MISMATCH: '流片段与终态文本不一致', WIRE_OUTPUT_SHAPE: '响应输出结构不符' };
const numberFormats = { plain: '纯数列', array: '扁平数组', fence: '数字代码围栏', fence_array: '围栏内数组' };
const diagnosticRows = result => (Array.isArray(result?.diagnostics) ? result.diagnostics : []).slice(0, 3)
    .filter(row => row && Number.isInteger(row.challengeIndex) && row.challengeIndex >= 1 && row.challengeIndex <= 3);
function questionInfo(row) {
    const ms = value => Number.isSafeInteger(value) && value >= 0 && value <= 86400000;
    const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 2097152;
    const retries = Number.isInteger(row.attempts) && row.attempts > 1 && row.attempts <= 4 ? row.attempts - 1 : 0;
    const previous = retries && Array.isArray(row.retryReasons) ? resultReasons[row.retryReasons[retries - 1]] : '';
    return {
        label: `第 ${row.challengeIndex} 题`,
        status: diagnosticDetails[row.detail] || resultReasons[row.reason] || resultStages[row.stage] || '未知',
        count: count(row.observedCount) && count(row.expectedCount)
            ? count(row.effectiveCount) && count(row.removedCount)
                ? `原始 ${row.observedCount} · 有效 ${row.effectiveCount}/${row.expectedCount} · 剔除 ${row.removedCount}`
                : `数量 ${row.observedCount}/${row.expectedCount} · 剔除未知` : '',
        times: [retries ? `重试 ${retries} 次` : '', previous ? `上次${previous}` : '',
            numberFormats[row.format], ms(row.elapsedMs) ? `总耗时 ${(row.elapsedMs / 1000).toFixed(1)} 秒` : '',
            ms(row.transportMs) ? `请求耗时 ${(row.transportMs / 1000).toFixed(1)} 秒` : ''].filter(Boolean).join(' · ')
    };
}
function resultCount(result) {
    return Number.isInteger(result?.dispatched) && Number.isInteger(result?.completed)
        ? `已发送 ${result.dispatched} 次 · 完成 ${result.completed}/3 题` : '';
}
function confidenceText(probability) {
    const percent = (probability * 100).toFixed(2);
    if (percent === '60.00' && probability !== .6) return probability > .6 ? '>60%' : '<60%';
    return percent + '%';
}
function rankingInfo(result) {
    if (!result?.top3?.length) return '';
    return '预测排名 ' + result.top3.map(({ model, probability }, i) =>
        `${i + 1}. ${model} ${confidenceText(probability)}`).join(' · ');
}
function resultInfo(result) {
    if (!result) return '';
    const details = diagnosticRows(result).map(questionInfo).map(v => [v.label, v.status, v.count, v.times].filter(Boolean).join(' · '));
    return [rankingInfo(result), resultStages[result.stage], resultReasons[result.reason], resultCount(result), ...details].filter(Boolean).join(' · ');
}
function jobRowHtml(row, name) {
    const result = row.result;
    const state = result ? row.status === 'skipped' ? '跳过' : resultLabel(result) || '结果未知'
        : row.status === 'running' ? '检测中' : '排队中';
    const diagnostics = diagnosticRows(result);
    const summary = diagnostics.length ? [rankingInfo(result), resultReasons[result?.reason], resultCount(result)].filter(Boolean).join(' · ') : resultInfo(result);
    // Keep names separate from per-question metadata on small screens.
    return `<div class="native-quality-job-row">
        <b>${escape(name)}</b><span>${escape(state)}</span>
        ${summary ? `<small>${escape(summary)}</small>` : ''}
        ${diagnostics.map(step => {
            const info = questionInfo(step);
            const metrics = value => value.split(' · ').map(item => `<i class="native-quality-metric">${escape(item)}</i>`).join(' · ');
            return `<div class="native-quality-step" data-ok="${step.stage === 'complete'}">
                <div>${escape(info.label)}</div><div><strong>${escape(info.status)}</strong>
                ${info.count ? `<div>${metrics(info.count)}</div>` : ''}
                ${info.times ? `<small>${metrics(info.times)}</small>` : ''}</div></div>`;
        }).join('')}
    </div>`;
}
let pendingTaskId = null;
const pointerKey = 'native-quality-manual-task';
function rememberedTask() {
    try { return pendingTaskId || sessionStorage.getItem(pointerKey); } catch { return pendingTaskId; }
}
function rememberTask(id) {
    pendingTaskId = id;
    try { if (id) sessionStorage.setItem(pointerKey, id); else sessionStorage.removeItem(pointerKey); } catch { /* The in-memory pointer still fences this page. */ }
}
export function compactQualityState(identity) {
    if (!identity) return { label: '未知', tone: 'muted' };
    const latest = identity.history?.lastObservation || recordsFor(identity).at(-1);
    if (!latest) return { label: '未测', tone: 'muted' };
    if (latest.kind === 'missing') return { label: '缺测', tone: 'muted' };
    if (['capacity', 'cancelled', 'identity_conflict'].includes(latest.kind)) return { label: resultLabel(latest), tone: 'muted' };
    if (['QUOTA_STALE', 'AUTH_REQUIRED', 'CREDENTIAL_UNAVAILABLE', 'IDENTITY_DRIFT', 'ACCOUNT_DEADLINE'].includes(latest.reason)) return { label: '未完成', tone: 'muted' };
    if (latest.kind === 'error') return { label: '失败', tone: 'bad' };
    if (latest.kind === 'invalid') return { label: '无效', tone: 'warn' };
    if (!['matched', 'mismatch'].includes(latest.kind)) return { label: '待复核', tone: 'warn' };
    // A single observation is not yet a pair: say what was seen instead of a vague "pending".
    if (identity.history?.state === 'pending') return latest.kind === 'matched'
        ? identity.history.baselineAt == null ? { label: '匹配·建基线中', tone: 'build' } : { label: '匹配', tone: 'good' }
        : { label: '偏离', tone: 'warn' };
    return ({ normal: { label: '匹配', tone: 'good' }, anomalous: { label: '降智', tone: 'bad' }, recovered: { label: '恢复', tone: 'good' } })[identity.history?.state] || { label: '待复核', tone: 'warn' };
}
const manualLabel = result => legacyMismatch(result) ? '手测·偏离' : manualLabels[result.kind];
const manualTone = kind => kind === 'matched' ? 'good' : kind === 'low_confidence' ? 'warn' : kind === 'mismatch' || kind === 'error' || kind === 'invalid' ? 'bad' : 'muted';
const manualLabels = { matched: '手测·匹配', mismatch: '手测·降智', error: '手测·失败', invalid: '手测·无效', low_confidence: '手测·待复核', missing: '手测·未完成', capacity: '手测·容量不足', cancelled: '手测·已取消', identity_conflict: '手测·身份冲突' };

function retentionLine(snapshot) {
    const matured = (snapshot.retention || []).filter(row => row.matured > 0);
    if (matured.length) return `${matured[0].hours === 168 ? '7天' : matured[0].hours + ' 小时'} ${retentionText(matured[0])}`;
    const baselines = (snapshot.identities || []).filter(item => item.history?.baselineAt != null).length;
    return baselines ? `${baselines} 个号已建基线，样本未满 24 小时` : '等待首次自动匹配建立基线';
}

// The dropdown under the Codex header's "指纹检测" button: summary first, then actions.
export function qualityPanelHtml(snapshot = {}, locked = false) {
    const disabled = snapshot.enabled !== true || snapshot.running || snapshot.available === false || locked;
    const counts = snapshot.latestAuto?.counts || {};
    const matched = counts.matched || 0, mismatch = counts.mismatch || 0;
    const failed = (counts.error || 0) + (counts.invalid || 0);
    const skipped = Number.isSafeInteger(snapshot.latestAuto?.skippedCount) ? snapshot.latestAuto.skippedCount : (counts.missing || 0) + (counts.capacity || 0) + (counts.cancelled || 0) + (counts.identity_conflict || 0);
    const auto = snapshot.available === false ? '状态未知' : snapshot.enabled ? `自动 · 每 3 小时 · 下次 ${shortTime(snapshot.nextAt)}` : '自动已暂停 · 每 3 小时';
    return `<div class="native-quality-menu-head">
        <small class="native-quality-auto-state${snapshot.enabled ? '' : ' is-paused'}">${escape(auto)}</small>
        <span class="native-quality-last" aria-label="上次自动检测"><small>上次 ${escape(shortTime(snapshot.latestAuto?.slot))}</small>${snapshot.latestAuto ? `<b class="quality-good">匹配 ${matched}</b><b class="quality-bad">降智 ${mismatch}</b><b class="quality-bad">失败 ${failed}</b><small>跳过 ${skipped}</small>${counts.low_confidence ? `<small>待复核 ${counts.low_confidence}</small>` : ''}` : '<small>暂无自动记录</small>'}</span>
        <small>保持率：${escape(retentionLine(snapshot))}</small></div>
        <button type="button" role="menuitem" class="native-quality-menu-item is-primary" data-quality-action="trigger"${disabled ? ' disabled' : ''}>选择账号检测</button>
        <button type="button" role="menuitem" class="native-quality-menu-item" data-quality-action="records">检测记录</button>
        <button type="button" role="menuitem" class="native-quality-menu-item" data-quality-action="trend">保持率趋势</button>
        <button type="button" role="menuitem" class="native-quality-menu-item is-quiet" data-quality-action="pause-confirm"${snapshot.enabled === true && !locked ? '' : ' disabled'}>暂停自动检测…</button>
        <template data-quality-report>${qualityReportHtml(snapshot)}</template>`;
}

// Header button: a count only when the last automatic round needs attention, or live progress.
export function qualityTriggerHtml(snapshot = {}, task = null, open = false) {
    const counts = snapshot.latestAuto?.counts || {};
    const mismatch = counts.mismatch || 0, failed = (counts.error || 0) + (counts.invalid || 0);
    let badge = '', label = '指纹检测';
    if (task?.status === 'running') {
        const done = task.accounts.filter(row => row.result).length;
        badge = `<span class="native-quality-count is-run">${done}/${task.accounts.length}</span>`;
        label = `指纹检测，手测进行中 ${done}/${task.accounts.length}`;
    } else if (snapshot.available === false || snapshot.releaseUncertain || snapshot.error) {
        badge = '<span class="native-quality-count is-bad">!</span>';
        label = '指纹检测，状态未知';
    } else if (mismatch + failed > 0) {
        badge = `<span class="native-quality-count">${mismatch + failed}</span>`;
        label = `指纹检测，上次降智 ${mismatch}、失败 ${failed}`;
    }
    return `<button type="button" class="native-quality-trigger" data-quality-action="menu" aria-haspopup="menu" aria-expanded="${open}" aria-label="${escape(label)}" title="${escape(label)}">${fingerprint}<span class="native-quality-trigger-label">指纹检测</span>${badge}<i class="fas fa-chevron-down" aria-hidden="true"></i></button>`;
}

// Selection happens on the cards themselves; this bar only summarises and confirms it.
export function qualitySelectionBarHtml(preview, selectedCount, displayedEligible, busy = false) {
    const perAccount = preview.requestsPerAccount ?? 3;
    const budget = perAccount === 12 ? '每号 3 题，失败题最多重试 3 次' : '每号最多 3 次请求';
    const offscreen = preview.eligible.length - displayedEligible;
    return `<div class="native-quality-bar-text"><strong>选择要检测的账号</strong>
        <small>已选 ${selectedCount} 个 · 最多 ${selectedCount * perAccount} 次请求 · ${budget}。灰色卡片暂不可测${offscreen > 0 ? `，另有 ${offscreen} 个可测账号不在本页` : ''}。手测使用订阅额度，结果单独记录，不影响自动保持率。</small></div>
        <div class="native-quality-bar-actions"><button type="button" class="native-quality-link" data-quality-action="select-all"${displayedEligible ? '' : ' disabled'}>全选可测（${displayedEligible}）</button>
        <button type="button" class="btn btn-sm" data-quality-action="cancel-select">取消</button>
        <button type="button" class="btn btn-sm native-quality-primary" data-quality-action="start"${selectedCount && !busy ? '' : ' disabled'}>开始检测</button></div>`;
}

export function qualityTaskBarHtml(job, busy = false, cancelSent = false) {
    const done = job.accounts.filter(row => row.result).length, total = job.accounts.length;
    const running = job.accounts.filter(row => !row.result && row.status === 'running').length, queued = total - done - running;
    if (job.status === 'running') return `<div class="native-quality-bar-text"><strong>手动检测中</strong>
        <span class="native-quality-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}"><span style="width:${total ? Math.round(done / total * 100) : 0}%"></span></span>
        <small>${done} / ${total} 个完成${running ? ` · 检测中 ${running}` : ''}${queued ? ` · 排队 ${queued}` : ''} · 最多 ${job.maxRequests} 次请求 · 业务请求优先</small></div>
        <div class="native-quality-bar-actions"><button type="button" class="native-quality-link" data-quality-action="progress">查看明细 ›</button>
        <button type="button" class="btn btn-sm" data-quality-action="cancel"${busy || cancelSent ? ' disabled' : ''}>${cancelSent ? '正在确认取消' : '取消剩余'}</button></div>`;
    const tally = new Map();
    for (const row of job.accounts) { const label = row.result ? (resultLabel(row.result) || '结果未知') : '未完成'; tally.set(label, (tally.get(label) || 0) + 1); }
    return `<div class="native-quality-bar-text"><strong>本次手测${escape(taskStates[job.status] || '状态未知')}</strong>
        <small>${[...tally].map(([label, count]) => `${escape(label)} ${count}`).join(' · ')}。结果单独记录，不计入自动保持率。</small></div>
        <div class="native-quality-bar-actions"><button type="button" class="native-quality-link" data-quality-action="progress">查看明细 ›</button>
        <button type="button" class="btn btn-sm" data-quality-action="dismiss">知道了</button></div>`;
}

// What the badges, bar and menu actually show. Exposure counters and generation time move on every
// request, so they are left out: a quiet poll only redraws when something visible changed.
export function qualityViewSignature(snapshot, task) {
    const { enabled, running, available, releaseUncertain, error, nextAt, latestAuto, manualActive, manualJobs, currentBindings, eligibility, discovery, retention } = snapshot || {};
    const identities = (snapshot?.identities || []).map(item => [item.id, item.uuids, item.generation, item.segment, item.history?.state, item.history?.lastObservation,
        item.history?.baselineAt, item.history?.annotation, item.records?.length, item.records?.at(-1)]);
    return JSON.stringify([enabled, running, available, releaseUncertain, error, nextAt, latestAuto, manualActive, manualJobs, snapshot?.retainedManual, snapshot?.retainedManualUnavailable, currentBindings, eligibility, discovery, retention, identities, task]);
}

export function currentQualityTaskRow(task, uuid, subject) {
    if (!subject?.generation || !subject?.segment) return undefined;
    return task?.accounts.find(row => row.uuid === uuid && row.generation === subject.generation && row.segment === subject.segment);
}

// A manual result only counts when it says something about the account (not "no capacity").
const conclusiveManual = ['matched', 'mismatch', 'low_confidence', 'error', 'invalid'];
const validConclusion = result => ['matched', 'mismatch', 'low_confidence'].includes(result?.kind)
    && (result.completed === undefined || result.completed === 3);
const automaticConclusion = identity => identity?.lastValidConclusion
    || (identity ? [...recordsFor(identity)].reverse().find(validConclusion)
        || (validConclusion(identity.history?.lastObservation) ? identity.history.lastObservation : null) : null);
const observationAt = identity => identity ? (identity.history?.lastObservation?.at ?? recordsFor(identity).at(-1)?.at ?? -Infinity) : -Infinity;

// Newest conclusive manual result for this exact account identity, from any recent manual job.
export function latestManualRow(snapshot, uuid, subject) {
    if (!subject?.generation || !subject?.segment) return undefined;
    let best, fallback;
    for (const job of [...(snapshot?.manualJobs || []), ...(snapshot?.retainedManual || [])]) {
        const row = job.accounts?.find(item => item.uuid === uuid && item.generation === subject.generation && item.segment === subject.segment
            && conclusiveManual.includes(item.result?.kind));
        const at = row ? row.at ?? job.startedAt ?? 0 : -Infinity;
        if (row && (!fallback || at > fallback.at)) fallback = { ...row, at, job };
        if (row && validConclusion(row.result) && (!best || at > best.at)) best = { ...row, at, job };
    }
    return best || fallback;
}

// One badge per card: a running/queued task first, then whichever of manual or automatic is newer.
export function qualityBadgeState({ latest, eligibleUnobserved = false, task = null, taskRow = null, manual = null }) {
    if (taskRow && !taskRow.result) {
        return task?.status === 'running'
            ? taskRow.status === 'running' ? { label: '检测中…', tone: 'run' } : { label: '排队中', tone: 'muted' }
            : { label: '手测·未完成', tone: 'muted' };
    }
    const conclusion = automaticConclusion(latest);
    const hasValid = conclusion || validConclusion(manual?.result);
    if (taskRow?.result && (validConclusion(taskRow.result) || !hasValid)) return { label: manualLabel(taskRow.result) || '手测·结果未知', tone: manualTone(taskRow.result.kind), source: 'manual', at: taskRow.at };
    if (manual && (validConclusion(manual.result) || !conclusion) && (!conclusion || manual.at >= conclusion.at)) return { label: manualLabel(manual.result) || '手测·结果未知', tone: manualTone(manual.result.kind), source: 'manual', at: manual.at };
    if (eligibleUnobserved) return { label: '未测', tone: 'muted' };
    if (conclusion) {
        if (identityLatestKind(latest) === conclusion.kind && observationAt(latest) === conclusion.at && latest.history?.state !== 'unknown') {
            return { ...compactQualityState(latest), source: 'auto', at: conclusion.at };
        }
        const state = conclusion.kind === 'matched' ? { label: '匹配', tone: 'good' }
            : conclusion.kind === 'mismatch' ? { label: resultLabel(conclusion), tone: legacyMismatch(conclusion) ? 'warn' : 'bad' } : { label: '待复核', tone: 'warn' };
        // Gaps remain explicit in history and the popover. They cannot replace
        // the most recent completed conclusion on the existing badge.
        return { ...state, source: 'auto', at: conclusion.at };
    }
    const auto = compactQualityState(latest);
    return Number.isFinite(observationAt(latest)) ? { ...auto, source: 'auto', at: observationAt(latest) } : auto;
}

function identityLatestKind(identity) {
    return identity?.history?.lastObservation?.kind || (identity ? recordsFor(identity).at(-1)?.kind : null);
}

function popoverHtml(state, identity, manual, other = '') {
    const latest = identity?.history?.lastObservation || (identity ? recordsFor(identity).at(-1) : null);
    const conclusion = automaticConclusion(identity);
    const source = state.source === 'manual' ? `手测 · ${when(state.at)}`
        : state.source === 'auto' ? `自动 · ${when(state.at)}` : latest ? `自动 · ${when(latest.at)}` : '尚无检测记录';
    const detail = manual ? manual.result ? resultInfo(manual.result) || resultLabel(manual.result) || '结果未知'
        : manual.job.status === 'running' ? manual.status === 'running' ? '检测中' : '排队中' : '手测未完成'
        : conclusion && state.at === conclusion.at ? [resultLabel(conclusion), resultInfo(conclusion),
            latest && latest.at !== conclusion.at ? `最近自动尝试 ${when(latest.at)}：${resultLabel(latest) || '未知'} · ${resultInfo(latest)}` : ''].filter(Boolean).join(' · ')
            : latest ? [resultLabel(latest), resultInfo(latest)].filter(Boolean).join(' · ') : '还没有检测结果。';
    const baseline = identity?.history?.baselineAt != null ? `正常基线已于 ${when(identity.history.baselineAt)} 建立。`
        : '首次自动匹配后建立正常基线。';
    return `<div class="native-quality-pop" role="dialog" aria-label="指纹检测结果">
        <div class="native-quality-pop-head"><strong class="quality-${state.tone}">${escape(state.label)}</strong><small>${escape(source)}</small>
        <button type="button" class="native-quality-pop-close" data-quality-action="close-pop" aria-label="关闭">×</button></div>
        <p>${escape(detail)}</p>${other ? `<p>${escape(other)}</p>` : ''}<p>${escape(baseline)}${manual ? '手测结果不改变自动保持率。' : ''}</p>
        <div class="native-quality-pop-actions"><button type="button" class="btn btn-sm native-quality-primary" data-quality-action="single">只测这个号</button>
        <button type="button" class="native-quality-link" data-quality-action="history">完整历史 ›</button></div></div>`;
}

export async function mountNativeQuality(container, getAuthHeaders, fetcher = fetch) {
    const codexGroup = () => container.querySelector('.codex-compact-group');
    let controller = controllers.get(container);
    if (controller && !controller.attached()) { controller.dispose(); controller = null; }
    // Fingerprint detection only exists for Codex accounts, so it lives in the Codex group.
    if (!codexGroup()) return;
    if (controller) return controller.refresh();
    const section = document.createElement('div');
    section.className = 'native-quality-host'; section.setAttribute('aria-label', '指纹检测');
    const trigger = document.createElement('span'), view = document.createElement('div'), dialog = document.createElement('dialog');
    view.className = 'native-quality-menu'; view.id = `native-quality-menu-${Math.random().toString(36).slice(2, 8)}`; view.hidden = true;
    dialog.className = 'native-quality-dialog'; dialog.setAttribute('aria-label', '检测详情');
    section.append(trigger, view, dialog);
    const strip = document.createElement('div');
    strip.className = 'native-quality-strip';
    strip.innerHTML = '<div class="native-quality-alerts"></div><div class="native-quality-bar" data-quality-bar hidden></div><span class="native-quality-feedback" role="status" aria-live="polite"></span>';
    const group = codexGroup();
    const actions = group.querySelector('.usage-group-actions');
    actions?.insertBefore(section, actions.querySelector('.btn-refresh-provider'));
    group.querySelector('.usage-group-content')?.prepend(strip);
    let sequence = 0, busy = false, uncertain = false, snapshot = null, preview = null, task = null;
    let taskId = rememberedTask(), timer = null, mode = '', cancelSent = false;
    let selecting = false, pop = null, menuOpen = false;
    const selected = new Set();
    if (!taskIdPattern.test(taskId || '')) taskId = null;
    const live = () => controllers.get(container) === controller && container.contains(section) && container.contains(strip);
    const cards = () => [...container.querySelectorAll('.codex-usage-card')];
    const accounts = () => cards().map(card => ({ uuid: card.dataset.uuid, name: card.querySelector('.collapsed-name')?.textContent || '账号' }));
    const nameFor = uuid => accounts().find(row => row.uuid === uuid)?.name || '历史账号';
    const locked = () => busy || uncertain || Boolean(taskId && !task);
    const request = async (pathname = '', payload) => {
        const response = await fetcher(`/api/native-quality${pathname}`, { method: payload === undefined ? 'GET' : 'POST', cache: 'no-store',
            headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
        let value; try { value = await response.json(); } catch { throw new Error('QUALITY_STATE_UNKNOWN'); }
        if (!response.ok || payload !== undefined && value?.error) { const error = new Error('QUALITY_REQUEST_FAILED'); error.rejected = response.status >= 400 && response.status < 500 && typeof value?.error === 'string'; throw error; }
        return value;
    };
    const read = async () => {
        const value = await request();
        if (!value || typeof value.enabled !== 'boolean' || typeof value.running !== 'boolean' || !Array.isArray(value.identities)) throw new Error('QUALITY_STATE_UNKNOWN');
        return value;
    };
    const put = (title, body, nextMode = '') => {
        if (!live()) return;
        mode = nextMode;
        dialog.innerHTML = `<header><h2>${escape(title)}</h2><button type="button" class="btn" data-quality-action="close" aria-label="关闭检测详情">✕</button></header>${body}`;
        if (!dialog.open) dialog.showModal();
    };
    const progressHtml = job => `<p class="native-quality-notice">手测 · ${escape(taskStates[job.status] || '状态未知')} · 已完成 ${job.accounts.filter(row => row.result).length} / ${job.accounts.length} 个 · 最多 ${job.maxRequests} 次请求</p>
        ${job.accounts.map(row => jobRowHtml(row, nameFor(row.uuid))).join('')}
        <p>手测结果独立保存，自动检测历史及保持率不变。</p><footer class="native-quality-dialog-footer"><button type="button" class="btn" data-quality-action="refresh">刷新任务</button>${job.status === 'running' ? `<button type="button" class="btn" data-quality-action="cancel"${busy || cancelSent ? ' disabled' : ''}>${cancelSent ? '正在确认取消' : '取消剩余检测'}</button>` : ''}</footer>`;
    const showProgress = () => task ? put('手动检测', progressHtml(task), 'progress') : put('手动检测', '<p role="status">任务状态未知，请刷新查看。不会重复提交检测。</p><button type="button" class="btn" data-quality-action="refresh">刷新任务</button>', 'progress');
    const eligibleSet = () => new Set((preview?.eligible || []).map(row => row.uuid));
    const drawBar = () => {
        const bar = strip.querySelector('[data-quality-bar]');
        let html = '';
        if (selecting && preview) {
            const eligible = eligibleSet();
            html = qualitySelectionBarHtml(preview, selected.size, cards().filter(card => eligible.has(card.dataset.uuid)).length, busy);
        } else if (task) html = qualityTaskBarHtml(task, busy, cancelSent);
        else if (taskId) html = '<div class="native-quality-bar-text"><strong>任务状态未知</strong><small>请刷新查看，不会重复提交检测。</small></div><div class="native-quality-bar-actions"><button type="button" class="btn btn-sm" data-quality-action="refresh">刷新</button></div>';
        bar.innerHTML = html; bar.hidden = !html;
    };
    const drawMenu = () => {
        trigger.innerHTML = qualityTriggerHtml(snapshot || {}, task, menuOpen);
        trigger.firstElementChild.setAttribute('aria-controls', view.id);
        view.hidden = !menuOpen;
    };
    const setMenu = (open, focus = false) => {
        if (menuOpen === open) return;
        menuOpen = open; drawMenu();
        if (focus) (open ? view.querySelector('button:not(:disabled)') : trigger.firstElementChild)?.focus();
    };
    const draw = (value, message = '') => {
        if (!live()) return;
        snapshot = value;
        view.innerHTML = qualityPanelHtml(value, locked() || selecting || task?.status === 'running');
        drawMenu();
        section.setAttribute('aria-busy', String(busy));
        strip.querySelector('.native-quality-alerts').innerHTML = (value.releaseUncertain ? '<p role="alert">上次检测结果未确认，已暂停新检测，请刷新查看。</p>' : '')
            + (value.error ? '<p role="alert">检测服务暂不可用，请刷新后重试。</p>' : '')
            + (value.retainedManualUnavailable ? '<p role="alert">部分手测历史暂时无法读取。</p>' : '');
        strip.querySelector('.native-quality-feedback').textContent = message;
        drawBar();
        container.querySelectorAll('.native-quality-account,.native-quality-badge,.native-quality-check,.native-quality-skip,.native-quality-pop').forEach(element => element.remove());
        const eligible = eligibleSet();
        for (const card of cards()) {
            const uuid = card.dataset.uuid;
            const latest = currentQualityIdentity(value, uuid);
            const eligibleUnobserved = !latest && value.available !== false && value.eligibility?.eligible?.some(row => row.uuid === uuid)
                && !value.identities.some(item => item.uuids?.includes(uuid));
            const currentSubject = latest || value.eligibility?.eligible?.find(row => row.uuid === uuid);
            const taskRow = currentQualityTaskRow(task, uuid, currentSubject);
            const lastManual = latestManualRow(value, uuid, currentSubject);
            const manual = (value.manualJobs || []).flatMap(job => job.accounts.map(row => ({ ...row, job }))).find(row => row.uuid === uuid && row.generation === currentSubject?.generation && row.segment === currentSubject?.segment) || lastManual;
            const state = qualityBadgeState({ latest, eligibleUnobserved, task, taskRow, manual: lastManual });
            const autoAt = observationAt(latest);
            const holder = document.createElement('div'); holder.className = 'native-quality-account';
            holder.innerHTML = qualityCardHtml(latest, { uuid });
            const older = value.identities.filter(item => item.uuids?.includes(uuid) && item !== latest);
            if (older.length) holder.insertAdjacentHTML('beforeend', `<details class="native-quality-subdetails"><summary>历史分段（${older.length}）</summary>${older.map(item => qualityCardHtml(item, { editable: false })).join('')}</details>`);
            holder.insertAdjacentHTML('beforeend', `<p class="native-quality-manual-last">手测：${manual ? escape(resultLabel(manual.result) || taskStates[manual.job.status] || '未知') + ' · ' + escape(when(manual.at || manual.job.startedAt)) : '暂无记录'} <button type="button" class="native-quality-link" data-quality-action="manual-records">查看手测记录 ›</button></p>`);
            if (busy || uncertain || value.available === false) holder.querySelectorAll('button,input,select').forEach(element => { element.disabled = true; });
            card.querySelector('.usage-instance-content')?.prepend(holder);
            const badge = document.createElement('button'); badge.type = 'button'; badge.className = `native-quality-badge quality-${state.tone}`;
            badge.innerHTML = `${fingerprint}<span>${escape(state.label)}</span>`; badge.title = `指纹：${state.label}${state.at ? ` · ${when(state.at)}` : ''}`;
            badge.setAttribute('aria-label', `指纹：${state.label}，查看结果`); badge.setAttribute('aria-expanded', String(pop === uuid)); badge.dataset.qualityAction = 'account';
            const metadata = card.querySelector('.codex-compact-metadata');
            if (metadata) metadata.insertBefore(badge, metadata.querySelector('.collapsed-subscription-until'));
            else card.querySelector('.collapsed-summary-name-row')?.append(badge);
            const blocked = selecting && !eligible.has(uuid);
            card.classList.toggle('quality-selecting', selecting);
            card.classList.toggle('quality-blocked', blocked);
            card.classList.toggle('quality-selected', selecting && selected.has(uuid));
            if (selecting) {
                const check = document.createElement('input'); check.type = 'checkbox'; check.className = 'native-quality-check';
                check.checked = selected.has(uuid); check.disabled = blocked || busy; check.setAttribute('aria-label', `选择 ${card.querySelector('.collapsed-name')?.textContent || '账号'}`);
                card.querySelector('.collapsed-summary-name-row')?.prepend(check);
                if (blocked) {
                    const reason = (preview.skipped || []).find(row => row.uuid === uuid)?.reason;
                    card.querySelector('.codex-collapsed-timing, .collapsed-summary-usage-row')?.insertAdjacentHTML('afterend', `<p class="native-quality-skip">${escape(skipReasons[reason] || '暂不可检测')}</p>`);
                }
            }
            if (pop === uuid && !selecting) {
                const shown = state.source === 'manual' ? taskRow?.at === state.at && validConclusion(taskRow.result)
                    ? { ...taskRow, job: task } : lastManual : null;
                const other = shown ? Number.isFinite(autoAt) ? `最近自动：${compactQualityState(latest).label} · ${when(autoAt)}` : ''
                    : lastManual ? `最近手测：${manualLabel(lastManual.result) || '结果未知'} · ${when(lastManual.at)}` : '';
                badge.insertAdjacentHTML('afterend', popoverHtml(state, latest, shown, other));
                const single = card.querySelector('.native-quality-pop [data-quality-action="single"]');
                if (single) single.disabled = value.enabled !== true || value.running || value.available === false || locked();
            }
        }
        if (dialog.open && mode === 'progress') showProgress();
    };
    const stopPolling = () => { clearTimeout(timer); timer = null; };
    const readTask = async id => {
        if (!taskIdPattern.test(id || '')) throw new Error('QUALITY_TASK_UNKNOWN');
        const job = await request(`/manual/${id}`);
        if (job?.id !== id || job.source !== 'manual' || !Object.hasOwn(taskStates, job.status) || !Array.isArray(job.accounts)
            || !Number.isSafeInteger(job.maxRequests) || ![3, 12].some(limit => job.maxRequests === job.accounts.length * limit)
            || job.accounts.some(row => !row || typeof row.uuid !== 'string' || typeof row.generation !== 'string' || typeof row.segment !== 'string')) throw new Error('QUALITY_TASK_UNKNOWN');
        return job;
    };
    // Background polling is quiet: no status text, no lock, and no redraw unless something changed.
    const pollMs = 5000;
    let lastSignature = '';
    const schedulePoll = () => {
        stopPolling();
        if (live() && task?.status === 'running') timer = setTimeout(() => { void refresh({ quiet: true }); }, pollMs);
    };
    const refresh = async ({ quiet = false } = {}) => {
        if (busy || !live()) return;
        stopPolling();
        const current = ++sequence;
        if (!quiet) {
            uncertain = true;
            draw(snapshot || { enabled: false, running: false, available: false, identities: [], retention: [] }, '正在更新检测状态…');
        }
        try {
            const value = await read();
            if (!live() || current !== sequence) return;
            if (value.manualActive && (!taskId || task && task.status !== 'running')) { taskId = value.manualActive; task = null; cancelSent = false; }
            if (taskId) { const job = await readTask(taskId); if (!live() || current !== sequence) return; task = job; rememberTask(taskId); }
            uncertain = false;
            const signature = qualityViewSignature(value, task);
            if (!quiet || signature !== lastSignature) draw(value);
            lastSignature = signature; schedulePoll();
        } catch {
            lastSignature = ''; uncertain = true;
            if (live() && current === sequence) draw({ ...(snapshot || {}), enabled: false, running: false, available: false, identities: [], retention: [] }, taskId ? '任务状态未知，请刷新查看。不会重复提交检测。' : '检测服务暂不可用，请刷新后重试。');
        }
    };
    const loadPreview = async () => {
        const value = await request('/manual/preview', {});
        if (!taskIdPattern.test(value?.taskId || '') || !Number.isFinite(value.expiresAt) || !Array.isArray(value.eligible) || !Array.isArray(value.skipped)
            || ![3, 12].includes(value.requestsPerAccount ?? 3) || value.maxRequests !== value.eligible.length * (value.requestsPerAccount ?? 3)
            || value.eligible.some(row => typeof row.uuid !== 'string' || !row.uuid) || new Set(value.eligible.map(row => row.uuid)).size !== value.eligible.length) throw new Error('QUALITY_PREVIEW_UNKNOWN');
        return value;
    };
    const choose = async uuid => {
        if (busy || uncertain || snapshot?.enabled !== true || snapshot.running) return;
        if (task?.status === 'running' || taskId && !task) { showProgress(); return; }
        busy = true; stopPolling(); pop = null; draw(snapshot, '正在核对可检测账号…');
        try {
            const value = await loadPreview();
            if (!live()) return;
            preview = value; busy = false; selecting = true; selected.clear();
            if (task && task.status !== 'running') { task = null; taskId = null; rememberTask(null); }
            if (uuid && value.eligible.some(row => row.uuid === uuid)) selected.add(uuid);
            draw(snapshot, uuid && !selected.size ? '这个号当前不可检测，原因见卡片。' : '');
            codexGroup()?.classList.remove('collapsed');
            strip.scrollIntoView({ block: 'nearest' });
            container.querySelector('.native-quality-check:not(:disabled)')?.focus();
        } catch { if (live()) { busy = false; draw(snapshot, '暂时无法获取可检测账号，请刷新后重试。'); } }
    };
    const leaveSelection = () => { selecting = false; preview = null; selected.clear(); };
    const confirm = async () => {
        if (!live() || !selecting || busy || uncertain || !preview) return;
        if (Date.now() >= preview.expiresAt) {
            busy = true; draw(snapshot, '可检测范围已过期，正在重新核对…');
            try { preview = await loadPreview(); } catch { preview = null; }
            busy = false;
            if (!live()) return;
            if (!preview) { leaveSelection(); draw(snapshot, '暂时无法获取可检测账号，请刷新后重试。'); return; }
            const allowed = eligibleSet(); for (const uuid of [...selected]) if (!allowed.has(uuid)) selected.delete(uuid);
            draw(snapshot, '可检测范围已更新，请确认后再点一次开始检测。'); return;
        }
        const uuids = [...selected], allowed = eligibleSet();
        if (!uuids.length || uuids.some(uuid => !allowed.has(uuid))) { drawBar(); return; }
        const maxRequests = uuids.length * (preview.requestsPerAccount ?? 3);
        const id = preview.taskId; leaveSelection(); taskId = id; task = null; cancelSent = false; rememberTask(id);
        busy = true; uncertain = true; draw(snapshot, '正在创建手测任务…');
        let rejected = false;
        // The task ID is saved before this single POST; an ambiguous result only causes GETs.
        try { await request('/trigger', { taskId: id, uuids, confirmed: true, maxRequests }); } catch (error) { rejected = error.rejected === true; }
        if (!live()) return;
        try {
            task = await readTask(id);
            if (!live()) return;
            const value = await read();
            if (!live()) return;
            busy = false; uncertain = false; draw(value); schedulePoll();
        } catch {
            if (!live()) return;
            busy = false;
            if (rejected) { taskId = null; rememberTask(null); uncertain = false; await refresh(); draw(snapshot, '本次检测未创建，请重新选择后确认。'); }
            else { uncertain = true; draw(snapshot, '任务状态未知，请刷新查看。不会重复提交检测。'); }
        }
    };
    const mutate = async (action, payload) => {
        if (!live() || busy || uncertain || snapshot?.available === false) return;
        busy = true; stopPolling(); const current = ++sequence; draw(snapshot, '正在保存，请稍候…');
        let failed = false; try { await request(`/${action}`, payload); } catch { failed = true; }
        try {
            const value = await read(); if (!live() || current !== sequence) return;
            busy = false; uncertain = failed;
            if (action === 'pause' && value.enabled !== false) uncertain = true;
            if (action === 'annotation' && !value.identities.some(item => item === currentQualityIdentity(value, payload.uuid) && item.generation === payload.generation && item.segment === payload.segment
                && (item.history?.annotation?.label || '') === payload.label && item.history?.annotation?.cohort === payload.cohort && Boolean(item.history?.annotation?.priorFluctuation) === payload.priorFluctuation)) uncertain = true;
            draw(value, uncertain ? '操作结果未确认，请刷新查看。不会重复提交。' : action === 'pause' ? '已暂停' : '标签已保存');
            if (action === 'pause') dialog.close(); schedulePoll();
        } catch { if (live() && current === sequence) { busy = false; uncertain = true; draw({ ...snapshot, available: false, identities: [] }, '操作结果未知，请刷新查看。不会重复提交。'); } }
    };
    const cancel = async () => {
        if (busy || cancelSent || task?.status !== 'running' || !taskId) return;
        cancelSent = true; busy = true; stopPolling(); drawBar();
        try { await request(`/manual/${taskId}/cancel`, {}); } catch { /* Read the durable job; do not repeat cancellation. */ }
        if (!live()) return;
        busy = false; await refresh();
    };
    const manualRecords = () => put('手测记录', (snapshot?.manualJobs || []).map(job => `<details class="native-quality-details"><summary>${escape(when(job.startedAt))} · 手测 · ${escape(taskStates[job.status] || '未知')}</summary>${progressHtml(job).replace(/<footer[\s\S]*?<\/footer>/, '')}</details>`).join('') || '<p>暂无手测记录</p>', 'manual-records');
    const records = () => {
        const skipped = snapshot?.discovery?.skipped || [], names = new Map(accounts().map(row => [row.uuid, row.name])), groups = new Map();
        for (const row of skipped) { const label = names.get(row.uuid) ? `${names.get(row.uuid)} · ${skipReasons[row.reason] || '原因未提供'}` : skipReasons[row.reason] || '原因未提供'; groups.set(label, (groups.get(label) || 0) + 1); }
        const summary = skipped.length ? `<details class="native-quality-details"><summary>最近自动检测跳过（${skipped.length}）</summary>${[...groups].map(([label, count]) => `<p>${escape(label)}${count > 1 ? `：${count} 个` : ''}</p>`).join('')}</details>` : '';
        const links = '<p class="native-quality-record-links"><button type="button" class="native-quality-link" data-quality-action="trend">正常保持率 ›</button><button type="button" class="native-quality-link" data-quality-action="manual-records">手测记录 ›</button>'
            + (task ? '<button type="button" class="native-quality-link" data-quality-action="progress">本次任务 ›</button>' : '') + '</p>';
        put('检测记录', links + summary + ((snapshot?.identities || []).map(item => `<h3>${escape(nameFor(item.uuids?.[0]))} · 自动</h3>${qualityCardHtml(item, { editable: false })}`).join('') || '<p>暂无自动记录</p>'), 'records');
    };
    // Pausing persists on the server and the page has no resume control, so it always asks first.
    const pauseConfirm = () => put('暂停自动检测', `<p class="native-quality-notice">暂停后不再每 3 小时自动检测，正在进行的自动检测会立即停止。暂停会一直保持，页面上没有恢复入口，需要在服务端重新启用。</p>
        <footer class="native-quality-dialog-footer"><button type="button" class="btn" data-quality-action="close">取消</button><button type="button" class="btn native-quality-primary" data-quality-action="pause"${snapshot?.enabled === true && !busy && !uncertain ? '' : ' disabled'}>确认暂停</button></footer>`, 'pause');
    const closePop = () => { if (pop === null) return; const uuid = pop; pop = null; draw(snapshot); container.querySelector(`.codex-usage-card[data-uuid="${CSS.escape(uuid)}"] .native-quality-badge`)?.focus(); };
    const click = event => {
        const button = event.target.closest('[data-quality-action]');
        const valid = button && container.contains(button) && !button.disabled && live();
        const action = valid ? button.dataset.qualityAction : '';
        const uuid = valid ? button.closest('.codex-usage-card')?.dataset.uuid : undefined;
        // Closing redraws the cards, so read the clicked action first.
        if (pop !== null && !event.target.closest('.native-quality-pop,.native-quality-badge') && action !== 'history') closePop();
        if (menuOpen && action !== 'menu' && !view.contains(event.target)) setMenu(false);
        if (!valid) return;
        event.stopPropagation();
        if (action === 'menu') { setMenu(!menuOpen, true); return; }
        if (view.contains(button)) setMenu(false);
        if (action === 'close') { dialog.close(); return; }
        if (action === 'pause-confirm') { pauseConfirm(); return; }
        if (action === 'refresh') { void refresh(); return; }
        if (action === 'trigger') { void choose(); return; }
        if (action === 'single') { void choose(uuid); return; }
        if (action === 'start') { void confirm(); return; }
        if (action === 'cancel') { void cancel(); return; }
        if (action === 'cancel-select') { leaveSelection(); draw(snapshot); return; }
        if (action === 'select-all') { const eligible = eligibleSet(); for (const card of cards()) if (eligible.has(card.dataset.uuid)) selected.add(card.dataset.uuid); draw(snapshot); return; }
        if (action === 'dismiss') { if (task?.status !== 'running') { task = null; taskId = null; rememberTask(null); draw(snapshot); } return; }
        if (action === 'pause') { void mutate('pause', {}); return; }
        if (action === 'account') { if (selecting) return; pop = pop === uuid ? null : uuid; draw(snapshot); container.querySelector('.native-quality-pop button')?.focus(); return; }
        if (action === 'close-pop') { closePop(); return; }
        if (action === 'history') { const card = button.closest('.codex-usage-card'); pop = null; draw(snapshot); card?.classList.remove('collapsed'); const details = card?.querySelector('.native-quality-details'); if (details) { details.open = true; details.scrollIntoView({ block: 'nearest' }); } return; }
        if (action === 'progress') { showProgress(); return; }
        if (action === 'manual-records') { manualRecords(); return; }
        if (action === 'records') { records(); return; }
        if (action === 'trend') put('正常保持率', qualityReportHtml(snapshot || {}), 'trend');
    };
    const change = event => {
        const input = event.target;
        if (!input.matches('.native-quality-check') || !selecting) return;
        const card = input.closest('.codex-usage-card');
        if (input.checked) selected.add(card.dataset.uuid); else selected.delete(card.dataset.uuid);
        card.classList.toggle('quality-selected', input.checked);
        drawBar();
    };
    const keydown = event => {
        if (event.key !== 'Escape') return;
        if (menuOpen && section.contains(event.target)) { event.preventDefault(); setMenu(false, true); }
        else if (pop !== null && event.target.closest('.native-quality-pop')) { event.preventDefault(); closePop(); }
    };
    const outside = event => { if (menuOpen && !container.contains(event.target)) setMenu(false); };
    const submit = event => {
        const form = event.target;
        if (!form.matches('.native-quality-annotation') || !container.contains(form) || !live()) return;
        event.preventDefault();
        if (busy || uncertain) return;
        void mutate('annotation', { uuid: form.dataset.qualityUuid, generation: form.dataset.qualitySubject, segment: form.dataset.qualitySegment, label: form.elements.label.value, cohort: form.elements.cohort.value, priorFluctuation: form.elements.priorFluctuation.checked });
    };
    controller = { section, refresh, attached: () => container.contains(section) && container.contains(strip), dispose: () => {
        ++sequence; stopPolling(); dialog.close(); section.remove(); strip.remove(); document.removeEventListener('click', outside);
        container.removeEventListener('click', click); container.removeEventListener('submit', submit); container.removeEventListener('change', change); container.removeEventListener('keydown', keydown);
    } };
    controllers.set(container, controller);
    container.addEventListener('click', click); container.addEventListener('submit', submit); container.addEventListener('change', change); container.addEventListener('keydown', keydown);
    document.addEventListener('click', outside);
    return refresh();
}
