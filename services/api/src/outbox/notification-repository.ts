import type { Pool, PoolClient } from "pg";
import { eventContractError, type OutboxJobPayload } from "./contract.js";

type Event = {
  state: string;
  kind: string;
  payloadVersion: number;
  payload: unknown;
  activityId: string;
  activityKind: string;
  projectId: string;
  taskId: string | null;
  acceptedVersion: number | null;
  statusChanged: boolean | null;
  resourceActive: boolean;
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

async function processEvent(client: PoolClient, { organizationId, eventId }: OutboxJobPayload): Promise<NotificationOutcome> {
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
    SELECT event.state, event.kind, event.payload_version AS "payloadVersion", event.payload,
      event.activity_id AS "activityId", activity.kind AS "activityKind", activity.project_id AS "projectId",
      activity.task_id AS "taskId", activity.accepted_version AS "acceptedVersion",
      activity.delta #>> '{status,old}' = ANY(enum_range(NULL::task_status)::text[])
        AND activity.delta #>> '{status,new}' = ANY(enum_range(NULL::task_status)::text[])
        AND activity.delta #>> '{status,old}' <> activity.delta #>> '{status,new}' AS "statusChanged",
      task.id IS NOT NULL AND task.archived_at IS NULL
        AND project.archived_at IS NULL AS "resourceActive"
    FROM outbox_events AS event
    JOIN activity ON activity.organization_id = event.organization_id AND activity.id = event.activity_id
    JOIN projects AS project ON project.organization_id = activity.organization_id AND project.id = activity.project_id
    LEFT JOIN tasks AS task ON task.organization_id = activity.organization_id
      AND task.project_id = activity.project_id AND task.id = activity.task_id
    WHERE event.organization_id = $1 AND event.id = $2
    FOR UPDATE OF event
  `, identity);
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
  if (event.kind !== event.activityKind || !event.taskId || !event.acceptedVersion) {
    return finish("EVENT_SCOPE_INVALID");
  }

  await client.query(`
    SELECT recipient_id FROM notification_targets WHERE organization_id = $1 AND source_event_id = $2
    ORDER BY recipient_id FOR UPDATE
  `, identity);
  const existing = await client.query<{ state: string; notified: boolean }>(targets, identity);
  if (existing.rows.some(target => (target.state === "created") !== target.notified)) {
    return finish("TARGET_OUTCOME_INCONSISTENT");
  }
  if (existing.rowCount && (event.kind !== "task.updated" || !event.statusChanged)) {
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
        ORDER BY recipient_user.id FOR SHARE OF recipient_user
      ), inserted AS (
        INSERT INTO notifications (organization_id, source_event_id, recipient_id)
        SELECT $1, $2, recipient_id FROM eligible
        RETURNING recipient_id
      )
      UPDATE notification_targets AS target
      SET state = CASE WHEN EXISTS (
          SELECT FROM inserted WHERE inserted.recipient_id = target.recipient_id
        ) THEN 'created' ELSE 'suppressed' END,
        processed_at = clock_timestamp()
      WHERE target.organization_id = $1 AND target.source_event_id = $2 AND target.state = 'pending'
    `, [...identity, event.projectId, organization.rows[0].active && event.resourceActive]);
  }

  const unsettled = await client.query(`
    SELECT FROM (${targets}) AS outcome
    WHERE state = 'pending' OR (state = 'created') <> notified LIMIT 1
  `, identity);
  if (unsettled.rowCount) throw new Error("TARGET_OUTCOME_WRITE_FAILED");
  return finish(null);
}

export function createNotificationRepository(pool: Pick<Pool, "connect">) {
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
        const outcome = await processEvent(client, job);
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
