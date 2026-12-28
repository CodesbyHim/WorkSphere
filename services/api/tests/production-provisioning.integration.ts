import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { hashPassword, verifyPassword } from "../src/identity/password.js";
import { localDatabase } from "../prisma/targets.js";
import { provisionProductionData, type ProvisioningInput } from "../src/provisioning/production.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 1 }) });
const rollback = new Error("rollback provisioning test");
const suffix = randomBytes(5).toString("hex");
const password = randomBytes(24).toString("base64url");
const input: ProvisioningInput = {
  organizationSlug: `evaluation-${suffix}`,
  owner: { email: `owner-${suffix}@example.test`, password },
  manager: { email: `manager-${suffix}@example.test`, password },
  employee: { email: `employee-${suffix}@example.test`, password },
};

beforeAll(async () => {
  const [actual] = await client.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(actual?.name).toBe("worksphere_test");
});
afterAll(async () => { await client.$disconnect(); });

it("atomically creates scoped accounts, grants, sample data and audit records, then rejects a repeat", async () => {
  const hash = await hashPassword(password);
  await expect(client.$transaction(async tx => {
    const id = await provisionProductionData(tx, input, [hash, hash, hash]);
    const members = await tx.membership.findMany({ where: { organizationId: id }, include: { user: true } });
    expect(members.map(m => m.role).sort()).toEqual(["manager", "member", "owner"]);
    expect(await verifyPassword(members[0].user.passwordHash, password)).toBe(true);
    for (const { user } of members) {
      expect(user).toMatchObject({ platformAdmin: false, identityOrigin: "operator", emailRecoveryPolicy: "operator_only",
        emailVerifiedAt: null, emailVerificationMethod: null, credentialVersion: 0, credentialChangedAt: null });
    }
    const project = await tx.project.findFirstOrThrow({ where: { organizationId: id } });
    expect(await tx.projectMembership.count({ where: { organizationId: id, projectId: project.id } })).toBe(3);
    expect(await tx.milestone.count({ where: { organizationId: id } })).toBe(1);
    expect(await tx.task.count({ where: { organizationId: id } })).toBe(1);
    expect(await tx.auditEvent.count({ where: { organizationId: id } })).toBe(5);
    await expect(provisionProductionData(tx, input, [hash, hash, hash])).rejects.toThrow("already exists");
    throw rollback;
  })).rejects.toBe(rollback);
});

it("rejects an existing unrelated email without creating an organization", async () => {
  const hash = await hashPassword(password);
  await expect(client.$transaction(async tx => {
    await tx.user.create({ data: { normalizedEmail: input.owner.email, displayName: "Unrelated", passwordHash: hash } });
    await expect(provisionProductionData(tx, input, [hash, hash, hash])).rejects.toThrow("already exists");
    expect(await tx.organization.count({ where: { slug: input.organizationSlug } })).toBe(0);
    throw rollback;
  })).rejects.toBe(rollback);
});
