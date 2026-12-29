import { createHmac, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { createApp } from "../src/app.js";
import { createAuditService } from "../src/audit/service.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { createIdentityEmailRuntime } from "../src/email/identity-intake.js";
import { createMailpitProvider } from "../src/email/mailpit.js";
import { createEmailRepository } from "../src/email/repository.js";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { createIdentityChallenges } from "../src/identity/challenges.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import * as work from "../src/identity/password.js";
import { createSessionService } from "../src/identity/sessions.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { outboxJobId, outboxJobName, type IdentityOutboxJob } from "../src/outbox/contract.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 12 });
const db = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
const port = Number(process.env.TEST_REDIS_PORT), smtpPort = Number(process.env.TEST_MAILPIT_SMTP_PORT);
const httpPort = Number(process.env.TEST_MAILPIT_HTTP_PORT), redisPassword = process.env.TEST_REDIS_PASSWORD;
if (!port || !redisPassword || !smtpPort || !httpPort) throw new Error("Disposable Redis and Mailpit required.");
const redis = new Redis({ host: "127.0.0.1", port, password: redisPassword, lazyConnect: true });
const origin = "http://localhost:3000", password = "synthetic-current-password", newPassword = "synthetic-changed-password";
const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
const api = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: key(70), AUTH_TRUSTED_ORIGIN: origin });
const integrations = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "sender@example.test",
  FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, PASSWORD_RECOVERY_ENABLED: "true", ACCOUNT_EMAIL_VERIFICATION_ENABLED: "true",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key(71) }), INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
if (!api.success || !integrations.success) throw new Error("Invalid account settings fixtures.");
const config = api.data, integration = integrations.data;
const secrets = createIdentityChallengeSecrets({ fingerprints: { currentVersion: "v1", versions: { v1: key(72) } },
  encryption: { currentVersion: "v1", versions: { v1: key(73) } } });
const policy = createIdentityChallengePolicy();
const challenges = createIdentityChallenges(policy, secrets);
const sessions = createSessionService(db, config.AUTH_JWT_SECRET);
const email = createIdentityEmailRuntime(db, integration, { enabled: true, secrets, policy }, async () => true);
const mail = createEmailRepository(pool, integration, createMailpitProvider("127.0.0.1", smtpPort, 3000), { identity: email });
const defaults = { sessions, config, prisma: db, redis, ensureRedisReady: async () => { await redis.ping(); },
  identityEmail: email as typeof email | undefined, integrations: integration };
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const app = (overrides: Partial<typeof defaults> = {}) => createApp(checks, () => true, { ...defaults, ...overrides });
const path = "/api/v1/auth/account";
const verifiedAt = new Date();
const verified = { emailVerifiedAt: verifiedAt, emailVerificationMethod: "authenticated_challenge" };
let verifier: string;
beforeAll(async () => { await redis.connect(); verifier = await work.hashPassword(password); });
beforeEach(async () => {
  const keys = await redis.keys("auth:identity:{identity}:password:*");
  if (keys.length) await redis.del(...keys);
});
afterAll(async () => { redis.disconnect(); await db.$disconnect(); await pool.end(); });

const user = (overrides: Partial<Prisma.UserCreateInput> = {}) => db.user.create({ data: {
  normalizedEmail: `${randomUUID()}@example.test`, displayName: "Account fixture", passwordHash: verifier, ...overrides,
} });
const login = (account: { normalizedEmail: string }, input = password) => sessions.login(account.normalizedEmail, input, randomUUID());
type Session = Pick<Awaited<ReturnType<typeof login>>, "sessionId" | "refreshToken" | "accessToken">;
const csrf = ({ sessionId }: Session) => createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url"))
  .update(`csrf:${sessionId}`).digest("base64url");
const cookie = (session: Session) => [`ws_access=${session.accessToken}`, `ws_csrf=${csrf(session)}`];
const read = (session: Session, application = app()) => request(application).get(path).set("Cookie", cookie(session));
const write = (test: request.Test, session: Session) => test.set("Cookie", cookie(session)).set("Origin", origin).set("X-CSRF-Token", csrf(session));
const patch = (session: Session, application = app()) => write(request(application).patch(path), session);
const post = (session: Session, suffix = "/password", application = app()) => write(request(application).post(path + suffix), session);
const change = (session: Session, next = newPassword, application = app()) => post(session, "/password", application).send({ currentPassword: password, newPassword: next });
const refresh = (session: Session) => sessions.refresh(session.refreshToken, randomUUID(), csrf(session), csrf(session));
const audit = (id: string, action = "user.password_changed") => db.auditEvent.findMany({ where: { action, subjectKey: id } });
const state = (id: string) => db.user.findUniqueOrThrow({ where: { id }, select: { credentialVersion: true, credentialChangedAt: true } });
const notices = (id: string) => db.emailDelivery.findMany({ where: { noticeUserId: id, kind: "password_change_notice" } });
const processJob = async (eventId: string, kind: IdentityOutboxJob["kind"]) => {
  const data = { eventId, kind, scope: "identity", version: 2 } as const;
  await mail.process({ name: outboxJobName, id: outboxJobId(data), data });
};

it("reads and updates only the signed-in account for all roles and without a membership", async () => {
  const owner = await user({ ...verified, emailRecoveryPolicy: "verified_email" });
  const org = await createOrganizationService(db).create(owner.id, "Account settings fixture", randomUUID());
  const founder = await user({ ...verified, emailRecoveryPolicy: "verified_email", identityOrigin: "public_registration" });
  const accounts = [owner, founder, await user({ platformAdmin: true })];
  for (const role of ["manager", "member", "auditor"] as const) {
    const member = await user();
    await db.membership.create({ data: { organizationId: org.id, userId: member.id, role } });
    accounts.push(member);
  }
  await request(app()).get(path).expect(401);
  for (const account of accounts) {
    const session = await login(account);
    const expected = { id: account.id, displayName: account.displayName, normalizedEmail: account.normalizedEmail,
      emailVerifiedAt: account.emailVerifiedAt?.toISOString() ?? null, selfServiceRecoveryAvailable: Boolean(account.emailVerifiedAt),
      canRequestEmailVerification: !account.emailVerifiedAt };
    const response = await read(session).expect(200, { account: expected });
    expect(response.headers["cache-control"]).toBe("no-store");
    for (const field of ["normalizedEmail", "id", "role", "platformAdmin", "emailRecoveryPolicy", "emailVerifiedAt"]) {
      await patch(session).send({ displayName: "Forbidden", [field]: owner.id }).expect(400);
    }
    for (const displayName of ["  ", "a".repeat(121), "A\u200dB", "A\u0000B"]) {
      await patch(session).send({ displayName }).expect(400);
    }
    const updated = { account: { ...expected, displayName: "Updated fixture" } };
    await patch(session).send({ displayName: "  Updated fixture  " }).expect(200, updated);
    await patch(session).send({ displayName: "Updated fixture" }).expect(200, updated);
    const events = await audit(account.id, "user.profile_updated");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: null, actorUserId: account.id, detail: {} });
    await read(session).expect(200, updated);
  }
  const tenant = await createAuditService(db, config.AUTH_JWT_SECRET).list(owner.id, { organizationId: org.id }, { limit: 30 });
  const [ownerProfileEvent] = await audit(owner.id, "user.profile_updated");
  expect(tenant.data.map(row => row.id)).not.toContain(ownerProfileEvent.id);
  const session = await login(founder);
  await db.user.update({ where: { id: founder.id }, data: { disabledAt: new Date() } });
  await read(session).expect(401);
  await patch(session).send({ displayName: "Disabled fixture" }).expect(401);
}, 20_000);

it("rolls back the display name when its audit insert fails", async () => {
  const account = await user(), session = await login(account);
  const fault = db.$extends({ query: { auditEvent: { async create({ args, query }) {
    if (args.data.action === "user.profile_updated") throw new Error("Synthetic audit insert failure.");
    return query(args);
  } } } });
  await patch(session, app({ prisma: fault as unknown as PrismaClient })).send({ displayName: "Rolled back" }).expect(500);
  expect((await read(session)).body.account.displayName).toBe(account.displayName);
  expect(await audit(account.id, "user.profile_updated")).toHaveLength(0);
});

it("requires trusted origin, session CSRF, bounded strict JSON and available Redis", async () => {
  const account = await user(), session = await login(account), other = await login(account);
  const payload = { currentPassword: password, newPassword };
  await request(app()).post(path + "/password").set("Origin", origin).send(payload).expect(401);
  await patch(session).set("Origin", "http://other.example.test").send({ displayName: "Changed" }).expect(403);
  await patch(session).set("X-CSRF-Token", csrf(other)).send({ displayName: "Changed" }).expect(403);
  await post(session).unset("Origin").send(payload).expect(403);
  await post(session).set("X-CSRF-Token", csrf(other)).send(payload).expect(403);
  await post(session).set("Cookie", `ws_access=${session.accessToken}`).send(payload).expect(403);
  await post(session).set("Content-Type", "application/json").send("{").expect(400);
  await post(session).send({ ...payload, id: account.id }).expect(400);
  await post(session).send({ ...payload, newPassword: "short" }).expect(400);
  for (const result of [await post(session).send({ ...payload, newPassword: "a".repeat(4200) }).expect(413),
    await patch(session).send({ displayName: "a".repeat(4200) }).expect(413)]) {
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.body.error.message).toContain("4 KB");
  }
  const outage = app({ ensureRedisReady: async () => { throw new Error("Synthetic Redis outage."); } });
  await change(session, newPassword, outage).expect(503);
  await patch(session, outage).send({ displayName: "Changed" }).expect(503);
  for (let attempt = 0; attempt < 5; attempt++) {
    const bad = await post(session).send({ ...payload, currentPassword: "synthetic-wrong-password" }).expect(401);
    expect(bad.body.error).toMatchObject({ code: "AUTHENTICATION_FAILED", message: "Authentication failed." });
  }
  await change(other).expect("Retry-After", "60").expect(429);
  expect(await state(account.id)).toEqual({ credentialVersion: 0, credentialChangedAt: null });
  await read(session).expect(200);
});

it("rolls back a late notice failure and revokes every session with one global audit and one token-free notice", async () => {
  const account = await user({ ...verified, emailRecoveryPolicy: "operator_only", identityOrigin: "operator" });
  const session = await login(account), second = await login(account);
  const org = await createOrganizationService(db).create(account.id, "Credential isolation fixture", randomUUID());
  expect((await read(session)).body.account.selfServiceRecoveryAvailable).toBe(false);
  await change(session, password).expect(400);
  const failed = app({ identityEmail: { ...email, enqueueNotice: async () => null } });
  await change(session, newPassword, failed).expect(500);
  expect(await state(account.id)).toEqual({ credentialVersion: 0, credentialChangedAt: null });
  expect(await audit(account.id)).toHaveLength(0);
  expect(await notices(account.id)).toHaveLength(0);
  await read(session).expect(200);
  const rotated = await refresh(second);
  const response = await change(session).expect(204).expect("Cache-Control", "no-store");
  const cleared = [response.headers["set-cookie"]].flat();
  expect(cleared.map(value => value.split(";")[0])).toEqual(["ws_access=", "ws_refresh=", "ws_refresh=", "ws_csrf="]);
  expect(cleared.map(value => /Path=([^;]+)/.exec(value)?.[1])).toEqual(["/api", "/api/v1/auth", "/api/v1/auth/refresh", "/"]);
  expect(await state(account.id)).toEqual({ credentialVersion: 1, credentialChangedAt: expect.any(Date) });
  for (const old of [session, second, rotated]) {
    await read(old).expect(401);
    await expect(refresh(old)).rejects.toBeInstanceOf(AuthenticationError);
  }
  expect(await db.authSession.count({ where: { userId: account.id, revokedAt: null } })).toBe(0);
  expect(await db.refreshToken.count({ where: { session: { userId: account.id }, usedAt: null } })).toBe(0);
  await expect(login(account)).rejects.toBeInstanceOf(AuthenticationError);
  await read(await login(account, newPassword)).expect(200);
  const events = await audit(account.id);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ organizationId: null, actorKind: "user", actorUserId: account.id, detail: {} });
  const tenant = await createAuditService(db, config.AUTH_JWT_SECRET).list(account.id, { organizationId: org.id }, { limit: 30 });
  expect(tenant.data.map(row => row.id)).not.toContain(events[0].id);
  const deliveries = await notices(account.id);
  expect(deliveries).toHaveLength(1);
  const [notice] = deliveries;
  expect(notice).toMatchObject({ mutationAuditId: events[0].id, scope: "identity", organizationId: null, challengeId: null });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: notice.id } })).toBe(0);
  const job = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: notice.id } });
  await processJob(job.id, "identity.email_delivery");
  await processJob(job.id, "identity.email_delivery");
  const inbox = `http://127.0.0.1:${httpPort}/api/v1`;
  const { messages } = await (await fetch(inbox + "/messages")).json() as { messages: Array<{ ID: string; Subject: string; To: Array<{ Address: string }> }> };
  const matches = messages.filter(message => message.To.some(to => to.Address === account.normalizedEmail));
  expect(matches).toHaveLength(1);
  expect(matches[0].Subject).toContain("password was changed");
  const { Text } = await (await fetch(`${inbox}/message/${matches[0].ID}`)).json() as { Text: string };
  expect(!Text.includes(password) && !Text.includes(newPassword) && !Text.includes("#")).toBe(true);
});

it("requests verification with current password and retires its pending work even when features are off", async () => {
  const account = await user(), session = await login(account);
  const verifyPath = "/email-verification/request";
  await post(session, verifyPath).send({ currentPassword: "synthetic-wrong-password" }).expect(401);
  await post(session, verifyPath).send({ currentPassword: password }).expect(202, { accepted: true });
  const intake = await db.identityEmailRequest.findFirstOrThrow({ where: { userId: account.id, credentialVersion: 0 } });
  const intakeJob = await db.outboxEvent.findUniqueOrThrow({ where: { identityIntakeId: intake.id } });
  await processJob(intakeJob.id, "identity.email_intake");
  const challenge = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: intake.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: challenge.id } });
  await post(session, verifyPath).send({ currentPassword: password }).expect(202, { accepted: true });
  const pending = await db.identityEmailRequest.findFirstOrThrow({ where: { userId: account.id, status: "pending" } });
  const off = app({ identityEmail: undefined });
  expect((await read(session, off)).body.account).toMatchObject({ canRequestEmailVerification: false, selfServiceRecoveryAvailable: false });
  await post(session, verifyPath, off).send({ currentPassword: password }).expect(404);
  await change(session, newPassword, off).expect(204);
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({ invalidatedAt: expect.any(Date), tokenDigest: null });
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ status: "suppressed", recipientCiphertext: null });
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({ state: "cancelled" });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: delivery.id } })).toBe(0);
  expect(await notices(account.id)).toHaveLength(0);
});

it("serializes concurrent password changes and refresh rotation", async () => {
  const account = await user(), first = await login(account), second = await login(account);
  const [a, b, rotation] = await Promise.all([change(first), change(second, "synthetic-second-password"),
    Promise.allSettled([refresh(first), refresh(first)])]);
  expect([a.status, b.status].sort()).toEqual([204, 401]);
  expect((await state(account.id)).credentialVersion).toBe(1);
  expect(await audit(account.id)).toHaveLength(1);
  expect(await notices(account.id)).toHaveLength(0);
  for (const result of rotation) {
    if (result.status === "fulfilled") await expect(sessions.authenticate(result.value.accessToken)).rejects.toBeInstanceOf(AuthenticationError);
    else expect(result.reason).toBeInstanceOf(AuthenticationError);
  }
  expect(await db.refreshToken.count({ where: { session: { userId: account.id }, usedAt: null } })).toBe(0);
});

it("serializes authenticated change against a reset proof", async () => {
  const account = await user({ ...verified, emailRecoveryPolicy: "verified_email" }), session = await login(account);
  const proof = await db.$transaction(async tx => {
    const intake = await challenges.createIntake(tx, { purpose: "password_reset", email: account.normalizedEmail });
    return intake && challenges.issueChallenge(tx, intake.id);
  });
  if (!proof) throw new Error("Missing reset proof fixture.");
  const [changed, reset] = await Promise.all([change(session), request(app()).post("/api/v1/auth/password-reset/complete")
    .set("Origin", origin).send({ token: proof.token, newPassword: "synthetic-reset-password" })]);
  expect([changed.status, reset.status]).toEqual(changed.status === 204 ? [204, 400] : [401, 204]);
  expect((await state(account.id)).credentialVersion).toBe(1);
  expect((await audit(account.id)).length + (await audit(account.id, "user.password_reset")).length).toBe(1);
  await read(session).expect(401);
});

it.each(["revocation", "disablement"])("rejects %s committed while hashing outside the transaction", async condition => {
  const account = await user(), session = await login(account);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const hash = work.hashPassword;
  const spy = vi.spyOn(work, "hashPassword").mockImplementationOnce(async input => {
    started.resolve();
    await release.promise;
    return hash(input);
  });
  const changing = change(session).then(result => result);
  try {
    await started.promise;
    if (condition === "revocation") await sessions.logout(session.sessionId, account.id, randomUUID());
    else await db.user.update({ where: { id: account.id }, data: { disabledAt: new Date() } });
  } finally { release.resolve(); spy.mockRestore(); }
  expect((await changing).status).toBe(401);
  expect((await state(account.id)).credentialVersion).toBe(0);
  expect(await audit(account.id)).toHaveLength(0);
});

it("rejects a login whose successful password verification used a superseded credential snapshot", async () => {
  const account = await user(), session = await login(account);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const verify = work.verifyPassword;
  const spy = vi.spyOn(work, "verifyPassword").mockImplementationOnce(async (hash, input) => {
    const valid = await verify(hash, input);
    started.resolve();
    await release.promise;
    return valid;
  });
  const stale = expect(login(account)).rejects.toBeInstanceOf(AuthenticationError);
  try { await started.promise; await change(session).expect(204); }
  finally { release.resolve(); spy.mockRestore(); }
  await stale;
  expect(await db.authSession.count({ where: { userId: account.id, revokedAt: null } })).toBe(0);
});
