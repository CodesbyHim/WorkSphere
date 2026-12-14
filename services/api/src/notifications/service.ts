import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { ProjectError } from "../projects/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const projectAccess = (organizationId: string, recipientId: string) => ({
  organizationId, archivedAt: null,
  memberships: { some: { organizationId, memberId: recipientId, endedAt: null } },
});
const eligible = (organizationId: string, recipientId: string): Prisma.NotificationWhereInput => ({
  organizationId, recipientId,
  target: { sourceEvent: { organizationId, OR: [
    { activity: { is: { project: projectAccess(organizationId, recipientId),
      task: { is: { archivedAt: null } } } } },
    { reminderOccurrence: { is: { project: projectAccess(organizationId, recipientId),
      task: { is: { archivedAt: null } } } } },
    { comment: { is: { task: { is: { archivedAt: null,
      project: projectAccess(organizationId, recipientId) } } } } },
  ] } },
});
const fields = { id: true, kind: true, createdAt: true, readAt: true, dismissedAt: true,
  target: { select: { sourceEvent: { select: {
    activity: { select: { projectId: true, taskId: true } },
    reminderOccurrence: { select: { projectId: true, taskId: true } },
    comment: { select: { projectId: true, taskId: true } },
  } } } },
} as const;
function sourceFor(row: Prisma.NotificationGetPayload<{ select: typeof fields }>): { projectId: string; taskId: string } {
  const event = row.target.sourceEvent;
  const source = event.activity ?? event.reminderOccurrence ?? event.comment;
  if (!source?.taskId) throw missing();
  return { projectId: source.projectId, taskId: source.taskId };
}

export function createNotificationService(db: PrismaClient, publish?: (event: { version: 1; type: "notifications.changed"; organizationId: string; recipientId: string; projectId: string; taskId: string }) => void) {
  async function member(tx: Db, userId: string, organizationId: string) {
    const row = await tx.membership.findFirst({ where: { organizationId, userId, removedAt: null,
      organization: { archivedAt: null }, user: { disabledAt: null } }, select: { id: true } });
    if (!row) throw missing();
    return row.id;
  }
  return {
    async list(userId: string, organizationId: string, cursor: string | undefined, limit: number) {
      const recipientId = await member(db, userId, organizationId);
      const base = { ...eligible(organizationId, recipientId), dismissedAt: null };
      const anchor = cursor ? await db.notification.findFirst({ where: { ...base, id: cursor }, select: { createdAt: true, id: true } }) : null;
      if (cursor && !anchor) throw missing();
      const rows = await db.notification.findMany({ where: { ...base, ...(anchor ? { OR: [
        { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } },
      ] } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1, select: fields });
      return { data: rows.slice(0, limit).map(row => ({ id: row.id, kind: row.kind, createdAt: row.createdAt,
        readAt: row.readAt, dismissedAt: row.dismissedAt,
        projectId: sourceFor(row).projectId, taskId: sourceFor(row).taskId })),
        nextCursor: rows.length > limit ? rows[limit - 1]?.id ?? null : null };
    },
    async unreadCount(userId: string, organizationId: string) {
      const recipientId = await member(db, userId, organizationId);
      return { count: await db.notification.count({ where: { ...eligible(organizationId, recipientId),
        dismissedAt: null, readAt: null } }) };
    },
    async mark(userId: string, organizationId: string, notificationId: string, action: "read" | "dismiss") {
      const result = await db.$transaction(async tx => {
        const locks = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE id=${organizationId}::uuid AND archived_at IS NULL FOR UPDATE`;
        if (!locks.length) throw missing();
        const recipientId = await member(tx, userId, organizationId);
        const row = await tx.notification.findFirst({ where: { ...eligible(organizationId, recipientId), id: notificationId }, select: fields });
        if (!row) throw missing();
        if (action === "read" ? row.readAt : row.dismissedAt) return { row, recipientId, changed: false };
        const updated = await tx.notification.update({ where: { id: row.id },
          data: action === "read" ? { readAt: new Date() } : { dismissedAt: new Date() }, select: fields });
        return { row: updated, recipientId, changed: true };
      });
      if (result.changed) publish?.({ version: 1, type: "notifications.changed", organizationId,
        recipientId: result.recipientId, projectId: sourceFor(result.row).projectId,
        taskId: sourceFor(result.row).taskId });
      const row = result.row;
      return { notification: { id: row.id, kind: row.kind, createdAt: row.createdAt, readAt: row.readAt,
        dismissedAt: row.dismissedAt, projectId: sourceFor(row).projectId,
        taskId: sourceFor(row).taskId } };
    },
  };
}
