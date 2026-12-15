import fs from 'node:fs/promises';
import { constants as access } from 'node:fs';
import { qualityExecutable, qualityPipeOnce } from './native-quality-pipe.js';
import { NATIVE_QUALITY_ENABLED } from '../runtime/application-capabilities.js';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { CodexApiService } from '../providers/openai/codex-core.js';
import { applyStrictCodexError } from '../providers/openai/codex-retry-policy.js';
import { createCodexEgressPolicy } from '../providers/openai/codex-egress-policy.js';
import { assertVerifiedCodexProxy, proxyRouteHash } from '../utils/proxy-pool-store.js';
import { getTLSSidecar } from '../utils/tls-sidecar.js';
import { getCachedCodexUsageInstance, readFreshUsageCacheSync } from '../utils/codex-plan.js';
import { getCodexTokenQuotaStatus } from '../providers/provider-pool-manager.js';
import { isTLSSidecarEnabledForProvider } from '../utils/proxy-utils.js';
import { qualityHash, qualityGeneration, qualitySegment, inspectQualityNumbers, safeQualityDiagnostic, qualityError, QUALITY_BANK_HASH, QUALITY_MODEL, QUALITY_POLICY, QUALITY_TRANSPORT_LIMITS } from './native-quality-policy.js';

const TYPE = 'openai-codex-oauth';
const TARGET = 'https://chatgpt.com/backend-api/codex/responses';
function qualityConfig(manager, config) {
    if (!config) return null;
    const globals = Object.fromEntries(['PROXY_POOLS_FILE_PATH', 'TLS_SIDECAR_ENABLED', 'TLS_SIDECAR_ENABLED_PROVIDERS',
        'MAX_UPSTREAM_ATTEMPTS_PER_REQUEST', 'CREDENTIAL_SWITCH_MAX_RETRIES', 'PROXY_URL', 'TLS_SIDECAR_PROXY_URL',
        'CODEX_CLOAKING_ENABLED', 'CODEX_VERSION', 'CODEX_USER_AGENT', 'CODEX_ORIGINATOR', 'CODEX_BETA_FEATURES']
        .filter(key => manager.globalConfig?.[key] !== undefined).map(key => [key, manager.globalConfig[key]]));
    return { ...globals, ...config };
}
// Subscription dates and plan names can lag an already renewed credential.
// They are display hints, never authentication or quota evidence.
function authDenied(row, now = Date.now()) {
    if (!row) return false;
    if (row.needsRefresh) return true;
    const message = String(row.lastErrorMessage || row.lastRefreshError || row.error || '');
    const denied = [401, 403].includes(Number(row.httpStatus ?? row.statusCode ?? row.lastErrorStatus))
        || /\b(?:401|403|unauthorized|invalid_grant|token_revoked|refresh_token_reused)\b/i.test(message);
    const success = Date.parse(row.lastSuccessTime), failure = Date.parse(row.lastErrorTime);
    return denied && !(Number.isFinite(success) && success <= now && success > failure);
}

function providerReason(config, now = Date.now()) {
    if (!config?.uuid || config.isDisabled || config.isArchived) return 'DISABLED';
    if (authDenied(config, now)) return 'AUTH_REQUIRED';
    if (config.codexQuotaHealth?.general?.isHealthy === false) return 'QUOTA_EXHAUSTED';
    if (config.codexRateLimitCooldown?.isCoolingDown === true || config.codexRateLimitCooldown?.general?.isCoolingDown === true
        || config.openaiQuotaRecovery && config.openaiQuotaRecovery.phase !== 'normal'
        || config.scheduledRecoveryTime && Date.parse(config.scheduledRecoveryTime) > now) return 'COOLDOWN';
    if (config.isHealthy === false) return 'UNHEALTHY';
    if (config.notSupportedModels?.includes(QUALITY_MODEL)
        || Array.isArray(config.supportedModels) && config.supportedModels.length && !config.supportedModels.includes(QUALITY_MODEL)) return 'SOL_DISABLED';
    if (config.CODEX_BASE_URL && config.CODEX_BASE_URL.replace(/\/$/, '') !== TARGET.replace(/\/responses$/, '')) return 'INVALID_TARGET';
    return null;
}

export function qualityProviderAllowed(config, now = Date.now()) {
    return !providerReason(config, now);
}

function usageReason(config, usage, account, now) {
    const provider = usage?.providers?.[TYPE];
    const entry = getCachedCodexUsageInstance(TYPE, config.uuid, usage);
    if (!entry?.usage) return 'QUOTA_UNKNOWN';
    const recorded = Object.hasOwn(entry, 'usageObservedAt') ? entry.usageObservedAt : entry.lastSuccessfulUsageAt;
    for (const value of [usage.timestamp, recorded]) {
        const at = Date.parse(value);
        if (!Number.isFinite(at) || at > now || now - at > 3600000) return 'QUOTA_STALE';
    }
    for (const row of [provider, entry, entry.usage, entry.usage.summary, config]) {
        if (!row) continue;
        if (authDenied(row, now)) return 'AUTH_REQUIRED';
        if (row.stale || row.staleUsage || row.success === false || row.error || row.lastRefreshError) return 'QUOTA_STALE';
        if (row.isHealthy === false || row.isDisabled || row.needsRefresh || row.isArchived) return 'UNHEALTHY';
        if (account && row.codexAccountId && row.codexAccountId !== account) return 'IDENTITY_DRIFT';
        if (config.codexAccountKey && row.codexAccountKey && config.codexAccountKey !== row.codexAccountKey) return 'IDENTITY_DRIFT';
    }
    return null;
}

export function qualityUsageAllowed(config, usage, account, now = Date.now()) {
    return !usageReason(config, usage, account, now);
}

// Require actual numerical evidence, even when a formatted usage summary
// defaults a missing upstream percentage to zero. Never count reset credits.
export function qualityEligibilityReason(manager, config, usage, account = config?.codexAccountId, now = Date.now()) {
    const denied = providerReason(config, now);
    if (denied) return denied;
    if (config.isHealthy !== true || manager?.unprovenRuntimeProviders?.has(`${TYPE}/${config.uuid}`)) return 'UNHEALTHY';
    const problem = usageReason(config, usage, account, now);
    if (problem) return problem;
    const entry = getCachedCodexUsageInstance(TYPE, config.uuid, usage);
    const value = entry.usage;
    const raw = value.raw?.rate_limit || value.raw?.rateLimit;
    const additional = value.raw?.additional_rate_limits || value.raw?.additionalRateLimits || [];
    const solLimits = (Array.isArray(additional) ? additional : []).filter(row =>
        String(row?.limit_name || row?.limitName || row?.metered_feature || row?.meteredFeature || '').toLowerCase() === QUALITY_MODEL)
        .map(row => row.rate_limit || row.rateLimit || row);
    const limits = [raw, ...solLimits].filter(Boolean);
    const windows = limits.flatMap(row => [row.primary_window ?? row.primaryWindow, row.secondary_window ?? row.secondaryWindow]).filter(Boolean);
    const reached = row => row?.allowed === false || row?.limitReached === true || row?.limit_reached === true;
    if (limits.some(reached) || windows.some(reached)) return 'QUOTA_EXHAUSTED';
    const numeric = n => (typeof n === 'number' || typeof n === 'string' && n.trim() !== '') && Number.isFinite(Number(n)) && Number(n) >= 0;
    for (const row of windows) {
        const percent = row.used_percent ?? row.usedPercent ?? row.percent ?? row.used;
        if (!numeric(percent)) return 'QUOTA_UNKNOWN';
        if (Number(percent) >= 100) return 'QUOTA_EXHAUSTED';
    }
    const items = (Array.isArray(value.items) ? value.items : []).filter(i => i && (i.scope === 'general'
        || ['primary_window','secondary_window'].includes(i.id) || (i.scope === 'model' && i.limitName === QUALITY_MODEL)));
    for (const item of items) {
        const percent = item.percent ?? item.usedPercent ?? item.used;
        if (reached(item) || Number(percent) >= 100) return 'QUOTA_EXHAUSTED';
        if (!numeric(percent)) return 'QUOTA_UNKNOWN';
    }
    // Configured business quota limits can be zero (disabled). Completeness of
    // official evidence is still mandatory for this isolated diagnostic path.
    const general = items.filter(item => item.scope !== 'model');
    const hasWindow = (kind, id) => general.some(item => item.windowKind ? item.windowKind === kind : item.id === id)
        || Boolean(raw?.[id] || raw?.[id === 'primary_window' ? 'primaryWindow' : 'secondaryWindow']);
    if (!hasWindow('weekly', 'secondary_window') || !hasWindow('short', 'primary_window')
        && value.summary?.quotaApplicability?.general?.short?.status !== 'not_applicable') return 'QUOTA_UNKNOWN';
    const quota = getCodexTokenQuotaStatus(TYPE, { config }, usage);
    return quota.exceeded ? 'QUOTA_EXHAUSTED' : quota.reason ? 'QUOTA_UNKNOWN' : null;
}

export function qualityLimits(config) {
    return ['concurrencyLimit', 'rpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'].map(key => {
        const value = config[key] ?? 0;
        if (!Number.isSafeInteger(value) || value < 0) throw qualityError('INVALID_CAPACITY_LIMIT');
        return value;
    }).join('/');
}

export function qualityRuntimeAllowed(manager, config, account) {
    return !qualityEligibilityReason(manager, config, readFreshUsageCacheSync(), account);
}

export async function readQualityIdentity(config, now = Date.now()) {
    if (!qualityProviderAllowed(config, now) || !config.CODEX_OAUTH_CREDS_FILE_PATH) throw qualityError('ACCOUNT_UNAVAILABLE');
    let credentials;
    try { credentials = JSON.parse(await fs.readFile(config.CODEX_OAUTH_CREDS_FILE_PATH, 'utf8')); } catch { throw qualityError('CREDENTIAL_UNAVAILABLE'); }
    let jwt;
    try { jwt = JSON.parse(Buffer.from(credentials.access_token.split('.')[1], 'base64url').toString('utf8')); } catch { throw qualityError('IDENTITY_UNPROVEN'); }
    const auth = jwt['https://api.openai.com/auth'];
    const account = credentials.account_id;
    const subject = jwt.sub;
    if (!account || !subject || !auth?.chatgpt_account_id || auth.chatgpt_account_id !== account
        || !Number.isFinite(jwt.exp) || jwt.exp * 1000 < now + 120000
        || credentials.expired && !(Date.parse(credentials.expired) >= now + 120000)
        || config.codexAccountId && config.codexAccountId !== account) throw qualityError('IDENTITY_UNPROVEN');
    qualityLimits(config);
    const accountHash = qualityHash(account), generation = qualityGeneration(account, credentials.access_token);
    if (!generation) throw qualityError('IDENTITY_UNPROVEN');
    const policy = createCodexEgressPolicy(config);
    const segment = qualitySegment(policy);
    return { id: qualityHash(`${accountHash}:${generation}:${segment}`), accountHash, generation, segment, uuid: config.uuid,
        uuids: [config.uuid], subjectHash: qualityHash(subject), credentialHash: qualityHash(credentials.access_token),
        credentials: { access_token: credentials.access_token, account_id: credentials.account_id }, config: structuredClone(config) };
}

export async function discoverQualityIdentities(manager, readIdentity = readQualityIdentity) {
    const byAccount = new Map(), byUuid = new Map(), failures = [], skipped = new Map();
    for (const provider of manager?.providerStatus?.[TYPE] || []) {
        const config = qualityConfig(manager, provider.config);
        const reason = qualityEligibilityReason(manager, config, readFreshUsageCacheSync());
        if (reason) { if (config?.uuid) skipped.set(config.uuid, reason); continue; }
        try {
            const identity = await readIdentity(config);
            if (!qualityRuntimeAllowed(manager, config, identity.credentials?.account_id)) throw qualityError('ACCOUNT_UNAVAILABLE');
            const owner = byUuid.get(identity.uuid);
            if (owner && owner.accountHash !== identity.accountHash) {
                owner.conflict = identity.conflict = true;
                failures.push({ uuid: config.uuid, kind: 'identity_conflict' });
            }
            const previous = byAccount.get(identity.accountHash);
            // All duplicates must point to the canonical account instance so
            // that a later UUID collision also invalidates the first copy.
            if (!owner) byUuid.set(identity.uuid, previous || identity);
            if (!previous) byAccount.set(identity.accountHash, identity);
            else if (previous.conflict || identity.conflict || previous.uuid !== identity.uuid || previous.subjectHash !== identity.subjectHash || previous.generation !== identity.generation
                || previous.credentialHash !== identity.credentialHash || previous.segment !== identity.segment) {
                previous.conflict = true;
                failures.push({ uuid: config.uuid, kind: 'identity_conflict' });
            } else if (!previous.uuids.includes(config.uuid)) previous.uuids.push(config.uuid);
        } catch (error) {
            failures.push({ uuid: config.uuid, kind: 'missing' });
            skipped.set(config.uuid, ['IDENTITY_UNPROVEN','CREDENTIAL_UNAVAILABLE'].includes(error?.code) ? 'AUTH_REQUIRED' : 'ACCOUNT_UNAVAILABLE');
        }
    }
    const identities = [...byAccount.values()].filter(identity => !identity.conflict);
    const conflicts = [...byAccount.values()].filter(i => i.conflict).map(i => i.uuid);
    for (const row of failures) if (row.kind === 'identity_conflict') skipped.set(row.uuid, 'IDENTITY_CONFLICT');
    for (const uuid of conflicts) skipped.set(uuid, 'IDENTITY_CONFLICT');
    return { identities: identities.filter(i => !skipped.has(i.uuid)), failures, conflicts,
        skipped: Array.from(skipped, ([uuid, reason]) => ({ uuid, reason })) };
}

// Only pure header preparation is reused. Do not construct/initialize a shared
// adapter: its constructor owns timers and credential loading schedules refresh.
export function qualityRequest(identity, challenge, proxy) {
    const policy = createCodexEgressPolicy(identity.config);
    const view = Object.create(CodexApiService.prototype);
    view.config = identity.config;
    view.accessToken = identity.credentials.access_token;
    view.accountId = identity.credentials.account_id;
    const headers = view.buildHeaders(randomUUID(), true, { policy, inboundHeaders: {}, context: {} }, QUALITY_MODEL);
    const body = { model: QUALITY_MODEL, instructions: '', stream: true, store: false,
        input: [{ role: 'user', content: [{ type: 'input_text', text: challenge.prompt }] }],
        tools: [], reasoning: { effort: 'medium', summary: 'auto' } };
    return { body, headers: { ...headers, 'X-Target-Url': TARGET, 'X-Proxy-Url': proxy.url } };
}

export function parseQualityWire(wire) {
    const invalidOutput = () => Object.assign(qualityError('INVALID_OUTPUT'), { diagnostic: { detail: 'WIRE_OUTPUT_SHAPE' } });
    const inconsistent = () => Object.assign(qualityError('INVALID_OUTPUT'), { diagnostic: { detail: 'WIRE_DELTA_MISMATCH' } });
    const isTool = name => typeof name === 'string' && (name.includes('_call')
        || name.startsWith('tool_') || name.startsWith('call_') || name === 'mcp_list_tools');
    const hasUnsupportedOutput = value => {
        const pending = [value];
        while (pending.length) {
            const current = pending.pop();
            if (!current || typeof current !== 'object') continue;
            if (current.type === 'refusal' || isTool(current.type)) return true;
            for (const key of ['item', 'part', 'content', 'output', 'summary']) {
                const child = current[key];
                if (Array.isArray(child)) { for (const entry of child) pending.push(entry); }
                else if (child && typeof child === 'object') pending.push(child);
            }
        }
        return false;
    };
    let terminal = null, count = 0;
    const textEvents = [], itemCompletions = [];
    const rememberText = value => {
        if (textEvents.length >= 4096) throw invalidOutput();
        textEvents.push(value);
    };
    wire = typeof wire === 'string' ? wire.replace(/\r\n/g, '\n') : wire;
    // Inspect every received parseable structured event before any format error
    // wins. A denial remains terminal after a bad frame, a completed snapshot,
    // or a truncated final delimiter. Never inspect free-form error messages.
    const denied = value => {
        if (!value || typeof value !== 'object') return false;
        const code = typeof value.code === 'string' ? value.code.trim().toLowerCase() : '';
        const type = typeof value.type === 'string' ? value.type.trim().toLowerCase() : '';
        const statuses = [value.status, value.status_code, value.statusCode, value.http_status, value.httpStatus, value.code];
        if (statuses.some(status => [401, 403, 429].includes(Number(status)))) return true;
        if ([code, type].some(name => /^(?:authentication(?:_error)?|permission(?:_error|_denied)?|invalid_api_key|invalid_grant|token_invalidated|token_revoked|refresh_token_reused|deactivated_workspace|unauthorized|forbidden|rate_limit_exceeded|rate_limit_error|insufficient_quota|credit_balance_exhausted|quota_exceeded)$/.test(name))) return true;
        // Reuse the native Codex categories with sanitized structured fields.
        const category = applyStrictCodexError({ response: { data: { error: { code, type } } } });
        return ['banned', 'verification_required', 'quota_exhausted', 'rate_limit', 'credential_invalid'].includes(category);
    };
    if (typeof wire === 'string') for (const frame of wire.split('\n\n')) {
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (event && typeof event === 'object' && !Array.isArray(event)
            && [event, event.error, event.response, event.response?.error].some(denied)) throw qualityError('TRANSPORT_REJECTED');
    }
    if (typeof wire !== 'string' || !wire.endsWith('\n\n')) throw qualityError('INCOMPLETE_WIRE');
    for (const frame of wire.replace(/\r\n/g, '\n').split('\n\n')) {
        if (!frame.trim()) continue;
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (data === '[DONE]') {
            if (!terminal) throw qualityError('INVALID_TERMINAL');
            continue;
        }
        let event;
        try { event = JSON.parse(data); } catch { throw qualityError('INVALID_WIRE'); }
        if (!event || typeof event !== 'object' || Array.isArray(event)) throw qualityError('INVALID_WIRE');
        if (terminal) throw qualityError('POST_TERMINAL_EVENT');
        if (event.response?.model && event.response.model !== QUALITY_MODEL) throw qualityError('INVALID_TERMINAL');
        const eventName = typeof event.type === 'string' && event.type.startsWith('response.') ? event.type.slice(9).split('.', 1)[0] : '';
        if (isTool(eventName) || hasUnsupportedOutput(event.item) || hasUnsupportedOutput(event.part)) throw invalidOutput();
        // Lifecycle snapshots can contain output before the final response.
        const snapshot = event.response?.output;
        if (event.type !== 'response.completed' && snapshot != null && (!Array.isArray(snapshot)
            || snapshot.some(item => !['message', 'reasoning'].includes(item?.type) || hasUnsupportedOutput(item)))) throw invalidOutput();
        if (event.type === 'response.output_text.delta') {
            if (typeof event.delta !== 'string') throw invalidOutput();
            rememberText({ event, kind: 'delta', text: event.delta });
        }
        if (event.type === 'response.output_text.done') {
            if (typeof event.text !== 'string') throw invalidOutput();
            rememberText({ event, kind: 'text_done', text: event.text });
        }
        if (event.type === 'response.content_part.done' && event.part?.type === 'output_text') {
            if (typeof event.part.text !== 'string') throw invalidOutput();
            rememberText({ event, kind: 'part_done', text: event.part.text });
        }
        if (event.type === 'response.output_item.done') {
            if (itemCompletions.length >= 64) throw invalidOutput();
            itemCompletions.push(event);
        }
        if (event.item && !['message', 'reasoning'].includes(event.item.type)
            || event.part?.type === 'refusal' || event.item?.status === 'incomplete') throw invalidOutput();
        if (['error', 'response.error', 'response.failed', 'response.incomplete', 'response.refusal.delta', 'response.refusal.done'].includes(event.type)) throw qualityError('INVALID_TERMINAL');
        if (event.type === 'response.completed') { terminal = event.response; count += 1; }
    }
    if (count !== 1 || terminal?.status !== 'completed' || terminal.model !== QUALITY_MODEL
        || terminal.error || terminal.incomplete_details || !Array.isArray(terminal.output) || !terminal.output.length || terminal.output.length > 64) throw qualityError('INVALID_TERMINAL');
    const texts = [], textTargets = [];
    let messages = 0, previousText = '';
    for (const [outputIndex, item] of terminal.output.entries()) {
        if (hasUnsupportedOutput(item)) throw invalidOutput();
        if (item?.type === 'reasoning') continue;
        if (item?.type !== 'message' || item.role !== 'assistant' || item.status !== 'completed' || !Array.isArray(item.content) || item.content.length > 64) throw invalidOutput();
        if (item.content.length && ++messages > 1) throw invalidOutput(); // No unique single answer across independent messages.
        for (const [contentIndex, part] of item.content.entries()) {
            if (part?.type !== 'output_text' || typeof part.text !== 'string') throw invalidOutput();
            if (previousText && part.text && !/[ \t\r\n,，、;；\u3000\u00a0]$/.test(previousText)
                && !/^[ \t\r\n,，、;；\u3000\u00a0]/.test(part.text)) throw invalidOutput();
            if (part.text) previousText = part.text;
            texts.push(part.text);
            textTargets.push({ outputIndex, contentIndex, item, text: part.text });
        }
    }
    if (!texts.length) throw qualityError('EMPTY_OUTPUT');
    const targetByIndex = new Map(textTargets.map(target => [`${target.outputIndex}:${target.contentIndex}`, target]));
    const validIndex = value => Number.isSafeInteger(value) && value >= 0;
    const targetFor = event => {
        let candidates = textTargets;
        if (event.output_index !== undefined || event.content_index !== undefined) {
            if (!validIndex(event.output_index) || !validIndex(event.content_index)) throw invalidOutput();
            const target = targetByIndex.get(`${event.output_index}:${event.content_index}`);
            candidates = target ? [target] : [];
        }
        if (event.item_id !== undefined) candidates = candidates.filter(target => target.item.id === event.item_id);
        if (candidates.length !== 1) throw invalidOutput(); // Unindexed multi-part text is ambiguous.
        return candidates[0];
    };
    const progress = new Map();
    let received = '', lastContent = -1;
    for (const record of textEvents) {
        const target = targetFor(record.event), key = `${target.outputIndex}:${target.contentIndex}`;
        const state = progress.get(key) || { deltas: '', sawDelta: false, text_done: false, part_done: false };
        if (record.kind === 'delta') {
            if (state.text_done || state.part_done || target.contentIndex < lastContent) throw inconsistent();
            lastContent = target.contentIndex;
            received += record.text;
            state.deltas += record.text; state.sawDelta = true;
        } else {
            if (state[record.kind] || record.text !== target.text) throw inconsistent();
            state[record.kind] = true;
        }
        progress.set(key, state);
    }
    // Indexed checks alone miss omitted parts and reordered streams.
    if (lastContent >= 0 && received !== texts.join('')) throw inconsistent();
    for (const [key, state] of progress) {
        const target = targetByIndex.get(key);
        if (state.sawDelta && state.deltas !== target.text) throw inconsistent();
    }
    const completedItems = new Set();
    for (const event of itemCompletions) {
        if (!event.item || !['message', 'reasoning'].includes(event.item.type)) throw invalidOutput();
        let candidates = terminal.output.map((item, index) => ({ item, index })).filter(target => target.item?.type === event.item.type);
        if (event.output_index !== undefined) {
            if (!validIndex(event.output_index)) throw invalidOutput();
            candidates = candidates.filter(target => target.index === event.output_index);
        }
        if (event.item.id !== undefined) candidates = candidates.filter(target => target.item.id === event.item.id);
        if (candidates.length !== 1 || completedItems.has(candidates[0].index)) throw invalidOutput();
        const target = candidates[0].item; completedItems.add(candidates[0].index);
        if (event.item.type === 'message' && (event.item.role !== target.role || event.item.status !== target.status
            || !Array.isArray(event.item.content) || event.item.content.length !== target.content.length
            || event.item.content.some((part, index) => part?.type !== 'output_text' || part.text !== target.content[index].text))) throw inconsistent();
    }
    return { text: texts.join(''), model: terminal.model, wireComplete: true,
        outputTokens: Number(terminal.usage?.output_tokens) || null, limit: 'upstream_token_cap_unavailable_local_180s_2MiB' };
}

// Node HTTP does no redirect/auth/body retries. One request, one new socket,
// bounded bytes/time. Raw data and error bodies remain in this local scope only.
export function qualityHttpOnce(url, { headers, body, signal, onDispatch, timeoutMs = QUALITY_TRANSPORT_LIMITS.clientTimeoutMs }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw qualityError('SIDECAR_REQUIRED');
    return new Promise((resolve, reject) => {
        let bytes = 0, chunks = [], failure = null;
        const request = http.request(parsed, { method: 'POST', headers, agent: false, signal }, response => {
            if (response.statusCode !== 200 || response.headers['x-aiclient-quality-transport'] !== 'once-v1') {
                const transient = response.statusCode === 408 || (response.statusCode >= 500 && response.statusCode < 600);
                response.destroy(); reject(qualityError(transient ? 'TRANSPORT_ERROR' : 'TRANSPORT_REJECTED')); return;
            }
            response.on('data', chunk => {
                bytes += chunk.length;
                if (bytes > 2 * 1024 * 1024) { failure ||= 'RESPONSE_TOO_LARGE'; request.destroy(qualityError(failure)); }
                else chunks.push(chunk);
            });
            response.on('end', () => {
                if (!response.complete) reject(qualityError('INCOMPLETE_WIRE'));
                else resolve(Buffer.concat(chunks).toString('utf8'));
                chunks = [];
            });
            response.on('error', () => reject(qualityError(signal?.aborted ? 'CANCELLED' : failure || 'TRANSPORT_ERROR')));
        });
        const timer = setTimeout(() => { failure ||= 'TIMEOUT'; request.destroy(qualityError(failure)); }, timeoutMs);
        request.on('close', () => clearTimeout(timer));
        request.on('error', () => reject(qualityError(signal?.aborted ? 'CANCELLED' : failure || 'TRANSPORT_ERROR')));
        try {
            signal?.throwIfAborted();
            onDispatch?.();
            request.end(JSON.stringify(body));
        } catch (error) { request.destroy(); reject(error); }
    });
}

export class NativeQualityTransport {
    constructor({ manager, sidecar = getTLSSidecar(), readIdentity = readQualityIdentity, send = qualityHttpOnce, binary = qualityExecutable } = {}) {
        Object.assign(this, { manager, sidecar, readIdentity, send, binary });
    }
    async verify(identity) {
        const live = qualityConfig(this.manager, this.manager.providerStatus?.[TYPE]?.find(p => p.config.uuid === identity.uuid)?.config);
        if (!live || !qualityRuntimeAllowed(this.manager, live)) throw qualityError('ACCOUNT_UNAVAILABLE');
        const fresh = await this.readIdentity(live);
        if (fresh.id !== identity.id || fresh.credentialHash !== identity.credentialHash || fresh.subjectHash !== identity.subjectHash) throw qualityError('IDENTITY_DRIFT');
        if (!qualityRuntimeAllowed(this.manager, live, fresh.credentials?.account_id)) throw qualityError('ACCOUNT_UNAVAILABLE');
        if (qualityLimits(fresh.config) !== qualityLimits(identity.config)) throw qualityError('CAPACITY_DRIFT');
        const proxy = assertVerifiedCodexProxy(live);
        if (!proxy || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(new URL(proxy.url).protocol)) throw qualityError('VERIFIED_PROXY_REQUIRED');
        if (identity.proxyHash && identity.proxyHash !== proxyRouteHash(proxy)) throw qualityError('PROXY_DRIFT');
        // Choose before admission. A transport failure must never trigger an
        // alternate send. Leave the business sidecar and provider config alone.
        const privatePipe = !isTLSSidecarEnabledForProvider(live, TYPE);
        if (privatePipe) {
            try { await fs.access(this.binary, access.X_OK); }
            catch { throw qualityError('QUALITY_PROCESS_UNAVAILABLE'); }
        } else if (!this.sidecar.isReady()) throw qualityError('SIDECAR_REQUIRED');
        return { fresh, proxy, privatePipe };
    }
    async execute(identity, challenge, signal, beforeSend, onDispatch) {
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const { proxy, privatePipe } = await this.verify(identity);
        const prepared = qualityRequest(identity, challenge, proxy);
        signal?.throwIfAborted();
        await beforeSend();
        signal?.throwIfAborted();
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const started = performance.now();
        try {
            const wire = privatePipe
                ? await qualityPipeOnce({ ...prepared, signal, beforeSend, binary: this.binary, onDispatch })
                : await this.send(`${this.sidecar.getBaseUrl()}/internal/native-quality`, { ...prepared, signal, onDispatch });
            const parsed = parseQualityWire(wire);
            const inspected = inspectQualityNumbers(parsed.text, challenge.expectedCount);
            const diagnostic = safeQualityDiagnostic({ ...inspected, transportMs: Math.round(performance.now() - started) });
            if (!inspected.numbers) throw Object.assign(qualityError('INVALID_OUTPUT'), { diagnostic });
            return { ...parsed, text: inspected.normalizedText, diagnostic, challengeId: challenge.id, policy: QUALITY_POLICY, bankHash: QUALITY_BANK_HASH };
        } catch (error) {
            // Counts/enums only. Raw output stays within this request scope.
            error.diagnostic = safeQualityDiagnostic({ ...error.diagnostic, expectedCount: challenge.expectedCount,
                transportMs: Math.round(performance.now() - started) });
            throw error;
        }
    }
}
