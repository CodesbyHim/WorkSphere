import { expect, test as playwrightTest } from "@playwright/test";
import { Redis } from "ioredis";

export const test = playwrightTest.extend<{ resetRateLimitFixtures: void }>({
  resetRateLimitFixtures: [async ({}, use) => {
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
      const keys: string[] = [];
      // Independent journeys share synthetic users and the proxy IP. Start each
      // with its own login/stream handshake budget; limits still apply within it.
      for (const pattern of ["auth:login:*", "auth:sse:*"]) {
        let cursor = "0";
        do {
          const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
          keys.push(...batch);
          cursor = next;
        } while (cursor !== "0");
      }
      if (keys.length) await redis.del(...keys);
    } finally {
      redis.disconnect();
    }
    await use();
  }, { auto: true }],
});
export { expect };
