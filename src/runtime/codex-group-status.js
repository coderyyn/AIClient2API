// Diagnostic reads only: no lease renewal, RPM deduction, pruning or route changes.
export const CODEX_GROUP_STATUS_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local active = KEYS[1] .. ':active:' .. ARGV[1]
local rpm = KEYS[2] .. ':'
local ready = tonumber(redis.call('GET', rpm .. 'epoch') or '0')
local known = redis.call('EXISTS', KEYS[1] .. ':recovery:boot') == 1
local result = {source='redis', available=known}
for i, group in ipairs({'luna', 'nonLuna'}) do
  local limit = tonumber(ARGV[i + 3] or '0')
  local window = rpm .. ARGV[2] .. ':' .. group .. ':window'
  local last = tonumber(redis.call('GET', rpm .. ARGV[2] .. ':' .. group .. ':last-send') or '0')
  local missing = redis.call('EXISTS', window) == 0 and last > now - 60000
  local measured = known and (tonumber(ARGV[3]) > 0 or limit > 0) and ready <= now and not missing
  result[group] = {active=known and redis.call('ZCOUNT', active .. ':' .. group, '(' .. now, '+inf') or cjson.null,
    rpm={limit=limit, available=measured, used=measured and redis.call('ZCOUNT', window, '(' .. (now - 60000), '+inf') or cjson.null}}
end
return cjson.encode(result)
`;
