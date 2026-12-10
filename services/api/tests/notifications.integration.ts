import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { createWorkflowService } from "../src/workflows/service.js";
import { createNotificationRepository } from "../src/outbox/notification-repository.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 6 }) });
const pool = new Pool({ connectionString: url.href, max: 2 });
const org = "00000000-013b-4000-8000-000000000001";
const owner = "00000000-013b-4000-8000-000000000011";
const platform = "00000000-013b-4000-8000-000000000016";
const secret = Buffer.alloc(32, 7).toString("base64url");
const config = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture", AUTH_JWT_SECRET: secret,
  AUTH_TRUSTED_ORIGIN: "http://localhost:3000" });
if (!config.success) throw new Error("Invalid test configuration");
const projects = createProjectService(db), work = createWorkService(db), rules = createWorkflowService(db);
function actor(userId: string, authenticated = true, rate = 1) {
  const session = randomUUID();
  const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true,
    { sessions: { authenticate: async () => { if (!authenticated) throw new AuthenticationError();
      return { identity: { id: userId }, sessionId: session }; } },
    config: config.data, prisma: db, ensureRedisReady: async () => {},
    redis: { eval: async () => rate } as never } as unknown as AuthDependencies);
  return { app, session };
}
function write(a: ReturnType<typeof actor>, path: string) {
  const proof = createHmac("sha256", Buffer.from(secret, "base64url"))
    .update(`csrf:${a.session}`).digest("base64url");
  return request(a.app).post(path).set("Origin", "http://localhost:3000").set("X-CSRF-Token", proof)
    .set("Cookie", [`ws_access=fake`, `ws_csrf=${proof}`]).set("Content-Type", "application/json").send({});
}
async function fixture() {
  const project = await projects.createProject(owner, org, `INBOX-${randomUUID().slice(0, 8)}`, "Inbox test", "test");
  const person = await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`,
    displayName: "Synthetic recipient", passwordHash: "!" } });
  const member = await db.membership.create({ data: { organizationId: org, userId: person.id, role: "member" } });
  await projects.grant(owner, org, project.id, member.id, "test");
  const task = await work.createTask(owner, org, project.id, { title: "Synthetic task", description: "",
    status: "TODO", priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: member.id, parentId: null });
  await rules.create(owner, org, project.id, "TODO", "DONE", true, "test");
  await work.updateTask(owner, org, project.id, task.id, 1, { status: "DONE" });
  const event = await db.outboxEvent.findFirstOrThrow({ where: { activity: { taskId: task.id, kind: "task.updated" } } });
  expect(await createNotificationRepository(pool).process({ organizationId: org, eventId: event.id, version: 1 }))
    .toBe("completed");
  const notification = await db.notification.findFirstOrThrow({ where: { organizationId: org, sourceEventId: event.id,
    recipientId: member.id } });
  return { project, person, member, task, notification, path: `/api/v1/organizations/${org}/notifications` };
}
async function reminder(s: Awaited<ReturnType<typeof fixture>>, kind: "task.due_today" | "task.overdue") {
  const dueOn = new Date(kind === "task.due_today" ? "2026-01-15T00:00:00Z" : "2026-01-14T00:00:00Z");
  const task = await work.createTask(owner, org, s.project.id, { title: "Reminder task", description: "",
    status: "TODO", priority: "MEDIUM", dueOn, milestoneId: null, assigneeId: s.member.id, parentId: null });
  const occurrence = await db.reminderOccurrence.create({ data: { organizationId: org,
    projectId: s.project.id, taskId: task.id, assigneeId: s.member.id, kind, dueOn,
    scheduledAt: new Date("2026-01-15T09:00:00Z") } });
  const event = await db.outboxEvent.create({ data: { organizationId: org, reminderOccurrenceId: occurrence.id,
    kind, payload: { occurrenceId: occurrence.id, projectId: s.project.id, taskId: task.id } } });
  const target = { organizationId: org, sourceEventId: event.id, recipientId: s.member.id };
  await db.notificationTarget.create({ data: target });
  const notification = await db.notification.create({ data: { ...target, kind } });
  await db.notificationTarget.update({ where: { organizationId_sourceEventId_recipientId: target },
    data: { state: "created", processedAt: new Date() } });
  return { task, occurrence, event, notification };
}
beforeAll(async () => { expect((await db.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`)[0]?.name)
  .toBe("worksphere_test"); await seedFixtures(url.href); });
afterAll(async () => { await db.$disconnect(); await pool.end(); });

it("lists only authorized notifications and handles independent idempotent timestamps", async () => {
  const s = await fixture(), a = actor(s.person.id), inbox = s.path;
  const listed = await request(a.app).get(inbox).set("Cookie", "ws_access=fake").expect(200);
  expect(listed.body.data).toMatchObject([{ id: s.notification.id, projectId: s.project.id, taskId: s.task.id }]);
  expect(listed.body.data[0].title).toBeUndefined();
  expect((await request(a.app).get(`${inbox}/unread-count`).set("Cookie", "ws_access=fake").expect(200)).body.count).toBe(1);
  await request(a.app).get(`${inbox}?limit=101`).set("Cookie", "ws_access=fake").expect(400);
  await request(a.app).get(`${inbox}?cursor=${randomUUID()}`).set("Cookie", "ws_access=fake").expect(404);
  const read = (await write(a, `${inbox}/${s.notification.id}/read`).expect(200)).body.notification.readAt;
  expect((await write(a, `${inbox}/${s.notification.id}/read`).expect(200)).body.notification.readAt).toBe(read);
  expect((await request(a.app).get(`${inbox}/unread-count`).set("Cookie", "ws_access=fake").expect(200)).body.count).toBe(0);
  const dismissed = (await write(a, `${inbox}/${s.notification.id}/dismiss`).expect(200)).body.notification;
  expect(dismissed.readAt).toBe(read);
  expect((await write(a, `${inbox}/${s.notification.id}/dismiss`).expect(200)).body.notification.dismissedAt).toBe(dismissed.dismissedAt);
  expect((await request(a.app).get(inbox).set("Cookie", "ws_access=fake").expect(200)).body.data).toEqual([]);
});

it("hides cross-recipient records and revoked access", async () => {
  const s = await fixture();
  await request(actor(owner).app).get(s.path).set("Cookie", "ws_access=fake").expect(200)
    .then(response => expect(response.body.data).toEqual([]));
  await write(actor(owner), `${s.path}/${s.notification.id}/read`).expect(404);
  await write(actor(platform), `${s.path}/${s.notification.id}/read`).expect(404);
  await request(actor(s.person.id, false).app).get(s.path).set("Cookie", "ws_access=fake").expect(401);
  await request(actor(s.person.id).app).post(`${s.path}/${s.notification.id}/read`)
    .set("Cookie", "ws_access=fake").send({}).expect(403);
  await write(actor(s.person.id, true, 121), `${s.path}/${s.notification.id}/read`).expect(429);
  await projects.revoke(owner, org, s.project.id, s.member.id, "test");
  expect((await request(actor(s.person.id).app).get(s.path).set("Cookie", "ws_access=fake").expect(200)).body.data).toEqual([]);
  await write(actor(s.person.id), `${s.path}/${s.notification.id}/dismiss`).expect(404);
});

it("publishes task hints only for committed changes", async () => {
  const s = await fixture(), events: unknown[] = [];
  const publishing = createWorkService(db, event => events.push(event));
  await publishing.updateTask(owner, org, s.project.id, s.task.id, 2, { title: "Accepted title" });
  expect(events).toEqual([{ version: 1, type: "tasks.changed", organizationId: org,
    projectId: s.project.id, taskId: s.task.id }]);
  await expect(publishing.updateTask(owner, org, s.project.id, s.task.id, 2,
    { title: "Stale title" })).rejects.toMatchObject({ status: 409 });
  await publishing.updateTask(owner, org, s.project.id, s.task.id, 3, { title: "Accepted title" });
  expect(events).toHaveLength(1);
});

it("paginates equal-scope notifications with a validated stable cursor", async () => {
  const s = await fixture();
  const next = await work.createTask(owner, org, s.project.id, { title: "Second synthetic task", description: "",
    status: "TODO", priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: s.member.id, parentId: null });
  await work.updateTask(owner, org, s.project.id, next.id, 1, { status: "DONE" });
  const event = await db.outboxEvent.findFirstOrThrow({ where: { activity: { taskId: next.id, kind: "task.updated" } } });
  expect(await createNotificationRepository(pool).process({ organizationId: org, eventId: event.id, version: 1 }))
    .toBe("completed");
  const a = actor(s.person.id);
  const first = await request(a.app).get(`${s.path}?limit=1`).set("Cookie", "ws_access=fake").expect(200);
  const second = await request(a.app).get(`${s.path}?limit=1&cursor=${first.body.nextCursor}`)
    .set("Cookie", "ws_access=fake").expect(200);
  expect(first.body.data).toHaveLength(1);
  expect(second.body.data).toHaveLength(1);
  expect(first.body.data[0].id).not.toBe(second.body.data[0].id);
  expect(second.body.nextCursor).toBeNull();
  expect((await request(a.app).get(`${s.path}/unread-count`).set("Cookie", "ws_access=fake").expect(200)).body.count)
    .toBe(2);
});

it("serializes notification mutation with project access revocation", async () => {
  const s = await fixture();
  const [mutation, revoke] = await Promise.allSettled([
    write(actor(s.person.id), `${s.path}/${s.notification.id}/read`),
    projects.revoke(owner, org, s.project.id, s.member.id, "test"),
  ]);
  expect(revoke.status).toBe("fulfilled");
  expect(mutation.status).toBe("fulfilled");
  if (mutation.status === "fulfilled") expect([200, 404]).toContain(mutation.value.status);
  const stored = await db.notification.findUniqueOrThrow({ where: { id: s.notification.id } });
  expect(stored.dismissedAt).toBeNull();
  expect((await request(actor(s.person.id).app).get(s.path).set("Cookie", "ws_access=fake").expect(200)).body.data)
    .toEqual([]);
});

it("paginates mixed reminder and activity notifications with correct unread counts and timestamps", async () => {
  const s = await fixture(), today = await reminder(s, "task.due_today"), overdue = await reminder(s, "task.overdue");
  const a = actor(s.person.id);
  const all = await request(a.app).get(s.path).set("Cookie", "ws_access=fake").expect(200);
  expect(all.body.data).toHaveLength(3);
  expect(new Set(all.body.data.map((row: { kind: string }) => row.kind))).toEqual(
    new Set(["task.status_changed", "task.due_today", "task.overdue"]));
  expect(all.body.data.find((row: { id: string }) => row.id === today.notification.id))
    .toMatchObject({ projectId: s.project.id, taskId: today.task.id, kind: "task.due_today" });
  expect(all.body.data.find((row: { id: string }) => row.id === overdue.notification.id))
    .toMatchObject({ projectId: s.project.id, taskId: overdue.task.id, kind: "task.overdue" });
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page: { body: { data: { id: string }[]; nextCursor: string | null } } =
      await request(a.app).get(`${s.path}?limit=1${cursor ? `&cursor=${cursor}` : ""}`)
      .set("Cookie", "ws_access=fake").expect(200);
    seen.push(...page.body.data.map((row: { id: string }) => row.id));
    cursor = page.body.nextCursor;
  } while (cursor);
  expect(seen).toEqual(all.body.data.map((row: { id: string }) => row.id));
  expect((await request(a.app).get(`${s.path}/unread-count`).set("Cookie", "ws_access=fake").expect(200)).body.count)
    .toBe(3);
  const read = (await write(a, `${s.path}/${today.notification.id}/read`).expect(200)).body.notification;
  expect(read.kind).toBe("task.due_today");
  expect((await write(a, `${s.path}/${today.notification.id}/read`).expect(200)).body.notification.readAt).toBe(read.readAt);
  const dismissed = (await write(a, `${s.path}/${overdue.notification.id}/dismiss`).expect(200)).body.notification;
  expect(dismissed.kind).toBe("task.overdue");
  expect((await write(a, `${s.path}/${overdue.notification.id}/dismiss`).expect(200)).body.notification.dismissedAt)
    .toBe(dismissed.dismissedAt);
  expect((await request(a.app).get(`${s.path}/unread-count`).set("Cookie", "ws_access=fake").expect(200)).body.count)
    .toBe(1);
  const both = (await write(a, `${s.path}/${today.notification.id}/dismiss`).expect(200)).body.notification;
  expect(both.readAt).toBe(read.readAt);
  expect(both.dismissedAt).toBeTruthy();
});

it("keeps historical reminders but hides them after recipient or project access loss", async () => {
  const s = await fixture(), r = await reminder(s, "task.due_today");
  await request(actor(s.person.id).app).get(`/api/v1/organizations/${randomUUID()}/notifications`)
    .set("Cookie", "ws_access=fake").expect(404);
  await write(actor(s.person.id), `/api/v1/organizations/${randomUUID()}/notifications/${r.notification.id}/read`).expect(404);
  await write(actor(owner), `${s.path}/${r.notification.id}/read`).expect(404);
  await write(actor(platform), `${s.path}/${r.notification.id}/dismiss`).expect(404);
  await request(actor(owner).app).get(s.path).set("Cookie", "ws_access=fake").expect(200)
    .then(response => expect(response.body.data.some((row: { id: string }) => row.id === r.notification.id)).toBe(false));
  await projects.revoke(owner, org, s.project.id, s.member.id, "test");
  expect((await request(actor(s.person.id).app).get(s.path).set("Cookie", "ws_access=fake").expect(200)).body.data)
    .toEqual([]);
  await write(actor(s.person.id), `${s.path}/${r.notification.id}/read`).expect(404);
  expect(await db.notification.findUnique({ where: { id: r.notification.id } })).toMatchObject({ id: r.notification.id });
});

it("hides reminder references when the task is archived or the recipient membership is removed", async () => {
  const archived = await fixture(), first = await reminder(archived, "task.overdue");
  await db.task.update({ where: { id: first.task.id }, data: { archivedAt: new Date() } });
  const archivedList = await request(actor(archived.person.id).app).get(archived.path)
    .set("Cookie", "ws_access=fake").expect(200);
  expect(archivedList.body.data.some((row: { id: string }) => row.id === first.notification.id)).toBe(false);
  await write(actor(archived.person.id), `${archived.path}/${first.notification.id}/read`).expect(404);
  const removed = await fixture(), second = await reminder(removed, "task.due_today");
  await db.membership.update({ where: { id: removed.member.id }, data: { removedAt: new Date() } });
  await request(actor(removed.person.id).app).get(removed.path).set("Cookie", "ws_access=fake").expect(404);
  await write(actor(removed.person.id), `${removed.path}/${second.notification.id}/dismiss`).expect(404);
  expect(await db.notification.findUnique({ where: { id: second.notification.id } })).not.toBeNull();
});
