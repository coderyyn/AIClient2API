#!/usr/bin/env node
// Deliberately imports only Node builtins and the pure local simulation model.
import { readFile, writeFile, stat, realpath } from 'node:fs/promises';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { candidate, simulate, syntheticEvents, validateEvents, SCENARIOS } from './luna-capacity-model.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const hash = value => createHash('sha256').update(value).digest('hex');
const PHASES = ['current', 'phase1', 'phase2'];
const HELP = `Offline Luna candidate/shadow simulator (no requests, no real clock, cost 0)
node scripts/ops/luna-capacity.js [--scenario all|${SCENARIOS.join('|')}]
  [--phase all|current|phase1|phase2] [--events tests/luna-capacity-events.jsonl]
  [--out outputs/luna-local-20261215/luna-capacity-results.json] [--report docs/luna-capacity-results.md]
  [--trace] [--require-target]
Defaults: all synthetic scenarios and all three phases; writes JSON to stdout.
Input: explicitly supplied local sanitized JSONL under tests/ or scripts/ops/, basename
luna-capacity-*.jsonl, <=16 MiB, strict schema; never point this tool at production data.
Output files are restricted to the shown directories and luna-capacity-* basenames.
Exit 0: model invariants hold, NOT a capacity approval; 2: --require-target unmet;
3: invariant failure; 1: invalid input/IO/arguments. No production authorization implied.
`;

export function parseArgs(argv) {
    const opts = { scenario: 'all', phase: 'all', trace: false, requireTarget: false };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === '--help' || key === '-h') { opts.help = true; continue; }
        if (key === '--trace') { opts.trace = true; continue; }
        if (key === '--require-target') { opts.requireTarget = true; continue; }
        if (!['--scenario', '--phase', '--events', '--out', '--report'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('Invalid arguments; use --help');
        opts[key.slice(2)] = argv[++i];
    }
    if (!['all', ...SCENARIOS].includes(opts.scenario) || !['all', ...PHASES].includes(opts.phase)) throw new Error('Invalid scenario/phase; use --help');
    if (opts.events && opts.scenario === 'all') opts.scenario = 'baseline';
    return opts;
}

export function checkedPath(value, type) {
    if (typeof value !== 'string' || /^(?:\\\\|\/\/|[a-z]+:\/\/)/i.test(value)) throw new Error('Only scoped local artifact paths are allowed');
    const path = resolve(ROOT, value);
    const folder = type === 'report' ? 'docs' : 'outputs/luna-local-20261215';
    const allowedDirs = type === 'events' ? [resolve(ROOT, 'tests'), resolve(ROOT, 'scripts/ops')] : [resolve(ROOT, folder)];
    const ext = type === 'events' ? 'jsonl' : type === 'report' ? 'md' : 'json';
    if (!allowedDirs.includes(dirname(path)) || !new RegExp(`^luna-capacity-[a-zA-Z0-9_-]+\\.${ext}$`).test(basename(path))) {
        throw new Error('Artifact path outside the allowed luna-capacity scope');
    }
    return path;
}

async function assertRealScope(path, existing) {
    // Reject junction/symlink escapes before reading event bytes or writing output.
    const realParent = await realpath(dirname(path));
    if (realParent.toLowerCase() !== dirname(path).toLowerCase()) throw new Error('Artifact directory resolves outside its lexical scope');
    try {
        const actual = await realpath(path);
        if (actual.toLowerCase() !== path.toLowerCase()) throw new Error('Artifact symlinks are not allowed');
    } catch (error) { if (existing || error.code !== 'ENOENT') throw error; }
}

export async function loadEvents(pathValue) {
    const path = checkedPath(pathValue, 'events');
    await assertRealScope(path, true);
    const info = await stat(path);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('Events must be a local file <=16 MiB');
    const bytes = await readFile(path);
    let events;
    try { events = bytes.toString('utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
    catch { throw new Error('Invalid sanitized JSONL (input text suppressed)'); }
    validateEvents(events);
    return { events, sha256: hash(bytes) };
}

function targetMet(result) {
    return result.classes.luna.offered === 18000 && result.classes.luna.completed === 18000
        && result.lunaMinutes.every(m => m.offered === 600 && m.completed === 600)
        && result.invariants.conservation && !result.invariants.violations.length && result.invariants.outstandingSlots === 0;
}
const shown = n => n === null ? '—' : String(n);
export function markdownReport(bundle) {
    const synthetic = bundle.input.mode === 'deterministic-synthetic';
    const lines = [
        '# Luna 离线分流候选与影子验证', '',
        '**仅离线合成/脱敏事件重放，不是真实压测，也不构成配置灰度或生产变更授权。**', '',
        `模型版本：${bundle.modelVersion}；来源基线：${bundle.sourceBaseline}；输入：${bundle.input.mode}。`, '',
        `模型 SHA-256：\`${bundle.fingerprints.model}\`；CLI SHA-256：\`${bundle.fingerprints.cli}\`。`, '',
        synthetic
            ? '每个合成场景持续 30 个虚拟分钟，每分钟 600 条新 Luna，共 18,000 条。额外文本假设每 15 秒同时到达 20 条，每条 10 秒。图片与检测另计。'
            : '本次回放使用外部脱敏事件。分母以实际到达为准，不能假定输入覆盖连续 30 分钟或达到每分钟 600 条。', '',
        '## 候选与口径', '',
        '|代号|Luna|非Luna/图片|总槽|相对权重|普通非Luna文本|',
        '|---|---:|---:|---:|---:|---|',
        ...candidate('phase1').accounts.map(a => `|${a.id}|${a.luna}|${a.nonLuna}|${a.total}|${a.weight}|${a.nonLunaText ? '开' : '关'}|`), '',
        '- 一期总槽 214；二期只将 A/C 六个账号的 Luna 和总槽各 +2，总槽 226；非Luna、权重与其余账号保持相同。',
        '- current 复用 12 月 15 日配置快照的限制。九号总槽合计 64，B3/B4/D1 总槽不限，所有账号均未设置分组上限，权重均为 1。三组使用相同的模型安全策略。',
        '- 普通首发先比较在途数，再以平滑权重近似同负载时的排序。权重不等于承接比例。显式偏好、分组容量和健康度会影响结果。',
        '- 图片与探测均占非Luna分组槽、该号总槽和共享上限，可用全池；探测全池最多4、每号1，只用正常/重试业务分配后的空槽，不排队。普通文本开关不影响探测资格。',
        '- 每号滚动60秒最多180次实际尝试（包含图片、探测与重试）；共享总槽同时约束全部请求。普通非Luna文本只允许 A1/A2/B1。',
        '- 从入口起算110秒总预算，读体不占上游槽但消耗总预算；50秒读体后可发送，110秒仍未读完时零发拒绝。完成/取消/超时同毫秒时保守优先取消/超时。',
        '- 首次40秒是首次上游发送后的完成检查，并非首字超时；已经输出或标记不可重放则继续等完整结束/110秒。安全且有不同出口空槽及重试预算时才取消旧尝试换号。第二次无额外40秒计时。',
        '- 最多一次安全换号，文本且无可见输出才可换；图片和探测不自动重放。同一请求所有尝试共用110秒预算；故障尝试没有完成响应也不能算成功。',
        '- 正常业务先于重试，再于探测；显式故障重试等待可用不同账号/出口；40秒主动换号只有替代号可立即接手才释放原号。',
        '- 回放使用固定预算。滚动一分钟内全池允许 60 次重试，每个目标出口允许 18 次。重试并发全池 4、每出口 2，至少保留 1 个正常槽。A/B/C/D 是合成出口。',
        '- 入口未结束请求（含读体、排队及运行）最多1200；每次就绪/重试排队最多20秒，过期以queue_budget_exhausted明确失败，避免排队占尽完整交付预算。此20秒为离线降级假设，非已实现业务配置。RPM/健康恢复唤醒最多1秒离散误差。',
        '- complete 表示合成的非空且有效终止业务响应；残缺HTTP200、invalid_terminal、empty、truncated、partial_failure均失败；这里没有执行真实协议解析。', '',
        '## 对照结果', '',
        '下表分母均为新 Luna；完整率 = 完成/到达。接纳后失败与入口拒绝分开。队列P95只含实际开始的尝试，未发出的排队失败另列在JSON；尾耗时另分完整成功与全部终态。', '',
        '|场景|容量|到达|接纳|完整|失败|拒绝|完整率|队列P95 ms|成功P99 ms|成功最大 ms|终态P99 ms|尝试/到达|全池峰槽|600完整目标|',
        '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|'
    ];
    for (const r of bundle.results) {
        const s = r.classes.luna;
        lines.push(`|${r.scenario}|${r.phase}|${s.offered}|${s.admitted}|${s.completed}|${s.failed}|${s.rejected}|${shown(s.completionPerOffered)}|${shown(s.queueP95Ms)}|${shown(s.completedP99Ms)}|${shown(s.completedMaxMs)}|${shown(s.terminalP99Ms)}|${shown(s.attemptAmplificationPerOffered)}|${r.peaks.total}|${r.targetMet ? '满足模型条件' : '未达成'}|`);
    }
    lines.push('', '## 额外负载与守恒', '', '|场景|容量|非Luna完成/到达|图片完成/到达|探测完成/到达|探测拒绝|全池重试滚动峰值|探测峰槽|超限/泄漏条数|', '|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of bundle.results.filter(r => r.phase === 'phase1' || bundle.results.length === 1)) lines.push(`|${r.scenario}|${r.phase}|${r.classes.nonLuna.completed}/${r.classes.nonLuna.offered}|${r.classes.image.completed}/${r.classes.image.offered}|${r.probe.completed}/${r.probe.offered}|${r.probe.rejected}|${r.retries.maxRollingGlobal}|${r.peaks.probe}|${r.invariants.violations.length}|`);
    lines.push('', '## 无法完成的原因', '', '|场景|容量|Luna接纳后失败原因|Luna拒绝原因|', '|---|---|---|---|');
    for (const r of bundle.results.filter(r => r.phase === 'phase1' || bundle.results.length === 1)) lines.push(`|${r.scenario}|${r.phase}|${JSON.stringify(r.classes.luna.failureReasons)}|${JSON.stringify(r.classes.luna.rejectionReasons)}|`);
    const baseline = bundle.results.find(r => r.scenario === 'baseline' && r.phase === 'phase1');
    const images = bundle.results.find(r => r.scenario === 'images_probes' && r.phase === 'phase1');
    if (baseline) {
        lines.push('', '## 本次模型结论', '',
            `- 一期在基准完成${baseline.classes.luna.completed}/${baseline.classes.luna.offered}新Luna，额外文本完成${baseline.classes.nonLuna.completed}/${baseline.classes.nonLuna.offered}；Luna尝试/到达${baseline.classes.luna.attemptAmplificationPerOffered}，队列P95 ${baseline.classes.luna.queueP95Ms}ms，成功P99 ${baseline.classes.luna.completedP99Ms}ms。`,
            baseline.targetMet === true && targetMet(baseline)
                ? '- 在本次输入下，每个到达分钟均有 600 条新 Luna 请求，排干后全部完整交付。实际吞吐仍需独立验证。'
                : '- 本次输入未满足连续 30 分钟、每分钟 600 条新 Luna 且排干后全部完整交付的验证条件。',
            '- B 组占 124/214 个总槽。假设各号每次占槽 13.49 秒，按每号 180 RPM 封顶且忽略其他业务，全 B 停用后一期 90 槽约能承接 367 次尝试/分钟，二期 102 槽约为 420 次。二期仍需故障降级。');
        if (images) lines.push(`- 图片/探测并发场景：Luna完整${images.classes.luna.completed}/${images.classes.luna.offered}，图片${images.classes.image.completed}/${images.classes.image.offered}，探测${images.probe.completed}/${images.probe.offered}（其余${images.probe.rejected}因无共享空槽跳过），全池峰槽${images.peaks.total}。`);
        for (const scenario of ['b_reset', 'b_expiry', 'congestion']) {
            const a = bundle.results.find(r => r.scenario === scenario && r.phase === 'phase1');
            const b = bundle.results.find(r => r.scenario === scenario && r.phase === 'phase2');
            if (a && b) lines.push(`- ${scenario}：一期完整${a.classes.luna.completed}/${a.classes.luna.offered}，二期${b.classes.luna.completed}/${b.classes.luna.offered}；差额${b.classes.luna.completed - a.classes.luna.completed}条。失败分母和其他业务影响见上表，不将已接纳当作成功。`);
        }
    }
    if (!synthetic) return lines.concat('', '仅对这份脱敏输入负责。完整率不代表生产可用率，未授权上线。', '').join('\n');
    lines.push('', '## 解释与放行边界', '',
        '- 历史168/200是同时占槽数量P95/P99，非秒；非L峰20也是并发。上午11个600+高分钟每新Luna累计尝试秒数均值13.49/P50 13.37/P95 21.49，下午8个分钟12.32/11.68/20.10；尝试次数约1。基准将这些分钟级聚合数近似为单次请求服务时间分布，不能恢复真实请求分布/相关性或真实峰值。',
        '- 可复算分布：1000个等权样本，排序0–499从low线性到P50，500–949从P50线性到P95，950–999从P95线性到假设上端26s（下午25s）。low = 2×(1000×mean−450×(P50+P95)/2−50×(P95+high)/2)/500−P50；四舍五入到毫秒，顺序按(i×73)%1000打散。',
        '- extreme_tail单列5%请求需要180/240秒，纯故障假设；不混入正常基准。admission_burst每分钟600条同时到达且需要240秒，验证入口拥塞拒绝/排空；两种极端不能视作历史负载。',
        '- B重置场景为10–15分钟突发不可用，原有请求按是否已输出决定能否安全换号；B临期为8分钟权重降至1/4、8分10秒停止新分配（预留110秒），15分钟恢复。D出口故障也在10–15分钟；热点场景80%请求偏好D1，允许受限后回落。',
        '- 图片场景另加30图片/分钟（30秒服务）、48探测/分钟（每15秒全池各一次、每次4秒），属于比非L峰20更强的额外压力；slow_body 10%读体50秒，其中1%读体115秒；disconnect 10%安排取消（较早成功则取消失效）；retry_storm 25%首尝试安全故障；congestion将Luna服务时间乘4。',
        '- completion_check 场景5% Luna 首内容55秒、完整65秒，其中一半标记不可重放，另一半可在40秒安全换号；仅测试GPT-6 Luna抽象行为。5.6 Luna的55秒首内容规则明确不属模拟范围。',
        '- JSON保留每号峰值/RPM、A/B/C/D组累计占槽秒、每分钟Luna到达队列的完整分母、完整与终态尾延迟、重试拒绝原因和超限/泄漏证据；组利用率以30分钟静态总槽作分母，含尾部排空占槽，未修正健康停用时间。',
        '- 运行时两个开关默认均为 off。启用后的默认动态预算为每 60 秒 floor(窗口新请求数 × 0.1) + 1 次重试，详见[出口与预算说明](luna-retry-guard.md)。',
        '- 固定预算在启动期可能偏宽，稳定 600 次/分时少 1 次。回放预设故障和恢复时刻，未模拟动态熔断、半开和跨进程预留，也不读取开关状态。',
        '- 运行时 110 秒上限只覆盖非流式 Luna 号池业务。回放简化为全部类别统一用 110 秒，40 秒完成检查只用于 GPT-6 Luna。真实重放必须核实协议事件和副作用。',
        '- 真实路径仍需验证：Redis多worker原子租约/TTL、跨进程取消传播、真实不同出口、健康状态收敛、网络上传/流式背压、协议完整结束解析、真实图片计槽与取消、重试记账。工具未导入业务代码，没有连接服务、真实账号或生产文件。',
        '- 目标判定要求每分钟到达600新Luna、30分钟18000条全部完整且守恒/无超限/无泄漏；cohort完成按到达分钟统计并允许110秒尾部排空，wall-minute完成另列，避免用排空后的总量伪称每分钟即时交付。',
        '', '**结论：仅可据此审查候选与暴露反例；离线无超限/无泄漏不等于真实实现已具备这些保证，也不授予灰度或上线权限。**', '');
    return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
    const opts = parseArgs(argv);
    if (opts.help) { process.stdout.write(HELP); return 0; }
    const out = opts.out ? checkedPath(opts.out, 'out') : null;
    const report = opts.report ? checkedPath(opts.report, 'report') : null;
    if (out) await assertRealScope(out, false);
    if (report) await assertRealScope(report, false);
    const input = opts.events ? await loadEvents(opts.events) : null;
    const scenarios = opts.scenario === 'all' ? SCENARIOS : [opts.scenario];
    const phases = opts.phase === 'all' ? PHASES : [opts.phase];
    const fingerprints = {
        model: hash(await readFile(new URL('./luna-capacity-model.js', import.meta.url))),
        cli: hash(await readFile(new URL('./luna-capacity.js', import.meta.url)))
    };
    const results = [];
    for (const scenario of scenarios) {
        const events = input?.events || syntheticEvents(scenario);
        for (const phase of phases) {
            const result = simulate({ events, scenario, phase, trace: opts.trace });
            results.push({ ...result, inputSha256: input?.sha256 || hash(JSON.stringify(events)), targetMet: targetMet(result) });
        }
    }
    const bundle = { modelVersion: results[0].model, sourceBaseline: '44eba4a6',
        input: { mode: input ? 'explicit-sanitized-events' : 'deterministic-synthetic', ...(input ? { sha256: input.sha256 } : {}) },
        fingerprints, exitSemantics: '0=invariants-only; 2=requested-complete-target-unmet; 3=invariant-failure', results };
    const json = JSON.stringify(bundle, null, 2) + '\n';
    if (out) await writeFile(out, json, 'utf8'); else process.stdout.write(json);
    if (report) await writeFile(report, markdownReport(bundle), 'utf8');
    if (results.some(r => !r.invariants.conservation || r.invariants.outstandingSlots || r.invariants.violations.length)) return 3;
    if (opts.requireTarget && results.some(r => !r.targetMet)) return 2;
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().then(code => { process.exitCode = code; }).catch(error => {
        // IO messages can contain user paths; JSON parser errors can contain input.
        const safe = error.code ? `Local artifact IO failed (${error.code})` : error.message;
        process.stderr.write(`luna-capacity: ${safe}\n`); process.exitCode = 1;
    });
}
