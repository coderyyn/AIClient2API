import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolveProxyPoolEntry, proxyRouteHash } from '../utils/proxy-pool-store.js';
import { analyzeModelTraceOutputs, modelTraceChallenges } from '../plugins/request-audit/modeltrace.js';

export const QUALITY_MODEL = 'gpt-6-sol';
export const QUALITY_WINDOW_MS = 3 * 60 * 60 * 1000;
export const QUALITY_POLICY = 'native-sol-v4-top1-gt60-single';
const MIN_CONFIDENCE = 0.60;
// The monitor retries one failed question at a time. Each transport still sends once.
export const QUALITY_RETRIES = 3;
export const QUALITY_MAX_REQUESTS = 3 * (1 + QUALITY_RETRIES);
export const QUALITY_ACCOUNT_TIMEOUT_MS = 300000;
export const QUALITY_CAPACITY_WAIT_MS = 60000;
export const QUALITY_RETRYABLE = Object.freeze([
    'RESPONSE_TOO_LARGE', 'TIMEOUT', 'TRANSPORT_ERROR', 'INCOMPLETE_WIRE', 'INVALID_WIRE',
    'INVALID_TERMINAL', 'INVALID_OUTPUT', 'EMPTY_OUTPUT', 'POST_TERMINAL_EVENT', 'DUPLICATE_OUTPUTS'
]);
// Proven account eligibility failures stop that account; unknown guard failures stay fatal.
export const QUALITY_ACCOUNT_FAILURES = Object.freeze([
    'AUTH_REQUIRED', 'QUOTA_EXHAUSTED', 'QUOTA_UNKNOWN', 'QUOTA_STALE', 'ACCOUNT_UNAVAILABLE',
    'IDENTITY_DRIFT', 'IDENTITY_UNPROVEN', 'CREDENTIAL_UNAVAILABLE', 'PROXY_DRIFT',
    'PROXY_GEO_UNVERIFIED', 'VERIFIED_PROXY_REQUIRED', 'CAPACITY_DRIFT', 'UNHEALTHY',
    'SOL_DISABLED', 'DISABLED', 'COOLDOWN', 'PROVIDER_RPM_LIMIT_EXCEEDED'
]);
// Wire cap per challenge (sidecar quality_pipe.go keeps the same value).
export const QUALITY_RESPONSE_BYTE_LIMIT = 16 * 1024 * 1024;
export const QUALITY_TRANSPORT_LIMITS = Object.freeze({ outputTokenTarget: 8192, hardOutputTokenLimit: null,
    clientTimeoutMs: 90000, accountTimeoutMs: QUALITY_ACCOUNT_TIMEOUT_MS, capacityWaitMs: QUALITY_CAPACITY_WAIT_MS,
    responseByteLimit: QUALITY_RESPONSE_BYTE_LIMIT, retries: QUALITY_RETRIES });
export const QUALITY_BANK_HASH = '1c2cb74d372f9f0f30d0dabbb7b7a838660d2f769a88d0c8489e4c662e088c21';
export const qualityHash = value => createHash('sha256').update(String(value)).digest('hex');
// Private monitoring identity, independent of scheduling, provider UUIDs and
// token refreshes. A missing or inconsistent subject cannot receive usage.
export function qualityGeneration(accountId, token) {
    try {
        if (typeof accountId !== 'string' || !accountId || typeof token !== 'string') return undefined;
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        if (typeof claims.sub !== 'string' || !claims.sub
            || claims['https://api.openai.com/auth']?.chatgpt_account_id !== accountId) return undefined;
        return qualityHash(JSON.stringify(['native-quality-account-v1', accountId, claims.sub]));
    } catch { return undefined; }
}
export const qualityWindow = now => Math.floor(now / QUALITY_WINDOW_MS) * QUALITY_WINDOW_MS;
export const qualityChallenges = () => modelTraceChallenges();
export const qualityError = code => Object.assign(new Error(code), { code });
// Hash only comparable request conditions, never the global config revision,
// availability, quotas or counters. Both business and diagnostic paths call this.
export const qualitySegment = policy => {
    const config = policy.config || {};
    const configuredUa = String(config.CODEX_USER_AGENT || '').trim();
    // Keep this pure module independent of provider-models -> application boot.
    // Regression compares these defaults with resolveClientIdentity on the real adapter.
    const legacyVersion = String(config.CODEX_VERSION || '').trim()
        || configuredUa.match(/^(?:codex_cli_rs|codex-tui|codex_vscode|codex_exec|Codex Desktop)\/(\d+\.\d+\.\d+\S*)\s/)?.[1] || '0.177.3';
    const legacyOrigin = String(config.CODEX_ORIGINATOR || '').trim() || 'codex-tui';
    const identity = policy.identity === 'fixed'
        ? [policy.identityVersion, ['codex-tui', 'codex_cli_rs', 'codex_exec'].includes(config.CODEX_ORIGINATOR) ? config.CODEX_ORIGINATOR : 'codex-tui']
        : [legacyVersion, configuredUa || `${legacyOrigin}/${legacyVersion} (Windows 10.0.26100; x86_64) WindowsTerminal (${legacyOrigin}; ${legacyVersion})`,
            legacyOrigin, String(config.CODEX_BETA_FEATURES || '').trim() || 'remote_compaction_v2',
            config.CODEX_CLOAKING_ENABLED !== false && config.CODEX_CLOAKING_ENABLED !== 'false'];
    let egress = ['url', config.TLS_SIDECAR_PROXY_URL || config.PROXY_URL || null];
    if (config.PROXY_ID) {
        // Read the same configured pool resolver as the request path. No probing,
        // cache writes or raw endpoint/IP values leave the hash boundary.
        let entry;
        try { entry = resolveProxyPoolEntry(config); } catch { /* unavailable is a distinct condition */ }
        egress = entry ? ['pool', proxyRouteHash(entry), policy.timeContext === 'proxy' ? [entry.geo?.countryCode || null, entry.geo?.timezone || null] : null]
            : ['pool-unavailable', config.PROXY_ID];
    }
    // Sol does not use the Astra/legacy high-retry model overrides.
    const budget = (key, minimum, fallback) => {
        const value = Number(process.env[key] ?? config[key]);
        return Number.isInteger(value) && value >= minimum ? value : fallback;
    };
    const retry = [budget('MAX_UPSTREAM_ATTEMPTS_PER_REQUEST', 1, 3), budget('CREDENTIAL_SWITCH_MAX_RETRIES', 0, 2)];
    return qualityHash(JSON.stringify([QUALITY_MODEL, QUALITY_BANK_HASH, QUALITY_POLICY,
        policy.identity, identity, policy.session, policy.timeContext, policy.retryPolicy, retry, egress]));
};

export function qualityBusinessUsage(response) {
    const usage = response?.usage || response?.response?.usage;
    if (!usage) return undefined;
    const value = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
    return { input: value(usage.input_tokens), output: value(usage.output_tokens),
        cached: value(usage.input_tokens_details?.cached_tokens) };
}

// This path never downloads a bank or writes a cache, even on checksum failure.
export async function loadQualityBank() {
    const bytes = await readFile(new URL('../plugins/request-audit/modeltrace-bank.json', import.meta.url));
    if (qualityHash(bytes.toString('utf8').replace(/\r\n/g, '\n')) !== QUALITY_BANK_HASH) throw qualityError('BANK_UNAVAILABLE');
    return JSON.parse(bytes);
}

export const QUALITY_NUMBER_FORMATS = Object.freeze(['plain', 'array', 'fence', 'fence_array']);
export const QUALITY_DIAGNOSTIC_DETAILS = Object.freeze(['NUMBER_EMPTY', 'NUMBER_FORMAT', 'NUMBER_RANGE', 'NUMBER_RANGE_LIMIT', 'NUMBER_RANGE_ADJACENT', 'NUMBER_COUNT', 'NUMBER_CONSTANT', 'NUMBER_PERIODIC', 'OUTPUT_ENCODING', 'WIRE_DELTA_MISMATCH', 'WIRE_OUTPUT_SHAPE']);
// All three challenges have at least 265 effective values at the count floor.
// These guards concern long outputs only, not ordinary local repetitions.
const LONG_SEQUENCE_MIN = 256;
export function hasRepeatedQualityOutput(normalizedTexts) {
    const seen = new Set();
    for (const text of normalizedTexts) {
        if (typeof text !== 'string' || text.split(' ').length < LONG_SEQUENCE_MIN) continue;
        if (seen.has(text)) return true;
        seen.add(text);
    }
    return false;
}
const trimQualitySpace = value => {
    const space = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';
    let from = 0, to = value.length;
    while (from < to && space(value[from])) from++;
    while (to > from && space(value[to - 1])) to--;
    return value.slice(from, to);
};

// Deliberately finite syntax, with linear scans only. Never salvage a longest
// numeric substring or use broad Unicode normalization (e.g. circled numbers).
export function inspectQualityNumbers(text, expectedCount) {
    const result = { expectedCount };
    const fail = detail => ({ ...result, detail });
    // Three challenges need at most 361 three-digit integers. Bound syntax
    // overhead before split so a 2 MiB wire cannot allocate a huge token array.
    if (typeof text !== 'string' || text.length > 16384) return fail('NUMBER_FORMAT');
    if (text.includes('\uFFFD')) return fail('OUTPUT_ENCODING');
    let value = trimQualitySpace(text.replace(/[０-９]/g, c => String(c.charCodeAt(0) - 0xFF10))
        .replace(/[，、]/g, ',').replace(/；/g, ';').replace(/[\u3000\u00a0]/g, ' ')
        .replace(/\r\n/g, '\n'));
    if (!value) return fail('NUMBER_EMPTY');
    let fenced = false, array = false;
    if (value.startsWith('```')) {
        const line = value.indexOf('\n');
        if (line < 0 || !['```', '```json', '```text'].includes(value.slice(0, line)) || !value.endsWith('\n```')) return fail('NUMBER_FORMAT');
        value = trimQualitySpace(value.slice(line + 1, -4));
        fenced = true;
    }
    if (value.startsWith('[')) {
        if (!value.endsWith(']')) return fail('NUMBER_FORMAT');
        value = trimQualitySpace(value.slice(1, -1));
        array = true;
    }
    result.format = fenced ? array ? 'fence_array' : 'fence' : array ? 'array' : 'plain';
    if (!value) return fail('NUMBER_EMPTY');
    const groups = value.split(/[,;]/), tokens = [];
    for (const group of groups) {
        const trimmed = trimQualitySpace(group);
        if (!trimmed) return fail('NUMBER_FORMAT'); // Empty elements are never numbers.
        for (const token of trimmed.split(/[ \t\r\n]+/)) {
            if (!/^[0-9]+$/.test(token) || token.length > 1 && token[0] === '0') return fail('NUMBER_FORMAT');
            tokens.push(token);
        }
    }
    result.observedCount = tokens.length;
    // Finish lexical validation before considering any range filtering. Four
    // digits are never salvageable, even if the numeric value would fit a budget.
    if (tokens.some(token => token.length > 3)) return fail('NUMBER_RANGE');
    const raw = tokens.map(Number), numbers = raw.filter(number => number >= 1 && number <= 355);
    result.effectiveCount = numbers.length;
    result.removedCount = raw.length - numbers.length;
    if (!Number.isSafeInteger(expectedCount) || expectedCount < 1) return fail('NUMBER_COUNT');
    if (result.removedCount > Math.floor(expectedCount / 100)) return fail('NUMBER_RANGE_LIMIT');
    if (raw.some((number, i) => (number === 0 || number > 355) && i > 0 && (raw[i - 1] === 0 || raw[i - 1] > 355))) return fail('NUMBER_RANGE_ADJACENT');
    if ([raw.length, numbers.length].some(count => Math.abs(count - expectedCount) * 10 > expectedCount)) return fail('NUMBER_COUNT');
    if (numbers.length >= LONG_SEQUENCE_MIN) {
        if (numbers.every(number => number === numbers[0])) return fail('NUMBER_CONSTANT');
        for (let period = 2; period <= 8; period++) {
            if (numbers.every((number, i) => number === numbers[i % period])) return fail('NUMBER_PERIODIC');
        }
    }
    return { ...result, numbers, normalizedText: numbers.join(' ') };
}

export function strictQualityNumbers(text, expectedCount) {
    return inspectQualityNumbers(text, expectedCount).numbers || null;
}

// Reused at the durable boundary, never copy an error or sample object wholesale.
export function safeQualityDiagnostic(value) {
    if (!value || typeof value !== 'object') return {};
    const safe = {};
    for (const key of ['expectedCount', 'observedCount', 'effectiveCount', 'removedCount']) if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 2097152) safe[key] = value[key];
    if (Number.isSafeInteger(value.responseBytes) && value.responseBytes >= 0 && value.responseBytes <= QUALITY_RESPONSE_BYTE_LIMIT) safe.responseBytes = value.responseBytes;
    for (const key of ['elapsedMs', 'transportMs']) if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 86400000) safe[key] = value[key];
    if (QUALITY_NUMBER_FORMATS.includes(value.format)) safe.format = value.format;
    if (QUALITY_DIAGNOSTIC_DETAILS.includes(value.detail)) safe.detail = value.detail;
    return safe;
}

export function scoreQualitySamples(samples, bank) {
    const challenges = qualityChallenges();
    if (samples.length !== 3 || new Set(samples.map(s => s.challengeId)).size !== 3) return { kind: 'missing', reason: 'THREE_REQUIRED' };
    const ordered = challenges.map(c => samples.find(s => s.challengeId === c.id));
    const inspected = ordered.map((sample, i) => inspectQualityNumbers(sample?.text, challenges[i].expectedCount));
    if (ordered.some((s, i) => !s || s.wireComplete !== true || s.model !== QUALITY_MODEL
        || s.bankHash !== QUALITY_BANK_HASH || s.policy !== QUALITY_POLICY
        || !inspected[i].numbers)) return { kind: 'invalid', reason: 'INVALID_SAMPLE' };
    if (hasRepeatedQualityOutput(inspected.map(sample => sample.normalizedText))) return { kind: 'invalid', reason: 'DUPLICATE_OUTPUTS' };
    const result = analyzeModelTraceOutputs(inspected.map((sample, i) => ({ text: sample.normalizedText, expectedCount: challenges[i].expectedCount })), bank);
    if (!result.valid || result.usedOutputs !== 3) return { kind: 'invalid', reason: 'INVALID_SAMPLE' };
    return classifyQualityRanking(result.results);
}

export function classifyQualityRanking(results) {
    const top3 = results?.slice(0, 3).map(({ model, probability }) => ({ model, probability }));
    if (!top3?.length || top3.some(({ model, probability }, i) => !model || !Number.isFinite(probability)
        || probability < 0 || probability > 1 || (i && probability > top3[i - 1].probability))) {
        return { kind: 'invalid', reason: 'INVALID_SAMPLE' };
    }
    const { model: prediction, probability } = top3[0];
    const evidence = { prediction, probability, margin: probability - (top3[1]?.probability ?? 0), top3 };
    if (probability <= MIN_CONFIDENCE) return { kind: 'low_confidence', reason: 'INSUFFICIENT_CONFIDENCE', ...evidence };
    return { kind: prediction === QUALITY_MODEL ? 'matched' : 'mismatch', ...evidence };
}

// One observation per UTC slot. Conflicting duplicates and delayed terminals
// cannot manufacture a valid conclusion. No future sample is used as of now.
export function qualityObservations(records = [], now = Infinity) {
    const slots = new Map();
    for (const record of records) {
        if (!Number.isFinite(record.window) || qualityWindow(record.window) !== record.window
            || !Number.isFinite(record.at) || record.at > now || record.at < record.window) continue;
        const current = { ...record };
        if (record.at >= record.window + QUALITY_WINDOW_MS) current.kind = 'invalid';
        if (['matched', 'mismatch'].includes(current.kind) && (!current.prediction
            || current.kind === 'matched' && current.prediction !== QUALITY_MODEL
            || current.kind === 'mismatch' && current.prediction === QUALITY_MODEL
            || (current.policy === QUALITY_POLICY
                ? !Number.isFinite(current.probability) || current.probability <= MIN_CONFIDENCE || current.probability > 1
                : current.probability != null && (!Number.isFinite(current.probability) || current.probability < .95)
                    || current.margin != null && (!Number.isFinite(current.margin) || current.margin < .90)))) current.kind = 'invalid';
        const previous = slots.get(current.window);
        if (previous && JSON.stringify(previous) !== JSON.stringify(current)) {
            slots.set(current.window, { window: current.window, at: Math.max(previous.at, current.at), kind: 'invalid' });
        } else slots.set(current.window, current);
    }
    return [...slots.values()].sort((a, b) => a.window - b.window);
}

export function qualityHistory(records, annotation = {}, now = Infinity) {
    const observations = qualityObservations(records, now);
    let previous = null, runStart = null, streak = 0, state = 'unknown', baselineAt = null, baselineStartAt = null;
    let firstAnomalyAt = null, confirmedAt = null, firstPairedAnomalyAt = null, firstCandidateConfirmedAt = null;
    let recoveredAt = null, recurrences = 0, recoveryCount = 0, openEpisode = null, lastGap = null;
    let interrupted = false, lastAttribution = null;
    const episodes = [], recoveries = [];
    for (const record of observations) {
        const adjacent = previous && record.window === previous.window + QUALITY_WINDOW_MS && record.at > previous.at;
        const comparable = ['matched', 'mismatch'].includes(record.kind);
        // Historical segments retain their two-window confirmation and recovery rules.
        const single = record.policy === QUALITY_POLICY;
        const same = adjacent && record.policy === previous.policy && comparable && record.kind === previous.kind && record.prediction === previous.prediction;
        if (previous && !adjacent || !comparable) {
            lastGap = { from: previous?.at ?? record.window, to: record.at, kind: comparable ? 'missing' : record.kind };
            if (baselineAt !== null) interrupted = true;
        }
        streak = comparable ? (same ? streak + 1 : 1) : 0;
        runStart = same ? runStart : comparable ? record : null;
        if (comparable) lastAttribution = { at: record.at, prediction: record.prediction, kind: record.kind };
        if (record.kind === 'mismatch') {
            firstAnomalyAt ??= record.at;
            if (single ? !openEpisode : streak === 2) {
                const recurrence = recoveryCount > 0 && !openEpisode;
                if (recurrence) recurrences += 1;
                openEpisode = { candidateAt: runStart.at, confirmedAt: record.at, prediction: record.prediction, recoveredAt: null, recurrence };
                episodes.push(openEpisode);
                confirmedAt ??= record.at;
                if (!single) firstPairedAnomalyAt ??= runStart.at;
                if (runStart.at === firstAnomalyAt) firstCandidateConfirmedAt = record.at;
            }
            state = single || streak >= 2 ? 'anomalous' : 'pending';
        } else if (record.kind === 'matched') {
            if (single || streak >= 2) {
                if (baselineAt === null && annotation.cohort !== 'excluded') {
                    baselineAt = record.at;
                    baselineStartAt = runStart.at;
                }
                if (openEpisode) {
                    recoveredAt = record.at;
                    recoveryCount += 1;
                    openEpisode.recoveredAt = record.at;
                    recoveries.push({ at: record.at, confirmedAt: openEpisode.confirmedAt });
                    openEpisode = null;
                }
                state = confirmedAt !== null ? 'recovered' : 'normal';
            } else state = 'pending';
        } else state = 'unknown';
        previous = record;
    }
    const stale = previous && Number.isFinite(now) && previous.window < qualityWindow(now) - QUALITY_WINDOW_MS;
    if (stale) {
        lastGap = { from: previous.window + QUALITY_WINDOW_MS, to: qualityWindow(now), kind: 'missing' };
        interrupted ||= baselineAt !== null;
        state = 'unknown';
    }
    const continuousNormalFrom = !stale && previous?.kind === 'matched' && (previous.policy === QUALITY_POLICY || streak >= 2) ? runStart.at : null;
    const firstAfterBaseline = baselineAt === null ? null
        : observations.find(row => row.at > baselineAt && row.kind === 'mismatch')?.at ?? null;
    return { state, baselineAt, baselineStartAt, firstAfterBaseline, firstAnomalyAt, firstCandidateConfirmedAt, firstPairedAnomalyAt, confirmedAt,
        recoveredAt, recoveryCount, recurrences, episodes, recoveries,
        uninterrupted: baselineAt !== null && firstAfterBaseline === null && !interrupted,
        continuousNormalFrom, continuousNormalMs: continuousNormalFrom === null ? null : previous.at - continuousNormalFrom,
        lastObservedAt: previous?.at ?? null, lastObservation: previous || null, lastAttribution, lastGap, annotation };
}

export function qualityRetention(identities, now) {
    return [24, 72, 168].map(hours => {
        const row = { hours, matured: 0, retained: 0, anomalous: 0, unknown: 0, retention: null, coverage: null };
        for (const identity of identities) {
            const annotation = identity.history?.annotation || {};
            const history = qualityHistory(identity.records, annotation, now);
            if (history.baselineAt === null || annotation.cohort === 'excluded' || history.baselineAt + hours * 3600000 > now) continue;
            row.matured += 1;
            const cutoff = history.baselineAt + hours * 3600000;
            const records = qualityObservations(identity.records, cutoff);
            const asOf = qualityHistory(records, annotation, cutoff);
            // Confirmation must be known by the horizon. Recovery never erases it.
            if (asOf.episodes.some(e => e.candidateAt >= history.baselineAt && e.confirmedAt <= cutoff)) {
                row.anomalous += 1;
                continue;
            }
            const bySlot = new Map(records.map(r => [r.window, r]));
            let covered = true;
            for (let slot = qualityWindow(history.baselineAt); slot <= qualityWindow(cutoff); slot += QUALITY_WINDOW_MS) {
                if (bySlot.get(slot)?.kind !== 'matched') { covered = false; break; }
            }
            if (covered) row.retained += 1; else row.unknown += 1;
        }
        if (row.matured) { row.retention = row.retained / row.matured; row.coverage = (row.retained + row.anomalous) / row.matured; }
        return row;
    });
}
