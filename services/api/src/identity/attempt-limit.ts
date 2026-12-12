import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

const increment = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n";
export const digestAttemptKey = (value: string) => createHash("sha256").update(value).digest("hex");

export async function allowAuthAttempt(redis: Redis, ensureReady: () => Promise<void>, key: string, max: number) {
  await ensureReady();
  const count = Number(await redis.eval(increment, 1, `auth:${key}`, 60));
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid authentication attempt count.");
  return count <= max;
}
