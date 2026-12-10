import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";

export function createAnalyticsService(prisma: PrismaClient) {
  async function access(userId: string, organizationId: string, projectId: string) {
    return authorizeProjectAccess(prisma, userId, organizationId, projectId, "read");
  }

  return {
    async latest(userId: string, organizationId: string, projectId: string) {
      await access(userId, organizationId, projectId);
      const job = await prisma.analyticsJob.findFirst({
        where: { organizationId, projectId, state: "completed", metricVersion: 1 },
        orderBy: [{ snapshotDate: "desc" }, { completedAt: "desc" }],
      });
      const pending = await prisma.analyticsJob.findFirst({
        where: { organizationId, projectId, metricVersion: 1, state: { in: ["pending", "leased", "dispatched"] } },
        orderBy: [{ createdAt: "desc" }],
      });
      const failed = await prisma.analyticsJob.findFirst({
        where: { organizationId, projectId, metricVersion: 1, state: "failed" },
        orderBy: [{ completedAt: "desc" }],
      });
      const today = new Date().toISOString().slice(0, 10);
      return {
        result: job?.result ?? null,
        freshness: job ? {
          snapshotDate: job.snapshotDate.toISOString().slice(0, 10),
          asOf: job.asOf?.toISOString() ?? null,
          computedAt: job.computedAt?.toISOString() ?? null,
          stale: job.snapshotDate.toISOString().slice(0, 10) < today,
        } : null,
        job: pending ? {
          id: pending.id,
          state: pending.state,
          snapshotDate: pending.snapshotDate.toISOString().slice(0, 10),
          attempts: pending.attempts,
        } : failed ? {
          id: failed.id,
          state: failed.state,
          snapshotDate: failed.snapshotDate.toISOString().slice(0, 10),
          attempts: failed.attempts,
          errorCode: failed.errorCode,
        } : null,
      };
    },

    async refresh(userId: string, organizationId: string, projectId: string) {
      return prisma.$transaction(async tx => {
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM organizations WHERE id=${organizationId}::uuid AND archived_at IS NULL FOR UPDATE
        `;
        if (!locked.length) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
        const { membership } = await authorizeProjectAccess(tx, userId, organizationId, projectId, "read");
        if (!["owner", "manager"].includes(membership.role)) {
          throw new ProjectError(403, "FORBIDDEN", "Access denied.");
        }
        const [{ snapshotDate }] = await tx.$queryRaw<{ snapshotDate: Date }[]>`
          SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date AS "snapshotDate"
        `;
        const existing = await tx.analyticsJob.findUnique({
          where: { organizationId_projectId_snapshotDate_metricVersion: {
            organizationId, projectId, snapshotDate, metricVersion: 1,
          } },
        });
        if (existing) return {
          job: {
            id: existing.id,
            state: existing.state,
            snapshotDate: existing.snapshotDate.toISOString().slice(0, 10),
            attempts: existing.attempts,
          },
          repeated: true,
        };
        try {
          const job = await tx.analyticsJob.create({
            data: {
              organizationId, projectId, snapshotDate, metricVersion: 1,
              requestSource: "manual", requestedById: membership.id,
              state: "pending",
            },
          });
          return { job: { id: job.id, state: job.state,
            snapshotDate: job.snapshotDate.toISOString().slice(0, 10), attempts: job.attempts }, repeated: false };
        } catch (error) {
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
            throw error;
          }
          const found = await tx.analyticsJob.findUnique({
            where: { organizationId_projectId_snapshotDate_metricVersion: {
              organizationId, projectId, snapshotDate, metricVersion: 1,
            } },
          });
          if (!found) throw error;
          return { job: { id: found.id, state: found.state,
            snapshotDate: found.snapshotDate.toISOString().slice(0, 10), attempts: found.attempts }, repeated: true };
        }
      });
    },
  };
}
