import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import request from "supertest";
import { beforeAll, afterAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { parseEnvironment } from "../src/config/env.js";
import { parseIntegrationEnvironment } from "../src/config/integrations.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { createAttachmentRoutes } from "../src/routes/attachments.routes.js";
import { requestId } from "../src/middleware/request-id.js";
import { errorHandler } from "../src/middleware/error-handler.js";
import type { ObjectMetadata, ObjectStorage } from "../src/attachments/storage.js";
import { createAttachmentCleanup } from "../src/attachments/cleanup.js";
import { outboxJobId, outboxJobName } from "../src/outbox/contract.js";
import { attachmentQueueName } from "../src/outbox/contract.js";
import { dispatcherEnvironment } from "../src/outbox/config.js";
import { createOutboxQueue } from "../src/outbox/queue.js";
import { createOutboxRepository } from "../src/outbox/repository.js";
import { createDispatcher } from "../src/outbox/dispatcher.js";
import { Queue, Worker } from "bullmq";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 5 });
const origin = "http://localhost:3000", jwt = randomBytes(32).toString("base64url");
const settings = parseEnvironment({ POSTGRES_PASSWORD: "synthetic", REDIS_PASSWORD: "synthetic", AUTH_JWT_SECRET: jwt,
  AUTH_TRUSTED_ORIGIN: origin, NODE_ENV: "test" });
const integrations = parseIntegrationEnvironment({ NODE_ENV: "test" });
if (!settings.success || !integrations.success) throw new Error("Invalid fixture settings");
const authConfig = settings.data, integrationConfig = integrations.data;
const objects = new Map<string, { bytes: Buffer; metadata: ObjectMetadata }>();
const storage: ObjectStorage = {
  async put(key, path, metadata) { objects.set(key, { bytes: await readFile(path), metadata }); },
  async head(key) { return objects.get(key)?.metadata; },
  async signGet(key) { return `https://storage.example.test/${key}`; },
  async delete(key) { objects.delete(key); },
  async list() { return { objects: [] }; }, close() {},
};
const projectService = createProjectService(db), work = createWorkService(db);
let owner: string, org: string, project: string, task: string;
const root = () => `/api/v1/organizations/${org}/projects/${project}/tasks/${task}/attachments`;
function actor(userId: string, storageOverride: ObjectStorage | null = storage) {
  const sessionId = randomUUID();
  const app = express(); app.use(requestId);
  const sessions = { authenticate: async () => ({ identity: { id: userId }, sessionId }) };
  app.use("/api/v1", createAttachmentRoutes(db, pool, sessions as never, authConfig, integrationConfig, storageOverride ?? undefined));
  app.use(errorHandler);
  const csrf = createHmac("sha256", Buffer.from(jwt, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  const auth = { Cookie: [`ws_access=synthetic`, `ws_csrf=${csrf}`].join("; "), Origin: origin, "X-CSRF-Token": csrf };
  return { get: (path: string) => request(app).get(path).set("Cookie", "ws_access=synthetic"),
    upload: (path: string, body: string, filename = "report.csv", media = "text/csv") => request(app).post(path)
      .set(auth).set("Content-Type", "application/octet-stream").set("X-Attachment-Filename", filename)
      .set("X-Attachment-Media-Type", media).send(body),
    delete: (path: string) => request(app).delete(path).set(auth),
    unproved: (path: string) => request(app).post(path).set("Cookie", "ws_access=synthetic")
      .set("Content-Type", "application/octet-stream").send("a,b\n1,2\n") };
}
beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  owner = (await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Owner", passwordHash: "!" } })).id;
  org = (await db.organization.create({ data: { slug: `attachments-${randomUUID()}`, name: "Attachments" } })).id;
  await db.membership.create({ data: { organizationId: org, userId: owner, role: "owner" } });
  project = (await projectService.createProject(owner, org, `A-${randomUUID().slice(0,8)}`, "Attachment project", "setup")).id;
  task = (await work.createTask(owner, org, project, { title: "Attachment task", description: "", status: "TODO",
    priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: null, parentId: null })).id;
});
afterAll(async () => { await db.$disconnect(); await pool.end(); });

it("streams a validated upload, lists ready metadata, authorizes download and initiates idempotent deletion", async () => {
  const user = actor(owner);
  const created = await user.upload(root(), "name,value\na,1\n").expect(201);
  const id = created.body.attachment.id as string;
  expect(created.body.attachment).toMatchObject({ filename: "report.csv", contentType: "text/csv" });
  expect(JSON.stringify(created.body)).not.toContain("objectKey");
  const row = await db.taskAttachment.findUniqueOrThrow({ where: { id } });
  expect(row.state).toBe("ready");
  expect(objects.get(row.objectKey)?.bytes.toString()).toBe("name,value\na,1\n");
  const listing = await user.get(root()).expect(200);
  expect(listing.body.data.map((item: { id: string }) => item.id)).toContain(id);
  const download = await user.get(`${root()}/${id}/download`).expect(200);
  expect(download.body.url).toContain(row.objectKey);
  await user.delete(`${root()}/${id}`).expect(200);
  await user.delete(`${root()}/${id}`).expect(200);
  await user.get(`${root()}/${id}/download`).expect(404);
  expect(await db.outboxEvent.count({ where: { attachmentId: id } })).toBe(1);
  expect(await db.auditEvent.count({ where: { subjectKey: id } })).toBe(2);
});

it("rejects invalid content, CSRF failures, oversized input and users without project access", async () => {
  const user = actor(owner);
  await user.unproved(root()).expect(403);
  await user.upload(root(), "<script>x</script>", "report.csv", "text/csv").expect(201);
  await user.upload(root(), "not a PDF", "report.pdf", "application/pdf").expect(400);
  await user.upload(root(), "x".repeat(10_485_761)).expect(413);
  const outsider = (await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Outsider", passwordHash: "!" } })).id;
  await db.membership.create({ data: { organizationId: org, userId: outsider, role: "member" } });
  await actor(outsider).get(root()).expect(404);
  await actor(outsider).upload(root(), "a,b\n1,2\n").expect(404);
});

it("rejects cross-tenant identifiers, invalid object verification and disabled storage", async () => {
  const otherOrg = (await db.organization.create({ data: { slug: `other-${randomUUID()}`, name: "Other" } })).id;
  await actor(owner).get(`/api/v1/organizations/${otherOrg}/projects/${project}/tasks/${task}/attachments`).expect(404);
  const badStorage: ObjectStorage = { ...storage, async head() { return { size: 1, checksum: "0".repeat(64), contentType: "text/csv" }; } };
  await actor(owner, badStorage).upload(root(), "a,b\n1,2\n").expect(422);
  expect(await db.taskAttachment.count({ where: { taskId: task, state: "ready" } })).toBeGreaterThan(0);
  await actor(owner, null).upload(root(), "a,b\n1,2\n").expect(503);
  await actor(owner).get(`${root()}?limit=0`).expect(400);
});

async function cleanupFixture() {
  const id = (await actor(owner).upload(root(), "name,value\na,1\n").expect(201)).body.attachment.id as string;
  const row = await db.taskAttachment.findUniqueOrThrow({ where: { id } });
  await actor(owner).delete(`${root()}/${id}`).expect(200);
  const event = await db.outboxEvent.findFirstOrThrow({ where: { attachmentId: id } });
  const data = { organizationId: org, eventId: event.id, version: 1 as const };
  return { id, row, event, job: { name: outboxJobName, id: outboxJobId(data), data } };
}

it("deletes privately, completes the outbox atomically and ignores duplicate or concurrent jobs", async () => {
  const item = await cleanupFixture();
  const worker = createAttachmentCleanup(pool, storage);
  await Promise.all([worker.process(item.job), worker.process(item.job)]);
  await createAttachmentCleanup(pool, storage).process(item.job);
  expect(objects.has(item.row.objectKey)).toBe(false);
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleted");
  expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: item.event.id } })).state).toBe("completed");
});

it("retries provider failure after a bounded delay and handles a missing object", async () => {
  const item = await cleanupFixture();
  let attempts = 0;
  const flaky: ObjectStorage = { ...storage, async delete(key) {
    attempts++;
    if (attempts === 1) throw new Error("synthetic storage failure");
    objects.delete(key);
  } };
  const worker = createAttachmentCleanup(pool, flaky);
  await worker.process(item.job);
  expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: item.event.id } })).state).toBe("pending");
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleting");
  await worker.process(item.job);
  expect(attempts).toBe(1);
  await pool.query("UPDATE outbox_events SET next_attempt_at=created_at WHERE id=$1", [item.event.id]);
  objects.delete(item.row.objectKey);
  await createAttachmentCleanup(pool, storage).process(item.job);
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleted");
});

it("retains exhausted cleanup work for controlled recovery", async () => {
  const item = await cleanupFixture();
  await pool.query("UPDATE outbox_events SET attempts=7 WHERE id=$1", [item.event.id]);
  const unavailable: ObjectStorage = { ...storage, async delete() { throw new Error("synthetic outage"); } };
  await createAttachmentCleanup(pool, unavailable, 8).process(item.job);
  const event = await db.outboxEvent.findUniqueOrThrow({ where: { id: item.event.id } });
  expect(event).toMatchObject({ state: "failed", attempts: 8, errorCode: "STORAGE_RETRY_EXHAUSTED" });
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleting");
});

it("reconciles expired pending uploads and leaves active or archived parent objects intact", async () => {
  const member = await db.membership.findFirstOrThrow({ where: { organizationId: org, userId: owner } });
  const id = randomUUID(), key = `attachments/${org}/${id}`;
  await db.taskAttachment.create({ data: { id, organizationId: org, projectId: project, taskId: task,
    creatorMembershipId: member.id, objectKey: key, filename: "pending.csv", declaredMediaType: "text/csv",
    sizeBytes: 1n, state: "pending", expiresAt: new Date(Date.now()-1_000) } });
  const worker = createAttachmentCleanup(pool, storage);
  await worker.reconcile();
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id } })).state).toBe("deleting");
  const event = await db.outboxEvent.findFirstOrThrow({ where: { attachmentId: id } });
  const data = { organizationId: org, eventId: event.id, version: 1 as const };
  await worker.process({ name: outboxJobName, id: outboxJobId(data), data });
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id } })).state).toBe("deleted");
  const activeId = (await actor(owner).upload(root(), "a,b\n1,2\n").expect(201)).body.attachment.id as string;
  const active = await db.taskAttachment.findUniqueOrThrow({ where: { id: activeId } });
  const orphanAware: ObjectStorage = { ...storage, async list() { return { objects: [{ key: active.objectKey,
    lastModified: new Date(Date.now()-7_200_000) }] }; } };
  await createAttachmentCleanup(pool, orphanAware).sweepOrphans();
  expect(objects.has(active.objectKey)).toBe(true);
  await db.task.update({ where: { id: task }, data: { archivedAt: new Date() } });
  await createAttachmentCleanup(pool, orphanAware).sweepOrphans();
  expect(objects.has(active.objectKey)).toBe(true);
  await expect(db.task.delete({ where: { id: task } })).rejects.toThrow();
});

it("dispatches cleanup through the dedicated durable queue", async () => {
  // Use a new task because the preceding archive scenario deliberately closes its task.
  const another = (await work.createTask(owner, org, project, { title: "Cleanup dispatch", description: "", status: "TODO",
    priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: null, parentId: null })).id;
  const member = await db.membership.findFirstOrThrow({ where: { organizationId: org, userId: owner } });
  const id = randomUUID();
  await db.taskAttachment.create({ data: { id, organizationId: org, projectId: project, taskId: another,
    creatorMembershipId: member.id, objectKey: `attachments/${org}/${id}`, filename: "cleanup.csv",
    declaredMediaType: "text/csv", detectedMediaType: "text/csv", sizeBytes: 1n, sha256: "a".repeat(64), state: "ready" } });
  const path = `/api/v1/organizations/${org}/projects/${project}/tasks/${another}/attachments/${id}`;
  await actor(owner).delete(path).expect(200);
  const event = await db.outboxEvent.findFirstOrThrow({ where: { attachmentId: id } });
  const config = dispatcherEnvironment.parse({ POSTGRES_PASSWORD: "synthetic", REDIS_PORT: process.env.TEST_REDIS_PORT,
    REDIS_PASSWORD: process.env.TEST_REDIS_PASSWORD, OUTBOX_BATCH_SIZE: "50" });
  const fixtureQueue = randomUUID();
  const normal = createOutboxQueue(config, `attachment-fixture-normal-${fixtureQueue}`);
  const email = createOutboxQueue(config, `attachment-fixture-email-${fixtureQueue}`);
  const webhook = createOutboxQueue(config, `attachment-fixture-webhook-${fixtureQueue}`);
  const attachment = createOutboxQueue(config, attachmentQueueName);
  const bull = new Queue(attachmentQueueName, { connection: { host: "127.0.0.1", port: config.REDIS_PORT,
    password: config.REDIS_PASSWORD } });
  const data = { organizationId: org, eventId: event.id, version: 1 as const };
  try {
    const dispatcher = createDispatcher(config, createOutboxRepository(pool), normal, () => {}, email, webhook, attachment);
    const eligible = await pool.query<{ count: string }>(`SELECT COUNT(*) AS count FROM outbox_events
      WHERE (state IN ('pending','dispatched') AND next_attempt_at <= statement_timestamp())
         OR (state='leased' AND lease_until <= statement_timestamp())`);
    for (let i = 0; i < Math.ceil(Number(eligible.rows[0].count) / config.OUTBOX_BATCH_SIZE); i++) {
      await dispatcher.tick(new AbortController().signal);
      if (await bull.getJob(outboxJobId(data))) break;
    }
    expect(await bull.getJob(outboxJobId(data))).toBeDefined();
  } finally {
    await bull.remove(outboxJobId(data)).catch(() => {});
    await Promise.all([bull.close(), normal.close(), email.close(), webhook.close(), attachment.close()]);
  }
});

it("removes aged untracked objects only inside an existing tenant namespace", async () => {
  const orphan = `attachments/${org}/${randomUUID()}`;
  const foreign = `attachments/${randomUUID()}/${randomUUID()}`;
  const metadata = { size: 1, checksum: "a".repeat(64), contentType: "text/csv" };
  objects.set(orphan, { bytes: Buffer.from("x"), metadata });
  objects.set(foreign, { bytes: Buffer.from("x"), metadata });
  const old = new Date(Date.now() - 7_200_000);
  const scanning: ObjectStorage = { ...storage, async list() { return { objects: [
    { key: orphan, lastModified: old }, { key: foreign, lastModified: old },
  ] }; } };
  await createAttachmentCleanup(pool, scanning).sweepOrphans();
  expect(objects.has(orphan)).toBe(false);
  expect(objects.has(foreign)).toBe(true);
});

it("recovers a queue job after worker restart and completed-job redelivery", async () => {
  const another = (await work.createTask(owner, org, project, { title: "Worker restart", description: "", status: "TODO",
    priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: null, parentId: null })).id;
  const member = await db.membership.findFirstOrThrow({ where: { organizationId: org, userId: owner } });
  const id = randomUUID(), key = `attachments/${org}/${id}`;
  await db.taskAttachment.create({ data: { id, organizationId: org, projectId: project, taskId: another,
    creatorMembershipId: member.id, objectKey: key, filename: "restart.csv", declaredMediaType: "text/csv",
    detectedMediaType: "text/csv", sizeBytes: 1n, sha256: "a".repeat(64), state: "ready" } });
  objects.set(key, { bytes: Buffer.from("x"), metadata: { size: 1, checksum: "a".repeat(64), contentType: "text/csv" } });
  await actor(owner).delete(`/api/v1/organizations/${org}/projects/${project}/tasks/${another}/attachments/${id}`).expect(200);
  const event = await db.outboxEvent.findFirstOrThrow({ where: { attachmentId: id } });
  const connection = { host: "127.0.0.1", port: Number(process.env.TEST_REDIS_PORT), password: process.env.TEST_REDIS_PASSWORD };
  const queue = new Queue(attachmentQueueName, { connection });
  const data = { organizationId: org, eventId: event.id, version: 1 as const };
  const start = () => new Worker(attachmentQueueName,
    async job => createAttachmentCleanup(pool, storage).process(job),
    { autorun: false, connection: { ...connection, maxRetriesPerRequest: null } });
  let worker = start(), running = worker.run();
  try {
    const job = await queue.add(outboxJobName, data, { jobId: outboxJobId(data), attempts: 1 });
    for (let i = 0; i < 100; i++) {
      if ((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).state === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("completed");
    await worker.close(); await running;
    worker = start(); running = worker.run();
    await job.retry("completed");
    for (let i = 0; i < 100; i++) {
      if (await job.getState() === "completed") break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(await job.getState()).toBe("completed");
    expect((await db.taskAttachment.findUniqueOrThrow({ where: { id } })).state).toBe("deleted");
  } finally {
    await worker.close(); await running;
    await queue.remove(outboxJobId(data)).catch(() => {});
    await queue.close();
  }
}, 20_000);
