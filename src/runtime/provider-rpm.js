import { createHash, randomUUID } from 'node:crypto';

export const CODEX_RPM_PROVIDER = 'openai-codex-oauth';
export const RPM_ERROR = 'PROVIDER_RPM_LIMIT_EXCEEDED';
// Set only by the model send gate. A routing error or upstream 429 cannot attest to this boundary.
export const CODEX_RPM_SEND_DENIAL = Symbol('codexRpmSendDenial');

export function normalizeRpmAccount(key) {
    return typeof key === 'string' ? key.trim().toLowerCase() : '';
}

// Both the synchronous buffered-text check and the live selector must reject
// every alias of a denied account, even if its original UUID has disappeared.
export function codexAlternativeFilter(candidates, { sourceUuid, sourceIdentity, excludedUuids, excludedAccounts }) {
    const blocked = new Set([sourceUuid, ...(excludedUuids || [])]);
    const source = normalizeRpmAccount(sourceIdentity);
    const identities = new Set([source, ...Array.from(excludedAccounts || [], normalizeRpmAccount)]);
    let sourceConfirmed = false;
    for (const {uuid, key} of candidates) {
        if (!blocked.has(uuid)) continue;
        const identity = normalizeRpmAccount(key);
        if (uuid === sourceUuid) sourceConfirmed = Boolean(source && source === identity);
        identities.add(identity);
    }
    // A move needs both ends. Losing the current account invalidates even
    // an otherwise eligible destination while a reply is still buffered.
    return (uuid, account) => {
        const key = normalizeRpmAccount(account);
        return Boolean(sourceConfirmed && uuid && key && !blocked.has(uuid) && !identities.has(key));
    };
}

export function normalizeRpmLimit(value = 0) {
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    if (!Number.isSafeInteger(value) || value < 0) {
        throw Object.assign(new Error('rpmLimit must be a non-negative safe integer'), {
            status: 400, code: 'INVALID_PROVIDER_RPM_LIMIT'
        });
    }
    return value;
}

export function createProviderRpmError(state) {
    const retryAfterMs = Math.max(1, Number(state.retryAfterMs) || 1000);
    return Object.assign(new Error('Provider request rate limit exceeded'), {
        status: 429, statusCode: 429, code: RPM_ERROR, origin: 'local_provider_rpm',
        skipErrorCount: true, shouldSwitchCredential: true,
        retryAfterMs, retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
        details: { reason: RPM_ERROR, rpmLimit: state.limit, used: state.used,
            ...(state.group ? { group: state.group, groupLimit: state.groupLimit, groupUsed: state.groupUsed, blockedGroup: state.blockedGroup || null } : {}) }
    });
}

// Separate namespace from concurrency leases/recovery. Metadata survives idle
// window expiry; missing recent window data triggers a full safety window.
export const PROVIDER_RPM_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local root = KEYS[2] .. ':'
local epoch = root .. 'epoch'
local ready = tonumber(redis.call('GET', epoch))
if not ready then
  ready = now + 60000
  redis.call('SET', epoch, ready)
end
local windows = {{key=root .. ARGV[1] .. ':window', meta=root .. ARGV[1] .. ':last-send', limit=tonumber(ARGV[2])}}
local group = ARGV[5] or ''
local group_limit = tonumber(ARGV[6] or '0')
if group ~= '' then
  table.insert(windows, {key=root .. ARGV[1] .. ':' .. group .. ':window', meta=root .. ARGV[1] .. ':' .. group .. ':last-send', limit=group_limit})
end
local wait = math.max(0, ready - now)
local blocked_group = ''
for i, w in ipairs(windows) do
  local last = tonumber(redis.call('GET', w.meta))
  if redis.call('EXISTS', w.key) == 0 and last and last > now - 60000 then
    ready = math.max(ready, now + 60000)
    redis.call('SET', epoch, ready)
    redis.call('DEL', w.meta)
    wait = math.max(wait, ready - now)
  end
  redis.call('ZREMRANGEBYSCORE', w.key, '-inf', now - 60000)
  w.used = redis.call('ZCARD', w.key)
  if w.limit > 0 and w.used >= w.limit then
    local entry = redis.call('ZRANGE', w.key, w.used - w.limit, w.used - w.limit, 'WITHSCORES')
    wait = math.max(wait, tonumber(entry[2]) + 60000 - now)
    if i == 2 then blocked_group = group end
  end
end
-- Multiple non-Luna leases may have been selected before either sender
-- debited RPM. Recheck live grants in the same transaction as the debit.
-- A pending grant is never charged and disappears on claim/cancel/expiry.
if wait <= 0 and group == 'nonLuna' and ARGV[3] == 'consume' and ARGV[7] then
  local boot = redis.call('GET', KEYS[1] .. ':recovery:boot')
  if boot then
    local grants = KEYS[1] .. ':weighted:' .. boot .. ':openai-codex-oauth:grants'
    local total, same_group = 0, 0
    for _, id in ipairs(redis.call('ZRANGEBYSCORE',grants,'(' .. now,'+inf')) do
      local lease = redis.call('HMGET',KEYS[1] .. ':lease:' .. id,'providerKey','limitGroup')
      if lease[1] == ARGV[7] then
        total = total + 1
        if lease[2] == group then same_group = same_group + 1 end
      end
    end
    if group_limit > 0 and windows[2].used + same_group >= group_limit then
      blocked_group = group
      wait = 75
    elseif windows[1].limit > 0 and windows[1].used + total >= windows[1].limit then
      wait = 75
    end
  end
end
local allowed = wait <= 0
if allowed and ARGV[3] == 'consume' then
  for _, w in ipairs(windows) do
    redis.call('ZADD', w.key, now, ARGV[4])
    redis.call('PEXPIRE', w.key, 120000)
    redis.call('SET', w.meta, now)
    w.used = w.used + 1
  end
end
return cjson.encode({allowed=allowed, limit=windows[1].limit, used=windows[1].used,
  group=group, groupLimit=group_limit, groupUsed=windows[2] and windows[2].used or 0, blockedGroup=blocked_group,
  retryAfterMs=wait, nextAvailableAt=now+wait, recovering=ready>now})
`;

export async function providerRpmState(coordinator, providerType, uuid, limit, consume = false, group = {}) {
    limit = normalizeRpmLimit(limit);
    if (providerType !== CODEX_RPM_PROVIDER || (!limit && !group.limit)) {
        return { allowed: true, limit: 0, used: 0, retryAfterMs: 0, nextAvailableAt: null };
    }
    if (!uuid || !coordinator?._eval) {
        throw Object.assign(new Error('Provider RPM coordination is unavailable'), {
            status: 503, statusCode: 503, code: 'COORDINATION_UNAVAILABLE',
            origin: 'local_provider_rpm', skipErrorCount: true
        });
    }
    try {
        const hash = createHash('sha256').update(`${providerType}:${uuid}`).digest('hex');
        const value = await coordinator._eval('provider-rpm', PROVIDER_RPM_SCRIPT,
            [hash, String(limit), consume ? 'consume' : 'peek', randomUUID(), group.group || '', String(group.limit || 0),
                `${providerType}:${uuid}`]);
        return typeof value === 'string' ? JSON.parse(value) : value;
    } catch (error) {
        error.origin = 'local_provider_rpm';
        error.skipErrorCount = true;
        throw error;
    }
}

// One limiter per single-process pool manager; no cross-worker fallback here.
export class LocalProviderRpmLimiter {
    constructor() { this.windows = new Map(); }
    state(uuid, limit, group = {}, consume = false, now = Date.now()) {
        const keys = [uuid, ...(group.group ? [`${uuid}:${group.group}`] : [])];
        const limits = [limit, group.limit || 0];
        const windows = keys.map(key => {
            const window = (this.windows.get(key) || []).filter(at => at > now - 60000);
            this.windows.set(key, window);
            return window;
        });
        let retryAfterMs = 0;
        let blockedGroup = '';
        windows.forEach((window, i) => {
            if (limits[i] > 0 && window.length >= limits[i]) {
                retryAfterMs = Math.max(retryAfterMs, window[window.length - limits[i]] + 60000 - now);
                if (i === 1) blockedGroup = group.group;
            }
        });
        const allowed = retryAfterMs <= 0;
        if (allowed && consume) windows.forEach(window => window.push(now));
        return { allowed, limit, used: windows[0].length, group: group.group || '',
            groupLimit: group.limit || 0, groupUsed: windows[1]?.length || 0, blockedGroup,
            retryAfterMs, nextAvailableAt: retryAfterMs ? now + retryAfterMs : null };
    }
}
