import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { AuthorizationError, createOrganizationAuthorization } from "../src/authorization/organization.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 5 }) });
const authorization = createOrganizationAuthorization(prisma);
let cobalt: string, willow: string, shared: string, auditor: string, platform: string, former: string, owner: string;

beforeAll(async () => {
  const [{ name }] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(name).toBe("worksphere_test");
  await seedFixtures(url.href);
  const orgs = await prisma.organization.findMany({ where: { slug: { in: ["cobalt", "willow"] } } });
  cobalt = orgs.find((org) => org.slug === "cobalt")!.id;
  willow = orgs.find((org) => org.slug === "willow")!.id;
  const users = await prisma.user.findMany({ where: { normalizedEmail: { in: ["shared@example.test", "auditor@example.test",
    "platform-admin@example.test", "former@example.test", "cobalt-owner@example.test"] } } });
  const id = (email: string) => users.find((user) => user.normalizedEmail === `${email}@example.test`)!.id;
  shared = id("shared"); auditor = id("auditor"); platform = id("platform-admin"); former = id("former"); owner = id("cobalt-owner");
});
afterAll(async () => { await prisma.$disconnect(); });

it("uses the current database role independently for each tenant", async () => {
  expect((await authorization.authorize(owner, cobalt, "roles.manage")).role).toBe("owner");
  expect((await authorization.authorize(shared, cobalt, "membership.read.self")).role).toBe("manager");
  expect((await authorization.authorize(shared, willow, "membership.read.self")).role).toBe("member");
  await expect(authorization.authorize(shared, cobalt, "roles.manage")).rejects.toMatchObject({ status: 403 });
  await expect(authorization.authorize(shared, willow, "roles.manage")).rejects.toMatchObject({ status: 403 });
  await expect(authorization.authorize(auditor, cobalt, "roles.manage")).rejects.toMatchObject({ status: 403 });
});

it("hides other tenants, removed memberships and platform-only accounts", async () => {
  await expect(authorization.authorize(owner, willow, "membership.read.self")).rejects.toMatchObject({ status: 404 });
  await expect(authorization.authorize(former, willow, "membership.read.self")).rejects.toMatchObject({ status: 404 });
  await expect(authorization.authorize(platform, cobalt, "membership.read.self")).rejects.toMatchObject({ status: 404 });
  await expect(authorization.authorize(owner, randomUUID(), "membership.read.self")).rejects.toBeInstanceOf(AuthorizationError);
});

it("rejects disabled users and archived organizations even with an owner row", async () => {
  try {
    await prisma.user.update({ where: { id: owner }, data: { disabledAt: new Date() } });
    await expect(authorization.authorize(owner, cobalt, "roles.manage")).rejects.toMatchObject({ status: 404 });
  } finally {
    await prisma.user.update({ where: { id: owner }, data: { disabledAt: null } });
  }
  try {
    await prisma.organization.update({ where: { id: cobalt }, data: { archivedAt: new Date() } });
    await expect(authorization.authorize(owner, cobalt, "roles.manage")).rejects.toMatchObject({ status: 404 });
  } finally {
    await prisma.organization.update({ where: { id: cobalt }, data: { archivedAt: null } });
  }
});

it("reflects revoked membership and changed role on the next check", async () => {
  const member = await prisma.membership.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: cobalt, userId: shared } } });
  try {
    await prisma.membership.update({ where: { id: member.id }, data: { removedAt: new Date() } });
    await expect(authorization.authorize(shared, cobalt, "membership.read.self")).rejects.toMatchObject({ status: 404 });
    await prisma.membership.update({ where: { id: member.id }, data: { removedAt: null, role: "member" } });
    await expect(authorization.authorize(shared, cobalt, "roles.manage")).rejects.toMatchObject({ status: 403 });
    await prisma.membership.update({ where: { id: member.id }, data: { role: "owner" } });
    expect((await authorization.authorize(shared, cobalt, "roles.manage")).role).toBe("owner");
  } finally {
    await prisma.membership.update({ where: { id: member.id }, data: { removedAt: member.removedAt, role: member.role } });
  }
});

it("scopes invitation reads to the authorized tenant", async () => {
  const invitation = await prisma.invitation.findFirstOrThrow({ where: { organizationId: cobalt } });
  expect((await authorization.invitation(owner, cobalt, invitation.id)).id).toBe(invitation.id);
  await expect(authorization.invitation(owner, cobalt, randomUUID())).rejects.toMatchObject({ status: 404 });
  await expect(authorization.invitation(owner, willow, invitation.id)).rejects.toMatchObject({ status: 404 });
  await expect(authorization.invitation(shared, cobalt, invitation.id)).rejects.toMatchObject({ status: 403 });
  await expect(authorization.invitation(platform, cobalt, invitation.id)).rejects.toMatchObject({ status: 404 });
});
