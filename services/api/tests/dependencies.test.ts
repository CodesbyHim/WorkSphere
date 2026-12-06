import { Redis } from "ioredis";
import { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { parseEnvironment } from "../src/config/env.js";
import { analyticsReady } from "../src/dependencies/analytics.js";
import { createDependencies } from "../src/dependencies/index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
  const result = parseEnvironment({ POSTGRES_PASSWORD: "test-only", REDIS_PASSWORD: "test-only" });
  if (!result.success) throw new Error("Invalid test configuration");
  const end = vi.spyOn(Pool.prototype, "end");
  const disconnect = vi.spyOn(Redis.prototype, "disconnect");
  await createDependencies(result.data).close();
  expect(end).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
});
