import { auditActions, type AuditAction, type AuditEventResponse } from "./contract.js";

export interface AuditRow {
  id: string; action: string; occurredAt: Date; subjectType: string; subjectKey: string | null;
  actorKind: string; actorMemberId: string | null; displayName: string | null;
  detail: unknown;
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const roles = new Set(["owner", "manager", "member", "auditor"]);

export function projectAuditEvent(row: AuditRow): AuditEventResponse {
  const base = { id: row.id, occurredAt: row.occurredAt.toISOString() };
  if (!Object.hasOwn(auditActions, row.action) || auditActions[row.action as AuditAction] !== row.subjectType) {
    return { ...base, action: "unknown", actor: null, subject: null, details: {} };
  }
  const action = row.action as AuditAction;
  const detail = object(row.detail);
  const details: AuditEventResponse["details"] = {};
  // Every action has an explicit subject projection; only these actions also expose summaries.
  switch (action) {
    case "membership.role_changed":
      if (typeof detail.from === "string" && roles.has(detail.from)) details.previousRole = detail.from;
      if (typeof detail.to === "string" && roles.has(detail.to)) details.role = detail.to;
      break;
    case "membership.resource_access_ended":
      for (const key of ["endedProjectGrants", "removedTeamMemberships"] as const) {
        const value = detail[key];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) details[key] = value;
      }
      break;
    case "task_comment.created": case "task_comment.edited": case "task_comment.deleted": case "task_comment.moderated":
      if (typeof detail.acceptedVersion === "number" && Number.isSafeInteger(detail.acceptedVersion) && detail.acceptedVersion > 0) {
        details.acceptedVersion = detail.acceptedVersion;
      }
      break;
    case "milestone.updated":
      if (Array.isArray(detail.changedFields)) details.changedFields = ["title", "dueOn"].filter(key => detail.changedFields instanceof Array && detail.changedFields.includes(key));
      break;
    case "organization.created": case "organization.updated": case "organization.ownership_transferred":
    case "membership.removed": case "invitation.created": case "invitation.accepted": case "invitation.revoked":
    case "team.created": case "team.updated": case "team.member_enrolled": case "team.member_removed":
    case "project.created": case "project.updated": case "project.archived":
    case "project.access_granted": case "project.access_revoked":
    case "workflow_rule.created": case "workflow_rule.updated": case "milestone.created":
      break;
  }
  return { ...base, action, details,
    subject: row.subjectKey ? { type: auditActions[action], id: row.subjectKey } : null,
    actor: row.actorKind === "member" && row.actorMemberId
      ? { kind: "member", memberId: row.actorMemberId, displayName: row.displayName ?? "Unavailable actor" }
      : { kind: row.actorKind === "system" ? "system" : "unavailable", displayName: row.actorKind === "system" ? "System" : "Unavailable actor" },
  };
}
