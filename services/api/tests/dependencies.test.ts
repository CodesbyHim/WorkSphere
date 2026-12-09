import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { parseEnvironment } from "../src/config/env.js";
import { analyticsReady } from "../src/dependencies/analytics.js";
import { createDependencies } from "../src/dependencies/index.js";
import { createRedisLifecycle } from "../src/dependencies/redis.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shares a Redis handshake and retries a later request after failure", async () => {
  let state = "wait";
  let rejectFirst!: (reason: Error) => void;
  const first = new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
  const connect = vi.fn()
    .mockImplementationOnce(() => { state = "connecting"; return first; })
    .mockImplementationOnce(async () => { state = "ready"; });
  const disconnect = vi.fn();
  const redis = { get status() { return state; }, connect, disconnect } as unknown as Redis;
  const lifecycle = createRedisLifecycle(redis);
  const a = lifecycle.ensureReady();
  const b = lifecycle.ensureReady();
  expect(connect).toHaveBeenCalledTimes(1);
  state = "end";
  rejectFirst(new Error("synthetic outage"));
  await expect(a).rejects.toThrow("synthetic outage");
  await expect(b).rejects.toThrow("synthetic outage");
  await lifecycle.ensureReady();
  expect(connect).toHaveBeenCalledTimes(2);
  lifecycle.close();
  expect(disconnect).toHaveBeenCalledOnce();
  await expect(lifecycle.ensureReady()).rejects.toThrow("closed");
});

it("requests analytics readiness with a deadline and the caller's request ID", async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ status: "ready" }));
  vi.stubGlobal("fetch", fetch);
  expect(await analyticsReady("http://analytics:8000", "test-id")).toBe(true);
  expect(fetch).toHaveBeenCalledWith(new URL("http://analytics:8000/ready"), {
    headers: { "X-Request-Id": "test-id" }, redirect: "error", signal: expect.any(AbortSignal),
  });
});

it.each([Response.json({ status: "ok" }), Response.json({ status: "ready" }, { status: 503 })])(
  "rejects an unexpected analytics response", async (response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    expect(await analyticsReady("http://analytics:8000", "test-id")).toBe(false);
  },
);

it("closes the owned PostgreSQL pool and Redis connection", async () => {
  const result = parseEnvironment({ POSTGRES_PASSWORD: "test-only", REDIS_PASSWORD: "test-only", AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000" });
  if (!result.success) throw new Error("Invalid test configuration");
  const end = vi.spyOn(Pool.prototype, "end");
  const disconnect = vi.spyOn(Redis.prototype, "disconnect");
  const dependencies = createDependencies(result.data);
  const disconnectPrisma = vi.spyOn(dependencies.prisma, "$disconnect");
  await Promise.all([dependencies.close(), dependencies.close()]);
  expect(disconnectPrisma).toHaveBeenCalledOnce();
  expect(disconnectPrisma.mock.invocationCallOrder[0]).toBeLessThan(end.mock.invocationCallOrder[0]);
  expect(end).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
});

it("still ends the external pool once when Prisma disconnect fails", async () => {
  const result = parseEnvironment({ POSTGRES_PASSWORD: "test-only", REDIS_PASSWORD: "test-only", AUTH_JWT_SECRET: Buffer.alloc(32, 7).toString("base64url"), AUTH_TRUSTED_ORIGIN: "http://localhost:3000" });
  if (!result.success) throw new Error("Invalid test configuration");
  const dependencies = createDependencies(result.data);
  vi.spyOn(dependencies.prisma, "$disconnect").mockRejectedValue(new Error("simulated disconnect failure"));
  const end = vi.spyOn(Pool.prototype, "end");
  await expect(dependencies.close()).rejects.toThrow("simulated disconnect failure");
  await expect(dependencies.close()).rejects.toThrow("simulated disconnect failure");
  expect(end).toHaveBeenCalledOnce();
});
