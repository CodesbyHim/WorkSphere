import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { eventContractError } from "../outbox/contract.js";

export type Family = "notification" | "reminder" | "attachment" | "webhook" | "analytics";
export class RecoveryRejected extends Error {
  constructor(public readonly code: string) { super(code); }
}

type EventRow = {
  id: string; organization_id: string; kind: string; state: string; attempts: number;
  recovery_count: number; error_code: string | null; payload_version: number; payload: unknown;
  activity_id: string | null; reminder_occurrence_id: string | null; comment_id: string | null;
  attachment_id: string | null; email_webhook_event_id: string | null;
};
const familyKinds: Record<Exclude<Family, "analytics">, string[]> = {
  notification: ["task.created", "task.updated", "task.assignment_revoked", "task_comment.created"],
  reminder: ["task.due_today", "task.overdue"],
  attachment: ["attachment.delete_requested"],
  webhook: ["email.provider_event_received"],
};
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const reasonPattern = /^[A-Za-z0-9][A-Za-z0-9 ._:/#-]{2,119}$/;
const SUMMARY_LIMIT = 1_000;
const summaryStates = [
  { state: "pending", order: "ORDER BY next_attempt_at,id" },
  { state: "dispatched", order: "ORDER BY next_attempt_at,id" },
  { state: "leased", order: "ORDER BY lease_until,id" },
  { state: "failed", order: "" },
] as const;

async function operator(db: PoolClient) {
  const result = await db.query<{ allowed: boolean }>(`
    SELECT CASE WHEN to_regrole('worksphere_recovery_operator') IS NULL THEN false
      ELSE pg_has_role(current_user, to_regrole('worksphere_recovery_operator'), 'member') END AS allowed`);
  if (!result.rows[0]?.allowed) throw new RecoveryRejected("OPERATOR_ROLE_REQUIRED");
}
async function eligible(db: PoolClient, family: Family, row: EventRow): Promise<void> {
  if (eventContractError({ kind: row.kind, payloadVersion: row.payload_version, payload: row.payload,
    activityId: row.activity_id, reminderOccurrenceId: row.reminder_occurrence_id, commentId: row.comment_id,
    attachmentId: row.attachment_id, emailWebhookEventId: row.email_webhook_event_id })) {
    throw new RecoveryRejected("INVALID_EVENT_CONTRACT");
  }
  if (family === "attachment") {
    const result = await db.query(`SELECT 1 FROM task_attachments WHERE organization_id=$1 AND id=$2
      AND object_key='attachments/' || $1::text || '/' || $2::text AND state='deleting' FOR UPDATE`,
    [row.organization_id, row.attachment_id]);
    if (!result.rowCount) throw new RecoveryRejected("ATTACHMENT_INELIGIBLE");
    return;
  }
  if (family === "webhook") {
    const result = await db.query(`SELECT 1 FROM email_webhook_events e
      JOIN email_deliveries d ON d.organization_id=e.organization_id AND d.id=e.delivery_id
      WHERE e.organization_id=$1 AND e.id=$2 AND e.state='pending' AND d.provider='resend'
        AND d.provider_message_id=e.provider_message_id AND d.state<>'compacted'`,
    [row.organization_id, row.email_webhook_event_id]);
    if (!result.rowCount) throw new RecoveryRejected("WEBHOOK_INELIGIBLE");
    return;
  }
  const result = await db.query(`SELECT 1 FROM organizations o
    JOIN projects p ON p.organization_id=o.id
    JOIN tasks t ON t.organization_id=p.organization_id AND t.project_id=p.id
    WHERE o.id=$1 AND o.archived_at IS NULL AND p.archived_at IS NULL AND t.archived_at IS NULL
      AND t.id=COALESCE((SELECT task_id FROM activity WHERE organization_id=$1 AND id=$2),
        (SELECT task_id FROM task_comments WHERE organization_id=$1 AND id=$3),
        (SELECT task_id FROM reminder_occurrences WHERE organization_id=$1 AND id=$4))
    LIMIT 1`, [row.organization_id, row.activity_id, row.comment_id, row.reminder_occurrence_id]);
  if (!result.rowCount) throw new RecoveryRejected("RESOURCE_INELIGIBLE");
  if (family === "reminder") {
    const reminder = await db.query(`SELECT 1 FROM reminder_occurrences r
      JOIN tasks t ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.id=r.task_id
      JOIN memberships m ON m.organization_id=r.organization_id AND m.id=r.assignee_id
      JOIN users u ON u.id=m.user_id
      JOIN project_memberships g ON g.organization_id=r.organization_id AND g.project_id=r.project_id AND g.member_id=m.id
      WHERE r.organization_id=$1 AND r.id=$2 AND r.kind=$3
        AND r.scheduled_at<=clock_timestamp() AND r.scheduled_at>clock_timestamp()-interval '24 hours'
        AND t.status<>'DONE' AND t.completed_at IS NULL AND t.due_on=r.due_on
        AND t.assignee_id=r.assignee_id AND m.removed_at IS NULL AND u.disabled_at IS NULL
        AND g.ended_at IS NULL`, [row.organization_id, row.reminder_occurrence_id, row.kind]);
    if (!reminder.rowCount) throw new RecoveryRejected("REMINDER_INELIGIBLE");
  }
  const contradiction = await db.query(`SELECT 1 FROM notification_targets target
    LEFT JOIN notifications n ON n.organization_id=target.organization_id
      AND n.source_event_id=target.source_event_id AND n.recipient_id=target.recipient_id
    WHERE target.organization_id=$1 AND target.source_event_id=$2
      AND (target.state='created') <> (n.id IS NOT NULL) LIMIT 1`, [row.organization_id, row.id]);
  if (contradiction.rowCount) throw new RecoveryRejected("TARGET_OUTCOME_INCONSISTENT");
}

export function createRecoveryService(pool: Pool) {
  function requireFamily(family: Family) {
    if (family !== "analytics" && !Object.hasOwn(familyKinds, family))
      throw new RecoveryRejected("UNSUPPORTED_FAMILY");
  }
  async function transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL transaction_timeout='8s'");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) { await db.query("ROLLBACK").catch(() => {}); throw error; }
    finally { db.release(); }
  }
  async function readOnlyTransaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    try {
      await db.query("BEGIN READ ONLY");
      await db.query("SET LOCAL transaction_timeout='8s'");
      await db.query("SET LOCAL statement_timeout='2s'");
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) { await db.query("ROLLBACK").catch(() => {}); throw error; }
    finally { db.release(); }
  }
  return {
    async summary() {
      return readOnlyTransaction(async db => {
        await operator(db);
        async function counts(table: "outbox_events" | "analytics_jobs") {
          const samples = summaryStates.map(({ state, order }) =>
            `(SELECT '${state}'::text AS state FROM ${table} WHERE state='${state}' ${order} LIMIT ${SUMMARY_LIMIT + 1})`
          ).join(" UNION ALL ");
          const result = await db.query<{ state: string; count: string }>(
            `SELECT state,count(*)::text AS count FROM (${samples}) sampled GROUP BY state`,
          );
          const countsByState: Record<string, { count: number; capped: boolean }> = {};
          for (const { state } of summaryStates) {
            const sampled = Number(result.rows.find(row => row.state === state)?.count ?? 0);
            countsByState[state] = { count: Math.min(sampled, SUMMARY_LIMIT), capped: sampled > SUMMARY_LIMIT };
          }
          return countsByState;
        }
        return {
          sampleLimitPerState: SUMMARY_LIMIT,
          counts: {
            outbox_events: await counts("outbox_events"),
            analytics_jobs: await counts("analytics_jobs"),
          },
        };
      });
    },
    async inspect(family: Family, id: string) {
      requireFamily(family);
      if (!guid.test(id)) throw new RecoveryRejected("INVALID_JOB_ID");
      return transaction(async db => {
        await operator(db);
        const table = family === "analytics" ? "analytics_jobs" : "outbox_events";
        const result = await db.query(`SELECT id,organization_id,state,attempts,recovery_count,
          prior_attempts_total,error_code,completed_at ${table === "outbox_events" ? ",kind" : ""}
          FROM ${table} WHERE id=$1 AND state='failed'`, [id]);
        const row = result.rows[0];
        if (!row || (family !== "analytics" && !familyKinds[family].includes(row.kind)))
          throw new RecoveryRejected("TERMINAL_JOB_NOT_FOUND");
        const code = typeof row.error_code === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(row.error_code)
          ? row.error_code : "UNCLASSIFIED";
        return { id: row.id, organizationId: row.organization_id, state: row.state,
          kind: family === "analytics" ? "analytics" : row.kind, attempts: row.attempts,
          recoveryCount: row.recovery_count, priorAttemptsTotal: row.prior_attempts_total,
          errorCode: code, completedAt: row.completed_at };
      });
    },
    async recover(family: Family, id: string, reason: string) {
      requireFamily(family);
      if (!guid.test(id)) throw new RecoveryRejected("INVALID_JOB_ID");
      if (!reasonPattern.test(reason)) throw new RecoveryRejected("INVALID_REFERENCE");
      return transaction(async db => {
        await operator(db);
        const attestedIdentity = (await db.query<{ name: string }>("SELECT current_user AS name")).rows[0]?.name;
        if (!attestedIdentity) throw new RecoveryRejected("OPERATOR_IDENTITY_UNAVAILABLE");
        const table = family === "analytics" ? "analytics_jobs" : "outbox_events";
        const identity = await db.query<{ organization_id: string }>(`SELECT organization_id FROM ${table} WHERE id=$1`, [id]);
        if (!identity.rows[0]) throw new RecoveryRejected("TERMINAL_JOB_NOT_FOUND");
        await db.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [identity.rows[0].organization_id]);
        const found = await db.query<EventRow>(`SELECT * FROM ${table} WHERE id=$1 AND organization_id=$2 FOR UPDATE`,
          [id, identity.rows[0].organization_id]);
        const row = found.rows[0];
        if (!row || (family !== "analytics" && !familyKinds[family].includes(row.kind)))
          throw new RecoveryRejected("TERMINAL_JOB_NOT_FOUND");
        if (row.state !== "failed") throw new RecoveryRejected("JOB_NOT_FAILED");
        if (row.recovery_count >= 2) throw new RecoveryRejected("RECOVERY_BUDGET_EXHAUSTED");
        if (family === "analytics") {
          const eligibleJob = await db.query(`SELECT 1 FROM organizations o JOIN projects p
            ON p.organization_id=o.id JOIN analytics_jobs j ON j.organization_id=p.organization_id AND j.project_id=p.id
            WHERE j.id=$1 AND o.archived_at IS NULL AND p.archived_at IS NULL
              AND j.result IS NULL AND j.metric_version=1`, [id]);
          if (!eligibleJob.rowCount) throw new RecoveryRejected("ANALYTICS_INELIGIBLE");
        } else await eligible(db, family, row);
        await db.query(`UPDATE ${table} SET state='pending', attempts=0,
          prior_attempts_total=prior_attempts_total+attempts, recovery_count=recovery_count+1,
          next_attempt_at=clock_timestamp(), completed_at=NULL, error_code=NULL,
          lease_token=NULL, lease_until=NULL WHERE id=$1 AND state='failed' AND recovery_count<2`, [id]);
        const requestId = randomUUID();
        await db.query(`INSERT INTO audit_events (organization_id,actor_kind,action,subject_type,subject_key,request_id,detail)
          VALUES ($1,'system','job.recovered',$2,$3,$4,$5::jsonb)`, [row.organization_id,
          family === "analytics" ? "analytics_job" : "outbox_event", id, requestId,
          JSON.stringify({ family, reference: reason, operator: attestedIdentity,
            previousAttempts: row.attempts, recoveryNumber: row.recovery_count + 1 })]);
        return { id, family, requestId, recoveryNumber: row.recovery_count + 1 };
      });
    },
  };
}
