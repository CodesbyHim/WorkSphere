import { z } from "zod";
import { signedUuidCursor } from "../projects/team-contract.js";

function plainText(maximum: number) {
  return z.string().transform(value => value.replace(/\r\n?/g, "\n").trim()).refine(value =>
    value.length > 0 && !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value) && [...value].length <= maximum);
}

const body = plainText(5_000);
const expectedVersion = z.number().int().min(1).max(2_147_483_647);
const id = z.uuid().transform(value => value.toLowerCase());
export const commentScope = z.object({ organizationId: id, projectId: id, taskId: id });
export const commentId = id;
export const createComment = z.strictObject({ body });
export const editComment = z.strictObject({ body, expectedVersion });
export const deleteComment = z.strictObject({ expectedVersion });
export const moderateComment = z.strictObject({ expectedVersion, reason: plainText(500) });
export const commentPage = z.strictObject({
  cursor: z.string().max(80).optional(),
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional().transform(value => Number(value ?? 50)),
});

export type CommentScope = z.infer<typeof commentScope>;
export function commentCursor(secret: string, { organizationId, projectId, taskId }: CommentScope, limit: number) {
  return signedUuidCursor(secret, ["task-comments:v1", organizationId, projectId, taskId, limit]);
}
