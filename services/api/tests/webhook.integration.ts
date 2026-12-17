import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { Webhook } from "svix";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createEmailRepository } from "../src/email/repository.js";
import { createWebhookRepository } from "../src/email/webhooks.js";
import { createApp } from "../src/app.js";
import { createSessionService } from "../src/identity/sessions.js";
import { outboxJobId, outboxJobName } from "../src/outbox/contract.js";
import { webhookQueueName } from "../src/outbox/contract.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { startWorker, stopWorker } from "./worker-process.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 8 });
const redis = new Redis({ host: "127.0.0.1", port: Number(process.env.TEST_REDIS_PORT),
  password: process.env.TEST_REDIS_PASSWORD, lazyConnect: true, maxRetriesPerRequest: 0 });
const origin = "http://localhost:3000";
const secret = `whsec_${Buffer.alloc(32, 1).toString("base64").replace(/=+$/, "")}`;
const parsed = parseIntegrationEnvironment({ NODE_ENV: "test", EMAIL_PROVIDER: "resend", EMAIL_FROM: "sender@example.test",
  FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, INVITATION_VERIFICATION_MODE: "email",
  INVITATION_TOKEN_ENCRYPTION_KEYS: JSON.stringify({ v1: randomBytes(32).toString("base64url") }),
  INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: "v1", RESEND_API_KEY: "re_syntheticcredential000", RESEND_WEBHOOK_SIGNING_SECRET: secret,
  EMAIL_DELIVERY_RETENTION_DAYS: "1", WEBHOOK_DETAIL_RETENTION_DAYS: "1" });
if (!parsed.success) throw new Error("Invalid webhook fixture");
const config = parsed.data;
const env = parseEnvironment({ NODE_ENV: "test", POSTGRES_PASSWORD: "synthetic", REDIS_PASSWORD: "synthetic",
  AUTH_JWT_SECRET: randomBytes(32).toString("base64url"), AUTH_TRUSTED_ORIGIN: origin });
if (!env.success) throw new Error("Invalid authentication fixture");
const sessions = createSessionService(prisma, env.data.AUTH_JWT_SECRET);
const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true,
  { sessions, prisma, redis, ensureRedisReady: async () => { await redis.ping(); }, config: env.data, integrations: config });
const signer = new Webhook(secret);
const emails = createOrganizationService(prisma, config);
const webhooks = createWebhookRepository(pool, config);
const redisConfig = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "unused", REDIS_PORT: process.env.TEST_REDIS_PORT,
  REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD });
let ownerId: string, orgId: string;

function signed(body: string, id = `msg_${randomUUID()}`, time = new Date()) {
  const timestamp = String(Math.floor(time.getTime() / 1000));
  return { id, timestamp, signature: signer.sign(id, time, body) };
}
function post(body: string, headers = signed(body)) {
  return request(app).post("/api/v1/webhooks/resend/").set("Content-Type", "application/json")
    .set("svix-id", headers.id).set("svix-timestamp", headers.timestamp)
    .set("svix-signature", headers.signature).send(body);
}
const body = (emailId: string, type: "email.delivered" | "email.bounced" = "email.delivered", date = new Date()) =>
  JSON.stringify({ type, created_at: date.toISOString(), data: { email_id: emailId } });
async function issue(messageId = randomUUID()) {
  const offer = await emails.invite(ownerId, orgId, `${randomUUID()}@example.test`, "member", "webhook-test");
  const delivery = await prisma.emailDelivery.findFirstOrThrow({ where: { invitationId: offer.invitation.id } });
  const event = await prisma.outboxEvent.findFirstOrThrow({ where: { emailDeliveryId: delivery.id } });
  const payload = { organizationId: orgId, eventId: event.id, version: 1 as const };
  const job = { name: outboxJobName, id: outboxJobId(payload), data: payload };
  return { delivery, messageId, job };
}
async function submit(offer: Awaited<ReturnType<typeof issue>>) {
  await createEmailRepository(pool, config, { send: async () => ({ state: "submitted", messageId: offer.messageId }) }).process(offer.job);
}
async function processEvent(id: string) {
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id } });
  const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { emailWebhookEventId: event.id } });
  const payload = { organizationId: event.organizationId!, eventId: outbox.id, version: 1 as const };
  await webhooks.process({ name: outboxJobName, id: outboxJobId(payload), data: payload });
}

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await redis.connect();
  ownerId = (await prisma.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`,
    displayName: "Webhook owner", passwordHash: "!" } })).id;
  orgId = (await emails.create(ownerId, `Webhook ${randomUUID()}`, "webhook-test")).id;
});
afterAll(async () => { redis.disconnect(); await Promise.all([pool.end(), prisma.$disconnect()]); });

it("verifies original bytes and rejects missing, invalid, tampered, stale and future signatures", async () => {
  const payload = body(randomUUID());
  await request(app).post("/api/v1/webhooks/resend/").set("Content-Type", "application/json").send(payload).expect(401);
  await post(payload, { ...signed(payload), signature: "v1,invalid" }).expect(401);
  const signature = signed(payload);
  await post(payload + " ", signature).expect(401);
  await post(payload, signed(payload, undefined, new Date(Date.now() - 310_000))).expect(401);
  await post(payload, signed(payload, undefined, new Date(Date.now() + 310_000))).expect(401);
  await post(payload, signature).expect(204);
});

it("validates bodies, bounds size and safely acknowledges unsupported events", async () => {
  await post("{", signed("{")).expect(400);
  await post(JSON.stringify({ type: "email.delivered", data: {} })).expect(400);
  await post(body(randomUUID(), "email.delivered", new Date(Date.now() + 600_000))).expect(400);
  await post(JSON.stringify({ type: "email.opened" })).expect(204);
  const oversized = JSON.stringify({ type: "email.opened", padding: "x".repeat(33_000) });
  await post(oversized).expect(413);
});

it("persists one signed event and one outbox effect across duplicate callbacks", async () => {
  const offer = await issue(); await submit(offer);
  const payload = body(offer.messageId);
  const headers = signed(payload);
  await Promise.all(Array.from({ length: 4 }, () => post(payload, headers).expect(204)));
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  expect(await prisma.outboxEvent.count({ where: { emailWebhookEventId: event.id } })).toBe(1);
  await processEvent(event.id); await processEvent(event.id);
  expect(await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).toMatchObject({ state: "delivered" });
});

it("correlates an early callback when the send worker records its message ID", async () => {
  const offer = await issue();
  const payload = body(offer.messageId, "email.bounced");
  const headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const early = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  expect(early.state).toBe("unmatched");
  await submit(offer);
  const matched = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: early.id } });
  expect(matched).toMatchObject({ state: "pending", organizationId: orgId, deliveryId: offer.delivery.id });
  await processEvent(early.id);
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("bounced");
});

it("applies timestamp ordering and conservative bounce precedence", async () => {
  const offer = await issue(); await submit(offer);
  const time = new Date();
  const delivered = body(offer.messageId, "email.delivered", time);
  const bounce = body(offer.messageId, "email.bounced", time);
  const deliveredHeaders = signed(delivered), bounceHeaders = signed(bounce);
  await post(delivered, deliveredHeaders).expect(204);
  await post(bounce, bounceHeaders).expect(204);
  const records = await prisma.emailWebhookEvent.findMany({ where: { providerMessageId: offer.messageId } });
  for (const event of records) await processEvent(event.id);
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("bounced");
  const lateDelivered = body(offer.messageId, "email.delivered", new Date(time.getTime() + 1000));
  const lateHeaders = signed(lateDelivered);
  await post(lateDelivered, lateHeaders).expect(204);
  const digest = createHash("sha256").update(lateHeaders.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  await processEvent(event.id);
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("bounced");
});

it("retains unknown IDs for bounded reconciliation and preserves tenant scope", async () => {
  const missing = randomUUID();
  const payload = body(missing);
  const headers = signed(payload);
  await post(payload, headers).expect(204);
  await webhooks.reconcile();
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  expect(event).toMatchObject({ state: "unmatched", organizationId: null, deliveryId: null });
  const other = await issue(missing);
  await submit(other); await webhooks.reconcile();
  const matched = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } });
  expect(matched).toMatchObject({ state: "pending", organizationId: orgId, deliveryId: other.delivery.id });
  const otherOrg = await emails.create(ownerId, `Other ${randomUUID()}`, "webhook-test");
  await expect(prisma.emailWebhookEvent.update({ where: { id: event.id }, data: { organizationId: otherOrg.id } })).rejects.toThrow();
  await processEvent(event.id);
});

it("compacts settled details into immutable deduplication tombstones", async () => {
  const offer = await issue(); await submit(offer);
  const payload = body(offer.messageId);
  const headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  await processEvent(event.id);
  await expect(prisma.emailDelivery.update({ where: { id: offer.delivery.id }, data: { state: "compacted",
    compactedAt: new Date(), providerMessageId: null, submittedAt: null, deliveredAt: null,
    lastProviderEventAt: null, errorCode: null } })).rejects.toThrow();
  await pool.query("UPDATE email_webhook_events SET received_at=clock_timestamp()-interval '2 days' WHERE id=$1", [event.id]);
  await pool.query("UPDATE email_deliveries SET terminal_at=clock_timestamp()-interval '2 days' WHERE id=$1", [offer.delivery.id]);
  await webhooks.retain();
  const compactedEvent = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } });
  const compactedDelivery = await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } });
  expect(compactedEvent).toMatchObject({ state: "compacted", eventIdDigest: digest, providerMessageId: null, deliveryId: null });
  expect(compactedDelivery).toMatchObject({ state: "compacted", providerMessageId: null, deliveredAt: null });
  await post(payload, headers).expect(204);
  expect(await prisma.emailWebhookEvent.count({ where: { eventIdDigest: digest } })).toBe(1);
  await expect(prisma.emailWebhookEvent.update({ where: { id: event.id }, data: { eventIdDigest: "0".repeat(64) } })).rejects.toThrow();
});

it("rolls back an interrupted processing transaction and succeeds after redelivery", async () => {
  const offer = await issue(); await submit(offer);
  const payload = body(offer.messageId);
  const headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { emailWebhookEventId: event.id } });
  const data = { organizationId: orgId, eventId: outbox.id, version: 1 as const };
  const job = { name: outboxJobName, id: outboxJobId(data), data };
  const failingPool = { connect: async () => {
    const db = await pool.connect();
    return { query: (sql: string, params?: unknown[]) => {
      if (sql.includes("UPDATE outbox_events SET state='completed'")) throw new Error("synthetic_interruption");
      return db.query(sql, params);
    }, release: () => db.release() };
  } } as unknown as Pool;
  await expect(createWebhookRepository(failingPool, config).process(job)).rejects.toThrow("synthetic_interruption");
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("submitted");
  expect((await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("pending");
  await createWebhookRepository(pool, config).process(job);
  await createWebhookRepository(pool, config).process(job);
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("delivered");
  expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outbox.id } })).state).toBe("completed");
});

it("keeps active deliveries and unresolved callbacks, then tombstones aged orphans", async () => {
  const active = await issue(); await submit(active);
  await webhooks.retain();
  expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: active.delivery.id } })).state).toBe("submitted");
  const unknownId = randomUUID(), payload = body(unknownId), headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  await webhooks.retain();
  expect((await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("unmatched");
  await pool.query("UPDATE email_webhook_events SET received_at=clock_timestamp()-interval '100 days' WHERE id=$1", [event.id]);
  await webhooks.reconcile();
  expect((await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("orphaned");
  await webhooks.retain();
  expect((await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("compacted");
  await post(payload, headers).expect(204);
  expect(await prisma.emailWebhookEvent.count({ where: { eventIdDigest: digest } })).toBe(1);
});

it("dispatches callback outbox work to the dedicated queue and survives redelivery", async () => {
  const offer = await issue(); await submit(offer);
  const payload = body(offer.messageId), headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { emailWebhookEventId: event.id } });
  const mainQueue = createOutboxQueue(redisConfig);
  const emailQueue = createOutboxQueue(redisConfig, "worksphere-email");
  const webhookQueue = createOutboxQueue(redisConfig, webhookQueueName);
  const bull = new Queue(webhookQueueName, { connection: { host: "127.0.0.1", port: redisConfig.REDIS_PORT,
    password: redisConfig.REDIS_PASSWORD } });
  const data = { organizationId: orgId, eventId: outbox.id, version: 1 as const };
  try {
    const dispatcher = createDispatcher(redisConfig, createOutboxRepository(pool), mainQueue, () => {}, emailQueue, webhookQueue);
    // Earlier files can leave eligible work. Drain the bounded snapshot so this event reaches the dispatcher.
    const eligible = await pool.query<{ count: string }>(`SELECT COUNT(*) AS count FROM outbox_events
      WHERE (state IN ('pending','dispatched') AND next_attempt_at <= statement_timestamp())
         OR (state='leased' AND lease_until <= statement_timestamp())`);
    for (let i = 0; i < Math.ceil(Number(eligible.rows[0].count) / redisConfig.OUTBOX_BATCH_SIZE); i++) {
      await dispatcher.tick(new AbortController().signal);
      if (await bull.getJob(outboxJobId(data))) break;
    }
    expect(await bull.getJob(outboxJobId(data))).toBeDefined();
    await webhooks.process({ name: outboxJobName, id: outboxJobId(data), data });
    await createWebhookRepository(pool, config).process({ name: outboxJobName, id: outboxJobId(data), data });
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outbox.id } })).state).toBe("completed");
  } finally {
    await bull.remove(outboxJobId(data));
    await Promise.all([bull.close(), mainQueue.close(), emailQueue.close(), webhookQueue.close()]);
  }
});

it("recovers callback processing across worker process restart and completed-job redelivery", async () => {
  const offer = await issue(); await submit(offer);
  const payload = body(offer.messageId), headers = signed(payload);
  await post(payload, headers).expect(204);
  const digest = createHash("sha256").update(headers.id).digest("hex");
  const event = await prisma.emailWebhookEvent.findUniqueOrThrow({ where: { provider_eventIdDigest: { provider: "resend", eventIdDigest: digest } } });
  const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: { emailWebhookEventId: event.id } });
  const data = { organizationId: orgId, eventId: outbox.id, version: 1 as const };
  const bull = new Queue(webhookQueueName, { connection: { host: "127.0.0.1", port: redisConfig.REDIS_PORT,
    password: redisConfig.REDIS_PASSWORD } });
  const environment = { ...process.env, NODE_ENV: "test", EMAIL_PROVIDER: "resend", EMAIL_FROM: config.EMAIL_FROM,
    FRONTEND_ORIGIN: origin, AUTH_TRUSTED_ORIGIN: origin, INVITATION_VERIFICATION_MODE: "email",
    INVITATION_TOKEN_ENCRYPTION_KEYS: config.INVITATION_TOKEN_ENCRYPTION_KEYS,
    INVITATION_TOKEN_ENCRYPTION_KEY_VERSION: config.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION,
    RESEND_API_KEY: config.RESEND_API_KEY, RESEND_WEBHOOK_SIGNING_SECRET: secret };
  const start = () => startWorker("services/api/src/webhook-worker.ts", resolve(import.meta.dirname, "../../.."),
    environment, '"component":"webhook-worker","event":"worker.started"');
  async function waitForCompletion() {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Callback worker exited before completion");
      if ((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: outbox.id } })).state === "completed") return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Callback worker did not complete the job");
  }
  let child = await start();
  try {
    await bull.add(outboxJobName, data, { jobId: outboxJobId(data), attempts: 1 });
    await waitForCompletion();
    await stopWorker(child);
    child = await start();
    const job = await bull.getJob(outboxJobId(data));
    await job!.retry("completed");
    for (let i = 0; i < 100; i++) {
      if (await job!.getState() === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(await job!.getState()).toBe("completed");
    expect((await prisma.emailDelivery.findUniqueOrThrow({ where: { id: offer.delivery.id } })).state).toBe("delivered");
    expect(await prisma.emailWebhookEvent.count({ where: { eventIdDigest: digest } })).toBe(1);
  } finally {
    await stopWorker(child);
    await bull.remove(outboxJobId(data)).catch(() => {});
    await bull.close();
  }
}, 20_000);
