import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const uuid = z.uuid().transform(value => value.toLowerCase());
const cursorPattern = /^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/;
const printable = (value: string) => [...value].every(char => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127);
export const teamName = z.string().trim().min(1).max(120).refine(value => !value.includes("\0"));
export const directoryListQuery = z.strictObject({
  cursor: z.string().regex(cursorPattern).optional(),
  search: z.string().max(120).refine(printable).trim().default(""),
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional().transform(value => Number(value ?? 50)),
});

type DirectoryQuery = z.infer<typeof directoryListQuery>;
type DirectoryScope = "directory" | "roster" | "eligible" | "grants" | "active-grants" | "grant-candidates" | "assignees";

export function directoryCursor(secret: string, scope: DirectoryScope, organizationId: string, resourceId: string | null,
  { search, limit }: DirectoryQuery) {
  return signedUuidCursor(secret, ["team-page:v1", scope, organizationId, resourceId, search, limit]);
}

export function signedUuidCursor(secret: string, scope: readonly unknown[]) {
  function sign(id: string) {
    return createHmac("sha256", Buffer.from(secret, "base64url"))
      .update(JSON.stringify([...scope, id]))
      .digest("base64url");
  }
  return {
    encode(id: string) { return `${id}.${sign(id)}`; },
    decode(cursor: string) {
      if (!cursorPattern.test(cursor)) return;
      const [id, signature] = cursor.split(".");
      const parsed = uuid.safeParse(id);
      if (parsed.success && signature && timingSafeEqual(Buffer.from(signature), Buffer.from(sign(parsed.data)))) {
        return parsed.data;
      }
    },
  };
}
