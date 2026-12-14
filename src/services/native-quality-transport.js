import fs from 'node:fs/promises';
import { constants as access } from 'node:fs';
import { qualityExecutable, qualityPipeOnce } from './native-quality-pipe.js';
import { NATIVE_QUALITY_ENABLED } from '../runtime/application-capabilities.js';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { CodexApiService } from '../providers/openai/codex-core.js';
import { createCodexEgressPolicy } from '../providers/openai/codex-egress-policy.js';
import { assertVerifiedCodexProxy, proxyRouteHash } from '../utils/proxy-pool-store.js';
import { getTLSSidecar } from '../utils/tls-sidecar.js';
import { getCachedCodexUsageInstance, getCodexPlanStatusForProvider, readFreshUsageCacheSync } from '../utils/codex-plan.js';
import { getCodexTokenQuotaStatus } from '../providers/provider-pool-manager.js';
import { extractPersistedCodexSubscriptionWindow } from '../utils/codex-utils.js';
import { isTLSSidecarEnabledForProvider } from '../utils/proxy-utils.js';
import { qualityHash, qualityGeneration, qualitySegment, strictQualityNumbers, qualityError, QUALITY_BANK_HASH, QUALITY_MODEL, QUALITY_POLICY } from './native-quality-policy.js';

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
export function qualityProviderAllowed(config, now = Date.now()) {
    if (!config?.uuid || config.isDisabled || config.isArchived || config.needsRefresh || config.isHealthy === false
        || config.codexQuotaHealth?.general?.isHealthy === false || config.codexRateLimitCooldown?.isCoolingDown === true
        || config.codexRateLimitCooldown?.general?.isCoolingDown === true
        || config.openaiQuotaRecovery && config.openaiQuotaRecovery.phase !== 'normal'
        || config.scheduledRecoveryTime && Date.parse(config.scheduledRecoveryTime) > now) return false;
    // Luna-only remapping is ignored only by this isolated request. Explicit Sol
    // denial is still absolute; no shared adapter/config is ever modified.
    if (config.notSupportedModels?.includes(QUALITY_MODEL)) return false;
    if (Array.isArray(config.supportedModels) && config.supportedModels.length
        && !config.supportedModels.includes(QUALITY_MODEL)) return false;
    return !config.CODEX_BASE_URL || config.CODEX_BASE_URL.replace(/\/$/, '') === TARGET.replace(/\/responses$/, '');
}

// Historical quota can remain visible after a failed refresh or downgrade.
// The monitoring path never turns that display fallback into send permission.
export function qualityUsageAllowed(config, usage, account, now = Date.now()) {
    const provider = usage?.providers?.[TYPE];
    const entry = getCachedCodexUsageInstance(TYPE, config.uuid, usage);
    if (!entry?.usage || !Number.isFinite(Date.parse(usage.timestamp)) || Date.parse(usage.timestamp) > now + 1000
        || now - Date.parse(usage.timestamp) > 3600000) return false;
    // A refresh of any other UUID can advance the root timestamp.
    const recorded = Object.hasOwn(entry, 'usageObservedAt') ? entry.usageObservedAt : entry.lastSuccessfulUsageAt;
    const observedAt = Date.parse(recorded);
    if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt > 3600000) return false;
    const rows = [provider, entry, entry.usage, entry.usage.summary, config];
    for (const row of rows) {
        if (!row) continue;
        if (row.staleUsage || row.subscriptionExpired || row.success === false || row.error || row.lastRefreshError
            || row.isHealthy === false || row.isDisabled || row.needsRefresh || row.isArchived
            || /^(expired|inactive|downgraded|cancelled|canceled)$/i.test(row.subscriptionStatus || '')) return false;
        if (row.subscription_active_until && !(Date.parse(row.subscription_active_until) > now)) return false;
        if (account && row.codexAccountId && row.codexAccountId !== account) return false;
        if (config.codexAccountKey && row.codexAccountKey && config.codexAccountKey !== row.codexAccountKey) return false;
    }
    return true;
}

export function qualityLimits(config) {
    return ['concurrencyLimit', 'rpmLimit', 'nonLunaConcurrencyLimit', 'nonLunaRpmLimit'].map(key => {
        const value = config[key] ?? 0;
        if (!Number.isSafeInteger(value) || value < 0) throw qualityError('INVALID_CAPACITY_LIMIT');
        return value;
    }).join('/');
}

export function qualityRuntimeAllowed(manager, config, account) {
    if (!qualityProviderAllowed(config) || config.isHealthy !== true
        || manager.unprovenRuntimeProviders?.has(`${TYPE}/${config.uuid}`)) return false;
    const usage = readFreshUsageCacheSync();
    if (!qualityUsageAllowed(config, usage, account || config.codexAccountId)) return false;
    const quota = getCodexTokenQuotaStatus(TYPE, { config }, usage);
    return getCodexPlanStatusForProvider(TYPE, config.uuid, usage, config).allowed
        && !quota.exceeded && !quota.reason;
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
    const subscription = extractPersistedCodexSubscriptionWindow(credentials);
    if (!account || !subject || !auth?.chatgpt_account_id || auth.chatgpt_account_id !== account
        || !Number.isFinite(jwt.exp) || jwt.exp * 1000 < now + 120000
        || credentials.expired && !(Date.parse(credentials.expired) >= now + 120000)
        || config.codexAccountId && config.codexAccountId !== account
        || subscription.subscription_active_until && !(Date.parse(subscription.subscription_active_until) > now)) throw qualityError('IDENTITY_UNPROVEN');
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
    const byAccount = new Map(), byUuid = new Map(), failures = [];
    for (const provider of manager?.providerStatus?.[TYPE] || []) {
        const config = qualityConfig(manager, provider.config);
        if (!qualityRuntimeAllowed(manager, config)) continue;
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
        } catch { failures.push({ uuid: config.uuid, kind: 'missing' }); }
    }
    const identities = [...byAccount.values()].filter(identity => !identity.conflict);
    return { identities, failures, conflicts: [...byAccount.values()].filter(i => i.conflict).map(i => i.uuid) };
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
    let terminal = null, count = 0;
    let deltas = '', sawDeltas = false;
    wire = typeof wire === 'string' ? wire.replace(/\r\n/g, '\n') : wire;
    if (typeof wire !== 'string' || !wire.endsWith('\n\n')) throw qualityError('INCOMPLETE_WIRE');
    for (const frame of wire.replace(/\r\n/g, '\n').split('\n\n')) {
        if (!frame.trim()) continue;
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') continue;
        let event;
        try { event = JSON.parse(data); } catch { throw qualityError('INVALID_WIRE'); }
        if (terminal) throw qualityError('POST_TERMINAL_EVENT');
        if (event.response?.model && event.response.model !== QUALITY_MODEL) throw qualityError('INVALID_TERMINAL');
        if (event.type === 'response.output_text.delta') {
            if (typeof event.delta !== 'string') throw qualityError('INVALID_OUTPUT');
            deltas += event.delta; sawDeltas = true;
        }
        if (event.item && !['message', 'reasoning'].includes(event.item.type)
            || event.part?.type === 'refusal' || event.item?.status === 'incomplete') throw qualityError('INVALID_OUTPUT');
        if (['error', 'response.failed', 'response.incomplete', 'response.refusal.delta', 'response.refusal.done'].includes(event.type)) throw qualityError('INVALID_TERMINAL');
        if (event.type === 'response.completed') { terminal = event.response; count += 1; }
    }
    if (count !== 1 || terminal?.status !== 'completed' || terminal.model !== QUALITY_MODEL
        || terminal.error || terminal.incomplete_details || !Array.isArray(terminal.output) || !terminal.output.length) throw qualityError('INVALID_TERMINAL');
    const texts = [];
    for (const item of terminal.output) {
        if (item.type === 'reasoning') continue;
        if (item.type !== 'message' || item.role !== 'assistant' || item.status !== 'completed' || !Array.isArray(item.content)) throw qualityError('INVALID_OUTPUT');
        for (const part of item.content) {
            if (part.type !== 'output_text' || typeof part.text !== 'string') throw qualityError('INVALID_OUTPUT');
            texts.push(part.text);
        }
    }
    if (!texts.length) throw qualityError('EMPTY_OUTPUT');
    if (sawDeltas && deltas !== texts.join('')) throw qualityError('INVALID_OUTPUT');
    return { text: texts.join(''), model: terminal.model, wireComplete: true,
        outputTokens: Number(terminal.usage?.output_tokens) || null, limit: 'upstream_token_cap_unavailable_local_90s_2MiB' };
}

// Node HTTP does no redirect/auth/body retries. One request, one new socket,
// bounded bytes/time. Raw data and error bodies remain in this local scope only.
export function qualityHttpOnce(url, { headers, body, signal, timeoutMs = 90000 }) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') throw qualityError('SIDECAR_REQUIRED');
    return new Promise((resolve, reject) => {
        let bytes = 0, chunks = [];
        const request = http.request(parsed, { method: 'POST', headers, agent: false, signal }, response => {
            if (response.statusCode !== 200 || response.headers['x-aiclient-quality-transport'] !== 'once-v1') {
                response.destroy(); reject(qualityError('TRANSPORT_REJECTED')); return;
            }
            response.on('data', chunk => {
                bytes += chunk.length;
                if (bytes > 2 * 1024 * 1024) request.destroy(qualityError('RESPONSE_TOO_LARGE'));
                else chunks.push(chunk);
            });
            response.on('end', () => {
                if (!response.complete) reject(qualityError('INCOMPLETE_WIRE'));
                else resolve(Buffer.concat(chunks).toString('utf8'));
                chunks = [];
            });
            response.on('error', () => reject(qualityError('TRANSPORT_ERROR')));
        });
        const timer = setTimeout(() => request.destroy(qualityError('TIMEOUT')), timeoutMs);
        request.on('close', () => clearTimeout(timer));
        request.on('error', () => reject(qualityError(signal?.aborted ? 'CANCELLED' : 'TRANSPORT_ERROR')));
        request.end(JSON.stringify(body));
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
    async execute(identity, challenge, signal, beforeSend) {
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const { proxy, privatePipe } = await this.verify(identity);
        const prepared = qualityRequest(identity, challenge, proxy);
        signal?.throwIfAborted();
        await beforeSend();
        signal?.throwIfAborted();
        if (!NATIVE_QUALITY_ENABLED) throw qualityError('CAPABILITY_DISABLED');
        const wire = privatePipe
            ? await qualityPipeOnce({ ...prepared, signal, beforeSend, binary: this.binary })
            : await this.send(`${this.sidecar.getBaseUrl()}/internal/native-quality`, { ...prepared, signal });
        const parsed = parseQualityWire(wire);
        if (!strictQualityNumbers(parsed.text, challenge.expectedCount)) throw qualityError('INVALID_OUTPUT');
        return { ...parsed, challengeId: challenge.id, policy: QUALITY_POLICY, bankHash: QUALITY_BANK_HASH };
    }
}
