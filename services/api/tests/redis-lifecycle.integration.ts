import { randomUUID } from "node:crypto";
import request from "supertest";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { createDependencies } from "../src/dependencies/index.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const port = Number(process.env.TEST_REDIS_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.env.TEST_REDIS_PASSWORD) {
  throw new Error("Set an isolated local TEST_REDIS_PORT and TEST_REDIS_PASSWORD.");
}
const parsed = parseEnvironment({
  POSTGRES_PASSWORD: "synthetic-only", REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port),
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD,
  AUTH_JWT_SECRET: Buffer.alloc(32, 9).toString("base64url"),
  AUTH_TRUSTED_ORIGIN: "http://127.0.0.1:3000", NODE_ENV: "test",
});
if (!parsed.success) throw new Error("Invalid isolated Redis test configuration.");

function loginApp(deps: ReturnType<typeof createDependencies>) {
  const sessions = { login: async () => { throw new AuthenticationError(); } };
  return createApp(deps.checks, () => true, {
    sessions, redis: deps.redis, ensureRedisReady: deps.ensureRedisReady,
    config: parsed.data,
  } as unknown as AuthDependencies);
}

it("authenticates Redis on the first login, shares connection, and reconnects without readiness", async () => {
  const deps = createDependencies(parsed.data);
  try {
    const requestLogin = () => request(loginApp(deps)).post("/api/v1/auth/login")
      .set("Origin", "http://127.0.0.1:3000")
      .send({ email: `${randomUUID()}@example.test`, password: "synthetic-password-15" });
    await Promise.all(Array.from({ length: 8 }, () => deps.ensureRedisReady()));
    await requestLogin().expect(401);
    const ended = new Promise<void>((resolve) => { deps.redis.once("end", () => resolve()); });
    deps.redis.disconnect();
    await ended;
    await requestLogin().expect(401);
    expect(await deps.checks.redis()).toBe(true);
  } finally {
    await deps.close();
  }
});

it("fails closed when isolated Redis is unavailable", async () => {
  const unavailable = parseEnvironment({ ...parsed.data, API_PORT: String(parsed.data.API_PORT),
    POSTGRES_PORT: String(parsed.data.POSTGRES_PORT), REDIS_PORT: String(port + 1) });
  if (!unavailable.success) throw new Error("Invalid test configuration.");
  const deps = createDependencies(unavailable.data);
  try {
    const response = await request(loginApp(deps)).post("/api/v1/auth/login")
      .set("Origin", "http://127.0.0.1:3000")
      .send({ email: "unavailable@example.test", password: "synthetic-password-15" }).expect(503);
    expect(response.body.error.code).toBe("AUTH_UNAVAILABLE");
  } finally {
    await deps.close();
  }
});
