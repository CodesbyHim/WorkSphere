import { createHash, createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { Redis } from "ioredis";
import { beforeAll, afterAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import { hashPassword } from "../src/identity/password.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { memberReview } from "../src/organizations/membership-contract.js";
import type { Invalidation } from "../src/realtime/transport.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 8 }) });
const service = createOrganizationService(prisma);
const secret = Buffer.alloc(32, 7).toString("base64url");
const configResult = parseEnvironment({ POSTGRES_PASSWORD: "fixture", REDIS_PASSWORD: "fixture", AUTH_JWT_SECRET: secret,
  AUTH_TRUSTED_ORIGIN: "http://localhost:3000" });
if (!configResult.success) throw new Error("Invalid integration configuration");
const users = {
  owner: "00000000-013b-4000-8000-000000000011", willowOwner: "00000000-013b-4000-8000-000000000012",
  manager: "00000000-013b-4000-8000-000000000013", auditor: "00000000-013b-4000-8000-000000000014",
  former: "00000000-013b-4000-8000-000000000015", platformAdmin: "00000000-013b-4000-8000-000000000016",
};
const organizations = { cobalt: "00000000-013b-4000-8000-000000000001", willow: "00000000-013b-4000-8000-000000000002" };
const origin = "http://localhost:3000";
let actingUser = users.owner;
let sessionId: string = randomUUID();
const csrfToken = () => createHmac("sha256", Buffer.from(secret, "base64url")).update(`csrf:${sessionId}`).digest("base64url");
const sessions = { authenticate: async () => ({ identity: { id: actingUser }, sessionId }) };
const port = Number(process.env.TEST_REDIS_PORT);
const redisPassword = process.env.TEST_REDIS_PASSWORD;
if (!Number.isInteger(port) || port < 1 || port > 65535 || !redisPassword) throw new Error("An isolated Redis test target is required.");
const redis = new Redis({ host: "127.0.0.1", port, password: redisPassword, lazyConnect: true, connectTimeout: 1000, maxRetriesPerRequest: 0 });
const checks = { postgres: async () => true, redis: async () => true, analytics: async () => true };
const published: Invalidation[] = [];
const realtime: Parameters<typeof createApp>[3] = {
  transport: { publish: event => { published.push(event); }, subscribe: () => () => true, close: () => undefined },
  streams: { open: () => undefined, close: () => undefined },
};
const dependencies = { sessions, redis, ensureRedisReady: async () => { await redis.ping(); }, config: configResult.data, prisma } as unknown as AuthDependencies;
const app = createApp(checks, () => true, dependencies, realtime);
const mutation = (method: "post" | "patch" | "delete", path: string, application = app) => request(application)[method](path).set("Origin", origin)
  .set("X-CSRF-Token", csrfToken()).set("Cookie", [`ws_access=fake`, `ws_csrf=${csrfToken()}`]).set("Content-Type", "application/json");
const read = (path: string) => request(app).get(path).set("Cookie", "ws_access=fake");
const createOrg = (userId = users.owner) => service.create(userId, `Integration ${randomUUID()}`, "organization-integration");
const addMember = (organizationId: string, userId: string, role = "member") => prisma.membership.create({ data: { organizationId, userId, role } });
const addUser = (email = `${randomUUID()}@example.test`, displayName = "Test invitee", passwordHash = "!") =>
  prisma.user.create({ data: { normalizedEmail: email, displayName, passwordHash } });
const makeInvite = (orgId: string, email: string, role = "member") => service.invite(users.owner, orgId, email, role, "invitation-integration");
const review = (member: { role: string; joinedAt: Date }, enabled = true) =>
  memberReview.parse({ role: member.role, joinedAt: member.joinedAt.toISOString(), enabled });
const password = "synthetic-transfer-password";
let verifier: string;
async function transferFixture(targetRole = "member") {
  const user = await addUser(undefined, "Transfer owner", verifier);
  const org = await createOrg(user.id);
  const actor = await prisma.membership.findFirstOrThrow({ where: { organizationId: org.id, userId: user.id } });
  const target = await addMember(org.id, (await addUser()).id, targetRole);
  const session = await prisma.authSession.create({ data: { userId: user.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  const expected = { actorMembershipId: actor.id, actor: review(actor), target: review(target) };
  return { org, actor, target, session, expected };
}

beforeAll(async () => {
  const [db] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(db.name).toBe("worksphere_test");
  await seedFixtures(url.href);
  verifier = await hashPassword(password);
  await redis.connect();
});
afterAll(async () => { redis.disconnect(); await prisma.$disconnect(); });

it("creates an organization with its initial owner and transactional audit event", async () => {
  const result = await createOrg();
  const owner = await prisma.membership.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: result.id, userId: users.owner } } });
  expect(owner.role).toBe("owner");
  expect(await prisma.auditEvent.count({ where: { organizationId: result.id, action: "organization.created" } })).toBe(1);
});

it("lists only the caller's active tenants and hides cross-tenant retrieval", async () => {
  expect((await service.list(users.owner)).map(x => x.id)).toContain(organizations.cobalt);
  await expect(service.get(users.owner, organizations.willow)).rejects.toMatchObject({ status: 404 });
  await expect(service.get(users.willowOwner, organizations.cobalt)).rejects.toMatchObject({ status: 404 });
});

it("keeps the organization list shape compatible while scoping membership role data", async () => {
  const listed = await request(app).get("/api/v1/organizations?limit=1").set("Cookie", "ws_access=fake").expect(200);
  const row = listed.body.data[0] as { id: string; name: string; slug: string; createdAt: string; membership: { id: string; role: string } };
  expect(row).toMatchObject({ id: expect.any(String), name: expect.any(String), slug: expect.any(String), createdAt: expect.any(String) });
  expect(row.membership).toEqual({ id: expect.any(String), role: "owner" });
  expect(listed.body.nextCursor).toEqual(expect.any(String));
  expect((await service.list(users.former)).length).toBe(0);
  expect((await service.list(users.platformAdmin)).length).toBe(0);
});

it("allows owner membership changes and denies managers and auditors", async () => {
  const candidate = await addUser(); const member = await addMember(organizations.cobalt, candidate.id);
  await service.changeRole(users.owner, organizations.cobalt, member.id, "auditor", review(member), "membership-integration");
  await expect(service.changeRole(users.manager, organizations.cobalt, member.id, "owner", review(member), "denied"))
    .rejects.toMatchObject({ status: 403 });
  await expect(service.remove(users.auditor, organizations.cobalt, member.id, review(member), "denied"))
    .rejects.toMatchObject({ status: 403 });
  await expect(service.invite(users.manager, organizations.cobalt, "new@example.test", "member", "denied"))
    .rejects.toMatchObject({ status: 403 });
  expect(await prisma.auditEvent.count({ where: { organizationId: organizations.cobalt, subjectKey: member.id, action: "membership.role_changed", requestId: "membership-integration" } })).toBe(1);
});

it("rejects invitation-based owner escalation", async () => {
  await expect(makeInvite(organizations.cobalt, `${randomUUID()}@example.test`, "owner"))
    .rejects.toMatchObject({ status: 400 });
});

it("requires the transfer operation to grant an owner role", async () => {
  const org = await createOrg(); const invitee = await addUser(); const member = await addMember(org.id, invitee.id);
  await expect(service.changeRole(users.owner, org.id, member.id, "owner", review(member), "role-escalation"))
    .rejects.toMatchObject({ status: 409 });
  expect((await prisma.membership.findUniqueOrThrow({ where: { id: member.id } })).role).toBe("member");
});

it("protects the last active owner from demotion and removal", async () => {
  const org = await createOrg(); const member = await prisma.membership.findFirstOrThrow({ where: { organizationId: org.id } });
  await expect(service.changeRole(users.owner, org.id, member.id, "manager", review(member), "last-owner"))
    .rejects.toMatchObject({ status: 409 });
  await expect(service.remove(users.owner, org.id, member.id, review(member), "last-owner"))
    .rejects.toMatchObject({ status: 409 });
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: { in: ["membership.role_changed", "membership.removed"] } } })).toBe(0);
});

it("transfers ownership atomically and records the matching audit event", async () => {
  const { org, actor, session, target, expected } = await transferFixture();
  await service.transfer(actor.userId, session.id, org.id, target.id, expected, password, "transfer-integration");
  expect((await prisma.membership.findMany({ where: { organizationId: org.id, removedAt: null }, orderBy: { role: "asc" } })).map(m => m.role).sort()).toEqual(["manager", "owner"]);
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: "organization.ownership_transferred", requestId: "transfer-integration" } })).toBe(1);
});

it("creates hashed invitations and accepts only for the matching identity once", async () => {
  const org = await createOrg(); const invitee = await addUser();
  const result = await makeInvite(org.id, invitee.normalizedEmail);
  expect(Buffer.from(result.token, "base64url")).toHaveLength(32);
  const row = await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } });
  expect(Buffer.from(row.tokenDigest)).toEqual(createHash("sha256").update(result.token).digest());
  expect(JSON.stringify(row)).not.toContain(result.token);
  await expect(service.accept(users.owner, result.token, "wrong-identity")).rejects.toMatchObject({ status: 404 });
  await expect(service.accept(invitee.id, result.token, "accept-integration")).resolves.toMatchObject({ organizationId: org.id, role: "member" });
  await expect(service.accept(invitee.id, result.token, "duplicate-accept")).rejects.toMatchObject({ status: 409 });
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: "invitation.accepted", requestId: "accept-integration" } })).toBe(1);
});

it("preserves the role and pending invitation when an invitee is already active", async () => {
  const org = await createOrg();
  const invitee = await addUser();
  const offer = await makeInvite(org.id, invitee.normalizedEmail);
  const member = await addMember(org.id, invitee.id, "owner");
  await expect(service.accept(invitee.id, offer.token, "active-invitee")).rejects.toMatchObject({ status: 409 });
  expect(await prisma.membership.findUniqueOrThrow({ where: { id: member.id } })).toMatchObject({ role: "owner", removedAt: null });
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: offer.invitation.id } }))
    .toMatchObject({ state: "pending", acceptedMemberId: null, resolvedAt: null });
  expect(await prisma.auditEvent.count({ where: { requestId: "active-invitee", organizationId: org.id } })).toBe(0);
});

it("rejects a disabled transfer target and excludes disabled co-owners from last-owner protection", async () => {
  const { org, actor: owner, target: successor, expected, session } = await transferFixture("owner");
  await prisma.user.update({ where: { id: successor.userId }, data: { disabledAt: new Date() } });
  await expect(service.transfer(owner.userId, session.id, org.id, successor.id, expected, password, "disabled-transfer"))
    .rejects.toMatchObject({ status: 409, code: "STALE_MEMBERSHIP" });
  await expect(service.remove(owner.userId, org.id, owner.id, review(owner), "last-enabled-owner")).rejects.toMatchObject({ status: 409 });
  expect(await prisma.membership.findUniqueOrThrow({ where: { id: owner.id } })).toMatchObject({ role: "owner", removedAt: null });
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, requestId: { in: ["disabled-transfer", "last-enabled-owner"] } } })).toBe(0);
});

it("rejects expired and revoked invitations", async () => {
  const org = await createOrg(); const expiredUser = await addUser();
  const expired = await makeInvite(org.id, expiredUser.normalizedEmail);
  await prisma.$executeRaw`UPDATE invitations SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = ${expired.invitation.id}::uuid`;
  await expect(service.accept(expiredUser.id, expired.token, "expired" )).rejects.toMatchObject({ status: 409 });
  const revokedUser = await addUser(); const revoked = await makeInvite(org.id, revokedUser.normalizedEmail);
  await service.revoke(users.owner, org.id, revoked.invitation.id, "revoke-integration");
  await expect(service.accept(revokedUser.id, revoked.token, "revoked" )).rejects.toMatchObject({ status: 409 });
});

it("serializes simultaneous acceptance so a token is consumed once", async () => {
  const org = await createOrg(); const invitee = await addUser(); const invite = await makeInvite(org.id, invitee.normalizedEmail);
  const outcomes = await Promise.allSettled([service.accept(invitee.id, invite.token, "parallel-accept"), service.accept(invitee.id, invite.token, "parallel-accept")]);
  expect(outcomes.filter(x => x.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter(x => x.status === "rejected")).toHaveLength(1);
  expect(await prisma.membership.count({ where: { organizationId: org.id, userId: invitee.id, removedAt: null } })).toBe(1);
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: "invitation.accepted", requestId: "parallel-accept" } })).toBe(1);
});

it("serializes concurrent owner transfer and removal, preserving an owner", async () => {
  const { org, actor, target, session, expected } = await transferFixture("owner");
  const outcomes = await Promise.allSettled([
    service.transfer(actor.userId, session.id, org.id, target.id, expected, password, "parallel-transfer"),
    service.remove(actor.userId, org.id, target.id, review(target), "parallel-remove"),
  ]);
  expect(outcomes.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(await prisma.membership.count({ where: { organizationId: org.id, role: "owner", removedAt: null } })).toBeGreaterThanOrEqual(1);
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, requestId: { in: ["parallel-transfer", "parallel-remove"] } } })).toBe(1);
});

it("rechecks actor membership after serialized revocation and leaves no audit for rejected writes", async () => {
  const org = await createOrg(); const ownerMember = await prisma.membership.findFirstOrThrow({ where: { organizationId: org.id } });
  const secondOwnerUser = await addUser(); const secondOwner = await addMember(org.id, secondOwnerUser.id, "owner");
  const operations = await Promise.allSettled([
    service.remove(users.owner, org.id, ownerMember.id, review(ownerMember), "self-revoke"),
    service.changeRole(users.owner, org.id, secondOwner.id, "manager", review(secondOwner), "revoked-actor-write"),
  ]);
  expect(operations.some(x => x.status === "rejected" && [404, 409].includes((x.reason as { status?: number }).status ?? 0))).toBe(true);
  expect(await prisma.membership.count({ where: { organizationId: org.id, role: "owner", removedAt: null } })).toBeGreaterThanOrEqual(1);
  const writeAudit = await prisma.auditEvent.count({ where: { organizationId: org.id, requestId: "revoked-actor-write" } });
  expect(writeAudit).toBe(operations[1]?.status === "fulfilled" ? 1 : 0);
});

it("exercises endpoint authentication, CSRF, validation, isolation and owner authorization", async () => {
  const noAuth = createApp({ postgres: async () => true, redis: async () => true, analytics: async () => true }, () => true,
    { sessions: { authenticate: async () => { throw new AuthenticationError(); } }, redis: {} as never, config: configResult.data, prisma } as unknown as AuthDependencies);
  await request(noAuth).get("/api/v1/organizations").expect(401);
  await request(app).post("/api/v1/organizations").set("Origin", origin).set("Cookie", "ws_access=fake").send({ name: "CSRF test" }).expect(403);
  await mutation("post", "/api/v1/organizations").send({ name: "" }).expect(400);
  const created = await mutation("post", "/api/v1/organizations").send({ name: `API ${randomUUID()}` }).expect(201);
  const orgId = created.body.organization.id as string;
  const listed = await request(app).get("/api/v1/organizations").set("Cookie", "ws_access=fake").expect(200);
  expect(listed.body.data.some((row: { id: string }) => row.id === orgId)).toBe(true);
  await request(app).get(`/api/v1/organizations/${orgId}/memberships`).set("Cookie", "ws_access=fake").expect(200);
  await request(app).get(`/api/v1/organizations/${organizations.willow}`).set("Cookie", "ws_access=fake").expect(404);
  actingUser = users.manager;
  const cobaltOwner = await prisma.membership.findFirstOrThrow({ where: { organizationId: organizations.cobalt, userId: users.owner } });
  await mutation("patch", `/api/v1/organizations/${organizations.cobalt}/memberships/${cobaltOwner.id}`)
    .send({ role: "owner", expected: review(cobaltOwner) }).expect(403);
  actingUser = users.owner;
  const apiInvitee = await addUser();
  const issued = await mutation("post", `/api/v1/organizations/${orgId}/invitations`).send({ email: apiInvitee.normalizedEmail, role: "member" }).expect(201);
  expect(issued.body.token).toEqual(expect.any(String));
  const invitationList = await request(app).get(`/api/v1/organizations/${orgId}/invitations`).set("Cookie", "ws_access=fake").expect(200);
  expect(JSON.stringify(invitationList.body)).not.toContain(issued.body.token);
  actingUser = apiInvitee.id;
  await mutation("post", "/api/v1/organizations/invitations/accept").send({ token: issued.body.token }).expect(200);
  actingUser = users.owner;
  expect((await prisma.membership.findFirstOrThrow({ where: { organizationId: orgId, userId: users.owner } })).role).toBe("owner");
});

it("creates the first organization and authorizes, validates and audits settings edits", async () => {
  const owner = await addUser();
  const existing = await createOrg();
  actingUser = owner.id;
  try {
    expect((await read("/api/v1/organizations").expect(200)).body.data).toEqual([]);
    const created = await mutation("post", "/api/v1/organizations").send({ name: `First ${randomUUID()}` }).expect(201);
    const id = created.body.organization.id as string;
    const path = `/api/v1/organizations/${id}`;
    await mutation("patch", path).send({ slug: "---" }).expect(400);
    await mutation("patch", path).send({ name: "Must roll back", slug: existing.slug }).expect(409);
    expect(await prisma.auditEvent.count({ where: { organizationId: id, action: "organization.updated" } })).toBe(0);
    const updated = await mutation("patch", path).send({ name: "New name", slug: `NEW ${id}` }).expect(200);
    expect(updated.body.organization).toMatchObject({ name: "New name", slug: `new-${id}`, membership: { role: "owner" } });
    const member = await addMember(id, (await addUser()).id);
    actingUser = member.userId;
    const detail = await read(path).expect(200);
    expect(detail.body.organization.membership).toEqual({ id: member.id, role: "member", joinedAt: member.joinedAt.toISOString() });
    await mutation("patch", path).send({ name: "Unauthorized" }).expect(403);
    await read(`${path}/memberships`).expect(403);
    expect(await prisma.auditEvent.count({ where: { organizationId: id, action: "organization.updated" } })).toBe(1);
  } finally { actingUser = users.owner; }
});

it("filters the owner directory before stable pagination and rejects invalid cursor scopes", async () => {
  const org = await createOrg();
  const other = await createOrg();
  const one = await addMember(org.id, (await addUser(undefined, "Search Name")).id);
  const two = await addMember(org.id, (await addUser(`search-${randomUUID()}@example.test`, "Disabled member")).id);
  await prisma.user.update({ where: { id: two.userId }, data: { disabledAt: new Date() } });
  await addMember(org.id, (await addUser(undefined, "Search Auditor")).id, "auditor");
  const removed = await addMember(org.id, (await addUser(undefined, "Search Removed")).id);
  await service.remove(users.owner, org.id, removed.id, review(removed), "directory-fixture-removal");
  const path = `/api/v1/organizations/${org.id}/memberships`;
  const filters = "limit=1&role=member&search=SEARCH";
  const first = await read(`${path}?${filters}`).expect(200);
  const cursor = first.body.nextCursor as string;
  const second = await read(`${path}?limit=1&role=member&search=%20search%20&cursor=${cursor}`).expect(200);
  const rows = [...first.body.data, ...second.body.data];
  expect(rows.map(row => row.id)).toEqual([one.id, two.id].sort());
  expect(rows.find(row => row.id === two.id)).toMatchObject({ enabled: false, role: "member" });
  expect(Object.keys(rows[0].user).sort()).toEqual(["displayName", "normalizedEmail"]);
  expect(second.body.nextCursor).toBeNull();
  expect((await read(`${path}?search=%25`).expect(200)).body.data).toEqual([]);
  for (const query of ["cursor=bad", "limit=101", "limit=1&limit=2", "role=admin", `search=${"x".repeat(121)}`,
    `limit=2&role=member&search=search&cursor=${cursor}`, `limit=1&role=auditor&search=search&cursor=${cursor}`,
    `limit=1&role=member&search=other&cursor=${cursor}`]) {
    await read(`${path}?${query}`).expect(400);
  }
  await read(`/api/v1/organizations/${other.id}/memberships?${filters}&cursor=${cursor}`).expect(400);
});

it("requires reviewed state for membership writes and refuses stale and foreign targets without audit or publication", async () => {
  const org = await createOrg();
  const other = await createOrg();
  const target = await addMember(org.id, (await addUser()).id);
  const foreign = await addMember(other.id, (await addUser()).id);
  const base = `/api/v1/organizations/${org.id}/memberships`;
  const path = `${base}/${target.id}`;
  published.length = 0;
  await mutation("delete", path).send({}).expect(400);
  await mutation("patch", path).send({ role: "manager", expected: review(target) }).expect(200);
  expect(published).toEqual([{ version: 1, type: "access.changed", organizationId: org.id }]);
  await mutation("patch", path).send({ role: "auditor", expected: review(target) }).expect(409);
  const stale = await mutation("delete", path).send({ expected: review(target) }).expect(409);
  expect(stale.body.error.code).toBe("STALE_MEMBERSHIP");
  await mutation("delete", `${base}/${foreign.id}`).send({ expected: review(foreign) }).expect(404);
  expect(published).toHaveLength(1);
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: { in: ["membership.role_changed", "membership.removed"] } } })).toBe(1);
});

it("keeps grants and existing assignments on auditor demotion and clears them on membership removal", async () => {
  const org = await createOrg();
  const unrelated = await createOrg();
  const user = await addUser();
  const target = await addMember(org.id, user.id);
  await addMember(unrelated.id, user.id);
  const projects = createProjectService(prisma);
  const work = createWorkService(prisma);
  const project = await projects.createProject(users.owner, org.id, "REVIEW", "Review assignments", "project-fixture");
  await projects.grant(users.owner, org.id, project.id, target.id, "grant-fixture");
  const task = await work.createTask(users.owner, org.id, project.id, {
    title: "Assigned work", description: "", status: "TODO", priority: "MEDIUM", dueOn: null, milestoneId: null, assigneeId: target.id, parentId: null,
  });
  const path = `/api/v1/organizations/${org.id}/memberships/${target.id}`;
  await mutation("patch", path).send({ role: "auditor", expected: review(target) }).expect(200);
  const projectGrant = { organizationId: org.id, projectId: project.id, memberId: target.id };
  expect(await prisma.projectMembership.count({ where: { ...projectGrant, endedAt: null } })).toBe(1);
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId).toBe(target.id);
  const activeSession = await prisma.authSession.create({ data: { userId: user.id, expiresAt: new Date(Date.now() + 3_600_000) } });
  await mutation("delete", path).send({ expected: review({ ...target, role: "auditor" }) }).expect(204);
  expect(await prisma.projectMembership.count({ where: { ...projectGrant, endedAt: { not: null } } })).toBe(1);
  expect(await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ assigneeId: null, version: 2 });
  expect(await prisma.activity.count({ where: { organizationId: org.id, taskId: task.id, kind: "task.assignment_revoked" } })).toBe(1);
  expect(await prisma.authSession.findUniqueOrThrow({ where: { id: activeSession.id } })).toMatchObject({ revokedAt: null });
  expect((await service.list(user.id)).map(item => item.id)).toEqual([unrelated.id]);
});

it("rate-limits transfer, checks credentials and both reviews, and publishes only after commit", async () => {
  const { org, actor, target, session, expected } = await transferFixture();
  const invitee = await addUser();
  const invite = await service.invite(actor.userId, org.id, invitee.normalizedEmail, "member", "prior-sponsorship");
  const path = `/api/v1/organizations/${org.id}/ownership-transfer`;
  const originalSession = sessionId;
  const submit = (details = expected, credential = password) => mutation("post", path).send({ membershipId: target.id, expected: details, password: credential });
  actingUser = actor.userId;
  sessionId = session.id;
  published.length = 0;
  try {
    const invalid = await submit(expected, "synthetic-incorrect-password").expect(403);
    expect(invalid.body.error.code).toBe("CREDENTIAL_VERIFICATION_FAILED");
    expect(invalid.headers["cache-control"]).toBe("no-store");
    await submit({ ...expected, actorMembershipId: randomUUID() }).expect(409);
    await submit({ ...expected, target: { ...expected.target, role: "manager" } }).expect(409);
    const unavailable = createApp(checks, () => true, { ...dependencies, ensureRedisReady: async () => { throw new Error("Redis unavailable"); } }, realtime);
    await mutation("post", path, unavailable).send({ membershipId: target.id, expected, password }).expect(503);
    expect(published).toEqual([]);
    const success = await submit().expect(200);
    expect(success.body.membership).toEqual({ id: target.id, role: "owner", joinedAt: target.joinedAt.toISOString() });
    expect(published).toEqual([{ version: 1, type: "access.changed", organizationId: org.id }]);
    await submit().expect(403);
    const limited = await submit().expect(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(published).toHaveLength(1);
    const audits = await prisma.auditEvent.findMany({ where: { organizationId: org.id, action: { in: ["organization.ownership_transferred", "invitation.revoked"] } } });
    expect(audits.map(audit => audit.action).sort()).toEqual(["invitation.revoked", "organization.ownership_transferred"]);
    expect(JSON.stringify(audits)).not.toContain(password);
    expect(await prisma.invitation.findUniqueOrThrow({ where: { id: invite.invitation.id } })).toMatchObject({ state: "revoked" });
    await expect(service.accept(invitee.id, invite.token, "revoked-sponsorship")).rejects.toMatchObject({ status: 409 });
  } finally { actingUser = users.owner; sessionId = originalSession; }
});

it("rolls back both transfer roles, invitation revocation and audit on an injected late failure", async () => {
  const { org, actor, target, session, expected } = await transferFixture();
  const invite = await service.invite(actor.userId, org.id, (await addUser()).normalizedEmail, "member", "rollback-sponsorship");
  const broken = prisma.$extends({ query: { auditEvent: {
    async create({ args, query }) {
      const result = await query(args);
      if (args.data.action === "organization.ownership_transferred") throw new Error("Injected audit failure");
      return result;
    },
  } } });
  const application = createApp(checks, () => true, { ...dependencies, prisma: broken as unknown as PrismaClient }, realtime);
  const originalSession = sessionId;
  actingUser = actor.userId;
  sessionId = session.id;
  published.length = 0;
  try {
    await mutation("post", `/api/v1/organizations/${org.id}/ownership-transfer`, application)
      .send({ membershipId: target.id, expected, password }).expect(500);
    expect(published).toEqual([]);
    expect(await prisma.membership.findUniqueOrThrow({ where: { id: actor.id } })).toMatchObject({ role: "owner" });
    expect(await prisma.membership.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ role: "member" });
    expect(await prisma.invitation.findUniqueOrThrow({ where: { id: invite.invitation.id } })).toMatchObject({ state: "pending" });
    expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: { in: ["organization.ownership_transferred", "invitation.revoked"] } } })).toBe(0);
  } finally { actingUser = users.owner; sessionId = originalSession; }
});
