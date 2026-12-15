import crypto from 'crypto';
import { isEdgeAdmissionProtectedRequest } from '../utils/edge-admission-path.js';
import fs from 'fs';
import path from 'path';
import { EdgeAdmissionCoordinator } from './edge-admission.js';
import { redisUnavailable } from '../runtime/redis-resp-client.js';

const RATE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return {count, tonumber(ARGV[1])}
`;

// Key RPM counts admitted requests only: a request over the limit is rejected
// without consuming the window, so retry storms cannot starve the key.
const KEY_RATE_RESERVE_SCRIPT = `
local limit = tonumber(ARGV[1])
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= limit then return {count, limit, 0} end
count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return {count, limit, 1}
`;

const KEY_RATE_REFUND_SCRIPT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count > 0 then return redis.call('DECR', KEYS[1]) end
return 0
`;

const KEY_PREFIX = 'maki_';

export function hashKeyId(keyId) {
    return crypto.createHash('sha256').update(String(keyId)).digest('hex').slice(0, 32);
}

export function extractApiKey(headers = {}, originalUri = '') {
    const authorization = headers.authorization || headers.Authorization;
    if (typeof authorization === 'string' && /^Bearer\s+\S+$/i.test(authorization.trim())) {
        return authorization.trim().replace(/^Bearer\s+/i, '');
    }
    for (const name of ['x-api-key', 'x-goog-api-key']) {
        const value = headers[name] || headers[name.toLowerCase()];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    for (const name of ['x-edge-query-key', 'x-edge-query-api-key']) {
        const value = headers[name] || headers[name.toLowerCase()];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    if (typeof originalUri === 'string' && originalUri) {
        try {
            const parsed = new URL(originalUri, 'http://edge-auth.invalid');
            for (const name of ['key', 'api_key']) {
                const value = parsed.searchParams.get(name);
                if (value && value.trim()) return value.trim();
            }
        } catch {}
    }
    return null;
}

function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function normalizePolicy(policy = {}) {
    return {
        id: typeof policy.id === 'string' ? policy.id : '',
        status: policy.status || (policy.enabled === false ? 'disabled' : 'active'),
        allowAnyPublicIp: policy.allowAnyPublicIp === true,
        rpmLimit: positiveNumber(policy.rpmLimit, 100000),
        concurrencyLimit: Math.max(0, Number(policy.concurrencyLimit ?? 0)),
        edgeAdmissionMode: Number(policy.edgeAdmissionConcurrencyLimit ?? policy.concurrencyLimit ?? 0) > 0 ? 'enforce' : 'disabled',
        edgeAdmissionConcurrencyLimit: Math.max(0, Number(policy.edgeAdmissionConcurrencyLimit ?? policy.concurrencyLimit ?? 0)),
        edgeAdmissionQueueLimit: Math.max(0, Number(policy.edgeAdmissionQueueLimit ?? policy.queueLimit ?? 0)),
        edgeAdmissionQueueTimeoutMs: Math.min(300000, Math.max(1, Number(policy.edgeAdmissionQueueTimeoutMs ?? policy.queueTimeoutMs ?? 300000)))
    };
}

export function policiesFromPotluckStore(store = {}) {
    const keys = store.keys && typeof store.keys === 'object' ? store.keys : store;
    return Object.entries(keys || {}).flatMap(([entryId, record]) => {
        const id = record?.keyId || record?.id || record?.key || record?.apiKey || entryId;
        if (typeof id !== 'string' || !id.startsWith(KEY_PREFIX)) return [];
        return [normalizePolicy({
            id: hashKeyId(id),
            status: record.enabled === false ? 'disabled' : 'active',
            allowAnyPublicIp: record.allowAnyPublicIp === true,
            rpmLimit: record.edgeAuthRpmLimit || record.rpmLimit,
            concurrencyLimit: record.edgeAdmissionConcurrencyLimit ?? record.concurrencyLimit ?? 0,
            edgeAdmissionMode: record.edgeAdmissionMode,
            edgeAdmissionConcurrencyLimit: record.edgeAdmissionConcurrencyLimit,
            edgeAdmissionQueueLimit: record.edgeAdmissionQueueLimit,
            edgeAdmissionQueueTimeoutMs: record.edgeAdmissionQueueTimeoutMs,
            queueLimit: record.queueLimit,
            queueTimeoutMs: record.queueTimeoutMs
        })];
    });
}

export function loadPoliciesFromFile(filePath) {
    const absolute = path.resolve(filePath);
    const parsed = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    return { absolute, mtimeMs: fs.statSync(absolute).mtimeMs, policies: policiesFromPotluckStore(parsed) };
}

export class EdgeAuthService {
    constructor(options = {}) {
        this.redis = options.redis || null;
        this.defaultKeyRpm = positiveNumber(options.defaultKeyRpm, 100000);
        this.defaultKeyConcurrency = positiveNumber(options.defaultKeyConcurrency, 1000);
        this.ipRpm = positiveNumber(options.ipRpm, 100000);
        this.ipEnforce = options.ipEnforce === true;
        this.redisTimeoutMs = positiveNumber(options.redisTimeoutMs, 250);
        this.authorizeBudgetMs = positiveNumber(options.authorizeBudgetMs ?? process.env.EDGE_AUTH_AUTHORIZE_BUDGET_MS, 400);
        this.leaseTtlMs = positiveNumber(options.leaseTtlMs, 120000);
        this.failOpenLocalRpm = positiveNumber(options.failOpenLocalRpm, 120);
        this.maxLocalRateEntries = Math.max(1, Number(options.maxLocalRateEntries || 10000));
        this.onFailOpen = typeof options.onFailOpen === 'function' ? options.onFailOpen : () => {};
        this.policies = new Map();
        this.localRate = new Map();
        this.redisFailureNotified = false;
        this.admission = options.admission || (this.redis ? new EdgeAdmissionCoordinator({ redis: this.redis, leaseTtlMs: this.leaseTtlMs, redisTimeoutMs: this.redisTimeoutMs }) : null);
        this.failOpenMaxInFlight = options.failOpenMaxInFlight == null ? null : positiveNumber(options.failOpenMaxInFlight, 1);
        this.failOpenInFlight = new Map();
        this.failOpenLeases = new Map();
        this.finalizedFailOpenLeases = new Map();
        this.failOpenCleanupTimer = setInterval(() => this._cleanupFailOpen(), Math.min(this.leaseTtlMs, 30000));
        this.failOpenCleanupTimer.unref?.();
        this.metrics = {
            authorize: 0, denied: 0, leaseAcquired: 0, queueRejected: 0,
            queueTimeouts: 0, failOpen: 0, releaseFailures: 0, renewFailures: 0, leaseLost: 0
        };
    }

    async replacePolicies(policies = []) {
        this.policies = new Map(policies.map(policy => {
            const normalized = normalizePolicy({
                ...policy,
                rpmLimit: policy.rpmLimit || this.defaultKeyRpm,
                concurrencyLimit: policy.concurrencyLimit ?? 0
            });
            return [normalized.id, normalized];
        }).filter(([id]) => id));
    }

    async _withinBudget(deadline, operation) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw redisUnavailable(new Error('Edge authorize budget exhausted'));
        let timer;
        try {
            return await Promise.race([
                operation({ timeoutMs: Math.min(this.redisTimeoutMs, remaining) }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(redisUnavailable(new Error('Edge authorize budget exhausted'))), remaining); })
            ]);
        } finally { clearTimeout(timer); }
    }

    async _redisStatus(keyHash, options) {
        if (!this.redis) return null;
        const value = await this.redis.command(['GET', `edge:key-status:${keyHash}`], options || { timeoutMs: this.redisTimeoutMs });
        return value || null;
    }

    async _redisRate(bucket, keyHash, limit, options) {
        if (!this.redis) return { count: 0, limit };
        const result = await this.redis.evalScript(
            `edge-auth-rate:${bucket}`,
            RATE_SCRIPT,
            [`edge:${bucket}:${keyHash}:${Math.floor(Date.now() / 60000)}`],
            [limit, 60], options
        );
        return { count: Number(result?.[0] || 0), limit: Number(result?.[1] || limit) };
    }

    async _reserveKeyRate(keyHash, limit, options) {
        const bucketKey = `edge:key-rate:${keyHash}:${Math.floor(Date.now() / 60000)}`;
        const result = await this.redis.evalScript('edge-auth-rate:key-reserve', KEY_RATE_RESERVE_SCRIPT, [bucketKey], [limit, 60], options);
        return { bucketKey, count: Number(result?.[0] || 0), limit: Number(result?.[1] || limit), reserved: Number(result?.[2]) === 1 };
    }

    async _refundKeyRate(bucketKey, options) {
        try {
            await this.redis.evalScript('edge-auth-rate:key-refund', KEY_RATE_REFUND_SCRIPT, [bucketKey], [], options || { timeoutMs: this.redisTimeoutMs });
        } catch {}
    }

    _localFailOpen(ip) {
        const now = Date.now();
        const entry = this.localRate.get(ip) || { startedAt: now, count: 0 };
        if (now - entry.startedAt >= 60_000) {
            entry.startedAt = now;
            entry.count = 0;
        }
        entry.count += 1;
        this.localRate.set(ip, entry);
        if (this.localRate.size > this.maxLocalRateEntries) {
            const oldest = [...this.localRate.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt)[0];
            if (oldest) this.localRate.delete(oldest[0]);
        }
        return entry.count <= this.failOpenLocalRpm;
    }

    _failOpenDecision(error, clientIp, keyHash, localPolicy, requestId = null, protectedRequest = true) {
        this._cleanupFailOpen();
        const allowed = this._localFailOpen(clientIp);
        this.metrics.failOpen += 1;
        if (!this.redisFailureNotified) {
            this.redisFailureNotified = true;
            this.onFailOpen({ error, clientIp, keyHash });
        }
        if (!allowed) return { allowed: false, statusCode: 429, reason: 'fail_open_ip_guard', failOpen: true };
        if (['disabled', 'revoked', 'expired'].includes(localPolicy?.status)) {
            return { allowed: false, statusCode: 403, reason: localPolicy.status, failOpen: true };
        }
        if (!protectedRequest) return { allowed: true, statusCode: 204, failOpen: true, keyHash, requestId, leaseMode: 'disabled' };
        const inFlight = Number(this.failOpenInFlight.get(keyHash) || 0);
        const keyLimit = Math.max(0, Number(localPolicy?.edgeAdmissionConcurrencyLimit ?? localPolicy?.concurrencyLimit ?? 0));
        if (keyLimit <= 0) return { allowed: true, statusCode: 204, failOpen: true, keyHash, requestId, leaseMode: 'disabled' };
        const limit = this.failOpenMaxInFlight ?? keyLimit;
        if (inFlight >= limit) return { allowed: false, statusCode: 429, reason: 'fail_open_concurrency_guard', failOpen: true };
        this.failOpenInFlight.set(keyHash, inFlight + 1);
        const leaseId = `fail-open:${keyHash}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        this.failOpenLeases.set(leaseId, { keyHash, requestId, expiresAt: Date.now() + this.leaseTtlMs });
        return { allowed: true, statusCode: 204, failOpen: true, keyHash, failOpenLease: true, leaseId, leaseMode: 'fail-open', requestId };
    }

    async authorize(input = {}) {
        // Never trust client IDs for lease identity or idempotency.
        const requestId = crypto.randomUUID();
        return { ...(await this._authorize({ ...input, requestId })), requestId };
    }

    async _authorize({ headers = {}, clientIp = 'unknown', requestId, signal = null } = {}) {
        this.metrics.authorize += 1;
        const deadline = Date.now() + this.authorizeBudgetMs;
        const protectedRequest = isEdgeAdmissionProtectedRequest(
            headers['x-edge-original-method'] || headers['X-Edge-Original-Method'],
            headers['x-edge-original-uri'] || headers['X-Edge-Original-URI']);
        const apiKey = extractApiKey(headers, headers['x-edge-original-uri'] || headers['X-Edge-Original-URI']);
        if (!apiKey) return { allowed: false, statusCode: 401, reason: 'missing_key' };
        if (!apiKey.startsWith(KEY_PREFIX)) return { allowed: false, statusCode: 401, reason: 'invalid_format' };

        const keyHash = hashKeyId(apiKey);
        const localPolicy = this.policies.get(keyHash);
        if (!localPolicy) return { allowed: false, statusCode: 401, reason: 'unknown_key' };
        if (!this.redis) {
            return this._failOpenDecision(new Error('Redis is not configured'), clientIp, keyHash, localPolicy, requestId, protectedRequest);
        }
        let redisHealthy = true;
        let status = null;
        try {
            status = await this._withinBudget(deadline, options => this._redisStatus(keyHash, options));
            this.redisFailureNotified = false;
        } catch (error) {
            redisHealthy = false;
            return error.redisUnavailable ? this._failOpenDecision(error, clientIp, keyHash, localPolicy, requestId, protectedRequest)
                : { allowed: false, statusCode: 503, reason: 'edge_auth_unavailable', keyHash };
        }

        const localDisabled = ['disabled', 'revoked', 'expired'].includes(localPolicy?.status);
        const redisDisabled = ['disabled', 'revoked', 'expired'].includes(status);
        status = localDisabled ? localPolicy.status : (redisDisabled ? status : (localPolicy?.status || status || null));
        if (['disabled', 'revoked', 'expired'].includes(status)) {
            return { allowed: false, statusCode: 403, reason: status };
        }

        const policy = localPolicy || normalizePolicy({ id: keyHash });
        let keyRate;
        let ipRate;
        try {
            ipRate = await this._withinBudget(deadline, options => this._redisRate('ip-rate', clientIp, this.ipRpm, options));
            this.redisFailureNotified = false;
        } catch (error) {
            return error.redisUnavailable ? this._failOpenDecision(error, clientIp, keyHash, localPolicy, requestId, protectedRequest)
                : { allowed: false, statusCode: 503, reason: 'edge_auth_unavailable', keyHash };
        }
        const ipWouldReject = ipRate.count > ipRate.limit;
        if (this.ipEnforce && ipWouldReject) {
            return { allowed: false, statusCode: 429, reason: 'ip_rate_exceeded', keyHash };
        }
        try {
            keyRate = await this._withinBudget(deadline, options => this._reserveKeyRate(keyHash, policy.rpmLimit, options));
        } catch (error) {
            return error.redisUnavailable ? this._failOpenDecision(error, clientIp, keyHash, localPolicy, requestId, protectedRequest)
                : { allowed: false, statusCode: 503, reason: 'edge_auth_unavailable', keyHash };
        }
        if (!keyRate.reserved) {
            return { allowed: false, statusCode: 429, reason: 'key_rate_exceeded', keyHash, ipWouldReject };
        }
        let lease = null;
        if (protectedRequest && policy.edgeAdmissionConcurrencyLimit > 0) {
            try {
                // A timed-out acquisition may have committed. Do not compensate an uncertain result;
                // Unclaimed grace reaping (on the next acquire/await) and TTL bound the extra reservation.
                lease = await this._withinBudget(deadline, options => this.admission.tryAcquire(keyHash, policy, requestId, { ...options, rpmBucketKey: keyRate.bucketKey }));
                this.metrics.leaseAcquired += 1;
            } catch (error) {
                if (error.code === 'EDGE_ADMISSION_QUEUE_TIMEOUT') this.metrics.queueTimeouts += 1;
                if (error.code === 'EDGE_ADMISSION_CAPACITY_EXHAUSTED') this.metrics.queueRejected += 1;
                if (error.redisUnavailable) return this._failOpenDecision(error, clientIp, keyHash, localPolicy, requestId, protectedRequest);
                // Refund only definite rejection, and never exceed the authorize deadline.
                try { await this._withinBudget(deadline, options => this._refundKeyRate(keyRate.bucketKey, options)); } catch {}
                return { allowed: false, statusCode: error.code === 'EDGE_ADMISSION_CAPACITY_EXHAUSTED' || error.code === 'EDGE_ADMISSION_QUEUE_TIMEOUT' ? 429 : 503,
                    reason: error.code || 'edge_auth_unavailable', keyHash, ipWouldReject };
            }
        }
        return { allowed: true, statusCode: 204, keyHash, ipWouldReject, redisHealthy, failOpen: false, leaseId: lease?.leaseId || null, leaseMode: lease?.queued ? 'queued' : lease ? 'enforce' : 'disabled', requestId };
    }

    _dropFailOpen(leaseId) {
        const lease = this.failOpenLeases.get(leaseId);
        if (!lease) return false;
        this.failOpenLeases.delete(leaseId);
        this.finalizedFailOpenLeases.set(leaseId, { ...lease, finalizedUntil: Date.now() + 30000 });
        const count = Math.max(0, Number(this.failOpenInFlight.get(lease.keyHash) || 0) - 1);
        if (count) this.failOpenInFlight.set(lease.keyHash, count); else this.failOpenInFlight.delete(lease.keyHash);
        return true;
    }

    _cleanupFailOpen() {
        const now = Date.now();
        for (const [id, lease] of this.finalizedFailOpenLeases) if (lease.finalizedUntil <= now) this.finalizedFailOpenLeases.delete(id);
        for (const [id, lease] of this.failOpenLeases) if (lease.expiresAt <= now) this._dropFailOpen(id);
    }

    async release({ keyHash, leaseId, requestId } = {}) {
        this._cleanupFailOpen();
        const local = this.failOpenLeases.get(leaseId);
        if (local) return local.keyHash === keyHash && (!requestId || requestId === local.requestId) ? this._dropFailOpen(leaseId) : false;
        const finalized = this.finalizedFailOpenLeases.get(leaseId);
        if (finalized) return finalized.keyHash === keyHash && (!requestId || requestId === finalized.requestId)
            ? { ok: true, alreadyFinalized: true } : false;
        try {
            const ok = await (this.admission?.release(keyHash, leaseId, requestId) || false);
            if (!(ok === true || ok?.ok === true)) this.metrics.releaseFailures += 1;
            return ok;
        } catch { this.metrics.releaseFailures += 1; return false; }
    }

    async renew({ keyHash, leaseId } = {}) {
        this._cleanupFailOpen();
        const local = this.failOpenLeases.get(leaseId);
        if (local) {
            if (local.keyHash !== keyHash) return false;
            local.expiresAt = Date.now() + this.leaseTtlMs;
            return true;
        }
        try {
            const ok = await (this.admission?.renew(keyHash, leaseId) || false);
            if (!ok) { this.metrics.renewFailures += 1; this.metrics.leaseLost += 1; }
            return ok;
        } catch { this.metrics.renewFailures += 1; this.metrics.leaseLost += 1; return false; }
    }

    async awaitLease({ keyHash, leaseId, requestId }, options) {
        if (!this.admission) throw Object.assign(new Error('edge_admission_unavailable'), { status: 503, code: 'edge_admission_unavailable' });
        return this.admission.awaitLease(keyHash, leaseId, requestId, () => this.policies.get(keyHash), options);
    }

    async status(keyHash, leaseId, requestId = '') {
        this._cleanupFailOpen();
        const local = this.failOpenLeases.get(leaseId);
        if (local && (local.keyHash !== keyHash || (requestId && local.requestId !== requestId))) return { status: 'invalid' };
        if (local) return { redis: false, status: 'active', waitedMs: 0, failOpen: true, leaseId, keyHash: local.keyHash, requestId: local.requestId, leaseTtlMs: this.leaseTtlMs, metrics: this.getMetrics() };
        return { ...(await (this.admission?.status(keyHash, leaseId, requestId) || { redis: false })), metrics: this.getMetrics() };
    }

    close() { clearInterval(this.failOpenCleanupTimer); }

    getMetrics() {
        this._cleanupFailOpen();
        return { ...this.metrics, ...this.admission?.metrics, failOpenInFlight: this.failOpenLeases.size, failOpenKeyCount: this.failOpenInFlight.size };
    }
}
