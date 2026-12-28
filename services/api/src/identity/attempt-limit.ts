import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

const increment = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n";
const admit = `
  for i, key in ipairs(KEYS) do
    local stored = redis.call('GET', key)
    local current = tonumber(stored or '0')
    if not current or current < 0 or current % 1 ~= 0 or
        (stored and (tostring(current) ~= stored or redis.call('PTTL', key) < 0)) then
      return redis.error_reply('Invalid authentication budget counter')
    end
    if current >= tonumber(ARGV[2*i-1]) then return 0 end
  end
  for i, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then redis.call('EXPIRE', key, ARGV[2*i]) end
  end
  return 1`;
export const digestAttemptKey = (value: string) => createHash("sha256").update(value).digest("hex");

export async function allowAuthAttempt(redis: Redis, ensureReady: () => Promise<void>, key: string, max: number) {
  await ensureReady();
  const count = Number(await redis.eval(increment, 1, `auth:${key}`, 60));
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("Invalid authentication attempt count.");
  return count <= max;
}

export type AuthBudget = { key: string; max: number; windowSeconds: number };

export async function allowAuthBudgets(redis: Redis, ensureReady: () => Promise<void>, budgets: readonly AuthBudget[]) {
  if (!budgets.length || new Set(budgets.map(budget => budget.key)).size !== budgets.length ||
      budgets.some(({ max, windowSeconds }) => !Number.isSafeInteger(max) || max < 1 ||
        !Number.isSafeInteger(windowSeconds) || windowSeconds < 1)) {
    throw new Error("Invalid authentication budgets.");
  }
  await ensureReady();
  const allowed = await redis.eval(admit, budgets.length, ...budgets.map(budget => `auth:${budget.key}`),
    ...budgets.flatMap(({ max, windowSeconds }) => [max, windowSeconds]));
  if (allowed !== 0 && allowed !== 1) throw new Error("Invalid authentication admission response.");
  return allowed === 1;
}
