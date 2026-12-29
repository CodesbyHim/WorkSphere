import type { Pool } from "pg";

export type ClaimedEvent = {
  id: string;
  organizationId: string | null;
  scope?: string;
  identityIntakeId?: string | null;
  identityDeliveryId?: string | null;
  identityWebhookId?: string | null;
  activityId: string | null;
  reminderOccurrenceId?: string | null;
  commentId?: string | null;
  emailDeliveryId?: string | null;
  emailWebhookEventId?: string | null;
  attachmentId?: string | null;
  kind: string;
  payloadVersion: number;
  payload: unknown;
  attempts: number;
  recoveryCount?: number;
  leaseToken: string;
};

export type FailureCode = "EVENT_CONTRACT_UNSUPPORTED" | "EVENT_PAYLOAD_INVALID" |
  "QUEUE_JOB_INVALID" | "QUEUE_UNAVAILABLE" | "DISPATCH_ATTEMPTS_EXHAUSTED";
type Outcome =
  | { state: "pending" | "dispatched"; delayMs: number; charge?: boolean }
  | { state: "failed"; code: FailureCode; charge?: boolean };

// Check expiry on the locked row so waiting for a concurrent writer cannot
// allow a result to cross the lease deadline.
const lockLease = `
  WITH locked AS MATERIALIZED (
    SELECT id, lease_until FROM outbox_events
    WHERE organization_id IS NOT DISTINCT FROM $1::uuid AND id = $2 AND lease_token = $3 AND state = 'leased'
    FOR UPDATE
  )
`;
const currentLease = `FROM locked
  WHERE outbox_events.id = locked.id AND locked.lease_until > clock_timestamp()`;

export function createOutboxRepository(pool: Pick<Pool, "query">) {
  return {
    async claim(batchSize: number, leaseMs: number): Promise<ClaimedEvent[]> {
      // This auto-committed statement selects, locks and transitions the batch.
      const result = await pool.query<ClaimedEvent>(`
        WITH candidates AS (
          SELECT id FROM outbox_events
          WHERE (state IN ('pending', 'dispatched') AND next_attempt_at <= statement_timestamp())
             OR (state = 'leased' AND lease_until <= statement_timestamp())
          ORDER BY CASE WHEN state = 'leased' THEN lease_until ELSE next_attempt_at END, id
          LIMIT $1 FOR UPDATE SKIP LOCKED
        )
        UPDATE outbox_events AS event
        SET state = 'leased', lease_token = gen_random_uuid(),
            lease_until = clock_timestamp() + $2::integer * interval '1 millisecond'
        FROM candidates WHERE event.id = candidates.id
        RETURNING event.id, organization_id AS "organizationId", scope, activity_id AS "activityId",
          identity_intake_id AS "identityIntakeId", identity_delivery_id AS "identityDeliveryId", identity_webhook_id AS "identityWebhookId",
          reminder_occurrence_id AS "reminderOccurrenceId",
          comment_id AS "commentId",
          email_delivery_id AS "emailDeliveryId",
          email_webhook_event_id AS "emailWebhookEventId",
          attachment_id AS "attachmentId",
          kind, payload_version AS "payloadVersion", payload, attempts, lease_token AS "leaseToken"
          , event.recovery_count AS "recoveryCount"
      `, [batchSize, leaseMs]);
      return result.rows;
    },

    async reserveDelivery(event: ClaimedEvent, maxAttempts: number): Promise<boolean> {
      const result = await pool.query(`
        ${lockLease}
        UPDATE outbox_events SET attempts = attempts + 1
        ${currentLease} AND attempts < $4
      `, [event.organizationId, event.id, event.leaseToken, maxAttempts]);
      return result.rowCount === 1;
    },

    async finish(event: ClaimedEvent, outcome: Outcome): Promise<boolean> {
      const failed = outcome.state === "failed";
      const result = await pool.query(`
        ${lockLease}
        UPDATE outbox_events
        SET state = $4, lease_until = NULL, lease_token = NULL,
            next_attempt_at = clock_timestamp() + $5::integer * interval '1 millisecond',
            completed_at = CASE WHEN $4 = 'failed' THEN clock_timestamp() END,
            error_code = $6, attempts = attempts + $7::integer
        ${currentLease}
      `, [event.organizationId, event.id, event.leaseToken, outcome.state,
        failed ? 0 : outcome.delayMs, failed ? outcome.code : null, outcome.charge ? 1 : 0]);
      return result.rowCount === 1;
    },
  };
}

export type OutboxRepository = ReturnType<typeof createOutboxRepository>;
