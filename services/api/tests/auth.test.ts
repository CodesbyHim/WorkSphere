import { randomUUID } from "node:crypto";
import request from "supertest";
import { SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import { createTokenService, opaqueToken } from "../src/identity/tokens.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const secret = Buffer.alloc(32, 7).toString("base64url");
const configResult = parseEnvironment({ POSTGRES_PASSWORD: "synthetic", REDIS_PASSWORD: "synthetic",
  AUTH_JWT_SECRET: secret, AUTH_TRUSTED_ORIGIN: "http://localhost:3000" });
if (!configResult.success) throw new Error("Invalid fixture configuration");
const identity = { id: randomUUID(), normalizedEmail: "user@example.test", displayName: "Synthetic", platformAdmin: false };
const sessionId = randomUUID();
const issued = { identity, sessionId, accessToken: "access-fixture", refreshToken: "refresh-fixture",
  expiresAt: new Date(Date.now() + 86_400_000) };
const healthy = { postgres: async () => true, redis: async () => true, analytics: async () => true };
function fixture() {
  const sessions = { login: vi.fn().mockResolvedValue(issued), refresh: vi.fn().mockResolvedValue(issued),
    authenticate: vi.fn().mockResolvedValue({ identity, sessionId }), logout: vi.fn().mockResolvedValue(undefined) };
  const redis = { eval: vi.fn().mockResolvedValue(1) };
  const ensureRedisReady = vi.fn().mockResolvedValue(undefined);
  const app = createApp(healthy, () => true, { sessions, redis, ensureRedisReady,
    config: configResult.data } as unknown as AuthDependencies);
  return { app, sessions, redis, ensureRedisReady };
}
const origin = "http://localhost:3000";

it("defaults manual setup off and rejects enabling it without an explicit development or test environment", async () => {
  const values = { POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture", AUTH_JWT_SECRET: secret, AUTH_TRUSTED_ORIGIN: origin };
  for (const NODE_ENV of [undefined, "production"]) {
    expect(parseEnvironment({ ...values, NODE_ENV, AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" }).success).toBe(false);
  }
  for (const NODE_ENV of ["development", "test"]) {
    expect(parseEnvironment({ ...values, NODE_ENV, AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" }).success).toBe(true);
  }
  for (const config of [configResult.data, {
    ...configResult.data, NODE_ENV: "production", AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true",
  }]) {
    const app = createApp(healthy, () => true, { config, prisma: {}, sessions: {} } as unknown as AuthDependencies);
    await request(app).get("/api/v1/auth/invitations/capabilities").expect(200, { manualProvisioning: false });
    await request(app).post("/api/v1/auth/invitations/provision").set("Origin", origin).send({}).expect(404);
  }
  const { app } = fixture();
  await request(app).post("/api/v1/auth/register").set("Origin", origin).send({}).expect(404);
});

it("rejects request overrides, wrong origins and unavailable Redis before looking up an invitation", async () => {
  const config = { ...configResult.data, NODE_ENV: "test", AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" };
  const findUnique = vi.fn();
  const evalLimit = vi.fn().mockResolvedValue(1);
  const app = createApp(healthy, () => true, { sessions: {}, config, prisma: { invitation: { findUnique } },
    redis: { eval: evalLimit }, ensureRedisReady: async () => undefined } as unknown as AuthDependencies);
  const path = "/api/v1/auth/invitations/provision";
  const payload = { token: opaqueToken(), displayName: "Synthetic", password: "synthetic-provisioning-password" };
  const submit = (body: object, requestOrigin = origin) => request(app).post(path).set("Origin", requestOrigin).send(body);
  await submit(payload, "http://untrusted.example").expect(403);
  for (const override of [{ email: "other@example.test" }, { role: "owner" }, { organizationId: randomUUID() },
    { password: "short" }, { password: "x".repeat(257) }, { displayName: " " }, { token: "malformed" }]) {
    const response = await submit({ ...payload, ...override }).expect(400).expect("Referrer-Policy", "no-referrer");
    expect(response.text.includes(payload.password) || response.text.includes(payload.token)).toBe(false);
  }
  evalLimit.mockRejectedValueOnce(new Error("local Redis diagnostic"));
  const response = await submit(payload).expect(503).expect("Cache-Control", "no-store");
  expect(response.body.error.code).toBe("AUTH_UNAVAILABLE");
  expect(findUnique).not.toHaveBeenCalled();
});

it("issues only safe identity JSON and scoped HttpOnly cookies on login", async () => {
  const { app } = fixture();
  const response = await request(app).post("/api/v1/auth/login").set("Origin", origin)
    .send({ email: "user@example.test", password: "synthetic-secret-15" }).expect(200);
  expect(response.body).toEqual({ user: identity });
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(String(response.headers["set-cookie"])).toContain("HttpOnly");
  expect(response.headers["set-cookie"]).toEqual(expect.arrayContaining([expect.stringContaining("ws_refresh=refresh-fixture; Path=/api/v1/auth;")]));
  expect(JSON.stringify(response.body)).not.toMatch(/refresh-fixture|access-fixture|password/);
});

it("returns generic login errors and rejects login CSRF", async () => {
  const { app, sessions } = fixture();
  sessions.login.mockRejectedValue(new AuthenticationError());
  const failed = await request(app).post("/api/v1/auth/login").set("Origin", origin)
    .send({ email: "unknown@example.test", password: "synthetic-secret-15" }).expect(401);
  expect(failed.body.error).toMatchObject({ code: "AUTHENTICATION_FAILED", message: "Authentication failed." });
  await request(app).post("/api/v1/auth/login").set("Origin", "http://evil.example")
    .send({ email: "user@example.test", password: "synthetic-secret-15" }).expect(403);
  expect(sessions.login).toHaveBeenCalledTimes(1);
});

it("handles exact-origin credentialed business preflights before authentication", async () => {
  const path = `/api/v1/organizations/${randomUUID()}/projects/${randomUUID()}/tasks/${randomUUID()}`;
  const sessions = { authenticate: vi.fn() };
  const app = createApp(healthy, () => true,
    { sessions, config: configResult.data, prisma: {} } as unknown as AuthDependencies);
  const preflight = (requestOrigin: string, headers: string) => request(app).options(path)
    .set("Origin", requestOrigin).set("Access-Control-Request-Method", "PATCH")
    .set("Access-Control-Request-Headers", headers);
  await preflight(origin, "content-type,x-csrf-token").expect(204)
    .expect("Access-Control-Allow-Origin", origin).expect("Access-Control-Allow-Credentials", "true");
  for (const rejected of [
    await preflight("http://untrusted.example", "content-type").expect(403),
    await preflight(origin, "x-unknown-header").expect(403),
  ]) expect(rejected.headers["access-control-allow-origin"]).toBeUndefined();
  await request(app).get(path).set("Origin", origin).expect(401).expect("Access-Control-Allow-Origin", origin);
  expect(sessions.authenticate).not.toHaveBeenCalled();
  sessions.authenticate.mockResolvedValue({ identity, sessionId });
  await request(app).patch(path).set("Origin", origin).set("Cookie", "ws_access=fixture").send({ status: "DONE" })
    .expect(403).expect("Access-Control-Allow-Origin", origin);
});

it("fails closed on Redis outage and limits accounts without exposing lookup results", async () => {
  const { app, sessions, redis } = fixture();
  redis.eval.mockRejectedValueOnce(new Error("private redis diagnostic"));
  const unavailable = await request(app).post("/api/v1/auth/login").set("Origin", origin)
    .send({ email: "user@example.test", password: "synthetic-secret-15" }).expect(503);
  expect(JSON.stringify(unavailable.body)).not.toContain("private redis diagnostic");
  redis.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(11);
  const limited = await request(app).post("/api/v1/auth/login").set("Origin", origin)
    .send({ email: "unknown@example.test", password: "synthetic-secret-15" }).expect(429);
  expect(limited.headers["retry-after"]).toBe("60");
  expect(sessions.login).not.toHaveBeenCalled();
});

it("connects Redis for the first login and recovers without a readiness probe", async () => {
  const { app, sessions, redis, ensureRedisReady } = fixture();
  ensureRedisReady.mockRejectedValueOnce(new Error("private connection detail"));
  const login = () => request(app).post("/api/v1/auth/login").set("Origin", origin)
    .send({ email: "user@example.test", password: "synthetic-secret-15" });
  const first = await login().expect(503);
  expect(first.body.error.code).toBe("AUTH_UNAVAILABLE");
  expect(JSON.stringify(first.body)).not.toContain("private connection detail");
  expect(redis.eval).not.toHaveBeenCalled();
  await login().expect(200);
  expect(ensureRedisReady).toHaveBeenCalledTimes(3);
  expect(sessions.login).toHaveBeenCalledOnce();
});

it("requires CSRF proof for logout and clears matching cookie paths", async () => {
  const { app, sessions } = fixture();
  const denied = await request(app).post("/api/v1/auth/logout").set("Origin", origin)
    .set("Cookie", "ws_access=access-fixture").send({}).expect(403);
  expect(denied.body.error.code).toBe("REQUEST_REJECTED");
  const { createHmac } = await import("node:crypto");
  const csrf = createHmac("sha256", Buffer.from(secret, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  const response = await request(app).post("/api/v1/auth/logout").set("Origin", origin)
    .set("X-CSRF-Token", csrf).set("Cookie", [`ws_access=access-fixture`, `ws_csrf=${csrf}`]).send({}).expect(204);
  expect(sessions.logout).toHaveBeenCalledOnce();
  expect(String(response.headers["set-cookie"])).toContain("Path=/api/v1/auth/refresh");
  expect(String(response.headers["set-cookie"])).toContain("Path=/api");
});

it("rejects invalid authentication and returns safe /me data", async () => {
  const { app, sessions } = fixture();
  await request(app).get("/api/v1/auth/me").expect(401);
  const response = await request(app).get("/api/v1/auth/me").set("Cookie", "ws_access=access-fixture").expect(200);
  expect(response.body).toEqual({ user: identity });
  sessions.authenticate.mockRejectedValue(new AuthenticationError());
  await request(app).get("/api/v1/auth/me").set("Cookie", "ws_access=access-fixture").expect(401);
});

it("bounds refresh attempts and never returns credentials in JSON", async () => {
  const { app, sessions, redis } = fixture();
  sessions.refresh.mockRejectedValueOnce(new AuthenticationError());
  const denied = await request(app).post("/api/v1/auth/refresh").set("Origin", origin)
    .set("Cookie", "ws_refresh=refresh-fixture").send({}).expect(401);
  expect(denied.body.error.code).toBe("AUTHENTICATION_FAILED");
  expect(sessions.refresh).toHaveBeenCalledWith("refresh-fixture", expect.any(String), "", "");
  sessions.refresh.mockRejectedValueOnce(new AuthenticationError());
  const failed = await request(app).post("/api/v1/auth/refresh").set("Origin", origin)
    .set("Cookie", ["ws_refresh=refresh-fixture", "ws_csrf=bad"])
    .set("X-CSRF-Token", "bad").send({}).expect(401);
  expect(JSON.stringify(failed.body)).not.toContain("refresh-fixture");
  redis.eval.mockResolvedValueOnce(61);
  await request(app).post("/api/v1/auth/refresh").set("Origin", origin).send({}).expect(429);
});

it("verifies signature, algorithm, issuer, audience and expiry", async () => {
  const service = createTokenService(secret);
  const valid = await service.issue(identity.id, sessionId, new Date(Date.now() + 86_400_000));
  expect(await service.verify(valid)).toEqual({ userId: identity.id, sessionId });
  await expect(createTokenService(Buffer.alloc(32, 8).toString("base64url")).verify(valid)).rejects.toThrow();
  const key = Buffer.from(secret, "base64url");
  for (const change of [
    { alg: "HS384", iss: "worksphere-api", aud: "worksphere-web", exp: 60 },
    { alg: "HS256", iss: "other", aud: "worksphere-web", exp: 60 },
    { alg: "HS256", iss: "worksphere-api", aud: "other", exp: 60 },
    { alg: "HS256", iss: "worksphere-api", aud: "worksphere-web", exp: -60 },
  ]) {
    const jwt = await new SignJWT({ sid: sessionId }).setProtectedHeader({ alg: change.alg })
      .setSubject(identity.id).setIssuer(change.iss).setAudience(change.aud).setJti(randomUUID())
      .setIssuedAt().setExpirationTime(`${change.exp}s`).sign(key);
    await expect(service.verify(jwt)).rejects.toThrow();
  }
  const overlong = await new SignJWT({ sid: sessionId }).setProtectedHeader({ alg: "HS256" })
    .setSubject(identity.id).setIssuer("worksphere-api").setAudience("worksphere-web")
    .setJti(randomUUID()).setIssuedAt().setExpirationTime("1h").sign(key);
  await expect(service.verify(overlong)).rejects.toThrow();
});
