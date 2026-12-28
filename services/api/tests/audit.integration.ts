import { randomUUID, createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, expect, it } from "vitest";
import request from "supertest";
import { localDatabase } from "../prisma/targets.js";
import { Prisma, PrismaClient } from "../src/generated/prisma/client.js";
import { auditPageSql } from "../src/audit/repository.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { createWorkflowService } from "../src/workflows/service.js";
import { createCommentService } from "../src/comments/service.js";
import type { AuditPageResponse } from "../src/audit/contract.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 5 }) });
const projects = createProjectService(db), work = createWorkService(db);
const secret = Buffer.alloc(32, 9).toString("base64url"), origin = "http://localhost:3000";
const config = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture", AUTH_JWT_SECRET: secret,
  AUTH_TRUSTED_ORIGIN: origin });
if (!config.success) throw new Error("Invalid fixture configuration");
const settings = config.data;
function actor(userId: string) {
  const sessionId = randomUUID();
  const app = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true,
    { prisma: db, config: settings, sessions: { authenticate: async () => ({ identity: { id: userId }, sessionId }) } } as unknown as AuthDependencies);
  const csrf = createHmac("sha256", Buffer.from(secret, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
  return {
    get: (path: string) => request(app).get(path).set("Cookie", "ws_access=fixture"),
    write: (method: "post" | "patch", path: string, body: object) => request(app)[method](path).set("Origin", origin)
      .set("Cookie", ["ws_access=fixture", `ws_csrf=${csrf}`]).set("X-CSRF-Token", csrf).send(body),
  };
}
async function setup() {
  const org = await db.organization.create({ data: { slug: `audit-${randomUUID()}`, name: "Synthetic" } });
  async function member(role: "owner" | "manager" | "member" | "auditor", grant = false) {
    const user = await db.user.create({ data: { normalizedEmail: `${randomUUID()}@example.test`, displayName: "Synthetic actor", passwordHash: "!" } });
    const membership = await db.membership.create({ data: { organizationId: org.id, userId: user.id, role } });
    if (grant) await projects.grant(owner.userId, org.id, project.id, membership.id, "fixture");
    return { ...membership, ...actor(user.id) };
  }
  const owner = await member("owner");
  const project = await projects.createProject(owner.userId, org.id, `A-${randomUUID().slice(0, 8)}`, "PRIVATE PROJECT CANARY", "fixture");
  const path = `/api/v1/organizations/${org.id}/audit-events`;
  const projectPath = `/api/v1/organizations/${org.id}/projects/${project.id}`;
  return { org, owner, project, path, projectPath, member };
}
afterAll(async () => { await db.$disconnect(); });

it("enforces tenant roles, explicit grants, live membership/account/resources and continuation reauthorization", async () => {
  const f = await setup();
  const projectAudit = f.projectPath + "/audit-events";
  await f.owner.get(f.path).expect(200);
  await f.owner.get(projectAudit).expect(200);
  for (const role of ["manager", "member", "auditor"] as const) {
    const m = await f.member(role, true);
    await m.get(f.path).expect(403);
    await m.get(projectAudit).expect(role === "auditor" ? 200 : 403);
  }
  const co = await f.member("owner"), auditor = await f.member("auditor", true);
  const removed = await f.member("owner", true);
  await co.get(f.path).expect(200);
  await co.get(projectAudit).expect(404);
  await db.projectMembership.updateMany({ where: { projectId: f.project.id, memberId: auditor.id }, data: { endedAt: new Date() } });
  await auditor.get(projectAudit).expect(404);
  const foreign = await setup();
  await foreign.owner.get(f.path).expect(404);
  await f.owner.get(projectAudit.replace(f.org.id, foreign.org.id)).expect(404);
  await f.owner.get(projectAudit.replace(f.project.id, foreign.project.id)).expect(404);
  await db.user.update({ where: { id: foreign.owner.userId }, data: { platformAdmin: true } });
  await foreign.owner.get(f.path).expect(404);
  const cursor = (await f.owner.get(f.path + "?limit=1").expect(200)).body.nextCursor;
  expect(cursor).toEqual(expect.any(String));
  await db.membership.update({ where: { id: f.owner.id }, data: { role: "manager" } });
  await f.owner.get(f.path + "?limit=1&cursor=" + cursor).expect(403);
  await db.user.update({ where: { id: co.userId }, data: { disabledAt: new Date() } });
  await co.get(f.path).expect(404);
  await db.membership.update({ where: { id: co.id }, data: { removedAt: new Date() } });
  await co.get(f.path).expect(404);
  await db.membership.update({ where: { id: removed.id }, data: { removedAt: new Date() } });
  await removed.get(f.path).expect(404);
  await removed.get(projectAudit).expect(404);
  await db.organization.update({ where: { id: foreign.org.id }, data: { archivedAt: new Date() } });
  await foreign.owner.get(foreign.path).expect(404);
});

it("paginates scoped events before limits, orders equal timestamps and rejects incompatible cursors", async () => {
  const f = await setup(), other = await setup();
  const hidden = await db.project.create({ data: { organizationId: f.org.id, projectKey: "HIDDEN", title: "CANARY" } });
  const stamp = new Date("2030-01-01T00:00:00.000Z");
  const ids: string[] = [];
  for (let i = 0; i < 105; i++) {
    const id = randomUUID(); ids.push(id);
    await db.auditEvent.create({ data: { id, organizationId: f.org.id, actorKind: "system", requestId: "fixture",
      action: "project.updated", subjectType: "project", subjectKey: f.project.id, occurredAt: stamp, detail: { title: "CANARY" } } });
    await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "system", requestId: "fixture",
      action: "project.updated", subjectType: "project", subjectKey: hidden.id, occurredAt: stamp } });
  }
  const path = f.projectPath + "/audit-events";
  expect((await f.owner.get(path).expect(200)).body.data).toHaveLength(50);
  expect((await f.owner.get(path + "?limit=100").expect(200)).body.data).toHaveLength(100);
  const first = (await f.owner.get(path + "?limit=7&action=project.updated").expect(200)).body as AuditPageResponse;
  const seen = first.data.map(row => row.id);
  let cursor = first.nextCursor;
  while (cursor) {
    const page = (await f.owner.get(path + "?limit=7&action=project.updated&cursor=" + cursor).expect(200)).body as AuditPageResponse;
    seen.push(...page.data.map(row => row.id)); cursor = page.nextCursor;
  }
  expect(seen).toEqual(ids.sort().reverse());
  expect(new Set(seen).size).toBe(105);
  const c = first.nextCursor!;
  for (const suffix of ["?limit=8&action=project.updated", "?limit=7", "?limit=7&action=project.created"]) {
    await f.owner.get(path + suffix + "&cursor=" + c).expect(400);
  }
  await f.owner.get(path + "?limit=7&action=project.updated&cursor=" + c + "x").expect(400);
  const co = await f.member("owner", true);
  await co.get(path + "?limit=7&action=project.updated&cursor=" + c).expect(400);
  await other.owner.get(other.projectPath + "/audit-events?limit=7&action=project.updated&cursor=" + c).expect(400);
  await projects.grant(f.owner.userId, f.org.id, hidden.id, f.owner.id, "fixture");
  await f.owner.get(path.replace(f.project.id, hidden.id) + "?limit=7&action=project.updated&cursor=" + c).expect(400);
  await db.projectMembership.updateMany({ where: { memberId: f.owner.id, projectId: f.project.id }, data: { endedAt: new Date() } });
  await f.owner.get(path + "?limit=7&action=project.updated&cursor=" + c).expect(404);
});

it("projects historical/deleted/unknown events safely and resolves comment, workflow, milestone and grant scope", async () => {
  const f = await setup();
  const hidden = await db.project.create({ data: { organizationId: f.org.id, projectKey: "HIDDEN", title: "CANARY" } });
  const m = await work.createMilestone(f.owner.userId, f.org.id, f.project.id, "CANARY", null);
  const task = await work.createTask(f.owner.userId, f.org.id, f.project.id, { title: "CANARY", description: "CANARY", status: "TODO", priority: "MEDIUM", dueOn: null, milestoneId: m.id, parentId: null, assigneeId: null });
  const commentService = createCommentService(db);
  const scope = { organizationId: f.org.id, projectId: f.project.id, taskId: task.id };
  const author = await f.member("member", true);
  const comment = await commentService.mutate(author.userId, scope, { kind: "created", body: "CANARY" }, "fixture");
  await commentService.mutate(f.owner.userId, scope, { kind: "moderated", id: comment.id, expectedVersion: 1, reason: "CANARY" }, "fixture");
  await db.membership.update({ where: { id: author.id }, data: { removedAt: new Date() } });
  const rule = await createWorkflowService(db).create(f.owner.userId, f.org.id, f.project.id, "TODO", "DONE", true, "fixture");
  const unknown = await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "system", requestId: "fixture", action: "future.event", subjectType: "secret", subjectKey: randomUUID(), detail: { secret: "CANARY" } } });
  const deleted = await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "system", requestId: "fixture", action: "project.archived", subjectType: "project", subjectKey: randomUUID() } });
  for (const action of ["workflow_rule.updated", "task_comment.edited", "milestone.updated"]) {
    await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "system", requestId: "fixture", action,
      subjectType: action.split(".")[0], subjectKey: randomUUID(), detail: { projectId: f.project.id, taskId: task.id } } });
  }
  // Forged metadata must not move a real resource into another project's history.
  await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "system", requestId: "fixture", action: "workflow_rule.updated",
    subjectType: "workflow_rule", subjectKey: rule.id, detail: { projectId: hidden.id } } });
  await db.auditEvent.create({ data: { organizationId: f.org.id, actorKind: "user", actorUserId: f.owner.userId,
    requestId: "fixture", action: "session.created", subjectType: "session", subjectKey: randomUUID(), detail: { token: "CANARY" } } });
  const globalAccountEvent = await db.auditEvent.create({ data: { actorKind: "user", actorUserId: f.owner.userId,
    requestId: "fixture", action: "user.profile_updated", subjectType: "user", subjectKey: f.owner.userId } });
  const projectPage = await f.owner.get(f.projectPath + "/audit-events").expect(200);
  expect(projectPage.headers["cache-control"]).toBe("no-store");
  const data = projectPage.body.data as AuditPageResponse["data"];
  expect(data.map(row => row.action)).toEqual(expect.arrayContaining(["milestone.created", "task_comment.created", "task_comment.moderated", "workflow_rule.created", "project.access_granted"]));
  expect(data.filter(row => row.action.endsWith("updated"))).toHaveLength(0);
  expect(data.find(row => row.action === "task_comment.created")?.actor).toMatchObject({ memberId: author.id, displayName: "Unavailable actor" });
  expect(data.some(row => row.id === unknown.id || row.id === deleted.id)).toBe(false);
  await db.user.update({ where: { id: f.owner.userId }, data: { disabledAt: new Date() } });
  const co = await f.member("owner");
  const page = (await co.get(f.path).expect(200)).body as AuditPageResponse;
  expect(JSON.stringify(page)).not.toContain("CANARY");
  expect(page.data.some(row => row.id === globalAccountEvent.id)).toBe(false);
  await co.get(f.path + "?action=user.profile_updated").expect(400);
  expect(page.data.some(row => row.action === ("session.created" as string))).toBe(false);
  expect(page.data.find(row => row.id === unknown.id)).toMatchObject({ action: "unknown", subject: null, actor: null, details: {} });
  expect(page.data.find(row => row.id === deleted.id)?.subject?.id).toBe(deleted.subjectKey);
  expect(page.data.find(row => row.action === "project.created")?.actor?.displayName).toBe("Unavailable actor");
});

it("audits milestone mutations atomically, preserves responses/invalidation and rolls back audit failure", async () => {
  const f = await setup();
  const path = f.projectPath + "/milestones";
  const created = (await f.owner.write("post", path, { title: "Initial", dueOn: "2027-01-02" }).expect(201)).body.milestone;
  const updated = (await f.owner.write("patch", path + "/" + created.id, { title: "Changed" }).expect(200)).body.milestone;
  expect(updated).toMatchObject({ id: created.id, title: "Changed", dueOn: created.dueOn });
  const records = await db.auditEvent.findMany({ where: { subjectKey: created.id }, orderBy: { occurredAt: "asc" } });
  expect(records.map(row => row.action)).toEqual(["milestone.created", "milestone.updated"]);
  expect(records[1].detail).toEqual({ projectId: f.project.id, changedFields: ["title"] });
  expect(records[0].actorMemberId).toBe(f.owner.id);
  expect(await db.activity.count({ where: { projectId: f.project.id } })).toBe(0);
  const manager = await f.member("manager", true), member = await f.member("member", true);
  await manager.write("patch", path + "/" + created.id, { dueOn: null }).expect(200);
  const mutationCount = await db.auditEvent.count({ where: { organizationId: f.org.id, action: { in: ["milestone.created", "milestone.updated"] } } });
  await member.write("post", path, { title: "Denied" }).expect(403);
  await f.owner.write("post", path, { title: "" }).expect(400);
  await f.owner.write("patch", path + "/" + created.id, { dueOn: "2026-02-30" }).expect(400);
  expect(await db.auditEvent.count({ where: { organizationId: f.org.id, action: { in: ["milestone.created", "milestone.updated"] } } })).toBe(mutationCount);
  const before = await db.auditEvent.count({ where: { subjectKey: created.id } });
  const hints: unknown[] = [], failing = createWorkService(db, event => { hints.push(event); });
  // NOT NULL request_id forces a real PostgreSQL audit INSERT failure after the mutation.
  await expect(failing.createMilestone(f.owner.userId, f.org.id, f.project.id, "Rollback", null, null as unknown as string)).rejects.toThrow();
  await expect(failing.updateMilestone(f.owner.userId, f.org.id, f.project.id, created.id, { title: "Rollback" }, null as unknown as string)).rejects.toThrow();
  expect(await db.milestone.count({ where: { projectId: f.project.id, title: "Rollback" } })).toBe(0);
  expect((await db.milestone.findUniqueOrThrow({ where: { id: created.id } })).title).toBe("Changed");
  expect(await db.auditEvent.count({ where: { subjectKey: created.id } })).toBe(before);
  expect(hints).toHaveLength(0);
  await failing.updateMilestone(f.owner.userId, f.org.id, f.project.id, created.id, { title: "Last writer" });
  expect(hints).toHaveLength(1);
  expect((await f.owner.get(f.projectPath + "/audit-events?action=milestone.updated").expect(200)).body.data).toHaveLength(3);
  await db.project.update({ where: { id: f.project.id }, data: { archivedAt: new Date() } });
  await f.owner.get(f.projectPath + "/audit-events").expect(404);
});

it("measures the actual project query on interleaved synthetic organization history", async () => {
  const f = await setup();
  const hidden = await db.project.create({ data: { organizationId: f.org.id, projectKey: "HIDDEN", title: "Synthetic" } });
  await db.auditEvent.createMany({ data: Array.from({ length: 4000 }, (_, i) => ({
    organizationId: f.org.id, actorKind: "system", requestId: "plan-fixture", action: "project.updated", subjectType: "project",
    subjectKey: i % 20 === 0 ? f.project.id : hidden.id,
    occurredAt: new Date(Date.UTC(2027, 0, 1, 0, 0, i)),
  })) });
  const query = auditPageSql({ organizationId: f.org.id, projectId: f.project.id }, { limit: 50 });
  const plan = await db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
  const explained = plan[0]["QUERY PLAN"] as { Plan: Record<string, unknown>; "Execution Time": number }[];
  expect(explained[0].Plan["Actual Rows"]).toBe(51);
  // Synthetic plans contain no user input; report structural evidence only.
  const nodes: { node: unknown; index: unknown; rows: unknown; removed: unknown }[] = [];
  function visit(node: Record<string, unknown>) {
    nodes.push({ node: node["Node Type"], index: node["Index Name"], rows: node["Actual Rows"], removed: node["Rows Removed by Filter"] });
    for (const child of (node.Plans ?? []) as Record<string, unknown>[]) visit(child);
  }
  visit(explained[0].Plan);
  process.stdout.write(JSON.stringify({ auditQueryPlan: nodes, executionMs: explained[0]["Execution Time"], syntheticEvents: 4001 }) + "\n");
});
