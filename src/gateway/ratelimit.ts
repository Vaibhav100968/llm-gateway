import type { Redis } from "./redis.js";

// Token bucket. It lives in Redis so every gateway pod shares one count, and it
// is a script so read-refill-spend is atomic: two pods can't spend one token.
// Uses Redis's clock, because pod clocks drift apart.
const SCRIPT = `
local rate, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local t = redis.call('TIME')
local now = t[1] + t[2] / 1e6
local b = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = math.min(burst, (tonumber(b[1]) or burst) + math.max(0, now - (tonumber(b[2]) or now)) * rate)
local ok = 0
if tokens >= 1 then tokens = tokens - 1; ok = 1 end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', string.format('%.6f', now))
redis.call('EXPIRE', KEYS[1], math.ceil(burst / rate) + 1)
return {ok, tostring(ok == 1 and 0 or (1 - tokens) / rate)}
`;

export async function takeToken(redis: Redis, client: string, rate: number, burst: number): Promise<{ ok: boolean; retryAfterS: number }> {
  const [ok, wait] = (await redis.eval(SCRIPT, { keys: [`rl:${client}`], arguments: [String(rate), String(burst)] })) as [number, string];
  return { ok: ok === 1, retryAfterS: Math.max(1, Math.ceil(Number(wait))) };
}
