import type { RequestHandler } from 'express';
import { clock, getRedis, HttpError } from '@ph/platform';

/**
 * Token bucket in Redis, one bucket per client IP: `perMin` tokens, refilled continuously.
 * One Lua call reads, refills, takes and writes atomically, so every replica shares the bucket.
 * Returns [allowed (0|1), retryAfterMs].
 */
const SCRIPT = `
local cap = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local h = redis.call('HMGET', KEYS[1], 't', 'ts')
local tokens = tonumber(h[1]) or cap
local ts = tonumber(h[2]) or now
local elapsed = now - ts
if elapsed < 0 then elapsed = 0 end
tokens = math.min(cap, tokens + elapsed * rate)
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil((1 - tokens) / rate)
end
redis.call('HSET', KEYS[1], 't', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate) + 1000)
return {allowed, retry}
`;

export async function takeToken(key: string, perMin: number): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const rate = perMin / 60_000; // tokens per ms
  const reply = (await getRedis().eval(SCRIPT, 1, key, String(perMin), String(rate), String(clock.now().getTime()))) as [number, number];
  return { allowed: Number(reply[0]) === 1, retryAfterSec: Math.max(1, Math.ceil(Number(reply[1]) / 1000)) };
}

/**
 * 429 with Retry-After once a client IP has used its tokens. If Redis is unreachable the
 * request is let through: result lookups staying up matters more than the limit (back-pressure
 * then falls to Postgres connection limits).
 */
export function rateLimit(name: string, perMin: () => number): RequestHandler {
  return async (req, res, next) => {
    let verdict: { allowed: boolean; retryAfterSec: number };
    try {
      verdict = await Promise.race([
        takeToken(`rl:${name}:${req.ip ?? 'unknown'}`, perMin()),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('redis timeout')), 250).unref()),
      ]);
    } catch {
      return next();
    }
    if (verdict.allowed) return next();
    res.setHeader('Retry-After', String(verdict.retryAfterSec));
    next(new HttpError(429, 'rate_limited', `Too many lookups; try again in ${verdict.retryAfterSec} s`));
  };
}
