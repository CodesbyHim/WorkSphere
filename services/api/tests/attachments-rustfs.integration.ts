import { createHmac, createHash, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import request from "supertest";
import { S3Client, CreateBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, GetObjectCommand,
  DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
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
import { createObjectStorage } from "../src/attachments/storage.js";
import { createAttachmentCleanup } from "../src/attachments/cleanup.js";
import { outboxJobId, outboxJobName, attachmentQueueName } from "../src/outbox/contract.js";
import { Queue } from "bullmq";
import { startWorker, stopWorker } from "./worker-process.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const pool = new Pool({ connectionString: url.href, max: 5 });
const origin = "http://localhost:3000", jwt = randomBytes(32).toString("base64url");
const auth = parseEnvironment({ POSTGRES_PASSWORD: "synthetic", REDIS_PASSWORD: "synthetic", AUTH_JWT_SECRET: jwt,
  AUTH_TRUSTED_ORIGIN: origin, NODE_ENV: "test" });
const parsed = parseIntegrationEnvironment({ ...process.env, NODE_ENV: "test" });
if (!auth.success || !parsed.success || parsed.data.OBJECT_STORAGE_PROVIDER !== "rustfs") throw new Error("RustFS fixture is required");
const authConfig = auth.data;
const config = parsed.data;
const storage = createObjectStorage(config)!;
const s3 = new S3Client({ region: config.OBJECT_STORAGE_REGION!, endpoint: config.OBJECT_STORAGE_ENDPOINT,
  forcePathStyle: true, credentials: { accessKeyId: config.OBJECT_STORAGE_ACCESS_KEY_ID!, secretAccessKey: config.OBJECT_STORAGE_SECRET_ACCESS_KEY! } });
let owner: string, org: string, project: string, task: string, outsider: string;
const root = () => `/api/v1/organizations/${org}/projects/${project}/tasks/${task}/attachments`;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function actor(userId: string) {
  const sessionId = randomUUID();
  const app = express(); app.use(requestId);
  const sessions = { authenticate: async () => ({ identity: { id: userId }, sessionId }) };
  app.use("/api/v1", createAttachmentRoutes(db, pool, sessions as never, authConfig, config, storage));
  app.use(errorHandler);
  const csrf = createHmac("sha256", Buffer.from(jwt, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  const proof = { Cookie: `ws_access=synthetic; ws_csrf=${csrf}`, Origin: origin, "X-CSRF-Token": csrf };
  return { get: (path: string) => request(app).get(path).set("Cookie", "ws_access=synthetic"),
    upload: (path: string, body: Buffer | string, filename = "report.csv", media = "text/csv") => request(app).post(path)
      .set(proof).set("Content-Type", "application/octet-stream").set("X-Attachment-Filename", filename)
      .set("X-Attachment-Media-Type", media).send(body),
    remove: (path: string) => request(app).delete(path).set(proof) };
}
async function keys() {
  const page = await s3.send(new ListObjectsV2Command({ Bucket: config.OBJECT_STORAGE_BUCKET }));
  return (page.Contents ?? []).flatMap(item => item.Key ? [item.Key] : []);
}
async function upload(body = "name,value\na,1\n") {
  const result = await actor(owner).upload(root(), body).expect(201);
  const id = result.body.attachment.id as string;
  return { id, row: await db.taskAttachment.findUniqueOrThrow({ where: { id } }) };
}
async function cleanupJob(id: string) {
  const event = await db.outboxEvent.findFirstOrThrow({ where: { attachmentId: id } });
  const data = { organizationId: org, eventId: event.id, version: 1 as const };
  return { event, job: { name: outboxJobName, id: outboxJobId(data), data } };
}
beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await s3.send(new CreateBucketCommand({ Bucket: config.OBJECT_STORAGE_BUCKET }));
  owner = (await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Owner", passwordHash: "!" } })).id;
  outsider = (await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Outsider", passwordHash: "!" } })).id;
  org = (await db.organization.create({ data: { slug: `rustfs-${randomUUID()}`, name: "RustFS fixture" } })).id;
  await db.membership.create({ data: { organizationId: org, userId: owner, role: "owner" } });
  await db.membership.create({ data: { organizationId: org, userId: outsider, role: "member" } });
  project = (await createProjectService(db).createProject(owner, org, `R-${randomUUID().slice(0, 8)}`, "RustFS", "setup")).id;
  task = (await createWorkService(db).createTask(owner, org, project, { title: "Storage", description: "", status: "TODO",
    priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: null, parentId: null })).id;
});
afterAll(async () => { storage.close(); s3.destroy(); await db.$disconnect(); await pool.end(); });

it("stages a bounded upload, verifies private object metadata, lists ready items and signs download", async () => {
  const body = "name,value\na,1\n";
  const { id, row } = await upload(body);
  const head = await s3.send(new HeadObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: row.objectKey }));
  expect(head.ContentLength).toBe(Buffer.byteLength(body));
  expect(head.ContentType).toBe("text/csv");
  expect(head.Metadata?.sha256).toBe(createHash("sha256").update(body).digest("hex"));
  expect(row.sha256).toBe(head.Metadata?.sha256);
  expect((await actor(owner).get(root()).expect(200)).body.data.map((item: { id: string }) => item.id)).toContain(id);
  const link = (await actor(owner).get(`${root()}/${id}/download`).expect(200)).body.url as string;
  expect(new URL(link).searchParams.get("X-Amz-Expires")).toBe("60");
  expect(await (await fetch(link)).text()).toBe(body);
  expect((await fetch(`${config.OBJECT_STORAGE_ENDPOINT}/${config.OBJECT_STORAGE_BUCKET}/${row.objectKey}`)).status).toBe(403);
  const tampered = new URL(link); tampered.searchParams.set("X-Amz-Signature", "0".repeat(64));
  expect((await fetch(tampered)).ok).toBe(false);
});

it("rejects invalid files before storage writes and denies outsider and cross-tenant access", async () => {
  const before = await keys();
  await actor(owner).upload(root(), "not a PDF", "report.pdf", "application/pdf").expect(400);
  await actor(owner).upload(root(), "x".repeat(10_485_761)).expect(413);
  expect(await keys()).toEqual(before);
  await actor(outsider).upload(root(), "a,b\n1,2\n").expect(404);
  await actor(outsider).get(root()).expect(404);
  const foreign = (await db.organization.create({ data: { slug: `foreign-${randomUUID()}`, name: "Foreign" } })).id;
  await actor(owner).get(`/api/v1/organizations/${foreign}/projects/${project}/tasks/${task}/attachments`).expect(404);
});

it("revokes new downloads while an issued URL retains its short access window", async () => {
  const { id } = await upload();
  const link = (await actor(owner).get(`${root()}/${id}/download`).expect(200)).body.url as string;
  const membership = await db.membership.findFirstOrThrow({ where: { organizationId: org, userId: owner } });
  const grant = { organizationId_projectId_memberId: { organizationId: org, projectId: project, memberId: membership.id } };
  await db.projectMembership.update({ where: grant, data: { endedAt: new Date() } });
  try {
    await actor(owner).get(`${root()}/${id}/download`).expect(404);
    expect((await fetch(link)).status).toBe(200);
  } finally { await db.projectMembership.update({ where: grant, data: { endedAt: null } }); }
  await db.task.update({ where: { id: task }, data: { archivedAt: new Date() } });
  await actor(owner).get(`${root()}/${id}/download`).expect(404);
  expect((await fetch(link)).status).toBe(200);
  await db.task.update({ where: { id: task }, data: { archivedAt: null } });
});

it("denies expired storage signatures", async () => {
  const { row } = await upload();
  const command = new GetObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: row.objectKey });
  const valid = await getSignedUrl(s3, command, { expiresIn: 300 });
  expect((await fetch(valid)).status).toBe(200);
  const expired = await getSignedUrl(s3, command, { expiresIn: 60, signingDate: new Date(Date.now() - 120_000) });
  expect((await fetch(expired)).status).toBe(403);
});

it("deletes real objects durably, tolerates duplicate jobs and preserves active objects", async () => {
  const item = await upload();
  const active = await upload();
  await actor(owner).remove(`${root()}/${item.id}`).expect(200);
  await actor(owner).remove(`${root()}/${item.id}`).expect(200);
  const { event, job } = await cleanupJob(item.id);
  await Promise.all([createAttachmentCleanup(pool, storage).process(job), createAttachmentCleanup(pool, storage).process(job)]);
  await createAttachmentCleanup(pool, storage).process(job);
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleted");
  expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("completed");
  expect(await keys()).not.toContain(item.row.objectKey);
  expect(await keys()).toContain(active.row.objectKey);
});

it("reconciles expired pending objects and retains unrelated tenant objects", async () => {
  const member = await db.membership.findFirstOrThrow({ where: { organizationId: org, userId: owner } });
  const id = randomUUID(), key = `attachments/${org}/${id}`;
  await s3.send(new PutObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: key, Body: "x" }));
  await db.taskAttachment.create({ data: { id, organizationId: org, projectId: project, taskId: task,
    creatorMembershipId: member.id, objectKey: key, filename: "pending.csv", declaredMediaType: "text/csv",
    sizeBytes: 1n, state: "pending", expiresAt: new Date(Date.now() - 1000) } });
  const foreign = `attachments/${randomUUID()}/${randomUUID()}`;
  await s3.send(new PutObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: foreign, Body: "x" }));
  const cleanup = createAttachmentCleanup(pool, storage);
  await cleanup.reconcile();
  const { job } = await cleanupJob(id);
  await cleanup.process(job);
  expect(await keys()).not.toContain(key);
  expect(await keys()).toContain(foreign);
});

it("tolerates an object already missing during deletion and removes an aged orphan from RustFS", async () => {
  const item = await upload();
  await actor(owner).remove(`${root()}/${item.id}`).expect(200);
  await s3.send(new DeleteObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: item.row.objectKey }));
  const { job } = await cleanupJob(item.id);
  await createAttachmentCleanup(pool, storage).process(job);
  expect((await db.taskAttachment.findUniqueOrThrow({ where: { id: item.id } })).state).toBe("deleted");
  const orphan = `attachments/${org}/${randomUUID()}`;
  await s3.send(new PutObjectCommand({ Bucket: config.OBJECT_STORAGE_BUCKET, Key: orphan, Body: "x" }));
  const agedListing = { ...storage, async list() { return { objects: [{ key: orphan,
    lastModified: new Date(Date.now() - 7_200_000) }] }; } };
  await createAttachmentCleanup(pool, agedListing).sweepOrphans();
  expect(await keys()).not.toContain(orphan);
});

it("restarts the actual cleanup worker process and safely redelivers a completed job", async () => {
  const item = await upload();
  await actor(owner).remove(`${root()}/${item.id}`).expect(200);
  const { event, job } = await cleanupJob(item.id);
  const queue = new Queue(attachmentQueueName, { connection: { host: "127.0.0.1", port: Number(process.env.TEST_REDIS_PORT),
    password: process.env.TEST_REDIS_PASSWORD } });
  const start = () => startWorker("src/attachment-worker.ts", process.cwd(), process.env,
    '"component":"attachment-worker","event":"worker.started"');
  let child = await start();
  try {
    const queued = await queue.add(outboxJobName, job.data, { jobId: job.id, attempts: 1 });
    for (let n = 0; n < 100; n++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Attachment worker exited before completion");
      if ((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).state === "completed") break;
      await pause(100);
    }
    expect((await db.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).state).toBe("completed");
    await stopWorker(child); child = await start();
    await queued.retry("completed");
    for (let n = 0; n < 100; n++) { if (await queued.getState() === "completed") break; await pause(100); }
    expect(await queued.getState()).toBe("completed");
    expect(await keys()).not.toContain(item.row.objectKey);
  } finally { await stopWorker(child); await queue.remove(job.id).catch(() => {}); await queue.close(); }
}, 30_000);
