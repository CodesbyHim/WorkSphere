import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { provisionDemoData, demoEmail } from "../prisma/demo.js";
import { hashPassword, verifyPassword } from "../src/identity/password.js";

const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 1 }) });
const rollback = new Error("rollback demo test");

beforeAll(async () => {
  const [actual] = await client.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
  expect(actual?.name).toBe("worksphere_test");
});
afterAll(async () => { await client.$disconnect(); });

it("provisions repeatable demo data and a valid Argon2id verifier without persisting test rows", async () => {
  const password = randomBytes(24).toString("base64url");
  const hash = await hashPassword(password);
  await expect(client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(20020)`;
    await provisionDemoData(tx, hash);
    const initial = await tx.user.findUniqueOrThrow({ where: { normalizedEmail: demoEmail } });
    expect(initial).toMatchObject({ identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only",
      emailVerifiedAt: null, emailVerificationMethod: null, credentialVersion: 0, credentialChangedAt: null });
    await provisionDemoData(tx, hash);
    const user = await tx.user.findUniqueOrThrow({ where: { normalizedEmail: demoEmail } });
    expect(await verifyPassword(user.passwordHash, password)).toBe(true);
    expect(user.passwordHash).not.toBe(password);
    expect(user).toMatchObject({ id: initial.id, credentialVersion: 1, credentialChangedAt: expect.any(Date) });
    const membership = await tx.membership.findUniqueOrThrow({ where: { organizationId_userId: {
      organizationId: "00000000-020a-4000-8000-000000000001", userId: user.id,
    } } });
    expect(membership.role).toBe("owner");
    const project = await tx.project.findUniqueOrThrow({ where: { organizationId_projectKey: {
      organizationId: membership.organizationId, projectKey: "DEMO",
    } } });
    expect(await tx.projectMembership.count({ where: { projectId: project.id, memberId: membership.id } })).toBe(1);
    expect(await tx.milestone.count({ where: { projectId: project.id } })).toBe(1);
    expect(await tx.task.count({ where: { projectId: project.id } })).toBe(1);
    throw rollback;
  })).rejects.toBe(rollback);
});

it("refuses to overwrite an unrelated user at the reserved demo identity", async () => {
  const hash = await hashPassword(randomBytes(24).toString("base64url"));
  await expect(client.$transaction(async (tx) => {
    await tx.user.create({ data: {
      id: "00000000-020a-4000-8000-000000000002",
      normalizedEmail: "unrelated@example.test", displayName: "Unrelated", passwordHash: "!",
    } });
    await expect(provisionDemoData(tx, hash)).rejects.toThrow("conflicts with existing data");
    throw rollback;
  })).rejects.toBe(rollback);
});
