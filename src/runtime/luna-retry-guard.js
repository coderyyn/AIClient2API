import { createHash, randomUUID } from 'node:crypto';
import requestContext from '../utils/context.js';
import logger from '../utils/logger.js';
import { getProviderLeaseScope } from './provider-lease-scope.js';
import { throwIfRequestAborted, getRequestAbortSignal } from './request-abort.js';
import { lunaRetrySettings } from './luna-retry-config.js';
export { lunaRetrySettings } from './luna-retry-config.js';

const hash = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
export const lunaEgressGroup = config => `sha256:${hash(`proxy:${String(config?.PROXY_ID || '').trim() || 'direct'}`)}`;
const account = config => String(config?.codexAccountKey || '').trim().toLowerCase();
export const isLunaRetryModel = model => /^gpt-[\w.]+-luna(?:-(?:fast|ultrafast))?$/i.test(String(model || ''));

// A deferred Redis callback can finish after the HTTP audit. Emit at most
// one fixed warning per request and condition, without the Redis payload.
function flagGuardFailure(store, flag) {
    if (store[flag] === true) return;
    store[flag] = true;
    try { logger.warn('[LunaRetry] ' + flag); } catch { /* telemetry must not affect delivery */ }
}

// One atomic Redis-time operation. It owns only the new guard keys; canonical
// admission/queue keys are read, never modified. Provider admission remains the
// authority for RPM, leases, fairness, cooldowns and runtime generations.
export const LUNA_RETRY_GUARD_SCRIPT = `
local root, admission = KEYS[1], KEYS[2]
local p = cjson.decode(ARGV[1])
local s = p.settings
local t = redis.call('TIME')
local now = tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
local window = s.windowMs
local ttl = math.ceil(math.max(window*2, s.maxCooldownMs*2, s.probeTtlMs*2))
-- Extend only. A later short-lived reservation must not expire an older
-- active grant; retention covers the greatest live member score as well.
local function retain(key, duration)
  duration = math.ceil(duration)
  if redis.call('PTTL', key) < duration then redis.call('PEXPIRE', key, duration) end
end
local function retainActive(key, duration)
  local last = redis.call('ZRANGE', key, -1, -1, 'WITHSCORES')
  if #last > 0 then duration = math.max(duration, tonumber(last[2])-now+1000) end
  retain(key, duration)
end
local function trim(key, cutoff)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
  return redis.call('ZCARD', key)
end
local function group(g)
  local key = root .. ':group:' .. g
  local failures = trim(key .. ':failures', now-window)
  local untilAt = tonumber(redis.call('HGET', key, 'until') or '0')
  local level = untilAt > now and 'open' or (untilAt > 0 and 'half_open' or (failures > 0 and 'suspect' or 'healthy'))
  return {key=key, failures=failures, level=level,
    probeUntil=tonumber(redis.call('HGET', key, 'probeUntil') or '0')}
end
local function saveFailure(g, who)
  local v = group(g)
  redis.call('ZADD', v.key .. ':failures', now, who)
  retain(v.key .. ':failures', ttl)
  local count = redis.call('ZCARD', v.key .. ':failures')
  if count >= s.failureAccounts then
    local backoff = tonumber(redis.call('HGET', v.key, 'backoff') or '0')
    if v.level ~= 'open' then backoff = math.min(backoff+1, 6) end
    local delay = math.min(s.maxCooldownMs, s.cooldownMs * (2 ^ math.max(0, backoff-1)))
    redis.call('HSET', v.key, 'until', now + math.floor(delay*(0.8+p.jitter*0.4)), 'backoff', backoff, 'probeUntil', 0, 'owner', '')
    retain(v.key, math.max(ttl, delay*1.2+1000))
  end
end
if p.op == 'event' then
  if p.normal then
    local key = root .. ':normal'
    trim(key, now-window)
    redis.call('ZADD', key, 'NX', now, p.id)
    retain(key, ttl)
  end
  if p.failure and p.group ~= '' and p.account ~= '' then
    local key = root .. ':failure-events'
    trim(key, now-window)
    if redis.call('ZADD', key, 'NX', now, p.id) == 1 then saveFailure(p.group, p.account) end
    -- Bound diagnostics independently of traffic rate. Account ZSETs retain
    -- the finite-window evidence; old dedup tokens may be discarded safely.
    redis.call('ZREMRANGEBYRANK', key, 0, -4097)
    retain(key, ttl)
  end
  if p.probe and p.group ~= '' then
    local v = group(p.group)
    if redis.call('HGET', v.key, 'owner') == p.probe then
      if p.success then
        redis.call('DEL', v.key, v.key .. ':failures')
      else
        redis.call('HSET', v.key, 'probeUntil', 0, 'owner', '')
      end
    end
  end
  return cjson.encode({ok=true})
end
if p.op == 'probe' then
  local v = group(p.group)
  if v.level ~= 'half_open' or v.probeUntil > now then return cjson.encode({allowed=false}) end
  redis.call('HSET', v.key, 'probeUntil', now+s.probeTtlMs, 'owner', p.token)
  retain(v.key, math.max(ttl, s.probeTtlMs+1000))
  return cjson.encode({allowed=true})
end
if p.op == 'release_probe' then
  local v = group(p.group)
  if redis.call('HGET', v.key, 'owner') == p.token then redis.call('HSET', v.key, 'probeUntil', 0, 'owner', '') end
  return cjson.encode({ok=true})
end
local function capacity(c)
  local key = admission .. ':active:openai-codex-oauth:' .. c.uuid
  local active = redis.call('ZCOUNT', key, '(' .. now, '+inf')
  local activeLuna = redis.call('ZCOUNT', key .. ':luna', '(' .. now, '+inf')
  local free = 1000000
  if c.limit > 0 then free = math.min(free, math.max(0, c.limit-active)) end
  if c.lunaLimit > 0 then free = math.min(free, math.max(0, c.lunaLimit-activeLuna)) end
  return free
end
if p.op == 'snapshot' then
  local result = {}
  for _, c in ipairs(p.candidates) do
    local v = group(c.group)
    result[c.uuid] = {level=v.level, failures=v.failures, free=capacity(c), probeBusy=v.probeUntil>now}
  end
  return cjson.encode({candidates=result})
end
local activeKey, retriesKey = root .. ':active', root .. ':retries'
if p.op == 'sent' or p.op == 'release' then
  local key = root .. ':reservation:' .. p.token
  local g = redis.call('HGET', key, 'group')
  if not g then return cjson.encode({ok=true}) end
  local groupActive, groupPending = root .. ':active:' .. g, root .. ':pending:' .. g
  if p.op == 'sent' then
    redis.call('HSET', key, 'sent', 1)
    redis.call('ZREM', groupPending, p.token)
  else
    if redis.call('HGET', key, 'sent') ~= '1' and not p.sent then redis.call('ZREM', retriesKey, p.token) end
    redis.call('ZREM', activeKey, p.token)
    redis.call('ZREM', groupActive, p.token)
    redis.call('ZREM', groupPending, p.token)
    redis.call('DEL', key)
  end
  return cjson.encode({ok=true})
end
if p.op == 'reserve' then
  local normals = trim(root .. ':normal', now-window)
  local retries = trim(retriesKey, now-window)
  local allowedCount = math.floor(normals*s.maxRetryRatio) + s.retryBurst
  local remaining = math.max(0, allowedCount-retries)
  local denied = nil
  local function deny(reason) if not denied then denied=reason end end
  if p.ttlMs <= 0 then deny('retry_deadline') end
  local boot = redis.call('GET', admission .. ':recovery:boot')
  if not boot then deny('retry_coordination_unavailable') end
  if boot and redis.call('ZCOUNT', admission .. ':weighted:' .. boot .. ':openai-codex-oauth:waiting', '(' .. now, '+inf') > 0 then deny('normal_queue_priority') end
  if remaining <= 0 then deny('retry_amplification_budget') end
  if trim(activeKey, now) >= s.maxConcurrentRetries then deny('retry_concurrency_budget') end
  local groupActive, groupPending = root .. ':active:' .. p.group, root .. ':pending:' .. p.group
  if trim(groupActive, now) >= s.maxConcurrentRetriesPerGroup then deny('egress_retry_budget') end
  local free = 0
  for _, c in ipairs(p.candidates) do
    free = free+capacity(c)
    if p.slotHeldProviderUuid == c.uuid then free=free+1 end
  end
  if not p.internalRetry and free - trim(groupPending, now) <= s.reserveNormalSlots then deny('normal_capacity_reserved') end
  if p.enforceEgress then
    local v = group(p.group)
    if v.level == 'open' or v.level == 'half_open' then deny('egress_unhealthy') end
  end
  if not denied or p.shadow then
    redis.call('ZADD', retriesKey, now, p.token)
    retain(retriesKey, math.max(ttl, window+1000))
    for _, key in ipairs({activeKey, groupActive}) do
      redis.call('ZADD', key, now+p.ttlMs, p.token)
      retainActive(key, math.max(ttl,p.ttlMs+1000))
    end
    if not p.slotHeldProviderUuid then
      redis.call('ZADD', groupPending, now+p.ttlMs, p.token)
      retainActive(groupPending, math.max(ttl,p.ttlMs+1000))
    end
    redis.call('HSET', root .. ':reservation:' .. p.token, 'group', p.group, 'sent', 0)
    retain(root .. ':reservation:' .. p.token, math.max(ttl,p.ttlMs+1000))
  end
  return cjson.encode({allowed=not denied, reserved=not denied or p.shadow,
    reason=denied or 'retry_budget_available', budgetRemaining=math.max(0, remaining-1)})
end
return cjson.encode({ok=false})
`;

export function recordLunaRouting(fields, store = requestContext.getStore()) {
    if (store.requestAudit) store.requestAudit.lunaRouting = { ...(store.requestAudit.lunaRouting || {}), ...fields };
}

// Called immediately before a same-account internal resend. The original
// account lease remains owned by A; this reserves only retry amplification.
export async function reserveLunaInternalRetry({providerUuid,signal} = {}) {
    signal=getRequestAbortSignal(null,signal);
    throwIfRequestAborted(signal);
    const store = requestContext.getStore(), guard = store.lunaRetryGuardSession?.guard;
    if (!store.lunaDeadline || !guard || guard.settings().budgetMode === 'off') {
        return {allowed:true,release:async()=>{}};
    }
    const existing = store.lunaRetryReservation;
    if (existing?.providerUuid === providerUuid && !existing.started && !existing.released) return existing;
    if (store.lunaInternalRetryPending?.providerUuid === providerUuid) return store.lunaInternalRetryPending.promise;
    const promise = (async()=>{
        guard.observe(store);
        if (store.lunaRetryPending?.size) await Promise.all([...store.lunaRetryPending]);
        throwIfRequestAborted(signal);
        const provider = guard.pool.providerStatus?.['openai-codex-oauth']?.find(p=>p.uuid===providerUuid);
        const scope = getProviderLeaseScope(store);
        const owned = scope.byProvider.get(`openai-codex-oauth:${providerUuid}`)?.size > 0
            || store.localCodexGroups?.get(`openai-codex-oauth:${providerUuid}`)?.length > 0;
        if (!provider || !owned || scope.closed) return {allowed:false,reason:'internal_retry_slot_unconfirmed'};
        const ttlMs = 110000 - (performance.now()-store.lunaDeadline.startedAt);
        if (ttlMs <= 0) return {allowed:false,reason:'retry_deadline'};
        const reservation = await guard.reserve([provider],lunaEgressGroup(provider.config||provider),
            {signal,ttlMs,slotHeldProviderUuid:providerUuid,internalRetry:true});
        if (reservation.allowed) {reservation.providerUuid=providerUuid;store.lunaRetryIsRetry=true;}
        return reservation;
    })();
    store.lunaInternalRetryPending = {providerUuid,promise};
    try {return await promise;} finally {if(store.lunaInternalRetryPending?.promise===promise)delete store.lunaInternalRetryPending;}
}

export class LunaRetryGuard {
    constructor(pool) { this.pool = pool; }
    session(store = requestContext.getStore()) {
        if (store.lunaRetryGuardSession?.guard === this) return store.lunaRetryGuardSession;
        const coordination = this.pool.coordination;
        return store.lunaRetryGuardSession = {guard:this,coordination,namespace:coordination?.namespace,
            settings:lunaRetrySettings(this.pool.globalConfig)};
    }
    settings() { return this.session().settings; }
    // Health and budget policies need shared telemetry; the retry exit preference does not.
    observing() { const s = this.settings(); return s.egressMode !== 'off' || s.budgetMode !== 'off'; }
    enabled() { return this.observing() || this.settings().retryEgressMode !== 'off'; }

    async call(op, payload = {}) {
        const {coordination,namespace} = this.session();
        if (!coordination?.redis?.evalScript || !namespace || coordination.ready === false || coordination.recovering) {
            throw new Error('luna_retry_coordination_unavailable');
        }
        const settings = this.settings(), store = requestContext.getStore();
        const execute = (operation, data) => {
            // Do not shorten the shared client's native timeout: that client
            // destroys its socket on timeout, including unrelated lease calls.
            const pending = Promise.resolve().then(() => coordination.redis.evalScript('luna-retry-guard-v1', LUNA_RETRY_GUARD_SCRIPT,
                [`${namespace}:luna-retry:v1`, namespace],
                [JSON.stringify({ op:operation, ...data, settings, jitter:Math.random() })]));
            coordination.pendingOperations?.add(pending);
            const done = () => coordination.pendingOperations?.delete(pending);
            pending.then(done, done);
            return pending;
        };
        const operation = execute(op, payload);
        let timer;
        try {
            const result = await Promise.race([operation, new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('luna_retry_operation_deadline')), settings.redisTimeoutMs);
            })]);
            const parsed = typeof result === 'string' ? JSON.parse(result) : result;
            if (!parsed || typeof parsed !== 'object') throw new Error('luna_retry_invalid_reply');
            return parsed;
        } catch (error) {
            // A lost/late grant must never create a usable retry. Undo it by
            // owner token on its original namespace after the native call ends.
            // Drain tracks this operation; Redis TTL remains the final fallback.
            if (payload.token && ['reserve','probe'].includes(op)) {
                const cleanup = () => execute(op === 'reserve' ? 'release' : 'release_probe',
                    {token:payload.token,group:payload.group}).catch(() => flagGuardFailure(store, 'lunaRetryReleaseUncertain'));
                operation.then(cleanup, cleanup);
            }
            throw error;
        } finally { clearTimeout(timer); }
    }

    candidates(providers) {
        return providers.map(p => ({ uuid: p.uuid || p.config?.uuid, group: lunaEgressGroup(p.config || p),
            limit: Number((p.config || p).concurrencyLimit) || 0,
            lunaLimit: Number((p.config || p).lunaConcurrencyLimit) || 0 }));
    }

    // Attempt observers never block or reject the business path. Their bounded
    // operations are tracked in the existing request scope for finish/drain.
    track(promise, store = requestContext.getStore()) {
        const scope = getProviderLeaseScope(store);
        const pending = Promise.resolve(promise).catch(() => {
            flagGuardFailure(store, 'lunaRetryTelemetryFailed');
        }).finally(() => { scope.pending.delete(pending); store.lunaRetryPending?.delete(pending); });
        scope.pending.add(pending);
        (store.lunaRetryPending ||= new Set()).add(pending);
        return pending;
    }

    observe(store = requestContext.getStore()) {
        if (!this.observing()) return;
        store.lunaRetryObserver = (phase, attempt) => {
            if (attempt.providerType !== 'openai-codex-oauth' || attempt.stream !== false
                || !isLunaRetryModel(attempt.plannedModel || attempt.outboundModel)) return;
            const p = this.pool.providerStatus?.[attempt.providerType]?.find(item => item.uuid === attempt.providerUuid);
            if (!p) return;
            const cfg = {...(p.config || p)};
            cfg.codexAccountKey ||= this.pool.getProviderIdentity?.(attempt.providerType, attempt.providerUuid)?.codexAccountKey;
            const group = lunaEgressGroup(cfg);
            const reservation = store.lunaRetryReservation;
            if (phase === 'begin') {
                if (reservation && !reservation.started) {
                    reservation.started = true;
                    reservation.beforeRelease = this.call('sent', { token: reservation.token });
                    this.track(reservation.beforeRelease, store);
                } else if (!store.lunaRetryIsRetry && !store.lunaRetryPrimaryCounted) {
                    store.lunaRetryPrimaryCounted = true;
                    this.track(this.call('event', { id: hash(attempt.attemptId), normal: true }), store);
                }
                return;
            }
            const failure = ['timeout', 'completion_timeout'].includes(attempt.noContentReason)
                || attempt.errorCode === 'ECONNRESET';
            if (failure && account(cfg)) (store.lunaRetryObservedFailures ||= new Set()).add(attempt.providerUuid);
            const probe = store.lunaRetryProbe;
            const outcome = this.call('event', { id: hash(attempt.attemptId), failure, success: attempt.status === 'success',
                group, account: account(cfg) ? hash(account(cfg)) : '',
                probe: probe?.group === group ? probe.token : undefined });
            this.track(outcome, store);
            if (probe?.group === group) { probe.beforeRelease = outcome; this.track(probe.release(), store); }
            if (reservation?.started) this.track(reservation.release(), store);
        };
    }

    resource(op, { token, group }, signal, store = requestContext.getStore()) {
        const scope = getProviderLeaseScope(store);
        const signals = [...new Set([signal, scope.abortController.signal].filter(Boolean))];
        let released = false, pending;
        const resource = { token, group, get released() { return released; } };
        const release = () => {
            if (released) return pending || Promise.resolve();
            released = true;
            signals.forEach(s => s.removeEventListener('abort', onAbort));
            pending = Promise.resolve(resource.beforeRelease).catch(() => {}).then(() => requestContext.run(store,
                () => this.call(op, { token, group, sent:resource.started === true })))
                .catch(() => flagGuardFailure(store, 'lunaRetryReleaseUncertain'));
            return pending;
        };
        const onAbort = () => { this.track(release(), store); };
        signals.forEach(s => s.addEventListener('abort', onAbort, { once: true }));
        if (signals.some(s => s.aborted) || scope.closed) onAbort();
        resource.release = release;
        return resource;
    }

    async snapshot(providers) {
        const result = await this.call('snapshot', { candidates: this.candidates(providers) });
        if (!result.candidates || typeof result.candidates !== 'object') throw new Error('luna_retry_invalid_snapshot');
        return result.candidates;
    }

    async filterPrimary(providers, { signal } = {}) {
        const settings = this.settings();
        const store = requestContext.getStore();
        delete store.lunaPrimaryHealthRanks;
        this.observe();
        if (settings.egressMode === 'off' || providers.length === 0) {
            recordLunaRouting({reason:'primary_egress_off',eligibleCount:providers.length});
            return providers;
        }
        let snapshot;
        try { snapshot = await this.snapshot(providers); }
        catch {
            flagGuardFailure(store, 'lunaRetryTelemetryFailed');
            recordLunaRouting({ reason: 'egress_observation_unavailable', eligibleCount: providers.length });
            return providers;
        }
        throwIfRequestAborted(signal);
        const healthy = providers.filter(p => snapshot[p.uuid]?.level === 'healthy' && snapshot[p.uuid]?.free > 0);
        const affected = providers.some(p => ['suspect','open','half_open'].includes(snapshot[p.uuid]?.level));
        if (!affected) { recordLunaRouting({reason:'primary_egress_healthy',eligibleCount:providers.length}); return providers; }
        if (settings.egressMode === 'shadow') {
            recordLunaRouting({ reason: 'shadow_egress_deweighted', eligibleCount: healthy.length });
            return providers;
        }
        // Preserve the complete eligibility set. RPM, live lease capacity and
        // affinity are evaluated later by the atomic admission operation.
        store.lunaPrimaryHealthRanks = new Map(providers.map(p=>[p.uuid,
            {healthy:0,suspect:1,open:2,half_open:3}[snapshot[p.uuid]?.level] ?? 0]));
        if (store.lunaRetryProbe && !store.lunaRetryProbe.released) {
            const existing = providers.find(p => p.uuid === store.lunaRetryProbe.uuid);
            if (existing) {store.lunaPrimaryHealthRanks.set(existing.uuid,-1);return providers;}
            await store.lunaRetryProbe.release();
        }
        if (!store.lunaRetryProbe) {
            const candidate = providers.find(p => snapshot[p.uuid]?.level === 'half_open'
                && snapshot[p.uuid]?.free > 0 && !snapshot[p.uuid]?.probeBusy);
            if (candidate) {
                const group = lunaEgressGroup(candidate.config || candidate), token = randomUUID();
                let claim;
                try {
                    claim = await this.call('probe', { group, token });
                } catch (error) {
                    // The Redis operation does not consume the caller's signal.
                    // An overlapping cancellation must not hide a real failure.
                    flagGuardFailure(store, 'lunaRetryTelemetryFailed');
                    if (signal?.aborted) throw error;
                }
                if (claim?.allowed) {
                    // Register ownership before checking cancellation: a late
                    // grant still needs exactly one release.
                    store.lunaRetryProbe = this.resource('release_probe', { group, token }, signal, store);
                    store.lunaRetryProbe.uuid = candidate.uuid;
                }
                throwIfRequestAborted(signal);
                if (claim?.allowed) {
                    recordLunaRouting({ targetGroup: group, reason: 'egress_half_open_probe', eligibleCount: 1 });
                    store.lunaPrimaryHealthRanks.set(candidate.uuid,-1);
                    return providers;
                }
            }
        }
        // Never turn an advisory egress signal into a fleet-wide outage. With
        // no known spare healthy capacity, ordinary admission retains control.
        recordLunaRouting({ reason: healthy.length ? 'egress_deweighted' : 'egress_capacity_fallback', eligibleCount: healthy.length });
        return providers;
    }

    primarySelected(providerUuid) {
        const store = requestContext.getStore(),probe=store.lunaRetryProbe;
        if ((store.lunaPrimaryHealthRanks?.get(providerUuid) ?? 0)>0)recordLunaRouting({reason:'egress_capacity_fallback'},store);
        if (probe && probe.uuid !== providerUuid && !probe.released) {
            recordLunaRouting({reason:'egress_probe_unavailable_fallback'},store);
            this.track(probe.release(),store);
        }
    }

    async retryGroups(providers, source, { signal, retryCause } = {}) {
        const s = this.settings();
        const store = requestContext.getStore();
        const sourceGroup = lunaEgressGroup(source.config || source);
        // Ordering only: every account keeps its own exit, RPM and concurrency
        // limits, and the source exit stays available as the last resort.
        const advisoryGroups = levels => {
            if (s.retryEgressMode !== 'prefer') return [{ group: null, providers }];
            const ranked = [[], [], []];
            for (const p of providers) {
                const level = levels?.[p.uuid]?.level;
                ranked[lunaEgressGroup(p.config || p) === sourceGroup ? 2 : level && level !== 'healthy' ? 1 : 0].push(p);
            }
            return ranked.filter(list => list.length).map(list => ({ group: null, providers: list }));
        };
        const eligibleReason = `retry_${retryCause === 'ECONNRESET' ? 'reset' : retryCause === 'timeout' ? 'timeout' : 'no_content'}_eligible`;
        // The exit preference alone is a local sort: it must not spend any of
        // the remaining retry deadline on Redis.
        if (!this.observing()) {
            recordLunaRouting({ sourceGroup, eligibleCount: providers.length, reason: eligibleReason });
            return advisoryGroups();
        }
        this.observe(store);
        if (store.lunaRetryPending?.size) await Promise.all([...store.lunaRetryPending]);
        throwIfRequestAborted(signal);
        if (['timeout','ECONNRESET'].includes(retryCause)
            && !store.lunaRetryObservedFailures?.has(source.uuid) && account(source.config || source)) {
            try {
                await this.call('event', { id: hash(`source:${store.requestId || randomUUID()}:${source.uuid}`),
                    failure: true, group: lunaEgressGroup(source.config || source), account: hash(account(source.config || source)) });
            } catch { flagGuardFailure(store, 'lunaRetryTelemetryFailed'); }
        }
        let snapshot;
        try { snapshot = await this.snapshot(providers); }
        catch {
            flagGuardFailure(store, 'lunaRetryTelemetryFailed');
            recordLunaRouting({ sourceGroup, eligibleCount: 0, reason: 'retry_coordination_unavailable' });
            if (s.budgetMode === 'enforce' || s.egressMode === 'enforce') return [];
            return advisoryGroups();
        }
        throwIfRequestAborted(signal);
        const groups = new Map();
        for (const p of providers) {
            const group = lunaEgressGroup(p.config || p), state = snapshot[p.uuid];
            if (!state || state.free <= 0 || ['open','half_open'].includes(state.level)) continue;
            if (!groups.has(group)) groups.set(group, { group, providers: [], suspect: state.level === 'suspect' });
            groups.get(group).providers.push(p);
        }
        const bySource = (a,b) => Number(a.group === sourceGroup)-Number(b.group === sourceGroup);
        const bySuspect = (a,b) => Number(a.suspect)-Number(b.suspect);
        const [first, second] = s.retryEgressMode === 'prefer' ? [bySource, bySuspect] : [bySuspect, bySource];
        const ordered = [...groups.values()].sort((a,b) => first(a,b) || second(a,b) || a.group.localeCompare(b.group));
        recordLunaRouting({ sourceGroup, eligibleCount: ordered.reduce((n,g) => n+g.providers.length,0),
            reason: ordered.length ? eligibleReason : 'no_healthy_egress' });
        if (s.egressMode !== 'enforce') return advisoryGroups(snapshot);
        return ordered;
    }

    async reserve(providers, group, { signal, ttlMs = 110000, slotHeldProviderUuid, internalRetry = false } = {}) {
        throwIfRequestAborted(signal);
        const settings = this.settings();
        if (settings.budgetMode === 'off') return { allowed: true, release: async () => {} };
        const token = randomUUID();
        // A mixed-group legacy selection cannot be charged to an arbitrary exit.
        // The caller groups candidates whenever the shared budget is enforced.
        group ||= lunaEgressGroup(providers[0]?.config || providers[0]);
        let result;
        try {
            result = await this.call('reserve', { token, group, candidates: this.candidates(providers),
                ttlMs: Math.floor(Math.min(120000, Math.max(0, ttlMs))), slotHeldProviderUuid, internalRetry,
                shadow: settings.budgetMode === 'shadow',
                enforceEgress: settings.egressMode === 'enforce' });
        } catch {
            flagGuardFailure(requestContext.getStore(), 'lunaRetryTelemetryFailed');
            result = { allowed: false, reason: 'retry_coordination_unavailable', budgetRemaining: 0 };
        }
        recordLunaRouting({ reason: `${settings.budgetMode === 'shadow' ? 'shadow_' : ''}${result.reason}`,
            budgetRemaining: Number(result.budgetRemaining) || 0 });
        if (result.allowed !== true && !(settings.budgetMode === 'shadow' && result.reserved)) {
            return { ...result, allowed: settings.budgetMode === 'shadow', release: async () => {} };
        }
        const store = requestContext.getStore();
        const reservation = this.resource('release', { token, group }, signal, store);
        store.lunaRetryReservation = reservation;
        if (signal?.aborted || getProviderLeaseScope(store).closed) {
            await reservation.release();
            throwIfRequestAborted(signal);
            return { allowed: false, release: reservation.release };
        }
        return Object.assign(reservation, { allowed: true,
            ...(settings.budgetMode === 'shadow' ? {shadowReason:result.reason} : {}) });
    }
}
