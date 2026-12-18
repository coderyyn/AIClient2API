// Redis owns enqueue order, lottery, capacity grant and claim fencing. Only
// normalized scheduling data is stored here; request bodies and secrets never are.
export function weightedQueueScript(acquireBody, releaseBody, rpmBody) {
    return `
local function live_rpm(ARGV) ${rpmBody} end
local function release(id) local ARGV = {id}; ${releaseBody} end
local payload = cjson.decode(ARGV[2])
local boot = redis.call('GET', KEYS[1] .. ':recovery:boot')
local root = KEYS[1] .. ':weighted:' .. payload.bootId .. ':openai-codex-oauth'
local waiting, meta, weights, grants = root .. ':waiting', root .. ':meta', root .. ':weights', root .. ':grants'
local luna_waiting = root .. ':luna-waiters'
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
-- Every grant is visible in this boot's grants ZSET until the owning worker
-- claims it. Include existing unclaimed grants once and add each new grant
-- to this invocation's counts. Neither operation debits the send window.
local pending = nil
local function count_grant(key, group)
  local counts = pending[key] or {total=0,luna=0}
  counts.total = counts.total + 1
  if group == 'luna' then counts.luna = counts.luna + 1 end
  pending[key] = counts
end
local function rpm_status(args, candidate)
  local raw = live_rpm(args)
  if not candidate or not candidate.unaryLuna then return raw end
  if not pending then
    pending = {}
    for _, id in ipairs(redis.call('ZRANGE', grants, 0, -1)) do
      local fields = redis.call('HMGET', KEYS[1] .. ':lease:' .. id, 'providerKey', 'limitGroup')
      if fields[1] then count_grant(fields[1], fields[2]) end
    end
  end
  local counts = pending[candidate.key]
  if not counts then return raw end
  local state = cjson.decode(raw)
  if state.allowed and ((state.limit > 0 and state.used + counts.total >= state.limit)
      or (state.groupLimit > 0 and state.groupUsed + counts.luna >= state.groupLimit)) then
    -- Retry on the next queue tick. A cancelled grant never used a permit.
    return cjson.encode({allowed=false, pendingGrant=true, retryAfterMs=75})
  end
  return raw
end
local function acquire(ARGV) ${acquireBody} end
local function read(id)
  local raw = redis.call('HGET', meta, id)
  return raw and cjson.decode(raw) or nil
end
local function groupExpiry(item, expiresAt)
  local lease = item.grant
  local candidates = cjson.decode(item.args[5])
  for _,candidate in ipairs(candidates) do
    if candidate.uuid == lease.uuid and candidate.providerType == lease.providerType and candidate.limitGroup and candidate.limitGroup ~= '' then
      local key = KEYS[1] .. ':active:' .. lease.providerType .. ':' .. lease.uuid .. ':' .. candidate.limitGroup
      if expiresAt then redis.call('ZADD',key,expiresAt,lease.leaseId)
      else redis.call('ZREM',key,lease.leaseId) end
      return candidate.limitGroup
    end
  end
end
-- Per-ID terminal reasons survive cleanup by another worker. Each has an independent
-- finite TTL, so a dead owner cannot retain state indefinitely or extend other records.
local function terminalKey(id) return root .. ':terminal:' .. id end
local function rememberTerminal(id,outcome)
  local item=read(id)
  if item then
    redis.call('SET',terminalKey(id),cjson.encode({id=id,outcome=outcome,workerId=item.args[4]}),'PX',335000)
  end
end
local function remove(id, refund)
  local item = read(id)
  if item then
    if refund and item.grant then
      release(item.grant.leaseId)
      redis.call('ZREM',KEYS[1] .. ':active:' .. item.grant.providerType .. ':' .. item.grant.uuid,item.grant.leaseId)
      groupExpiry(item,nil)
      local candidates=cjson.decode(item.args[5])
      for _,candidate in ipairs(candidates) do
        if candidate.uuid==item.grant.uuid and candidate.probeHash then
          local probe=KEYS[1] .. ':model-probe:' .. candidate.probeHash
          if redis.call('GET',probe)==item.args[11] then redis.call('DEL',probe) end
        end
      end
    end
    local fifo = root .. ':key:' .. item.keyId
    redis.call('ZREM', fifo, id)
    if redis.call('ZCARD', fifo) == 0 then redis.call('HDEL', weights, item.keyId) end
  end
  redis.call('HDEL', meta, id)
  redis.call('ZREM', waiting, id)
  redis.call('HDEL', luna_waiting, id)
  redis.call('ZREM', grants, id)
end
if not boot or boot ~= payload.bootId then
  for _,id in ipairs(redis.call('HKEYS',meta)) do remove(id,true) end
  redis.call('DEL',waiting,luna_waiting,meta,weights,grants,root .. ':sequence',root .. ':fence')
  return cjson.encode({coordinationRestarted=true})
end
for _, id in ipairs(redis.call('ZRANGEBYSCORE', waiting, '-inf', now)) do rememberTerminal(id,'timeout');remove(id,true) end
for _, id in ipairs(redis.call('ZRANGEBYSCORE', grants, '-inf', now)) do rememberTerminal(id,'claim_expired');remove(id,true) end
local function tidy()
  if redis.call('HLEN', meta) == 0 then
    redis.call('DEL', waiting,luna_waiting,meta,weights,grants,root .. ':sequence',root .. ':fence')
  else
    -- Covers a complete process outage; lease TTL remains the final safety net.
    for _, key in ipairs({waiting,luna_waiting,meta,weights,grants,root .. ':sequence',root .. ':fence'}) do redis.call('PEXPIRE',key,335000) end
  end
end
local operation = ARGV[1]
if operation == 'cancel' then remove(payload.id,true);redis.call('DEL',terminalKey(payload.id));tidy();return '{}' end
if operation == 'snapshot' then
  local rows = {}; local values = redis.call('HGETALL',weights)
  for i=1,#values,2 do table.insert(rows,{keyId='sha256:' .. values[i],weight=tonumber(values[i+1]),waiting=redis.call('ZCARD',root .. ':key:' .. values[i])}) end
  tidy(); return cjson.encode({providerType='openai-codex-oauth',total=redis.call('ZCARD',waiting),keys=rows})
end
if operation == 'enqueue' then
  payload.deadlineAt=now+tonumber(payload.deadlineAt)-tonumber(payload.clientNow)
  if redis.call('ZCARD',waiting) == 0 then
    local direct=cjson.decode(acquire(payload.args))
    if direct.leaseId or direct.coordinationRestarted then tidy(); return cjson.encode(direct) end
    if not direct.capacityExhausted and not direct.rpmBlocked and not direct.cooldownBlocked and not direct.probeRejected then return cjson.encode(direct) end
  end
  if tonumber(payload.deadlineAt) <= now then return cjson.encode({expired=true}) end
  if redis.call('ZCARD',waiting) >= tonumber(payload.maxWaiters) then return cjson.encode({full=true}) end
  local seq=redis.call('INCR',root .. ':sequence')
  local item={id=payload.id,keyId=payload.keyId,weight=payload.weight,deadlineAt=payload.deadlineAt,args=payload.args}
  -- A model remap can put candidates for the same request in different groups.
  local candidates = cjson.decode(payload.args[5])
  local luna_only = #candidates > 0
  local accounts = {}
  for _, c in ipairs(candidates) do
    if c.limitGroup ~= 'luna' then luna_only = false; break end
    accounts[c.key] = true
  end
  redis.call('HSET',meta,payload.id,cjson.encode(item))
  redis.call('ZADD',waiting,payload.deadlineAt,payload.id)
  if luna_only then
    redis.call('HSET',luna_waiting,payload.id,cjson.encode({deadline=payload.deadlineAt,accounts=accounts}))
  end
  redis.call('HSET',weights,payload.keyId,payload.weight)
  redis.call('ZADD',root .. ':key:' .. payload.keyId,seq,payload.id)
  redis.call('PEXPIRE',root .. ':key:' .. payload.keyId,335000)
  tidy();return cjson.encode({queued=true})
end
local result={grants={},expiredIds={},terminals={}}
if operation == 'pump' then
  local excluded={};local seed=tonumber(payload.random) or 0.5
  -- Bound work in a single Lua invocation, while skipping unserviceable heads.
  for attempt=1,(payload.skipDispatch and 0 or 128) do
    result.dispatchAttempts=(result.dispatchAttempts or 0)+1
    local values=redis.call('HGETALL',weights);local total=0
    for i=1,#values,2 do if not excluded[values[i]] then total=total+tonumber(values[i+1]) end end
    if total == 0 then break end
    local draw=seed*total;local selected=nil
    for i=1,#values,2 do
      if not excluded[values[i]] then
        draw=draw-tonumber(values[i+1]);if draw<0 then selected=values[i];break end
      end
    end
    if not selected then break end
    -- Deterministic evolution for additional draws; caller seeds every pump.
    seed=(seed*1664525+0.1013904223)%1
    local first=redis.call('ZRANGE',root .. ':key:' .. selected,0,0)
    local item=first[1] and read(first[1]) or nil
    if not item then redis.call('HDEL',weights,selected)
    else
      item.args[6]=tostring(now);item.args[16]='queue-dispatch'
      local lease=cjson.decode(acquire(item.args))
      if lease.leaseId then
        redis.call('ZREM',waiting,item.id)
        redis.call('HDEL',luna_waiting,item.id)
        redis.call('ZREM',root .. ':key:' .. selected,item.id)
        if redis.call('ZCARD',root .. ':key:' .. selected)==0 then redis.call('HDEL',weights,selected) end
        local fence=redis.call('INCR',root .. ':fence')
        lease.fence=tostring(fence);lease.id=item.id
        item.grant=lease
        item.claimUntil=math.min(tonumber(item.deadlineAt),now+2000)
        redis.call('HSET',meta,item.id,cjson.encode(item))
        redis.call('ZADD',grants,item.claimUntil,item.id)
        -- Unclaimed grants cannot retain live capacity after the claim grace.
        redis.call('PEXPIRE',KEYS[1] .. ':lease:' .. lease.leaseId,math.max(1,item.claimUntil-now))
        redis.call('ZADD',KEYS[1] .. ':active:' .. lease.providerType .. ':' .. lease.uuid,item.claimUntil,lease.leaseId)
        local group=groupExpiry(item,item.claimUntil)
        if pending then count_grant(lease.providerType .. ':' .. lease.uuid, group) end
      else
        excluded[selected]=true
        local retry=math.max(1,tonumber(lease.retryAfterMs) or 75)
        result.retryAfterMs=math.min(result.retryAfterMs or retry,retry)
      end
    end
  end
  for _,id in ipairs(payload.ids or {}) do
    local item=read(id)
    if item and item.grant and item.args[4]==payload.workerId and item.claimUntil>now and tonumber(item.deadlineAt)>now then
      local lease=item.grant
      -- Atomic ownership/fence claim. Metadata deletion makes a second claim impossible.
      if redis.call('EXISTS',KEYS[1] .. ':lease:' .. lease.leaseId)==1 then
        local ttl=tonumber(item.args[3])
        redis.call('PEXPIRE',KEYS[1] .. ':lease:' .. lease.leaseId,ttl)
        redis.call('ZADD',KEYS[1] .. ':active:' .. lease.providerType .. ':' .. lease.uuid,now+ttl,lease.leaseId)
        groupExpiry(item,now+ttl)
        table.insert(result.grants,lease)
      end
      if redis.call('EXISTS',KEYS[1] .. ':lease:' .. lease.leaseId)==0 then table.insert(result.terminals,{id=id,outcome='claim_expired'}) end
      remove(id,false)
    elseif not item then
      local raw=redis.call('GET',terminalKey(id))
      local terminal=raw and cjson.decode(raw) or nil
      if terminal and terminal.workerId==payload.workerId then
        table.insert(result.terminals,{id=id,outcome=terminal.outcome})
        redis.call('DEL',terminalKey(id))
      elseif not terminal then
        -- Missing/TTL-expired state is coordination loss, never a time-domain guess.
        table.insert(result.terminals,{id=id,outcome='coordination_lost'})
      end
    end
  end
end
tidy();return cjson.encode(result)
`;
}
