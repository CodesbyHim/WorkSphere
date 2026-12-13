import type { Prisma } from "../generated/prisma/client.js";
import type { CommentScope } from "./contract.js";

export const commentFields = {
  id: true, body: true, version: true, createdAt: true, updatedAt: true, editedAt: true, deletedAt: true,
  authorMemberId: true,
  author: { select: { removedAt: true, user: { select: { displayName: true, disabledAt: true } } } },
} satisfies Prisma.TaskCommentSelect;

type CommentRow = Prisma.TaskCommentGetPayload<{ select: typeof commentFields }>;

export function publicComment({ author, authorMemberId, body, ...row }: CommentRow) {
  return {
    ...row,
    author: { memberId: authorMemberId, displayName: author.removedAt || author.user.disabledAt ? null : author.user.displayName },
    body: row.deletedAt ? null : body,
  };
}

export async function commentPageRows(tx: Prisma.TransactionClient, scope: CommentScope, take: number, after?: string) {
  const anchor = after ? await tx.taskComment.findFirst({
    where: { ...scope, id: after }, select: { id: true, createdAt: true },
  }) : null;
  if (after && !anchor) return;
  return tx.taskComment.findMany({
    where: { ...scope, ...(anchor ? { OR: [
      { createdAt: { gt: anchor.createdAt } },
      { createdAt: anchor.createdAt, id: { gt: anchor.id } },
    ] } : {}) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: commentFields,
    take,
  });
}
