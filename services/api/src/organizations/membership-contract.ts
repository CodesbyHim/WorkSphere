import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { roles } from "../authorization/policy.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
export const memberReview = z.strictObject({
  role: z.enum(roles),
  joinedAt: z.iso.datetime({ precision: 3 }),
  enabled: z.boolean(),
});
export type MemberReview = z.infer<typeof memberReview>;

const pageFields = {
  cursor: z.string().regex(/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/).optional(),
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).transform(Number).optional().transform(value => value ?? 50),
};
export const organizationPageQuery = z.strictObject(pageFields);
export const memberListQuery = z.strictObject({
  ...pageFields,
  search: z.string().max(120).refine(value => !value.includes("\0")).trim().transform(value => value.toLowerCase()).default(""),
  role: z.enum(roles).optional(),
});
type MemberListQuery = z.infer<typeof memberListQuery>;

export function memberCursor(secret: string, organizationId: string, { search, role, limit }: MemberListQuery) {
  return organizationPageCursor(secret, ["membership-directory:v1", organizationId, search, role ?? "", limit]);
}

export function organizationPageCursor(secret: string, scope: readonly (string | number)[]) {
  function sign(id: string) {
    return createHmac("sha256", Buffer.from(secret, "base64url"))
      .update(JSON.stringify([...scope, id]))
      .digest("base64url");
  }
  return {
    encode(id: string) { return `${id}.${sign(id)}`; },
    decode(cursor: string) {
      const [id, signature] = cursor.split(".");
      const parsed = uuid.safeParse(id);
      if (!parsed.success || !signature || signature.length !== 43) return;
      if (timingSafeEqual(Buffer.from(signature), Buffer.from(sign(parsed.data)))) return parsed.data;
    },
  };
}
