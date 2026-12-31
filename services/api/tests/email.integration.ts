import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { Queue, Worker } from "bullmq";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createEmailRepository, emailRetryDelays } from "../src/email/repository.js";
import { createMailpitProvider } from "../src/email/mailpit.js";
import { decryptInvitationToken } from "../src/email/secrets.js";
import type { EmailOutcome, EmailProvider } from "../src/email/provider.js";
import { createApp } from "../src/app.js";
import { createSessionService } from "../src/identity/sessions.js";
import { verifyPassword } from "../src/identity/password.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { emailQueueName, outboxJobId, outboxJobName, type OutboxJobPayload } from "../src/outbox/contract.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 8 });
const origin = "http://localhost:3000";
const key = randomBytes(32).toString("base64url");
const parsed = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "mailpit", EMAIL_FROM: "sender@example.test",
  FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, INVITATION_VERIFICATION_MODE: "email",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key, v2: randomBytes(32).toString("base64url") }),
  INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1" });
if (!parsed.success) throw new Error("Invalid email fixture");
const config = parsed.data;
const env = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "synthetic", REDIS_PASSWORD: "synthetic",
  AUTH_JWT_SECRET: randomBytes(32).toString("base64url"), AUTH_TRUSTED_ORIGIN: origin });
if (!env.success) throw new Error("Invalid auth fixture");
const apiConfig = env.data;
const redisConfig = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "unused", REDIS_PORT: process.env.TEST_REDIS_PORT,
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD });
const connection = { host: "127.0.0.1", port: redisConfig.REDIS_PORT, password: redisConfig.REDIS_PASSWORD };
const redis = new Redis({ ...connection, lazyConnect: true, maxRetriesPerRequest: 0 });
const queue = createOutboxQueue(redisConfig, emailQueueName);
const notificationQueue = createOutboxQueue(redisConfig);
const bull = new Queue<OutboxJobPayload>(emailQueueName, { connection });
const service = createOrganizationService(prisma, config);
const legacy = createOrganizationService(prisma);
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const sessions = createSessionService(prisma, apiConfig.AUTH_JWT_SECRET);
const app = createApp(checks, () => true, { sessions, prisma, redis, ensureRedisReady: async () => { await redis.ping(); }, config: apiConfig, integrations: config });
const password = "synthetic-invitation-password";
let ownerId: string;
let orgId: string;
const owners: string[] = [];
const jobs: OutboxJobPayload[] = [];
const addUser = (email = `${randomUUID()}@example.test`) => prisma.user.create({ data: { normalizedEmail: email, displayName: "Synthetic recipient", passwordHash: "!" } });
async function issue(email = `${randomUUID()}@example.test`, organizationId = orgId) {
  const result = await service.invite(ownerId, organizationId, email, "member", "email-test");
  const delivery = await prisma.emailDelivery.findFirstOrThrow({ where: { invitationId: result.invitation.id } });
  const secret = await prisma.invitationDeliverySecret.findUniqueOrThrow({ where: { deliveryId: delivery.id } });
  const token = decryptInvitationToken(config, secret, secret);
  const event = await prisma.outboxEvent.findFirstOrThrow({ where: { emailDeliveryId: delivery.id } });
  const payload: OutboxJobPayload = { organizationId, eventId: event.id, version: 1 };
  jobs.push(payload);
  return { result, delivery, secret, token, event, payload, email, job: { name: outboxJobName, id: outboxJobId(payload), data: payload } };
}
const provision = (token: string) => request(app).post("/api/v1/auth/invitations/provision").set("Origin", origin)
  .send({ token, displayName: "Recipient", password });
const current = (id: string) => prisma.emailDelivery.findUniqueOrThrow({ where: { id } });
const repository = (send: EmailProvider["send"]) => createEmailRepository(pool, config, { send });
const submitted = async (): Promise<EmailOutcome> => ({ state: "submitted", messageId: randomUUID() });

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await redis.connect();
});
beforeEach(async () => {
  ownerId = (await addUser()).id;
  owners.push(ownerId);
  orgId = (await service.create(ownerId, `Mail ${randomUUID()}`, "email-test")).id;
});
afterAll(async () => {
  for (const payload of jobs) await bull.remove(outboxJobId(payload));
  await prisma.invitationDeliverySecret.deleteMany({ where: { invitation: { inviter: { userId: { in: owners } } } } });
  await Promise.all([queue.close(), notificationQueue.close(), bull.close(), pool.end(), prisma.$disconnect()]);
  redis.disconnect();
});

it("rejects unsupported invitation recipients and cancels queued mail after a testing-recipient change", async () => {
  const allowed = `${randomUUID()}@example.test`, excluded = `${randomUUID()}@example.test`;
  const restricted = { ...config, EMAIL_PROVIDER: "resend" as const, EMAIL_FROM: "onboarding@resend.dev",
    RESEND_TEST_SENDER_RECIPIENT: allowed };
  const restrictedService = createOrganizationService(prisma, restricted);
  await expect(restrictedService.invite(ownerId, orgId, excluded, "member", "email-test"))
    .rejects.toMatchObject({ code: "EMAIL_UNAVAILABLE" });
  expect(await prisma.invitation.count({ where: { organizationId: orgId, normalizedEmail: excluded } })).toBe(0);
  const issued = await restrictedService.invite(ownerId, orgId, allowed, "member", "email-test");
  expect(issued).not.toHaveProperty("token");
  const delivery = await prisma.emailDelivery.findFirstOrThrow({ where: { invitationId: issued.invitation.id } });
  const event = await prisma.outboxEvent.findFirstOrThrow({ where: { emailDeliveryId: delivery.id } });
  const data: OutboxJobPayload = { organizationId: orgId, eventId: event.id, version: 1 };
  const send = vi.fn(submitted);
  await createEmailRepository(pool, { ...restricted, RESEND_TEST_SENDER_RECIPIENT: excluded }, { send })
    .process({ name: outboxJobName, id: outboxJobId(data), data });
  expect(send).not.toHaveBeenCalled();
  expect(await current(delivery.id)).toMatchObject({ state: "cancelled", attempts: 0 });
  expect(await prisma.invitationDeliverySecret.findUnique({ where: { deliveryId: delivery.id } })).toBeNull();
});

it("commits digest, encrypted secret, identifier-only outbox and audit atomically without returning the token", async () => {
  const offer = await issue();
  expect(offer.result).not.toHaveProperty("token");
  expect(offer.secret.keyVersion).toBe("v1");
  expect(offer.secret.nonce).toHaveLength(12);
  expect(offer.event.payload).toEqual({ deliveryId: offer.delivery.id });
  const records = [offer.result, offer.event, await current(offer.delivery.id), await prisma.invitation.findUnique({ where: { id: offer.result.invitation.id } }),
    await prisma.auditEvent.findMany({ where: { subjectKey: offer.result.invitation.id } })];
  expect(JSON.stringify(records)).not.toContain(offer.token);
  expect(Buffer.from(offer.secret.ciphertext).includes(Buffer.from(offer.token))).toBe(false);
  const broken = createOrganizationService(prisma, { ...config, INVITATION_TOKEN_ENCRYPTION_KEYS: "{}" });
  const email = `${randomUUID()}@example.test`;
  await expect(broken.invite(ownerId, orgId, email, "member", "email-test")).rejects.toThrow();
  expect(await prisma.invitation.count({ where: { normalizedEmail: email } })).toBe(0);
});

it("commits one email invitation and its effects for concurrent equivalent recipients", async () => {
  const { id: organizationId } = await service.create(ownerId, `Parallel mail ${randomUUID()}`, "email-race-setup");
  const email = `${randomUUID()}@example.test`;
  const results = await Promise.allSettled([email, ` ${email.toUpperCase()} `].map((recipient, index) =>
    service.invite(ownerId, organizationId, recipient, "member", `email-issue-race-${index}`)));

  const successes = results.filter(result => result.status === "fulfilled");
  expect(successes).toHaveLength(1);
  expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409, code: "CONFLICT" } });
  const invitationId = successes[0]!.value.invitation.id;
  expect(await prisma.invitation.findMany({ where: { organizationId } })).toMatchObject([
    { id: invitationId, normalizedEmail: email, state: "pending", verificationMode: "email" },
  ]);
  expect(await prisma.auditEvent.findMany({ where: { organizationId, action: "invitation.created" } })).toMatchObject([
    { subjectKey: invitationId },
  ]);
  const deliveries = await prisma.emailDelivery.findMany({ where: { organizationId } });
  expect(deliveries).toMatchObject([{ invitationId, state: "pending" }]);
  const deliveryId = deliveries[0]!.id;
  expect(await prisma.invitationDeliverySecret.findMany({ where: { organizationId },
    select: { invitationId: true, deliveryId: true, keyVersion: true } })).toEqual([{ invitationId, deliveryId, keyVersion: "v1" }]);
  expect(await prisma.outboxEvent.findMany({ where: { organizationId } })).toMatchObject([
    { kind: "email.delivery_requested", payloadVersion: 1, emailDeliveryId: deliveryId, payload: { deliveryId } },
  ]);
});

it("rolls back invitation, audit, delivery, secret and outbox after a final outbox failure", async () => {
  const { id: organizationId } = await service.create(ownerId, `Rollback mail ${randomUUID()}`, "email-rollback-setup");
  const requestId = "email-issue-rollback";
  const broken = prisma.$extends({ query: { outboxEvent: {
    async create({ args, query }) {
      await query(args);
      throw new Error("Injected final invitation outbox failure");
    },
  } } });
  const faultyService = createOrganizationService(broken as unknown as PrismaClient, config);
  await expect(faultyService.invite(ownerId, organizationId, `${randomUUID()}@example.test`, "member", requestId))
    .rejects.toThrow("Injected final invitation outbox failure");

  const where = { organizationId };
  expect(await prisma.invitation.count({ where })).toBe(0);
  expect(await prisma.auditEvent.count({ where: { ...where, action: "invitation.created" } })).toBe(0);
  expect(await prisma.emailDelivery.count({ where })).toBe(0);
  expect(await prisma.invitationDeliverySecret.count({ where })).toBe(0);
  expect(await prisma.outboxEvent.count({ where })).toBe(0);
});

it("captures an actual SMTP invitation in Mailpit with the correct recipient and trusted fragment URL, then onboards without a session", async () => {
  const smtpPort = Number(process.env.TEST_MAILPIT_SMTP_PORT);
  const httpPort = Number(process.env.TEST_MAILPIT_HTTP_PORT);
  if (!smtpPort || !httpPort) throw new Error("Disposable Mailpit ports required");
  const offer = await issue();
  await createEmailRepository(pool, config, createMailpitProvider("127.0.0.1", smtpPort, 3000)).process(offer.job);
  expect(await current(offer.delivery.id)).toMatchObject({ state: "submitted", attempts: 1 });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } })).toBe(0);
  const list = await (await fetch(`http://127.0.0.1:${httpPort}/api/v1/messages`)).json() as { messages: Array<{ ID: string; To: Array<{ Address: string }> }> };
  const captured = list.messages.find(item => item.To.some(to => to.Address === offer.email));
  expect(captured).toBeDefined();
  const message = await (await fetch(`http://127.0.0.1:${httpPort}/api/v1/message/${captured!.ID}`)).json() as { Text: string; HTML: string };
  expect(message.Text).toContain(`${origin}/invitations/accept#${offer.token}`);
  expect(message.HTML).toContain(`${origin}/invitations/accept#${offer.token}`);
  expect(message.Text).not.toContain("?token=");
  const response = await provision(offer.token).expect(201, { provisioned: true });
  expect(response.headers["set-cookie"]).toBeUndefined();
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: offer.email } });
  expect(await verifyPassword(user.passwordHash, password)).toBe(true);
  expect(await prisma.membership.count({ where: { organizationId: orgId, userId: user.id, removedAt: null } })).toBe(1);
  expect(await prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  await provision(offer.token).expect(409);
  await request(app).post("/api/v1/auth/login").set("Origin", origin).send({ email: offer.email, password }).expect(200);
});

it("keeps existing-account acceptance and legacy manual acceptance while denying legacy provisioning without the explicit gate", async () => {
  const user = await addUser();
  const offer = await issue(user.normalizedEmail);
  await provision(offer.token).expect(409);
  await service.accept(user.id, offer.token, "email-test");
  const otherOrg = await service.create(ownerId, `Legacy ${randomUUID()}`, "email-test");
  const manual = await legacy.invite(ownerId, otherOrg.id, user.normalizedEmail, "member", "email-test");
  await expect(service.provision({ token: manual.token!, displayName: "Recipient", password }, "email-test", async () => {})).rejects.toMatchObject({ code: "INVITATION_UNAVAILABLE" });
  await legacy.accept(user.id, manual.token!, "email-test");
  const newManual = await legacy.invite(ownerId, otherOrg.id, `${randomUUID()}@example.test`, "member", "email-test");
  await provision(newManual.token!).expect(409);
});

it("rejects invalid, revoked and expired tokens and disallows cross-tenant issue, revoke and mismatched-account acceptance", async () => {
  await provision(randomBytes(32).toString("base64url")).expect(409);
  await provision("bad").expect(400);
  const revoked = await issue();
  await service.revoke(ownerId, orgId, revoked.result.invitation.id, "email-test");
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: revoked.delivery.id } })).toBe(0);
  await provision(revoked.token).expect(409);
  const expired = await issue();
  await pool.query("UPDATE invitations SET created_at=clock_timestamp()-interval '2 days', expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.result.invitation.id]);
  await provision(expired.token).expect(409);
  const stranger = await addUser();
  await expect(service.invite(stranger.id, orgId, `${randomUUID()}@example.test`, "member", "email-test")).rejects.toMatchObject({ status: 404 });
  await expect(service.revoke(stranger.id, orgId, expired.result.invitation.id, "email-test")).rejects.toMatchObject({ status: 404 });
  const other = await service.create(ownerId, `Other ${randomUUID()}`, "email-test");
  await expect(service.revoke(ownerId, other.id, expired.result.invitation.id, "email-test")).rejects.toMatchObject({ status: 404 });
  const pending = await issue();
  await expect(service.accept(stranger.id, pending.token, "email-test")).rejects.toMatchObject({ status: 404 });
  const wrongTenant = { ...pending.payload, organizationId: other.id };
  await expect(repository(submitted).process({ name: outboxJobName, id: outboxJobId(wrongTenant), data: wrongTenant })).rejects.toThrow("EMAIL_EVENT_INVALID");
});

it("serializes concurrent provisioning and revocation, and rolls back account creation on audit failure", async () => {
  const offer = await issue();
  const accept = () => service.provision({ token: offer.token, displayName: "Recipient", password }, "email-test", async () => {});
  const results = await Promise.allSettled([accept(), accept()]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(await prisma.user.count({ where: { normalizedEmail: offer.email } })).toBe(1);
  const race = await issue();
  const outcomes = await Promise.allSettled([
    service.provision({ token: race.token, displayName: "Recipient", password }, "email-test", async () => {}),
    service.revoke(ownerId, orgId, race.result.invitation.id, "email-test"),
  ]);
  expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const failing = await issue();
  await expect(service.provision({ token: failing.token, displayName: "Recipient", password }, "", async () => {})).rejects.toThrow();
  expect(await prisma.user.count({ where: { normalizedEmail: failing.email } })).toBe(0);
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: failing.result.invitation.id } })).toMatchObject({ state: "pending" });
});

it("atomically resolves duplicate accounts across organizations without overwriting credentials", async () => {
  const email = `${randomUUID()}@example.test`;
  const other = await service.create(ownerId, `Concurrent ${randomUUID()}`, "email-test");
  const a = await issue(email); const b = await issue(email, other.id);
  const outcomes = await Promise.allSettled([a, b].map(offer => service.provision({ token: offer.token, displayName: "Recipient", password }, "email-test", async () => {})));
  expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: email } });
  expect(user).toMatchObject({ identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only",
    emailVerifiedAt: null, emailVerificationMethod: null });
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(1);
  expect(await prisma.auditEvent.count({ where: { action: "user.created", subjectKey: user.id } })).toBe(1);
});

it("records mailbox proof only when redeeming a newly trusted invitation to create the account", async () => {
  const trusted = createOrganizationService(prisma, { ...config, NODE_ENV: "production", EMAIL_PROVIDER: "resend",
    TRUST_INVITATION_MAILBOX_PROOF: true });
  const issueTrusted = async (email: string) => {
    const offer = await trusted.invite(ownerId, orgId, email, "member", "trusted-invitation");
    const delivery = await prisma.emailDelivery.findFirstOrThrow({ where: { invitationId: offer.invitation.id } });
    const encrypted = await prisma.invitationDeliverySecret.findUniqueOrThrow({ where: { deliveryId: delivery.id } });
    expect(offer.token).toBeUndefined();
    return decryptInvitationToken(config, encrypted, encrypted);
  };
  const email = `${randomUUID()}@example.test`;
  const token = await issueTrusted(email);
  expect(await prisma.user.count({ where: { normalizedEmail: email } })).toBe(0);
  await trusted.provision({ token, password, displayName: "Trusted fixture" }, "trusted-redeem", async () => {});
  expect(await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: email } })).toMatchObject({
    identityOrigin: "email_invitation", emailVerificationMethod: "email_invitation",
    emailVerifiedAt: expect.any(Date), emailRecoveryPolicy: "verified_email",
  });
  const legacy = await addUser();
  await trusted.accept(legacy.id, await issueTrusted(legacy.normalizedEmail), "trusted-existing");
  expect(await prisma.user.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({
    identityOrigin: "legacy", emailRecoveryPolicy: "review_required", emailVerifiedAt: null,
  });
  const earlier = await issue();
  await trusted.provision({ token: earlier.token, password, displayName: "Earlier fixture" }, "trusted-earlier", async () => {});
  expect(await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: earlier.email } })).toMatchObject({
    identityOrigin: "legacy", emailRecoveryPolicy: "review_required", emailVerifiedAt: null,
  });
});

it("rotates live ciphertext in bounded batches and decrypts retained old versions; removed keys fail closed", async () => {
  const offer = await issue();
  const rotated = { ...config, INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v2" };
  const repo = createEmailRepository(pool, rotated, { send: submitted });
  while (await repo.rotateSecrets(2)) { /* small transactions */ }
  const secret = await prisma.invitationDeliverySecret.findUniqueOrThrow({ where: { deliveryId: offer.delivery.id } });
  expect(secret.keyVersion).toBe("v2");
  expect(decryptInvitationToken(rotated, secret, secret)).toBe(offer.token);
  expect(await prisma.invitationDeliverySecret.count({ where: { keyVersion: "v1" } })).toBe(0);
  await repo.process(offer.job);
  expect(await current(offer.delivery.id)).toMatchObject({ state: "submitted" });
  const unavailable = await issue();
  await createEmailRepository(pool, { ...config, INVITATION_TOKEN_ENCRYPTION_KEYS: "{}" }, { send: submitted }).process(unavailable.job);
  expect(await current(unavailable.delivery.id)).toMatchObject({ state: "failed", errorCode: "secret_unavailable" });
});

it("handles duplicate jobs using durable state and refuses malformed jobs", async () => {
  const offer = await issue();
  const send = vi.fn(submitted);
  const repo = repository(send);
  await Promise.all([repo.process(offer.job), repo.process(offer.job)]);
  await repo.process(offer.job);
  expect(send).toHaveBeenCalledTimes(1);
  await expect(repo.process({ ...offer.job, id: "wrong" })).rejects.toThrow("EMAIL_JOB_INVALID");
  expect(await current(offer.delivery.id)).toMatchObject({ attempts: 1, state: "submitted" });
});

it("uses the same idempotency key through bounded retry and backoff and clears secrets at exhaustion", async () => {
  expect(emailRetryDelays).toEqual([30000, 120000, 600000, 1800000, 7200000, 21600000, 43200000]);
  const offer = await issue();
  const send = vi.fn<EmailProvider["send"]>().mockResolvedValue({ state: "retry", code: "provider_rate_limited", retryAfterMs: 45000 });
  const repo = repository(send);
  await repo.process(offer.job);
  const first = await current(offer.delivery.id);
  expect(first).toMatchObject({ state: "pending", attempts: 1 });
  expect(first.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(40000);
  await repo.process(offer.job);
  expect(send).toHaveBeenCalledTimes(1);
  for (let attempt = 2; attempt <= 8; attempt++) {
    await pool.query("UPDATE email_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE id=$1", [offer.delivery.id]);
    await repo.process(offer.job);
  }
  expect(send).toHaveBeenCalledTimes(8);
  for (const args of send.mock.calls) expect(args[0]).toMatchObject({ idempotencyKey: offer.delivery.idempotencyKey });
  expect(await current(offer.delivery.id)).toMatchObject({ state: "failed", attempts: 8, errorCode: "retry_exhausted" });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } })).toBe(0);
});

it("keeps ambiguous outcomes unknown across restart without resending, and deletes expired retry secrets", async () => {
  const offer = await issue();
  const send = vi.fn<EmailProvider["send"]>().mockResolvedValue({ state: "unknown", code: "provider_outcome_unknown" });
  await repository(send).process(offer.job);
  await repository(send).process(offer.job);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await current(offer.delivery.id)).toMatchObject({ state: "unknown", errorCode: "provider_outcome_unknown" });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } })).toBe(1);
  await pool.query("UPDATE invitation_delivery_secrets SET expires_at=clock_timestamp()-interval '1 second', created_at=clock_timestamp()-interval '2 seconds' WHERE delivery_id=$1", [offer.delivery.id]);
  await repository(send).sweep();
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } })).toBe(0);
  await service.revoke(ownerId, orgId, offer.result.invitation.id, "email-test");
  const replacement = await issue(offer.email);
  expect(replacement.token).not.toBe(offer.token);
  await provision(offer.token).expect(409);
  await repository(submitted).process(replacement.job);
  expect(await current(replacement.delivery.id)).toMatchObject({ state: "submitted", attempts: 1 });
});

it("recovers an interrupted sending lease as unknown and fences late results", async () => {
  const offer = await issue();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async (): Promise<EmailOutcome> => { started(); await blocked; return submitted(); });
  const first = repository(send).process(offer.job);
  await entered;
  await pool.query("UPDATE email_deliveries SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [offer.delivery.id]);
  await repository(send).process(offer.job);
  release(); await first;
  expect(send).toHaveBeenCalledTimes(1);
  expect(await current(offer.delivery.id)).toMatchObject({ state: "unknown", errorCode: "worker_interrupted", providerMessageId: null });
});

it("recovers exhausted dispatch and expired sending leases without requiring another queue job", async () => {
  const exhausted = await issue();
  await pool.query("UPDATE outbox_events SET state='failed', completed_at=clock_timestamp(), error_code='QUEUE_UNAVAILABLE' WHERE id=$1", [exhausted.event.id]);
  const interrupted = await issue();
  await pool.query(`UPDATE email_deliveries SET state='sending', attempts=1, lease_token=gen_random_uuid(),
    lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [interrupted.delivery.id]);
  const send = vi.fn(submitted);
  await repository(send).sweep();
  expect(await current(exhausted.delivery.id)).toMatchObject({ state: "failed", errorCode: "dispatch_failed" });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: exhausted.delivery.id } })).toBe(0);
  expect(await current(interrupted.delivery.id)).toMatchObject({ state: "unknown", errorCode: "worker_interrupted" });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: interrupted.delivery.id } })).toBe(1);
  expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: interrupted.event.id } })).toMatchObject({ state: "completed" });
  expect(send).not.toHaveBeenCalled();
});

it.each(["expired", "revoked", "archived", "sponsor"])("cancels an invitation in the %s case before provider access", async mode => {
  const send = vi.fn(submitted);
  const repo = repository(send);
  const offer = await issue();
  if (mode === "expired") await pool.query("UPDATE invitations SET created_at=clock_timestamp()-interval '2 days', expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [offer.result.invitation.id]);
  if (mode === "revoked") await service.revoke(ownerId, orgId, offer.result.invitation.id, "email-test");
  if (mode === "archived") await prisma.organization.update({ where: { id: orgId }, data: { archivedAt: new Date() } });
  if (mode === "sponsor") await prisma.membership.updateMany({ where: { organizationId: orgId }, data: { role: "manager" } });
  await repo.process(offer.job);
  expect(await current(offer.delivery.id)).toMatchObject({ state: "cancelled", attempts: 0 });
  expect(await prisma.invitationDeliverySecret.count({ where: { deliveryId: offer.delivery.id } })).toBe(0);
  await provision(offer.token).expect(409);
  expect(send).not.toHaveBeenCalled();
});

it("fails permanent rejection and deadline exhaustion without leaking errors or calling the provider after the deadline", async () => {
  const permanent = await issue();
  await repository(async () => ({ state: "failed", code: "provider_rejected" })).process(permanent.job);
  expect(await current(permanent.delivery.id)).toMatchObject({ state: "failed", attempts: 1, errorCode: "provider_rejected" });
  const deadline = await issue();
  await pool.query("UPDATE email_deliveries SET created_at=clock_timestamp()-interval '23 hours' WHERE id=$1", [deadline.delivery.id]);
  const send = vi.fn(submitted);
  await repository(send).process(deadline.job);
  expect(send).not.toHaveBeenCalled();
  expect(await current(deadline.delivery.id)).toMatchObject({ state: "failed", attempts: 0 });
});

it("routes an outbox job through Redis to a restarted email worker without using the notification queue", async () => {
  // Other synthetic deliveries are held so this checks a single explicit event.
  await pool.query("UPDATE outbox_events SET next_attempt_at='infinity' WHERE state='pending'");
  const offer = await issue();
  const send = vi.fn(submitted);
  const repo = repository(send);
  const createWorker = () => new Worker(emailQueueName, job => repo.process(job), { connection, concurrency: 1 });
  const stopped = createWorker(); await stopped.waitUntilReady(); await stopped.close();
  const dispatcher = createDispatcher(redisConfig, createOutboxRepository(pool), notificationQueue, () => {}, queue);
  await dispatcher.tick(new AbortController().signal);
  expect(await bull.getJob(outboxJobId(offer.payload))).toBeDefined();
  const restarted = createWorker();
  try {
    await vi.waitFor(async () => { expect((await current(offer.delivery.id)).state).toBe("submitted"); }, { timeout: 10000 });
    await (await bull.getJob(outboxJobId(offer.payload)))!.retry("completed", { resetAttemptsMade: true });
    await vi.waitFor(async () => { expect(await (await bull.getJob(outboxJobId(offer.payload)))!.getState()).toBe("completed"); }, { timeout: 10000 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: offer.event.id } })).toMatchObject({ state: "completed" });
  } finally { await restarted.close(); }
});

it("does not return a production token through authenticated owner issuance and enforces CSRF", async () => {
  const production = { ...config, NODE_ENV: "production" as const, EMAIL_PROVIDER: "resend" as const };
  const sessionId = randomUUID();
  const proof = createHmac("sha256", Buffer.from(apiConfig.AUTH_JWT_SECRET, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  const application = createApp(checks, () => true, { prisma, redis, ensureRedisReady: async () => { await redis.ping(); },
    config: { ...apiConfig, NODE_ENV: "production" }, integrations: production,
    sessions: { authenticate: async () => ({ identity: { id: ownerId }, sessionId }) } as unknown as typeof sessions });
  const path = `/api/v1/organizations/${orgId}/invitations`;
  await request(application).post(path).set("Cookie", "ws_access=synthetic").set("Origin", origin).send({ email: `${randomUUID()}@example.test`, role: "member" }).expect(403);
  const response = await request(application).post(path).set("Cookie", [`ws_access=synthetic`, `ws_csrf=${proof}`])
    .set("X-CSRF-Token", proof).set("Origin", origin).send({ email: `${randomUUID()}@example.test`, role: "member" }).expect(201);
  expect(response.body).not.toHaveProperty("token");
  expect(response.body.invitation).not.toHaveProperty("tokenDigest");
  const disabled = createApp(checks, () => true, { prisma, redis, ensureRedisReady: async () => { await redis.ping(); },
    config: { ...apiConfig, NODE_ENV: "production" },
    sessions: { authenticate: async () => ({ identity: { id: ownerId }, sessionId }) } as unknown as typeof sessions });
  const legacyResponse = await request(disabled).post(path).set("Cookie", [`ws_access=synthetic`, `ws_csrf=${proof}`])
    .set("X-CSRF-Token", proof).set("Origin", origin).send({ email: `${randomUUID()}@example.test`, role: "member" }).expect(201);
  expect(legacyResponse.body).not.toHaveProperty("token");
});
