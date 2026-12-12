import crypto from 'node:crypto';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { analyzeModelTraceOutputs, loadModelTraceBank, modelTraceChallenges, MODELTRACE_BANK_VERSION } from './modeltrace.js';
import { getRequestAttempts } from '../../utils/request-attempts.js';
import requestContext from '../../utils/context.js';
import { REQUEST_ABORT_SIGNAL } from '../../runtime/request-abort.js';
import { closeProviderLeaseScope } from '../../runtime/provider-lease-scope.js';

const TEST_VERSION = 'gpt-diagnostics-v4';
const MAX_TARGETS = 10;
const CHALLENGE_TIMEOUT_MS = 300_000;
// 每个凭据固定对这组模型逐一执行 ModelTrace 归因，前端不再选择模型。
export const FIXED_MODELS = Object.freeze(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']);
const TESTS = Object.freeze({
    modeltrace: Object.freeze({ label: 'ModelTrace', requestCount: modelTraceChallenges().length, maxOutputTokensPerRequest: 8192 })
});
const DEFAULT_TESTS = Object.keys(TESTS);
function diagnosticAbort(reason) {
    return Object.assign(new Error(reason === 'timeout' ? 'Diagnostic probe timed out' : 'Diagnostic run cancelled'), {
        name: 'AbortError', code: reason === 'timeout' ? 'DIAGNOSTIC_TIMEOUT' : 'DIAGNOSTIC_CANCELLED',
        statusCode: reason === 'timeout' ? 504 : 499, skipRetry: true, skipErrorCount: true
    });
}
// 并发上限：全局与单凭据，避免单个凭据被瞬间打满触发上游限流。
export const GLOBAL_CONCURRENCY = 8;
export const PER_CREDENTIAL_CONCURRENCY = 3;

function createLimiter(limit) {
    let running = 0;
    const waiting = [];
    return async task => {
        if (running >= limit) await new Promise(resolve => waiting.push(resolve));
        else running += 1;
        try { return await task(); } finally {
            // 有等待者时直接移交名额，避免唤醒间隙被新调用抢占而超限。
            const next = waiting.shift();
            if (next) next(); else running -= 1;
        }
    };
}

function validateTests(tests = DEFAULT_TESTS) {
    if (!Array.isArray(tests) || !tests.length) {
        throw Object.assign(new Error('Select at least one supported diagnostic test'), { statusCode: 400 });
    }
    const unsupported = tests.filter(test => !Object.hasOwn(TESTS, test));
    if (unsupported.length) {
        throw Object.assign(new Error(`Unsupported diagnostic tests: ${unsupported.join(', ')}`), { statusCode: 400 });
    }
    return [...new Set(tests)];
}

function safeId(value) { return String(value || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120); }
function extractText(value, seen = new Set()) {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object' || seen.has(value)) return '';
    seen.add(value);
    if (typeof value.output_text === 'string') return value.output_text;
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return value.content.map(item => extractText(item, seen)).join('');
    if (Array.isArray(value.output)) return value.output.map(item => extractText(item, seen)).join('');
    if (Array.isArray(value.choices)) return value.choices.map(item => extractText(item?.message || item?.delta || item, seen)).join('');
    // Codex/Responses 非流式适配器返回 SSE 终结事件信封 { type: 'response.completed', response: {...} }，
    // 必须先下钻信封，否则兜底遍历会把事件名 type 当成回答文本。
    if (value.response && typeof value.response === 'object') return extractText(value.response, seen);
    for (const item of Object.values(value)) {
        const text = extractText(item, seen);
        if (text) return text;
    }
    return '';
}

function responseModel(value, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    if (typeof value.model === 'string' && value.model.trim()) return value.model.trim();
    for (const item of Object.values(value)) {
        const model = responseModel(item, seen);
        if (model) return model;
    }
    return null;
}

function reasoningTokens(value) {
    const usage = value?.usage || value?.response?.usage || {};
    return Number(usage.output_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? usage.reasoningTokens ?? 0) || 0;
}

function buildRequest(providerType, model, prompt, maxOutputTokens = 4096) {
    if (String(providerType).includes('codex') || String(providerType).includes('responses')) {
        return {
            model,
            stream: false,
            store: false,
            max_output_tokens: maxOutputTokens,
            input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }]
        };
    }
    return { model, stream: false, max_tokens: maxOutputTokens, messages: [{ role: 'user', content: prompt }] };
}

function findProviderType(manager, uuid, providerConfig) {
    if (providerConfig?.MODEL_PROVIDER || providerConfig?.providerType || providerConfig?.type) {
        return providerConfig.MODEL_PROVIDER || providerConfig.providerType || providerConfig.type;
    }
    for (const [type, entries] of Object.entries(manager?.providerStatus || {})) {
        if (entries.some(item => item.uuid === uuid)) return type;
    }
    return null;
}

class DiagnosticStore {
    constructor({ dir = path.join(process.cwd(), 'configs', 'gpt-diagnostics'), retentionDays = 35 } = {}) {
        this.dir = dir;
        this.retentionDays = Math.max(1, Number(retentionDays) || 35);
        this.runs = new Map();
    }
    async init() {
        await fs.mkdir(this.dir, { recursive: true });
        for (const name of await fs.readdir(this.dir).catch(() => [])) {
            if (!/^run-.*\.json$/.test(name)) continue;
            try {
                const run = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8'));
                if (['queued', 'running'].includes(run.status)) {
                    run.status = 'interrupted'; run.completedAt = new Date().toISOString();
                    await this.save(run);
                }
                this.runs.set(run.runId, run);
            } catch {}
        }
        await this.cleanup();
        return this;
    }
    async save(run) {
        this.runs.set(run.runId, run);
        const target = path.join(this.dir, `run-${safeId(run.runId)}.json`);
        const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(temp, JSON.stringify(run, null, 2), { encoding: 'utf8', mode: 0o600 });
        await fs.rename(temp, target);
    }
    list() { return [...this.runs.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))); }
    get(id) { return this.runs.get(id) || null; }
    async cleanup(now = new Date()) {
        const cutoff = now.getTime() - this.retentionDays * 86400_000;
        for (const [id, run] of this.runs) {
            if (Date.parse(run.createdAt) >= cutoff) continue;
            await fs.rm(path.join(this.dir, `run-${safeId(id)}.json`), { force: true });
            if (run.artifactDir) await fs.rm(run.artifactDir, { recursive: true, force: true });
            this.runs.delete(id);
        }
    }
}

export class GptDiagnosticsRunner {
    constructor({ dir, retentionDays = 35, providerManager = null, adapterFactory = null, recordProbe = null,
        challengeTimeoutMs = CHALLENGE_TIMEOUT_MS } = {}) {
        this.store = new DiagnosticStore({ dir, retentionDays });
        this.providerManager = providerManager;
        this.adapterFactory = adapterFactory;
        this.recordProbe = recordProbe;
        this.queue = [];
        this.active = null;
        this.cancelled = new Set();
        this.probeControllers = new Map();
        this.challengeTimeoutMs = Number.isFinite(challengeTimeoutMs) && challengeTimeoutMs > 0 ? challengeTimeoutMs : CHALLENGE_TIMEOUT_MS;
    }
    async init() { await this.store.init(); return this; }
    capabilities() {
        const { requestCount, maxOutputTokens } = this.estimate({ targets: [{}] });
        return {
            testVersion: TEST_VERSION, maxTargets: MAX_TARGETS, models: [...FIXED_MODELS],
            defaultTests: [...DEFAULT_TESTS],
            tests: Object.entries(TESTS).map(([id, test]) => ({ id, ...test })),
            perCredential: { requestCount, maxOutputTokens }
        };
    }
    estimate({ targets = [], tests = DEFAULT_TESTS } = {}) {
        const selected = validateTests(tests);
        const requestCount = selected.reduce((sum, test) => sum + TESTS[test].requestCount, 0) * FIXED_MODELS.length;
        const maxOutputTokens = selected.reduce((sum, test) => sum + TESTS[test].requestCount * TESTS[test].maxOutputTokensPerRequest, 0) * FIXED_MODELS.length;
        return {
            credentialCount: targets.length,
            targetCount: targets.length * FIXED_MODELS.length,
            requestCount: targets.length * requestCount,
            maxOutputTokens: targets.length * maxOutputTokens
        };
    }
    async create(input = {}) {
        const targets = input.targets;
        if (!Array.isArray(targets) || !targets.length || targets.length > MAX_TARGETS || targets.some(item =>
            typeof item?.providerUuid !== 'string' || !item.providerUuid.trim())) {
            throw Object.assign(new Error('targets must contain 1-10 entries with providerUuid'), { statusCode: 400 });
        }
        const tests = validateTests(input.tests);
        const credentials = [...new Set(targets.map(item => item.providerUuid.trim()))].map(providerUuid => ({ providerUuid }));
        const run = {
            runId: crypto.randomUUID(), testVersion: TEST_VERSION, status: 'queued', createdAt: new Date().toISOString(),
            targets: credentials.flatMap(credential => FIXED_MODELS.map(model => ({ ...credential, model }))), tests,
            estimate: this.estimate({ targets: credentials, tests }), results: [], bankVersion: tests.includes('modeltrace') ? MODELTRACE_BANK_VERSION : null
        };
        run.artifactDir = path.join(this.store.dir, 'artifacts', safeId(run.runId));
        await this.store.save(run);
        this.queue.push(run.runId);
        this.schedulePump();
        return run;
    }
    list() { return this.store.list(); }
    get(id) { return this.store.get(id); }
    async cancel(id) {
        const run = this.store.get(id);
        if (!run) return null;
        if (!['queued', 'running'].includes(run.status)) return run;
        this.cancelled.add(id);
        for (const controller of this.probeControllers.get(id) || []) controller.abort(diagnosticAbort('cancelled'));
        if (run.status === 'queued') { run.status = 'cancelled'; run.completedAt = new Date().toISOString(); await this.store.save(run); }
        return run;
    }
    schedulePump() {
        // The create route returns 202 and closes its lease scope. No background
        // work (including the next queued run) may retain that HTTP context.
        requestContext.run({}, () => { void this.pump(); });
    }
    async pump() {
        if (this.active) return;
        const id = this.queue.shift();
        if (!id) return;
        const run = this.store.get(id);
        if (!run || run.status !== 'queued') { this.cancelled.delete(id); this.schedulePump(); return; }
        this.active = id;
        try {
            await requestContext.run({ diagnosticRunId: id }, () => this.execute(run));
        } catch (error) {
            run.status = 'failed'; run.error = error.message; run.completedAt = new Date().toISOString();
            await this.store.save(run).catch(() => {});
        } finally { this.cancelled.delete(id); this.probeControllers.delete(id); this.active = null; this.schedulePump(); }
    }
    async execute(run) {
        run.status = 'running'; run.startedAt = new Date().toISOString(); await this.store.save(run);
        await fs.mkdir(run.artifactDir, { recursive: true });
        let bank = null;
        if (run.tests.includes('modeltrace')) {
            try {
                bank = await loadModelTraceBank({ cachePath: path.join(this.store.dir, `modeltrace-bank-${MODELTRACE_BANK_VERSION}.json`) });
            } catch (error) {
                run.bankError = error.message;
            }
        }
        const limits = { global: createLimiter(GLOBAL_CONCURRENCY), credentials: new Map() };
        let saveChain = Promise.resolve();
        await Promise.all(run.targets.map(async target => {
            if (this.cancelled.has(run.runId)) return;
            const result = await this.executeTarget(run, target, bank, limits).catch(error => ({ ...target, status: 'failed', error: error.message }));
            run.results.push(result);
            saveChain = saveChain.then(() => this.store.save(run));
            await saveChain;
        }));
        const order = new Map(run.targets.map((target, index) => [`${target.providerUuid}
${target.model}`, index]));
        run.results.sort((a, b) => (order.get(`${a.providerUuid}
${a.model}`) ?? 0) - (order.get(`${b.providerUuid}
${b.model}`) ?? 0));
        run.status = this.cancelled.has(run.runId)
            ? 'cancelled'
            : (run.results.some(item => ['failed', 'partial'].includes(item.status)) ? 'partial' : 'completed');
        run.completedAt = new Date().toISOString(); await this.store.save(run);
    }
    async executeTarget(run, target, bank, limits = { global: createLimiter(GLOBAL_CONCURRENCY), credentials: new Map() }) {
        const manager = this.providerManager || (await import('../../services/service-manager.js')).getProviderPoolManager();
        const providerConfig = manager?.findProviderByUuid?.(target.providerUuid);
        if (!providerConfig) throw new Error('Credential not found');
        const providerType = findProviderType(manager, target.providerUuid, providerConfig);
        target.providerType = providerType;
        target.providerName = providerConfig.customName || null;
        if (providerConfig.isDisabled) throw new Error('Credential is disabled');
        if (!providerType || !/openai|codex/i.test(providerType)) throw new Error('Only GPT/OpenAI credentials are supported');
        const adapterFactory = this.adapterFactory || (await import('../../providers/adapter.js')).getServiceAdapter;
        const adapter = adapterFactory({ ...manager.globalConfig, ...providerConfig, MODEL_PROVIDER: providerType });
        const probes = [];
        if (!limits.credentials.has(target.providerUuid)) limits.credentials.set(target.providerUuid, createLimiter(PER_CREDENTIAL_CONCURRENCY));
        const credentialLimit = limits.credentials.get(target.providerUuid);
        const call = async (test, prompt) => {
            const maxTokens = TESTS[test].maxOutputTokensPerRequest;
            return credentialLimit(() => limits.global(() => requestContext.run({}, () => callOnce(test, prompt, maxTokens))));
        };
        const callOnce = async (test, prompt, maxTokens) => {
            if (this.cancelled.has(run.runId)) throw diagnosticAbort('cancelled');
            const startedAt = new Date().toISOString();
            const requestId = `diag_${crypto.randomUUID()}`;
            requestContext.set('requestId', requestId);
            requestContext.set('diagnosticRunId', run.runId);
            const controller = new AbortController();
            if (!this.probeControllers.has(run.runId)) this.probeControllers.set(run.runId, new Set());
            this.probeControllers.get(run.runId).add(controller);
            const requestBody = buildRequest(providerType, target.model, prompt, maxTokens);
            Object.defineProperty(requestBody, '_monitorRequestId', { value: requestId, writable: true, configurable: true, enumerable: false });
            Object.defineProperty(requestBody, REQUEST_ABORT_SIGNAL, { value: controller.signal });
            let timeout;
            let onAbort;
            let response;
            let upstream;
            try {
                response = await Promise.race([
                    new Promise((_, reject) => {
                        onAbort = () => reject(controller.signal.reason);
                        controller.signal.addEventListener('abort', onAbort, { once:true });
                        timeout = setTimeout(() => {
                            controller.abort(diagnosticAbort('timeout'));
                        }, this.challengeTimeoutMs);
                        timeout.unref?.();
                    }),
                    upstream = Promise.resolve().then(() => adapter.generateContent(target.model, requestBody))
                ]);
            } catch (error) {
                if (controller.signal.aborted) {
                    // The adapter observes the same signal. Drain its rejection
                    // before auditing/releasing this probe's context and slot.
                    await upstream?.catch(() => {});
                    error = controller.signal.reason;
                }
                const completedAt = new Date().toISOString();
                const probe = { requestId, test, startedAt, completedAt, failed: true, error: error.code || error.name || 'Error' };
                probes.push(probe);
                await this.recordProbe?.({
                    requestId, timestamp: completedAt, path: '/internal/gpt-diagnostics', normalizedPath: '/internal/gpt-diagnostics',
                    fromProvider: 'gpt-diagnostics', toProvider: providerType, providerUuid: target.providerUuid,
                    providerName: providerConfig.customName || null, model: target.model,
                    originalRequestBody: { model: target.model }, processedRequestBody: requestBody,
                    requestAttempts: getRequestAttempts(requestBody),
                    response: { httpStatus: Number(error?.response?.status || error.statusCode || error.status || 500), completed: false, durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)), errorCode: error.code || error.name },
                    errorClass: error.code || error.name || 'diagnostic_failure', usage: {}
                });
                throw error;
            } finally {
                clearTimeout(timeout);
                controller.signal.removeEventListener('abort', onAbort);
                this.probeControllers.get(run.runId)?.delete(controller);
                await closeProviderLeaseScope(requestContext.getStore(), 'diagnostic_probe_finished');
            }
            const text = extractText(response);
            const model = responseModel(response);
            const reasoning = reasoningTokens(response);
            const probe = {
                requestId, test, startedAt, completedAt: new Date().toISOString(), responseModel: model,
                emptyOutput: !text.trim(), reasoningTokens: reasoning,
                reasoningTruncationHeuristic: reasoning > 0 && (reasoning + 2) % 518 === 0,
                modelMismatch: Boolean(model && model !== target.model), text
            };
            probes.push(probe);
            await this.recordProbe?.({
                requestId,
                timestamp: probe.completedAt,
                path: '/internal/gpt-diagnostics',
                normalizedPath: '/internal/gpt-diagnostics',
                fromProvider: 'gpt-diagnostics',
                toProvider: providerType,
                providerUuid: target.providerUuid,
                providerName: providerConfig.customName || null,
                model: target.model,
                originalRequestBody: { model: target.model },
                processedRequestBody: requestBody,
                requestAttempts: getRequestAttempts(requestBody),
                response: { httpStatus: 200, completed: true, durationMs: Math.max(0, Date.parse(probe.completedAt) - Date.parse(startedAt)) },
                usage: response?.usage || response?.response?.usage || {}
            });
            return { response, text, probe };
        };
        const output = { ...target, providerType, status: 'completed', probes, passiveSignals: [] };
        if (run.tests.includes('modeltrace') && bank) {
            const settled = await Promise.allSettled(modelTraceChallenges().map(async challenge => {
                const value = await call('modeltrace', challenge.prompt);
                return { text: value.text, expectedCount: challenge.expectedCount };
            }));
            const failure = settled.find(item => item.status === 'rejected');
            if (failure) {
                output.status = this.cancelled.has(run.runId) ? 'cancelled' : 'failed';
                output.error = failure.reason.message;
                output.errorCode = failure.reason.code || failure.reason.name;
            } else output.modelTrace = analyzeModelTraceOutputs(settled.map(item => item.value), bank);
        } else if (run.tests.includes('modeltrace')) {
            output.modelTrace = { valid: false, reason: 'candidate_bank_unavailable', bankVersion: MODELTRACE_BANK_VERSION };
            output.status = 'partial';
        }
        for (const probe of probes) {
            if (probe.emptyOutput) output.passiveSignals.push({ code: 'empty_output', test: probe.test });
            if (probe.modelMismatch) output.passiveSignals.push({ code: 'response_model_mismatch', test: probe.test, responseModel: probe.responseModel });
            if (probe.reasoningTruncationHeuristic) output.passiveSignals.push({ code: 'reasoning_518n_minus_2', test: probe.test, heuristicOnly: true });
        }
        return output;
    }
}
