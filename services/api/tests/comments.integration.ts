import { createHmac, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seedFixtures } from "../prisma/fixtures.js";
import { localDatabase } from "../prisma/targets.js";
import { createApp } from "../src/app.js";
import { createCommentService } from "../src/comments/service.js";
import { parseEnvironment } from "../src/config/env.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createProjectService } from "../src/projects/service.js";
import type { Invalidation } from "../src/realtime/transport.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { createWorkService } from "../src/work/service.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const applicationName = `comments-${randomUUID()}`;
const pool = new Pool({ connectionString: url.href, max: 3 });
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 5, application_name: applicationName }) });
const fixtureId = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const foreignOrg = fixtureId(2), owner = fixtureId(11);
const origin = "http://localhost:3000", secret = Buffer.alloc(32, 9).toString("base64url");
const config = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture",
  AUTH_JWT_SECRET: secret, AUTH_TRUSTED_ORIGIN: origin });
if (!config.success) throw new Error("Invalid test configuration");
const settings = config.data;
const projects = createProjectService(db), work = createWorkService(db);

function actor(userId: string, hints: Invalidation[]) {
  const sessionId = randomUUID();
  const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true },
    () => true, { prisma: db, config: settings, sessions: {
      authenticate: async () => ({ identity: { id: userId }, sessionId }),
    } } as unknown as AuthDependencies, { transport: { publish: (event: Invalidation) => { hints.push(event); } } as never,
      streams: {} as never });
  const csrf = createHmac("sha256", Buffer.from(secret, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  return {
    get: (path: string) => request(app).get(path).set("Cookie", "ws_access=fixture"),
    mutate: (method: "post" | "patch" | "delete", path: string, body: object) => request(app)[method](path)
      .set("Origin", origin).set("Cookie", ["ws_access=fixture", `ws_csrf=${csrf}`])
      .set("X-CSRF-Token", csrf).send(body),
  };
}

async function setup() {
  const hints: Invalidation[] = [];
  const { id: organizationId } = await db.organization.create({ data: {
    slug: `comments-${randomUUID()}`, name: "Comments fixture",
  } });
  const ownerMembership = await db.membership.create({ data: { organizationId, userId: owner, role: "owner" } });
  const project = await projects.createProject(owner, organizationId, `C-${randomUUID().slice(0, 8)}`, "Comments fixture", "setup");
  const taskInput = { title: "Original", description: "", status: "TODO", priority: "MEDIUM", dueOn: null,
    milestoneId: null, assigneeId: null, parentId: null } as const;
  const task = await work.createTask(owner, organizationId, project.id, taskInput);
  const scope = { organizationId, projectId: project.id, taskId: task.id };
  const path = `/api/v1/organizations/${organizationId}/projects/${project.id}/tasks/${task.id}/comments`;
  async function member(role: "owner" | "manager" | "member" | "auditor", grant = true) {
    const user = await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Comment fixture",
      passwordHash: "!" } });
    const membership = await db.membership.create({ data: { organizationId, userId: user.id, role } });
    if (grant) await projects.grant(owner, organizationId, project.id, membership.id, "setup");
    return { ...actor(user.id, hints), membership };
  }
  return { task, taskInput, scope, path, hints, member, ownerMembership, ownerActor: actor(owner, hints) };
}

beforeAll(async () => {
  expect((await pool.query("SELECT current_database() AS name")).rows[0].name).toBe("worksphere_test");
  await seedFixtures(url.href);
});
afterAll(async () => { await db.$disconnect(); await pool.end(); });

it("enforces author, project, membership, account and role boundaries for tasks and subtasks", async () => {
  const { path, scope, task, taskInput, hints, member, ownerActor } = await setup();
  const manager = await member("manager"), author = await member("member"), auditor = await member("auditor");
  const outsider = await member("member", false);
  const ungrantedOwner = await member("owner", false);
  const subtask = await work.createTask(owner, scope.organizationId, scope.projectId, { ...taskInput, parentId: task.id });
  const authorComment = (await author.mutate("post", path, { body: "<b>Synthetic</b>" }).expect(201)).body.comment;
  const item = `${path}/${authorComment.id}`;
  expect(authorComment).toMatchObject({ body: "<b>Synthetic</b>", version: 1, editedAt: null, deletedAt: null });
  expect(authorComment.author).toEqual({ memberId: author.membership.id, displayName: "Comment fixture" });
  const managerComment = (await manager.mutate("post", path, { body: "Manager text" }).expect(201)).body.comment;
  await manager.mutate("patch", `${path}/${managerComment.id}`, { body: "Updated", expectedVersion: 1 }).expect(200);
  await ownerActor.mutate("post", path.replace(task.id, subtask.id), { body: "Subtask text" }).expect(201);
  await ownerActor.get(path.replace(task.id, subtask.id)).expect(200);
  const read = await auditor.get(path).expect(200);
  expect(read.headers["cache-control"]).toBe("no-store");
  expect(read.body.data).toHaveLength(2);
  await auditor.mutate("post", path, { body: "Denied" }).expect(403);
  await auditor.mutate("patch", item, { body: "Denied", expectedVersion: 1 }).expect(403);
  await auditor.mutate("delete", item, { expectedVersion: 1 }).expect(403);
  await outsider.get(path).expect(404);
  await outsider.mutate("post", path, { body: "Missing grant" }).expect(404);
  await actor(fixtureId(16), hints).get(path).expect(404);
  await ownerActor.get(path.replace(scope.organizationId, foreignOrg)).expect(404);
  await ungrantedOwner.get(path).expect(404);
  for (const other of [manager, ownerActor]) {
    const denied = await other.mutate("patch", item, { body: "Denied", expectedVersion: 99 }).expect(403);
    expect(denied.body).toEqual({ error: { code: "FORBIDDEN", message: "Access denied.", requestId: expect.any(String) } });
    await other.mutate("delete", item, { expectedVersion: 1 }).expect(403);
  }
  for (const other of [manager, author, auditor]) {
    await other.mutate("post", `${item}/moderation`, { expectedVersion: 1, reason: "Denied" }).expect(403);
  }
  await db.task.update({ where: { id: subtask.id }, data: { archivedAt: new Date() } });
  await ownerActor.get(path.replace(task.id, subtask.id)).expect(404);
  await ownerActor.mutate("post", path.replace(task.id, subtask.id), { body: "Archived" }).expect(404);
  await db.user.update({ where: { id: manager.membership.userId }, data: { disabledAt: new Date() } });
  await manager.get(path).expect(404);
  await manager.mutate("delete", `${path}/${managerComment.id}`, { expectedVersion: 2 }).expect(404);
  await db.membership.update({ where: { id: author.membership.id }, data: { removedAt: new Date() } });
  await author.get(path).expect(404);
  await author.mutate("delete", item, { expectedVersion: 1 }).expect(404);
  const afterRemoval = await ownerActor.get(path).expect(200);
  expect(afterRemoval.body.data).toContainEqual(expect.objectContaining({
    id: authorComment.id, author: { memberId: author.membership.id, displayName: null },
  }));
});

it("clears bodies, restricts reasons, audits all accepted operations and publishes identifiers after commit", async () => {
  const { task, path, scope, hints, member, ownerMembership, ownerActor } = await setup();
  const author = await member("member");
  const activityCount = await db.activity.count({ where: { taskId: task.id } });
  const outboxCount = await db.outboxEvent.count({ where: { activity: { taskId: task.id } } });
  const body = "😀".repeat(5_000);
  for (const invalid of ["", " \r\n\u00a0 ", body + "x"]) {
    await author.mutate("post", path, { body: invalid }).expect(400);
  }
  const made = await author.mutate("post", path, { body: ` ${body} ` }).expect(201);
  expect(made.body.comment.body).toBe(body);
  const item = `${path}/${made.body.comment.id}`;
  const edited = await author.mutate("patch", item, { expectedVersion: 1, body: " revised\r\ntext " }).expect(200);
  expect(edited.body.comment).toMatchObject({ body: "revised\ntext", editedAt: expect.any(String), version: 2 });
  await ownerActor.mutate("post", `${item}/moderation`, { expectedVersion: 2, reason: " ".repeat(500) }).expect(400);
  const mod = await ownerActor.mutate("post", `${item}/moderation`, { expectedVersion: 2, reason: " restricted reason " }).expect(200);
  expect(mod.body.comment).toEqual({ ...edited.body.comment, body: null, version: 3, deletedAt: expect.any(String),
    updatedAt: mod.body.comment.deletedAt });
  const stored = await db.taskComment.findUniqueOrThrow({ where: { id: made.body.comment.id } });
  expect(stored).toMatchObject({ body: null, moderationReason: "restricted reason", deletedByMemberId: ownerMembership.id });
  await author.mutate("patch", item, { expectedVersion: 2, body: "Cannot restore" }).expect(409);
  const second = (await author.mutate("post", path, { body: "Another private body" }).expect(201)).body.comment;
  await author.mutate("delete", `${path}/${second.id}`, { expectedVersion: 1 }).expect(200);
  const list = await ownerActor.get(path).expect(200);
  expect(list.body.data).toContainEqual(mod.body.comment);
  expect(list.body.data.every((comment: { body: unknown }) => comment.body === null)).toBe(true);
  const audits = await db.auditEvent.findMany({ where: { subjectKey: { in: [stored.id, second.id] } } });
  expect(audits.map(x => x.action).sort()).toEqual([
    "task_comment.created", "task_comment.created", "task_comment.deleted", "task_comment.edited", "task_comment.moderated",
  ]);
  for (const audit of audits) {
    expect(audit.detail).toEqual({ projectId: scope.projectId, taskId: scope.taskId, authorMemberId: author.membership.id,
      acceptedVersion: ({ created: 1, edited: 2, deleted: 2, moderated: 3 } as Record<string, number>)[audit.action.split(".")[1]] });
    expect(audit.actorMemberId).toBe(audit.action.endsWith("moderated") ? ownerMembership.id : author.membership.id);
  }
  expect(hints).toEqual(Array.from({ length: 5 }, () => ({ ...scope, type: "comments.changed", version: 1 })));
  expect(await db.task.findUnique({ where: { id: task.id } })).toMatchObject({ version: task.version });
  expect(await db.activity.count({ where: { taskId: task.id } })).toBe(activityCount);
  expect(await db.outboxEvent.count({ where: { activity: { taskId: task.id } } })).toBe(outboxCount);
});

it("paginates by immutable creation time and UUID through edits and deleted anchors", async () => {
  const { scope, path, ownerActor, ownerMembership } = await setup();
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
  const createdAt = new Date();
  await db.taskComment.createMany({ data: [ids[2], ids[0], ids[1]].map(id => ({
    ...scope, id, authorMemberId: ownerMembership.id, body: "Tied timestamp", createdAt, updatedAt: createdAt,
  })) });
  const first = await ownerActor.get(`${path}?limit=1`).expect(200);
  expect(first.body.data.map((row: { id: string }) => row.id)).toEqual([ids[0]]);
  await ownerActor.mutate("delete", `${path}/${ids[0]}`, { expectedVersion: 1 }).expect(200);
  await ownerActor.mutate("patch", `${path}/${ids[1]}`, { expectedVersion: 1, body: "Edited ahead" }).expect(200);
  await ownerActor.mutate("delete", `${path}/${ids[2]}`, { expectedVersion: 1 }).expect(200);
  const token = first.body.nextCursor;
  const second = await ownerActor.get(`${path}?limit=1&cursor=${token}`).expect(200);
  const third = await ownerActor.get(`${path}?limit=1&cursor=${second.body.nextCursor}`).expect(200);
  expect(second.body.data).toMatchObject([{ id: ids[1], body: "Edited ahead" }]);
  expect(third.body).toMatchObject({ data: [{ id: ids[2], body: null }], nextCursor: null });
  for (const target of [path.replace(scope.taskId, randomUUID()), path.replace(scope.projectId, randomUUID()),
    path.replace(scope.organizationId, foreignOrg)]) {
    await ownerActor.get(`${target}?limit=1&cursor=${token}`).expect(400);
  }
  for (const query of [`limit=2&cursor=${token}`, "cursor=bad", "limit=101", "limit=1&limit=2", "unknown=1"]) {
    await ownerActor.get(`${path}?${query}`).expect(400);
  }
});

it.each([
  ["edit", "edit"], ["edit", "delete"], ["delete", "moderate"],
] as const)("accepts only one reviewed version when %s competes with %s", async (left, right) => {
  const { path, hints, member, ownerActor } = await setup();
  const author = await member("member");
  const { id } = (await author.mutate("post", path, { body: "Original" }).expect(201)).body.comment;
  const item = `${path}/${id}`;
  function mutate(operation: "edit" | "delete" | "moderate") {
    if (operation === "edit") return author.mutate("patch", item, { expectedVersion: 1, body: "Edit" });
    if (operation === "delete") return author.mutate("delete", item, { expectedVersion: 1 });
    return ownerActor.mutate("post", `${item}/moderation`, { expectedVersion: 1, reason: "Moderation" });
  }
  const results = await Promise.all([mutate(left), mutate(right)]);
  expect(results.map(x => x.status).sort()).toEqual([200, 409]);
  expect(results.find(x => x.status === 409)?.body.error.code).toBe("CONFLICT");
  expect(await db.auditEvent.count({ where: { subjectKey: id } })).toBe(2);
  expect(hints).toHaveLength(2);
  const stored = await db.taskComment.findUniqueOrThrow({ where: { id } });
  expect(stored.version).toBe(2);
  if (stored.deletedAt) {
    expect(stored.body).toBeNull();
    await author.mutate("patch", item, { expectedVersion: 2, body: "Resurrect" }).expect(409);
  }
});

it.each([
  ["grant", 404], ["membership", 404], ["demotion", 403], ["account", 404],
] as const)("rechecks access when an in-flight mutation waits behind a %s change", async (kind, status) => {
  const { scope, path, hints, member } = await setup();
  const author = await member("member");
  const { id } = (await author.mutate("post", path, { body: "Original" }).expect(201)).body.comment;
  const client = await pool.connect();
  let operation: Promise<request.Response> | undefined;
  try {
    await client.query("BEGIN");
    if (kind !== "account") await client.query("SELECT id FROM organizations WHERE id = $1 FOR UPDATE", [scope.organizationId]);
    const updates = {
      grant: ["UPDATE project_memberships SET ended_at = now() WHERE member_id = $1 AND project_id = $2",
        [author.membership.id, scope.projectId]],
      membership: ["UPDATE memberships SET removed_at = now() WHERE id = $1", [author.membership.id]],
      demotion: ["UPDATE memberships SET role = 'auditor' WHERE id = $1", [author.membership.id]],
      account: ["UPDATE users SET disabled_at = now() WHERE id = $1", [author.membership.userId]],
    } as const;
    const [sql, values] = updates[kind];
    await client.query(sql, [...values]);
    operation = author.mutate("patch", `${path}/${id}`, { body: "Stale authorization", expectedVersion: 1 }).then(x => x);
    const marker = kind === "account" ? "%FOR SHARE OF u%" : "%FROM organizations%FOR UPDATE%";
    await expect.poll(async () => (await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock' AND query LIKE $2",
      [applicationName, marker],
    )).rows[0].n, { timeout: 2_500, interval: 20 }).toBe(1);
    await client.query("COMMIT");
    expect((await operation).status).toBe(status);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await operation;
  }
  expect(await db.taskComment.findUnique({ where: { id } })).toMatchObject({ version: 1, body: "Original" });
  expect(await db.auditEvent.count({ where: { subjectKey: id } })).toBe(1);
  expect(hints).toHaveLength(1);
});

it("rolls back the comment write and skips publication when the audit insert fails", async () => {
  const { scope, hints } = await setup();
  const service = createCommentService(db, event => hints.push(event));
  await expect(service.mutate(owner, scope, { kind: "created", body: "Rollback text" }, ""))
    .rejects.toThrow(/audit_events_metadata/);
  expect(await db.taskComment.count({ where: scope })).toBe(0);
  expect(hints).toEqual([]);
});

it("enforces scoped foreign keys, lifecycle constraints and immutable author and deletion state in PostgreSQL", async () => {
  const { scope, member, ownerMembership } = await setup();
  const { organizationId } = scope;
  const otherProject = await projects.createProject(owner, organizationId, "WRONG", "Other fixture project", "setup");
  const author = (await member("member")).membership.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const insert = `INSERT INTO task_comments (organization_id, project_id, task_id, author_member_id, body)
      VALUES ($1, $2, $3, $4, $5) RETURNING id`;
    const { rows: [{ id }] } = await client.query(insert, [organizationId, scope.projectId, scope.taskId, author, "Database text"]);
    async function reject(sql: string, values: unknown[], code: string) {
      await client.query("SAVEPOINT rejected_comment");
      await expect(client.query(sql, values)).rejects.toMatchObject({ code });
      await client.query("ROLLBACK TO SAVEPOINT rejected_comment");
    }
    await reject(insert, [foreignOrg, fixtureId(62), scope.taskId, fixtureId(22), "Foreign task"], "23503");
    await reject(insert, [organizationId, otherProject.id, scope.taskId, author, "Wrong project"], "23503");
    await reject(insert, [organizationId, scope.projectId, scope.taskId, fixtureId(22), "Foreign author"], "23503");
    await reject(insert, [organizationId, scope.projectId, scope.taskId, author, "\u00a0"], "23514");
    await reject("UPDATE task_comments SET version = 0 WHERE id = $1", [id], "23514");
    await reject("UPDATE task_comments SET deleted_at = updated_at WHERE id = $1", [id], "23514");
    await reject(`UPDATE task_comments SET deleted_at = updated_at, deleted_by_member_id = $2,
      body = NULL, version = 2 WHERE id = $1`, [id, ownerMembership.id], "23514");
    await reject("UPDATE task_comments SET author_member_id = $2 WHERE id = $1", [id, ownerMembership.id], "23514");
    await client.query("UPDATE memberships SET removed_at = now() WHERE id = $1", [author]);
    expect((await client.query("SELECT author_member_id FROM task_comments WHERE id = $1", [id])).rows[0].author_member_id).toBe(author);
    await client.query(`UPDATE task_comments SET deleted_at = updated_at, deleted_by_member_id = author_member_id,
      body = NULL, version = 2 WHERE id = $1`, [id]);
    await reject(`UPDATE task_comments SET deleted_at = NULL, deleted_by_member_id = NULL, body = 'Restore' WHERE id = $1`, [id], "23514");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
