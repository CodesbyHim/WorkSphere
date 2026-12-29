import { createHmac, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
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
import { lockIdentityAccount } from "../src/identity/challenge.repository.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { createIdentityChallenges } from "../src/identity/challenges.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import { hashPassword } from "../src/identity/password.js";
import { createSessionService } from "../src/identity/sessions.js";
import { opaqueToken } from "../src/identity/tokens.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { outboxJobId, outboxJobName, type IdentityOutboxJob } from "../src/outbox/contract.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 12 });
const db = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
const port = Number(process.env.TEST_REDIS_PORT), redisPassword = process.env.TEST_REDIS_PASSWORD;
const smtpPort = Number(process.env.TEST_MAILPIT_SMTP_PORT), httpPort = Number(process.env.TEST_MAILPIT_HTTP_PORT);
if (!port || !redisPassword || !smtpPort || !httpPort) throw new Error("Disposable Redis and Mailpit are required.");
const redis = new Redis({ host: "127.0.0.1", port, password: redisPassword, lazyConnect: true });
const origin = "http://localhost:3000", oldPassword = "synthetic-old-password", newPassword = "synthetic-new-password";
const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
const settings = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: key(80), AUTH_TRUSTED_ORIGIN: origin });
const integrations = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "sender@example.test",
  FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, PASSWORD_RECOVERY_ENABLED: "true",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key(81) }), INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
if (!settings.success || !integrations.success) throw new Error("Invalid password recovery fixtures.");
const config = settings.data, integration = integrations.data;
const secrets = createIdentityChallengeSecrets({ fingerprints: { currentVersion: "v1", versions: { v1: key(82) } },
  encryption: { currentVersion: "v1", versions: { v1: key(83) } } });
const sessions = createSessionService(db, config.AUTH_JWT_SECRET);
const policy = createIdentityChallengePolicy({ resendCooldownSeconds: 1 });
const emailRuntime = createIdentityEmailRuntime(db, integration, { enabled: true, secrets, policy }, async () => true);
const repository = createEmailRepository(pool, integration, createMailpitProvider("127.0.0.1", smtpPort, 3000),
  { identity: emailRuntime });
const challenges = createIdentityChallenges(policy, secrets);
const defaults = { sessions, config, prisma: db, redis, ensureRedisReady: async () => { await redis.ping(); },
  identityEmail: emailRuntime, integrations: integration };
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const app = (overrides: Partial<typeof defaults> = {}) => createApp(checks, () => true, { ...defaults, ...overrides });
const path = "/api/v1/auth/password-reset";
const post = (operation: string, application = app()) => request(application).post(`${path}/${operation}`).set("Origin", origin);
const complete = (token: string, application = app()) => post("complete", application).send({ token, newPassword });
const address = () => `${randomUUID()}@example.test`;
let verifier: string;
beforeAll(async () => { await redis.connect(); verifier = await hashPassword(oldPassword); });
afterAll(async () => { redis.disconnect(); await db.$disconnect(); await pool.end(); });

const user = (overrides: Partial<Prisma.UserCreateInput> = {}) => db.user.create({ data: {
  normalizedEmail: address(), displayName: "Recovery fixture", passwordHash: verifier,
  emailVerifiedAt: new Date(), emailVerificationMethod: "authenticated_challenge", emailRecoveryPolicy: "verified_email",
  ...overrides,
} });
const intake = (email: string) => db.$transaction(tx => emailRuntime.enqueueIntake(tx, { purpose: "password_reset", email }));
const issue = (email: string, service = challenges) => db.$transaction(async tx => {
  const row = await service.createIntake(tx, { purpose: "password_reset", email });
  const proof = row && await service.issueChallenge(tx, row.id);
  if (!proof) throw new Error("Missing reset fixture proof.");
  return proof;
});
const sleepUntil = (time: Date, ms: number) =>
  pool.query("SELECT pg_sleep_until($1::timestamptz + $2 * interval '1 millisecond')", [time, ms]);
type Kind = IdentityOutboxJob["kind"];
const processJob = async (id: string, kind: Kind) => {
  const data = { eventId: id, kind, scope: "identity", version: 2 } as const;
  await repository.process({ name: outboxJobName, id: outboxJobId(data), data });
};
const processIntake = async (id: string) => {
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { identityIntakeId: id } });
  await processJob(event.id, "identity.email_intake");
};
const csrf = (sessionId: string) => createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url"))
  .update(`csrf:${sessionId}`).digest("base64url");
const refresh = (session: { sessionId: string; refreshToken: string }) =>
  sessions.refresh(session.refreshToken, randomUUID(), csrf(session.sessionId), csrf(session.sessionId));

it("accepts eligible, unknown and ineligible addresses uniformly and only issues eligible proofs", async () => {
  const eligible = await user(), unknown = address();
  const legacy = await user({ emailRecoveryPolicy: "review_required" });
  const unverified = await user({ emailVerifiedAt: null, emailVerificationMethod: null, emailRecoveryPolicy: "review_required" });
  const operator = await user({ identityOrigin: "operator", emailRecoveryPolicy: "operator_only" });
  const synthetic = await user({ identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only" });
  const platform = await user({ platformAdmin: true });
  const disabled = await user();
  await db.user.update({ where: { id: disabled.id }, data: { disabledAt: disabled.createdAt } });
  for (const [i, email] of [eligible.normalizedEmail, unknown, ...[legacy, unverified, operator, synthetic, platform, disabled]
    .map(account => account.normalizedEmail)].entries()) {
    const response = await post("request").send({ email: ` ${email.toUpperCase()} ` }).expect(202, { accepted: true });
    expect(response.headers["cache-control"]).toBe("no-store");
    const row = await db.identityEmailRequest.findFirstOrThrow({ where: secrets.recipientFingerprint(email) });
    expect(row.status === "pending" && Boolean(row.recipientCiphertext) && row.userId === null).toBe(true);
    await processIntake(row.id);
    await processIntake(row.id);
    expect(await db.identityChallenge.count({ where: { intakeId: row.id } })).toBe(i === 0 ? 1 : 0);
    expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: i === 0 ? "processed" : "suppressed", recipientCiphertext: null,
    });
  }
  expect(await db.user.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ emailRecoveryPolicy: "review_required" });
});

it("enforces feature gates, origin, body bounds, Redis availability and signed-out completion", async () => {
  await post("request", app({ integrations: { ...integration, PASSWORD_RECOVERY_ENABLED: false } })).send({ email: address() }).expect(404);
  await post("request", app({ identityEmail: { ...emailRuntime, enabled: false } })).send({ email: address() }).expect(404);
  await request(app()).post(path + "/request").send({ email: address() }).expect(403);
  await post("request").set("Origin", "https://other.example.test").send({ email: address() }).expect(403);
  await post("request").send({ email: "x".repeat(4200) }).expect(413);
  await post("request").send({ email: address(), userId: randomUUID() }).expect(400);
  const unavailable = app({ ensureRedisReady: async () => { throw new Error("Synthetic Redis outage."); } });
  const account = await user(), old = await sessions.login(account.normalizedEmail, oldPassword, randomUUID());
  const proof = await issue(account.normalizedEmail);
  await post("request", unavailable).send({ email: address() }).expect(503);
  await post("check", unavailable).send({ token: proof.token }).expect(503);
  for (const browser of [`ws_access=${old.accessToken}`, `ws_refresh=${old.refreshToken}`]) {
    const res = await post("complete").set("Cookie", browser).send({ token: proof.token, newPassword }).expect(409);
    expect(res.headers["set-cookie"]).toBeUndefined();
  }
  await post("complete").send({ token: proof.token, newPassword: "short" }).expect(400);
  await post("complete").send({ token: proof.token, password: newPassword }).expect(400);
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({ consumedAt: null });
});

it("checks without mutation, rolls back a late notice failure, and resets with one global audit and Mailpit notice", async () => {
  const account = await user(), old = await sessions.login(account.normalizedEmail, oldPassword, randomUUID());
  const org = await createOrganizationService(db).create(account.id, "Recovery isolation fixture", randomUUID());
  const queued = await intake(account.normalizedEmail);
  if (!queued) throw new Error("Missing recovery intake.");
  await processIntake(queued.id);
  const challenge = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: queued.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: challenge.id } });
  const deliveryEvent = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
  await processJob(deliveryEvent.id, "identity.email_delivery");
  const inbox = `http://127.0.0.1:${httpPort}/api/v1`;
  const messages = async () => {
    const list = await (await fetch(inbox + "/messages")).json() as {
      messages: Array<{ ID: string; Subject: string; To: Array<{ Address: string }> }>;
    };
    return list.messages.filter(message => message.To.some(to => to.Address === account.normalizedEmail));
  };
  const [message] = await messages();
  if (!message) throw new Error("Reset message unavailable.");
  const { Text } = await (await fetch(inbox + "/message/" + message.ID)).json() as { Text: string };
  const token = /\/reset-password#([A-Za-z0-9_-]{43})/.exec(Text)?.[1];
  if (!token) throw new Error("Reset proof missing from Mailpit.");
  const checked = await post("check").set("X-Request-Id", token).send({ token }).expect(204);
  expect(checked.headers["x-request-id"] === token).toBe(false);
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({ consumedAt: null });
  const failedNotice = { ...emailRuntime, enqueueNotice: async () => null };
  await complete(token, app({ identityEmail: failedNotice })).expect(500);
  expect(await db.user.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ credentialVersion: 0 });
  expect(await db.authSession.findUniqueOrThrow({ where: { id: old.sessionId } })).toMatchObject({ revokedAt: null });
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({ consumedAt: null });
  expect(await db.auditEvent.count({ where: { action: "user.password_reset", subjectKey: account.id } })).toBe(0);
  const rotated = await refresh(old);
  const res = await complete(token).expect(204);
  expect(res.headers["set-cookie"]).toBeUndefined();
  const changed = await db.user.findUniqueOrThrow({ where: { id: account.id } });
  expect(changed).toMatchObject({ credentialVersion: 1, credentialChangedAt: expect.any(Date), emailVerifiedAt: account.emailVerifiedAt });
  expect(changed.passwordHash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  await expect(sessions.authenticate(rotated.accessToken)).rejects.toBeInstanceOf(AuthenticationError);
  await expect(refresh(rotated)).rejects.toBeInstanceOf(AuthenticationError);
  await expect(sessions.login(account.normalizedEmail, oldPassword, randomUUID())).rejects.toBeInstanceOf(AuthenticationError);
  await sessions.login(account.normalizedEmail, newPassword, randomUUID());
  await post("check").send({ token }).expect(400);
  const audits = await db.auditEvent.findMany({ where: { action: "user.password_reset", subjectKey: account.id } });
  expect(audits).toMatchObject([{ organizationId: null, actorKind: "system", actorUserId: null }]);
  const notice = await db.emailDelivery.findUniqueOrThrow({ where: { mutationAuditId: audits[0].id } });
  expect(notice).toMatchObject({ scope: "identity", organizationId: null, challengeId: null, kind: "password_reset_notice" });
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: notice.id } });
  await processJob(event.id, "identity.email_delivery");
  await processJob(event.id, "identity.email_delivery");
  const notices = (await messages()).filter(msg => msg.Subject.includes("password was reset"));
  expect(notices).toHaveLength(1);
  const securityNotice = await (await fetch(inbox + "/message/" + notices[0].ID)).json() as { Text: string };
  expect(!securityNotice.Text.includes(token) && !securityNotice.Text.includes(newPassword) && !securityNotice.Text.includes("/reset-password")).toBe(true);
  const tenant = await createAuditService(db, config.AUTH_JWT_SECRET).list(account.id, { organizationId: org.id }, { limit: 30 });
  expect(tenant.data.map(row => row.id)).not.toContain(audits[0].id);
  expect(await db.notification.count({ where: { organizationId: org.id } })).toBe(0);
});

it("serializes same and sibling proofs with login and refresh and retires stale work", async () => {
  const account = await user(), old = await sessions.login(account.normalizedEmail, oldPassword, randomUUID());
  const first = await issue(account.normalizedEmail);
  await sleepUntil(first.issuedAt, 1010);
  const next = await intake(account.normalizedEmail), stale = await intake(account.normalizedEmail);
  if (!next || !stale) throw new Error("Missing resend fixtures.");
  await processIntake(next.id);
  const second = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: next.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: second.id } });
  const retry = await db.identityDeliverySecret.findUniqueOrThrow({ where: { deliveryId: delivery.id } });
  const secondToken = secrets.decryptDeliveryToken({ deliveryId: delivery.id, challengeId: second.id, purpose: "password_reset" }, retry);
  const verify = await db.$transaction(tx => emailRuntime.enqueueIntake(tx, {
    purpose: "verify_existing_email", email: account.normalizedEmail, userId: account.id, credentialVersion: 0,
  }));
  const attempts = await Promise.all([
    complete(first.token), complete(first.token), complete(secondToken),
    Promise.allSettled([sessions.login(account.normalizedEmail, oldPassword, randomUUID()), refresh(old)]),
  ]);
  expect(attempts.slice(0, 3).map(result => "status" in result && result.status).sort()).toEqual([204, 400, 400]);
  for (const result of attempts[3]) {
    if (result.status === "fulfilled") await expect(sessions.authenticate(result.value.accessToken)).rejects.toBeInstanceOf(AuthenticationError);
    else expect(result.reason).toBeInstanceOf(AuthenticationError);
  }
  expect(await db.authSession.count({ where: { userId: account.id, revokedAt: null } })).toBe(0);
  expect(await db.refreshToken.count({ where: { session: { userId: account.id }, usedAt: null } })).toBe(0);
  expect(await db.identityChallenge.count({ where: { userId: account.id, invalidatedAt: { not: null } } })).toBe(1);
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({ state: "cancelled" });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: delivery.id } })).toBe(0);
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: verify!.id } })).toMatchObject({ status: "suppressed" });
  await processIntake(stale.id);
  expect(await db.identityChallenge.count({ where: { intakeId: stale.id } })).toBe(0);
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ status: "suppressed" });
  expect(await db.auditEvent.count({ where: { action: "user.password_reset", subjectKey: account.id } })).toBe(1);
  expect(await db.emailDelivery.count({ where: { kind: "password_reset_notice", noticeUserId: account.id } })).toBe(1);
});

it("rejects stale version, changed eligibility, invalidated and wrong-purpose proofs uniformly", async () => {
  const account = await user(), version = await issue(account.normalizedEmail);
  await db.user.update({ where: { id: account.id }, data: { credentialVersion: 1 } });
  const eligible = await user(), policyProof = await issue(eligible.normalizedEmail);
  await db.user.update({ where: { id: eligible.id }, data: { emailRecoveryPolicy: "review_required" } });
  const disabled = await user(), disabledProof = await issue(disabled.normalizedEmail);
  await db.user.update({ where: { id: disabled.id }, data: { disabledAt: disabled.createdAt } });
  const invalidUser = await user(), invalidated = await issue(invalidUser.normalizedEmail);
  await db.$transaction(tx => challenges.invalidateChallenge(tx, invalidated.id, { purpose: "password_reset", userId: invalidUser.id }));
  const wrong = await db.$transaction(async tx => {
    const row = await challenges.createIntake(tx, { purpose: "registration", email: address() });
    return row && await challenges.issueChallenge(tx, row.id);
  });
  for (const token of [version.token, policyProof.token, disabledProof.token, invalidated.token, wrong!.token, opaqueToken()]) {
    const denied = await post("check").send({ token }).expect(400);
    expect(denied.body.error.code).toBe("INVALID_OR_EXPIRED_LINK");
  }
});

it("uses database time after waiting for the account lock", async () => {
  const account = await user();
  const proof = await issue(account.normalizedEmail,
    createIdentityChallenges(createIdentityChallengePolicy({ resetTtlSeconds: 4 }), secrets));
  let completing: PromiseLike<request.Response> | undefined;
  await db.$transaction(async tx => {
    await lockIdentityAccount(tx, account.id);
    completing = complete(proof.token).then(result => result);
    await expect.poll(async () => {
      const { rowCount } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR NO KEY UPDATE%'");
      return Boolean(rowCount);
    }, { timeout: 2500 }).toBe(true);
    await sleepUntil(proof.expiresAt, 10);
  }, { timeout: 7000 });
  expect((await completing)?.status).toBe(400);
  expect(await db.user.findUniqueOrThrow({ where: { id: account.id } })).toMatchObject({ credentialVersion: 0 });
}, 9000);
