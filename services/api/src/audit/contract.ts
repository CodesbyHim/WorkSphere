import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// Subject types and project paths are derived from the runtime writers, not client metadata.
export const auditActions = {
  "organization.created": "organization", "organization.updated": "organization",
  "organization.ownership_transferred": "organization",
  "membership.role_changed": "membership", "membership.removed": "membership",
  "membership.resource_access_ended": "membership",
  "invitation.created": "invitation", "invitation.accepted": "invitation", "invitation.revoked": "invitation",
  "team.created": "team", "team.updated": "team",
  "team.member_enrolled": "team_membership", "team.member_removed": "team_membership",
  "project.created": "project", "project.updated": "project", "project.archived": "project",
  "project.access_granted": "project_membership", "project.access_revoked": "project_membership",
  "workflow_rule.created": "workflow_rule", "workflow_rule.updated": "workflow_rule",
  "task_comment.created": "task_comment", "task_comment.edited": "task_comment",
  "task_comment.deleted": "task_comment", "task_comment.moderated": "task_comment",
  "milestone.created": "milestone", "milestone.updated": "milestone",
} as const;
export type AuditAction = keyof typeof auditActions;
export const auditPage = z.strictObject({
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional().transform(value => Number(value ?? 50)),
  cursor: z.string().min(1).max(600).optional(),
  action: z.enum(Object.keys(auditActions) as [AuditAction, ...AuditAction[]]).optional(),
});
export type AuditQuery = z.infer<typeof auditPage>;
export type AuditScope = { organizationId: string; projectId?: string };
export type AuditAnchor = { occurredAt: string; id: string };
export interface AuditEventResponse {
  id: string;
  action: AuditAction | "unknown";
  occurredAt: string;
  actor: { kind: "member" | "system" | "unavailable"; memberId?: string; displayName: string } | null;
  subject: { type: typeof auditActions[AuditAction]; id: string } | null;
  details: { acceptedVersion?: number; changedFields?: string[]; previousRole?: string; role?: string;
    endedProjectGrants?: number; removedTeamMemberships?: number };
}
export interface AuditPageResponse { data: AuditEventResponse[]; nextCursor: string | null }

const anchorSchema = z.strictObject({ occurredAt: z.iso.datetime({ precision: 3 }), id: z.uuid() });
export function auditCursor(secret: string, scope: AuditScope, userId: string, membershipId: string, query: AuditQuery) {
  const context = ["audit-page:v1", scope.projectId ? "project" : "organization", userId, membershipId,
    scope.organizationId, scope.projectId ?? null, query.action ?? null, query.limit];
  const sign = (payload: string) => createHmac("sha256", Buffer.from(secret, "base64url"))
    .update(JSON.stringify([...context, payload])).digest("base64url");
  return {
    encode(anchor: AuditAnchor) {
      const payload = Buffer.from(JSON.stringify(anchor)).toString("base64url");
      return `${payload}.${sign(payload)}`;
    },
    decode(cursor: string): AuditAnchor | undefined {
      if (!/^[A-Za-z0-9_-]{1,500}\.[A-Za-z0-9_-]{43}$/.test(cursor)) return;
      const [payload, signature] = cursor.split(".");
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) return;
      try {
        const parsed = anchorSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
        if (parsed.success && new Date(parsed.data.occurredAt).toISOString() === parsed.data.occurredAt) return parsed.data;
      } catch { /* Invalid signed payloads are query errors too. */ }
    },
  };
}
