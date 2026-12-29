import type { Redis } from "ioredis";
const reserve = `
  local now = tonumber(redis.call('TIME')[1])
  local minute = math.floor(now/60)
  local saved = redis.call('HMGET', KEYS[1], 'minute', 'total', ARGV[1])
  if saved[1] and tonumber(saved[1]) ~= minute then
    redis.call('DEL', KEYS[1])
    saved = { false, false, false }
  end
  local total = tonumber(saved[2] or '0')
  local bucket = tonumber(saved[3] or '0')
  if not total or not bucket or total < 0 or bucket < 0 or total % 1 ~= 0 or bucket % 1 ~= 0 then
    return redis.error_reply('Invalid email provider admission counter')
  end
  if total >= tonumber(ARGV[2]) or bucket >= tonumber(ARGV[3]) then return 0 end
  redis.call('HSET', KEYS[1], 'minute', minute, 'total', total+1, ARGV[1], bucket+1)
  redis.call('EXPIREAT', KEYS[1], (minute+1)*60)
  return 1`;

// Partition the ceiling so new proof traffic cannot spend invitation or recovery capacity.
export function createProviderAdmission(redis: Redis, provider: "mailpit" | "resend", ensureReady: () => Promise<void>,
  capacity = { invitations: 40, recovery: 20, otherIdentity: 20 }) {
  const ceiling = capacity.invitations + capacity.recovery + capacity.otherIdentity;
  return async (kind: string) => {
    const bucket = kind === "invitation" ? "invitations" : kind === "password_reset" ? "recovery" : "otherIdentity";
    const key = `email-provider:{${provider}}`;
    try {
      await ensureReady();
      return await redis.eval(reserve, 1, key, bucket, ceiling, capacity[bucket]) === 1;
    } catch { return false; }
  };
}
