import { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { hashPassword, isValidPasswordLength } from "../identity/password.js";

export class ProductionProvisioningError extends Error {}

type Account = { email: string; password: string };
export type ProvisioningInput = {
  organizationSlug: string;
  owner: Account;
  manager: Account;
  employee: Account;
};

export function validateProductionTarget(env: NodeJS.ProcessEnv, expectedDatabase: string): string {
  if (env.NODE_ENV !== "production" || env.POSTGRES_HOST !== "postgres" ||
      env.POSTGRES_PORT !== "5432" || env.POSTGRES_USER !== "worksphere_runtime" ||
      !env.POSTGRES_PASSWORD || !env.POSTGRES_DB || env.POSTGRES_DB !== expectedDatabase ||
      /(?:dev|test|verify|shadow)/i.test(expectedDatabase) ||
      !/^[a-zA-Z][a-zA-Z0-9_]{2,62}$/.test(expectedDatabase)) {
    throw new ProductionProvisioningError("Refusing an unexpected production database target.");
  }
  const url = new URL("postgresql://postgres:5432/");
  url.pathname = `/${expectedDatabase}`;
  url.username = env.POSTGRES_USER;
  url.password = env.POSTGRES_PASSWORD;
  return url.href;
}

export function parseProvisioningInput(value: unknown): ProvisioningInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ProductionProvisioningError("Invalid provisioning input.");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).sort().join() !== "employee,manager,organizationSlug,owner" ||
      typeof input.organizationSlug !== "string" ||
      !/^[a-z][a-z0-9-]{2,47}$/.test(input.organizationSlug)) {
    throw new ProductionProvisioningError("Invalid provisioning input.");
  }
  const emails = new Set<string>();
  for (const role of ["owner", "manager", "employee"] as const) {
    const account = input[role];
    if (!account || typeof account !== "object" || Array.isArray(account)) throw new ProductionProvisioningError("Invalid account input.");
    const fields = account as Record<string, unknown>;
    if (Object.keys(fields).sort().join() !== "email,password" ||
        typeof fields.email !== "string" || typeof fields.password !== "string" ||
        !/^[a-z0-9][a-z0-9._+-]*@example\.test$/.test(fields.email) ||
        fields.email.length > 254 || !isValidPasswordLength(fields.password) || emails.has(fields.email)) {
      throw new ProductionProvisioningError("Accounts require distinct example.test emails and valid passwords.");
    }
    emails.add(fields.email);
  }
  return input as ProvisioningInput;
}

export async function provisionProductionData(tx: Prisma.TransactionClient, input: ProvisioningInput, hashes: readonly string[]) {
  // This lock serializes command executions; unique constraints protect against other writers.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(20021)`;
  if (await tx.organization.findUnique({ where: { slug: input.organizationSlug } }) ||
      await tx.user.count({ where: { normalizedEmail: { in: [input.owner.email, input.manager.email, input.employee.email] } } })) {
    throw new ProductionProvisioningError("Organization or account already exists; no records were changed.");
  }
  const organization = await tx.organization.create({ data: {
    slug: input.organizationSlug, name: "Evaluation Workspace",
  } });
  const accounts = [
    { value: input.owner, role: "owner", name: "Evaluation Owner" },
    { value: input.manager, role: "manager", name: "Evaluation Project Manager" },
    { value: input.employee, role: "member", name: "Evaluation Employee" },
  ] as const;
  const members = [];
  for (const [index, account] of accounts.entries()) {
    const user = await tx.user.create({ data: {
      normalizedEmail: account.value.email, displayName: account.name, passwordHash: hashes[index],
      identityOrigin: "operator", emailRecoveryPolicy: "operator_only",
    } });
    members.push(await tx.membership.create({ data: {
      organizationId: organization.id, userId: user.id, role: account.role,
    } }));
  }
  const project = await tx.project.create({ data: {
    organizationId: organization.id, projectKey: "EVAL", title: "Evaluation Project",
  } });
  for (const member of members) {
    await tx.projectMembership.create({ data: {
      organizationId: organization.id, projectId: project.id, memberId: member.id,
    } });
    await tx.auditEvent.create({ data: {
      organizationId: organization.id, actorKind: "system", action: "project.access_granted",
      subjectType: "project_membership", subjectKey: project.id,
      requestId: `provision:${organization.id}`, detail: { membershipId: member.id },
    } });
  }
  const milestone = await tx.milestone.create({ data: {
    organizationId: organization.id, projectId: project.id, title: "First milestone",
  } });
  await tx.task.create({ data: {
    organizationId: organization.id, projectId: project.id, milestoneId: milestone.id,
    assigneeId: members[2].id, title: "Review the delivery plan",
  } });
  await tx.auditEvent.create({ data: {
    organizationId: organization.id, actorKind: "system", action: "organization.created",
    subjectType: "organization", subjectKey: organization.id,
    requestId: `provision:${organization.id}`, detail: { source: "production_provisioning" },
  } });
  await tx.auditEvent.create({ data: {
    organizationId: organization.id, actorKind: "system", action: "project.created",
    subjectType: "project", subjectKey: project.id,
    requestId: `provision:${organization.id}`, detail: { projectKey: project.projectKey },
  } });
  return organization.id;
}

export async function provisionProduction(client: PrismaClient, input: ProvisioningInput, expectedDatabase: string) {
  const hashes = await Promise.all([input.owner, input.manager, input.employee].map(({ password }) => hashPassword(password)));
  return client.$transaction(async tx => {
    const [actual] = await tx.$queryRaw<{ name: string; user: string }[]>`
      SELECT current_database() AS name, current_user AS user`;
    if (actual?.name !== expectedDatabase || actual.user !== "worksphere_runtime") {
      throw new ProductionProvisioningError("Connected PostgreSQL identity does not match the requested target.");
    }
    return provisionProductionData(tx, input, hashes);
  });
}
