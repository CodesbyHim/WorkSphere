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
import { hashPassword, verifyPassword } from "../src/identity/password.js";
import { createSessionService } from "../src/identity/sessions.js";
import { digestAttemptKey } from "../src/identity/attempt-limit.js";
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
const createOrg = (userId = users.owner) => prisma.organization.create({ data: {
  name: "Organization fixture", slug: `fixture-${randomUUID()}`, memberships: { create: { userId, role: "owner" } },
} });
async function useCreateSession(userId: string) {
  actingUser = userId;
  sessionId = (await prisma.authSession.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
}
const addMember = (organizationId: string, userId: string, role = "member") => prisma.membership.create({ data: { organizationId, userId, role } });
const addUser = (email = `${randomUUID()}@example.test`, displayName = "Test invitee", passwordHash = "!") =>
  prisma.user.create({ data: { normalizedEmail: email, displayName, passwordHash } });
const makeInvite = (orgId: string, email: string, role = "member") => service.invite(users.owner, orgId, email, role, "invitation-integration");
const provisionApp = () => createApp(checks, () => true, {
  ...dependencies, sessions: createSessionService(prisma, secret),
  config: { ...dependencies.config, NODE_ENV: "test", AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" },
}, realtime);
const provisionPath = "/api/v1/auth/invitations/provision";
const newPassword = "synthetic-provisioning-password";
const provisionInput = (token: string) => ({ token, displayName: " New member ", password: newPassword });
const provisionRequest = (application: ReturnType<typeof createApp>, token: string) =>
  request(application).post(provisionPath).set("Origin", origin).send(provisionInput(token));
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
  const result = await service.create(users.owner, `Integration ${randomUUID()}`, "organization-integration");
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

it("binds discovery cursors to the caller and keeps paging after boundary access is lost", async () => {
  const user = await addUser();
  const pair = await Promise.all([createOrg(user.id), createOrg(user.id)]);
  const [first, second] = pair.sort((left, right) => left.id.localeCompare(right.id));
  const base = "/api/v1/organizations?limit=1";
  actingUser = user.id;
  try {
    const page = await read(base).expect(200);
    expect(page.body.data.map(({ id }: { id: string }) => id)).toEqual([first.id]);
    const next = `${base}&cursor=${page.body.nextCursor}`;
    await read(`${base}&cursor=${organizations.willow}`).expect(400);
    await read(`/api/v1/organizations?limit=2&cursor=${page.body.nextCursor}`).expect(400);
    await read(`${base}&limit=2`).expect(400);
    actingUser = users.willowOwner;
    await read(next).expect(400);
    actingUser = user.id;
    await prisma.organization.update({ where: { id: first.id }, data: { archivedAt: new Date() } });
    expect((await read(next).expect(200)).body).toMatchObject({ data: [{ id: second.id }], nextCursor: null });
  } finally { actingUser = users.owner; }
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

it.each([false, true])("rejects stale ownership transfer after a credential write (session revoked: %s)", async revoke => {
  const { org, actor, target, expected, session } = await transferFixture();
  const requestId = `transfer-credential-race-${revoke}`;
  let result: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.user.update({ where: { id: actor.userId }, data: { credentialVersion: { increment: 1 } } });
    result = service.transfer(actor.userId, session.id, org.id, target.id, expected, password, requestId).catch(error => error);
    await expect.poll(async () => {
      const [{ blocked }] = await tx.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid}::integer = ANY(pg_blocking_pids(pid))
      ) AS blocked`;
      return blocked;
    }, { timeout: 3000 }).toBe(true);
    await tx.$queryRaw`SELECT id FROM auth_sessions WHERE id=${session.id}::uuid FOR UPDATE NOWAIT`;
    if (revoke) await tx.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
  });
  expect(await result).toMatchObject({ code: "CREDENTIAL_VERIFICATION_FAILED" });
  expect(await prisma.membership.findUniqueOrThrow({ where: { id: actor.id } })).toMatchObject({ role: "owner" });
  expect(await prisma.membership.findUniqueOrThrow({ where: { id: target.id } })).toMatchObject({ role: "member" });
  expect(await prisma.auditEvent.count({ where: { requestId } })).toBe(0);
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
  expect(Buffer.from(result.token!, "base64url")).toHaveLength(32);
  const row = await prisma.invitation.findUniqueOrThrow({ where: { id: result.invitation.id } });
  expect(Buffer.from(row.tokenDigest)).toEqual(createHash("sha256").update(result.token!).digest());
  expect(JSON.stringify(row)).not.toContain(result.token!);
  await expect(service.accept(users.owner, result.token!, "wrong-identity")).rejects.toMatchObject({ status: 404 });
  await expect(service.accept(invitee.id, result.token!, "accept-integration")).resolves.toMatchObject({ organizationId: org.id, role: "member" });
  await expect(service.accept(invitee.id, result.token!, "duplicate-accept")).rejects.toMatchObject({ status: 409 });
  expect(await prisma.auditEvent.count({ where: { organizationId: org.id, action: "invitation.accepted", requestId: "accept-integration" } })).toBe(1);
});

it("preserves the role and pending invitation when an invitee is already active", async () => {
  const org = await createOrg();
  const invitee = await addUser();
  const offer = await makeInvite(org.id, invitee.normalizedEmail);
  const member = await addMember(org.id, invitee.id, "owner");
  await expect(service.accept(invitee.id, offer.token!, "active-invitee")).rejects.toMatchObject({ status: 409 });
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
  await expect(service.accept(expiredUser.id, expired.token!, "expired" )).rejects.toMatchObject({ status: 409 });
  const revokedUser = await addUser(); const revoked = await makeInvite(org.id, revokedUser.normalizedEmail);
  await service.revoke(users.owner, org.id, revoked.invitation.id, "revoke-integration");
  await expect(service.accept(revokedUser.id, revoked.token!, "revoked" )).rejects.toMatchObject({ status: 409 });
});

it("lists effective states, protects tenant scope and retires expired offers only when replaced", async () => {
  const org = await createOrg();
  const other = await createOrg();
  const invitee = await addUser();
  const base = `/api/v1/organizations/${org.id}/invitations`;
  const issued = await mutation("post", base).set("Host", "untrusted.example")
    .send({ email: ` ${invitee.normalizedEmail.toUpperCase()} `, role: "auditor" }).expect(201);
  const first = issued.body.invitation;
  expect(issued.body.invitationOrigin).toBe(origin);
  expect(first.normalizedEmail).toBe(invitee.normalizedEmail);
  expect(Date.parse(first.expiresAt) - Date.parse(first.createdAt)).toBe(86_400_000);
  await mutation("post", base).send({ email: invitee.normalizedEmail, role: "owner" }).expect(400);
  await mutation("post", base).send({ email: invitee.normalizedEmail, role: "member" }).expect(409);
  await mutation("delete", `/api/v1/organizations/${other.id}/invitations/${first.id}`).send({}).expect(404);
  const member = await addUser();
  await addMember(org.id, member.id);
  actingUser = member.id;
  try {
    await read(base).expect(403);
    await mutation("post", base).send({ email: invitee.normalizedEmail, role: "member" }).expect(403);
    await mutation("delete", `${base}/${first.id}`).send({}).expect(403);
  } finally { actingUser = users.owner; }
  await prisma.$executeRaw`UPDATE invitations SET created_at = now() - interval '8 days',
    expires_at = now() - interval '1 day' WHERE id = ${first.id}::uuid`;
  const before = await prisma.invitation.findUniqueOrThrow({ where: { id: first.id } });
  const directory = await read(base).expect(200);
  expect(directory.body.data).toEqual([expect.objectContaining({ id: first.id, state: "expired", sponsor: { membershipId: expect.any(String), displayName: expect.any(String) } })]);
  expect(directory.text.includes(issued.body.token) || directory.text.includes("tokenDigest")).toBe(false);
  await expect(service.accept(invitee.id, issued.body.token, "expired-legacy")).rejects.toMatchObject({ status: 409 });
  await mutation("post", base).send({ email: invitee.normalizedEmail, role: "member" }).expect(201);
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: first.id } }))
    .toMatchObject({ state: "expired", expiresAt: before.expiresAt });
  const page = await read(`${base}?limit=1`).expect(200);
  const next = await read(`${base}?limit=1&cursor=${page.body.nextCursor}`).expect(200);
  expect(next.body.data[0].id).not.toBe(page.body.data[0].id);
  expect(next.body.nextCursor).toBeNull();
  await read(`/api/v1/organizations/${other.id}/invitations?limit=1&cursor=${page.body.nextCursor}`).expect(400);
  await read(`${base}?limit=1&cursor=${organizations.willow}`).expect(400);
});

it("returns sanitized authorized delivery outcomes and handles legacy invitations without delivery rows", async () => {
  const org = await createOrg();
  const base = `/api/v1/organizations/${org.id}/invitations`;
  const expected = new Map([
    ["pending", "queued"], ["submitted", "submitted"], ["delivered", "delivered"],
    ["failed", "failed"], ["bounced", "bounced"], ["unknown", "uncertain"], ["cancelled", "cancelled"],
  ]);
  const deliveryRows: Array<{ invitationId: string; email: string; state: string }> = [];
  for (const [state, status] of expected) {
    const email = `${state}-${randomUUID()}@example.test`;
    const invitation = await makeInvite(org.id, email);
    const delivery = await prisma.emailDelivery.create({ data: {
      organizationId: org.id, invitationId: invitation.invitation.id, provider: "resend",
      idempotencyKey: `status-${randomUUID()}`,
    } });
    if (state !== "pending") {
      const now = new Date();
      const values = state === "submitted" ? { state, submittedAt: now, providerMessageId: `message-${delivery.id}` }
        : state === "delivered" ? { state, submittedAt: now, deliveredAt: now, terminalAt: now, providerMessageId: `message-${delivery.id}` }
          : state === "bounced" ? { state, submittedAt: now, bouncedAt: now, terminalAt: now, providerMessageId: `message-${delivery.id}` }
            : { state, terminalAt: now };
      await prisma.emailDelivery.update({ where: { id: delivery.id }, data: values });
    }
    deliveryRows.push({ invitationId: invitation.invitation.id, email, state: status });
  }
  const legacy = await makeInvite(org.id, `legacy-${randomUUID()}@example.test`);
  const response = await read(base).expect(200);
  const entries = response.body.data as Array<Record<string, unknown>>;
  for (const expectedRow of deliveryRows) {
    const row = entries.find(item => item.id === expectedRow.invitationId)!;
    expect(row.emailDeliveryStatus).toBe(expectedRow.state);
    expect(Object.keys(row).sort()).toEqual(["createdAt", "emailDeliveryStatus", "expiresAt", "id", "normalizedEmail", "offeredRole", "resolvedAt", "sponsor", "state"].sort());
  }
  expect(entries.find(item => item.id === legacy.invitation.id)?.emailDeliveryStatus).toBeNull();
  expect(response.text).not.toMatch(/provider|errorCode|tokenDigest|ciphertext|idempotencyKey/i);
  const member = await addUser();
  await addMember(org.id, member.id);
  actingUser = member.id;
  try { await read(base).expect(403); }
  finally { actingUser = users.owner; }
});

it("projects invalid sponsor and legacy owner-role offers as revoked without rewriting them", async () => {
  const { org, actor, target } = await transferFixture("owner");
  const invitee = await addUser();
  const offer = await service.invite(actor.userId, org.id, invitee.normalizedEmail, "manager", "legacy-sponsor");
  await prisma.user.update({ where: { id: actor.userId }, data: { disabledAt: new Date() } });
  const directory = await service.invitations(target.userId, org.id);
  expect(directory[0]).toMatchObject({ state: "revoked", resolvedAt: null });
  await expect(service.accept(invitee.id, offer.token!, "legacy-sponsor")).rejects.toMatchObject({ status: 409 });
  await provisionRequest(provisionApp(), offer.token!).expect(409);
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: offer.invitation.id } })).toMatchObject({ state: "pending" });
  const replacement = await service.invite(target.userId, org.id, invitee.normalizedEmail, "manager", "replace-sponsor");
  await prisma.invitation.update({ where: { id: replacement.invitation.id }, data: { offeredRole: "owner" } });
  await expect(service.accept(invitee.id, replacement.token!, "legacy-owner")).rejects.toMatchObject({ status: 409 });
  expect((await service.invitations(target.userId, org.id)).every(row => row.state === "revoked")).toBe(true);
});

it("restores membership without restoring project grants or team rosters", async () => {
  const org = await createOrg();
  const user = await addUser();
  const former = await addMember(org.id, user.id);
  const projects = createProjectService(prisma);
  const project = await projects.createProject(users.owner, org.id, "RESTORE", "Restoration", "restore-fixture");
  await projects.grant(users.owner, org.id, project.id, former.id, "restore-fixture");
  const team = await prisma.team.create({ data: { organizationId: org.id, name: "Previous", canonicalName: "previous" } });
  await prisma.teamMembership.create({ data: { organizationId: org.id, teamId: team.id, memberId: former.id } });
  await service.remove(users.owner, org.id, former.id, review(former), "restore-fixture");
  const offer = await makeInvite(org.id, user.normalizedEmail, "auditor");
  await expect(service.accept(user.id, offer.token!, "restore-fixture")).resolves.toMatchObject({ membershipId: former.id, role: "auditor" });
  expect(await prisma.projectMembership.count({ where: { organizationId: org.id, memberId: former.id, endedAt: null } })).toBe(0);
  expect(await prisma.teamMembership.count({ where: { organizationId: org.id, memberId: former.id } })).toBe(0);
  expect(await prisma.auditEvent.findFirst({ where: { subjectKey: offer.invitation.id, action: "invitation.accepted" } }))
    .toMatchObject({ detail: { role: "auditor", restored: true } });
});

it("provisions a hashed credential, consumes the offer once and issues no session", async () => {
  const org = await createOrg();
  const email = `${randomUUID()}@example.test`;
  const offer = await makeInvite(org.id, email, "manager");
  const application = provisionApp();
  published.length = 0;
  const response = await provisionRequest(application, offer.token!).expect(201, { provisioned: true });
  expect(response.headers["set-cookie"]).toBeUndefined();
  expect(published).toEqual([{ version: 1, type: "access.changed", organizationId: org.id }]);
  const identity = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: email } });
  expect(identity).toMatchObject({ displayName: "New member", platformAdmin: false, identityOrigin: "synthetic",
    emailRecoveryPolicy: "operator_only", emailVerifiedAt: null, emailVerificationMethod: null });
  expect(identity.passwordHash.startsWith("$argon2id$") && await verifyPassword(identity.passwordHash, newPassword)).toBe(true);
  expect(await prisma.authSession.count({ where: { userId: identity.id } })).toBe(0);
  const membership = await prisma.membership.findFirstOrThrow({ where: { organizationId: org.id, userId: identity.id } });
  expect(membership.role).toBe("manager");
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: offer.invitation.id } }))
    .toMatchObject({ state: "accepted", acceptedMemberId: membership.id });
  const replay = await provisionRequest(application, offer.token!).expect(409);
  expect(replay.body.error.code).toBe("INVITATION_UNAVAILABLE");
  const events = await prisma.auditEvent.findMany({ where: { OR: [{ subjectKey: identity.id }, { subjectKey: offer.invitation.id }] } });
  expect(events.map(event => event.action).sort()).toEqual(["invitation.accepted", "invitation.created", "user.created"]);
  const projection = JSON.stringify([events, replay.body]);
  expect([email, newPassword, offer.token!, identity.passwordHash].some(value => projection.includes(value))).toBe(false);
});

it("preserves existing and disabled accounts and rejects active refresh credentials without rotating them", async () => {
  const application = provisionApp();
  const org = await createOrg();
  const existing = await addUser(undefined, "Existing", verifier);
  const disabled = await addUser();
  await prisma.user.update({ where: { id: disabled.id }, data: { disabledAt: new Date() } });
  const existingOffer = await makeInvite(org.id, existing.normalizedEmail);
  const disabledOffer = await makeInvite(org.id, disabled.normalizedEmail);
  await provisionRequest(application, existingOffer.token!).expect(409);
  await provisionRequest(application, disabledOffer.token!).expect(409);
  expect(await prisma.user.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({ passwordHash: verifier, displayName: "Existing" });
  expect(await prisma.user.findUniqueOrThrow({ where: { id: disabled.id } })).toMatchObject({ passwordHash: "!" });
  const sessions = createSessionService(prisma, secret);
  const session = await sessions.login(existing.normalizedEmail, password, "setup-session-guard");
  const freshOffer = await makeInvite(org.id, `${randomUUID()}@example.test`);
  const active = await provisionRequest(application, freshOffer.token!)
    .set("Cookie", `ws_refresh=${session.refreshToken}`).expect(409);
  expect(active.body.error.code).toBe("SESSION_ACTIVE");
  expect(await prisma.refreshToken.count({ where: { sessionId: session.sessionId, usedAt: null } })).toBe(1);
  expect(await prisma.invitation.count({ where: { id: { in: [existingOffer.invitation.id, disabledOffer.invitation.id, freshOffer.invitation.id] }, state: "pending" } })).toBe(3);
  await expect(service.accept(existing.id, existingOffer.token!, "existing-setup-fallback")).resolves.toMatchObject({ organizationId: org.id });
});

it("rolls back a losing cross-tenant account insert and allows signed-in acceptance of that offer", async () => {
  const first = await createOrg();
  const second = await createOrg();
  const email = `${randomUUID()}@example.test`;
  const a = await makeInvite(first.id, email.toUpperCase(), "manager");
  const b = await makeInvite(second.id, email, "auditor");
  const application = provisionApp();
  const results = await Promise.all([provisionRequest(application, a.token!), provisionRequest(application, b.token!)]);
  expect(results.map(result => result.status).sort()).toEqual([201, 409]);
  const user = await prisma.user.findUniqueOrThrow({ where: { normalizedEmail: email } });
  const losing = results[0].status === 409 ? a : b;
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: losing.invitation.id } })).toMatchObject({ state: "pending" });
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(1);
  expect(await prisma.auditEvent.count({ where: { action: "user.created", subjectKey: user.id } })).toBe(1);
  await service.accept(user.id, losing.token!, "cross-tenant-fallback");
  expect(await prisma.membership.count({ where: { userId: user.id } })).toBe(2);
});

it("rolls back redemption effects on an audit failure and limits before password hashing", async () => {
  const org = await createOrg();
  const email = `${randomUUID()}@example.test`;
  const offer = await makeInvite(org.id, email);
  await expect(service.provision(provisionInput(offer.token!), "", async () => undefined, true)).rejects.toThrow();
  expect(await prisma.user.count({ where: { normalizedEmail: email } })).toBe(0);
  expect(await prisma.membership.count({ where: { organizationId: org.id } })).toBe(1);
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: offer.invitation.id } })).toMatchObject({ state: "pending" });
  expect(await prisma.auditEvent.count({ where: { subjectKey: offer.invitation.id, action: "invitation.accepted" } })).toBe(0);
  const tokenKey = `auth:invitation:provision:token:${digestAttemptKey(offer.token!)}`;
  await redis.set(tokenKey, "6", "EX", 60);
  const limited = await provisionRequest(provisionApp(), offer.token!).set("X-Forwarded-For", "198.51.100.9").expect(429);
  expect(limited.headers["retry-after"]).toBe("60");
  expect(await redis.exists(`auth:invitation:provision:peer:${digestAttemptKey("198.51.100.9")}`)).toBe(0);
  const failing = createApp(checks, () => true, {
    ...dependencies, config: { ...dependencies.config, NODE_ENV: "test", AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING: "true" },
    ensureRedisReady: async () => { throw new Error("Synthetic Redis outage"); },
  });
  await provisionRequest(failing, offer.token!).expect(503);
  await mutation("post", "/api/v1/organizations/invitations/accept", failing).send({ token: offer.token! }).expect(503);
  await mutation("post", `/api/v1/organizations/${org.id}/invitations`, failing)
    .send({ email, role: "member" }).expect(503);
  expect(await prisma.user.count({ where: { normalizedEmail: email } })).toBe(0);
});

it("serializes revocation and ownership loss against redemption", async () => {
  const { org, actor, target, session, expected } = await transferFixture();
  const invitee = await addUser();
  const offer = await service.invite(actor.userId, org.id, invitee.normalizedEmail, "member", "revocation-race");
  const race = await Promise.allSettled([
    service.revoke(actor.userId, org.id, offer.invitation.id, "revocation-race"),
    service.accept(invitee.id, offer.token!, "revocation-race"),
  ]);
  expect(race.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const newEmail = `${randomUUID()}@example.test`;
  const second = await service.invite(actor.userId, org.id, newEmail, "member", "sponsor-race");
  let releaseHash!: () => void;
  let reachedLimit!: () => void;
  const hashingGate = new Promise<void>(resolve => { releaseHash = resolve; });
  const preflightComplete = new Promise<void>(resolve => { reachedLimit = resolve; });
  const redeem = service.provision(provisionInput(second.token!), "sponsor-race", async () => {
    reachedLimit();
    await hashingGate;
  }, true);
  await preflightComplete;
  try { await service.transfer(actor.userId, session.id, org.id, target.id, expected, password, "sponsor-race"); }
  finally { releaseHash(); }
  await expect(redeem).rejects.toMatchObject({ code: "INVITATION_UNAVAILABLE" });
  expect(await prisma.user.count({ where: { normalizedEmail: newEmail } })).toBe(0);
  expect(await prisma.invitation.findUniqueOrThrow({ where: { id: second.invitation.id } })).toMatchObject({ state: "revoked" });
});

it("serializes simultaneous acceptance so a token is consumed once", async () => {
  const org = await createOrg(); const invitee = await addUser(); const invite = await makeInvite(org.id, invitee.normalizedEmail);
  const outcomes = await Promise.allSettled([service.accept(invitee.id, invite.token!, "parallel-accept"), service.accept(invitee.id, invite.token!, "parallel-accept")]);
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
  await mutation("post", "/api/v1/organizations").send({ name: "Invalid\0name" }).expect(400);
  await useCreateSession(users.owner);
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
  await useCreateSession(owner.id);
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

it("waits for account availability before changing settings or removing the remaining enabled owner", async () => {
  const { org, actor, target } = await transferFixture("owner");
  const disableBefore = async (userId: string, write: () => Promise<unknown>) => {
    let result: Promise<unknown> | undefined;
    await prisma.$transaction(async tx => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.user.update({ where: { id: userId }, data: { disabledAt: new Date() } });
      result = write().catch(error => error);
      await expect.poll(async () => {
        const [{ blocked }] = await tx.$queryRaw<{ blocked: boolean }[]>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE ${pid}::integer = ANY(pg_blocking_pids(pg_stat_activity.pid))
        ) AS blocked`;
        return blocked;
      }).toBe(true);
    });
    return result;
  };
  expect(await disableBefore(target.userId, () => service.remove(actor.userId, org.id, actor.id, review(actor), "owner-disable-race")))
    .toMatchObject({ status: 409 });
  expect(await disableBefore(actor.userId, () => service.update(actor.userId, org.id, { name: "Denied change" }, "settings-disable-race")))
    .toMatchObject({ status: 404 });
  expect(await prisma.membership.findUniqueOrThrow({ where: { id: actor.id } })).toMatchObject({ removedAt: null, role: "owner" });
  expect(await prisma.organization.findUniqueOrThrow({ where: { id: org.id } })).toMatchObject({ name: org.name });
  expect(await prisma.auditEvent.count({ where: { requestId: { in: ["owner-disable-race", "settings-disable-race"] } } })).toBe(0);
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
  for (const query of ["cursor=bad", "limit=101", "limit=1&limit=2", "role=admin", "search=invalid%00text", `search=${"x".repeat(121)}`,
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

it("rolls back membership removal, roster entries, grants and task history on a late audit failure", async () => {
  const { id: organizationId } = await createOrg();
  const target = await addMember(organizationId, (await addUser()).id);
  const projects = createProjectService(prisma);
  const work = createWorkService(prisma);
  const req = "membership-removal-rollback";
  const team = await projects.createTeam(users.owner, organizationId, "Rollback team", req);
  await projects.enroll(users.owner, organizationId, team.id, target.id, req);
  for (const key of ["FIRST", "SECOND"]) {
    const project = await projects.createProject(users.owner, organizationId, key, key, req);
    await projects.grant(users.owner, organizationId, project.id, target.id, req);
    await work.createTask(users.owner, organizationId, project.id, {
      title: "Assigned work", description: "", status: "TODO", priority: "MEDIUM", dueOn: null,
      milestoneId: null, assigneeId: target.id, parentId: null,
    });
  }
  const where = { organizationId };
  const snapshot = async () => ({
    membership: await prisma.membership.findUniqueOrThrow({ where: { id: target.id } }),
    grants: await prisma.projectMembership.findMany({ where: { ...where, memberId: target.id }, orderBy: { projectId: "asc" } }),
    roster: await prisma.teamMembership.findMany({ where: { ...where, memberId: target.id }, orderBy: { teamId: "asc" } }),
    tasks: await prisma.task.findMany({ where, orderBy: { id: "asc" } }),
    activity: await prisma.activity.findMany({ where, orderBy: { id: "asc" } }),
    outbox: await prisma.outboxEvent.findMany({ where, orderBy: { id: "asc" } }),
    audit: await prisma.auditEvent.findMany({ where, orderBy: { id: "asc" } }),
  });
  const before = await snapshot();
  let lateWriteReached = false;
  const broken = prisma.$extends({ query: { auditEvent: {
    async create({ args, query }) {
      const result = await query(args);
      if (args.data.action === "membership.removed") {
        lateWriteReached = true;
        throw new Error("Injected final membership audit failure");
      }
      return result;
    },
  } } });
  const application = createApp(checks, () => true, { ...dependencies, prisma: broken as unknown as PrismaClient }, realtime);
  published.length = 0;
  const previousActor = actingUser;
  actingUser = users.owner;
  try {
    await mutation("delete", `/api/v1/organizations/${organizationId}/memberships/${target.id}`, application)
      .send({ expected: review(target) }).expect(500);
    expect(lateWriteReached).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(published).toEqual([]);
  } finally {
    actingUser = previousActor;
  }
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
    await expect(service.accept(invitee.id, invite.token!, "revoked-sponsorship")).rejects.toMatchObject({ status: 409 });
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

it("serializes first creation, scopes receipts, replays normalized input and enforces both attempt and creation limits", async () => {
  const user = await addUser();
  const slug = `first-${randomUUID()}`, key = randomUUID();
  const path = "/api/v1/organizations";
  const input = { name: " Founder ", slug, firstOrganization: true };
  await useCreateSession(user.id);
  const send = (id: string, body = input, application = app) =>
    mutation("post", path, application).set("Idempotency-Key", id).send(body);
  try {
    await mutation("post", path).send(input).expect(400);
    const failing = createApp(checks, () => true, { ...dependencies, ensureRedisReady: async () => { throw new Error("Fixture outage"); } });
    await send(key, input, failing).expect(503);
    const created = await send(key).expect(201);
    const id = created.body.organization.id as string;
    await send(key, { ...input, name: "Founder" }).expect(200, created.body);
    const changed = await send(key, { ...input, name: "Other founder" }).expect(409);
    expect(changed.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    const stale = await send(randomUUID()).expect(409);
    expect(stale.body.error.code).toBe("FIRST_ORGANIZATION_EXISTS");
    await send(key).expect(200);
    await send(key).expect(429).expect("Retry-After", "3600");
    expect(await prisma.auditEvent.count({ where: { organizationId: id, action: "organization.created" } })).toBe(1);
    expect(await prisma.organizationCreateReceipt.count({ where: { creatorId: user.id } })).toBe(1);
    const other = await addUser();
    await useCreateSession(other.id);
    await send(key).expect(409);
    const own = await send(key, { ...input, slug: `other-${randomUUID()}` }).expect(201);
    expect(own.body.organization.id).not.toBe(id);
    await read(`${path}/${id}/onboarding`).expect(404);
    await addMember(id, other.id);
    await read(`${path}/${id}/onboarding`).expect(403);
    await useCreateSession(user.id);
    await read(`${path}/${id}/onboarding`).expect(200, { onboarding: {
      invited: true, teammateJoined: true, projectCreated: false, teammateGranted: false, taskAssigned: false, projectId: null,
    } });
    await service.create(user.id, `Second ${randomUUID()}`, randomUUID());
    await service.create(user.id, `Third ${randomUUID()}`, randomUUID());
    await expect(service.create(user.id, `Fourth ${randomUUID()}`, randomUUID())).rejects.toMatchObject({ code: "ORGANIZATION_CREATE_QUOTA" });
  } finally { actingUser = users.owner; }
}, 15_000);

it("serializes invitation acceptance against first creation and rolls back a failed receipt", async () => {
  const org = await createOrg(), invitee = await addUser();
  const offer = await makeInvite(org.id, invitee.normalizedEmail);
  if (!offer.token) throw new Error("Missing manual invitation fixture");
  const outcome = await Promise.allSettled([
    service.accept(invitee.id, offer.token, randomUUID()),
    service.createOrganization(invitee.id, { name: `Race ${randomUUID()}`, firstOrganization: true }, randomUUID(), randomUUID()),
  ]);
  expect(outcome[0].status).toBe("fulfilled");
  const memberships = await prisma.membership.findMany({ where: { userId: invitee.id, removedAt: null } });
  expect(memberships).toHaveLength(outcome[1].status === "fulfilled" ? 2 : 1);
  if (outcome[1].status === "rejected") expect(outcome[1].reason).toMatchObject({ code: "FIRST_ORGANIZATION_EXISTS" });
  const founder = await addUser();
  const results = await Promise.allSettled(["A", "B"].map(name => service.createOrganization(
    founder.id, { name: `Founder ${name} ${randomUUID()}`, firstOrganization: true }, randomUUID(), randomUUID())));
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "FIRST_ORGANIZATION_EXISTS" } });
  const fault = prisma.$extends({ query: { organizationCreateReceipt: { async create() { throw new Error("Fixture receipt failure"); } } } });
  const rollback = await addUser();
  const name = `Rollback ${randomUUID()}`, requestId = randomUUID();
  await expect(createOrganizationService(fault as unknown as PrismaClient).create(rollback.id, name, requestId)).rejects.toThrow("Fixture receipt failure");
  expect(await prisma.organization.count({ where: { name } })).toBe(0);
  expect(await prisma.membership.count({ where: { userId: rollback.id } })).toBe(0);
  expect(await prisma.auditEvent.count({ where: { requestId } })).toBe(0);
}, 15_000);
