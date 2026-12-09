import { randomUUID, createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { localDatabase } from "../prisma/targets.js";
import { hashPassword } from "../src/identity/password.js";
import { createSessionService } from "../src/identity/sessions.js";
import { tokenDigest } from "../src/identity/tokens.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 5 }) });
const secret = Buffer.alloc(32, 7).toString("base64url");
const sessions = createSessionService(prisma, secret);
const email = `${randomUUID()}@example.test`;
const password = "synthetic-password-15";
let userId: string;
const csrf = (sessionId: string) => createHmac("sha256", Buffer.from(secret, "base64url"))
  .update(`csrf:${sessionId}`).digest("base64url");
const refresh = (token: string, sessionId: string) => sessions.refresh(token, "auth-integration", csrf(sessionId), csrf(sessionId));

beforeAll(async () => {
  const [{ name }] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(name).toBe("worksphere_test");
  const user = await prisma.user.create({ data: { normalizedEmail: email, displayName: "Synthetic",
    passwordHash: await hashPassword(password) } });
  userId = user.id;
});
afterAll(async () => { await prisma.$disconnect(); });

it("creates a session, rotates once, and preserves its absolute expiration", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  expect(first.identity.id).toBe(userId);
  const root = await prisma.refreshToken.findUniqueOrThrow({ where: { digest: tokenDigest(first.refreshToken) } });
  expect(Buffer.from(root.digest)).toEqual(tokenDigest(first.refreshToken));
  const second = await refresh(first.refreshToken, first.sessionId);
  expect(second.expiresAt).toEqual(first.expiresAt);
  expect(second.refreshToken).not.toBe(first.refreshToken);
  expect((await prisma.refreshToken.findUniqueOrThrow({ where: { id: root.id } })).usedAt).not.toBeNull();
  expect(await sessions.authenticate(second.accessToken)).toMatchObject({ sessionId: first.sessionId });
});

it("commits reuse revocation and invalidates even an unexpired access token", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  const second = await refresh(first.refreshToken, first.sessionId);
  await expect(refresh(first.refreshToken, first.sessionId)).rejects.toThrow("Invalid credentials.");
  const session = await prisma.authSession.findUniqueOrThrow({ where: { id: first.sessionId } });
  expect(session.revokeReason).toBe("refresh_reuse");
  expect(await prisma.refreshToken.count({ where: { sessionId: first.sessionId, usedAt: null } })).toBe(0);
  await expect(sessions.authenticate(second.accessToken)).rejects.toThrow("Invalid credentials.");
});

it("serializes concurrent rotation in PostgreSQL and leaves no valid branch", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  const outcomes = await Promise.allSettled([refresh(first.refreshToken, first.sessionId), refresh(first.refreshToken, first.sessionId)]);
  expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
  expect((await prisma.authSession.findUniqueOrThrow({ where: { id: first.sessionId } })).revokeReason).toBe("refresh_reuse");
  expect(await prisma.refreshToken.count({ where: { sessionId: first.sessionId, usedAt: null } })).toBe(0);
});

it("rejects expired refresh credentials and absolute sessions", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  const root = await prisma.refreshToken.findUniqueOrThrow({ where: { digest: tokenDigest(first.refreshToken) } });
  await prisma.refreshToken.update({ where: { id: root.id }, data: {
    issuedAt: new Date(Date.now() - 100_000), expiresAt: new Date(Date.now() - 10_000) } });
  await expect(refresh(first.refreshToken, first.sessionId)).rejects.toThrow("Invalid credentials.");
  const another = await sessions.login(email, password, "auth-integration");
  await prisma.authSession.update({ where: { id: another.sessionId }, data: {
    createdAt: new Date(Date.now() - 100_000), expiresAt: new Date(Date.now() - 10_000) } });
  await expect(refresh(another.refreshToken, another.sessionId)).rejects.toThrow("Invalid credentials.");
  await expect(sessions.authenticate(another.accessToken)).rejects.toThrow("Invalid credentials.");
});

it("rolls back session creation when audit insertion fails", async () => {
  const before = await prisma.authSession.count({ where: { userId } });
  await expect(sessions.login(email, password, "")).rejects.toThrow();
  expect(await prisma.authSession.count({ where: { userId } })).toBe(before);
});

it("revokes logout atomically", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  await sessions.logout(first.sessionId, userId, "auth-integration");
  expect((await prisma.authSession.findUniqueOrThrow({ where: { id: first.sessionId } })).revokeReason).toBe("logout");
  await expect(sessions.authenticate(first.accessToken)).rejects.toThrow("Invalid credentials.");
});

it("logs out through a browser cookie jar after access expiry without rotating refresh", async () => {
  const origin = "http://localhost:3000";
  const config = parseEnvironment({ AUTH_TRUSTED_ORIGIN: origin, AUTH_JWT_SECRET: secret,
    POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture" });
  if (!config.success) throw new Error("Invalid test configuration.");
  const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true },
    () => true, { sessions, redis: { eval: async () => 1 } as unknown as AuthDependencies["redis"],
      ensureRedisReady: async () => {}, config: config.data });
  const browser = request.agent(app);
  const login = await browser.post("/api/v1/auth/login").set("Origin", origin).send({ email, password }).expect(200);
  const cookies = login.headers["set-cookie"];
  if (!Array.isArray(cookies)) throw new Error("Expected login cookies.");
  const refreshCookie = cookies.find((value: string) => value.startsWith("ws_refresh=") && !value.startsWith("ws_refresh=;"))!;
  const csrfCookie = cookies.find((value: string) => value.startsWith("ws_csrf="))!.split(";")[0];
  const oldCookie = refreshCookie.split(";")[0];
  const proof = csrfCookie.slice("ws_csrf=".length);
  const stored = await prisma.refreshToken.findUniqueOrThrow({ where: { digest: tokenDigest(oldCookie.slice("ws_refresh=".length)) } });
  const other = await sessions.login(email, password, "other-session");

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await browser.get("/api/v1/auth/me").expect(401);
    await browser.post("/api/v1/auth/logout").set("Origin", "http://untrusted.example").set("X-CSRF-Token", proof).send({}).expect(403);
    await browser.post("/api/v1/auth/logout").set("Origin", origin).set("X-CSRF-Token", csrf(other.sessionId)).send({}).expect(401);
    const logout = await browser.post("/api/v1/auth/logout").set("Origin", origin).set("X-CSRF-Token", proof).send({}).expect(204);
    expect(logout.headers["set-cookie"]).toEqual(expect.arrayContaining([
      expect.stringContaining("ws_refresh=; Path=/api/v1/auth;"), expect.stringContaining("ws_access=; Path=/api;"),
      expect.stringContaining("ws_csrf=; Path=/;"),
    ]));
    await browser.post("/api/v1/auth/refresh").set("Origin", origin).set("X-CSRF-Token", proof).send({}).expect(401);
    await request(app).post("/api/v1/auth/refresh").set("Origin", origin).set("X-CSRF-Token", proof)
      .set("Cookie", [oldCookie, csrfCookie]).send({}).expect(401);
  } finally {
    vi.useRealTimers();
  }
  expect(await prisma.authSession.findUniqueOrThrow({ where: { id: stored.sessionId } })).toMatchObject({ revokeReason: "logout" });
  expect(await prisma.authSession.findUniqueOrThrow({ where: { id: other.sessionId } })).toMatchObject({ revokedAt: null });
  const tokens = await prisma.refreshToken.findMany({ where: { sessionId: stored.sessionId } });
  expect(tokens).toHaveLength(1);
  expect(tokens[0].usedAt).toBeInstanceOf(Date);
  const otherProof = csrf(other.sessionId);
  await request(app).post("/api/v1/auth/refresh/logout").set("Origin", origin).set("X-CSRF-Token", otherProof)
    .set("Cookie", [`ws_refresh=${other.refreshToken}`, `ws_csrf=${otherProof}`]).send({}).expect(204);
  await expect(refresh(other.refreshToken, other.sessionId)).rejects.toThrow("Invalid credentials.");
});

it("rejects missing sessions, disabled accounts and invalid refresh CSRF", async () => {
  const absent = await sessions.tokens.issue(userId, randomUUID(), new Date(Date.now() + 60_000));
  await expect(sessions.authenticate(absent)).rejects.toThrow("Invalid credentials.");
  const first = await sessions.login(email, password, "auth-integration");
  await expect(sessions.refresh(first.refreshToken, "auth-integration", "bad", "bad"))
    .rejects.toThrow("Invalid credentials.");
  expect(await prisma.refreshToken.count({ where: { sessionId: first.sessionId, usedAt: null } })).toBe(1);
  try {
    await prisma.user.update({ where: { id: userId }, data: { disabledAt: new Date() } });
    await expect(sessions.authenticate(first.accessToken)).rejects.toThrow("Invalid credentials.");
    await expect(refresh(first.refreshToken, first.sessionId)).rejects.toThrow("Invalid credentials.");
  } finally {
    await prisma.user.update({ where: { id: userId }, data: { disabledAt: null } });
  }
});
