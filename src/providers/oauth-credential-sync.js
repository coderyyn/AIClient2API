import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import requestContext from '../utils/context.js';

// The runtime generation identifies the account. A refresh within that generation
// replaces the file, without replacing the pooled adapter or making its peers aware.
const observation = Symbol('oauthObservation');
const retry = Symbol('retryWithCurrentCredential');
const exchanges = new WeakMap();
const validToken = token => typeof token === 'string' && token.length > 0 && !/[\s\x00-\x1f\x7f]/.test(token);
const fingerprint = token => validToken(token) ? createHash('sha256').update(token).digest('hex') : null;
const refreshToken = service => 'refreshTokenValue' in service ? service.refreshTokenValue : service.refreshToken;
const unavailable = () => Object.assign(new Error('OAuth credential changed or unavailable'), {
    code: 'OAUTH_CREDENTIAL_UNAVAILABLE'
});
export { unavailable as credentialUnavailable };

const address = value => typeof value === 'string' && value.includes('@') ? value.trim().toLowerCase() : null;

function sameAccount(service, doc, requireEvidence, binding = service.config) {
    if (!doc || typeof doc !== 'object') return false;
    const codex = 'accountId' in service;
    const key = binding?.codexAccountKey;
    const accountId = binding?.codexAccountId || (key && key !== binding?.codexEmail && !address(key) ? key : null);
    const configuredEmail = codex
        ? address(binding?.codexEmail) || address(key) || address(binding?.CODEX_EMAIL)
        : address(binding?.GROK_CLI_EMAIL) || address(binding?.XAI_EMAIL);
    // Imports may populate "email" with a name, codex-<id>, or xai-<sub>.
    // Those labels are not proof of identity. Real IDs and mailboxes cannot drift.
    const pairs = [
        [codex && accountId, doc.account_id],
        [service.accountId, doc.account_id],
        [service.subject, doc.sub || doc.subject],
        [service.userId, doc.user_id || doc.userId],
        [configuredEmail, address(doc.email)],
        [address(service.email), address(doc.email)]
    ].filter(([previous]) => previous);
    return (!requireEvidence || pairs.length > 0) && pairs.every(([previous, next]) => previous === next);
}

function validTokens(doc) {
    // Empty refresh tokens are the established access-only format. An omitted
    // access token is allowed for recovery, but must never be sent as a bearer.
    const access = doc?.access_token;
    const refresh = doc?.refresh_token;
    return (access == null ? validToken(refresh) : validToken(access))
        && (refresh == null || refresh === '' || validToken(refresh));
}

export function assertInitialCredential(service, doc, binding) {
    if (!sameAccount(service, doc, false) || (binding && !sameAccount(service, doc, false, binding))
        || !validTokens(doc)) throw unavailable();
}

async function readDocument(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {
        // JSON parse diagnostics can contain credential bytes.
        throw unavailable();
    }
}

// Check the shared volume on use. Atomic rename changes the inode even on mounts
// with coarse timestamps. Unchanged credentials cost one stat, not a JSON read.
export async function syncCredentialFile(service, forceRead = false, binding) {
    if (!service.credsPath) {
        if (!service.accessToken && (service.config.CODEX_OAUTH_CREDS_FILE_PATH
            || service.config.GROK_CLI_OAUTH_CREDS_FILE_PATH || service.config.XAI_OAUTH_CREDS_FILE_PATH)) throw unavailable();
        return;
    }
    const file = service.credsPath;
    if (binding && !sameAccount(service, {
        account_id: service.accountId, sub: service.subject, user_id: service.userId, email: service.email
    }, false, binding)) throw unavailable();
    const previous = service.accessToken;
    const previousRefresh = refreshToken(service);
    const stat = await fs.stat(file, { bigint: true }).catch(() => { throw unavailable(); });
    const stamp = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('/');
    if (!forceRead && stamp === service.credentialStamp && validToken(service.accessToken)) return;
    const doc = await readDocument(file);
    if (previous !== service.accessToken || previousRefresh !== refreshToken(service)) {
        // A local refresh or another observer won while the file was being read.
        return syncCredentialFile(service, forceRead);
    }
    const changed = doc?.access_token !== previous || doc?.refresh_token !== previousRefresh;
    if (!sameAccount(service, doc, changed) || !validTokens(doc) || (changed && !validToken(doc.access_token))) throw unavailable();
    if (changed) {
        const expires = service.credentialExpiry(doc)?.getTime();
        const updated = Date.parse(doc.last_refresh);
        const loaded = Date.parse(service.last_refresh);
        const newer = Number.isFinite(updated) && Number.isFinite(loaded)
            ? updated > loaded || (updated === loaded && expires > service.expiresAt?.getTime())
            : expires > (service.expiresAt?.getTime() || 0);
        if (!Number.isFinite(expires) || !newer) throw unavailable();
        service.applyCredentials(doc);
    }
    service.credentialStamp = stamp;
    if (!forceRead && !validToken(service.accessToken)) {
        service.triggerBackgroundRefresh('auth');
        throw unavailable();
    }
}

// Only fingerprints travel through the local queue. Never attach a credential
// version to persisted provider state, worker events, errors or logs.
export function backgroundRefreshCause(service, reason, sentToken = service.accessToken) {
    return { reason, versions: new Set([fingerprint(sentToken)]) };
}

export function mergeAuthRefreshes(previous, next) {
    if (previous?.reason !== 'auth') return next;
    // The latest response need not be for the newest token. Keep distinct
    // failures only for the lifetime of this job, then check the locked file.
    return { reason: 'auth', versions: new Set([...previous.versions, ...next.versions]) };
}

function superseded(service, cause) {
    return cause && !cause.versions.has(fingerprint(service.accessToken)) && service.expiresAt?.getTime() > Date.now();
}

// A lead time spanning the whole token lifetime would immediately renew each
// newly issued token. Only in that case schedule at half life instead.
export function refreshLeadMinutes(service, configured) {
    const issued = Date.parse(service.last_refresh);
    const lifetimeSeconds = Math.floor((service.expiresAt.getTime() - issued) / 1000);
    return issued <= Date.now() && lifetimeSeconds > 0 && lifetimeSeconds <= configured * 60
        ? lifetimeSeconds / 120 : configured;
}

// A worker that lost the fence can finish a superseded request without taking
// another fence. Only the lock owner is allowed to perform an actual exchange.
export async function adoptedPeerCredential(adapter, cause, generation, binding) {
    const service = adapter?.codexApiService || adapter?.grokCliApiService;
    if (!service?.credsPath || !cause) return false;
    const bound = service.config._runtimeState?.generation;
    if (generation && bound && generation !== bound) return false;
    try {
        await syncCredentialFile(service, true, binding);
    } catch {
        return false; // The locked path still checks the file and reports the failure.
    }
    return superseded(service, cause);
}

export async function refreshSharedCredential(service, options) {
    // A timed-out wrapper must not start a second exchange in standalone mode.
    if (exchanges.has(service)) return exchanges.get(service);
    const pending = exchangeCredential(service, options);
    exchanges.set(service, pending);
    try {
        return await pending;
    } finally {
        exchanges.delete(service);
    }
}

async function exchangeCredential(service, { force, cause, validate, generation, binding } = {}) {
    const bound = service.config._runtimeState?.generation;
    if (generation && bound && generation !== bound) throw unavailable();
    if (!service.isInitialized) await service.initialize(binding);
    await validate?.();
    await syncCredentialFile(service, true, binding);
    const version = fingerprint(service.accessToken);
    // Admin force-refresh has no cause. A delayed automatic job must not rotate
    // the new token that another worker already exchanged under the same fence.
    if (superseded(service, cause)) return false;
    if ((!force || cause?.reason === 'expiry') && !service.isExpiryDateNear()) return false;
    const consumed = refreshToken(service);
    if (!consumed && service.accessToken) {
        service.logAccessTokenOnlyRefreshSkipped();
        return false;
    }
    await service.refreshAccessToken(async document => {
        if (!sameAccount(service, document, false) || !validTokens(document) || !validToken(document.access_token)) throw unavailable();
        await validate?.();
        if (!service.credsPath) return;
        const current = await readDocument(service.credsPath);
        if (!sameAccount(service, current, false) || !validTokens(current)
            || current.refresh_token !== consumed || fingerprint(current.access_token) !== version) {
            throw Object.assign(new Error('Credential changed during refresh'), { code: 'STALE_REFRESH_FENCE' });
        }
    });
    return true;
}

export function observingCredential(service) {
    return requestContext.get(observation)?.service === service;
}

// Record what was actually used to construct headers. The same adapter can be
// updated by another request while a health probe is preparing its body.
export function recordObservedToken(service) {
    const active = requestContext.get(observation);
    if (active?.service === service) active.sent = fingerprint(service.accessToken);
}

// Capture before the first await. A late 401 must never borrow the *new*
// generation of a reauthorized account with the same UUID.
export async function observeCredential(service, manager, operation, {
    providerConfig, providerType: type = service.config.MODEL_PROVIDER,
    deadline = requestContext.get('usageAccountDeadline') ?? Infinity, allowRetry = true
} = {}) {
    const uuid = service.uuid;
    const config = providerConfig || manager?._findProvider?.(type, uuid)?.config;
    const captured = config && manager?.captureProviderConfig?.(config);
    const parent = requestContext.getStore();
    const generation = captured?._runtimeState?.generation;
    if (manager?.protectedRuntime && uuid) {
        const adapterGeneration = service.config._runtimeState?.generation;
        const requestGeneration = parent.providerRuntimeBindings?.get(`${type}/${uuid}`);
        if (!generation || (adapterGeneration && adapterGeneration !== generation)
            || (requestGeneration && requestGeneration !== generation)) throw unavailable();
    }
    const current = () => !captured || Boolean(manager._findProviderForUpdate(type, captured));
    for (let attempt = 0; attempt < 2; attempt++) {
        const active = { service };
        const context = {
            ...parent, [observation]: active,
            providerRuntimeBindings: new Map(parent.providerRuntimeBindings),
            providerRuntimeCaptures: new Map(parent.providerRuntimeCaptures)
        };
        const result = await requestContext.run(context, async () => {
            if (captured) manager.captureProviderConfig(captured, type);
            if (!current()) throw unavailable();
            if (!service.isInitialized) await service.initialize(captured);
            await syncCredentialFile(service, false, captured);
            if (!current() || Date.now() >= deadline) throw unavailable();
            recordObservedToken(service);
            try {
                const value = await operation();
                if (!current()) throw unavailable();
                if (!attempt && Date.now() < deadline && service.credsPath && service.isExpiryDateNear()) {
                    service.triggerBackgroundRefresh();
                }
                return value;
            } catch (error) {
                if (error?.response?.status !== 401 || !current() || Date.now() >= deadline) throw error;
                try {
                    await syncCredentialFile(service, true);
                } catch {
                    error.staleCredential = true;
                    throw error;
                }
                if (!current() || Date.now() >= deadline) throw error;
                if (active.sent !== fingerprint(service.accessToken)) {
                    if (allowRetry && !attempt && service.expiresAt?.getTime() > Date.now()) return retry;
                    error.staleCredential = true;
                } else {
                    service.triggerBackgroundRefresh('auth');
                }
                throw error;
            }
        });
        if (result !== retry) return result;
    }
}
