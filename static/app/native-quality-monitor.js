const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const when = value => Number.isFinite(value) ? new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '暂无证据';
const utcSlot = value => new Date(value).toISOString().slice(5, 16).replace('T', ' ');
const duration = value => Number.isFinite(value) ? value < 3600000 ? `${Math.floor(value / 60000)} 分钟` : `${(value / 3600000).toFixed(1)} 小时` : '未知';
const states = { normal: '归因正常', anomalous: '持续异常', pending: '待复核', recovered: '已恢复（曾异常）', unknown: '未知' };
const kinds = { matched: 'Sol 归因', mismatch: '其他模型归因', low_confidence: '置信不足', invalid: '无效样本', capacity: '容量不足', error: '执行错误', missing: '缺测', cancelled: '已取消', identity_conflict: '身份冲突' };
const outcomes = { disabled: '监测已关闭', overlap_rejected: '已有轮次运行，未重复派发', next_window: '从下一个 UTC 窗口开始', coordination_unavailable: '协调服务未就绪', window_already_claimed: '本窗口已占用，不补发', finished: '本轮已结束' };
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

export function qualityCardHtml(identity, { editable = true, uuid } = {}) {
    if (!identity) return '<p>质量指纹：未知 · 当前代际尚无观测</p>';
    const history = identity.history || {}, exposure = identity.exposure || {}, after = identity.afterBaselineExposure, records = recordsFor(identity);
    const annotation = history.annotation || {}, latest = history.lastObservation || records.at(-1);
    const attribution = history.lastAttribution || [...records].reverse().find(r => ['matched', 'mismatch'].includes(r.kind));
    const number = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未知';
    return `<details class="native-quality-details"><summary>质量指纹：${escape(states[history.state] || '未知')}${annotation.label ? ` · ${escape(annotation.label)}` : ''}</summary>
        <p class="native-quality-continuous">有证据的连续正常时长 <strong>${escape(duration(history.continuousNormalMs))}</strong></p>
        <dl><dt>上次观测</dt><dd>${escape(when(latest?.at))} · ${escape(kinds[latest?.kind] || '未知')}</dd>
        <dt>最近归因</dt><dd>${escape(attribution?.prediction || '未知')} · ${escape(when(attribution?.at))}</dd>
        <dt>最近缺口</dt><dd>${history.lastGap ? `${escape(when(history.lastGap.from))} 至 ${escape(when(history.lastGap.to))} · ${escape(kinds[history.lastGap.kind] || '缺测')}` : latest ? '已观测范围内未见缺口' : '未知 · 尚无观测'}</dd>
        <dt>恢复 / 复发</dt><dd>${number(history.recoveryCount)} / ${number(history.recurrences)} 次</dd></dl>
        <details class="native-quality-subdetails"><summary>基线与异常历程</summary><dl>
        <dt>正常基线建立</dt><dd>${escape(when(history.baselineAt))}</dd>
        <dt>首个异常候选</dt><dd>${escape(when(history.firstAnomalyAt))} · ${history.firstCandidateConfirmedAt == null ? '对应确认：未确认' : `对应确认：${escape(when(history.firstCandidateConfirmedAt))}`}</dd>
        <dt>首次成对异常</dt><dd>${escape(when(history.firstPairedAnomalyAt))} · 确认 ${escape(when(history.confirmedAt))}</dd>
        <dt>最近恢复</dt><dd>${escape(when(history.recoveredAt))}</dd></dl>
        <ul>${(history.episodes || []).slice(-4).reverse().map(e => `<li>${escape(when(e.candidateAt))} 候选 → ${escape(when(e.confirmedAt))} 确认（${escape(e.prediction)}）${e.recoveredAt == null ? '' : ` → ${escape(when(e.recoveredAt))} 恢复`}</li>`).join('') || '<li>暂无成对异常证据</li>'}</ul>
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
        ${records.slice(-8).reverse().map(r => `<tr><td>${escape(utcSlot(r.window))}</td><td>${escape(kinds[r.kind] || '未知')}<br>${escape(r.prediction || '—')}</td><td>${Number.isFinite(r.probability) && Number.isFinite(r.margin) ? `${(r.probability * 100).toFixed(1)}% / ${(r.margin * 100).toFixed(1)}%` : '—'}</td></tr>`).join('') || '<tr><td colspan="3">暂无观测</td></tr>'}</tbody></table></div>
        <p>代际 ${escape(identity.generation)} · 分段 ${escape((identity.segment || '').slice(0, 12))}</p></details>
        ${editable ? `<form class="native-quality-annotation" data-quality-subject="${escape(identity.generation)}" data-quality-segment="${escape(identity.segment)}" data-quality-uuid="${escape(uuid || identity.uuids?.[0])}"><label>私有标签 <input name="label" maxlength="32" value="${escape(annotation.label || '')}"></label>
        <label>队列 <select name="cohort">${[['unassigned','未分组'],['normal-control','正常对照'],['excluded','排除正常基线'],['watch','单列观察']].map(([v,l]) => `<option value="${v}"${annotation.cohort === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label><input type="checkbox" name="priorFluctuation"${annotation.priorFluctuation ? ' checked' : ''}>曾波动</label><button type="submit" class="btn btn-sm">保存标签</button></form>` : '<p>历史只读；可在当前账号卡片编辑标签。</p>'}</details>`;
}

export function qualityPanelHtml(snapshot, locked = false) {
    const rows = snapshot.retention || [];
    return `<div class="native-quality-heading"><strong>起初正常的账号，维持了多久？</strong><span>${snapshot.available === false ? '状态未知' : snapshot.enabled ? '已启用' : '已关闭'}${snapshot.running ? ' · 运行中' : ''}</span>
        <button type="button" class="btn btn-sm" data-quality-action="refresh">回读状态</button>
        <button type="button" class="btn btn-sm" data-quality-action="trigger"${snapshot.enabled === true && !snapshot.running && snapshot.available !== false && !locked ? '' : ' disabled'}>手动巡检</button>
        <button type="button" class="btn btn-sm" data-quality-action="pause"${snapshot.enabled === true && snapshot.available !== false && !locked ? '' : ' disabled'}>暂停</button></div>
        <p>统计估计，非模型真值。缺测记为未知，恢复后仍保留历史异常。</p>
        ${snapshot.releaseUncertain ? '<p role="alert">上次巡检的占用释放尚未确认。已停止派发，请先核对运行状态。</p>' : ''}
        <div class="native-quality-retention" role="region" aria-label="成熟队列保持率" tabindex="0"><table><thead><tr><th>基线后</th><th>保持范围<br>覆盖率</th><th>保持 / 异常 / 未知</th><th>成熟分母</th></tr></thead><tbody>
        ${rows.map(r => `<tr><td>${r.hours === 168 ? '7天' : `${r.hours}小时`}</td><td>${retentionText(r)}<br>${r.coverage == null ? '未知' : (r.coverage * 100).toFixed(1) + '%'}</td><td>${r.retained} / ${r.anomalous} / <strong>${r.unknown}</strong></td><td>${r.matured}</td></tr>`).join('') || '<tr><td colspan="4">尚无成熟队列</td></tr>'}</tbody></table></div>
        <p class="native-quality-definition">分母：已到时限的正常基线账号分段，退出仍保留。未知计入分母，显示可能保持范围；全未知不报零。</p>
        <details class="native-quality-details"><summary>历史与单列账号 · 只读</summary>
        ${(snapshot.identities || []).map(i => qualityCardHtml(i, { editable: false })).join('') || '<p>尚无本服务观测；不导入历史。</p>'}</details>
        <details class="native-quality-details"><summary>按策略分段与队列查看</summary><div class="native-quality-records" tabindex="0"><table><thead><tr><th>分段 / 队列</th><th>时限</th><th>保持 / 异常 / 未知</th></tr></thead><tbody>
        ${[...(snapshot.segments || []).map(s => ({ key: s.segment.slice(0, 12), retention: s.retention })), ...(snapshot.cohorts || []).map(s => ({ key: ({ 'prior-fluctuation': '曾波动', watch: '单列观察', excluded: '排除对照', 'normal-control': '正常对照', unassigned: '未分组' }[s.cohort] || s.cohort), retention: s.retention }))]
            .flatMap(s => s.retention.map(r => `<tr><td>${escape(s.key)}</td><td>${r.hours === 168 ? '7天' : r.hours + '小时'}</td><td>${r.retained} / ${r.anomalous} / ${r.unknown}</td></tr>`)).join('') || '<tr><td colspan="3">暂无分段观测</td></tr>'}</tbody></table></div></details>
        <details class="native-quality-details"><summary>监测与统计口径</summary><p>每 3 小时固定 UTC 窗口；每号最多 3 条，不补发。有效终态且连续两轮同归因才建立基线、确认异常或恢复；缺测、无效、低置信度打断连续性。</p>
        <p>保持按基线建立时点起算，只使用截止时点前已完成的样本；缺口保守未知。范围下界为保持数 / 分母，上界再计未知；覆盖率 =（保持 + 已确认异常）/ 分母。账号代际、可比策略、模型和校验库变化分段；Test-1/2 不进入正常对照。</p><p>归因权重不是身份真实性概率。无法确认当前账号及策略时显示未知，旧记录只在历史中展示。明细时间按本地时区显示，观测表窗口为 UTC。业务覆盖${snapshot.businessCoverage?.known ? '完整' : '未知'}；诊断不计业务量。输出 token 无上游硬上限，本地限制 90 秒和 2 MiB。</p></details>
        ${snapshot.error ? '<p role="alert">监测执行异常，请查看脱敏状态。</p>' : ''}<span class="native-quality-feedback" role="status" aria-live="polite"></span>`;
}

export async function mountNativeQuality(container, getAuthHeaders, fetcher = fetch) {
    let controller = controllers.get(container);
    if (controller && !container.contains(controller.section)) { controller.dispose(); controller = null; }
    if (controller) return controller.refresh();
    const section = document.createElement('section');
    section.className = 'native-quality-panel';
    section.setAttribute('aria-label', 'Sol 质量指纹');
    container.prepend(section);
    let sequence = 0, busy = false, uncertain = false, snapshot = null;
    const live = () => controllers.get(container) === controller && container.contains(section);
    const request = async (pathname = '', payload) => {
        const response = await fetcher(`/api/native-quality${pathname}`, { method: payload === undefined ? 'GET' : 'POST', cache: 'no-store',
            headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
        if (!response.ok) throw new Error('QUALITY_REQUEST_FAILED');
        const value = await response.json();
        if (payload !== undefined && value?.error) throw new Error('QUALITY_ACTION_REJECTED');
        return value;
    };
    const read = async () => {
        const value = await request();
        if (!value || typeof value.enabled !== 'boolean' || typeof value.running !== 'boolean' || !Array.isArray(value.identities)) throw new Error('QUALITY_STATE_UNKNOWN');
        return value;
    };
    const draw = (value, message = '') => {
        if (!live()) return;
        snapshot = value;
        section.innerHTML = qualityPanelHtml(value, busy || uncertain);
        section.setAttribute('aria-busy', String(busy));
        section.querySelector('.native-quality-feedback').textContent = message;
        container.querySelectorAll('.native-quality-account,.native-quality-badge').forEach(e => e.remove());
        for (const card of container.querySelectorAll('.codex-usage-card')) {
            const identities = value.identities.filter(i => i.uuids?.includes(card.dataset.uuid));
            const latest = currentQualityIdentity(value, card.dataset.uuid);
            const holder = document.createElement('div');
            holder.className = 'native-quality-account';
            holder.innerHTML = qualityCardHtml(latest, { uuid: card.dataset.uuid });
            const older = identities.filter(i => i !== latest);
            if (older.length) holder.insertAdjacentHTML('beforeend', `<details class="native-quality-subdetails"><summary>历史分段（${older.length}）</summary>${older.map(i => qualityCardHtml(i, { editable: false })).join('')}</details>`);
            if (busy || uncertain || value.available === false) holder.querySelectorAll('button,input,select').forEach(e => { e.disabled = true; });
            card.querySelector('.usage-instance-content')?.prepend(holder);
            const badge = document.createElement('span'); badge.className = 'native-quality-badge';
            badge.textContent = `质量：${states[latest?.history?.state] || '未知'}`;
            card.querySelector('.collapsed-summary-name-row')?.append(badge);
        }
    };
    const unknown = message => draw({ enabled: false, running: false, available: false, identities: [], retention: [] }, message);
    const refresh = async () => {
        if (busy) return;
        const current = ++sequence;
        uncertain = true;
        unknown('正在回读质量状态…');
        try {
            const value = await read();
            if (!live() || current !== sequence) return;
            uncertain = false; draw(value);
        } catch {
            if (live() && current === sequence) unknown('质量指纹：未知（状态暂不可读取）。请回读状态后再操作。');
        }
    };
    const mutate = async (action, payload) => {
        if (!live() || busy || uncertain || snapshot?.available === false) return;
        busy = true;
        const current = ++sequence;
        draw(snapshot, '操作中；完成后回读状态…');
        let result, failed = false;
        try { result = await request(`/${action}`, payload); } catch { failed = true; }
        // Exactly one POST. Even an ambiguous POST is followed by a read, never a retry.
        try {
            const value = await read();
            if (!live() || current !== sequence) return;
            busy = false; uncertain = failed;
            const message = failed ? '操作未确认，已回读状态；不会自动重发。请先回读再操作。'
                : action === 'pause' ? value.enabled === false ? '已暂停（已回读）' : '暂停未确认，请回读状态'
                : action === 'annotation' ? '标签已回读，请核对当前注记' : `${outcomes[result?.outcome] || '手动巡检已回读，请核对状态'}`;
            if (action === 'pause' && value.enabled !== false) uncertain = true;
            if (action === 'trigger' && !Object.hasOwn(outcomes, result?.outcome || '')) uncertain = true;
            if (action === 'annotation' && !value.identities.some(i => i === currentQualityIdentity(value, payload.uuid) && i.generation === payload.generation && i.segment === payload.segment
                && (i.history?.annotation?.label || '') === payload.label && i.history?.annotation?.cohort === payload.cohort
                && Boolean(i.history?.annotation?.priorFluctuation) === payload.priorFluctuation)) uncertain = true;
            draw(value, uncertain && !failed ? '操作未确认，已回读；请核对状态后再操作。' : message);
        } catch {
            if (live() && current === sequence) { busy = false; uncertain = true; unknown('操作状态未知；不会自动重发。请回读状态后再判断。'); }
        }
    };
    const click = event => {
        const button = event.target.closest('[data-quality-action]');
        if (!button || !section.contains(button) || button.disabled || !live()) return;
        const action = button.dataset.qualityAction;
        if (action === 'refresh') { void refresh(); return; }
        if (['pause', 'trigger'].includes(action)) void mutate(action, {});
    };
    const submit = event => {
        const form = event.target;
        if (!form.matches('.native-quality-annotation') || !container.contains(form) || !live()) return;
        event.preventDefault();
        if (busy || uncertain) return;
        void mutate('annotation', { uuid: form.dataset.qualityUuid, generation: form.dataset.qualitySubject, segment: form.dataset.qualitySegment, label: form.elements.label.value,
            cohort: form.elements.cohort.value, priorFluctuation: form.elements.priorFluctuation.checked });
    };
    controller = { section, refresh, dispose: () => { ++sequence; container.removeEventListener('click', click); container.removeEventListener('submit', submit); } };
    controllers.set(container, controller);
    container.addEventListener('click', click); container.addEventListener('submit', submit);
    return refresh();
}
