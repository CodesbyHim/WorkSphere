import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../src/generated/prisma/client.js";
import { hashPassword, isValidPasswordLength } from "../src/identity/password.js";
import { localDatabase } from "./targets.js";

const ids = {
  organization: "00000000-020a-4000-8000-000000000001",
  user: "00000000-020a-4000-8000-000000000002",
  membership: "00000000-020a-4000-8000-000000000003",
  project: "00000000-020a-4000-8000-000000000004",
  milestone: "00000000-020a-4000-8000-000000000005",
  task: "00000000-020a-4000-8000-000000000006",
} as const;
export const demoEmail = "demo.owner@example.test";

export class DemoProvisioningError extends Error {}

export function demoDatabaseTarget(env: NodeJS.ProcessEnv): URL {
  const host = env.POSTGRES_HOST;
  if (env.NODE_ENV !== "development" || env.POSTGRES_DB !== "worksphere_dev" ||
      !host || !["127.0.0.1", "::1"].includes(host) ||
      !env.POSTGRES_PORT || !env.POSTGRES_USER || !env.POSTGRES_PASSWORD) {
    throw new DemoProvisioningError("Demo provisioning requires an explicit local development database configuration.");
  }
  const port = Number(env.POSTGRES_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DemoProvisioningError("Invalid local PostgreSQL port.");
  const url = new URL("postgresql://127.0.0.1/worksphere_dev");
  url.hostname = host === "::1" ? "[::1]" : host;
  url.port = String(port);
  url.username = env.POSTGRES_USER;
  url.password = env.POSTGRES_PASSWORD;
  return localDatabase(url.href, ["worksphere_dev"]);
}

// Exported separately so isolated database tests can roll back all writes.
export async function provisionDemoData(tx: Prisma.TransactionClient, passwordHash: string) {
  const organization = await tx.organization.findUnique({ where: { id: ids.organization } });
  const slugOwner = await tx.organization.findUnique({ where: { slug: "demo-worksphere" } });
  if ((organization && organization.slug !== "demo-worksphere") ||
      (slugOwner && slugOwner.id !== ids.organization) || organization?.archivedAt) {
    throw new DemoProvisioningError("Demo organization conflicts with existing data.");
  }
  await tx.organization.upsert({ where: { id: ids.organization }, update: {}, create: {
    id: ids.organization, slug: "demo-worksphere", name: "Demo WorkSphere",
  } });

  const user = await tx.user.findUnique({ where: { id: ids.user } });
  const emailOwner = await tx.user.findUnique({ where: { normalizedEmail: demoEmail } });
  if ((user && (user.normalizedEmail !== demoEmail || user.platformAdmin)) ||
      (emailOwner && emailOwner.id !== ids.user) || user?.disabledAt) {
    throw new DemoProvisioningError("Demo user conflicts with existing data.");
  }
  if (user) {
    const updated = await tx.$executeRaw`UPDATE users SET password_hash = ${passwordHash},
      credential_version = credential_version + 1, credential_changed_at = clock_timestamp()
      WHERE id = ${ids.user}::uuid AND normalized_email = ${demoEmail} AND disabled_at IS NULL AND NOT platform_admin`;
    if (updated !== 1) throw new DemoProvisioningError("Demo user conflicts with existing data.");
  } else {
    await tx.user.create({ data: {
      id: ids.user, normalizedEmail: demoEmail, displayName: "Demo Owner", passwordHash,
      identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only",
    } });
  }

  const membership = await tx.membership.findUnique({ where: { id: ids.membership } });
  const pair = await tx.membership.findUnique({ where: { organizationId_userId: {
    organizationId: ids.organization, userId: ids.user,
  } } });
  if ((membership && (membership.organizationId !== ids.organization || membership.userId !== ids.user ||
      membership.role !== "owner" || membership.removedAt)) || (pair && pair.id !== ids.membership)) {
    throw new DemoProvisioningError("Demo membership conflicts with existing data.");
  }
  await tx.membership.upsert({ where: { id: ids.membership }, update: {}, create: {
    id: ids.membership, organizationId: ids.organization, userId: ids.user, role: "owner",
  } });

  const project = await tx.project.findUnique({ where: { id: ids.project } });
  const projectKey = await tx.project.findUnique({ where: { organizationId_projectKey: {
    organizationId: ids.organization, projectKey: "DEMO",
  } } });
  if ((project && (project.organizationId !== ids.organization || project.projectKey !== "DEMO" || project.archivedAt)) ||
      (projectKey && projectKey.id !== ids.project)) throw new DemoProvisioningError("Demo project conflicts with existing data.");
  await tx.project.upsert({ where: { id: ids.project }, update: {}, create: {
    id: ids.project, organizationId: ids.organization, projectKey: "DEMO", title: "Demo delivery project",
  } });
  const grant = { organizationId: ids.organization, projectId: ids.project, memberId: ids.membership };
  const existingGrant = await tx.projectMembership.findUnique({ where: { organizationId_projectId_memberId: grant } });
  if (existingGrant?.endedAt) throw new DemoProvisioningError("Demo project grant has ended.");
  await tx.projectMembership.upsert({ where: { organizationId_projectId_memberId: grant }, update: {}, create: grant });

  const milestone = await tx.milestone.findUnique({ where: { id: ids.milestone } });
  if (milestone && (milestone.organizationId !== ids.organization || milestone.projectId !== ids.project ||
      milestone.archivedAt)) throw new DemoProvisioningError("Demo milestone conflicts with existing data.");
  await tx.milestone.upsert({ where: { id: ids.milestone }, update: {}, create: {
    id: ids.milestone, organizationId: ids.organization, projectId: ids.project, title: "First milestone",
  } });
  const task = await tx.task.findUnique({ where: { id: ids.task } });
  if (task && (task.organizationId !== ids.organization || task.projectId !== ids.project || task.archivedAt)) {
    throw new DemoProvisioningError("Demo task conflicts with existing data.");
  }
  await tx.task.upsert({ where: { id: ids.task }, update: {}, create: {
    id: ids.task, organizationId: ids.organization, projectId: ids.project,
    milestoneId: ids.milestone, assigneeId: ids.membership, title: "Review the first delivery plan",
  } });
}

export async function provisionDemo(env: NodeJS.ProcessEnv) {
  const url = demoDatabaseTarget(env);
  if (!env.DEMO_PASSWORD || !isValidPasswordLength(env.DEMO_PASSWORD)) {
    throw new DemoProvisioningError("Set DEMO_PASSWORD to a 15 to 128 character password.");
  }
  const passwordHash = await hashPassword(env.DEMO_PASSWORD);
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 1 }) });
  try {
    await client.$transaction(async (tx) => {
      const [actual] = await tx.$queryRaw<{ name: string; user: string }[]>`
        SELECT current_database() AS name, current_user AS user`;
      if (actual?.name !== "worksphere_dev" || actual.user !== decodeURIComponent(url.username)) {
        throw new DemoProvisioningError("Connected PostgreSQL identity does not match the demo target.");
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(20020)`;
      await provisionDemoData(tx, passwordHash);
    });
  } finally {
    await client.$disconnect();
  }
}
