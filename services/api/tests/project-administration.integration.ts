import { randomUUID, createHmac } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, expect, it } from "vitest";
import request from "supertest";
import { localDatabase } from "../prisma/targets.js";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";
import { createProjectService } from "../src/projects/service.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 5 }) });
const projects = createProjectService(db);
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
  return { org, owner, project, path, projectPath, member, directory: `/api/v1/organizations/${org.id}/projects/administration` };
}
afterAll(async () => { await db.$disconnect(); });


it("scopes dashboard totals, deadlines and assignments to active grants and live tenant membership", async () => {
  const f = await setup(), foreign = await setup();
  const base = `/api/v1/organizations/${f.org.id}`;
  const summary = base + "/dashboard", assigned = base + "/assigned-tasks";
  const manager = await f.member("manager", true), auditor = await f.member("auditor", true);
  const member = await f.member("member", true), co = await f.member("owner");
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const yesterday = new Date(today.getTime() - 86_400_000);
  const task = { organizationId: f.org.id, projectId: f.project.id, assigneeId: member.id, createdAt: yesterday };
  await db.task.createMany({ data: [
    { ...task, title: "Review A", status: "IN_PROGRESS", dueOn: yesterday },
    { ...task, title: "Review B", status: "IN_PROGRESS", dueOn: today },
    { ...task, title: "Finished", status: "DONE", completedAt: yesterday, dueOn: yesterday },
    { ...task, title: "Unassigned", assigneeId: null },
    { ...task, title: "Hidden task", archivedAt: today },
  ] });
  const hidden = await db.project.create({ data: { organizationId: f.org.id, title: "Restricted", projectKey: "HIDDEN" } });
  await db.task.createMany({ data: [
    { organizationId: f.org.id, projectId: hidden.id, title: "Restricted deadline", dueOn: today },
    { organizationId: foreign.org.id, projectId: foreign.project.id, title: "Foreign deadline", dueOn: yesterday },
  ] });
  for (const actor of [f.owner, manager, auditor, member]) {
    const result = await actor.get(summary).expect(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.body).toMatchObject({ projectCount: 1, open: actor === member ? 2 : 3,
      inProgress: 2, completed: 1, overdue: 1, asOfDate: today.toISOString().slice(0, 10),
      pastDue: [{ title: "Review A" }], upcoming: [{ title: "Review B" }],
      projects: actor === member ? [] : [{ id: f.project.id, total: 4, completed: 1 }] });
  }
  expect((await co.get(summary).expect(200)).body).toMatchObject({ projectCount: 0, open: 0, overdue: 0, completed: 0, projects: [], upcoming: [], pastDue: [] });
  const params = "?limit=1&status=IN_PROGRESS&search=eViEw";
  const first = (await member.get(assigned + params).expect(200)).body;
  const second = (await member.get(assigned + params + "&cursor=" + first.nextCursor).expect(200)).body;
  expect(second.nextCursor).toBeNull();
  expect([first.data[0].title, second.data[0].title].sort()).toEqual(["Review A", "Review B"]);
  expect(first.data[0].project.title).toBe(f.project.title);
  expect((await manager.get(assigned).expect(200)).body.data).toEqual([]);
  await manager.get(assigned + params + "&cursor=" + first.nextCursor).expect(400);
  await member.get(assigned + "?status=DONE&cursor=" + first.nextCursor).expect(400);
  for (const query of ["status=INVALID", "limit=101", "assigneeId=" + member.id, "cursor=bad", "search=" + "a".repeat(121)]) {
    await member.get(assigned + "?" + query).expect(400);
  }
  await foreign.owner.get(summary).expect(404);
  await foreign.owner.get(assigned).expect(404);
  const projectSearch = base + "/projects?search=PRIVATE";
  expect((await member.get(projectSearch).expect(200)).body.data).toMatchObject([{ id: f.project.id }]);
  expect((await co.get(projectSearch).expect(200)).body.data).toEqual([]);
  await foreign.owner.get(projectSearch).expect(404);
  await db.projectMembership.updateMany({ where: { projectId: f.project.id, memberId: member.id }, data: { endedAt: new Date() } });
  expect((await member.get(assigned).expect(200)).body.data).toEqual([]);
  expect((await member.get(summary).expect(200)).body.projectCount).toBe(0);
  expect((await member.get(projectSearch).expect(200)).body.data).toEqual([]);
  await db.project.update({ where: { id: f.project.id }, data: { archivedAt: new Date() } });
  expect((await auditor.get(summary).expect(200)).body).toMatchObject({ open: 0, projectCount: 0 });
  await db.membership.update({ where: { id: member.id }, data: { removedAt: new Date() } });
  await member.get(summary).expect(404);
  await member.get(assigned).expect(404);
  await member.get(projectSearch).expect(404);
  await db.organization.update({ where: { id: f.org.id }, data: { archivedAt: new Date() } });
  await f.owner.get(summary).expect(404);
});

it("keeps database statement count bounded beyond the first hundred projects", async () => {
  const f = await setup();
  const observed = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }),
    log: [{ emit: "event", level: "query" }] });
  let statements = 0;
  observed.$on("query", () => { statements++; });
  const service = createProjectService(observed);
  try {
    await service.dashboard(f.owner.userId, f.org.id);
    const initial = statements;
    const ids = Array.from({ length: 105 }, () => randomUUID()).sort();
    await db.project.createMany({ data: ids.map((id, i) => ({ id, organizationId: f.org.id,
      projectKey: "DEL-" + i, title: "Delivery " + i })) });
    await db.projectMembership.createMany({ data: ids.map(projectId => ({ projectId, organizationId: f.org.id, memberId: f.owner.id })) });
    await db.task.createMany({ data: ids.map(projectId => ({ projectId, organizationId: f.org.id, title: "Delivery task" })) });
    statements = 0;
    const result = await service.dashboard(f.owner.userId, f.org.id);
    expect(result).toMatchObject({ open: 105, projectCount: 106 });
    expect(result.projects).toHaveLength(5);
    // Prisma can skip the related project-title lookup when a deadline list is empty.
    expect(initial).toBeGreaterThan(0);
    expect(statements).toBe(initial);
    expect(statements).toBeLessThan(18);
    console.info(`Dashboard SQL statements: 1 project = ${initial}; 106 projects = ${statements}`);
    const path = `/api/v1/organizations/${f.org.id}/projects`;
    const first = (await f.owner.get(path + "?limit=100").expect(200)).body;
    expect(first.data).toHaveLength(100);
    const second = (await f.owner.get(path + "?limit=100&cursor=" + first.nextCursor).expect(200)).body;
    expect(second.data).toHaveLength(6);
    expect([...first.data, ...second.data].map(row => row.id)).toEqual([...ids, f.project.id].sort());
    expect((await f.owner.get(path + "?search=DEL-104").expect(200)).body.data).toMatchObject([{ id: ids[104] }]);
  } finally { await observed.$disconnect(); }
});

it("limits directory projection to live owner authority without granting content access", async () => {
  const f = await setup();
  const co = await f.member("owner");
  const read = await co.get(f.directory).expect(200);
  expect(read.headers["cache-control"]).toBe("no-store");
  expect(read.body.data).toEqual([{ id: f.project.id, title: f.project.title, archivedAt: null, hasActiveGrant: false }]);
  await co.get(f.projectPath).expect(404);
  const task = await db.task.create({ data: { organizationId: f.org.id, projectId: f.project.id, title: "PRIVATE TASK CANARY" } });
  await co.get(f.projectPath + `/tasks/${task.id}`).expect(404);
  await co.get(f.projectPath + `/tasks/${task.id}/comments`).expect(404);
  await co.get(f.projectPath + `/tasks?parentId=${task.id}`).expect(404);
  for (const suffix of ["/tasks", "/milestones", "/audit-events", "/workflow-rules", "/analytics"]) {
    await co.get(f.projectPath + suffix).expect(404);
  }
  expect((await co.get(`/api/v1/organizations/${f.org.id}/projects`).expect(200)).body.data).toEqual([]);
  for (const role of ["manager", "member", "auditor"] as const) {
    const m = await f.member(role); await m.get(f.directory).expect(403);
    await db.user.update({ where: { id: m.userId }, data: { platformAdmin: true } });
    await m.get(f.directory).expect(403);
  }
  const other = await setup(); await other.owner.get(f.directory).expect(404);
  await db.user.update({ where: { id: other.owner.userId }, data: { platformAdmin: true } });
  await other.owner.get(f.directory).expect(404);
  await db.membership.update({ where: { id: co.id }, data: { removedAt: new Date() } });
  await co.get(f.directory).expect(404);
  await db.user.update({ where: { id: f.owner.userId }, data: { disabledAt: new Date() } });
  await f.owner.get(f.directory).expect(404);
  await db.organization.update({ where: { id: other.org.id }, data: { archivedAt: new Date() } });
  await other.owner.get(other.directory).expect(404);
});

it("paginates deterministically with tenant, viewer, normalized search and limit bound signed cursors", async () => {
  const f = await setup(), foreign = await setup();
  const ids = [f.project.id];
  for (let i = 0; i < 3; i++) ids.push((await db.project.create({ data: { organizationId: f.org.id,
    projectKey: `PAGE-${i}`, title: "PRIVATE PROJECT CANARY", createdAt: new Date("2026-01-01"), archivedAt: i === 2 ? new Date() : null } })).id);
  const first = (await f.owner.get(f.directory + "?limit=1&search=PRIVATE").expect(200)).body;
  const cursor = first.nextCursor;
  const seen = first.data.map((p: {id: string}) => p.id);
  let next = cursor;
  while (next) {
    const page = (await f.owner.get(f.directory + "?limit=1&search=private&cursor=" + next).expect(200)).body;
    seen.push(...page.data.map((p: {id: string}) => p.id)); next = page.nextCursor;
  }
  expect(seen).toEqual(ids.sort());
  for (const query of ["limit=0", "limit=101", "limit=01", "limit=1.5", "limit=1&limit=2", "cursor=bad", "extra=x"]) {
    await f.owner.get(f.directory + "?" + query).expect(400);
  }
  for (const query of ["limit=2&search=private", "limit=1&search=other", "limit=1"]) {
    await f.owner.get(f.directory + "?" + query + "&cursor=" + cursor).expect(400);
  }
  await f.owner.get(f.directory + "?limit=1&search=private&cursor=" + cursor + "x").expect(400);
  const co = await f.member("owner");
  await co.get(f.directory + "?limit=1&search=private&cursor=" + cursor).expect(400);
  await foreign.owner.get(foreign.directory + "?limit=1&search=private&cursor=" + cursor).expect(400);
  await db.membership.update({ where: { id: f.owner.id }, data: { role: "manager" } });
  await f.owner.get(f.directory + "?limit=1&search=private&cursor=" + cursor).expect(403);
  expect((await co.get(f.directory + "?limit=100").expect(200)).body.data).toHaveLength(4);
});

it("recovers through the existing grant API once, updates normal discovery and attributes authorized audit history", async () => {
  const f = await setup(), co = await f.member("owner");
  await co.get(f.projectPath).expect(404);
  const responses = await Promise.all([1, 2].map(() => co.write("post", f.projectPath + "/grants", { membershipId: co.id })));
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  await co.get(f.projectPath).expect(200);
  expect((await co.get(`/api/v1/organizations/${f.org.id}/projects`).expect(200)).body.data.map((p: {id: string}) => p.id)).toContain(f.project.id);
  expect((await co.get(f.directory).expect(200)).body.data[0].hasActiveGrant).toBe(true);
  const events = await db.auditEvent.findMany({ where: { organizationId: f.org.id, subjectKey: f.project.id, action: "project.access_granted" } });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ actorMemberId: co.id, actorKind: "member", detail: { membershipId: co.id } });
  for (const path of [f.path, f.projectPath + "/audit-events"]) {
    expect((await co.get(path + "?action=project.access_granted").expect(200)).body.data.map((e: {id: string}) => e.id)).toContain(events[0].id);
  }
  await projects.revoke(f.owner.userId, f.org.id, f.project.id, co.id, "revoke");
  await co.get(f.projectPath).expect(404);
  expect((await co.get(f.directory).expect(200)).body.data[0].hasActiveGrant).toBe(false);
});

it("rejects self-recovery queued behind demotion, transfer, removal, archive and account disable commits", async () => {
  for (const change of ["demotion", "transfer", "removal", "archive", "disable"] as const) {
    const f = await setup(), co = await f.member("owner");
    let pending: Promise<unknown> | undefined;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM organizations WHERE id=${f.org.id}::uuid FOR UPDATE`;
      if (change === "disable") await tx.user.update({ where: { id: co.userId }, data: { disabledAt: new Date() } });
      pending = projects.grant(co.userId, f.org.id, f.project.id, co.id, "race").catch(error => error);
      if (change === "demotion" || change === "transfer") {
        await tx.membership.update({ where: { id: co.id }, data: { role: "manager" } });
        if (change === "transfer") await tx.membership.update({ where: { id: f.owner.id }, data: { role: "owner" } });
      }
      if (change === "removal") await tx.membership.update({ where: { id: co.id }, data: { removedAt: new Date() } });
      if (change === "archive") await tx.project.update({ where: { id: f.project.id }, data: { archivedAt: new Date() } });
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.1)`;
    });
    expect(await pending).toMatchObject({ status: ["demotion", "transfer"].includes(change) ? 403 : 404 });
    expect(await db.projectMembership.count({ where: { projectId: f.project.id, memberId: co.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId: f.org.id, action: "project.access_granted" } })).toBe(0);
    if (change === "archive") {
      expect((await f.owner.get(f.directory).expect(200)).body.data[0].archivedAt).toEqual(expect.any(String));
      await co.write("post", f.projectPath + "/grants", { membershipId: co.id }).expect(404);
    }
  }
});

it("serializes recovery and revocation and rolls back grants if audit persistence fails", async () => {
  const f = await setup(), co = await f.member("owner");
  await projects.grant(co.userId, f.org.id, f.project.id, co.id, "initial");
  let pending: Promise<unknown> | undefined;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id=${f.org.id}::uuid FOR UPDATE`;
    pending = projects.grant(co.userId, f.org.id, f.project.id, co.id, "regrant");
    await tx.projectMembership.updateMany({ where: { organizationId: f.org.id, projectId: f.project.id, memberId: co.id }, data: { endedAt: new Date() } });
    await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.1)`;
  });
  await pending;
  expect((await co.get(f.directory).expect(200)).body.data[0].hasActiveGrant).toBe(true);
  await projects.revoke(f.owner.userId, f.org.id, f.project.id, co.id, "revoke");
  expect((await co.get(f.directory).expect(200)).body.data[0].hasActiveGrant).toBe(false);
  const disabled = await f.member("owner");
  let disablePending: Promise<unknown> | undefined;
  await db.$transaction(async tx => {
    // Hold only the account row: recovery first obtains the organization lock,
    // then must wait on the owner's account lock and recheck availability.
    await tx.user.update({ where: { id: disabled.userId }, data: { disabledAt: new Date() } });
    disablePending = projects.grant(disabled.userId, f.org.id, f.project.id, disabled.id, "disable-race").catch(error => error);
    await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.1)`;
  });
  expect(await disablePending).toMatchObject({ status: 404 });
  expect(await db.projectMembership.count({ where: { projectId: f.project.id, memberId: disabled.id } })).toBe(0);
  const failing = db.$extends({ query: { auditEvent: { create() { throw new Error("Synthetic audit failure"); } } } });
  await expect(createProjectService(failing as unknown as PrismaClient).grant(co.userId, f.org.id, f.project.id, co.id, "failure")).rejects.toThrow("Synthetic audit failure");
  await co.get(f.projectPath).expect(404);
  expect(await db.auditEvent.count({ where: { organizationId: f.org.id, action: "project.access_granted" } })).toBe(2);
});
