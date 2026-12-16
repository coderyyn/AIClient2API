import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QUALITY_WINDOW_MS as W, QUALITY_POLICY, QUALITY_MODEL, classifyQualityRanking, qualitySegment, qualityHistory, qualityRetention } from '../src/services/native-quality-policy.js';
import { NativeQualityStore } from '../src/services/native-quality-store.js';
import { createCodexEgressPolicy } from '../src/providers/openai/codex-egress-policy.js';
import { qualityCardHtml, qualityPanelHtml, selectQualityIdentity, compactQualityState, qualitySelectionBarHtml, qualityTaskBarHtml, qualityTriggerHtml, latestManualRow, qualityBadgeState, qualityViewSignature } from '../static/app/native-quality-monitor.js';
const start = Date.UTC(2026, 10, 1), at = i => start + i * W + 500;
const p = (i, kind = 'matched', prediction = kind === 'matched' ? QUALITY_MODEL : 'other', extra = {}) => ({ window: start + i * W, at: at(i), kind, prediction, ...extra });
const series = text => [...text].map((c, i) => p(i, c === 's' ? 'matched' : c === 'a' ? 'mismatch' : c === 'l' ? 'low_confidence' : 'missing'));
const identity = records => ({ records, history: qualityHistory(records) });
const rate = (records, hours = 24, now = start + 80 * W) => qualityRetention([identity(records)], now).find(r => r.hours === hours);
const temporary = fs.mkdtempSync(path.join(process.env.NATIVE_QUALITY_TEST_TEMP || os.tmpdir(), 'retention-ui-'));
const stores = [];
const store = () => { const db = new NativeQualityStore(fs.mkdtempSync(path.join(temporary, 'store-'))); stores.push(db); return db; };
test.after(() => { for (const db of stores) if (db.db.open) db.close(); });

test('legacy single mismatches remain unconfirmed in history and manual summaries', () => {
    const result = p(0, 'mismatch', 'other', { policy: 'native-sol-v3-count10-filter1-exact-guards-complete', probability: .99, margin: .98 });
    const row = identity([result]);
    assert.equal(row.history.state, 'pending');
    const html = qualityCardHtml(row);
    assert.match(html, /待复核/);
    assert.ok(html.split('偏离').length >= 3);
    assert.doesNotMatch(html, /降智/);
    assert.match(qualityTaskBarHtml({ status: 'finished', accounts: [{ result }] }), /偏离 1/);
});

test('v4 strict confidence threshold and top three survive SQLite and render on the card', () => {
    const db = store();
    db.register({ id: 'rank', uuid: 'u', generation: 'g', segment: 's', accountHash: 'a' }, at(0));
    for (const [i, model, probability, kind] of [[0, QUALITY_MODEL, .6, 'low_confidence'], [1, 'other', .59, 'low_confidence'],
        [2, QUALITY_MODEL, .600001, 'matched'], [3, 'other', .61, 'mismatch']]) {
        const ranking = [{ model, probability }, { model: 'second', probability: .25 }, { model: 'third', probability: .1 },
            { model: 'fourth', probability: .65 - probability }];
        const result = classifyQualityRanking(ranking);
        assert.equal(result.kind, kind);
        result.top3[1].raw = 'never-store';
        db.observation('rank', start + i * W, at(i), result);
        const row = db.summary(at(i)).identities[0];
        assert.equal(row.history.lastObservation.kind, kind);
        assert.deepEqual(row.lastValidConclusion.top3, ranking.slice(0, 3));
        const html = qualityCardHtml(row);
        assert.match(html, /second 25.00%.*third 10.00%/);
        assert.doesNotMatch(html, /never-store|fourth/);
        if (i === 2) assert.match(html, /&gt;60% \/ 35.0%/);
        if (i === 3) assert.match(html, /降智/);
        assert.equal(compactQualityState(row).label, ['待复核', '待复核', '匹配', '降智'][i]);
    }
    for (const invalid of [[], [{model: 'other', probability: NaN}], [{model: '', probability: 1}]]) {
        assert.equal(classifyQualityRanking(invalid).kind, 'invalid');
    }
    assert.equal(db.safeResult({kind:'matched', prediction:QUALITY_MODEL, probability:.8, top3:[
        {model:QUALITY_MODEL, probability:.8}, {model:'<bad>', probability:.2}]}).top3, undefined);
});

test('v4 decides a single round, keeps one open episode across gaps and recovers immediately', () => {
    const v4 = (i, kind, prediction, probability = .600001) => p(i, kind, prediction, { policy: QUALITY_POLICY, probability, margin: .21 });
    const rows = [v4(0, 'matched', QUALITY_MODEL), v4(1, 'mismatch', 'other'), v4(2, 'low_confidence', 'other', .6),
        v4(3, 'mismatch', 'gpt-6-luna'), v4(4, 'matched', QUALITY_MODEL), v4(5, 'mismatch', 'other')];
    assert.equal(qualityHistory(rows.slice(0, 1)).baselineAt, at(0));
    assert.equal(qualityHistory(rows.slice(0, 2)).confirmedAt, at(1));
    assert.equal(qualityHistory(rows.slice(0, 3)).state, 'unknown');
    assert.equal(qualityHistory(rows.slice(0, 4)).episodes.length, 1);
    assert.equal(qualityHistory(rows.slice(0, 5)).state, 'recovered');
    assert.equal(qualityHistory(rows).recurrences, 1);
    assert.equal(rate(rows).anomalous, 1);
    assert.equal(qualityHistory([rows[1]]).state, 'anomalous');
    assert.equal(qualityHistory([rows[0], rows[0], rows[1], v4(1, 'matched', QUALITY_MODEL)]).confirmedAt, null);
    assert.equal(qualityHistory([{ ...rows[1], at: at(2) }]).confirmedAt, null);
});

test('segment ignores unrelated revision, usage and availability, tracks actual request conditions', () => {
    const config = { uuid: 'local', identity: 'fixed', identityVersion: '0.175.0', session: 'off', retryPolicy: 'strict', isHealthy: true };
    const changed = { ...config, providerConfigRevision: 9, _runtimeState: { policyRevision: 9 } };
    const segment = c => qualitySegment(createCodexEgressPolicy(c));
    assert.equal(segment(config), segment(changed));
    assert.equal(segment(config), segment({ ...changed, isHealthy: false, usageCount: 12, lastUsed: 900 }));
    assert.equal(segment(config), segment({ ...config, CODEX_VERSION: 'unused', CODEX_USER_AGENT: 'unused' }));
    for (const change of [{ identity: 'legacy' }, { identityVersion: '0.169.0' }, { session: 'mapped' }, { retryPolicy: 'legacy' }, { timeContext: 'native' }, { CODEX_ORIGINATOR: 'codex_exec' }, { MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: 7 }, { TLS_SIDECAR_PROXY_URL: 'http://synthetic.invalid:4' }]) assert.notEqual(segment(config), segment({ ...config, ...change }));
    assert.match(segment(config), /^[a-f0-9]{64}$/);
    assert.equal(segment(config), segment({ ...config, CODEX_HIGH_RETRY_MAX_UPSTREAM_ATTEMPTS: 99 }));
    const legacy = { identity: 'legacy' };
    assert.equal(segment(legacy), segment({ ...legacy, CODEX_VERSION: '0.177.3', CODEX_ORIGINATOR: 'codex-tui', CODEX_BETA_FEATURES: 'remote_compaction_v2', MAX_UPSTREAM_ATTEMPTS_PER_REQUEST: 3, CREDENTIAL_SWITCH_MAX_RETRIES: 2 }));
});

test('real business attempt metadata and diagnostic policy use the same segment function', async () => {
    const { CodexApiService } = await import('../src/providers/openai/codex-core.js');
    const config = { identity: 'fixed', identityVersion: '0.175.0', retryPolicy: 'strict', session: 'mapped' };
    const policy = createCodexEgressPolicy(config);
    const business = CodexApiService.prototype.requestAttemptPolicy.call({}, { policy }, QUALITY_MODEL);
    assert.equal(business.qualitySegment, qualitySegment(createCodexEgressPolicy({ ...config })));
    const legacy = createCodexEgressPolicy({ identity: 'legacy' });
    const resolved = CodexApiService.prototype.resolveClientIdentity.call({}, QUALITY_MODEL, () => undefined, legacy);
    assert.equal(qualitySegment(legacy), qualitySegment(createCodexEgressPolicy({ identity: 'legacy', CODEX_VERSION: resolved.version,
        CODEX_USER_AGENT: resolved.userAgent, CODEX_ORIGINATOR: resolved.originator, CODEX_BETA_FEATURES: resolved.betaFeatures })));
});

test('same effective inputs produce same business/diagnostic marker and changed pool route segments', () => {
    const file = path.join(temporary, 'synthetic-pools.json');
    const entry = { id: 'local-proxy', url: 'http://synthetic.invalid:3', expectedIp: '', enabled: true };
    fs.writeFileSync(file, JSON.stringify([entry]));
    // The pool format is the same as production; only private synthetic bytes are used.
    const config = { identity: 'fixed', PROXY_ID: entry.id, PROXY_POOLS_FILE_PATH: file };
    const segment = () => qualitySegment(createCodexEgressPolicy(config));
    const before = segment();
    assert.equal(before, qualitySegment(createCodexEgressPolicy({ ...config }, { CODEX_IMAGE_HELPER_MODEL: 'irrelevant' })));
    fs.writeFileSync(file, JSON.stringify([{ ...entry, url: 'http://synthetic.invalid:5' }]));
    assert.notEqual(before, segment());
});

test('isolated candidate cannot borrow confirmation from a much later pair', () => {
    const records = series('ssassssssssaa');
    const h = qualityHistory(records);
    assert.equal(h.firstAnomalyAt, at(2));
    assert.equal(h.firstCandidateConfirmedAt, null);
    assert.equal(h.firstPairedAnomalyAt, at(11));
    assert.equal(h.confirmedAt, at(12));
    assert.equal(rate(records).unknown, 1);
    assert.equal(rate(records).anomalous, 0);
    assert.equal(rate(records, 72).anomalous, 1);
});

test('confirmation must be adjacent, same attribution, valid, complete and known by deadline', () => {
    for (const middle of ['missing', 'invalid', 'low_confidence', 'error', 'cancelled', 'capacity']) {
        const records = [p(0), p(1), p(2, 'mismatch'), p(3, middle), p(4, 'mismatch')];
        assert.equal(qualityHistory(records).confirmedAt, null, middle);
    }
    assert.equal(qualityHistory([p(0), p(1), p(2, 'mismatch', 'other-a'), p(3, 'mismatch', 'other-b')]).confirmedAt, null);
    assert.equal(qualityHistory([p(0), p(1), p(2, 'mismatch'), p(4, 'mismatch')]).confirmedAt, null);
    assert.equal(qualityHistory([p(0), p(1), p(2, 'mismatch'), p(3, 'mismatch', 'other', { probability: .94 })]).confirmedAt, null);
    assert.equal(qualityHistory([p(0), p(1), p(2, 'mismatch'), p(3, 'mismatch', QUALITY_MODEL)]).confirmedAt, null);
});

test('24h candidate before deadline with confirmation afterwards remains unknown at 24h', () => {
    const records = [...series('sssssssss'), p(9, 'mismatch'), p(10, 'mismatch')];
    assert.equal(rate(records).unknown, 1);
    assert.equal(rate(records).anomalous, 0);
    assert.equal(rate(records, 72).anomalous, 1);
    const within = [...series('ssssssss'), p(8, 'mismatch'), p(9, 'mismatch')];
    assert.equal(rate(within).anomalous, 1);
});

test('late sample in final UTC slot never certifies earlier cutoff', () => {
    const records = series('ssssssssss');
    records[9] = p(9, 'matched', QUALITY_MODEL, { at: start + 10 * W - 1 });
    assert.equal(rate(records).unknown, 1);
    assert.equal(rate(records).retained, 0);
    assert.equal(rate(series('ssssssssss')).retained, 1);
    assert.equal(rate(series('ssssssssss'), 24, at(9) - 1).matured, 0);
    assert.equal(rate(series('ssssssssss'), 24, at(9)).matured, 1);
});

test('future samples and delayed terminals cannot establish baseline or retroactive pair', () => {
    assert.equal(qualityHistory([p(0), p(1)], {}, at(1) - 1).baselineAt, null);
    const records = [p(0), p(1), p(2, 'mismatch'), p(3, 'mismatch', 'other', { at: at(5) })];
    assert.equal(qualityHistory(records).confirmedAt, null);
    assert.equal(rate(records).unknown, 1);
});

test('gap breaks uninterrupted claim and continuous duration, but preserves initial baseline', () => {
    const records = series('ssss?ss');
    const h = qualityHistory(records);
    assert.equal(h.state, 'normal'); assert.equal(h.baselineAt, at(1));
    assert.equal(h.uninterrupted, false); assert.equal(h.continuousNormalFrom, at(5));
    assert.equal(h.continuousNormalMs, W); assert.equal(h.lastGap.kind, 'missing');
    assert.equal(rate(records).unknown, 1);
    const stale = qualityHistory(records, {}, start + 10 * W);
    assert.equal(stale.state, 'unknown'); assert.equal(stale.continuousNormalMs, null);
});

test('gap and two normal observations cannot rewrite recovery without newly confirmed abnormality', () => {
    const records = series('ssaaa?sss?sss');
    const first = qualityHistory(records.slice(0, 9)), final = qualityHistory(records);
    assert.equal(first.recoveredAt, at(7)); assert.equal(final.recoveredAt, at(7));
    assert.equal(final.recoveryCount, 1); assert.equal(final.recurrences, 0);
    const recurrent = qualityHistory([...records, p(13, 'mismatch'), p(14, 'mismatch'), p(15), p(16)]);
    assert.equal(recurrent.recurrences, 1); assert.equal(recurrent.recoveryCount, 2);
    assert.equal(recurrent.firstAnomalyAt, at(2)); assert.equal(recurrent.episodes[0].recoveredAt, at(7));
});

test('missing without confirmed recovery is not a recurrence', () => {
    const h = qualityHistory(series('ssa a?aa'.replaceAll(' ', '')));
    assert.equal(h.recurrences, 0); assert.equal(h.recoveryCount, 0);
});

test('sorts observations; conflicting duplicates conservatively invalidate their window', () => {
    assert.equal(qualityHistory([p(1), p(0)]).baselineAt, at(1));
    assert.equal(qualityHistory([p(0), p(1), p(1)]).baselineAt, at(1));
    assert.equal(qualityHistory([p(0), p(1), p(1, 'mismatch')]).baselineAt, null);
    assert.equal(qualityHistory([]).state, 'unknown');
});

test('mature denominators preserve exits, gaps, recovered failures and explicit exclusions', () => {
    const records = Array.from({ length: 62 }, (_, i) => p(i));
    const recovered = records.map(r => ({ ...r })); recovered[3] = p(3, 'mismatch'); recovered[4] = p(4, 'mismatch');
    const exited = identity(records.slice(0, 2));
    const excluded = { records, history: qualityHistory(records, { cohort: 'excluded', label: 'Test-1' }) };
    const excluded2 = { records, history: qualityHistory(records, { cohort: 'excluded', label: 'Test-2' }) };
    const inputs = [identity(records), identity(recovered), exited, excluded, excluded2];
    for (const row of qualityRetention(inputs, at(65))) {
        assert.equal(row.matured, 3); assert.equal(row.retained, 1); assert.equal(row.anomalous, 1); assert.equal(row.unknown, 1);
        assert.equal(row.coverage, 2 / 3); assert.equal(row.retention, 1 / 3);
    }
    for (const row of qualityRetention([], at(65))) assert.equal(row.retention, null);
});

test('cannot import claims in history or annotations as observed confirmation', () => {
    const records = series('ssssssssss');
    const forged = { records, history: { ...qualityHistory(records), firstAnomalyAt: at(2), confirmedAt: at(3) } };
    assert.equal(qualityRetention([forged], at(20))[0].retained, 1);
});

test('business exposure includes earliest event, never starts at the later normal baseline', () => {
    const db = store(), item = { id: 'local', accountHash: 'synthetic', generation: 'one', segment: 'segment', uuid: 'local' };
    db.register(item, at(0));
    db.observation(item.id, start + W, at(1), { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 });
    db.observation(item.id, start + 2 * W, at(2), { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 });
    db.observation(item.id, start + 3 * W, at(3), { kind: 'mismatch', prediction: 'other', probability: .61 });
    const event = (i, n) => ({ id: `event-${i}`, identity: item.id, at: at(i), input: n, output: n, cached: 0 });
    db.recordBusiness([event(-1, 3), event(1, 5), event(4, 9)], { id: 'envelope', at: at(5) });
    let row = db.summary(at(5)).identities[0];
    assert.equal(row.exposure.from, at(-1)); assert.equal(row.exposure.requests, 2); assert.equal(row.exposure.input, 8);
    assert.equal(row.exposure.cutoff, at(3)); assert.equal(row.exposure.coverage, 'unknown');
    db.observation(item.id, start + 4 * W, at(4), { kind: 'mismatch', prediction: 'other', probability: .61 });
    row = db.summary(at(5)).identities[0]; assert.equal(row.exposure.cutoff, at(3));
    db.annotate('local', { cohort: 'watch', label: '合成标签', priorFluctuation: true });
    row = db.summary(at(5)).identities[0]; assert.equal(row.history.annotation.label, '合成标签');
    assert.equal(row.history.firstCandidateConfirmedAt, at(3));
});

function fleet(db, ids = ['one'], time = start + 100, extra = {}) {
    db.set('coverageSession', { startedAt: start });
    db.recordFleetWatermarks(ids.map(workerId => ({ workerId, boot: 'boot', sequence: 0, pending: 0, inFlight: 0,
        pendingHooks: 0, spooled: 0, dropped: 0, pendingEvicted: 0, pendingExpired: 0, startedAt: start, at: time, ...extra })), time);
}
test('single-source complete synthetic range can be covered; pre-monitoring range is unknown', () => {
    const db = store(); fleet(db); fleet(db, ['one'], start + 500);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 500), true);
    assert.equal(db.businessCoverageFor(start, start + 400, start + 500), false);
});
test('source disappearance, duplication, missing fields and clock anomalies cannot certify whole fleet', () => {
    const db = store(); fleet(db, ['one', 'two', 'three']);
    fleet(db, ['one', 'two'], start + 500);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 500), false);
    fleet(db, ['one', 'two', 'three'], start + 600);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 600), true);
    fleet(db, ['one', 'one', 'three'], start + 700);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 700), false);
    for (const change of [{ at: start + W }, { startedAt: start + 200 }, { pendingHooks: undefined }, { sequence: -1 }, { at: undefined }]) {
        fleet(db, ['one', 'two', 'three'], start + 800, change);
        assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 800), false, JSON.stringify(change));
    }
    fleet(db, ['one', 'two', 'three'], start + W);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 900), false);
    assert.equal(db.businessCoverageFor(start + 400, start + 100, start + 900), false);
    db.recordFleetWatermarks([null, {}], start + 900);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 900), false);
    db.recordFleetWatermarks([], start + 900);
    assert.equal(db.businessCoverageFor(start + 100, start + 400, start + 900), false);
});

test('latest account selects current generation and latest observation, never arbitrary array tail', () => {
    const old = { generation: 'old', segment: 'x', records: [p(10)], lastSeen: at(19) };
    const latest = { generation: 'new', segment: 'y', records: [p(12)], lastSeen: at(12) };
    assert.equal(selectQualityIdentity([latest, old]), latest);
    assert.equal(selectQualityIdentity([latest, old], 'old'), old);
    assert.equal(selectQualityIdentity([latest, old], 'missing'), undefined);
});

test('Chinese compact detail is escaped; historical cards are read only and unknown is explicit', () => {
    const item = { ...identity(series('ssss?ss')), generation: 'synthetic', segment: 'a'.repeat(64), uuids: ['local'], exposure: { requests: 0, input: 0, output: 0, cached: 0, coverage: 'unknown' } };
    item.history.annotation = { label: '<script>', cohort: 'watch' };
    const html = qualityCardHtml(item);
    assert.match(html, /有证据的连续正常时长/); assert.match(html, /&lt;script&gt;/); assert.match(html, /零条事件也不代表零业务/);
    assert.doesNotMatch(html, /2026-11-01T/);
    assert.match(html, /<form/); assert.doesNotMatch(qualityCardHtml(item, { editable: false }), /<form/);
    const panel = qualityPanelHtml({ enabled: true, identities: [item], retention: [] });
    assert.doesNotMatch(panel, /<form/); assert.match(panel, /统计估计，非模型真值/);
    assert.match(qualityPanelHtml({ enabled: true, running: true }), /data-quality-action="trigger" disabled/);
    assert.match(qualityCardHtml({ records: [], history: {}, exposure: {} }), /未知 · 尚无观测/);
    const allUnknown = qualityPanelHtml({ retention: [{ hours: 24, matured: 1, retained: 0, anomalous: 0, unknown: 1, retention: 0, coverage: 0 }] });
    assert.match(allUnknown, /<td>未知<br>0.0%/);
    const partial = qualityPanelHtml({ retention: [{ hours: 24, matured: 4, retained: 1, anomalous: 1, unknown: 2, retention: .25, coverage: .5 }] });
    assert.match(partial, /25.0–75.0%/);
});

test('compact automatic state preserves missing/error evidence and keeps manual results separate', () => {
    assert.equal(compactQualityState().label, '未知');
    assert.equal(compactQualityState({ history: { state: 'normal' }, records: [p(0, 'missing')] }).label, '缺测');
    assert.equal(compactQualityState({ history: { state: 'normal', lastObservation: p(0, 'error') } }).label, '失败');
    assert.equal(compactQualityState({ history: { state: 'normal', lastObservation: p(0) } }).label, '匹配');
    assert.equal(compactQualityState({ history: { state: 'recovered', lastObservation: p(0) } }).label, '恢复');
    assert.deepEqual(compactQualityState({ history: { state: 'pending', lastObservation: p(0) } }), { label: '匹配·建基线中', tone: 'build' });
    assert.equal(compactQualityState({ history: { state: 'pending', baselineAt: start, lastObservation: p(0) } }).label, '匹配');
    assert.equal(compactQualityState({ history: { state: 'pending', lastObservation: p(0, 'mismatch') } }).label, '偏离');
    assert.equal(compactQualityState({ history: { state: 'anomalous', lastObservation: p(0, 'mismatch') } }).label, '降智');
    assert.equal(compactQualityState({ history: { state: 'normal', lastObservation: p(0, 'low_confidence') } }).label, '待复核');
    const html = qualityPanelHtml({ enabled: true, running: false, latestAuto: { slot: start, counts: { matched: 2, mismatch: 1, missing: 1 } }, identities: [], manualJobs: [{ accounts: [{ result: { kind: 'matched' } }] }] });
    assert.match(html, /匹配 2/); assert.match(html, /降智 1/); assert.match(html, /跳过 1/); assert.match(html, /失败 0/);
    assert.match(html, /每 3 小时/); assert.match(html, /data-quality-action="records"/); assert.match(html, /data-quality-action="trend"/);
    assert.doesNotMatch(html, /data-quality-action="parallel"/);
    assert.equal((html.match(/data-quality-action="trigger"/g) || []).length, 1); assert.match(html, />选择账号检测</);
    assert.match(html, /data-quality-action="pause-confirm">暂停自动检测…/); assert.doesNotMatch(html, /data-quality-action="pause"/);
    assert.match(html, /等待首次自动匹配建立基线/);
    assert.match(qualityPanelHtml({ enabled: true, identities: [{ history: { baselineAt: start } }], retention: [] }), /1 个号已建基线，样本未满 24 小时/);
    assert.match(qualityPanelHtml({ enabled: false }), /自动已暂停/);
});

test('header trigger counts only what needs attention and shows live manual progress', () => {
    const quiet = qualityTriggerHtml({ latestAuto: { counts: { matched: 8, missing: 2 } } });
    assert.match(quiet, /data-quality-action="menu"/); assert.match(quiet, /aria-expanded="false"/); assert.doesNotMatch(quiet, /native-quality-count/);
    const attention = qualityTriggerHtml({ latestAuto: { counts: { matched: 5, mismatch: 2, error: 1 } } }, null, true);
    assert.match(attention, /native-quality-count">3</); assert.match(attention, /上次降智 2、失败 1/); assert.match(attention, /aria-expanded="true"/);
    const running = qualityTriggerHtml({ latestAuto: { counts: { mismatch: 2 } } }, { status: 'running', accounts: [{ result: {} }, {}] });
    assert.match(running, /is-run">1\/2</); assert.doesNotMatch(running, /native-quality-count">2</);
    assert.match(qualityTriggerHtml({ available: false }), /is-bad">!</);
});

test('selection bar states the request ceiling, offscreen accounts and an explicit start', () => {
    const preview = { eligible: [{ uuid: 'a' }, { uuid: 'b' }, { uuid: 'c' }], skipped: [{ uuid: 'd', reason: 'AUTH_REQUIRED' }] };
    const html = qualitySelectionBarHtml(preview, 2, 2);
    assert.match(html, /已选 2 个 · 最多 6 次请求/); assert.match(html, /每号最多 3 次请求/); assert.match(html, /不影响自动保持率/);
    assert.match(html, /全选可测（2）/); assert.match(html, /另有 1 个可测账号不在本页/);
    assert.match(html, /data-quality-action="start">/); assert.match(html, /data-quality-action="cancel-select"/);
    assert.match(qualitySelectionBarHtml(preview, 0, 2), /data-quality-action="start" disabled/);
    assert.match(qualitySelectionBarHtml(preview, 1, 2, true), /data-quality-action="start" disabled/);
    const retry = qualitySelectionBarHtml({ ...preview, requestsPerAccount: 12 }, 1, 3);
    assert.match(retry, /最多 12 次请求/); assert.match(retry, /失败题最多重试 3 次/); assert.doesNotMatch(retry, /不在本页/);
});

test('task bar shows progress while running and a tally once finished', () => {
    const running = qualityTaskBarHtml({ status: 'running', maxRequests: 6, accounts: [{ uuid: 'a', result: { kind: 'matched' } }, { uuid: 'b' }] });
    assert.match(running, /1 \/ 2 个完成/); assert.match(running, /aria-valuenow="1"/); assert.match(running, /排队 1/); assert.doesNotMatch(running, /检测中 \d/);
    const mixed = qualityTaskBarHtml({ status: 'running', maxRequests: 12, accounts: [{ uuid: 'a', status: 'running' }, { uuid: 'b', status: 'running' }, { uuid: 'c', status: 'queued' }, { uuid: 'd', result: { kind: 'matched' } }] });
    assert.match(mixed, /1 \/ 4 个完成 · 检测中 2 · 排队 1/); assert.match(running, /data-quality-action="cancel">取消剩余/);
    assert.match(qualityTaskBarHtml({ status: 'running', maxRequests: 6, accounts: [{ uuid: 'a' }] }, false, true), /正在确认取消/);
    const done = qualityTaskBarHtml({ status: 'finished', maxRequests: 9, accounts: [{ uuid: 'a', result: { kind: 'matched' } }, { uuid: 'b', result: { kind: 'matched' } }, { uuid: 'c', result: { kind: 'error' } }] });
    assert.match(done, /本次手测已结束/); assert.match(done, /Sol 归因 2 · 执行错误 1/); assert.match(done, /不计入自动保持率/); assert.match(done, /data-quality-action="dismiss"/);
});

test('automatic detail translates only known stage and reason and never invents legacy failure causes', () => {
    const item = { history: {}, records: [p(0, 'error', undefined, { stage: 'not_sent', reason: 'QUOTA_STALE' }), p(1, 'error', undefined, { stage: 'dispatch_failed', reason: 'TIMEOUT' })] };
    const html = qualityCardHtml(item);
    assert.match(html, /未发送 · 额度数据已过期/); assert.match(html, /发送失败 · 检测超时/);
    assert.doesNotMatch(qualityCardHtml({ history: {}, records: [p(0, 'error')] }), /检测超时|网络连接失败/);
    assert.doesNotMatch(qualityCardHtml({ history: {}, records: [p(0, 'error', undefined, { reason: 'raw-private-error' })] }), /raw-private-error/);
    assert.match(qualityPanelHtml({ latestAuto: { counts: { missing: 10 }, skippedCount: 27 } }), /跳过 27/);
});

test('monitor annotations and evidence gaps stay with the subject and the observed range', () => {
    const db=store();fleet(db);fleet(db,['one'],start+500);
    const original={id:'a',generation:'first',uuid:'same',segment:'s1',accountHash:'a'};
    db.register(original,start+110);db.annotate('same',{cohort:'watch',label:'first'});
    db.register({...original,id:'b',generation:'second',accountHash:'b'},start+120);
    assert.throws(()=>db.annotate('same',{generation:'first',cohort:'excluded'}),/IDENTITY_DRIFT/);
    db.annotate('same',{generation:'second',cohort:'excluded',label:'second'});
    const result=db.summary(start+500).identities;
    assert.equal(result[0].history.annotation.label,'first');
    assert.equal(result[1].history.annotation.label,'second');
    db.inputGap(start+270,'b');db.inputGap(start+460,'a');
    assert.equal(db.businessCoverageFor(start+110,start+400,start+500,'a'),true);
    assert.equal(db.businessCoverageFor(start+110,start+400,start+500,'b'),false);
    assert.equal(db.businessCoverageFor(start+110,start+480,start+500,'a'),false);
    db.inputGap(start+190);
    assert.equal(db.businessCoverageFor(start+110,start+400,start+500,'a'),false);
});

test('late unlocated business completions and stale control samples cannot prove an empty range', async () => {
    const {NativeQualityMonitor} = await import('../src/services/native-quality-monitor.js');
    const db=store();
    const now=start+800, id='a';
    const item={id,accountHash:'a',generation:'incarnation',segment:'s',uuid:'uuid-a'};
    const values=[{workerId:'one',boot:'boot',sequence:0,pending:0,inFlight:0,pendingHooks:0,spooled:0,dropped:0,pendingEvicted:0,pendingExpired:0,at:start+100,startedAt:start}];
    db.set('coverageSession',{startedAt:start});
    db.recordFleetWatermarks(values,start+100,start+100);db.register(item,start+200);
    values[0].at=now;
    db.recordFleetWatermarks(values,now,start+250);
    assert.equal(db.businessCoverageFor(start+200,start+300,now,id),false);
    db.recordFleetWatermarks(values,now,start+700);
    assert.equal(db.businessCoverageFor(start+200,start+300,now,id),true);
    const monitor=Object.assign(Object.create(NativeQualityMonitor.prototype),{store:db,now:()=>start+700});
    monitor.observeRuntimeMessage({hookName:'onRequestCompleted',eventId:'lost-terminal',createdAt:new Date(start+250).toISOString(),sourceWorkerId:'one',
        args:[{qualityBusinessStamp:{boot:'boot',sequence:1,workerId:'one',startedAt:start,at:start+250},
            requestAttempts:[{providerType:'openai-codex-oauth',providerUuid:'uuid-a',qualityGeneration:item.generation,qualitySegment:'s',
                attemptId:'synthetic',status:'success',outboundModel:'gpt-6-sol',qualityUsage:{input:1,output:1,cached:0}}]}]});
    values[0].sequence=1;
    db.recordFleetWatermarks(values,now,start+700);
    assert.equal(db.businessCoverageFor(start+200,start+300,now,id),false);
    assert.equal(db.businessCoverageFor(start+200,start+300,now,'unrelated'),true);
    values[0].at=start+16000;
    db.recordFleetWatermarks(values,start+16000,start+700);
    assert.equal(db.businessCoverageFor(start+200,start+300,start+16000,'unrelated'),false);
});
test('two consecutive valid observations can establish a baseline after earlier variability without discarding it', () => {
    const records=series('asssssssssssss');
    const history=qualityHistory(records);
    assert.equal(history.baselineAt,at(2));
    assert.equal(history.firstAnomalyAt,at(0));
    assert.equal(history.firstAfterBaseline,null);
    assert.equal(rate(records).retained,1);
    assert.equal(qualityHistory(records,{cohort:'excluded'}).baselineAt,null);
    const recurrent=series('aassssaa'+'s'.repeat(10));
    const h=qualityHistory(recurrent);
    assert.equal(h.baselineAt,at(3));
    assert.equal(h.firstAfterBaseline,at(6));
    assert.equal(rate(recurrent).anomalous,1);
    assert.equal(h.recurrences,1);
});

test('historical UUID aliases must not capture a replacement account label', () => {
    const db=store();
    const a={id:'a',accountHash:'a',generation:'agen',segment:'same',uuid:'u'};
    db.register(a,at(1));db.annotate('u',{cohort:'watch',label:'A'});
    db.register({id:'b',accountHash:'b',generation:'bgen',segment:'same',uuid:'u'},at(2));
    db.register({...a,uuid:'v'},at(2));
    db.annotate('u',{generation:'bgen',cohort:'excluded',label:'B'});
    assert.equal(db.get('current:u'),'bgen');
    const entries=db.summary(at(3)).identities;
    assert.equal(entries[0].history.annotation.label,'A');
    assert.equal(entries[1].history.annotation.label,'B');
});

import {currentQualityIdentity} from '../static/app/native-quality-monitor.js';

test('v2 diagnostics are bounded, rendered honestly, and cannot persist raw output or arbitrary fields', () => {
    const db = store();
    const safe = db.safeResult({ kind: 'invalid', reason: 'INVALID_OUTPUT', stage: 'invalid', diagnostics: [
        { challengeIndex: 1, stage: 'complete', expectedCount: 294, observedCount: 294, elapsedMs: 1500, transportMs: 1000, format: 'array', text: 'private-raw' },
        { challengeIndex: 2, stage: 'invalid', reason: 'INVALID_OUTPUT', detail: 'NUMBER_COUNT', expectedCount: 311, observedCount: 270, elapsedMs: 2500, transportMs: 2000, raw: 'private-raw' },
        { challengeIndex: 3, stage: 'private-raw', reason: 'private-raw', detail: 'private-raw', format: 'private-raw', observedCount: -1, elapsedMs: Infinity, transportMs: 86400001 }
    ], text: 'private-raw' });
    assert.doesNotMatch(JSON.stringify(safe), /private-raw|"text"|"raw"/);
    assert.deepEqual(safe.diagnostics[2], { challengeIndex: 3 });
    const html = qualityCardHtml({ history: {}, records: [p(0, 'invalid', undefined, safe)] });
    assert.match(html, /第 2 题/); assert.match(html, /数量 270\/311/); assert.match(html, /数量偏差超过 10%/);
    assert.match(html, /总耗时 2.5 秒/); assert.match(html, /请求耗时 2.0 秒/);
    assert.match(html, /剔除未知/); assert.doesNotMatch(html, /剔除 0/);
    assert.doesNotMatch(html, /private-raw/);
    const panel = qualityPanelHtml({ retention: [], transportLimits: { clientTimeoutMs: 90000 } });
    assert.match(panel, /300 秒/); assert.match(panel, /90 秒和 16 MiB/); assert.match(panel, /等槽 60 秒/);
    assert.match(panel, /全部历史策略/); assert.match(panel, /不代表当前策略单独保持率/);
});

test('display the real retry count and separate physical requests from completed questions', () => {
    const db = store();
    const result = db.safeResult({ kind: 'matched', dispatched: 6, completed: 3, diagnostics: [
        { challengeIndex: 2, stage: 'complete', attempts: 4, retryReasons: ['TIMEOUT','INVALID_OUTPUT','RESPONSE_TOO_LARGE','raw-secret'] },
        { challengeIndex: 3, stage: 'complete', attempts: 10, retryReasons: ['raw-secret'] }
    ] });
    const html = qualityCardHtml({history:{},records:[p(0,'matched',undefined,result)]});
    assert.match(html,/已发送 6 次 · 完成 3\/3 题/);
    assert.match(html,/重试 3 次/);
    assert.match(html,/上次响应超出大小限制/);
    assert.doesNotMatch(JSON.stringify(result),/raw-secret/);
    assert.equal(result.diagnostics[1].attempts,undefined);
});

test('v3 finite original/effective/removed counts and exact rejection reasons render without exposing any sequence', () => {
    const db = store();
    const safe = db.safeResult({ kind: 'invalid', stage: 'invalid', reason: 'DUPLICATE_OUTPUTS', dispatched: 2, completed: 1, diagnostics: [
        { challengeIndex: 1, stage: 'complete', observedCount: 302, effectiveCount: 300, removedCount: 2, expectedCount: 294,
            numbers: [123], normalizedText: 'private-sequence', raw: 'private-sequence' },
        { challengeIndex: 2, stage: 'invalid', reason: 'DUPLICATE_OUTPUTS', observedCount: 300, effectiveCount: 300, removedCount: 0, expectedCount: 311 },
        { challengeIndex: 3, effectiveCount: Infinity, removedCount: -1, expectedCount: 2097153, detail: 'private-sequence' }
    ] });
    assert.equal(safe.reason, 'DUPLICATE_OUTPUTS');
    assert.deepEqual(safe.diagnostics[2], { challengeIndex: 3 });
    assert.doesNotMatch(JSON.stringify(safe), /private-sequence|numbers|normalizedText|raw/);
    const html = qualityCardHtml({ history: {}, records: [p(0, 'invalid', undefined, safe)] });
    assert.match(html, /原始 302 · 有效 300\/294 · 剔除 2/);
    assert.match(html, /原始 300 · 有效 300\/311 · 剔除 0/);
    assert.match(html, /跨题数列完全相同/); assert.doesNotMatch(html, /private-sequence/);
    for (const [detail, label] of [['NUMBER_RANGE', '整数超出 1–355'], ['NUMBER_RANGE_LIMIT', '越界整数超过 1% 上限'],
        ['NUMBER_RANGE_ADJACENT', '越界整数相邻'], ['NUMBER_CONSTANT', '长数列全部相同'], ['NUMBER_PERIODIC', '长数列完全重复短周期']]) {
        const result = db.safeResult({ kind: 'invalid', diagnostics: [{ challengeIndex: 1, detail }] });
        assert.match(qualityCardHtml({ history: {}, records: [p(0, 'invalid', undefined, result)] }), new RegExp(label));
    }
    // New metadata reuses the existing wrapping, minmax grid at every width.
    const css = fs.readFileSync(new URL('../static/components/section-usage.css', import.meta.url), 'utf8');
    assert.match(css, /\.native-quality-job-row\s*\{[^}]*overflow-wrap: anywhere/);
    assert.match(css, /\.native-quality-step\s*\{[^}]*grid-template-columns: 3\.15rem minmax\(0,1fr\)/);
    const source = fs.readFileSync(new URL('../static/app/native-quality-monitor.js', import.meta.url), 'utf8');
    assert.match(source, /const summary = diagnostics\.length \? \[rankingInfo\(result\), resultReasons\[result\?\.reason\], resultCount\(result\)\]/);
    assert.match(source, /value\.split\(' · '\)\.map\(item => `<i class="native-quality-metric">\$\{escape\(item\)\}<\/i>`\)/);
});

for (const historicalPolicy of ['native-sol-v1-count5-complete', 'native-sol-v2-count10-normalized-complete', 'native-sol-v3-count10-filter1-exact-guards-complete']) test(`v4 preserves ${historicalPolicy} baseline and gaps without rewriting observations`, () => {
    const db = store();
    const old = { id: 'policy-old', uuid: 'u', generation: 'g', segment: 'old', accountHash: 'a' };
    const current = { ...old, id: 'policy-new', segment: 'new' };
    db.register(old, at(0));
    for (let i = 0; i < 12; i++) {
        db.db.prepare('INSERT INTO observations VALUES (?,?,?,?)').run(old.id, start + i * W, at(i), JSON.stringify({ kind: 'matched', prediction: QUALITY_MODEL, policy: historicalPolicy }));
    }
    const before = db.db.prepare('SELECT result FROM observations WHERE identity=? ORDER BY slot').all(old.id);
    db.register(current, at(12));
    db.observation(current.id, start + 12 * W, at(12), { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 });
    const snapshot = db.summary(at(13));
    assert.deepEqual(db.db.prepare('SELECT result FROM observations WHERE identity=? ORDER BY slot').all(old.id), before);
    assert.equal(snapshot.retentionScope, 'all_historical_segments');
    assert.equal(snapshot.identities.find(i => i.id === old.id).history.baselineAt, at(1));
    assert.equal(snapshot.identities.find(i => i.id === current.id).history.baselineAt, at(12));
    assert.deepEqual(snapshot.identities.find(i => i.id === old.id).policies, [historicalPolicy]);
    assert.equal(currentQualityIdentity(snapshot, 'u').id, current.id);
    // Simulate pre-fix gap records already stamped by the new service version.
    for (const [index, kind] of [[13, 'missing'], [14, 'error'], [15, 'cancelled']]) {
        db.db.prepare('INSERT INTO observations VALUES (?,?,?,?)').run(old.id, start + index * W, at(index), JSON.stringify({ kind, policy: snapshot.policy }));
    }
    const oldRowsWithGaps = db.db.prepare('SELECT result FROM observations WHERE identity=? ORDER BY slot').all(old.id);
    for (const [index, kind] of [[16, 'missing'], [17, 'error'], [18, 'cancelled']]) {
        db.observation(old.id, start + index * W, at(index), { kind, policy: 'untrusted-external-policy' });
        const stored = JSON.parse(db.db.prepare('SELECT result FROM observations WHERE identity=? AND slot=?').get(old.id, start + index * W).result);
        assert.equal(stored.policy, historicalPolicy);
    }
    const afterGaps = db.summary(at(19)), oldIdentity = afterGaps.identities.find(i => i.id === old.id);
    assert.deepEqual(oldIdentity.policies, [historicalPolicy]);
    assert.deepEqual(afterGaps.segments.find(s => s.segment === old.segment).policies, [historicalPolicy]);
    assert.deepEqual(afterGaps.identities.find(i => i.id === current.id).policies, [snapshot.policy]);
    assert.deepEqual(afterGaps.retention.find(r => r.hours === 24), snapshot.retention.find(r => r.hours === 24));
    assert.equal(oldIdentity.history.baselineAt, at(1));
    assert.equal(oldIdentity.records.filter(r => ['missing', 'error', 'cancelled'].includes(r.kind)).length, 6);
    assert.deepEqual(db.db.prepare('SELECT result FROM observations WHERE identity=? ORDER BY slot').all(old.id).slice(0, oldRowsWithGaps.length), oldRowsWithGaps);
    // A real complete result under a different policy is a conflict, not a gap.
    db.observation(old.id, start + 19 * W, at(19), { kind: 'matched', prediction: QUALITY_MODEL, dispatched: 3, completed: 3 });
    const conflict = db.summary(at(20));
    assert.deepEqual(conflict.identities.find(i => i.id === old.id).policies, [historicalPolicy, snapshot.policy]);
    assert.deepEqual(conflict.segments.find(s => s.segment === old.segment).policies, [historicalPolicy, snapshot.policy]);
});
test('excluded subject retains cohort across both UUID and policy change, later owner is independent',()=>{
    const db=store();
    const account={id:'alpha',uuid:'u',generation:'subject-1',segment:'old',accountHash:'alpha'};
    db.register(account,at(0));
    db.annotate('u',{cohort:'excluded',label:'Test-1'});
    db.register({...account,id:'beta',generation:'subject-2',segment:'other',accountHash:'beta'},at(1));
    db.register({...account,id:'alpha2',uuid:'v',segment:'new'},at(1));
    for(let i=1;i<13;i++){
        db.observation('beta',start+i*W,at(i),{kind:'mismatch',prediction:'other',probability:.7});
        db.observation('alpha2',start+i*W,at(i)+10,{kind:'matched',prediction:QUALITY_MODEL,probability:.7});
        db.observation('alpha',start+i*W,at(i)+50,{kind:'matched',prediction:QUALITY_MODEL,probability:.7});
    }
    const snapshot=db.summary(at(13));
    assert.equal(snapshot.retention[0].matured,0);
    const a=currentQualityIdentity(snapshot,'v'),b=currentQualityIdentity(snapshot,'u');
    assert.equal(a.segment,'new');assert.equal(a.history.annotation.label,'Test-1');
    assert.equal(a.history.baselineAt,null);assert.equal(a.history.annotation.cohort,'excluded');
    assert.equal(b.generation,'subject-2');assert.equal(b.history.state,'anomalous');
    assert.notEqual(b.history.annotation.cohort,'excluded');
    assert.equal(currentQualityIdentity({...snapshot,currentBindings:{}},'u'),undefined);
    db.annotate('u',{cohort:'watch',generation:'subject-2',label:'second'});
    assert.equal(currentQualityIdentity(db.summary(at(13)),'v').history.annotation.label,'Test-1');
});
test('first historical exposure remains fixed while the later normal cohort accumulates its own exposure',()=>{
    const db=store(),item={id:'a',uuid:'u',generation:'subject',segment:'s',accountHash:'a'};
    db.register(item,at(0)-1);
    for(let i=0;i<7;i++){
        const result = i === 0 ? { kind: 'low_confidence', prediction: QUALITY_MODEL, probability: .6 }
            : [1,5,6].includes(i) ? { kind: 'mismatch', prediction: 'other', probability: .61 }
            : { kind: 'matched', prediction: QUALITY_MODEL, probability: .61 };
        db.observation('a', start+i*W, at(i), result);
        db.recordBusiness([{id:'b'+i,identity:'a',at:at(i)+1,input:2,output:1,cached:1}],{id:'m'+i,at:at(i)+2});
    }
    for (const i of [2,4,6,10]) {
        const row=db.summary(at(i)).identities[0];
        assert.equal(row.exposure.requests,1);
        assert.equal(row.exposure.cutoff,at(1));
        assert.equal(row.history.baselineAt, at(2));
        if(i>5) {assert.equal(row.afterBaselineExposure.requests,3);assert.equal(row.afterBaselineExposure.cutoff,at(5));}
    }
});
test('live binding check never substitutes a previous account or another policy for the card',async()=>{
    const {NativeQualityMonitor}=await import('../src/services/native-quality-monitor.js');
    const snapshot={identities:[{generation:'a',segment:'s',uuids:['u']}],currentBindings:{u:{generation:'a',segment:'s'}}};
    for(const [fresh,expected] of [[{uuid:'u',generation:'a',segment:'s'},true],[{uuid:'u',generation:'a',segment:'moved'},false],
        [{uuid:'u',generation:'b',segment:'s'},false],[null,false]]){
        const view=await NativeQualityMonitor.prototype.currentStatus.call({status:()=>structuredClone(snapshot),
            discover:async()=>({identities:fresh?[fresh]:[]})});
        assert.equal(Boolean(currentQualityIdentity(view,'u')),expected);
    }
});


test('a manual history read failure does not discard verified live bindings', async () => {
    const { NativeQualityMonitor } = await import('../src/services/native-quality-monitor.js');
    const binding = { uuid: 'current', generation: 'g1', segment: 's1' };
    const view = await NativeQualityMonitor.prototype.currentStatus.call({
        status: () => ({ currentBindings: { current: binding }, manualJobs: [] }),
        discover: async () => ({ identities: [binding] }),
        manual: { retainedFor() { throw new Error('unavailable'); } }
    });
    assert.deepEqual(view.currentBindings.current, binding);
    assert.equal(view.retainedManualUnavailable, true);
    assert.equal(view.retainedManual, undefined);
});

test('remembered task rows cannot cross account generation or policy bindings', async () => {
    const { currentQualityTaskRow } = await import('../static/app/native-quality-monitor.js');
    const row = { uuid: 'u', generation: 'g1', segment: 's1', status: 'finished', result: { kind: 'mismatch' } };
    const task = { source: 'manual', status: 'finished', accounts: [row] };
    assert.equal(currentQualityTaskRow(task, 'u', { generation: 'g1', segment: 's1' }), row);
    for (const subject of [null, {}, { generation: 'g2', segment: 's1' }, { generation: 'g1', segment: 's2' }]) {
        assert.equal(currentQualityTaskRow(task, 'u', subject), undefined);
    }
    assert.equal(currentQualityTaskRow(task, 'other', { generation: 'g1', segment: 's1' }), undefined);
    assert.equal(currentQualityTaskRow(null, 'u', { generation: 'g1', segment: 's1' }), undefined);
});

test('a manual result stays visible after another task, and only a newer observation replaces it', () => {
    const subject = { generation: 'g1', segment: 's1' };
    const row = (uuid, kind, at, extra = {}) => ({ uuid, ...subject, status: 'finished', at, result: { kind }, ...extra });
    const older = { id: 'old', startedAt: 1000, accounts: [row('w8', 'matched', 2000), row('koc', 'low_confidence', 2100)] };
    const newer = { id: 'new', startedAt: 5000, accounts: [row('koc', 'matched', 6000)] };
    // Newest job first, as the server lists them: the single-account job must not hide the earlier batch.
    const snapshot = { manualJobs: [newer, older] };
    assert.equal(latestManualRow(snapshot, 'w8', subject).job.id, 'old');
    assert.equal(latestManualRow(snapshot, 'koc', subject).job.id, 'new');
    assert.equal(latestManualRow(snapshot, 'koc', { generation: 'g2', segment: 's1' }), undefined);
    assert.equal(latestManualRow(snapshot, 'koc', null), undefined);
    // "No capacity" says nothing about the account, so it must not hide an earlier real result.
    const idle = { id: 'idle', startedAt: 9000, accounts: [row('w8', 'capacity', 9500)] };
    assert.equal(latestManualRow({ manualJobs: [idle, older] }, 'w8', subject).job.id, 'old');

    const manual = latestManualRow(snapshot, 'w8', subject);
    assert.deepEqual({ ...qualityBadgeState({ latest: undefined, eligibleUnobserved: false, manual }) }, { label: '手测·匹配', tone: 'good', source: 'manual', at: 2000 });
    const auto = (kind, atMs) => ({ records: [p(0, kind, undefined, { at: atMs })], history: { lastObservation: { at: atMs, kind }, state: kind === 'matched' ? 'normal' : kind === 'mismatch' ? 'anomalous' : 'unknown' } });
    assert.equal(qualityBadgeState({ latest: auto('error', 1500), manual }).label, '手测·匹配');
    const newerAuto = qualityBadgeState({ latest: auto('error', 3000), manual });
    assert.equal(newerAuto.label, '手测·匹配'); assert.equal(newerAuto.source, 'manual');
    const newerConclusion = qualityBadgeState({ latest: auto('mismatch', 3000), manual });
    assert.equal(newerConclusion.label, '降智'); assert.equal(newerConclusion.source, 'auto');
    assert.equal(qualityBadgeState({ latest: undefined, eligibleUnobserved: true }).label, '未测');
});

test('a running task shows queued accounts separately from the one being tested', () => {
    const task = { status: 'running' };
    assert.equal(qualityBadgeState({ task, taskRow: { status: 'running' } }).label, '检测中…');
    assert.equal(qualityBadgeState({ task, taskRow: { status: 'queued' } }).label, '排队中');
    assert.equal(qualityBadgeState({ task: { status: 'finished' }, taskRow: { status: 'finished' } }).label, '手测·未完成');
});

test('quiet polling ignores exposure counters but sees every visible change', () => {
    const base = () => ({ enabled: true, available: true, at: 1, manualJobs: [{ id: 'j', accounts: [{ uuid: 'a', status: 'running' }] }],
        identities: [{ id: 'i', uuids: ['a'], generation: 'g', segment: 's', records: [], history: { state: 'pending' }, exposure: { requests: 10, input: 100 } }] });
    const first = qualityViewSignature(base(), { status: 'running' });
    const moved = base(); moved.at = 2; moved.identities[0].exposure = { requests: 99, input: 5000 };
    assert.equal(qualityViewSignature(moved, { status: 'running' }), first);
    const finished = base(); finished.manualJobs[0].accounts[0] = { uuid: 'a', status: 'finished', result: { kind: 'matched' } };
    assert.notEqual(qualityViewSignature(finished, { status: 'running' }), first);
    const observed = base(); observed.identities[0].history = { state: 'normal', lastObservation: { at: 5, kind: 'matched' } };
    assert.notEqual(qualityViewSignature(observed, { status: 'running' }), first);
    assert.notEqual(qualityViewSignature(base(), { status: 'finished' }), first);
});
