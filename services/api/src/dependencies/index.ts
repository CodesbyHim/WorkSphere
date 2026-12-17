import { Redis } from "ioredis";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.js";
import type { ApiEnvironment } from "../config/env.js";
import { analyticsReady } from "./analytics.js";
import { createPostgresPool } from "./postgres.js";
import { createRedisLifecycle } from "./redis.js";
import { operationalLog } from "../observability.js";

export interface DependencyChecks {
  postgres(): Promise<boolean>;
  redis(): Promise<boolean>;
  analytics(requestId: string): Promise<boolean>;
}

export function createDependencies(config: ApiEnvironment) {
  const pool = createPostgresPool(config);
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
  const redis = new Redis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    password: config.REDIS_PASSWORD,
    lazyConnect: true,
    connectTimeout: 750,
    commandTimeout: 750,
    socketTimeout: 1_000,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  redis.on("error", () => operationalLog("dependency.unavailable","warn",{component:"redis",dependency:"redis",outcome:"failure",errorCode:"REDIS_UNAVAILABLE"}));
  const redisLifecycle = createRedisLifecycle(redis);

  const checks: DependencyChecks = {
    async postgres() {
      const result = await pool.query<{ ok: number }>("SELECT 1 AS ok");
      return result.rows[0]?.ok === 1;
    },
    async redis() {
      await redisLifecycle.ensureReady();
      return await redis.ping() === "PONG";
    },
    analytics: (requestId) => analyticsReady(config.ANALYTICS_BASE_URL, requestId),
  };

  let closing: Promise<void> | undefined;
  async function closeConnections() {
    redisLifecycle.close();
    try {
      await prisma.$disconnect();
    } finally {
      await pool.end();
    }
  }
  return {
    checks,
    pool,
    prisma,
    redis,
    ensureRedisReady: redisLifecycle.ensureReady,
    close: () => closing ??= closeConnections(),
  };
}
