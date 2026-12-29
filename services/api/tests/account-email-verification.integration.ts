import { createHmac, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { createIdentityChallenges } from "../src/identity/challenges.js";
import { createSessionService } from "../src/identity/sessions.js";
import { hashPassword } from "../src/identity/password.js";
import { createIdentityEmailRuntime } from "../src/email/identity-intake.js";
import { createEmailRepository } from "../src/email/repository.js";
import { createMailpitProvider } from "../src/email/mailpit.js";
import { outboxJobId, outboxJobName, type IdentityOutboxJob } from "../src/outbox/contract.js";
import { opaqueToken } from "../src/identity/tokens.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 10 });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
const port = Number(process.env.TEST_REDIS_PORT);
const redisPassword = process.env.TEST_REDIS_PASSWORD;
if (!port || !redisPassword) throw new Error("Disposable Redis required.");
const redis = new Redis({ host: "127.0.0.1", port, password: redisPassword, lazyConnect: true });
const origin = "http://localhost:3000", password = "synthetic-verification-password";
const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
const settings = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: key(52), AUTH_TRUSTED_ORIGIN: origin });
const integration = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "mailpit",
  EMAIL_FROM: "sender@example.test", FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, ACCOUNT_EMAIL_VERIFICATION_ENABLED: "true",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key(53) }), INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
if (!settings.success || !integration.success) throw new Error("Invalid verification fixture.");
const config = settings.data, integrations = integration.data;
const secrets = createIdentityChallengeSecrets({ fingerprints: { currentVersion: "v1", versions: { v1: key(54) } },
  encryption: { currentVersion: "v1", versions: { v1: key(55) } } });
const sessions = createSessionService(prisma, config.AUTH_JWT_SECRET);
const identityEmail = createIdentityEmailRuntime(prisma, integrations, { enabled: true, secrets }, async () => true);
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const app = (enabled = true, ensureRedisReady = async () => { await redis.ping(); }, db = prisma) =>
  createApp(checks, () => true, { sessions, config, prisma: db, redis, ensureRedisReady, identityEmail,
    integrations: { ...integrations, ACCOUNT_EMAIL_VERIFICATION_ENABLED: enabled } });
let verifier: string;
beforeAll(async () => { await redis.connect(); verifier = await hashPassword(password); });
afterAll(async () => { redis.disconnect(); await prisma.$disconnect(); await pool.end(); });

async function account(policy = "review_required") {
  const user = await prisma.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Verification fixture",
    passwordHash: verifier, emailRecoveryPolicy: policy } });
  const session = await sessions.login(user.normalizedEmail, password, randomUUID());
  const csrf = createHmac("sha256", Buffer.from(config.AUTH_JWT_SECRET, "base64url")).update(`csrf:${session.sessionId}`).digest("base64url");
  const cookie = `ws_access=${session.accessToken}; ws_csrf=${csrf}`;
  return { user, session, cookie, csrf };
}
const path = "/api/v1/auth/account/email-verification";
const post = (operation: string, auth: Awaited<ReturnType<typeof account>>, application = app()) =>
  request(application).post(`${path}/${operation}`).set("Origin", origin).set("Cookie", auth.cookie).set("X-CSRF-Token", auth.csrf);
const job = (eventId: string, kind: IdentityOutboxJob["kind"]) => {
  const data = { eventId, kind, scope: "identity", version: 2 } as const;
  return { name: outboxJobName, id: outboxJobId(data), data };
};

it("checks gate, session, trusted origin, CSRF, body bounds, current password and Redis admission", async () => {
  const a = await account();
  await post("request", a, app(false)).send({ currentPassword: password }).expect(404);
  await request(app()).post(path + "/request").set("Origin", origin).send({ currentPassword: password }).expect(401);
  await post("request", a).set("Origin", "https://foreign.example.test").send({ currentPassword: password }).expect(403);
  await post("request", a).set("X-CSRF-Token", "different").send({ currentPassword: password }).expect(403);
  await post("request", a).send({ currentPassword: "x".repeat(4200) }).expect(413);
  await post("request", a).send({ currentPassword: password, email: a.user.normalizedEmail }).expect(400);
  await post("request", a).send({ currentPassword: "incorrect-password-01" }).expect(401);
  await post("request", a, app(true, async () => { throw new Error("Redis fixture failure"); }))
    .send({ currentPassword: password }).expect(503);
  expect(await prisma.identityEmailRequest.count({ where: { userId: a.user.id } })).toBe(0);
});

it("sends through Mailpit and atomically verifies only the bound account, preserving controlled recovery", async () => {
  const a = await account("operator_only"), other = await account();
  const response = await post("request", a).send({ currentPassword: password }).expect(202, { accepted: true });
  expect(response.headers["cache-control"]).toBe("no-store");
  const intake = await prisma.identityEmailRequest.findFirstOrThrow({ where: { userId: a.user.id } });
  const event = await prisma.outboxEvent.findUniqueOrThrow({ where: { identityIntakeId: intake.id } });
  const smtp = Number(process.env.TEST_MAILPIT_SMTP_PORT), http = Number(process.env.TEST_MAILPIT_HTTP_PORT);
  if (!smtp || !http) throw new Error("Disposable Mailpit ports required.");
  const repository = createEmailRepository(pool, integrations, createMailpitProvider("127.0.0.1", smtp, 3000), { identity: identityEmail });
  await repository.process(job(event.id, "identity.email_intake"));
  const challenge = await prisma.identityChallenge.findUniqueOrThrow({ where: { intakeId: intake.id } });
  const delivery = await prisma.emailDelivery.findUniqueOrThrow({ where: { challengeId: challenge.id } });
  const send = await prisma.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
  await repository.process(job(send.id, "identity.email_delivery"));
  const inbox = `http://127.0.0.1:${http}/api/v1`;
  const list = await (await fetch(`${inbox}/messages`)).json() as { messages: Array<{ ID: string; To: Array<{ Address: string }> }> };
  const id = list.messages.find(item => item.To.some(to => to.Address === a.user.normalizedEmail))?.ID;
  expect(id).toBeDefined();
  const message = await (await fetch(`${inbox}/message/${id}`)).json() as { Text: string };
  const token = /\/account\/verify-email#([A-Za-z0-9_-]{43})/.exec(message.Text)?.[1];
  expect(token).toBeDefined();
  const denied = await post("complete", other).set("X-Request-Id", token!).send({ token }).expect(400);
  expect(denied.headers["x-request-id"]).not.toBe(token);
  await post("complete", a).send({ token: opaqueToken() }).expect(400);
  const broken = prisma.$extends({ query: { auditEvent: { create({ args, query }) {
    if (args.data.action === "user.email_verified") throw new Error("Synthetic audit failure.");
    return query(args);
  } } } });
  await post("complete", a, app(true, undefined, broken as unknown as PrismaClient)).send({ token }).expect(500);
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: challenge.id } })).toMatchObject({ consumedAt: null });
  const results = await Promise.all([post("complete", a).send({ token }), post("complete", a).send({ token })]);
  expect(results.map(r => r.status).sort()).toEqual([204, 400]);
  expect(await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).toMatchObject({
    emailVerificationMethod: "authenticated_challenge", emailVerifiedAt: expect.any(Date), emailRecoveryPolicy: "operator_only",
  });
  expect(await prisma.auditEvent.findMany({ where: { subjectKey: a.user.id, action: "user.email_verified" } }))
    .toMatchObject([{ organizationId: null, actorUserId: a.user.id }]);
  await post("request", a).send({ currentPassword: password }).expect(202);
  expect(await prisma.identityEmailRequest.count({ where: { userId: a.user.id } })).toBe(0);
});

it("rejects stale credentials, expired proofs, wrong purposes and revoked sessions", async () => {
  const challenges = createIdentityChallenges(createIdentityChallengePolicy({ verificationTtlSeconds: 1 }), secrets);
  const a = await account();
  const issue = (input: Parameters<typeof challenges.createIntake>[1]) => prisma.$transaction(async tx => {
    const row = await challenges.createIntake(tx, input);
    if (!row) throw new Error("Missing verification fixture.");
    const proof = await challenges.issueChallenge(tx, row.id);
    if (!proof) throw new Error("Missing challenge fixture.");
    return proof;
  });
  const registration = await issue({ purpose: "registration", email: `${randomUUID()}@example.test` });
  await post("complete", a).send({ token: registration.token }).expect(400);
  const short = await issue({ purpose: "verify_existing_email", userId: a.user.id, credentialVersion: 0, email: a.user.normalizedEmail });
  await pool.query("SELECT pg_sleep_until($1::timestamptz + interval '10 milliseconds')", [short.expiresAt]);
  await post("complete", a).send({ token: short.token }).expect(400);
  const b = await account();
  const stale = await issue({ purpose: "verify_existing_email", userId: b.user.id, credentialVersion: 0, email: b.user.normalizedEmail });
  await prisma.user.update({ where: { id: b.user.id }, data: { credentialVersion: 1 } });
  await post("complete", b).send({ token: stale.token }).expect(400);
  await sessions.logout(b.session.sessionId, b.user.id, randomUUID());
  await post("complete", b).send({ token: stale.token }).expect(401);
});

it("retires sibling proofs and queued intake while retaining review-required recovery", async () => {
  const a = await account();
  const challenges = createIdentityChallenges(createIdentityChallengePolicy({ resendCooldownSeconds: 1 }), secrets);
  const input = { purpose: "verify_existing_email", userId: a.user.id, credentialVersion: 0, email: a.user.normalizedEmail } as const;
  const issue = () => prisma.$transaction(async tx => {
    const intake = await challenges.createIntake(tx, input);
    const proof = intake && await challenges.issueChallenge(tx, intake.id);
    if (!proof) throw new Error("Missing sibling proof fixture.");
    return proof;
  });
  const first = await issue();
  await pool.query("SELECT pg_sleep_until($1::timestamptz + interval '1010 milliseconds')", [first.issuedAt]);
  const second = await issue();
  const queued = await prisma.$transaction(tx => identityEmail.enqueueIntake(tx, input));
  await post("complete", a).send({ token: second.token }).expect(204);
  expect(await prisma.identityChallenge.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({
    tokenDigest: null, consumedAt: null, invalidatedAt: expect.any(Date),
  });
  expect(await prisma.identityEmailRequest.findUniqueOrThrow({ where: { id: queued!.id } })).toMatchObject({
    status: "suppressed", recipientCiphertext: null, userId: null,
  });
  expect(await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).toMatchObject({
    emailRecoveryPolicy: "review_required", identityOrigin: "legacy",
  });
});
