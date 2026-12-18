import { ProviderWeightedQueue } from './provider-weighted-queue.js';
import { nonLunaWeight } from '../providers/openai/non-luna-weight.js';
import { weightedQueueScript } from './provider-weighted-queue-lua.js';
import { PROVIDER_RPM_SCRIPT } from './provider-rpm.js';
import { recordCodexGroupRejection } from '../providers/openai/codex-group-limits.js';
import { CODEX_GROUP_STATUS_SCRIPT } from './codex-group-status.js';
import requestContext from '../utils/context.js';
import { createHash, randomUUID } from 'crypto';
import { providerRpmState, createProviderRpmError } from './provider-rpm.js';
import { providerLeaseOwner, getProviderLeaseScope } from './provider-lease-scope.js';
import { validateOpenAIQuotaState } from './provider-state-validation.js';

export class CoordinationUnavailableError extends Error {
    constructor(message = 'Runtime coordination is unavailable', cause = null) {
        super(message);
        this.name = 'CoordinationUnavailableError';
        this.code = 'COORDINATION_UNAVAILABLE';
        this.status = 503;
        this.statusCode = 503;
        if (cause) this.cause = cause;
    }
}

export const OPENAI_QUOTA_STATE_SCRIPT = `
local key = KEYS[1] .. ':openai-quota:' .. ARGV[1]
local raw = redis.call('GET', key)
if ARGV[2] == 'read' then return raw or 'null' end
local state = raw and cjson.decode(raw) or nil
local version = state and state.version or ''
if version ~= ARGV[3] then return 0 end
if ARGV[5] == 'strict' and state then
  local incoming = cjson.decode(ARGV[4])
  if type(state.revision) ~= 'number' or state.revision < 0 or state.revision % 1 ~= 0 or incoming.revision ~= state.revision + 1 then return 0 end
end
redis.call('SET', key, ARGV[4])
return 1
`;

const ACQUIRE_SCRIPT = `
local epoch = ARGV[1]
local lease_id = ARGV[2]
local ttl_ms = tonumber(ARGV[3])
local worker_id = ARGV[4]
local candidates = cjson.decode(ARGV[5])
local diagnostic_only = ARGV[17] == 'native-quality-once'
local affinity_token = ARGV[8] or ''
local affinity_key = affinity_token ~= '' and (KEYS[1] .. ':affinity:' .. affinity_token) or nil
local affinity_provider_key = affinity_key and redis.call('GET', affinity_key) or nil
-- Read an existing Codex session binding without changing or deleting it.
-- The candidate loop below still enforces the current key's eligible pool.
local legacy_affinity_token = ARGV[15] or ''
if affinity_key and not affinity_provider_key and legacy_affinity_token ~= '' then
  affinity_provider_key = redis.call('GET', KEYS[1] .. ':affinity:' .. legacy_affinity_token)
end
local routed_provider_key = ARGV[10] or ''
local probe_owner = ARGV[11] or ''
local probe_ttl_ms = tonumber(ARGV[12] or '30000')
local boot_id = redis.call('GET', KEYS[1] .. ':recovery:boot')
if not boot_id or boot_id ~= ARGV[7] then
  return cjson.encode({ coordinationRestarted = true, bootId = boot_id })
end
local mixed_scope = ARGV[14] or ''
local mixed_key = KEYS[1] .. ':mixed-rr:' .. mixed_scope
-- Only the non-Luna OAuth text pool supplies this field. Never interpret
-- legacy rotation timestamps as scores, even during a rolling upgrade.
local swrr = mixed_scope ~= '' and candidates[1] and candidates[1].nonLunaWeight ~= nil
local scores, total_weight, top_score, unequal = {}, 0, -math.huge, false
if swrr then mixed_key = KEYS[1] .. ':non-luna-swrr:' .. mixed_scope end
local mixed_time = redis.call('TIME')
local mixed_now = tonumber(mixed_time[1]) * 1000 + math.floor(tonumber(mixed_time[2]) / 1000)
ARGV[6]=tostring(mixed_now)
local best_rank = nil
local best_turn = nil
local best = nil
local best_active = nil
local best_priority = nil
local best_health_rank = nil
local best_preferred = false
local affinity_candidate = nil
local affinity_active = nil
local affinity_pending = false
local probe_blocked = false
local cooling_count = 0
local rpm_blocked_count = 0
local rpm_retry = nil
local nearest_cooldown_ttl = nil
local blocked_groups = {}
-- A wait is a short, owner-fenced intent, not a lease or an RPM reservation.
-- Both direct selection and the weighted dispatch pump run this same script.
local quality_fleet = KEYS[1] .. ':quality-fleet'
local wait_prefix = KEYS[1] .. ':quality-wait:' .. boot_id .. ':'
local wait_id = diagnostic_only and (ARGV[18] or '') or ''
local wait_ms = math.min(60000, tonumber(ARGV[19]) or 0)
local yield_slot = {}
local function fleet_full()
  redis.call('ZREMRANGEBYSCORE', quality_fleet, '-inf', mixed_now)
  return redis.call('ZCARD', quality_fleet) >= 4
end
local function quality_priority(c, active_key, active, group_active, group_allowed, can_try)
  if c.providerType ~= 'openai-codex-oauth' then return false end
  local key = wait_prefix .. c.key
  local raw = redis.call('GET', key)
  if not diagnostic_only and not raw then return false end
  local w = raw and cjson.decode(raw)
  local occupied = redis.call('EXISTS', KEYS[1] .. ':quality-active:' .. c.key) == 1 or fleet_full()
  if diagnostic_only then
    if w and w.id ~= wait_id then return true end
    -- Clear our old intent on every terminal outcome, including a denied debit.
    if w then redis.call('DEL', key) end
    if can_try and not occupied and wait_id ~= '' and wait_ms > 0
        and (not group_allowed or (c.concurrencyLimit > 0 and active >= c.concurrencyLimit)) then
      local deadline = math.min(w and w.deadline or math.huge, mixed_now + wait_ms)
      if deadline > mixed_now then
        redis.call('SET', key, cjson.encode({id=wait_id, deadline=deadline, candidate=c}),
          'PX', math.min(2000, deadline - mixed_now))
      end
    end
    return occupied
  end
  if occupied or w.deadline <= mixed_now then return false end
  local q = w.candidate
  if c.cooldownGeneration and q.cooldownGeneration and c.cooldownGeneration ~= q.cooldownGeneration then return false end
  -- A Luna request may use the last free total slot while the diagnostic's
  -- nonLuna group is full. Only protect a slot the diagnostic can actually use.
  local total, group = q.concurrencyLimit, q.groupConcurrencyLimit
  local non_luna = group_active
  if c.limitGroup ~= 'nonLuna' then
    non_luna = redis.call('ZCOUNT', active_key .. ':nonLuna', '(' .. ARGV[6], '+inf')
  end
  if (total > 0 and active >= total) or (group > 0 and non_luna >= group) then return false end
  local last_total = total > 0 and active + 1 >= total
  local last_group = c.limitGroup == 'nonLuna' and group > 0 and non_luna + 1 >= group
  if not last_total and not last_group then return false end
  if q.cooldownHash and redis.call('EXISTS', KEYS[1] .. ':model-cooldown:' .. q.cooldownHash) == 1 then return false end
  local rpm = cjson.decode(rpm_status({q.rpmHash,tostring(q.rpmLimit),'peek','','nonLuna',tostring(q.groupRpmLimit)}))
  return rpm.allowed
end
-- Inspect the live queue once per selection. Matching IDs and deadlines, not
-- counts, keeps unclassified waiters protected during a worker transition.
local queue_root = KEYS[1] .. ':weighted:' .. boot_id .. ':openai-codex-oauth'
local waiting = queue_root .. ':waiting'
local queue_busy, only_luna = nil, false
local luna_accounts = {}
local pending_by_account = {}
local function check_queue()
  queue_busy = redis.call('ZCOUNT', waiting, '(' .. ARGV[6], '+inf') > 0
  if not swrr then return end
  -- Unclaimed grants already occupy concurrency slots but have not debited RPM.
  for _, id in ipairs(redis.call('ZRANGEBYSCORE', queue_root .. ':grants', '(' .. ARGV[6], '+inf')) do
    local lease = redis.call('HMGET', KEYS[1] .. ':lease:' .. id, 'providerKey', 'limitGroup')
    if lease[1] then
      local counts = pending_by_account[lease[1]] or {total=0, nonLuna=0}
      counts.total = counts.total + 1
      if lease[2] == 'nonLuna' then counts.nonLuna = counts.nonLuna + 1 end
      pending_by_account[lease[1]] = counts
    end
  end
  if not queue_busy then return end
  local live = redis.call('ZRANGEBYSCORE', waiting, '(' .. ARGV[6], '+inf', 'WITHSCORES')
  for i=1,#live,2 do
    local raw = redis.call('HGET', queue_root .. ':luna-waiters', live[i])
    if not raw then return end
    local waiter = cjson.decode(raw)
    if waiter.deadline ~= tonumber(live[i+1]) then return end
    for key in pairs(waiter.accounts) do luna_accounts[key] = true end
  end
  only_luna = true
end
local function protect_luna(c, active_key, active, limit, rpm)
  if not luna_accounts[c.key] then return false end
  -- The pump may not have run since a release. Leave the last shared
  -- concurrency slot / RPM permit for a Luna waiter that can use it.
  local last_slot = limit > 0 and active + 1 >= limit
  local pending = pending_by_account[c.key]
  local last_send = rpm and rpm.limit > 0 and rpm.used + (pending and pending.total or 0) + 1 >= rpm.limit
  if not last_slot and not last_send then return false end
  if c.lunaConcurrencyLimit > 0 and redis.call('ZCARD',active_key .. ':luna') >= c.lunaConcurrencyLimit then return false end
  if c.lunaRpmLimit > 0 then
    local state = cjson.decode(rpm_status({c.rpmHash,tostring(c.rpmLimit),'peek','','luna',tostring(c.lunaRpmLimit)},c))
    if not state.allowed then return false end
  end
  return true
end
for _, candidate in ipairs(candidates) do
  local check_waiters = not diagnostic_only and candidate.providerType == 'openai-codex-oauth' and ARGV[16] ~= 'queue-dispatch'
  if check_waiters and queue_busy == nil then check_queue() end
  local queued = check_waiters and queue_busy
  local rpm = nil
  local rpm_blocked = false
  local pending_grant = false
  if candidate.providerType == 'openai-codex-oauth' and (tonumber(candidate.rpmLimit or 0) > 0 or tonumber(candidate.groupRpmLimit or 0) > 0) then
    local state = cjson.decode(rpm_status({candidate.rpmHash,tostring(candidate.rpmLimit or 0),'peek','',candidate.limitGroup or '',tostring(candidate.groupRpmLimit or 0)},candidate))
    rpm = state
    rpm_blocked = not state.allowed
    pending_grant = state.pendingGrant == true
    if rpm_blocked then
      rpm_blocked_count = rpm_blocked_count + 1
      if not rpm_retry or state.retryAfterMs < rpm_retry then rpm_retry=state.retryAfterMs end
    end
  end
  local cooling = candidate.cooldownHash and candidate.cooldownHash ~= ''
    and redis.call('EXISTS', KEYS[1] .. ':model-cooldown:' .. candidate.cooldownHash) == 1
  if cooling then
    cooling_count = cooling_count + 1
    local cooldown_ttl = redis.call('PTTL', KEYS[1] .. ':model-cooldown:' .. candidate.cooldownHash)
    if cooldown_ttl and cooldown_ttl > 0 and (not nearest_cooldown_ttl or cooldown_ttl < nearest_cooldown_ttl) then
      nearest_cooldown_ttl = cooldown_ttl
    end
  end
  local probe_busy = candidate.probeHash and candidate.probeHash ~= ''
    and redis.call('EXISTS', KEYS[1] .. ':model-probe:' .. candidate.probeHash) == 1
  if probe_busy then probe_blocked = true end
  local active_key = KEYS[1] .. ':active:' .. candidate.key
  local now_ms = tonumber(ARGV[6])
  redis.call('ZREMRANGEBYSCORE', active_key, '-inf', now_ms)
  local active = tonumber(redis.call('ZCARD', active_key) or '0')
  local limit = tonumber(candidate.concurrencyLimit or 0)
  local group_limit = tonumber(candidate.groupConcurrencyLimit or 0)
  local group_active = 0
  if candidate.limitGroup and candidate.limitGroup ~= '' then
    for _, group in ipairs({'luna', 'nonLuna'}) do
      redis.call('ZREMRANGEBYSCORE', active_key .. ':' .. group, '-inf', now_ms)
    end
    local group_key = active_key .. ':' .. candidate.limitGroup
    group_active = redis.call('ZCARD', group_key)
  end
  local group_allowed = group_limit <= 0 or group_active < group_limit
  if queued and only_luna and candidate.limitGroup == 'nonLuna' then
    queued = protect_luna(candidate, active_key, active, limit, rpm)
  end
  local pending = pending_by_account[candidate.key]
  if pending and rpm and ((rpm.limit > 0 and rpm.used + pending.total >= rpm.limit)
      or (rpm.groupLimit > 0 and rpm.groupUsed + pending.nonLuna >= rpm.groupLimit)) then
    queued = true
  end
  yield_slot[candidate.key] = quality_priority(candidate, active_key, active, group_active, group_allowed,
    not rpm_blocked and not cooling and not probe_busy)
  if not group_allowed then table.insert(blocked_groups, candidate) end
  -- An outstanding grant is temporary capacity pressure. Keep the binding
  -- even when this request must use a different account.
  if group_allowed and not queued and (not rpm_blocked or pending_grant) and not cooling and not probe_busy and affinity_provider_key and candidate.key == affinity_provider_key then
    affinity_candidate = candidate
    affinity_pending = pending_grant
    affinity_active = active
  end
  if group_allowed and not yield_slot[candidate.key] and not queued and not rpm_blocked and not cooling and not probe_busy and (limit <= 0 or active < limit) then
    local priority = tonumber(candidate.priority or 0)
    local preferred = candidate.preferred == true
    local health_rank = tonumber(candidate.lunaHealthRank or 0)
    if swrr then
      local weight = candidate.nonLunaWeight
      local score = tonumber(redis.call('HGET', mixed_key, candidate.key) or '0') + weight
      scores[candidate.key] = score
      total_weight = total_weight + weight
      if weight ~= candidates[1].nonLunaWeight then unequal = true end
      if score > top_score then
        best = candidate
        top_score = score
      end
    elseif mixed_scope ~= '' then
      local reset_at = tonumber(candidate.mixedResetAt or 0)
      local rank = 9007199254740991
      if reset_at > mixed_now and reset_at - mixed_now < 259200000 then rank = reset_at end
      local turn = tonumber(redis.call('HGET', mixed_key, candidate.key) or '0')
      if best == nil or rank < best_rank or (rank == best_rank and turn < best_turn) then
        best = candidate
        best_rank = rank
        best_turn = turn
      end
    elseif best == nil or health_rank < best_health_rank
      or (health_rank == best_health_rank and ((preferred and not best_preferred)
      or (preferred == best_preferred and (active < best_active or (active == best_active and priority < best_priority))))) then
      best = candidate
      best_active = active
      best_priority = priority
      best_preferred = preferred
      best_health_rank = health_rank
    end
  end
end
if affinity_candidate then
  local affinity_limit = tonumber(affinity_candidate.concurrencyLimit or 0)
  if not affinity_pending and not yield_slot[affinity_candidate.key] and (affinity_limit <= 0 or affinity_active < affinity_limit)
    and (not best_health_rank or tonumber(affinity_candidate.lunaHealthRank or 0) <= best_health_rank) then
    best = affinity_candidate
  end
elseif affinity_key and affinity_provider_key then
  redis.call('DEL', affinity_key)
end
local affinity_binding_key = best and best.key or nil
if routed_provider_key ~= '' then
  for _, candidate in ipairs(candidates) do
    local routed_cooling = candidate.cooldownHash and candidate.cooldownHash ~= ''
      and redis.call('EXISTS', KEYS[1] .. ':model-cooldown:' .. candidate.cooldownHash) == 1
    local routed_probe_busy = candidate.probeHash and candidate.probeHash ~= ''
      and redis.call('EXISTS', KEYS[1] .. ':model-probe:' .. candidate.probeHash) == 1
    if candidate.key == routed_provider_key and not yield_slot[candidate.key] and not routed_cooling and not routed_probe_busy
      and not (candidate.providerType == 'openai-codex-oauth' and ARGV[16] ~= 'queue-dispatch' and redis.call('ZCOUNT', KEYS[1] .. ':weighted:' .. boot_id .. ':openai-codex-oauth:waiting', '(' .. ARGV[6], '+inf') > 0) then
      local routed_active_key = KEYS[1] .. ':active:' .. candidate.key
      local routed_now_ms = tonumber(ARGV[6])
      redis.call('ZREMRANGEBYSCORE', routed_active_key, '-inf', routed_now_ms)
      local routed_active = tonumber(redis.call('ZCARD', routed_active_key) or '0')
      local routed_limit = tonumber(candidate.concurrencyLimit or 0)
      local routed_rpm_allowed = true
      if candidate.providerType == 'openai-codex-oauth' and (tonumber(candidate.rpmLimit or 0) > 0 or tonumber(candidate.groupRpmLimit or 0) > 0) then
        routed_rpm_allowed = cjson.decode(rpm_status({candidate.rpmHash,tostring(candidate.rpmLimit or 0),'peek','',candidate.limitGroup or '',tostring(candidate.groupRpmLimit or 0)},candidate)).allowed
      end
      local routed_group_limit = tonumber(candidate.groupConcurrencyLimit or 0)
      local routed_group_active = 0
      if candidate.limitGroup and candidate.limitGroup ~= '' then
        local group_key = routed_active_key .. ':' .. candidate.limitGroup
        redis.call('ZREMRANGEBYSCORE', group_key, '-inf', routed_now_ms)
        routed_group_active = redis.call('ZCARD', group_key)
      end
      if routed_rpm_allowed and (routed_limit <= 0 or routed_active < routed_limit) and (routed_group_limit <= 0 or routed_group_active < routed_group_limit)
        and (not best_health_rank or tonumber(candidate.lunaHealthRank or 0) <= best_health_rank) then
        best = candidate
      end
      break
    end
  end
end
if best == nil then
  if rpm_blocked_count == #candidates and rpm_blocked_count > 0 then return cjson.encode({rpmBlocked=true,retryAfterMs=rpm_retry}) end
  if cooling_count == #candidates and cooling_count > 0 then
    return cjson.encode({ cooldownBlocked = true, retryAfterMs = nearest_cooldown_ttl or 1000 })
  end
  if probe_blocked then return cjson.encode({ probeRejected = true }) end
  return cjson.encode({ capacityExhausted = true, blockedGroups = blocked_groups })
end
if mixed_scope ~= '' and not swrr then
  local seq = redis.call('HINCRBY', mixed_key, '_sequence', 1)
  redis.call('HSET', mixed_key, best.key, seq)
  redis.call('EXPIRE', mixed_key, 86400)
end
if diagnostic_only then
  local debit = cjson.decode(rpm_status({best.rpmHash,tostring(best.rpmLimit or 0),'consume',lease_id,best.limitGroup or '',tostring(best.groupRpmLimit or 0)}))
  if not debit.allowed then return cjson.encode({rpmBlocked=true,retryAfterMs=debit.retryAfterMs}) end
end
if best.probeHash and best.probeHash ~= '' then
  local probe_key = KEYS[1] .. ':model-probe:' .. best.probeHash
  local acquired_probe = redis.call('SET', probe_key, probe_owner, 'PX', probe_ttl_ms, 'NX')
  if not acquired_probe then return cjson.encode({ probeRejected = true }) end
end
-- Only new allocations consume a turn. Ineligible accounts accrue no credit.
if swrr and best.key ~= affinity_provider_key and scores[best.key] then
  scores[best.key] = scores[best.key] - total_weight
  for key, score in pairs(scores) do redis.call('HSET', mixed_key, key, score) end
  redis.call('EXPIRE', mixed_key, 86400)
end
local active_key = KEYS[1] .. ':active:' .. best.key
redis.call('ZADD', active_key, tonumber(ARGV[6]) + ttl_ms, lease_id)
redis.call('PEXPIRE', active_key, ttl_ms * 2)
if best.limitGroup and best.limitGroup ~= '' then
  local group_key = active_key .. ':' .. best.limitGroup
  redis.call('ZADD', group_key, tonumber(ARGV[6]) + ttl_ms, lease_id)
  redis.call('PEXPIRE', group_key, ttl_ms * 2)
end
local lease_key = KEYS[1] .. ':lease:' .. lease_id
redis.call('HSET', lease_key, 'epoch', epoch, 'providerKey', best.key, 'workerId', worker_id, 'limitGroup', best.limitGroup or '')
if diagnostic_only then
  redis.call('HSET', lease_key, 'qualityOnly', '1')
  redis.call('ZADD', quality_fleet, mixed_now + ttl_ms, lease_id)
  if redis.call('PTTL', quality_fleet) < ttl_ms then redis.call('PEXPIRE', quality_fleet, ttl_ms * 2) end
  redis.call('SET', KEYS[1] .. ':quality-active:' .. best.key, lease_id, 'PX', ttl_ms)
end
local owner = cjson.decode(ARGV[13] or '{}')
redis.call('HSET', lease_key, 'requestId', owner.requestId or '', 'keyRef', owner.keyRef or '', 'model', owner.model or '', 'createdAt', owner.createdAt or ARGV[6])
if best.probeHash and best.probeHash ~= '' then
  redis.call('HSET', lease_key, 'probeHash', best.probeHash, 'probeOwner', probe_owner)
end
redis.call('PEXPIRE', lease_key, ttl_ms)
if affinity_key then
  if not affinity_provider_key or not affinity_candidate or (mixed_scope ~= '' and affinity_provider_key ~= best.key) then
    redis.call('SET', affinity_key, affinity_binding_key or best.key, 'PX', tonumber(ARGV[9]))
  else
    redis.call('SET', affinity_key, affinity_provider_key, 'PX', tonumber(ARGV[9]))
  end
end
local share_reason = unequal and 'WEIGHTED_SHARE' or 'EQUAL_SHARE'
if best_rank and best_rank < 9007199254740991 then share_reason = 'EXPIRING_KEY' end
return cjson.encode({ leaseId = lease_id, providerType = best.providerType, uuid = best.uuid, mixedReason = mixed_scope ~= '' and (affinity_key and (affinity_provider_key == best.key and 'AFFINITY_HIT' or (affinity_provider_key and 'AFFINITY_REASSIGNED' or 'AFFINITY_ASSIGNED')) or share_reason) or nil, probe = best.probeHash and best.probeHash ~= '' })
`;

const RELEASE_SCRIPT = `
local lease_key = KEYS[1] .. ':lease:' .. ARGV[1]
local provider_key = redis.call('HGET', lease_key, 'providerKey')
if not provider_key then return 0 end
local limit_group = redis.call('HGET', lease_key, 'limitGroup')
local probe_hash = redis.call('HGET', lease_key, 'probeHash')
local probe_owner = redis.call('HGET', lease_key, 'probeOwner')
local quality_only = redis.call('HGET', lease_key, 'qualityOnly') == '1'
if redis.call('DEL', lease_key) == 0 then return 0 end
local active_key = KEYS[1] .. ':active:' .. provider_key
if quality_only then
  redis.call('ZREM', KEYS[1] .. ':quality-fleet', ARGV[1])
  local quality_key = KEYS[1] .. ':quality-active:' .. provider_key
  if redis.call('GET', quality_key) == ARGV[1] then redis.call('DEL', quality_key) end
end
redis.call('ZREM', active_key, ARGV[1])
if limit_group and limit_group ~= '' then redis.call('ZREM', active_key .. ':' .. limit_group, ARGV[1]) end
if probe_hash and probe_owner then
  local probe_key = KEYS[1] .. ':model-probe:' .. probe_hash
  if redis.call('GET', probe_key) == probe_owner then redis.call('DEL', probe_key) end
end
return 1
`;

// Read-only: do not prune expired members or renew TTLs while diagnosing occupancy.
const LIST_PROVIDER_LEASES_SCRIPT = `
local time=redis.call('TIME');ARGV[1]=tostring(tonumber(time[1])*1000+math.floor(tonumber(time[2])/1000))
local cursor = '0'
local leases = {}
local accounts = {}
local total = 0
local pages = 0
local now_ms = tonumber(ARGV[1])
repeat
  local page = redis.call('SCAN', cursor, 'MATCH', KEYS[1] .. ':active:*', 'COUNT', 100)
  cursor = page[1]
  pages = pages + 1
  for _, active_key in ipairs(page[2]) do
    local provider_key = string.sub(active_key, string.len(KEYS[1] .. ':active:') + 1)
    local provider_type, uuid = string.match(provider_key, '^([^:]+):([^:]+)$')
    if provider_type and (ARGV[2] == '' or ARGV[2] == provider_type) and (ARGV[3] == '' or ARGV[3] == uuid) then
      local count = redis.call('ZCOUNT', active_key, '(' .. ARGV[1], '+inf')
      if count > 0 and not accounts[provider_key] then
        accounts[provider_key] = { providerType = provider_type, providerUuid = uuid, activeCount = count }
        total = total + count
        local remaining = tonumber(ARGV[4]) - #leases
        if remaining > 0 then
          local members = redis.call('ZRANGEBYSCORE', active_key, '(' .. ARGV[1], '+inf', 'WITHSCORES', 'LIMIT', 0, remaining)
          for i = 1, #members, 2 do
            local id = members[i]
            local fields = redis.call('HMGET', KEYS[1] .. ':lease:' .. id, 'requestId', 'workerId', 'keyRef', 'model', 'createdAt')
            table.insert(leases, { leaseId = id, providerType = provider_type, providerUuid = uuid,
              requestId = fields[1], workerId = fields[2], keyRef = fields[3], model = fields[4],
              createdAt = fields[5], expiresAt = tonumber(members[i + 1]) })
          end
        end
      end
    end
  end
until cursor == '0' or pages >= 100
local grouped = {}
for _, account in pairs(accounts) do table.insert(grouped, account) end
return cjson.encode({ leases = leases, accounts = grouped, total = total, truncated = total > #leases or cursor ~= '0' })
`;

const ACQUIRE_POTLUCK_KEY_SCRIPT = `
local active_key = KEYS[1] .. ':potluck-key:' .. ARGV[1]
local now_ms = tonumber(ARGV[2])
local ttl_ms = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', active_key, '-inf', now_ms)
local active = tonumber(redis.call('ZCARD', active_key) or '0')
if limit <= 0 or active >= limit then
  return cjson.encode({ acquired = false, active = active })
end
local lease_id = ARGV[5]
redis.call('ZADD', active_key, now_ms + ttl_ms, lease_id)
redis.call('PEXPIRE', active_key, ttl_ms * 2)
return cjson.encode({ acquired = true, active = active + 1, leaseId = lease_id })
`;

const RELEASE_POTLUCK_KEY_SCRIPT = `
local active_key = KEYS[1] .. ':potluck-key:' .. ARGV[1]
return redis.call('ZREM', active_key, ARGV[2])
`;

const RENEW_POTLUCK_KEY_SCRIPT = `
local active_key = KEYS[1] .. ':potluck-key:' .. ARGV[1]
local lease_id = ARGV[2]
local now_ms = tonumber(ARGV[3])
local ttl_ms = tonumber(ARGV[4])
if redis.call('ZSCORE', active_key, lease_id) == false then return 0 end
redis.call('ZADD', active_key, now_ms + ttl_ms, lease_id)
redis.call('PEXPIRE', active_key, ttl_ms * 2)
return 1
`;

const RESERVE_POTLUCK_DAILY_QUOTA_SCRIPT = `
local quota_key = KEYS[1] .. ':potluck:quota:' .. ARGV[2] .. ':' .. ARGV[1]
local dedupe_key = KEYS[1] .. ':potluck:quota-dedupe:' .. ARGV[1] .. ':' .. ARGV[6]
local reservation_key = KEYS[1] .. ':potluck:reservation:' .. ARGV[7]
local now_ms = tonumber(ARGV[3])
local ttl_ms = math.max(1000, tonumber(ARGV[4]) or 86400000)
local limit = tonumber(ARGV[5]) or 0
if limit <= 0 then
  return cjson.encode({ acquired = true, unlimited = true, reservationId = nil, admitted = 0, reserved = 0, limit = 0 })
end
local existing = redis.call('GET', dedupe_key)
if existing then
  return cjson.encode({ acquired = true, idempotent = true, reservationId = existing })
end
local admitted = tonumber(redis.call('HGET', quota_key, 'admitted') or '0')
local reserved = tonumber(redis.call('HGET', quota_key, 'reserved') or '0')
local baseline = tonumber(ARGV[8] or '0') or 0
if baseline > admitted then
  admitted = baseline
  redis.call('HSET', quota_key, 'admitted', admitted)
end
if limit > 0 and admitted + reserved >= limit then
  redis.call('PEXPIRE', quota_key, ttl_ms * 2)
  return cjson.encode({ acquired = false, reason = 'quota_exceeded', admitted = admitted, reserved = reserved, limit = limit })
end
redis.call('HINCRBY', quota_key, 'reserved', 1)
redis.call('HSET', reservation_key, 'keyHash', ARGV[1], 'dateKey', ARGV[2], 'status', 'reserved', 'createdAt', now_ms)
redis.call('PEXPIRE', quota_key, ttl_ms * 2)
redis.call('SET', dedupe_key, ARGV[7], 'PX', ttl_ms)
redis.call('PEXPIRE', reservation_key, ttl_ms)
return cjson.encode({ acquired = true, reservationId = ARGV[7], admitted = admitted, reserved = reserved + 1, limit = limit })
`;

const SETTLE_POTLUCK_DAILY_QUOTA_SCRIPT = `
local reservation_key = KEYS[1] .. ':potluck:reservation:' .. ARGV[1]
local key_hash = redis.call('HGET', reservation_key, 'keyHash')
local date_key = redis.call('HGET', reservation_key, 'dateKey')
local status = redis.call('HGET', reservation_key, 'status')
if not key_hash or not date_key then return cjson.encode({ settled = false, status = 'missing' }) end
if status == 'settled' then return cjson.encode({ settled = false, idempotent = true, status = 'already-settled', dateKey = date_key }) end
if status ~= 'reserved' then return cjson.encode({ settled = false, idempotent = true, status = status, dateKey = date_key }) end
local quota_key = KEYS[1] .. ':potluck:quota:' .. date_key .. ':' .. key_hash
redis.call('HINCRBY', quota_key, 'reserved', -1)
redis.call('HINCRBY', quota_key, 'admitted', 1)
redis.call('HSET', reservation_key, 'status', 'settled')
return cjson.encode({ settled = true, status = 'settled', dateKey = date_key, admitted = tonumber(redis.call('HGET', quota_key, 'admitted') or '0'), reserved = tonumber(redis.call('HGET', quota_key, 'reserved') or '0') })
`;

const RELEASE_POTLUCK_DAILY_QUOTA_SCRIPT = `
local reservation_key = KEYS[1] .. ':potluck:reservation:' .. ARGV[1]
local key_hash = redis.call('HGET', reservation_key, 'keyHash')
local date_key = redis.call('HGET', reservation_key, 'dateKey')
local status = redis.call('HGET', reservation_key, 'status')
if not key_hash or not date_key then return cjson.encode({ released = false, status = 'missing' }) end
if status == 'settled' then return cjson.encode({ released = false, idempotent = true, status = 'already-settled', dateKey = date_key }) end
if status ~= 'reserved' then return cjson.encode({ released = false, idempotent = true, status = status, dateKey = date_key }) end
local quota_key = KEYS[1] .. ':potluck:quota:' .. date_key .. ':' .. key_hash
local reserved = tonumber(redis.call('HGET', quota_key, 'reserved') or '0')
redis.call('HSET', quota_key, 'reserved', math.max(0, reserved - 1))
redis.call('HSET', reservation_key, 'status', 'released')
return cjson.encode({ released = true, status = 'released', dateKey = date_key, admitted = tonumber(redis.call('HGET', quota_key, 'admitted') or '0'), reserved = math.max(0, reserved - 1) })
`;

const GET_POTLUCK_DAILY_QUOTA_SCRIPT = `
local quota_key = KEYS[1] .. ':potluck:quota:' .. ARGV[2] .. ':' .. ARGV[1]
return cjson.encode({ admitted = tonumber(redis.call('HGET', quota_key, 'admitted') or '0'), reserved = tonumber(redis.call('HGET', quota_key, 'reserved') or '0') })
`;

const RESERVE_POTLUCK_KEY_QUEUE_SCRIPT = `
local waiting_key = KEYS[1] .. ':potluck-key-waiting:' .. ARGV[1]
local now_ms = tonumber(ARGV[2])
local ttl_ms = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
local reservation_id = ARGV[5]
redis.call('ZREMRANGEBYSCORE', waiting_key, '-inf', now_ms)
local waiting = tonumber(redis.call('ZCARD', waiting_key) or '0')
if limit <= 0 or waiting >= limit then
  return cjson.encode({ reserved = false, waiting = waiting })
end
redis.call('ZADD', waiting_key, now_ms + ttl_ms, reservation_id)
redis.call('PEXPIRE', waiting_key, ttl_ms * 2)
return cjson.encode({ reserved = true, waiting = waiting + 1, reservationId = reservation_id })
`;

const RELEASE_POTLUCK_KEY_QUEUE_SCRIPT = `
local waiting_key = KEYS[1] .. ':potluck-key-waiting:' .. ARGV[1]
return redis.call('ZREM', waiting_key, ARGV[2])
`;

const PROMOTE_POTLUCK_KEY_QUEUE_SCRIPT = `
local active_key = KEYS[1] .. ':potluck-key:' .. ARGV[1]
local waiting_key = KEYS[1] .. ':potluck-key-waiting:' .. ARGV[1]
local now_ms = tonumber(ARGV[2])
local ttl_ms = tonumber(ARGV[3])
local limit = tonumber(ARGV[4])
local lease_id = ARGV[5]
local reservation_id = ARGV[6]
redis.call('ZREMRANGEBYSCORE', active_key, '-inf', now_ms)
redis.call('ZREMRANGEBYSCORE', waiting_key, '-inf', now_ms)
if redis.call('ZSCORE', waiting_key, reservation_id) == false then
  return cjson.encode({ acquired = false, reason = 'reservation_missing' })
end
local active = tonumber(redis.call('ZCARD', active_key) or '0')
if limit > 0 and active >= limit then
  return cjson.encode({ acquired = false, active = active })
end
redis.call('ZREM', waiting_key, reservation_id)
redis.call('ZADD', active_key, now_ms + ttl_ms, lease_id)
redis.call('PEXPIRE', active_key, ttl_ms * 2)
return cjson.encode({ acquired = true, active = active + 1, leaseId = lease_id })
`;

const ACQUIRE_GEMINI_QUEUE_SLOT_SCRIPT = `
local leases_key = KEYS[1] .. ':gemini-queue:leases'
local expiry_key = KEYS[1] .. ':gemini-queue:expiry'
local now_ms = tonumber(ARGV[8])
local expired = redis.call('ZRANGEBYSCORE', expiry_key, '-inf', now_ms)
for _, lease_id in ipairs(expired) do
  redis.call('HDEL', leases_key, lease_id)
  redis.call('ZREM', expiry_key, lease_id)
end
local waiting = 0
local queued_bytes = 0
local per_key = 0
local entries = redis.call('HVALS', leases_key)
for _, value in ipairs(entries) do
  local entry = cjson.decode(value)
  waiting = waiting + 1
  queued_bytes = queued_bytes + tonumber(entry.bytes or 0)
  if entry.queueKey == ARGV[2] then per_key = per_key + 1 end
end
local bytes = tonumber(ARGV[3])
if waiting >= tonumber(ARGV[4])
  or per_key >= tonumber(ARGV[5])
  or queued_bytes + bytes > tonumber(ARGV[6]) then
  return cjson.encode({ acquired = false, waiting = waiting, queuedBytes = queued_bytes })
end
local lease = cjson.encode({ queueKey = ARGV[2], bytes = bytes, workerId = ARGV[9] })
redis.call('HSET', leases_key, ARGV[1], lease)
redis.call('ZADD', expiry_key, now_ms + tonumber(ARGV[7]), ARGV[1])
redis.call('PEXPIRE', leases_key, tonumber(ARGV[7]) * 2)
redis.call('PEXPIRE', expiry_key, tonumber(ARGV[7]) * 2)
return cjson.encode({ acquired = true, leaseId = ARGV[1], waiting = waiting + 1, queuedBytes = queued_bytes + bytes })
`;

const RELEASE_GEMINI_QUEUE_SLOT_SCRIPT = `
local leases_key = KEYS[1] .. ':gemini-queue:leases'
local expiry_key = KEYS[1] .. ':gemini-queue:expiry'
local removed = redis.call('HDEL', leases_key, ARGV[1])
redis.call('ZREM', expiry_key, ARGV[1])
return removed
`;

const RENEW_SCRIPT = `
local lease_key = KEYS[1] .. ':lease:' .. ARGV[1]
if redis.call('EXISTS', lease_key) == 0 then return 0 end
if redis.call('HGET', lease_key, 'qualityOnly') == '1' then
  local quality_key = KEYS[1] .. ':quality-active:' .. redis.call('HGET', lease_key, 'providerKey')
  if redis.call('GET', quality_key) ~= ARGV[1] then return 0 end
  local ts = redis.call('TIME')
  local now = tonumber(ts[1]) * 1000 + math.floor(tonumber(ts[2])/1000)
  local fleet = KEYS[1] .. ':quality-fleet'
  if tonumber(redis.call('ZSCORE', fleet, ARGV[1]) or 0) <= now then return 0 end
  ARGV[3] = tostring(now)
  redis.call('ZADD', fleet, now + tonumber(ARGV[2]), ARGV[1])
  if redis.call('PTTL', fleet) < tonumber(ARGV[2]) then redis.call('PEXPIRE', fleet, tonumber(ARGV[2]) * 2) end
  redis.call('PEXPIRE', quality_key, tonumber(ARGV[2]))
end
redis.call('PEXPIRE', lease_key, tonumber(ARGV[2]))
local provider_key = redis.call('HGET', lease_key, 'providerKey')
if provider_key then
  local active_key = KEYS[1] .. ':active:' .. provider_key
  redis.call('ZADD', active_key, tonumber(ARGV[3]) + tonumber(ARGV[2]), ARGV[1])
  redis.call('PEXPIRE', active_key, tonumber(ARGV[2]) * 2)
  local group = redis.call('HGET', lease_key, 'limitGroup')
  if group and group ~= '' then
    local group_key = active_key .. ':' .. group
    redis.call('ZADD', group_key, tonumber(ARGV[3]) + tonumber(ARGV[2]), ARGV[1])
    redis.call('PEXPIRE', group_key, tonumber(ARGV[2]) * 2)
  end
end
local probe_hash = ARGV[4] or ''
local probe_owner = ARGV[5] or ''
if probe_hash ~= '' and probe_owner ~= '' then
  local probe_key = KEYS[1] .. ':model-probe:' .. probe_hash
  if redis.call('GET', probe_key) == probe_owner then
    redis.call('PEXPIRE', probe_key, tonumber(ARGV[2]))
  end
end
return 1
`;

const ACQUIRE_REFRESH_FENCE_SCRIPT = `
local provider_key = ARGV[1]
local owner = ARGV[2]
local ttl_ms = tonumber(ARGV[3])
local lock_key = KEYS[1] .. ':refresh-lock:' .. provider_key
if redis.call('EXISTS', lock_key) == 1 then return nil end
local fence_key = KEYS[1] .. ':refresh-fence:' .. provider_key
local fence = redis.call('INCR', fence_key)
redis.call('HSET', lock_key, 'owner', owner, 'fence', fence)
redis.call('PEXPIRE', lock_key, ttl_ms)
return fence
`;

const RELEASE_REFRESH_FENCE_SCRIPT = `
local lock_key = KEYS[1] .. ':refresh-lock:' .. ARGV[1]
if redis.call('HGET', lock_key, 'owner') ~= ARGV[2] then return 0 end
if redis.call('HGET', lock_key, 'fence') ~= ARGV[3] then return 0 end
return redis.call('DEL', lock_key)
`;

const RENEW_REFRESH_FENCE_SCRIPT = `
local lock_key = KEYS[1] .. ':refresh-lock:' .. ARGV[1]
if redis.call('HGET', lock_key, 'owner') ~= ARGV[2] then return 0 end
if redis.call('HGET', lock_key, 'fence') ~= ARGV[3] then return 0 end
redis.call('PEXPIRE', lock_key, tonumber(ARGV[4]))
return 1
`;

const RECOVER_WORKER_LEASES_SCRIPT = `
-- Warm the independent RPM recovery guard at runtime startup. Never reset an
-- existing guard/window when workers restart or concurrency leases recover.
local rpm_time = redis.call('TIME')
local rpm_now = tonumber(rpm_time[1]) * 1000 + math.floor(tonumber(rpm_time[2]) / 1000)
redis.call('SET', KEYS[2] .. ':epoch', rpm_now + 60000, 'NX')
local worker_key = KEYS[1] .. ':recovery:workers'
local boot_key = KEYS[1] .. ':recovery:boot'
local roster = ARGV[8] or ''
if roster ~= '' then
  local owner_key = KEYS[1] .. ':recovery:fleet-owner'
  local owner = redis.call('GET', owner_key)
  if owner and owner ~= ARGV[10] then return cjson.encode({ready=false, readyWorkers=0, ownerMismatch=true}) end
  -- Only the live roster holds the short ownership heartbeat. A new
  -- master may replace a fully expired fleet without resetting quota or leases.
  local revision_key = KEYS[1] .. ':recovery:roster-revision'
  local roster_key = KEYS[1] .. ':recovery:roster'
  local members = cjson.decode(roster)
  if members[ARGV[1]] ~= ARGV[7] then return cjson.encode({ready=false, readyWorkers=0, invalidOwner=true}) end
  local revision = owner and tonumber(redis.call('GET', revision_key) or '-1') or -1
  if tonumber(ARGV[9]) < revision then return cjson.encode({ready=false, readyWorkers=0, staleRoster=true}) end
  if tonumber(ARGV[9]) == revision and redis.call('GET', roster_key) ~= roster then return cjson.encode({ready=false, readyWorkers=0, rosterConflict=true}) end
  if tonumber(ARGV[9]) > revision then
    redis.call('SET', revision_key, ARGV[9])
    redis.call('SET', roster_key, roster)
  end
  redis.call('SET', owner_key, ARGV[10], 'PX', 20000)
  redis.call('HSET', worker_key .. ':owners', ARGV[1], ARGV[7])
  redis.call('ZADD', worker_key .. ':seen', rpm_now, ARGV[1])
end
local boot_id = redis.call('GET', boot_key)
if not boot_id then
  boot_id = ARGV[5]
  redis.call('SET', boot_key, boot_id)
end
redis.call('SADD', worker_key, ARGV[1])
local leases = cjson.decode(ARGV[6])
for _, lease in ipairs(leases) do
  local lease_key = KEYS[1] .. ':lease:' .. lease.leaseId
  local prior_owner = redis.call('HGET', lease_key, 'workerId')
  if prior_owner and prior_owner ~= ARGV[1] then return cjson.encode({bootId=boot_id, ready=false, readyWorkers=0, invalidLeaseOwner=true}) end
  if roster ~= '' and ARGV[3] == boot_id and not prior_owner then return cjson.encode({bootId=boot_id, ready=false, readyWorkers=0, expiredLease=true}) end
  if lease.probeHash and lease.probeHash ~= '' and lease.probeOwner and lease.probeOwner ~= '' then
    local prior_probe = redis.call('GET', KEYS[1] .. ':model-probe:' .. lease.probeHash)
    if prior_probe and prior_probe ~= lease.probeOwner then return cjson.encode({bootId=boot_id, ready=false, readyWorkers=0, invalidProbeOwner=true}) end
  end
end
for _, lease in ipairs(leases) do
  local lease_key = KEYS[1] .. ':lease:' .. lease.leaseId
  redis.call('HSET', lease_key, 'epoch', lease.epoch or '', 'providerKey', lease.providerKey or '', 'workerId', ARGV[1], 'limitGroup', lease.limitGroup or '')
  redis.call('HSET', lease_key, 'requestId', lease.requestId or '', 'keyRef', lease.keyRef or '', 'model', lease.model or '', 'createdAt', lease.createdAt or '')
  if lease.probeHash and lease.probeHash ~= '' and lease.probeOwner and lease.probeOwner ~= '' then
    redis.call('HSET', lease_key, 'probeHash', lease.probeHash, 'probeOwner', lease.probeOwner)
    redis.call('SET', KEYS[1] .. ':model-probe:' .. lease.probeHash, lease.probeOwner, 'PX', tonumber(ARGV[4]))
  end
  redis.call('PEXPIRE', lease_key, tonumber(ARGV[4]))
  local active_key = KEYS[1] .. ':active:' .. lease.providerKey
  redis.call('ZADD', active_key, tonumber(ARGV[4]) + tonumber(redis.call('TIME')[1]) * 1000, lease.leaseId)
  redis.call('PEXPIRE', active_key, tonumber(ARGV[4]) * 2)
  if lease.limitGroup and lease.limitGroup ~= '' then
    local group_key = active_key .. ':' .. lease.limitGroup
    redis.call('ZADD', group_key, tonumber(ARGV[4]) + tonumber(redis.call('TIME')[1]) * 1000, lease.leaseId)
    redis.call('PEXPIRE', group_key, tonumber(ARGV[4]) * 2)
  end
end
local count = redis.call('SCARD', worker_key)
if roster ~= '' then
  count = 0
  for slot, instance in pairs(cjson.decode(roster)) do
    local seen = tonumber(redis.call('ZSCORE', worker_key .. ':seen', slot) or '0')
    if redis.call('HGET', worker_key .. ':owners', slot) == instance and rpm_now - seen <= 15000 then count = count + 1 end
  end
end
return cjson.encode({ bootId = boot_id, ready = count >= tonumber(ARGV[2]), readyWorkers = count })
`;

const VALIDATE_REFRESH_FENCE_SCRIPT = `
local fence_key = KEYS[1] .. ':refresh-fence:' .. ARGV[1]
return tonumber(redis.call('GET', fence_key) or '0') == tonumber(ARGV[2]) and 1 or 0
`;

const RECORD_HOT_REQUEST_SCRIPT = `
local namespace = KEYS[1]
local affinity_hash = ARGV[1]
local observation_hash = ARGV[2]
local now_ms = tonumber(ARGV[3])
local window_ms = tonumber(ARGV[4])
local ttl_ms = tonumber(ARGV[5])
local hot_key = namespace .. ':hot:' .. affinity_hash
local cutoff = now_ms - window_ms
redis.call('ZREMRANGEBYSCORE', hot_key, '-inf', cutoff)
redis.call('ZADD', hot_key, 'NX', now_ms, observation_hash)
redis.call('PEXPIRE', hot_key, ttl_ms)
return cjson.encode({ count = redis.call('ZCARD', hot_key), ttlMs = ttl_ms })
`;

const RESOLVE_PROMPT_CACHE_KEY_SCRIPT = `
local cache_key = KEYS[1] .. ':prompt-cache:' .. ARGV[1]
local proposed_value = ARGV[2]
local ttl_ms = tonumber(ARGV[3])
local existing = redis.call('GET', cache_key)
if existing then
  redis.call('PEXPIRE', cache_key, ttl_ms)
  return existing
end
redis.call('SET', cache_key, proposed_value, 'PX', ttl_ms, 'NX')
local resolved = redis.call('GET', cache_key)
if resolved then redis.call('PEXPIRE', cache_key, ttl_ms) end
return resolved
`;

const SET_PROVIDER_MODEL_COOLDOWN_SCRIPT = `
local key = KEYS[1] .. ':model-cooldown:' .. ARGV[1]
local revision_key = key .. ':revision'
local previous = redis.call('GET', revision_key)
if previous then
  local prior = cjson.decode(previous)
  local incoming = cjson.decode(ARGV[4])
  if prior.supersedesVersion and prior.supersedesVersion == incoming.version then return 0 end
  if tonumber(prior.at) > tonumber(incoming.at) then return 0 end
end
redis.call('SET', key, ARGV[2], 'PX', tonumber(ARGV[3]))
redis.call('SET', revision_key, ARGV[4], 'PX', math.max(86400000, tonumber(ARGV[3])))
return 1
`;

const GET_PROVIDER_MODEL_COOLDOWN_SCRIPT = `
local key = KEYS[1] .. ':model-cooldown:' .. ARGV[1]
return cjson.encode({value=redis.call('GET', key) or '', revision=redis.call('GET', key .. ':revision') or ''})
`;

const COMPARE_PROVIDER_MODEL_COOLDOWN_SCRIPT = `
local key = KEYS[1] .. ':model-cooldown:' .. ARGV[1]
if ARGV[7] and ARGV[7] ~= '' and redis.call('GET', KEYS[1] .. ':model-probe:' .. ARGV[1]) ~= ARGV[7] then return 0 end
if (redis.call('GET', key) or '') ~= ARGV[2] then return 0 end
if (redis.call('GET', key .. ':revision') or '') ~= ARGV[3] then return 0 end
if ARGV[4] == '' then redis.call('DEL', key)
else redis.call('SET', key, ARGV[4], 'PX', tonumber(ARGV[5])) end
redis.call('SET', key .. ':revision', ARGV[6], 'PX', math.max(86400000, tonumber(ARGV[5])))
return 1
`;

const ACQUIRE_PROVIDER_MODEL_PROBE_SCRIPT = `
local key = KEYS[1] .. ':model-probe:' .. ARGV[1]
local acquired = redis.call('SET', key, ARGV[2], 'PX', tonumber(ARGV[3]), 'NX')
if not acquired then return nil end
return ARGV[2]
`;

const RELEASE_PROVIDER_MODEL_PROBE_SCRIPT = `
local key = KEYS[1] .. ':model-probe:' .. ARGV[1]
if redis.call('GET', key) ~= ARGV[2] then return 0 end
return redis.call('DEL', key)
`;

const GET_RUNTIME_SNAPSHOT_SCRIPT = `
local key = KEYS[1] .. ':runtime-snapshot:' .. ARGV[1]
return redis.call('GET', key)
`;

const SET_RUNTIME_SNAPSHOT_SCRIPT = `
local key = KEYS[1] .. ':runtime-snapshot:' .. ARGV[1]
redis.call('SET', key, ARGV[2], 'PX', tonumber(ARGV[3]))
return 1
`;

const DELETE_RUNTIME_SNAPSHOT_SCRIPT = `
local key = KEYS[1] .. ':runtime-snapshot:' .. ARGV[1]
return redis.call('DEL', key)
`;

const ACQUIRE_RUNTIME_SNAPSHOT_LOCK_SCRIPT = `
local key = KEYS[1] .. ':runtime-snapshot-lock:' .. ARGV[1]
local acquired = redis.call('SET', key, ARGV[2], 'PX', tonumber(ARGV[3]), 'NX')
return acquired and ARGV[2] or nil
`;

const RELEASE_RUNTIME_SNAPSHOT_LOCK_SCRIPT = `
local key = KEYS[1] .. ':runtime-snapshot-lock:' .. ARGV[1]
if redis.call('GET', key) ~= ARGV[2] then return 0 end
return redis.call('DEL', key)
`;

const ACQUIRE_IMAGE_CAPACITY_SCRIPT = `
local leases_key = KEYS[1] .. ':image-capacity:leases'
local expiry_key = KEYS[1] .. ':image-capacity:expiry'
local now_ms = tonumber(ARGV[6])
local expired = redis.call('ZRANGEBYSCORE', expiry_key, '-inf', now_ms)
for _, lease_id in ipairs(expired) do
  redis.call('HDEL', leases_key, lease_id)
  redis.call('ZREM', expiry_key, lease_id)
end
local used = 0
local values = redis.call('HVALS', leases_key)
for _, value in ipairs(values) do
  local lease = cjson.decode(value)
  used = used + tonumber(lease.bytes or 0)
end
local bytes = tonumber(ARGV[3])
local budget = tonumber(ARGV[4])
if used + bytes > budget then
  return cjson.encode({ acquired = false, usedBytes = used })
end
local lease = cjson.encode({ workerId = ARGV[2], bytes = bytes, requestId = ARGV[7], createdAt = now_ms })
redis.call('HSET', leases_key, ARGV[1], lease)
redis.call('ZADD', expiry_key, now_ms + tonumber(ARGV[5]), ARGV[1])
redis.call('PEXPIRE', leases_key, tonumber(ARGV[5]) * 2)
redis.call('PEXPIRE', expiry_key, tonumber(ARGV[5]) * 2)
return cjson.encode({ acquired = true, leaseId = ARGV[1], usedBytes = used + bytes })
`;

const RESIZE_IMAGE_CAPACITY_SCRIPT = `
local leases_key = KEYS[1] .. ':image-capacity:leases'
local value = redis.call('HGET', leases_key, ARGV[1])
if not value then return cjson.encode({ resized = false, missing = true }) end
local current = cjson.decode(value)
local used = 0
local values = redis.call('HVALS', leases_key)
for _, item in ipairs(values) do
  local lease = cjson.decode(item)
  used = used + tonumber(lease.bytes or 0)
end
local next_bytes = tonumber(ARGV[2])
local next_used = used - tonumber(current.bytes or 0) + next_bytes
current.bytes = next_bytes
redis.call('HSET', leases_key, ARGV[1], cjson.encode(current))
return cjson.encode({ resized = true, overcommitted = next_used > tonumber(ARGV[3]), usedBytes = next_used })
`;

const RELEASE_IMAGE_CAPACITY_SCRIPT = `
local leases_key = KEYS[1] .. ':image-capacity:leases'
local expiry_key = KEYS[1] .. ':image-capacity:expiry'
local removed = redis.call('HDEL', leases_key, ARGV[1])
redis.call('ZREM', expiry_key, ARGV[1])
return removed
`;

const RENEW_IMAGE_CAPACITY_SCRIPT = `
local leases_key = KEYS[1] .. ':image-capacity:leases'
local expiry_key = KEYS[1] .. ':image-capacity:expiry'
if redis.call('HEXISTS', leases_key, ARGV[1]) == 0 then return 0 end
redis.call('ZADD', expiry_key, tonumber(ARGV[2]) + tonumber(ARGV[3]), ARGV[1])
redis.call('PEXPIRE', leases_key, tonumber(ARGV[3]) * 2)
redis.call('PEXPIRE', expiry_key, tonumber(ARGV[3]) * 2)
return 1
`;

const SNAPSHOT_IMAGE_CAPACITY_SCRIPT = `
local leases_key = KEYS[1] .. ':image-capacity:leases'
local expiry_key = KEYS[1] .. ':image-capacity:expiry'
local now_ms = tonumber(ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', expiry_key, '-inf', now_ms)
for _, lease_id in ipairs(expired) do
  redis.call('HDEL', leases_key, lease_id)
  redis.call('ZREM', expiry_key, lease_id)
end
local values = redis.call('HVALS', leases_key)
local used = 0
for _, value in ipairs(values) do
  local lease = cjson.decode(value)
  used = used + tonumber(lease.bytes or 0)
end
return cjson.encode({ activeLeases = #values, usedBytes = used })
`;

function normalizeCandidate(candidate, priority) {
    const providerType = String(candidate.providerType || '');
    const uuid = String(candidate.uuid || '');
    const concurrencyLimit = Number.parseInt(candidate.concurrencyLimit, 10);
    return {
        providerType,
        uuid,
        ...(candidate.cooldownGeneration ? { cooldownGeneration: String(candidate.cooldownGeneration) } : {}),
        key: `${providerType}:${uuid}`,
        rpmLimit: candidate.rpmLimit ?? 0,
        rpmHash: hashAffinityKey(`${providerType}:${uuid}`),
        limitGroup: ['luna', 'nonLuna'].includes(candidate.limitGroup) ? candidate.limitGroup : '',
        groupConcurrencyLimit: Number(candidate.groupConcurrencyLimit) || 0,
        groupRpmLimit: Number(candidate.groupRpmLimit) || 0,
        concurrencyLimit: Number.isFinite(concurrencyLimit) && concurrencyLimit > 0 ? concurrencyLimit : 0,
        preferred: candidate.preferred === true,
        probeRequired: candidate.probeRequired === true,
        priority,
        ...(providerType === 'openai-codex-oauth' && Number.isInteger(candidate.lunaHealthRank)
            ? {lunaHealthRank:Math.max(-1,Math.min(3,candidate.lunaHealthRank))} : {}),
        mixedResetAt: Number(candidate.mixedResetAt) || 0,
        ...(providerType === 'openai-codex-oauth' && candidate.limitGroup === 'nonLuna' && candidate.nonLunaWeight !== undefined
            ? { nonLunaWeight: nonLunaWeight(candidate),
                lunaConcurrencyLimit: Number(candidate.lunaConcurrencyLimit) || 0,
                lunaRpmLimit: Number(candidate.lunaRpmLimit) || 0 } : {})
    };
}

function cooldownScope(type, uuid, model, generation = '') {
    return `${type}:${uuid}:${model}${generation ? ':' + generation : ''}`;
}

function hashAffinityKey(value) {
    if (!value) return '';
    return createHash('sha256').update(String(value)).digest('hex');
}

function parseRedisInfo(value = '') {
    const result = {};
    for (const line of String(value || '').split(/\r?\n/)) {
        if (!line || line.startsWith('#')) continue;
        const separator = line.indexOf(':');
        if (separator <= 0) continue;
        result[line.slice(0, separator)] = line.slice(separator + 1);
    }
    return result;
}

export class RedisLeaseCoordinator {
    async getCodexGroupRuntime(provider) {
        const type = 'openai-codex-oauth';
        const hash = createHash('sha256').update(`${type}:${provider.uuid}`).digest('hex');
        const result = await this._eval('codex-group-status', CODEX_GROUP_STATUS_SCRIPT, [
            `${type}:${provider.uuid}`, hash, String(provider.rpmLimit || 0), String(provider.lunaRpmLimit || 0), String(provider.nonLunaRpmLimit || 0)
        ]);
        return typeof result === 'string' ? JSON.parse(result) : result;
    }
    constructor({ redis, epoch = 'default', providerRpmNamespace = process.env.PROVIDER_RPM_NAMESPACE || 'aiclient2api:provider-rpm-shared', workerId = `worker-${process.pid}`, leaseTtlMs = 120000, affinityTtlMs = 24 * 60 * 60 * 1000, expectedWorkers = 1, instance = '', fleetId = '' } = {}) {
        if (!redis?.evalScript) throw new TypeError('Redis executor with evalScript() is required');
        this.redis = redis;
        this.epoch = epoch;
        this.workerId = workerId;
        this.expectedWorkers = Math.max(1, Number(expectedWorkers) || 1);
        this.instance = instance;
        this.fleetId = fleetId;
        this.roster = null;
        this.rosterRevision = 0;
        this.recovering = false;
        this.ready = this.expectedWorkers === 1;
        this.bootId = null;
        this.leaseTtlMs = leaseTtlMs;
        this.affinityTtlMs = affinityTtlMs;
        this.namespace = `aiclient2api:${epoch}`;
        // RPM survives deployments; leases and queues remain epoch-scoped.
        if (typeof providerRpmNamespace !== 'string' || !providerRpmNamespace.trim()) {
            throw new TypeError('Provider RPM namespace must be a non-empty string');
        }
        this.providerRpmNamespace = providerRpmNamespace.trim();
        this.renewIntervalMs = Math.min(20000, Math.max(1000, Math.floor(this.leaseTtlMs / 3)));
        this.renewTimers = new Map();
        this.activeLeases = new Map();
        this.activeImageLeases = new Map();
        this.activeGeminiQueueLeases = new Set();
        this.activePotluckKeyLeases = new Map();
        this.potluckQuotaMetrics = {
            reservations: 0,
            rejected: 0,
            settled: 0,
            released: 0,
            idempotent: 0,
            errors: 0
        };
        this.imageCapacityRecoveryRequired = false;
        this.imageCapacityMetrics = {
            acquired: 0,
            rejected: 0,
            released: 0,
            overcommitted: 0,
            renewFailures: 0,
            lastUsedBytes: 0
        };
        this.modelSchedulingMetrics = {
            cooldownWrites: 0,
            probeAcquired: 0,
            probeRejected: 0,
            rateLimited: 0,
            retryAttempts: 0,
            fallbacks: 0,
            queued: 0,
            queueRejected: 0,
            queueReleased: 0,
            currentQueueDepth: 0,
            currentQueuedBytes: 0,
            byModel: {}
        };
        this.redisMemory = { usedBytes: 0, maxBytes: 0, ratio: 0, degraded: false, critical: false };
        this.redisMemoryCheckedAt = 0;
        this.pendingOperations = new Set();
        this.failedOperations = 0;
        this.failedReads = 0;
        this.failedSamples = 0;
        this.unresolvedWrites = 0;
        this.sampleFailure = false;
        this.syncSequence = 0;
        this.appliedSync = 0;
        this.uncertainReleases = new Map();
    }

    get unresolvedOperations() {
        return this.unresolvedWrites + Number(this.sampleFailure);
    }

    async _eval(name, script, args, sampleSequence = 0) {
        const operation = Promise.resolve().then(() => this.redis.evalScript(name, script, [this.namespace, this.providerRpmNamespace], args));
        this.pendingOperations.add(operation);
        try {
            return await operation;
        } catch (error) {
            this.failedOperations++;
            // Keep the historical count for diagnostics. A group-status read
            // never mutates Redis. Only a fresh, complete registration can
            // supersede a failed roster heartbeat with no leases to restore.
            if (script === CODEX_GROUP_STATUS_SCRIPT || script === LIST_PROVIDER_LEASES_SCRIPT
                || script === GET_PROVIDER_MODEL_COOLDOWN_SCRIPT || script === GET_RUNTIME_SNAPSHOT_SCRIPT
                || script === GET_POTLUCK_DAILY_QUOTA_SCRIPT
                || (script === OPENAI_QUOTA_STATE_SCRIPT && args[1] === 'read')) {
                this.failedReads++;
            } else if (script === RECOVER_WORKER_LEASES_SCRIPT && args[5] === '[]'
                && this.instance && args[6] === this.instance && args[7] && args[2] && sampleSequence) {
                this.failedSamples++;
                if (sampleSequence > this.appliedSync) {
                    this.appliedSync = sampleSequence;
                    this.sampleFailure = true;
                    this.ready = false;
                    this.recovering = true;
                }
            } else {
                this.unresolvedWrites++;
            }
            throw new CoordinationUnavailableError('Redis runtime coordination is unavailable', error);
        } finally {
            this.pendingOperations.delete(operation);
        }
    }

    async drainPending() {
        while (this.pendingOperations.size) await Promise.allSettled([...this.pendingOperations]);
        if (this.unresolvedOperations || this.uncertainReleases.size) throw new CoordinationUnavailableError('Unresolved Redis operation failure during drain');
    }

    async _checkRedisMemoryPressure() {
        if (!this.redis?.command) return this.redisMemory;
        const now = Date.now();
        if (now - this.redisMemoryCheckedAt < 1000) return this.redisMemory;
        let info;
        try {
            info = parseRedisInfo(await this.redis.command(['INFO', 'MEMORY']));
        } catch (error) {
            throw new CoordinationUnavailableError('Redis memory status is unavailable', error);
        }
        const usedBytes = Number(info.used_memory || 0);
        const maxBytes = Number(info.maxmemory || 0);
        const ratio = maxBytes > 0 ? usedBytes / maxBytes : 0;
        this.redisMemory = {
            usedBytes,
            maxBytes,
            ratio,
            degraded: ratio >= 0.8,
            critical: ratio >= 0.9
        };
        this.redisMemoryCheckedAt = now;
        if (this.redisMemory.critical) {
            throw new CoordinationUnavailableError(`Redis memory pressure is critical (${Math.round(ratio * 100)}%)`);
        }
        return this.redisMemory;
    }

    async acquire(candidates, { affinityKey = '', routedProviderKey = '', requestedModel = '', mixedScope = '', legacyAffinityKey = '' } = {}) {
        await this._checkRedisMemoryPressure();
        if (!this.bootId || !this.ready || this.recovering) await this.synchronize();
        if (!this.ready || this.recovering) throw new CoordinationUnavailableError('Runtime coordination is recovering');
        let normalized = (candidates || []).map(normalizeCandidate).filter(item => item.providerType && item.uuid);
        if (mixedScope && normalized.some(c => c.nonLunaWeight !== undefined)) {
            if (!normalized.every(c => c.nonLunaWeight !== undefined)) throw new Error('Mixed non-Luna weight scope');
            // Fingerprint before transient RPM filtering so capacity changes do not reset the rotation.
            mixedScope += JSON.stringify(normalized.map(c => [c.key, c.nonLunaWeight]).sort());
        }
        const rpmStates = await Promise.all(normalized.map(candidate =>
            providerRpmState(this, candidate.providerType, candidate.uuid, candidate.rpmLimit, false, { group: candidate.limitGroup, limit: candidate.groupRpmLimit })));
        const blocked = rpmStates.filter(state => !state.allowed);
        rpmStates.forEach((state, index) => {
            if (!state.allowed && state.blockedGroup) recordCodexGroupRejection(normalized[index], 'rpm');
        });
        const audit = requestContext.get('requestAudit');
        if (audit) rpmStates.forEach((state, index) => {
            if (state.allowed) return;
            audit.providerRpmRejections ||= [];
            audit.providerRpmRejections.push({ providerType: normalized[index].providerType,
                providerUuid: normalized[index].uuid, code: 'PROVIDER_RPM_LIMIT_EXCEEDED',
                phase: 'selection', limit: state.limit, used: state.used, retryAfterMs: state.retryAfterMs });
        });
        normalized = normalized.filter((candidate, index) => rpmStates[index].allowed);
        if (!normalized.length && blocked.length) {
            throw createProviderRpmError(blocked.sort((a, b) => a.retryAfterMs - b.retryAfterMs)[0]);
        }
        if (requestedModel) {
            for (const candidate of normalized) {
                candidate.cooldownHash = hashAffinityKey(cooldownScope(candidate.providerType, candidate.uuid, requestedModel, candidate.cooldownGeneration));
                if (candidate.probeRequired) {
                    candidate.probeHash = hashAffinityKey(cooldownScope(candidate.providerType, candidate.uuid, requestedModel, candidate.cooldownGeneration));
                }
            }
        }
        if (normalized.length === 0) return null;
        const leaseId = randomUUID();
        const probeOwner = `${this.workerId}:${leaseId}`;
        const owner = providerLeaseOwner(requestedModel);
        for (const key of ['requestId', 'keyRef', 'model']) owner[key] ||= '';
        const result = await this._eval('acquire-provider-lease', `local function rpm_status(ARGV) ${PROVIDER_RPM_SCRIPT.replace("redis.call('TIME')", 'redis.call("TIME")')} end\n${ACQUIRE_SCRIPT}`, [
            this.epoch,
            leaseId,
            String(this.leaseTtlMs),
            this.workerId,
            JSON.stringify(normalized),
            String(Date.now()),
            this.bootId || '',
            hashAffinityKey(affinityKey),
            String(this.affinityTtlMs),
            String(routedProviderKey || ''),
            probeOwner,
            '30000',
            JSON.stringify(owner),
            mixedScope ? hashAffinityKey(mixedScope) : '',
            hashAffinityKey(legacyAffinityKey)
        ]);
        if (!result) return null;
        const lease = typeof result === 'string' ? JSON.parse(result) : result;
        if (lease.rpmBlocked) throw createProviderRpmError({retryAfterMs:lease.retryAfterMs});
        if (lease.capacityExhausted) {
            for (const candidate of Array.isArray(lease.blockedGroups) ? lease.blockedGroups : []) recordCodexGroupRejection(candidate, 'concurrency');
            throw Object.assign(new Error('All eligible providers are at concurrency capacity'), {
                status: 429, statusCode: 429, code: 'PROVIDER_CONCURRENCY_EXHAUSTED',
                filterReasons: { concurrency_capacity: normalized.length },
                details: { reason: 'PROVIDER_CONCURRENCY_EXHAUSTED' }
            });
        }
        if (lease.probeRejected) {
            this.modelSchedulingMetrics.probeRejected += 1;
            return null;
        }
        if (lease.cooldownBlocked) {
            const error = new Error(`All providers are cooling down for model ${requestedModel}`);
            error.status = 429;
            error.code = 429;
            error.quotaScope = 'model';
            error.quotaKey = requestedModel;
            error.retryAfter = new Date(Date.now() + Math.max(1000, Number(lease.retryAfterMs) || 1000)).toISOString();
            error.nextRecoveryTime = error.retryAfter;
            throw error;
        }
        if (lease.coordinationRestarted) {
            this.ready = false;
            this.recovering = true;
            throw new CoordinationUnavailableError('Runtime coordination restarted and is recovering');
        }
        if (lease.probe) this.modelSchedulingMetrics.probeAcquired += 1;
        const timer = setInterval(() => {
            this.renew(lease.leaseId).catch(() => {});
        }, this.renewIntervalMs);
        timer.unref?.();
        this.renewTimers.set(lease.leaseId, timer);
        const selectedCandidate = normalized.find(candidate => (
            candidate.providerType === lease.providerType && candidate.uuid === lease.uuid
        ));
        this.activeLeases.set(lease.leaseId, {
            ...owner,
            limitGroup: selectedCandidate?.limitGroup || '',
            leaseId: lease.leaseId,
            epoch: this.epoch,
            providerKey: `${lease.providerType}:${lease.uuid}`,
            ...(lease.probe && selectedCandidate?.probeHash ? {
                probeHash: selectedCandidate.probeHash,
                probeOwner
            } : {})
        });
        return lease;
    }

    async _ensureWeightedReady() {
        await this._checkRedisMemoryPressure();
        if (!this.bootId || !this.ready || this.recovering) await this.synchronize();
        if (!this.ready || this.recovering) throw new CoordinationUnavailableError('Runtime coordination is recovering');
    }

    // Internal monitor admission: exact target, no queue, no affinity/fallback,
    // total + nonLuna capacity and RPM debit in one Lua transaction. Never refund
    // RPM, including cancellation or an unknown network outcome.
    async acquireNativeQuality(candidate, { reportBusy = false, waitId = '', waitMs = 0 } = {}) {
        const observedBoot = candidate.qualityBoot || this.bootId;
        if (!this.ready || this.recovering || !observedBoot || candidate.providerType !== 'openai-codex-oauth') {
            throw new CoordinationUnavailableError();
        }
        await this._checkRedisMemoryPressure();
        const args = this._providerAcquireArgs([{ ...candidate, limitGroup: 'nonLuna',
            probeRequired: false }], { requestedModel: 'gpt-6-sol' });
        args[6] = observedBoot;
        // Evaluate the remaining budget after the asynchronous memory check.
        // An aborted caller must not register a new intent or get a grant here.
        const remaining = Math.floor(typeof waitMs === 'function' ? waitMs() : waitMs);
        if (waitId && (!Number.isSafeInteger(remaining) || remaining <= 0)) return null;
        args.push('native-quality-once', waitId, String(remaining));
        const raw = await this._eval('native-quality-acquire-v1', `local function rpm_status(ARGV) ${PROVIDER_RPM_SCRIPT} end\n${ACQUIRE_SCRIPT}`, args);
        const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (result?.coordinationRestarted) {
            if (!candidate.qualityBoot) { this.ready = false; this.recovering = true; }
            throw new CoordinationUnavailableError();
        }
        // Only an explicit pre-admission capacity denial is safe to defer.
        // No RPM debit, lease, challenge or queue entry exists at that point.
        if (!result?.leaseId) return reportBusy && result?.capacityExhausted === true ? { busy: true } : null;
        this._adoptProviderLease(result, args);
        // Monitor guards own renewal. Never leave an abandoned diagnostic
        // permanently occupying shared business capacity via the generic timer.
        clearInterval(this.renewTimers.get(result.leaseId));
        this.renewTimers.delete(result.leaseId);
        this.activeLeases.get(result.leaseId).qualityBoot = observedBoot;
        return result;
    }

    async cancelNativeQualityWait(candidate, waitId) {
        const boot = candidate.qualityBoot || this.bootId;
        if (!boot || !waitId || candidate.providerType !== 'openai-codex-oauth') return false;
        const removed = await this._eval('native-quality-cancel-wait-v1', `
            local key = KEYS[1] .. ':quality-wait:' .. ARGV[1] .. ':' .. ARGV[2]
            local raw = redis.call('GET', key)
            if raw and cjson.decode(raw).id == ARGV[3] then return redis.call('DEL', key) end
            return 0
        `, [boot, `${candidate.providerType}:${candidate.uuid}`, waitId]);
        if (Number(removed)) this.providerQueue?.wake();
        return Number(removed) === 1;
    }

    async renewNativeQuality(leaseId) {
        const lease = this.activeLeases.get(leaseId);
        if (!this.ready || this.recovering || !lease || lease.limitGroup !== 'nonLuna') return false;
        return Number(await this._eval('native-quality-renew-v1', `
            if redis.call('GET', KEYS[1] .. ':recovery:boot') ~= ARGV[6] then return 0 end
            ${RENEW_SCRIPT}`, [leaseId, String(this.leaseTtlMs), String(Date.now()), '', '', lease.qualityBoot])) === 1;
    }

    _providerAcquireArgs(candidates, options = {}, leaseId = randomUUID()) {
        const normalized = candidates.map(normalizeCandidate);
        const unaryLuna = Boolean(requestContext.get('lunaDeadline'));
        if (options.requestedModel) for (const candidate of normalized) {
            if (unaryLuna && candidate.limitGroup === 'luna') candidate.unaryLuna = true;
            candidate.cooldownHash = hashAffinityKey(cooldownScope(candidate.providerType, candidate.uuid, options.requestedModel, candidate.cooldownGeneration));
            if(candidate.probeRequired) candidate.probeHash=candidate.cooldownHash;
        }
        const owner=providerLeaseOwner(options.requestedModel);
        for(const field of ['requestId','keyRef','model']) owner[field] ||= '';
        return [this.epoch,leaseId,String(this.leaseTtlMs),this.workerId,JSON.stringify(normalized),String(Date.now()),this.bootId,
            hashAffinityKey(options.affinityKey),String(this.affinityTtlMs),options.routedProviderKey || '',`${this.workerId}:${leaseId}`,
            '30000',JSON.stringify(owner),options.mixedScope?hashAffinityKey(options.mixedScope):'',hashAffinityKey(options.legacyAffinityKey),''];
    }

    _adoptProviderLease(lease, args = []) {
        if(this.activeLeases.has(lease.leaseId)) return lease;
        const owner=args[12]?JSON.parse(args[12]):{};
        const normalized=args[4]?JSON.parse(args[4]):[];
        const candidate=normalized.find(c=>c.uuid===lease.uuid&&c.providerType===lease.providerType);
        this.activeLeases.set(lease.leaseId,{...owner,limitGroup:candidate?.limitGroup || '',leaseId:lease.leaseId,epoch:this.epoch,providerKey:`${lease.providerType}:${lease.uuid}`,
            ...(lease.probe?{probeHash:candidate?.probeHash,probeOwner:args[10]}:{})});
        const timer=setInterval(()=>this.renew(lease.leaseId).catch(()=>{}),this.renewIntervalMs);timer.unref?.();
        this.renewTimers.set(lease.leaseId,timer);
        return lease;
    }

    async _weightedQueueCall(operation,payload={}) {
        const result=await this._eval('provider-weighted-queue-v1',weightedQueueScript(ACQUIRE_SCRIPT,RELEASE_SCRIPT,PROVIDER_RPM_SCRIPT),
            [operation,JSON.stringify({bootId:this.bootId,...payload,clientNow:Date.now(),workerId:this.workerId})]);
        const parsed=typeof result==='string'?JSON.parse(result):result;
        if(parsed.coordinationRestarted){this.ready=false;this.recovering=true;throw new CoordinationUnavailableError('Runtime coordination restarted');}
        return parsed;
    }

    acquireWeighted(candidates,leaseOptions={},options={}) {
        this.providerQueue ||= new ProviderWeightedQueue(this);
        return this.providerQueue.acquire(candidates,leaseOptions,options);
    }

    async providerQueueSnapshot() {
        await this._ensureWeightedReady();
        const snapshot=await this._weightedQueueCall('snapshot');
        if(!Array.isArray(snapshot.keys)) snapshot.keys=[];
        return {...snapshot,limit:Math.max(1,Number(process.env.PROVIDER_POOL_QUEUE_MAX_WAITERS)||1000)};
    }

    _potluckMonthlyUsdKey(keyId, monthKey) {
        return `aiclient2api:potluck-monthly-usd:${hashAffinityKey(String(keyId))}:${String(monthKey)}`;
    }

    /** 写入重算后的本月绝对总额（幂等覆盖，不累加）。仅 control / 单进程调用。 */
    async setPotluckMonthlyUsd(keyId, monthKey, usd) {
        const normalizedKey = String(keyId || '').trim();
        const normalizedMonth = String(monthKey || '').trim();
        const value = Number(usd);
        if (!normalizedKey || !/^\d{4}-\d{2}$/.test(normalizedMonth) || !Number.isFinite(value) || value < 0) {
            throw new TypeError('Potluck monthly USD requires keyId, monthKey (YYYY-MM) and a non-negative amount');
        }
        await this.redis.command(['SET', this._potluckMonthlyUsdKey(normalizedKey, normalizedMonth), String(value), 'EX', '3456000']);
    }

    async getPotluckMonthlyUsd(keyId, monthKey) {
        const normalizedKey = String(keyId || '').trim();
        const normalizedMonth = String(monthKey || '').trim();
        if (!normalizedKey || !normalizedMonth) return 0;
        const value = await this.redis.command(['GET', this._potluckMonthlyUsdKey(normalizedKey, normalizedMonth)]);
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }

    async getMixedResponseBinding(keyRef, responseId) {
        const key = `aiclient2api:gpt-response:${hashAffinityKey(`${keyRef}:${responseId}`)}`;
        const value = await this.redis.command(['GET', key]);
        return value ? JSON.parse(value) : null;
    }

    async setMixedResponseBinding(keyRef, responseId, binding) {
        const key = `aiclient2api:gpt-response:${hashAffinityKey(`${keyRef}:${responseId}`)}`;
        await this.redis.command(['SET', key, JSON.stringify(binding), 'EX', '2592000', 'NX']);
    }

    async listProviderLeases({ providerType = '', providerUuid = '' } = {}) {
        for (const value of [providerType, providerUuid]) {
            if (typeof value !== 'string' || value.length > 128 || (value && !/^[A-Za-z0-9_-]+$/.test(value))) {
                throw Object.assign(new Error('Invalid provider lease filter'), { status: 400 });
            }
        }
        const result = await this._eval('list-provider-leases', LIST_PROVIDER_LEASES_SCRIPT,
            [String(Date.now()), providerType, providerUuid, '200']);
        const data = typeof result === 'string' ? JSON.parse(result) : result;
        if (!data || !Number.isFinite(Number(data.total))) throw new CoordinationUnavailableError();
        const nullable = value => value === false || value === undefined || value === null || value === '' ? null : value;
        const leases = (Array.isArray(data.leases) ? data.leases : []).map(item => ({
            leaseId: item.leaseId, providerType: item.providerType, providerUuid: item.providerUuid,
            requestId: nullable(item.requestId), workerId: nullable(item.workerId),
            keyRef: nullable(item.keyRef), model: nullable(item.model),
            createdAt: nullable(item.createdAt) === null ? null : Number(item.createdAt),
            expiresAt: Number(item.expiresAt)
        }));
        return { epoch: this.epoch, leases, accounts: Array.isArray(data.accounts) ? data.accounts : [],
            total: Number(data.total), truncated: data.truncated === true };
    }

    async recordHotRequest(affinityKey, { observationId = '', now = Date.now(), windowMs = 60 * 60 * 1000, bucketMs = 10000 } = {}) {
        const normalizedAffinityKey = String(affinityKey || '');
        const normalizedObservationId = String(observationId || randomUUID());
        if (!normalizedAffinityKey) return { count: 0 };
        const safeWindowMs = Math.max(1000, Number(windowMs) || 60 * 60 * 1000);
        const safeBucketMs = Math.max(1000, Math.min(safeWindowMs, Number(bucketMs) || 10000));
        const ttlMs = safeWindowMs + (safeBucketMs * 2);
        const result = await this._eval('record-hot-request', RECORD_HOT_REQUEST_SCRIPT, [
            hashAffinityKey(normalizedAffinityKey),
            hashAffinityKey(normalizedObservationId),
            String(Number(now) || Date.now()),
            String(safeWindowMs),
            String(ttlMs)
        ]);
        const parsed = typeof result === 'string' ? JSON.parse(result) : result;
        return { count: Number(parsed?.count || 0), ttlMs };
    }

    async acquireImageCapacity({ bytes, budgetBytes, requestId = '', ttlMs = this.leaseTtlMs } = {}) {
        const normalizedBytes = Math.max(1, Number(bytes) || 1);
        const normalizedBudget = Math.max(1, Number(budgetBytes) || 1);
        if (this.imageCapacityRecoveryRequired) {
            await this.restoreImageCapacityLeases({ budgetBytes: normalizedBudget });
        }
        const leaseId = randomUUID();
        const safeTtlMs = Math.max(1000, Number(ttlMs) || this.leaseTtlMs);
        const requestIdHash = hashAffinityKey(requestId);
        const result = await this._eval('acquire-image-capacity', ACQUIRE_IMAGE_CAPACITY_SCRIPT, [
            leaseId,
            this.workerId,
            String(normalizedBytes),
            String(normalizedBudget),
            String(safeTtlMs),
            String(Date.now()),
            requestIdHash
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        this.imageCapacityMetrics.lastUsedBytes = Number(state?.usedBytes || 0);
        if (state?.acquired !== true) {
            this.imageCapacityMetrics.rejected += 1;
            return null;
        }
        const lease = { leaseId, bytes: normalizedBytes, budgetBytes: normalizedBudget, ttlMs: safeTtlMs, requestIdHash };
        const timer = setInterval(() => {
            this.renewImageCapacity(leaseId).catch(() => {
                this.imageCapacityMetrics.renewFailures += 1;
            });
        }, Math.min(20000, Math.max(1000, Math.floor(safeTtlMs / 3))));
        timer.unref?.();
        lease.timer = timer;
        this.activeImageLeases.set(leaseId, lease);
        this.imageCapacityMetrics.acquired += 1;
        return { leaseId, bytes: normalizedBytes, usedBytes: this.imageCapacityMetrics.lastUsedBytes };
    }

    async acquireGeminiQueueSlot({
        queueKey,
        bytes = 0,
        globalLimit = 512,
        perKeyLimit = 256,
        byteLimit = 64 * 1024 * 1024,
        ttlMs = 50_000
    } = {}) {
        await this._checkRedisMemoryPressure();
        const leaseId = randomUUID();
        const result = await this._eval('acquire-gemini-queue-slot', ACQUIRE_GEMINI_QUEUE_SLOT_SCRIPT, [
            leaseId,
            hashAffinityKey(queueKey || 'anonymous'),
            String(Math.max(0, Number(bytes) || 0)),
            String(Math.max(1, Number(globalLimit) || 512)),
            String(Math.max(1, Number(perKeyLimit) || 256)),
            String(Math.max(1, Number(byteLimit) || 64 * 1024 * 1024)),
            String(Math.max(1000, Number(ttlMs) || 50_000)),
            String(Date.now()),
            this.workerId
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        this.modelSchedulingMetrics.currentQueueDepth = Number(state?.waiting || 0);
        this.modelSchedulingMetrics.currentQueuedBytes = Number(state?.queuedBytes || 0);
        if (state?.acquired !== true) {
            this.modelSchedulingMetrics.queueRejected += 1;
            return null;
        }
        this.activeGeminiQueueLeases.add(leaseId);
        this.modelSchedulingMetrics.queued += 1;
        return { leaseId, bytes: Math.max(0, Number(bytes) || 0) };
    }

    async releaseGeminiQueueSlot(leaseId) {
        if (!leaseId) return false;
        this.activeGeminiQueueLeases.delete(leaseId);
        const released = Number(await this._eval('release-gemini-queue-slot', RELEASE_GEMINI_QUEUE_SLOT_SCRIPT, [leaseId])) === 1;
        if (released) {
            this.modelSchedulingMetrics.queueReleased += 1;
            this.modelSchedulingMetrics.currentQueueDepth = Math.max(0, this.modelSchedulingMetrics.currentQueueDepth - 1);
        }
        return released;
    }

    async resizeImageCapacity(leaseId, bytes, { budgetBytes } = {}) {
        const lease = this.activeImageLeases.get(leaseId);
        const normalizedBudget = Math.max(1, Number(budgetBytes || lease?.budgetBytes) || 1);
        const normalizedBytes = Math.max(1, Number(bytes) || 1);
        const result = await this._eval('resize-image-capacity', RESIZE_IMAGE_CAPACITY_SCRIPT, [
            String(leaseId || ''),
            String(normalizedBytes),
            String(normalizedBudget)
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        this.imageCapacityMetrics.lastUsedBytes = Number(state?.usedBytes || 0);
        if (state?.resized !== true) {
            this.imageCapacityMetrics.overcommitted += 1;
            return { ...state, resized: false, overcommitted: true };
        }
        if (lease) lease.bytes = normalizedBytes;
        if (state?.overcommitted === true) this.imageCapacityMetrics.overcommitted += 1;
        return { ...state, resized: true, overcommitted: state?.overcommitted === true };
    }

    async renewImageCapacity(leaseId) {
        const lease = this.activeImageLeases.get(leaseId);
        if (!lease) return false;
        const renewed = Number(await this._eval('renew-image-capacity', RENEW_IMAGE_CAPACITY_SCRIPT, [
            leaseId,
            String(Date.now()),
            String(lease.ttlMs)
        ])) === 1;
        if (!renewed) this.imageCapacityRecoveryRequired = true;
        return renewed;
    }

    async restoreImageCapacityLeases({ budgetBytes } = {}) {
        const active = [...this.activeImageLeases.values()];
        if (active.length === 0) {
            this.imageCapacityRecoveryRequired = false;
            return { restored: 0 };
        }
        let restored = 0;
        for (const lease of active) {
            const result = await this._eval('acquire-image-capacity', ACQUIRE_IMAGE_CAPACITY_SCRIPT, [
                lease.leaseId,
                this.workerId,
                String(lease.bytes),
                String(Math.max(1, Number(budgetBytes || lease.budgetBytes) || 1)),
                String(lease.ttlMs),
                String(Date.now()),
                lease.requestIdHash || ''
            ]);
            const state = typeof result === 'string' ? JSON.parse(result) : result;
            if (state?.acquired !== true) {
                this.imageCapacityRecoveryRequired = true;
                throw new CoordinationUnavailableError('Image capacity coordination is recovering');
            }
            restored += 1;
            this.imageCapacityMetrics.lastUsedBytes = Number(state.usedBytes || this.imageCapacityMetrics.lastUsedBytes);
        }
        this.imageCapacityRecoveryRequired = false;
        return { restored };
    }

    async releaseImageCapacity(leaseId) {
        const lease = this.activeImageLeases.get(leaseId);
        if (lease?.timer) clearInterval(lease.timer);
        this.activeImageLeases.delete(leaseId);
        const released = Number(await this._eval('release-image-capacity', RELEASE_IMAGE_CAPACITY_SCRIPT, [String(leaseId || '')])) === 1;
        if (released) this.imageCapacityMetrics.released += 1;
        return released;
    }

    async snapshotImageCapacity() {
        const result = await this._eval('snapshot-image-capacity', SNAPSHOT_IMAGE_CAPACITY_SCRIPT, [String(Date.now())]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        this.imageCapacityMetrics.lastUsedBytes = Number(state?.usedBytes || 0);
        return { activeLeases: Number(state?.activeLeases || 0), usedBytes: this.imageCapacityMetrics.lastUsedBytes };
    }

    async resolvePromptCacheKey(scope, { ttlMs = 60 * 60 * 1000 } = {}) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) throw new TypeError('Prompt cache scope is required');
        const safeTtlMs = Math.max(60_000, Number(ttlMs) || 60 * 60 * 1000);
        const result = await this._eval('resolve-prompt-cache-key', RESOLVE_PROMPT_CACHE_KEY_SCRIPT, [
            hashAffinityKey(normalizedScope),
            randomUUID(),
            String(safeTtlMs)
        ]);
        if (!result) throw new CoordinationUnavailableError('Redis prompt cache key resolution returned no value');
        return String(result);
    }

    async setProviderModelCooldown(providerType, uuid, model, { retryAfterMs = 30_000, reason = 'upstream_429', version = randomUUID(), updatedAt = new Date().toISOString(), generation = '' } = {}) {
        const scopeHash = hashAffinityKey(cooldownScope(providerType, uuid, model, generation));
        const ttlMs = Math.max(1000, Number(retryAfterMs) || 30_000);
        const updated = Number(await this._eval('set-provider-model-cooldown', SET_PROVIDER_MODEL_COOLDOWN_SCRIPT, [
            scopeHash,
            String(reason || 'upstream_429'),
            String(ttlMs),
            JSON.stringify({ version, at: Date.parse(updatedAt) || Date.now() })
        ])) === 1;
        if (updated) this.modelSchedulingMetrics.cooldownWrites += 1;
        return updated;
    }

    async getProviderModelCooldown(providerType, uuid, model, generation = '') {
        const result = await this._eval('get-provider-model-cooldown', GET_PROVIDER_MODEL_COOLDOWN_SCRIPT, [
            hashAffinityKey(cooldownScope(providerType, uuid, model, generation))
        ]);
        if (!result) throw new CoordinationUnavailableError('Missing cooldown snapshot');
        return typeof result === 'string' ? JSON.parse(result) : result;
    }

    async getOpenAIQuotaState(uuid) {
        const result = await this._eval('openai-quota-state', OPENAI_QUOTA_STATE_SCRIPT,
            [hashAffinityKey(uuid), 'read']);
        try {
            const state = typeof result === 'string' ? JSON.parse(result) : result;
            if (state !== null) validateOpenAIQuotaState(state);
            return state;
        } catch (error) {
            this.failedOperations++;
            this.unresolvedWrites++;
            throw error;
        }
    }

    async compareOpenAIQuotaState(uuid, expectedVersion, state) {
        validateOpenAIQuotaState(state);
        return Number(await this._eval('openai-quota-state', OPENAI_QUOTA_STATE_SCRIPT,
            [hashAffinityKey(uuid), 'write', expectedVersion || '', JSON.stringify(state), this.instance ? 'strict' : 'legacy'])) === 1;
    }

    async compareProviderModelCooldown(providerType, uuid, model, expected, state, generation = '', owner = '') {
        const remaining = Date.parse(state.scheduledRecoveryTime) - Date.now();
        const ttlMs = state.isHealthy ? 1000 : Math.max(1000, Number.isFinite(remaining) ? remaining : 30_000);
        return Number(await this._eval('compare-provider-model-cooldown', COMPARE_PROVIDER_MODEL_COOLDOWN_SCRIPT, [
            hashAffinityKey(cooldownScope(providerType, uuid, model, generation)), expected.value, expected.revision,
            state.isHealthy ? '' : String(state.lastErrorMessage || 'upstream_429'), String(ttlMs),
            JSON.stringify({ version: state.version, at: Date.parse(state.updatedAt), supersedesVersion: state.supersedesVersion }), owner
        ])) === 1;
    }

    async acquireProviderModelProbe(providerType, uuid, model, { ttlMs = 30_000, generation = '' } = {}) {
        const scopeHash = hashAffinityKey(cooldownScope(providerType, uuid, model, generation));
        const owner = `${this.workerId}:${randomUUID()}`;
        const result = await this._eval('acquire-provider-model-probe', ACQUIRE_PROVIDER_MODEL_PROBE_SCRIPT, [
            scopeHash,
            owner,
            String(Math.max(1000, Number(ttlMs) || 30_000))
        ]);
        if (result) this.modelSchedulingMetrics.probeAcquired += 1;
        else this.modelSchedulingMetrics.probeRejected += 1;
        return result ? owner : null;
    }

    async releaseProviderModelProbe(providerType, uuid, model, owner, generation = '') {
        if (!owner) return false;
        const scopeHash = hashAffinityKey(cooldownScope(providerType, uuid, model, generation));
        return Number(await this._eval('release-provider-model-probe', RELEASE_PROVIDER_MODEL_PROBE_SCRIPT, [
            scopeHash,
            String(owner)
        ])) === 1;
    }

    updateGeminiSchedulingGauge(model, snapshot = {}) {
        const normalizedModel = String(model || '').trim();
        if (!normalizedModel) return;
        this.modelSchedulingMetrics.byModel[normalizedModel] = {
            schedulable: Math.max(0, Number(snapshot.schedulable) || 0),
            cooling: Math.max(0, Number(snapshot.cooling) || 0),
            quotaUnknown: Math.max(0, Number(snapshot.quotaUnknown) || 0)
        };
    }

    recordGeminiSchedulingEvent(field) {
        if (!['rateLimited', 'retryAttempts', 'fallbacks'].includes(field)) return false;
        this.modelSchedulingMetrics[field] += 1;
        return true;
    }

    async release(leaseId) {
        if (!leaseId) return false;
        const original = this.activeLeases.get(leaseId) || this.uncertainReleases.get(leaseId);
        const timer = this.renewTimers.get(leaseId);
        if (timer) clearInterval(timer);
        this.renewTimers.delete(leaseId);
        this.activeLeases.delete(leaseId);
        let released;
        try { released = Number(await this._eval('release-provider-lease', RELEASE_SCRIPT, [leaseId])) === 1; }
        catch (error) { if (original) this.uncertainReleases.set(leaseId, original); throw error; }
        if (released) this.uncertainReleases.delete(leaseId);
        else if (original) this.uncertainReleases.set(leaseId, original);
        this.providerQueue?.wake();
        return released;
    }

    async getRuntimeSnapshot(scope) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) return null;
        const result = await this._eval('get-runtime-snapshot', GET_RUNTIME_SNAPSHOT_SCRIPT, [
            hashAffinityKey(normalizedScope)
        ]);
        if (!result) return null;
        try {
            return JSON.parse(result);
        } catch {
            return null;
        }
    }

    async setRuntimeSnapshot(scope, value, { ttlMs = 3000 } = {}) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) return false;
        const safeTtlMs = Math.max(500, Math.min(30_000, Number(ttlMs) || 3000));
        await this._eval('set-runtime-snapshot', SET_RUNTIME_SNAPSHOT_SCRIPT, [
            hashAffinityKey(normalizedScope),
            JSON.stringify(value || {}),
            String(safeTtlMs)
        ]);
        return true;
    }

    // Model-level negative caches describe upstream facts (a model simply does
    // not exist) rather than transient pool state, so they need a much longer
    // lifetime than the 30s ceiling that applies to runtime snapshots.
    async setModelNegativeCache(scope, value, { ttlMs = 60 * 60 * 1000 } = {}) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) return false;
        const safeTtlMs = Math.max(60_000, Math.min(6 * 60 * 60 * 1000, Number(ttlMs) || 60 * 60 * 1000));
        await this._eval('set-runtime-snapshot', SET_RUNTIME_SNAPSHOT_SCRIPT, [
            hashAffinityKey(normalizedScope),
            JSON.stringify(value || {}),
            String(safeTtlMs)
        ]);
        return true;
    }

    async getModelNegativeCache(scope) {
        return this.getRuntimeSnapshot(scope);
    }

    async deleteRuntimeSnapshot(scope) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) return false;
        return Number(await this._eval('delete-runtime-snapshot', DELETE_RUNTIME_SNAPSHOT_SCRIPT, [
            hashAffinityKey(normalizedScope)
        ])) === 1;
    }

    async acquireRuntimeSnapshotLock(scope, { ttlMs = 1500 } = {}) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope) return null;
        const owner = `${this.workerId}:${randomUUID()}`;
        const safeTtlMs = Math.max(500, Math.min(15_000, Number(ttlMs) || 1500));
        const result = await this._eval('acquire-runtime-snapshot-lock', ACQUIRE_RUNTIME_SNAPSHOT_LOCK_SCRIPT, [
            hashAffinityKey(normalizedScope), owner, String(safeTtlMs)
        ]);
        return result ? owner : null;
    }

    async releaseRuntimeSnapshotLock(scope, owner) {
        const normalizedScope = String(scope || '').trim();
        if (!normalizedScope || !owner) return false;
        return Number(await this._eval('release-runtime-snapshot-lock', RELEASE_RUNTIME_SNAPSHOT_LOCK_SCRIPT, [
            hashAffinityKey(normalizedScope), String(owner)
        ])) === 1;
    }

    async acquirePotluckKeyLease(keyId, { maxConcurrency = 0, ttlMs = this.leaseTtlMs, leaseScope = null } = {}) {
        const normalizedKey = String(keyId || '').trim();
        const limit = Math.max(0, Number(maxConcurrency) || 0);
        if (!normalizedKey || limit <= 0) return { acquired: true, leaseId: null, localOnly: true };
        const leaseId = randomUUID();
        const result = await this._eval('acquire-potluck-key-lease', ACQUIRE_POTLUCK_KEY_SCRIPT, [
            hashAffinityKey(normalizedKey),
            String(Date.now()),
            String(Math.max(1000, Number(ttlMs) || this.leaseTtlMs)),
            String(limit),
            leaseId
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        if (state?.acquired !== true) return { acquired: false, active: Number(state?.active || 0) };
        const lease = { leaseId, keyHash: hashAffinityKey(normalizedKey), ttlMs: Math.max(1000, Number(ttlMs) || this.leaseTtlMs) };
        const keyScope = leaseScope || getProviderLeaseScope();
        const lost = () => keyScope.abortController.abort(new CoordinationUnavailableError('Key concurrency lease lost'));
        const timer = setInterval(() => this.renewPotluckKeyLease(lease).then(ok=>{if(!ok) lost();}).catch(lost), Math.min(20000, Math.max(1000, Math.floor(lease.ttlMs / 3))));
        timer.unref?.();
        lease.timer = timer;
        this.activePotluckKeyLeases.set(leaseId, lease);
        return { acquired: true, leaseId, active: Number(state?.active || 0), release: () => this.releasePotluckKeyLease(lease) };
    }

    async releasePotluckKeyLease(leaseOrId, keyHash = '') {
        const lease = typeof leaseOrId === 'object' ? leaseOrId : this.activePotluckKeyLeases.get(leaseOrId);
        const leaseId = typeof leaseOrId === 'object' ? leaseOrId?.leaseId : leaseOrId;
        const normalizedHash = lease?.keyHash || String(keyHash || '');
        if (!leaseId || !normalizedHash) return false;
        if (lease?.timer) clearInterval(lease.timer);
        this.activePotluckKeyLeases.delete(leaseId);
        return Number(await this._eval('release-potluck-key-lease', RELEASE_POTLUCK_KEY_SCRIPT, [normalizedHash, String(leaseId)])) === 1;
    }

    async renewPotluckKeyLease(leaseOrId) {
        const lease = typeof leaseOrId === 'object' ? leaseOrId : this.activePotluckKeyLeases.get(leaseOrId);
        if (!lease?.leaseId || !lease.keyHash) return false;
        return Number(await this._eval('renew-potluck-key-lease', RENEW_POTLUCK_KEY_SCRIPT, [
            lease.keyHash,
            lease.leaseId,
            String(Date.now()),
            String(lease.ttlMs || this.leaseTtlMs)
        ])) === 1;
    }

    async reservePotluckDailyQuota(keyId, dailyLimit, dateKey, requestId, { ttlMs = 24 * 60 * 60 * 1000, baseline = 0 } = {}) {
        const normalizedKey = String(keyId || '').trim();
        const normalizedDate = String(dateKey || '').trim();
        const normalizedRequestId = String(requestId || '').trim();
        const limit = Math.max(0, Number(dailyLimit) || 0);
        if (!normalizedKey || !normalizedDate || !normalizedRequestId) {
            throw new TypeError('Potluck daily quota reservation requires keyId, dateKey, and requestId');
        }
        const effectiveTtl = Math.max(60_000, Number(ttlMs) || 24 * 60 * 60 * 1000);
        try {
            const result = await this._eval('reserve-potluck-daily-quota', RESERVE_POTLUCK_DAILY_QUOTA_SCRIPT, [
                hashAffinityKey(normalizedKey), normalizedDate, String(Date.now()), String(effectiveTtl),
                String(limit), hashAffinityKey(normalizedRequestId), `${normalizedDate}:${randomUUID()}`, String(Math.max(0, Number(baseline) || 0))
            ]);
            const state = typeof result === 'string' ? JSON.parse(result) : result;
            if (state?.idempotent) this.potluckQuotaMetrics.idempotent += 1;
            if (state?.acquired === true) this.potluckQuotaMetrics.reservations += 1;
            else this.potluckQuotaMetrics.rejected += 1;
            return {
                acquired: state?.acquired === true,
                idempotent: state?.idempotent === true,
                reason: state?.reason || null,
                reservationId: state?.reservationId || null,
                admitted: Number(state?.admitted || 0),
                reserved: Number(state?.reserved || 0),
                limit
            };
        } catch (error) {
            this.potluckQuotaMetrics.errors += 1;
            throw error;
        }
    }

    async settlePotluckDailyQuota(reservationId) {
        if (!reservationId) return { settled: false, idempotent: true };
        const result = await this._eval('settle-potluck-daily-quota', SETTLE_POTLUCK_DAILY_QUOTA_SCRIPT, [String(reservationId)]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        if (state?.settled === true) this.potluckQuotaMetrics.settled += 1;
        else if (state?.idempotent) this.potluckQuotaMetrics.idempotent += 1;
        return state || { settled: false, idempotent: true };
    }

    async releasePotluckDailyQuota(reservationId) {
        if (!reservationId) return { released: false, idempotent: true };
        const result = await this._eval('release-potluck-daily-quota', RELEASE_POTLUCK_DAILY_QUOTA_SCRIPT, [String(reservationId)]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        if (state?.released === true) this.potluckQuotaMetrics.released += 1;
        else if (state?.idempotent) this.potluckQuotaMetrics.idempotent += 1;
        return state || { released: false, idempotent: true };
    }

    async getPotluckDailyQuota(keyId, dateKey) {
        const normalizedKey = String(keyId || '').trim();
        const normalizedDate = String(dateKey || '').trim();
        if (!normalizedKey || !normalizedDate) return { admitted: 0, reserved: 0 };
        const result = await this._eval('get-potluck-daily-quota', GET_POTLUCK_DAILY_QUOTA_SCRIPT, [
            hashAffinityKey(normalizedKey), normalizedDate
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        return { admitted: Number(state?.admitted || 0), reserved: Number(state?.reserved || 0) };
    }

    async reservePotluckKeyQueue(keyId, { queueLimit = 0, ttlMs = this.leaseTtlMs } = {}) {
        const normalizedKey = String(keyId || '').trim();
        const limit = Math.max(0, Number(queueLimit) || 0);
        if (!normalizedKey || limit <= 0) return { reserved: true, reservationId: null, localOnly: true };
        const reservationId = randomUUID();
        const effectiveTtl = Math.max(1000, Number(ttlMs) || this.leaseTtlMs);
        const result = await this._eval('reserve-potluck-key-queue', RESERVE_POTLUCK_KEY_QUEUE_SCRIPT, [
            hashAffinityKey(normalizedKey), String(Date.now()), String(effectiveTtl), String(limit), reservationId
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        return {
            reserved: state?.reserved === true,
            waiting: Number(state?.waiting || 0),
            reservationId: state?.reserved === true ? reservationId : null,
            keyHash: hashAffinityKey(normalizedKey)
        };
    }

    async releasePotluckKeyQueueReservation(reservationOrId, keyHash = '') {
        const reservation = typeof reservationOrId === 'object' ? reservationOrId : null;
        const reservationId = reservation?.reservationId || reservationOrId;
        const normalizedHash = reservation?.keyHash || String(keyHash || '');
        if (!reservationId || !normalizedHash) return false;
        return Number(await this._eval('release-potluck-key-queue', RELEASE_POTLUCK_KEY_QUEUE_SCRIPT, [
            normalizedHash, String(reservationId)
        ])) === 1;
    }

    async acquirePotluckKeyLeaseFromQueue(keyId, reservation, { maxConcurrency = 0, ttlMs = this.leaseTtlMs, leaseScope = null } = {}) {
        const normalizedKey = String(keyId || '').trim();
        const reservationId = reservation?.reservationId;
        const limit = Math.max(0, Number(maxConcurrency) || 0);
        if (!normalizedKey || !reservationId || limit <= 0) return { acquired: false, active: 0 };
        const leaseId = randomUUID();
        const effectiveTtl = Math.max(1000, Number(ttlMs) || this.leaseTtlMs);
        const result = await this._eval('promote-potluck-key-queue', PROMOTE_POTLUCK_KEY_QUEUE_SCRIPT, [
            hashAffinityKey(normalizedKey), String(Date.now()), String(effectiveTtl), String(limit), leaseId, String(reservationId)
        ]);
        const state = typeof result === 'string' ? JSON.parse(result) : result;
        if (state?.acquired !== true) return { acquired: false, active: Number(state?.active || 0), reason: state?.reason };
        const lease = { leaseId, keyHash: hashAffinityKey(normalizedKey), ttlMs: effectiveTtl };
        const keyScope = leaseScope || getProviderLeaseScope();
        const lost = () => keyScope.abortController.abort(new CoordinationUnavailableError('Key concurrency lease lost'));
        const timer = setInterval(() => this.renewPotluckKeyLease(lease).then(ok=>{if(!ok) lost();}).catch(lost), Math.min(20000, Math.max(1000, Math.floor(effectiveTtl / 3))));
        timer.unref?.();
        lease.timer = timer;
        this.activePotluckKeyLeases.set(leaseId, lease);
        return { acquired: true, leaseId, active: Number(state?.active || 0), release: () => this.releasePotluckKeyLease(lease) };
    }

    async renew(leaseId) {
        if (!leaseId) return false;
        const lease = this.activeLeases.get(leaseId);
        if (!lease) return false;
        return Number(await this._eval('renew-provider-lease', RENEW_SCRIPT, [
            leaseId,
            String(this.leaseTtlMs),
            String(Date.now()),
            lease?.probeHash || '',
            lease?.probeOwner || ''
        ])) === 1;
    }

    async synchronize(activeLeases = [...this.activeLeases.values()]) {
        if (this.instance && (!this.roster || this.roster[this.workerId] !== this.instance)) {
            this.ready = false; this.recovering = true;
            return { ready: false, readyWorkers: 0, recovering: true };
        }
        const proposedBootId = randomUUID();
        const sequence = ++this.syncSequence;
        const revision = this.rosterRevision;
        const previousBoot = this.bootId;
        const result = await this._eval('recover-worker-leases', RECOVER_WORKER_LEASES_SCRIPT, [
            this.workerId,
            String(this.expectedWorkers),
            this.bootId || '',
            String(this.leaseTtlMs),
            proposedBootId,
            JSON.stringify(activeLeases), this.instance, this.roster ? JSON.stringify(this.roster) : '', String(this.rosterRevision), this.fleetId
        ], sequence);
        if (sequence <= this.appliedSync || revision !== this.rosterRevision) {
            return { ready: false, readyWorkers: 0, recovering: true };
        }
        this.appliedSync = sequence;
        let state;
        try {
            state = typeof result === 'string' ? JSON.parse(result) : result;
        } catch (error) {
            this.ready = false;
            this.recovering = true;
            this.unresolvedWrites++;
            this.failedOperations++;
            throw new CoordinationUnavailableError('Invalid Redis coordination reply', error);
        }
        // Failed registration is not proof of a new boot. A successful
        // registration on a replacement Redis must be confirmed again with
        // that boot and the complete roster before a lost sample is resolved.
        const validBoot = typeof state?.bootId === 'string' && state.bootId.length > 0;
        if (validBoot) this.bootId = state.bootId;
        const complete = state?.ready === true && (!this.instance || (validBoot
            && state.readyWorkers === this.expectedWorkers && this.roster?.[this.workerId] === this.instance));
        if (complete && previousBoot === state.bootId && previousBoot === this.bootId) this.sampleFailure = false;
        if (this.instance && !complete && (state?.expiredLease || state?.invalidLeaseOwner
            || state?.invalidProbeOwner || state?.ownerMismatch || state?.staleRoster || state?.invalidOwner || state?.rosterConflict)) {
            this.sampleFailure = true;
        }
        this.ready = complete && !this.sampleFailure;
        this.recovering = !this.ready;
        return { ...state, ready: this.ready, recovering: this.recovering };
    }

    setRoster({ members, revision, fleetId } = {}) {
        if (!this.instance || fleetId !== this.fleetId || !Number.isSafeInteger(revision) || revision <= this.rosterRevision
            || !members || Object.keys(members).length !== this.expectedWorkers || members[this.workerId] !== this.instance) return false;
        this.roster = Object.fromEntries(Object.entries(members).sort(([a], [b]) => a.localeCompare(b)));
        this.rosterRevision = revision;
        this.ready = false; this.recovering = true;
        return true;
    }

    async acquireRefreshFence(providerType, uuid, ttlMs = 60000) {
        const providerKey = `${providerType}:${uuid}`;
        const result = await this._eval('acquire-refresh-fence', ACQUIRE_REFRESH_FENCE_SCRIPT, [
            providerKey,
            this.workerId,
            String(ttlMs)
        ]);
        return result === null ? null : Number(result);
    }

    async releaseRefreshFence(providerType, uuid, fence) {
        const providerKey = `${providerType}:${uuid}`;
        return Number(await this._eval('release-refresh-fence', RELEASE_REFRESH_FENCE_SCRIPT, [
            providerKey,
            this.workerId,
            String(fence)
        ])) === 1;
    }

    async renewRefreshFence(providerType, uuid, fence, ttlMs = 60000) {
        const providerKey = `${providerType}:${uuid}`;
        return Number(await this._eval('renew-refresh-fence', RENEW_REFRESH_FENCE_SCRIPT, [
            providerKey,
            this.workerId,
            String(fence),
            String(ttlMs)
        ])) === 1;
    }

    async validateRefreshFence(providerType, uuid, fence) {
        const providerKey = `${providerType}:${uuid}`;
        return Number(await this._eval('validate-refresh-fence', VALIDATE_REFRESH_FENCE_SCRIPT, [
            providerKey,
            String(fence)
        ])) === 1;
    }

    getStatus() {
        return {
            pendingOperations: this.pendingOperations.size,
            failedOperations: this.failedOperations,
            failedReads: this.failedReads,
            failedSamples: this.failedSamples,
            unresolvedOperations: this.unresolvedOperations,
            uncertainReleases: this.uncertainReleases.size,
            ready: this.ready,
            epoch: this.epoch,
            instance: this.instance,
            rosterRevision: this.rosterRevision,
            recovering: this.recovering,
            bootId: this.bootId,
            redisMemory: { ...this.redisMemory },
            activeLeases: this.activeLeases.size,
            activeGeminiQueueLeases: this.activeGeminiQueueLeases.size,
            potluckQuota: { ...this.potluckQuotaMetrics },
            imageCapacity: {
                ...this.imageCapacityMetrics,
                localActiveLeases: this.activeImageLeases.size,
                recoveryRequired: this.imageCapacityRecoveryRequired
            },
            geminiScheduling: {
                ...this.modelSchedulingMetrics,
                byModel: { ...this.modelSchedulingMetrics.byModel }
            }
        };
    }
}
