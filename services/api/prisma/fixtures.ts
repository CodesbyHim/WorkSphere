import { createHash, randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { normalizeEmail } from "../src/identity/email.js";
import { localDatabase } from "./targets.js";

// Reserved UUIDs and domains keep the fixtures stable between invocations.
const fixtureId = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
const organizations = ["cobalt", "willow"] as const;
const users = ["cobalt-owner", "willow-owner", "shared", "auditor", "former", "platform-admin"] as const;
const memberships = [
  { organization: 0, user: 0, role: "owner" },
  { organization: 1, user: 1, role: "owner" },
  { organization: 0, user: 2, role: "manager" },
  { organization: 1, user: 2, role: "member" },
  { organization: 0, user: 3, role: "auditor" },
  { organization: 1, user: 4, role: "member" },
] as const;

export async function seedFixtures(connectionString: string | undefined) {
  const url = localDatabase(connectionString, ["worksphere_verify", "worksphere_test"]);
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href, max: 1 }) });
  try {
    await client.$transaction(async (tx) => {
      const [server] = await tx.$queryRaw<{ name: string }[]>`SELECT current_database() AS name`;
      if (server?.name !== url.pathname.slice(1)) throw new Error("Fixture database identity mismatch.");
      // Serialize seed runs before checking the append-only audit row.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(130013)`;
      for (const [index, slug] of organizations.entries()) {
        const id = fixtureId(index + 1);
        await tx.organization.upsert({ where: { id }, update: {}, create: { id, slug, name: `Fixture ${slug}` } });
      }
      for (const [index, name] of users.entries()) {
        const id = fixtureId(index + 11);
        // This locked verifier cannot authenticate with a password.
        await tx.user.upsert({ where: { id }, update: {}, create: {
          id, normalizedEmail: normalizeEmail(`${name}@example.test`), displayName: name, passwordHash: "!",
          platformAdmin: name === "platform-admin", identityOrigin: "synthetic", emailRecoveryPolicy: "operator_only",
        } });
      }
      for (const [index, member] of memberships.entries()) {
        const id = fixtureId(index + 21);
        await tx.membership.upsert({ where: { id }, update: {}, create: {
          id, organizationId: fixtureId(member.organization + 1), userId: fixtureId(member.user + 11), role: member.role,
          ...(users[member.user] === "former" && {
            joinedAt: new Date("2025-01-01T00:00:00Z"), removedAt: new Date("2025-01-02T00:00:00Z"),
          }),
        } });
      }
      for (const [index, slug] of organizations.entries()) {
        const organizationId = fixtureId(index + 1);
        const teamId = fixtureId(index + 51);
        const projectId = fixtureId(index + 61);
        await tx.team.upsert({ where: { id: teamId }, update: {}, create: {
          id: teamId, organizationId, name: `Fixture ${slug} team`, canonicalName: `fixture ${slug} team`,
        } });
        await tx.project.upsert({ where: { id: projectId }, update: {}, create: {
          id: projectId, organizationId, projectKey: `FIXTURE-${index + 1}`, title: `Fixture ${slug} project`,
        } });
        const memberId = fixtureId(index + 21);
        await tx.teamMembership.upsert({ where: { organizationId_teamId_memberId: { organizationId, teamId, memberId } }, update: {}, create: { organizationId, teamId, memberId } });
        await tx.projectMembership.upsert({ where: { organizationId_projectId_memberId: { organizationId, projectId, memberId } }, update: {}, create: { organizationId, projectId, memberId } });
        const milestoneId = fixtureId(index + 71);
        await tx.milestone.upsert({ where: { id: milestoneId }, update: {}, create: {
          id: milestoneId, organizationId, projectId, title: `Fixture ${slug} milestone`, dueOn: new Date("2027-01-15T00:00:00Z"),
        } });
        const taskId = fixtureId(index + 81);
        await tx.task.upsert({ where: { id: taskId }, update: {}, create: {
          id: taskId, organizationId, projectId, title: `Fixture ${slug} task`, milestoneId, assigneeId: memberId,
        } });
        if (index === 0) {
          const subtaskId = fixtureId(83);
          await tx.task.upsert({ where: { id: subtaskId }, update: {}, create: {
            id: subtaskId, organizationId, projectId, title: "Fixture cobalt subtask", parentId: taskId,
          } });
          const activityId = fixtureId(91);
          if (!await tx.activity.findUnique({ where: { id: activityId } })) {
            await tx.activity.create({ data: {
              id: activityId, organizationId, projectId, taskId, actorKind: "member", actorMemberId: memberId,
              kind: "task.created", acceptedVersion: 1, delta: { status: { new: "TODO" } },
            } });
          }
          await tx.outboxEvent.upsert({ where: { id: fixtureId(92) }, update: {}, create: {
            id: fixtureId(92), organizationId, activityId, kind: "task.created", payload: { taskId },
          } });
        }
      }
      const organizationId = fixtureId(1);
      const inviterId = fixtureId(21);
      const issued = new Date("2025-01-01T00:00:00Z");
      const expires = new Date("2025-01-02T00:00:00Z");
      const invitationId = fixtureId(31);
      await tx.invitation.upsert({ where: { id: invitationId }, update: {}, create: {
        id: invitationId, organizationId, inviterId, normalizedEmail: normalizeEmail("invitee@example.test"), offeredRole: "member",
        tokenDigest: createHash("sha256").update(randomBytes(32)).digest(), state: "expired",
        createdAt: issued, expiresAt: expires, resolvedAt: expires,
      } });
      const auditId = fixtureId(41);
      if (!await tx.auditEvent.findUnique({ where: { id: auditId } })) {
        await tx.auditEvent.create({ data: {
          id: auditId, organizationId, actorKind: "member", actorMemberId: inviterId, action: "invitation.expired",
          subjectType: "invitation", subjectKey: invitationId, requestId: "synthetic-identity-fixture",
        } });
      }
    });
  } finally {
    await client.$disconnect();
  }
}
