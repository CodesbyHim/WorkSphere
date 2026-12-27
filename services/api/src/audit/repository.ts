import { Prisma } from "../generated/prisma/client.js";
import type { AuditAnchor, AuditQuery, AuditScope } from "./contract.js";
import type { AuditRow } from "./projection.js";

export function insertAuditEvent(tx: Prisma.TransactionClient, data: Prisma.AuditEventUncheckedCreateInput) {
  return tx.auditEvent.create({ data });
}

export function insertAuditEvents(tx: Prisma.TransactionClient, data: Prisma.AuditEventCreateManyInput[]) {
  return tx.auditEvent.createMany({ data });
}

export function auditPageRows(tx: Prisma.TransactionClient, scope: AuditScope, query: AuditQuery, anchor?: AuditAnchor) {
  return tx.$queryRaw<AuditRow[]>(auditPageSql(scope, query, anchor));
}

export function auditPageSql(scope: AuditScope, query: AuditQuery, anchor?: AuditAnchor) {
  const projectId = scope.projectId;
  // All resource paths carry tenant AND project predicates. Metadata is corroborated
  // against retained authoritative rows, never accepted as a relationship by itself.
  const projectScope = projectId ? Prisma.sql`AND (
    (a.action IN ('project.created','project.updated','project.archived') AND a.subject_type='project'
      AND a.subject_key=${projectId}::uuid)
    OR (a.action IN ('project.access_granted','project.access_revoked') AND a.subject_type='project_membership'
      AND a.subject_key=${projectId}::uuid)
    OR (a.action IN ('workflow_rule.created','workflow_rule.updated') AND a.subject_type='workflow_rule'
      AND a.detail->>'projectId'=${projectId} AND EXISTS (SELECT 1 FROM workflow_rules r
        WHERE r.id=a.subject_key AND r.organization_id=a.organization_id AND r.project_id=${projectId}::uuid))
    OR (a.action IN ('task_comment.created','task_comment.edited','task_comment.deleted','task_comment.moderated')
      AND a.subject_type='task_comment' AND a.detail->>'projectId'=${projectId}
      AND EXISTS (SELECT 1 FROM task_comments c WHERE c.id=a.subject_key AND c.organization_id=a.organization_id
        AND c.project_id=${projectId}::uuid AND c.task_id::text=a.detail->>'taskId'))
    OR (a.action IN ('milestone.created','milestone.updated') AND a.subject_type='milestone'
      AND a.detail->>'projectId'=${projectId} AND EXISTS (SELECT 1 FROM milestones m
        WHERE m.id=a.subject_key AND m.organization_id=a.organization_id AND m.project_id=${projectId}::uuid))
  )` : Prisma.empty;
  return Prisma.sql`SELECT a.id,a.action,a.occurred_at AS "occurredAt",
    a.subject_type AS "subjectType",a.subject_key AS "subjectKey",a.actor_kind AS "actorKind",
    a.actor_member_id AS "actorMemberId",a.detail,
    CASE WHEN m.removed_at IS NULL AND u.disabled_at IS NULL THEN u.display_name END AS "displayName"
    FROM audit_events a LEFT JOIN memberships m ON m.id=a.actor_member_id AND m.organization_id=a.organization_id
    LEFT JOIN users u ON u.id=m.user_id
    WHERE a.organization_id=${scope.organizationId}::uuid
    AND a.action NOT IN ('user.created','user.disabled','session.created','session.revoked','refresh.reuse_detected','platform_admin.changed')
    ${projectScope}
    ${query.action ? Prisma.sql`AND a.action=${query.action}` : Prisma.empty}
    ${anchor ? Prisma.sql`AND (a.occurred_at,a.id)<(${new Date(anchor.occurredAt)}::timestamptz,${anchor.id}::uuid)` : Prisma.empty}
    ORDER BY a.occurred_at DESC,a.id DESC LIMIT ${query.limit + 1}`;
}
