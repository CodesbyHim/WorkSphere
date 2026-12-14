import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { lockMemberAccounts } from "../authorization/organization.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";
import type { Invalidation } from "../realtime/transport.js";
import type { CommentScope } from "./contract.js";
import { commentFields, commentPageRows, publicComment } from "./repository.js";

type Mutation =
  | { kind: "created"; body: string }
  | { kind: "edited"; id: string; expectedVersion: number; body: string }
  | { kind: "deleted"; id: string; expectedVersion: number }
  | { kind: "moderated"; id: string; expectedVersion: number; reason: string };

const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const forbidden = () => new ProjectError(403, "FORBIDDEN", "Access denied.");
const conflict = () => new ProjectError(409, "CONFLICT", "Comment has changed. Reload it and reconcile your draft.");
export const invalidCommentQuery = () => new ProjectError(400, "INVALID_QUERY", "Query parameters or page cursor are invalid.");

async function requireTask(tx: Prisma.TransactionClient, { organizationId, projectId, taskId }: CommentScope) {
  const task = await tx.task.findFirst({ where: { organizationId, projectId, id: taskId, archivedAt: null },
    select: { id: true, assigneeId: true } });
  if (!task) throw missing();
  return task;
}

async function createNotificationEvent(tx: Prisma.TransactionClient, scope: CommentScope,
  commentId: string, authorMemberId: string, assigneeId: string | null) {
  const { organizationId, projectId, taskId } = scope;
  const creation = await tx.activity.findFirst({ where: { organizationId, projectId, taskId, kind: "task.created" },
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }], select: { actorMemberId: true } });
  const intended = [...new Set([creation?.actorMemberId, assigneeId].filter((id): id is string =>
    Boolean(id) && id !== authorMemberId))];
  // Lock recipient accounts while holding the organization lock, including a
  // concurrent global disablement that does not acquire an organization lock.
  for (const recipientId of intended) await lockMemberAccounts(tx, organizationId, authorMemberId, recipientId);
  const eligible = await tx.projectMembership.findMany({ where: { organizationId, projectId,
    memberId: { in: intended }, endedAt: null,
    member: { removedAt: null, role: { in: ["owner", "manager", "member"] }, user: { disabledAt: null } } },
  select: { memberId: true } });
  const event = await tx.outboxEvent.create({ data: { organizationId, commentId, kind: "task_comment.created",
    payload: { commentId, projectId, taskId, authorMemberId } }, select: { id: true } });
  if (eligible.length) await tx.notificationTarget.createMany({ data: eligible.map(({ memberId }) => ({
    organizationId, sourceEventId: event.id, recipientId: memberId,
  })) });
}

async function changeComment(tx: Prisma.TransactionClient, scope: CommentScope, memberId: string,
  mutation: Exclude<Mutation, { kind: "created" }>) {
  const where = { ...scope, id: mutation.id };
  const current = await tx.taskComment.findFirst({ where,
    select: { authorMemberId: true, deletedAt: true, updatedAt: true } });
  if (!current) throw missing();
  const ownComment = current.authorMemberId === memberId;
  if (mutation.kind === "moderated" ? ownComment : !ownComment) throw forbidden();
  if (current.deletedAt) throw conflict();

  const [clock] = await tx.$queryRaw<{ instant: Date }[]>`
    SELECT GREATEST(clock_timestamp(), ${current.updatedAt}::timestamptz)::timestamptz(3) AS instant`;
  const updatedAt = clock.instant;
  const changes = mutation.kind === "edited"
    ? { body: mutation.body, editedAt: updatedAt }
    : { body: null, deletedAt: updatedAt, deletedByMemberId: memberId,
      moderationReason: mutation.kind === "moderated" ? mutation.reason : null };
  const result = await tx.taskComment.updateMany({
    where: { ...where, deletedAt: null, version: mutation.expectedVersion },
    data: { ...changes, updatedAt, version: { increment: 1 } },
  });
  if (result.count !== 1) throw conflict();
  return tx.taskComment.findFirstOrThrow({ where, select: commentFields });
}

export function createCommentService(db: PrismaClient, publish?: (event: Invalidation) => void) {
  return {
    list(userId: string, scope: CommentScope, after: string | undefined, limit: number) {
      return db.$transaction(async tx => {
        await authorizeProjectAccess(tx, userId, scope.organizationId, scope.projectId, "read");
        await requireTask(tx, scope);
        const rows = await commentPageRows(tx, scope, limit + 1, after);
        if (!rows) throw invalidCommentQuery();
        return rows.map(publicComment);
      }, { isolationLevel: "RepeatableRead" });
    },
    async mutate(userId: string, scope: CommentScope, mutation: Mutation, requestId: string) {
      const { organizationId, projectId } = scope;
      const initial = await authorizeProjectAccess(db, userId, organizationId, projectId, "read");
      const comment = await db.$transaction(async tx => {
        const org = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM organizations WHERE id = ${organizationId}::uuid AND archived_at IS NULL FOR UPDATE`;
        if (!org.length) throw missing();
        await lockMemberAccounts(tx, organizationId, initial.membership.id);
        const { membership } = await authorizeProjectAccess(tx, userId, organizationId, projectId, "read");
        const task = await requireTask(tx, scope);
        if (membership.role === "auditor" || (mutation.kind === "moderated" && membership.role !== "owner")) {
          throw forbidden();
        }
        const row = mutation.kind === "created"
          ? await tx.taskComment.create({ data: { ...scope, authorMemberId: membership.id, body: mutation.body },
            select: commentFields })
          : await changeComment(tx, scope, membership.id, mutation);
        await tx.auditEvent.create({ data: {
          organizationId, actorKind: "member", actorMemberId: membership.id, requestId,
          action: `task_comment.${mutation.kind}`, subjectType: "task_comment", subjectKey: row.id,
          detail: { projectId, taskId: scope.taskId, authorMemberId: row.authorMemberId, acceptedVersion: row.version },
        } });
        if (mutation.kind === "created") await createNotificationEvent(tx, scope, row.id, membership.id, task.assigneeId);
        return publicComment(row);
      });
      publish?.({ ...scope, version: 1, type: "comments.changed" });
      return comment;
    },
  };
}
