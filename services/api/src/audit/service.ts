import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";
import { auditCursor, type AuditQuery, type AuditScope, type AuditPageResponse } from "./contract.js";
import { auditPageRows } from "./repository.js";
import { projectAuditEvent } from "./projection.js";

export const invalidAuditQuery = () => new ProjectError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");
export function createAuditService(db: PrismaClient, secret: string) {
  async function authorize(tx: Prisma.TransactionClient | PrismaClient, userId: string, scope: AuditScope) {
    const membership = scope.projectId
      ? (await authorizeProjectAccess(tx, userId, scope.organizationId, scope.projectId, "read")).membership
      : await tx.membership.findFirst({ where: { userId, organizationId: scope.organizationId, removedAt: null,
        organization: { archivedAt: null }, user: { disabledAt: null } }, select: { id: true, role: true } });
    if (!membership) throw new ProjectError(404, "NOT_FOUND", "Resource not found.");
    if (membership.role !== "owner" && !(scope.projectId && membership.role === "auditor")) {
      throw new ProjectError(403, "FORBIDDEN", "Access denied.");
    }
    return membership;
  }
  return {
    async list(userId: string, scope: AuditScope, query: AuditQuery): Promise<AuditPageResponse> {
      const result = await db.$transaction(async tx => {
        const membership = await authorize(tx, userId, scope);
        const cursor = auditCursor(secret, scope, userId, membership.id, query);
        const anchor = query.cursor ? cursor.decode(query.cursor) : undefined;
        if (query.cursor && !anchor) throw invalidAuditQuery();
        const rows = await auditPageRows(tx, scope, query, anchor);
        const data = rows.slice(0, query.limit).map(projectAuditEvent);
        return { data, nextCursor: rows.length > query.limit ? cursor.encode({
          id: data[data.length - 1].id, occurredAt: data[data.length - 1].occurredAt,
        }) : null };
      }, { isolationLevel: "RepeatableRead" });
      // Catch authority changes committed during the read snapshot. This is not a
      // lock against revocation after this final check or erasure of returned pages.
      await authorize(db, userId, scope);
      return result;
    },
  };
}
