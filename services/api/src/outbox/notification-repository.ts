import type { Pool, PoolClient } from "pg";
import { eventContractError, type OutboxJobPayload } from "./contract.js";

type Event = {
  state: string;
  kind: string;
  payloadVersion: number;
  payload: unknown;
  activityId: string | null;
  activityKind: string | null;
  reminderOccurrenceId: string | null;
  commentId: string | null;
  commentAuthorMemberId: string | null;
  commentDeleted: boolean | null;
  occurrenceKind: string | null;
  occurrenceProjectId: string | null;
  occurrenceTaskId: string | null;
  occurrenceDueOn: string | null;
  occurrenceAssigneeId: string | null;
  occurrenceScheduledAt: Date | null;
  projectId: string | null;
  taskId: string | null;
  acceptedVersion: number | null;
  statusChanged: boolean | null;
  resourceActive: boolean;
  taskEligible: boolean;
};

type PermanentFailure = NonNullable<ReturnType<typeof eventContractError>> |
  "EVENT_SCOPE_INVALID" | "TARGET_OUTCOME_INCONSISTENT";
export type NotificationOutcome = "completed" | "already_completed" | "already_failed" |
  "missing" | PermanentFailure;

// A left join detects contradictions even though the database prevents orphan
// notifications and duplicate identities. The event and targets are locked first.
const targets = `
  SELECT target.state, notification.id IS NOT NULL AS notified
  FROM notification_targets AS target
  LEFT JOIN notifications AS notification
    USING (organization_id, source_event_id, recipient_id)
  WHERE target.organization_id = $1 AND target.source_event_id = $2
`;

async function processEvent(
  client: PoolClient, { organizationId, eventId }: OutboxJobPayload, now?: () => Date,
): Promise<NotificationOutcome> {
  const identity = [organizationId, eventId];
  // Use the same organization-first ordering as task writes, workflow changes
  // and access revocation. An archived organization still has work to settle.
  const organization = await client.query<{ active: boolean }>(`
    SELECT archived_at IS NULL AS active FROM organizations
    WHERE id = $1 AND EXISTS (
      SELECT FROM outbox_events WHERE organization_id = $1 AND id = $2
    )
    FOR UPDATE
  `, identity);
  if (!organization.rowCount) return "missing";

  const { rows: [event] } = await client.query<Event>(`
    WITH observation AS MATERIALIZED (
      SELECT coalesce($3::timestamptz, clock_timestamp()) AS instant
    )
    SELECT event.state, event.kind, event.payload_version AS "payloadVersion", event.payload,
      event.activity_id AS "activityId", activity.kind AS "activityKind",
      event.reminder_occurrence_id AS "reminderOccurrenceId", occurrence.kind AS "occurrenceKind",
      event.comment_id AS "commentId", comment.author_member_id AS "commentAuthorMemberId",
      comment.deleted_at IS NOT NULL AS "commentDeleted",
      occurrence.project_id AS "occurrenceProjectId", occurrence.task_id AS "occurrenceTaskId",
      occurrence.due_on::text AS "occurrenceDueOn", occurrence.assignee_id AS "occurrenceAssigneeId",
      occurrence.scheduled_at AS "occurrenceScheduledAt",
      coalesce(activity.project_id, occurrence.project_id, comment.project_id) AS "projectId",
      coalesce(activity.task_id, occurrence.task_id, comment.task_id) AS "taskId", activity.accepted_version AS "acceptedVersion",
      activity.delta #>> '{status,old}' = ANY(enum_range(NULL::task_status)::text[])
        AND activity.delta #>> '{status,new}' = ANY(enum_range(NULL::task_status)::text[])
        AND activity.delta #>> '{status,old}' <> activity.delta #>> '{status,new}' AS "statusChanged",
      task.id IS NOT NULL AND task.archived_at IS NULL AND project.archived_at IS NULL AS "resourceActive",
      task.id IS NOT NULL AND task.archived_at IS NULL AND project.archived_at IS NULL
        AND organization.archived_at IS NULL AND task.status <> 'DONE' AND task.completed_at IS NULL
        AND task.due_on = occurrence.due_on AND task.assignee_id = occurrence.assignee_id
        AND occurrence.scheduled_at <= observation.instant
        AND occurrence.scheduled_at > observation.instant - interval '24 hours'
        AND occurrence.kind IN ('task.due_today','task.overdue') AS "taskEligible"
    FROM outbox_events AS event
    LEFT JOIN activity ON activity.organization_id = event.organization_id AND activity.id = event.activity_id
    LEFT JOIN reminder_occurrences AS occurrence ON occurrence.organization_id=event.organization_id
      AND occurrence.id=event.reminder_occurrence_id
    LEFT JOIN task_comments AS comment ON comment.organization_id=event.organization_id
      AND comment.id=event.comment_id
    LEFT JOIN projects AS project ON project.organization_id=event.organization_id
      AND project.id=coalesce(activity.project_id,occurrence.project_id,comment.project_id)
    LEFT JOIN tasks AS task ON task.organization_id=event.organization_id
      AND task.project_id=project.id AND task.id=coalesce(activity.task_id,occurrence.task_id,comment.task_id)
    JOIN organizations AS organization ON organization.id=event.organization_id
    CROSS JOIN observation
    WHERE event.organization_id = $1 AND event.id = $2
    FOR UPDATE OF event
  `, [...identity, now?.() ?? null]);
  if (!event) return "missing";
  if (event.state === "completed") return "already_completed";
  if (event.state === "failed") return "already_failed";

  async function finish(code: PermanentFailure | null) {
    const finished = await client.query(`
      UPDATE outbox_events SET state = $3, error_code = $4,
        completed_at = clock_timestamp(), lease_token = NULL, lease_until = NULL
      WHERE organization_id = $1 AND id = $2 AND state IN ('pending', 'leased', 'dispatched')
    `, [...identity, code ? "failed" : "completed", code]);
    if (finished.rowCount !== 1) throw new Error("EVENT_OUTCOME_WRITE_FAILED");
    return code ?? "completed";
  }

  const invalid = eventContractError(event);
  if (invalid) return finish(invalid);
  const isReminder = event.kind === "task.due_today" || event.kind === "task.overdue";
  const isComment = event.kind === "task_comment.created";
  if (isComment ? (event.activityId !== null || event.reminderOccurrenceId !== null ||
      !event.commentId || !event.commentAuthorMemberId || !event.projectId || !event.taskId ||
      event.commentAuthorMemberId !== (event.payload as {authorMemberId?:string})?.authorMemberId) :
    isReminder ? (event.activityId !== null || event.commentId !== null || !event.reminderOccurrenceId ||
      event.occurrenceKind !== event.kind || !event.projectId || !event.taskId ||
      event.occurrenceProjectId !== event.projectId || event.occurrenceTaskId !== event.taskId ||
      event.occurrenceAssigneeId === null ||
      event.occurrenceProjectId !== (event.payload as {projectId?:string})?.projectId) :
      (event.reminderOccurrenceId !== null || event.commentId !== null || event.kind !== event.activityKind ||
        !event.projectId || !event.taskId || !event.acceptedVersion)) return finish("EVENT_SCOPE_INVALID");

  await client.query(`
    SELECT recipient_id FROM notification_targets WHERE organization_id = $1 AND source_event_id = $2
    ORDER BY recipient_id FOR UPDATE
  `, identity);
  const existing = await client.query<{ state: string; notified: boolean }>(targets, identity);
  if (existing.rows.some(target => (target.state === "created") !== target.notified)) {
    return finish("TARGET_OUTCOME_INCONSISTENT");
  }
  if (isReminder && (existing.rowCount !== 1 ||
      (await client.query<{recipient_id:string}>(`SELECT recipient_id FROM notification_targets
        WHERE organization_id=$1 AND source_event_id=$2`,identity)).rows[0]?.recipient_id !== event.occurrenceAssigneeId)) {
    return finish("EVENT_SCOPE_INVALID");
  }
  if (existing.rowCount && (!isReminder && !isComment && (event.kind !== "task.updated" || !event.statusChanged))) {
    return finish("EVENT_SCOPE_INVALID");
  }

  if (existing.rows.some(target => target.state === "pending")) {
    // Explicit project grants and the original eligible role are required.
    // Lock enabled users to order global disablement even outside the tenant lock.
    await client.query(`
      WITH eligible AS MATERIALIZED (
        SELECT target.recipient_id
        FROM notification_targets AS target
        JOIN memberships AS member ON member.organization_id = target.organization_id
          AND member.id = target.recipient_id
        JOIN users AS recipient_user ON recipient_user.id = member.user_id
        JOIN project_memberships AS project_grant ON project_grant.organization_id = member.organization_id
          AND project_grant.member_id = member.id AND project_grant.project_id = $3
        WHERE target.organization_id = $1 AND target.source_event_id = $2 AND target.state = 'pending'
          AND $4::boolean AND member.removed_at IS NULL AND recipient_user.disabled_at IS NULL
          AND member.role IN ('owner', 'manager', 'member') AND project_grant.ended_at IS NULL
          AND ($6::uuid IS NULL OR target.recipient_id <> $6::uuid)
        ORDER BY recipient_user.id FOR SHARE OF recipient_user
      ), inserted AS (
        INSERT INTO notifications (organization_id, source_event_id, recipient_id, kind)
        SELECT $1, $2, recipient_id, $5 FROM eligible
        RETURNING recipient_id
      )
      UPDATE notification_targets AS target
      SET state = CASE WHEN EXISTS (
          SELECT FROM inserted WHERE inserted.recipient_id = target.recipient_id
        ) THEN 'created' ELSE 'suppressed' END,
        processed_at = clock_timestamp()
      WHERE target.organization_id = $1 AND target.source_event_id = $2 AND target.state = 'pending'
    `, [...identity, event.projectId, organization.rows[0].active && (isReminder ? event.taskEligible :
      event.resourceActive && (!isComment || !event.commentDeleted)),
      isReminder || isComment ? event.kind : "task.status_changed", isComment ? event.commentAuthorMemberId : null]);
  }

  const unsettled = await client.query(`
    SELECT FROM (${targets}) AS outcome
    WHERE state = 'pending' OR (state = 'created') <> notified LIMIT 1
  `, identity);
  if (unsettled.rowCount) throw new Error("TARGET_OUTCOME_WRITE_FAILED");
  return finish(null);
}

export function createNotificationRepository(pool: Pick<Pool, "connect">, now?: () => Date) {
  return {
    async process(job: OutboxJobPayload): Promise<NotificationOutcome> {
      const client = await pool.connect();
      let discard = false;
      // pg emits an error on a checked-out client if the socket dies between
      // statements. Keep that disconnect local to the transaction.
      const connectionLost = () => { discard = true; };
      client.on("error", connectionLost);
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await client.query("SET LOCAL transaction_timeout = '8s'");
        const outcome = await processEvent(client, job, now);
        await client.query("COMMIT");
        return outcome;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.off("error", connectionLost);
        client.release(discard);
      }
    },
  };
}
