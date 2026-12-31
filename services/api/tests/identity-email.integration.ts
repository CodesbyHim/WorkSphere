import { createHash, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { Webhook } from "svix";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment, type IntegrationEnvironment } from "../src/config/integrations.js";
import { createEmailRepository } from "../src/email/repository.js";
import { createIdentityEmailRuntime } from "../src/email/identity-intake.js";
import { createMailpitProvider } from "../src/email/mailpit.js";
import type { EmailProvider } from "../src/email/provider.js";
import { createProviderAdmission } from "../src/email/provider-admission.js";
import { createWebhookRepository } from "../src/email/webhooks.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createIdentityChallengePolicy } from "../src/identity/challenge-policy.js";
import { createIdentityChallengeSecrets } from "../src/identity/challenge-secrets.js";
import { createSessionService } from "../src/identity/sessions.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { emailQueueName, outboxJobId, outboxJobName, outboxJobPayload, type DispatchJobPayload, type IdentityOutboxJob } from "../src/outbox/contract.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const pool = new Pool({ connectionString: url.href, max: 12 });
const db = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
const port = Number(process.env.TEST_REDIS_PORT), password = process.env.TEST_REDIS_PASSWORD;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !password) throw new Error("Disposable Redis required.");
const connection = { host: "127.0.0.1", port, password };
const redis = new Redis({ ...connection, lazyConnect: true });
const redisConfig = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "unused", REDIS_PORT: String(port), REDIS_PASSWORD: password });
const origin = "http://localhost:3000";
const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
const signatureSecret = `whsec_${Buffer.alloc(32, 48).toString("base64").replace(/=+$/, "")}`;
const integrations = (provider: "mailpit" | "resend") => {
  const parsed = parseIntegrationEnvironment({
    NODE_ENV: "test", EMAIL_PROVIDER: provider, EMAIL_FROM: "sender@example.test", FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin,
    INVITATION_VERIFICATION_MODE: "email", INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: key(45) }),
    INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1", RESEND_API_KEY: "re_syntheticcredential000", RESEND_WEBHOOK_SIGNING_SECRET: signatureSecret,
    EMAIL_DELIVERY_RETENTION_DAYS: "1", WEBHOOK_DETAIL_RETENTION_DAYS: "1",
  });
  if (!parsed.success) throw new Error("Invalid identity email fixture.");
  return parsed.data;
};
const mailpit = integrations("mailpit"), resend = integrations("resend");
const secrets = createIdentityChallengeSecrets({
  fingerprints: { currentVersion: "v1", versions: { v1: key(46) } },
  encryption: { currentVersion: "v1", versions: { v1: key(47) } },
});
const runtime = (config = mailpit, enabled = true) => createIdentityEmailRuntime(db, config, { enabled, secrets }, async () => true);
const recipient = () => `${randomUUID()}@example.test`;
const addUser = () => db.user.create({ data: { normalizedEmail: recipient(), displayName: "Synthetic recipient", passwordHash: "!",
  emailVerifiedAt: new Date(), emailVerificationMethod: "authenticated_challenge", emailRecoveryPolicy: "verified_email" } });
const job = (eventId: string, kind: IdentityOutboxJob["kind"]) => {
  const data = { eventId, kind, scope: "identity", version: 2 } as const;
  return { name: outboxJobName, id: outboxJobId(data), data };
};
const success = (): EmailProvider => ({ send: async () => ({ state: "submitted", messageId: randomUUID() }) });
type Intake = Parameters<ReturnType<typeof runtime>["enqueueIntake"]>[1];
async function intake(input: Intake, config = mailpit, identity = runtime(config)) {
  const row = await db.$transaction(tx => identity.enqueueIntake(tx, input));
  if (!row) throw new Error("Expected identity intake.");
  const source = await db.outboxEvent.findUniqueOrThrow({ where: { identityIntakeId: row.id } });
  return { identity, row, source, intakeJob: job(source.id, "identity.email_intake") };
}
async function deliverable(input: Intake, config: IntegrationEnvironment = mailpit) {
  const request = await intake(input, config);
  const repository = createEmailRepository(pool, config, success(), { identity: request.identity });
  await repository.process(request.intakeJob);
  const proof = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: request.row.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: proof.id } });
  const outbox = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
  return { ...request, proof, delivery, outbox, sendJob: job(outbox.id, "identity.email_delivery") };
}

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await redis.connect();
});
afterAll(async () => { redis.disconnect(); await db.$disconnect(); await pool.end(); });

it("suppresses queued identity mail under the current recipient restrictions", async () => {
  const email = recipient();
  const pending = await intake({ purpose: "registration", email }, resend);
  const queued = await deliverable({ purpose: "registration", email: recipient() }, resend);
  const restricted = { ...resend, REGISTRATION_ALLOWED_RECIPIENTS: new Set([recipient()]) };
  const send = vi.fn(success().send);
  const repository = createEmailRepository(pool, restricted, { send }, { identity: runtime(restricted) });
  await repository.process(pending.intakeJob);
  await repository.process(queued.sendJob);
  expect(send).not.toHaveBeenCalled();
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: pending.row.id } })).toMatchObject({
    status: "suppressed", recipientCiphertext: null,
  });
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: queued.delivery.id } })).toMatchObject({
    state: "cancelled", attempts: 0,
  });
  expect(await db.identityDeliverySecret.findUnique({ where: { deliveryId: queued.delivery.id } })).toBeNull();
});

it.runIf(process.env.TEST_IDENTITY_EMAIL_UPGRADE === "1")("retains a previous-schema invitation and v1 dispatch payload", async () => {
  const old = await db.outboxEvent.findUniqueOrThrow({ where: { id: "00000000-0000-4000-8000-000000000956" },
    include: { emailDelivery: { include: { invitation: true } } } });
  expect(old).toMatchObject({ scope: "tenant", payloadVersion: 1, emailDelivery: { scope: "tenant",
    invitation: { verificationMode: "email", normalizedEmail: "delivery-legacy@example.test" } } });
  expect(outboxJobPayload.safeParse({ organizationId: old.organizationId, eventId: old.id, version: 1 }).success).toBe(true);
  await pool.query("UPDATE outbox_events SET next_attempt_at='infinity' WHERE id=$1", [old.id]);
});

it("dispatches identity intake and delivery through the existing Redis queue and sends through Mailpit", async () => {
  const smtp = Number(process.env.TEST_MAILPIT_SMTP_PORT), http = Number(process.env.TEST_MAILPIT_HTTP_PORT);
  if (!smtp || !http) throw new Error("Disposable Mailpit ports required.");
  const email = recipient();
  const queued = await intake({ purpose: "registration", email });
  const emailQueue = createOutboxQueue(redisConfig, emailQueueName);
  const notifications = createOutboxQueue(redisConfig);
  const bull = new Queue<DispatchJobPayload>(emailQueueName, { connection });
  const held = await pool.connect();
  const repo = createEmailRepository(pool, mailpit, createMailpitProvider("127.0.0.1", smtp, 3000), { identity: queued.identity });
  const dispatcher = createDispatcher(redisConfig, createOutboxRepository(pool), notifications, () => {}, emailQueue);
  const active = new AbortController();
  try {
    await held.query("BEGIN");
    await held.query("SELECT id FROM outbox_events WHERE id<>$1 FOR UPDATE", [queued.source.id]);
    await dispatcher.tick(active.signal);
    const intakeJob = await bull.getJob(queued.intakeJob.id);
    expect(intakeJob?.data).toEqual(queued.intakeJob.data);
    await repo.process(intakeJob!);
    const proof = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: queued.row.id } });
    const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: proof.id } });
    const secret = await db.identityDeliverySecret.findUniqueOrThrow({ where: { deliveryId: delivery.id } });
    const token = secrets.decryptDeliveryToken({ deliveryId: delivery.id, challengeId: proof.id, purpose: "registration" }, secret);
    const send = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
    const sendJob = job(send.id, "identity.email_delivery");
    expect(send).toMatchObject({ scope: "identity", organizationId: null, payload: { deliveryId: delivery.id } });
    expect(JSON.stringify([delivery, send, queued.source, sendJob])).not.toContain(token);
    expect(JSON.stringify([delivery, send, queued.source, sendJob])).not.toContain(email);
    await dispatcher.tick(active.signal);
    const fromQueue = await bull.getJob(sendJob.id);
    await repo.process(fromQueue!);
    expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({ state: "submitted", attempts: 1 });
    expect(await db.identityDeliverySecret.count({ where: { deliveryId: delivery.id } })).toBe(0);
    const inbox = `http://127.0.0.1:${http}/api/v1`;
    const list = await (await fetch(`${inbox}/messages`)).json() as { messages: Array<{ ID: string; To: Array<{ Address: string }> }> };
    const messageId = list.messages.find(item => item.To.some(to => to.Address === email))?.ID;
    expect(messageId).toBeDefined();
    const message = await (await fetch(`${inbox}/message/${messageId}`)).json() as { Text: string; HTML: string };
    expect(message.Text).toContain(`${origin}/register/verify#${token}`);
    expect(message.HTML).toContain(`${origin}/register/verify#${token}`);
    expect(message.Text).not.toContain("?token=");
    expect(await db.user.count({ where: { normalizedEmail: email } })).toBe(0);
    await bull.remove(sendJob.id);
  } finally {
    try { await held.query("ROLLBACK"); } finally { held.release(); }
    await bull.remove(queued.intakeJob.id);
    await Promise.all([emailQueue.close(), notifications.close(), bull.close()]);
  }
});

it("issues one challenge across concurrent requests and duplicate jobs and preserves the usable proof", async () => {
  const email = recipient();
  const requests = await Promise.all([intake({ purpose: "registration", email }), intake({ purpose: "registration", email })]);
  const repo = createEmailRepository(pool, mailpit, success(), { identity: requests[0].identity });
  await Promise.all([requests[0], requests[0], requests[1]].map(item => repo.process(item.intakeJob)));
  const proofs = await db.identityChallenge.findMany({ where: { intakeId: { in: requests.map(item => item.row.id) } } });
  expect(proofs).toHaveLength(1);
  expect(proofs[0]).toMatchObject({ consumedAt: null, invalidatedAt: null });
  expect(await db.emailDelivery.count({ where: { challengeId: proofs[0].id } })).toBe(1);
  expect(await db.identityEmailRequest.count({ where: { id: { in: requests.map(item => item.row.id) }, status: "suppressed" } })).toBe(1);
});

it("uses purpose-specific links and cancels proof delivery after credential changes or invalidation", async () => {
  const account = await addUser();
  const reset = await deliverable({ purpose: "password_reset", email: account.normalizedEmail });
  const verify = await deliverable({ purpose: "verify_existing_email", email: account.normalizedEmail, userId: account.id, credentialVersion: 0 });
  const send = vi.fn(success().send);
  const repo = createEmailRepository(pool, mailpit, { send }, { identity: verify.identity });
  await repo.process(verify.sendJob);
  expect(send.mock.calls[0][0].text).toContain(`${origin}/account/verify-email#`);
  await db.user.update({ where: { id: account.id }, data: { credentialVersion: { increment: 1 } } });
  await repo.process(reset.sendJob);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: reset.delivery.id } })).toMatchObject({ state: "cancelled", attempts: 0 });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: reset.delivery.id } })).toBe(0);

  const other = await addUser();
  const ready = await deliverable({ purpose: "password_reset", email: other.normalizedEmail });
  await repo.process(ready.sendJob);
  expect(send.mock.calls[1][0].text).toContain(`${origin}/reset-password#`);
});

it("reuses the delivery identity across retries and erases secrets after an ambiguous result", async () => {
  const item = await deliverable({ purpose: "registration", email: recipient() });
  const send = vi.fn<EmailProvider["send"]>().mockResolvedValueOnce({ state: "retry", code: "provider_unavailable" })
    .mockRejectedValueOnce(new Error("synthetic uncertain result"));
  const repo = createEmailRepository(pool, mailpit, { send }, { identity: item.identity });
  await repo.process(item.sendJob);
  const pending = await db.emailDelivery.findUniqueOrThrow({ where: { id: item.delivery.id } });
  expect(pending).toMatchObject({ state: "pending", attempts: 1 });
  expect(pending.nextAttemptAt.getTime() - pending.updatedAt.getTime()).toBeGreaterThan(29_000);
  await db.emailDelivery.update({ where: { id: pending.id }, data: { nextAttemptAt: new Date() } });
  await repo.process(item.sendJob);
  await repo.process(item.sendJob);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0]);
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ state: "unknown", attempts: 2 });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: pending.id } })).toBe(0);
});

it("rejects mixed scope and tampered delivery secrets", async () => {
  const first = await deliverable({ purpose: "registration", email: recipient() });
  const other = await deliverable({ purpose: "registration", email: recipient() });
  await expect(db.$executeRaw`UPDATE outbox_events SET scope='tenant' WHERE id=${first.outbox.id}::uuid`).rejects.toThrow();
  await expect(db.$executeRaw`UPDATE identity_delivery_secrets SET challenge_id=${other.proof.id}::uuid
    WHERE delivery_id=${first.delivery.id}::uuid`).rejects.toThrow();
  const fromOther = await db.identityDeliverySecret.findUniqueOrThrow({ where: { deliveryId: other.delivery.id } });
  await db.identityDeliverySecret.update({ where: { deliveryId: first.delivery.id }, data: {
    nonce: fromOther.nonce, ciphertext: fromOther.ciphertext,
  } });
  const send = vi.fn(success().send);
  await createEmailRepository(pool, mailpit, { send }, { identity: first.identity }).process(first.sendJob);
  expect(send).not.toHaveBeenCalled();
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: first.delivery.id } })).toMatchObject({ state: "failed", errorCode: "secret_unavailable" });
});

it("sends one token-free notice per credential mutation and applies signed identity callbacks idempotently", async () => {
  const user = await addUser();
  const audit = await db.auditEvent.create({ data: { actorKind: "user", actorUserId: user.id, action: "user.password_changed",
    subjectType: "user", subjectKey: user.id, requestId: randomUUID() } });
  const identity = runtime(resend);
  const input = { auditId: audit.id, userId: user.id, kind: "password_change_notice" } as const;
  const id = await db.$transaction(tx => identity.enqueueNotice(tx, input));
  expect(id).not.toBeNull();
  expect(await db.$transaction(tx => identity.enqueueNotice(tx, input))).toBe(id);
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: id! } });
  const messageId = randomUUID();
  const send = vi.fn<EmailProvider["send"]>().mockResolvedValue({ state: "submitted", messageId });
  await createEmailRepository(pool, resend, { send }, { identity }).process(job(event.id, "identity.email_delivery"));
  expect(send.mock.calls[0][0].text).toContain("password was changed");
  expect(send.mock.calls[0][0].text).not.toContain("http");
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: id! } })).toBe(0);

  const env = parseEnvironment({ POSTGRES_PASSWORD: "w", REDIS_PASSWORD: "r", AUTH_JWT_SECRET: key(49), AUTH_TRUSTED_ORIGIN: origin });
  if (!env.success) throw new Error("Invalid identity webhook fixture.");
  const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true,
    { config: env.data, integrations: resend, redis, ensureRedisReady: async () => { await redis.ping(); },
      sessions: createSessionService(db, env.data.AUTH_JWT_SECRET), prisma: db });
  const now = new Date(), eventId = randomUUID();
  const body = JSON.stringify({ type: "email.delivered", created_at: now.toISOString(), data: { email_id: messageId } });
  const sign = new Webhook(signatureSecret).sign(eventId, now, body);
  const post = (signature: string) => request(app).post("/api/v1/webhooks/resend").set("Content-Type", "application/json")
    .set("svix-id", eventId).set("svix-timestamp", String(Math.floor(now.getTime() / 1000))).set("svix-signature", signature).send(body);
  await post("v1,invalid").expect(401);
  await post(sign).expect(204);
  await post(sign).expect(204);
  const callback = await db.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: {
    provider: "resend", eventIdDigest: createHash("sha256").update(eventId).digest("hex"),
  } } });
  expect(callback).toMatchObject({ scope: "identity", organizationId: null, deliveryId: id });
  const outbox = await db.outboxEvent.findUniqueOrThrow({ where: { identityWebhookId: callback.id } });
  const webhook = createWebhookRepository(pool, resend);
  await webhook.process(job(outbox.id, "identity.email_webhook"));
  await webhook.process(job(outbox.id, "identity.email_webhook"));
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: id! } })).toMatchObject({ state: "delivered" });
  expect(await db.notificationTarget.count({ where: { sourceEventId: { in: [outbox.id, event.id] } } })).toBe(0);
});

it("reserves independent invitation and recovery capacity in the shared provider window", async () => {
  await redis.del("email-provider:{mailpit}");
  const admit = createProviderAdmission(redis, "mailpit", async () => { await redis.ping(); },
    { invitations: 1, recovery: 1, otherIdentity: 1 });
  const other = await Promise.all(Array.from({ length: 6 }, () => admit("registration")));
  expect(other.filter(Boolean)).toHaveLength(1);
  expect(await admit("invitation")).toBe(true);
  expect(await admit("password_reset")).toBe(true);
  expect(await admit("invitation")).toBe(false);
  expect(await admit("password_reset")).toBe(false);
  const unavailable = createProviderAdmission(redis, "mailpit", async () => { throw new Error("Synthetic Redis outage."); });
  await expect(unavailable("password_reset")).resolves.toBe(false);
});

it("suppresses stale reset intake and skips provider work when proof lifetime is too short", async () => {
  const account = await addUser();
  const stale = await intake({ purpose: "password_reset", email: account.normalizedEmail });
  await db.$executeRaw`UPDATE users SET credential_version=credential_version+1,credential_changed_at=clock_timestamp()
    WHERE id=${account.id}::uuid`;
  const send = vi.fn(success().send);
  await createEmailRepository(pool, mailpit, { send }, { identity: stale.identity }).process(stale.intakeJob);
  expect(await db.identityEmailRequest.findUniqueOrThrow({ where: { id: stale.row.id } })).toMatchObject({ status: "suppressed", recipientCiphertext: null });
  expect(await db.identityChallenge.count({ where: { intakeId: stale.row.id } })).toBe(0);

  const short = createIdentityEmailRuntime(db, mailpit, {
    enabled: true, secrets, policy: createIdentityChallengePolicy({ registrationTtlSeconds: 180 }),
  }, async () => true);
  const pending = await intake({ purpose: "registration", email: recipient() }, mailpit, short);
  const repo = createEmailRepository(pool, mailpit, { send }, { identity: short });
  await repo.process(pending.intakeJob);
  const proof = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: pending.row.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: proof.id } });
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
  await repo.process(job(event.id, "identity.email_delivery"));
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id: delivery.id } })).toMatchObject({ state: "failed", attempts: 0 });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: delivery.id } })).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("reclaims expired proof ciphertext and makes delayed sends harmless", async () => {
  const identity = createIdentityEmailRuntime(db, mailpit, {
    enabled: true, secrets, policy: createIdentityChallengePolicy({ registrationTtlSeconds: 2 }),
  }, async () => true);
  const pending = await intake({ purpose: "registration", email: recipient() }, mailpit, identity);
  const send = vi.fn(success().send);
  const repo = createEmailRepository(pool, mailpit, { send }, { identity });
  await repo.process(pending.intakeJob);
  const proof = await db.identityChallenge.findUniqueOrThrow({ where: { intakeId: pending.row.id } });
  const delivery = await db.emailDelivery.findUniqueOrThrow({ where: { challengeId: proof.id } });
  const outbox = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: delivery.id } });
  await pool.query("SELECT pg_sleep_until($1::timestamptz + interval '10 milliseconds')", [proof.expiresAt]);
  await repo.sweep();
  expect(await db.identityChallenge.findUniqueOrThrow({ where: { id: proof.id } })).toMatchObject({
    invalidatedAt: expect.any(Date), recipientCiphertext: null, tokenDigest: null,
  });
  expect(await db.identityDeliverySecret.count({ where: { deliveryId: delivery.id } })).toBe(0);
  await repo.process(job(outbox.id, "identity.email_delivery"));
  expect(send).not.toHaveBeenCalled();
}, 10_000);

it("compacts an aged identity submission and retires its outbox without reopening the notice", async () => {
  const user = await addUser(), identity = runtime(resend);
  // Previously submitted fixture, aged relative to the local database clock.
  const past = new Date(Date.now() - 8 * 86_400_000), id = randomUUID();
  const audit = await db.auditEvent.create({ data: { actorKind: "system", action: "user.password_reset", subjectType: "user",
    subjectKey: user.id, occurredAt: past, requestId: randomUUID() } });
  const fingerprint = secrets.recipientFingerprint(user.normalizedEmail);
  await db.$transaction(async tx => {
    await tx.emailDelivery.create({ data: {
      id, scope: "identity", kind: "password_reset_notice", provider: "resend", idempotencyKey: `identity-mail-${id}`,
      identitySender: resend.EMAIL_FROM, identityOrigin: origin, createdAt: past, sendDeadline: new Date(past.getTime() + 86_400_000),
      mutationAuditId: audit.id, noticeUserId: user.id, noticeFingerprint: fingerprint.recipientFingerprint,
      noticeFingerprintVersion: fingerprint.fingerprintKeyVersion,
    } });
    await tx.outboxEvent.create({ data: { scope: "identity", kind: "identity.email_delivery", payloadVersion: 2,
      identityDeliveryId: id, payload: { deliveryId: id }, createdAt: past, state: "completed", completedAt: past } });
    await tx.emailDelivery.update({ where: { id }, data: { state: "sending", attempts: 1, leaseToken: randomUUID(),
      leaseUntil: new Date(past.getTime() + 60_000) } });
    await tx.emailDelivery.update({ where: { id }, data: { state: "submitted", submittedAt: past,
      providerMessageId: randomUUID(), leaseToken: null, leaseUntil: null } });
  });
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { identityDeliveryId: id } });
  const send = vi.fn(success().send);
  const repo = createEmailRepository(pool, resend, { send }, { identity });
  await repo.sweep();
  expect(await db.emailDelivery.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "compacted",
    submittedAt: null, providerMessageId: null, noticeFingerprint: null, mutationAuditId: audit.id });
  expect(await db.outboxEvent.findUnique({ where: { id: event.id } })).toBeNull();
  await repo.process(job(event.id, "identity.email_delivery"));
  expect(send).not.toHaveBeenCalled();
  expect(await db.$transaction(tx => identity.enqueueNotice(tx, {
    auditId: audit.id, userId: user.id, kind: "password_reset_notice",
  }))).toBe(id);
});
