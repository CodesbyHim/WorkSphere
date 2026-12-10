import { expect, test as playwrightTest } from "@playwright/test";
import { Redis } from "ioredis";

export const test = playwrightTest.extend<{ resetLoginRateLimits: void }>({
  resetLoginRateLimits: [async ({}, use) => {
    const redis = new Redis({
      host: process.env.REDIS_HOST ?? "127.0.0.1",
      port: Number(process.env.REDIS_PORT ?? 55381),
      password: process.env.REDIS_PASSWORD,
      lazyConnect: true,
      connectTimeout: 1_000,
      maxRetriesPerRequest: 1,
    });
    try {
      await redis.connect();
      let cursor = "0";
      const keys: string[] = [];
      do {
        const [next, batch] = await redis.scan(cursor, "MATCH", "auth:login:*", "COUNT", 100);
        keys.push(...batch);
        cursor = next;
      } while (cursor !== "0");
      if (keys.length) await redis.del(...keys);
    } finally {
      redis.disconnect();
    }
    await use();
  }, { auto: true }],
});
export { expect };
