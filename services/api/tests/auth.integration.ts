import { randomUUID, createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { localDatabase } from "../prisma/targets.js";
import { AuthenticationError } from "../src/identity/credentials.js";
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

async function expectBlockedBy(tx: Prisma.TransactionClient, blocker: number) {
  await expect.poll(async () => {
    const [{ waiting }] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
      SELECT 1 FROM pg_locks WHERE NOT granted AND ${blocker}::integer = ANY(pg_blocking_pids(pid))
    ) AS waiting`;
    return waiting;
  }, { timeout: 3000 }).toBe(true);
}

beforeAll(async () => {
  const [{ name }] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(name).toBe("worksphere_test");
  const user = await prisma.user.create({ data: { normalizedEmail: email, displayName: "Synthetic",
    passwordHash: await hashPassword(password) } });
  userId = user.id;
});
afterAll(async () => { await prisma.$disconnect(); });

it.runIf(process.env.TEST_IDENTITY_UPGRADE === "1")("preserves legacy credentials, membership and refresh sessions on upgrade", async () => {
  const legacyPassword = "synthetic-upgrade-password";
  const activeId = "00000000-0000-4000-8000-000000000901";
  const legacySession = "00000000-0000-4000-8000-000000000920";
  const accounts = await prisma.user.findMany({ where: { id: { in: [activeId, "00000000-0000-4000-8000-000000000902",
    "00000000-0000-4000-8000-000000000903"] } }, orderBy: { id: "asc" }, include: { memberships: true } });
  expect(accounts).toHaveLength(3);
  for (const account of accounts) {
    expect(account).toMatchObject({ identityOrigin: "legacy", emailRecoveryPolicy: "review_required",
      emailVerifiedAt: null, emailVerificationMethod: null, credentialVersion: 0, credentialChangedAt: null });
  }
  expect(accounts[0].memberships).toMatchObject([{ id: "00000000-0000-4000-8000-000000000911", role: "manager", removedAt: null }]);
  expect(accounts[1]).toMatchObject({ disabledAt: expect.any(Date), memberships: [{ role: "owner", removedAt: null }] });
  expect(accounts[2]).toMatchObject({ platformAdmin: true, memberships: [] });
  expect(await prisma.invitation.count({ where: { normalizedEmail: accounts[0].normalizedEmail, state: "accepted", verificationMode: "email" } })).toBe(1);
  expect(await prisma.auditEvent.count({ where: { actorUserId: activeId, action: "user.created", requestId: "identity-upgrade-fixture" } })).toBe(1);
  const restored = await refresh(Buffer.alloc(32, 51).toString("base64url"), legacySession);
  await expect(sessions.authenticate(restored.accessToken)).resolves.toMatchObject({ identity: { id: activeId }, sessionId: legacySession });
  await expect(sessions.login(" UPGRADE-ACTIVE@example.test ", legacyPassword, "upgrade-login"))
    .resolves.toMatchObject({ identity: { id: activeId } });
  await expect(sessions.login(accounts[1].normalizedEmail, legacyPassword, "upgrade-disabled")).rejects.toThrow(AuthenticationError);
  await expect(sessions.login(accounts[2].normalizedEmail, legacyPassword, "upgrade-admin"))
    .resolves.toMatchObject({ identity: { platformAdmin: true } });
});

it("creates a session, rotates once, and preserves its absolute expiration", async () => {
  const first = await sessions.login(email, password, "auth-integration");
  expect(first.identity).toEqual({ id: userId, normalizedEmail: email, displayName: "Synthetic", platformAdmin: false });
  const root = await prisma.refreshToken.findUniqueOrThrow({ where: { digest: tokenDigest(first.refreshToken) } });
  expect(Buffer.from(root.digest)).toEqual(tokenDigest(first.refreshToken));
  const second = await refresh(first.refreshToken, first.sessionId);
  expect(second.expiresAt).toEqual(first.expiresAt);
  expect(second.refreshToken).not.toBe(first.refreshToken);
  expect((await prisma.refreshToken.findUniqueOrThrow({ where: { id: root.id } })).usedAt).not.toBeNull();
  expect(await sessions.authenticate(second.accessToken)).toMatchObject({ sessionId: first.sessionId });
});

it.each(["credential version", "disabled state"])("rejects login when the verified snapshot loses to a %s write", async change => {
  const requestId = `stale-login-${change}`;
  const before = await prisma.authSession.count({ where: { userId } });
  let result: Promise<unknown> | undefined;
  try {
    await prisma.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.user.update({ where: { id: userId }, data: change === "credential version"
        ? { credentialVersion: { increment: 1 } } : { disabledAt: new Date() } });
      result = sessions.login(email, password, requestId).catch(error => error);
      await expectBlockedBy(tx, pid);
    });
    expect(await result).toBeInstanceOf(AuthenticationError);
    expect(await prisma.authSession.count({ where: { userId } })).toBe(before);
    expect(await prisma.auditEvent.count({ where: { requestId } })).toBe(0);
    if (change === "disabled state") await expect(sessions.login(email, password, requestId)).rejects.toThrow(AuthenticationError);
  } finally {
    await result;
    if (change === "disabled state") await prisma.user.update({ where: { id: userId }, data: { disabledAt: null } });
  }
});

it("lets a credential writer revoke the session when login commits first", async () => {
  const requestId = "login-before-credential-write";
  let mutation: Promise<number> | undefined;
  const observed = prisma.$extends({ query: { auditEvent: {
    async create({ args, query }) {
      const event = await query(args);
      if (args.data.requestId !== requestId) return event;
      mutation = prisma.$transaction(async tx => {
        await tx.$executeRaw`UPDATE users /* auth_test_credential_write */
          SET credential_version=credential_version+1, credential_changed_at=clock_timestamp() WHERE id=${userId}::uuid`;
        await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=GREATEST(clock_timestamp(),created_at),
          revoke_reason='test_credential_change' WHERE user_id=${userId}::uuid AND revoked_at IS NULL`;
        return tx.$executeRaw`UPDATE refresh_tokens SET used_at=GREATEST(clock_timestamp(),issued_at)
          WHERE used_at IS NULL AND session_id IN (SELECT id FROM auth_sessions WHERE user_id=${userId}::uuid)`;
      });
      // The audit insert runs inside login's transaction. Wait for PostgreSQL to observe the writer blocked there.
      await expect.poll(async () => {
        const [{ waiting }] = await prisma.$queryRaw<{ waiting: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE query LIKE ${"%auth_test_credential_write%"}
          AND cardinality(pg_blocking_pids(pid)) > 0
        ) AS waiting`;
        return waiting;
      }).toBe(true);
      return event;
    },
  } } });
  const first = await createSessionService(observed as unknown as PrismaClient, secret).login(email, password, requestId);
  expect(await mutation).toBeGreaterThan(0);
  expect(await prisma.authSession.findUniqueOrThrow({ where: { id: first.sessionId } })).toMatchObject({ revokeReason: "test_credential_change" });
  expect(await prisma.auditEvent.count({ where: { requestId, action: "session.created" } })).toBe(1);
  await expect(sessions.authenticate(first.accessToken)).rejects.toThrow(AuthenticationError);
  await expect(refresh(first.refreshToken, first.sessionId)).rejects.toThrow(AuthenticationError);
});

it.each(["refresh", "logout", "refresh logout"])("locks the user before the session during %s", async operation => {
  const first = await sessions.login(email, password, "session-lock-order");
  const proof = csrf(first.sessionId);
  let result: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.user.update({ where: { id: userId }, data: { credentialVersion: { increment: 1 } } });
    const write = operation === "refresh" ? refresh(first.refreshToken, first.sessionId)
      : operation === "logout" ? sessions.logout(first.sessionId, userId, "session-lock-order")
      : sessions.logoutWithRefresh(first.refreshToken, "session-lock-order", proof, proof);
    result = write.catch(error => error);
    await expectBlockedBy(tx, pid);
    await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${first.sessionId}::uuid FOR UPDATE NOWAIT`;
  });
  if (operation === "refresh") expect(await result).toMatchObject({ sessionId: first.sessionId });
  else {
    expect(await result).toBeUndefined();
    await expect(sessions.authenticate(first.accessToken)).rejects.toThrow(AuthenticationError);
  }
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

it("rolls back session revocation and token consumption when logout or reuse audit fails", async () => {
  const first = await sessions.login(email, password, "revocation-rollback");
  await expect(sessions.logout(first.sessionId, userId, "")).rejects.toThrow();
  const rotated = await refresh(first.refreshToken, first.sessionId);
  const proof = csrf(first.sessionId);
  await expect(sessions.refresh(first.refreshToken, "", proof, proof)).rejects.toThrow();
  await expect(sessions.authenticate(rotated.accessToken)).resolves.toMatchObject({ sessionId: first.sessionId });
  await expect(refresh(rotated.refreshToken, first.sessionId)).resolves.toMatchObject({ sessionId: first.sessionId });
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
