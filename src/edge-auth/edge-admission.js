import { randomUUID } from 'node:crypto';

const NS = 'aiclient2api:edge-admission:v1';
const WAIT_GRACE_MS = 30000;

// Used by explicit finalization and unclaimed reaping; ownership tombstones make
// cleanup retries idempotent without retaining live lease or request mappings.
const FINALIZE_BODY = `
local function finalize(lease, id, active, waiting, globalWaiting, unclaimed, requestPrefix, refund)
  redis.call('ZREM', active, id)
  redis.call('ZREM', waiting, id)
  redis.call('ZREM', globalWaiting, id)
  redis.call('ZREM', unclaimed, id)
  local requestId = redis.call('HGET', lease, 'requestId')
  local keyHash = redis.call('HGET', lease, 'keyHash')
  if requestId then
    local requestKey = requestPrefix .. requestId
    if redis.call('GET', requestKey) == id then redis.call('DEL', requestKey) end
  end
  if refund and redis.call('HGET', lease, 'rpmRefunded') == '0' then
    local bucket = redis.call('HGET', lease, 'rpmBucketKey')
    if bucket and bucket ~= '' and tonumber(redis.call('GET', bucket) or '0') > 0 then redis.call('DECR', bucket) end
  end
  if keyHash and requestId then
    redis.call('SET', lease .. ':finalized', cjson.encode({keyHash=keyHash, requestId=requestId}), 'PX', 30000)
  end
  redis.call('DEL', lease)
end
local function reap(active, waiting, globalWaiting, unclaimed, leasePrefix, requestPrefix, keyHash, now)
  local expired = redis.call('ZRANGEBYSCORE', unclaimed, '-inf', '(' .. now)
  local count = 0
  for _, id in ipairs(expired) do
    local lease = leasePrefix .. id
    if redis.call('HGET', lease, 'keyHash') == keyHash then
      finalize(lease, id, active, waiting, globalWaiting, unclaimed, requestPrefix, true)
      count = count + 1
    else
      redis.call('ZREM', unclaimed, id)
    end
  end
  return count
end
`;

const ACQUIRE_SCRIPT = FINALIZE_BODY + `
local now, ttl, limit, queueLimit = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local leaseId, requestId, timeoutAt, keyHash = ARGV[5], ARGV[6], tonumber(ARGV[7]), ARGV[8]
local time=redis.call('TIME'); local redis_now=tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000)
timeoutAt=redis_now+(timeoutAt-now);now=redis_now
local reaped = reap(KEYS[1], KEYS[2], KEYS[5], KEYS[6], ARGV[11], ARGV[14], keyHash, now)
local function reply(value) value.unclaimedReaped = reaped; return cjson.encode(value) end
local existing = redis.call('GET', KEYS[4])
if existing then
  local status = redis.call('HGET', ARGV[11] .. existing, 'status')
  if status == 'active' then return reply({acquired=true, leaseId=existing, idempotent=true}) end
  if status == 'waiting' then return reply({queued=true, leaseId=existing, idempotent=true}) end
  redis.call('DEL', KEYS[4])
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
local active, waiting = redis.call('ZCARD', KEYS[1]), redis.call('ZCARD', KEYS[2])
local status, expiry = 'active', ttl
if limit > 0 and active >= limit then
  if queueLimit <= 0 or waiting >= queueLimit or (tonumber(ARGV[9]) > 0 and redis.call('ZCARD', KEYS[5]) >= tonumber(ARGV[9])) then
    return reply({reason='queue_full'})
  end
  status, expiry = 'waiting', timeoutAt - now + tonumber(ARGV[12])
  redis.call('ZADD', KEYS[2], timeoutAt, leaseId)
  redis.call('ZADD', KEYS[5], timeoutAt, leaseId)
else
  redis.call('ZADD', KEYS[1], now + ttl, leaseId)
end
redis.call('HSET', KEYS[3], 'keyHash', keyHash, 'requestId', requestId, 'status', status, 'createdAt', now, 'promotedAt', status == 'active' and now or 0,
  'timeoutAt', timeoutAt, 'rpmBucketKey', ARGV[10], 'rpmRefunded', 0)
redis.call('PEXPIRE', KEYS[3], expiry)
redis.call('SET', KEYS[4], leaseId, 'PX', expiry)
redis.call('ZADD', KEYS[6], now + tonumber(ARGV[13]), leaseId)
return reply({acquired=status == 'active', queued=status == 'waiting', leaseId=leaseId})
`;

const FINALIZE_SCRIPT = FINALIZE_BODY + `
local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  local stored = redis.call('GET', KEYS[1] .. ':finalized')
  if not stored then return 0 end
  local owner = cjson.decode(stored)
  if owner.keyHash ~= ARGV[2] or (ARGV[3] ~= '' and owner.requestId ~= ARGV[3]) then return 0 end
  return 2
end
if redis.call('HGET', KEYS[1], 'keyHash') ~= ARGV[2] then return 0 end
if ARGV[3] ~= '' and redis.call('HGET', KEYS[1], 'requestId') ~= ARGV[3] then return 0 end
finalize(KEYS[1], ARGV[1], KEYS[2], KEYS[3], KEYS[5], KEYS[6], KEYS[4], ARGV[4] == '1' or status == 'waiting')
return 1
`;

const AWAIT_SCRIPT = FINALIZE_BODY + `
local now, ttl, limit, grace = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
local time=redis.call('TIME');now=tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000)
local reaped = reap(KEYS[2], KEYS[3], KEYS[5], KEYS[7], KEYS[6], KEYS[4], ARGV[2], now)
local function reply(value) value.unclaimedReaped = reaped; return cjson.encode(value) end
local status = redis.call('HGET', KEYS[1], 'status')
if not status or redis.call('HGET', KEYS[1], 'keyHash') ~= ARGV[2]
  or redis.call('HGET', KEYS[1], 'requestId') ~= ARGV[3] then return reply({status='invalid'}) end
if ARGV[8] ~= '' then
  finalize(KEYS[1], ARGV[1], KEYS[2], KEYS[3], KEYS[5], KEYS[7], KEYS[4], true)
  return reply({status=ARGV[8]})
end
if status == 'waiting' then
  if tonumber(redis.call('HGET', KEYS[1], 'timeoutAt')) <= now then
    finalize(KEYS[1], ARGV[1], KEYS[2], KEYS[3], KEYS[5], KEYS[7], KEYS[4], true)
    return reply({status='timeout'})
  end
  redis.call('ZADD', KEYS[7], now + grace, ARGV[1])
end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
local promoted = 0
while limit <= 0 or redis.call('ZCARD', KEYS[2]) < limit do
  local first = redis.call('ZRANGE', KEYS[3], 0, 0)
  if #first == 0 then break end
  local id = first[1]
  local lease = KEYS[6] .. id
  redis.call('ZREM', KEYS[3], id)
  redis.call('ZREM', KEYS[5], id)
  if redis.call('HGET', lease, 'status') == 'waiting' and tonumber(redis.call('HGET', lease, 'timeoutAt')) > now then
    redis.call('ZADD', KEYS[2], now + ttl, id)
    redis.call('ZADD', KEYS[7], now + grace, id)
    redis.call('HSET', lease, 'status', 'active', 'promotedAt', now)
    redis.call('PEXPIRE', lease, ttl)
    redis.call('SET', KEYS[4] .. redis.call('HGET', lease, 'requestId'), id, 'PX', ttl)
    promoted = promoted + 1
  end
end
status = redis.call('HGET', KEYS[1], 'status')
if status == 'active' then
  if not redis.call('ZSCORE', KEYS[2], ARGV[1]) then return reply({status='invalid', promoted=promoted}) end
  redis.call('ZREM', KEYS[7], ARGV[1])
  redis.call('ZADD', KEYS[2], now + ttl, ARGV[1])
  redis.call('PEXPIRE', KEYS[1], ttl)
  redis.call('SET', KEYS[4] .. ARGV[3], ARGV[1], 'PX', ttl)
end
local created=tonumber(redis.call('HGET',KEYS[1],'createdAt') or now)
local promotedAt=tonumber(redis.call('HGET',KEYS[1],'promotedAt') or created)
return reply({status=status, promoted=promoted, waitedMs=math.max(0,promotedAt-created)})
`;

// Only a matching application validation claims an active lease. Observability
// reads without requestId never extend or claim it.
const STATUS_SCRIPT = `
local time=redis.call('TIME');ARGV[4]=tostring(tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000))
local status, keyHash, requestId = unpack(redis.call('HMGET', KEYS[1], 'status', 'keyHash', 'requestId'))
if not status or keyHash ~= ARGV[2] or (ARGV[3] ~= '' and requestId ~= ARGV[3]) then
  return cjson.encode({status='invalid'})
end
if status == 'active' then
  local activeUntil = tonumber(redis.call('ZSCORE', KEYS[2], ARGV[1]) or '0')
  local claimUntil = tonumber(redis.call('ZSCORE', KEYS[3], ARGV[1]) or ARGV[4])
  if activeUntil <= tonumber(ARGV[4]) or claimUntil < tonumber(ARGV[4]) then return cjson.encode({status='invalid'}) end
  if ARGV[3] ~= '' then redis.call('ZREM', KEYS[3], ARGV[1]) end
end
local created=tonumber(redis.call('HGET',KEYS[1],'createdAt') or '0')
local promotedAt=tonumber(redis.call('HGET',KEYS[1],'promotedAt') or created)
return cjson.encode({status=status, keyHash=keyHash, requestId=requestId,waitedMs=math.max(0,promotedAt-created)})
`;

// Count expiry scores with the same clock that acquire/await/renew use. This
// observation must not reap, claim, extend or promote any lease.
const SUMMARY_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
return {redis.call('ZCOUNT', KEYS[1], '(' .. now, '+inf'), redis.call('ZCOUNT', KEYS[2], '(' .. now, '+inf')}
`;

const RENEW_SCRIPT = `
local time=redis.call('TIME');ARGV[1]=tostring(tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000))
if redis.call('HGET', KEYS[1], 'keyHash') ~= ARGV[4] or redis.call('HGET', KEYS[1], 'status') ~= 'active' then return 0 end
local score = redis.call('ZSCORE', KEYS[2], ARGV[3])
if not score or tonumber(score) <= tonumber(ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[2], tonumber(ARGV[1]) + tonumber(ARGV[2]), ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
local request = KEYS[3] .. redis.call('HGET', KEYS[1], 'requestId')
if redis.call('GET', request) == ARGV[3] then redis.call('PEXPIRE', request, ARGV[2]) end
return 1
`;

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const admissionError = (code, status) => Object.assign(new Error(code), { code, status });

function sleep(ms, signal) {
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
    });
}

export class EdgeAdmissionCoordinator {
    constructor(options = {}) {
        this.redis = options.redis || null;
        this.namespace = options.namespace || NS;
        this.leaseTtlMs = Math.max(1000, Number(options.leaseTtlMs || 120000));
        this.claimGraceMs = Math.max(1, Number(options.claimGraceMs || process.env.EDGE_ADMISSION_CLAIM_GRACE_MS || 5000));
        this.pollMs = Math.max(10, Number(options.pollMs || process.env.EDGE_ADMISSION_POLL_MS || 50));
        this.redisTimeoutMs = Math.max(1, Number(options.redisTimeoutMs || 250));
        this.metrics = { unclaimedReaped: 0, queued: 0, promoted: 0, queueTimeout: 0, cancelled: 0, awaitUnavailable: 0, waitMsTotal: 0, waitMsMax: 0 };
    }

    _keys(keyHash, leaseId, requestId = '') {
        const prefix = `${this.namespace}:${keyHash}`;
        return {
            unclaimed: `${prefix}:unclaimed`, active: `${prefix}:active`, waiting: `${prefix}:waiting`, globalWaiting: `${this.namespace}:waiting`,
            lease: `${this.namespace}:lease:${leaseId}`, requestPrefix: `${this.namespace}:request:${keyHash}:`,
            request: `${this.namespace}:request:${keyHash}:${requestId}`
        };
    }

    async _eval(name, script, keys, args, options = {}) {
        return this.redis.evalScript(name, script, keys, args, { timeoutMs: options.timeoutMs ?? this.redisTimeoutMs });
    }

    async tryAcquire(keyHash, policy = {}, requestId = randomUUID(), options = {}) {
        const leaseId = randomUUID();
        const keys = this._keys(keyHash, leaseId, requestId);
        const now = Date.now();
        const timeoutMs = Math.min(300000, Math.max(1, Number(policy.edgeAdmissionQueueTimeoutMs ?? policy.queueTimeoutMs ?? 300000)));
        const result = parse(await this._eval('edge-admission-acquire-v2', ACQUIRE_SCRIPT,
            [keys.active, keys.waiting, keys.lease, keys.request, keys.globalWaiting, keys.unclaimed],
            [now, this.leaseTtlMs, policy.edgeAdmissionConcurrencyLimit ?? policy.concurrencyLimit ?? 0,
                policy.edgeAdmissionQueueLimit ?? policy.queueLimit ?? 0, leaseId, requestId, now + timeoutMs, keyHash,
                policy.edgeAdmissionQueueGlobalLimit ?? process.env.EDGE_AUTH_QUEUE_GLOBAL_LIMIT ?? 512,
                options.rpmBucketKey || '', `${this.namespace}:lease:`, WAIT_GRACE_MS, this.claimGraceMs, keys.requestPrefix], options));
        this.metrics.unclaimedReaped += Number(result?.unclaimedReaped || 0);
        if (!result?.acquired && !result?.queued) throw admissionError('EDGE_ADMISSION_CAPACITY_EXHAUSTED', 429);
        if (result.queued) this.metrics.queued += 1;
        const resolvedId = result.leaseId || leaseId;
        return { ...result, leaseId: resolvedId, keyHash, requestId,
            release: () => this.release(keyHash, resolvedId, requestId), renew: () => this.renew(keyHash, resolvedId) };
    }

    // Compatibility for internal callers; acquisition itself never waits.
    acquire(...args) { return this.tryAcquire(...args); }

    async awaitLease(keyHash, leaseId, requestId, getPolicy, { signal } = {}) {
        const started = Date.now();
        const keys = this._keys(keyHash, leaseId, requestId);
        try {
            while (true) {
                if (signal?.aborted) throw admissionError('EDGE_ADMISSION_CANCELLED', 499);
                const policy = typeof getPolicy === 'function' ? getPolicy() : getPolicy;
                const policyError = !policy ? 'policy_missing' : ['disabled', 'revoked', 'expired'].includes(policy.status) ? policy.status : '';
                const result = parse(await this._eval('edge-admission-await-v2', AWAIT_SCRIPT,
                    [keys.lease, keys.active, keys.waiting, keys.requestPrefix, keys.globalWaiting, `${this.namespace}:lease:`, keys.unclaimed],
                    [leaseId, keyHash, requestId, Date.now(), this.leaseTtlMs, policy?.edgeAdmissionConcurrencyLimit ?? policy?.concurrencyLimit ?? 0, this.claimGraceMs, policyError]));
                this.metrics.unclaimedReaped += Number(result.unclaimedReaped || 0);
                this.metrics.promoted += Number(result.promoted || 0);
                if (signal?.aborted) throw admissionError('EDGE_ADMISSION_CANCELLED', 499);
                if (['policy_missing', 'disabled', 'revoked', 'expired'].includes(result.status)) throw admissionError(result.status, 403);
                if (result.status === 'invalid') throw admissionError('lease_invalid', 403);
                if (result.status === 'timeout') throw admissionError('EDGE_ADMISSION_QUEUE_TIMEOUT', 429);
                if (result.status === 'active') return { ok: true, status: 'active', keyHash, requestId, leaseId, leaseTtlMs: this.leaseTtlMs, waitedMs: Number(result.waitedMs)||0 };
                await sleep(this.pollMs + Math.floor(Math.random() * Math.max(1, this.pollMs / 5)), signal);
            }
        } catch (error) {
            if (error.code === 'EDGE_ADMISSION_QUEUE_TIMEOUT') this.metrics.queueTimeout += 1;
            else if (error.code === 'EDGE_ADMISSION_CANCELLED') this.metrics.cancelled += 1;
            else if (error.status !== 403) {
                this.metrics.awaitUnavailable += 1;
                console.error(JSON.stringify({ event: 'edge_admission_await_unavailable', keyHash, leaseId }));
            }
            if (error.status !== 403) {
                try { await this.finalize(keyHash, leaseId, requestId, true); } catch { /* TTL is the cleanup fallback. */ }
            }
            if (error.status) throw error;
            throw admissionError('edge_admission_unavailable', 503);
        } finally {
            const waitMs = Date.now() - started;
            this.metrics.waitMsTotal += waitMs;
            this.metrics.waitMsMax = Math.max(this.metrics.waitMsMax, waitMs);
        }
    }

    async finalize(keyHash, leaseId, requestId = '', refund = false) {
        if (!this.redis || !leaseId) return false;
        const keys = this._keys(keyHash, leaseId, requestId);
        const result = Number(await this._eval('edge-admission-finalize-v2', FINALIZE_SCRIPT,
            [keys.lease, keys.active, keys.waiting, keys.requestPrefix, keys.globalWaiting, keys.unclaimed],
            [leaseId, keyHash, requestId || '', refund ? '1' : '0']));
        return result === 2 ? { ok: true, alreadyFinalized: true } : result === 1;
    }

    cancel(keyHash, leaseId, requestId) { return this.finalize(keyHash, leaseId, requestId, true); }
    release(keyHash, leaseId, requestId) { return this.finalize(keyHash, leaseId, requestId); }

    async renew(keyHash, leaseId) {
        if (!this.redis || !leaseId) return false;
        const keys = this._keys(keyHash, leaseId);
        return Number(await this._eval('edge-admission-renew-v2', RENEW_SCRIPT,
            [keys.lease, keys.active, keys.requestPrefix], [Date.now(), this.leaseTtlMs, leaseId, keyHash])) > 0;
    }

    async status(keyHash, leaseId = null, requestId = '') {
        if (!this.redis) return { redis: false };
        if (leaseId) {
            const keys = this._keys(keyHash, leaseId);
            const result = parse(await this._eval('edge-admission-status-v2', STATUS_SCRIPT,
                [keys.lease, keys.active, keys.unclaimed], [leaseId, keyHash, requestId || '', Date.now()]));
            return { redis: true, leaseId, ...result, leaseTtlMs: this.leaseTtlMs };
        }
        const keys = this._keys(keyHash, '');
        const [active, waiting] = await this._eval('edge-admission-summary-v1', SUMMARY_SCRIPT,
            [keys.active, keys.waiting], []);
        return { redis: true, active: Number(active || 0), waiting: Number(waiting || 0) };
    }
}

export { NS as EDGE_ADMISSION_NAMESPACE };
