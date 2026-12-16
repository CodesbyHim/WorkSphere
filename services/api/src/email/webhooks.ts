import type { Pool, PoolClient } from "pg";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { eventContractError, parseOutboxJob } from "../outbox/contract.js";

async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
  catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

export async function correlateWebhookEvents(db: PoolClient, organizationId: string, deliveryId: string, messageId: string) {
  const events = await db.query<{ id: string; event_type: string }>(`
    UPDATE email_webhook_events SET organization_id=$1, delivery_id=$2, state='pending'
    WHERE id IN (SELECT id FROM email_webhook_events WHERE provider='resend' AND provider_message_id=$3
      AND state='unmatched' ORDER BY received_at, id LIMIT 100 FOR UPDATE SKIP LOCKED)
    RETURNING id, event_type`, [organizationId, deliveryId, messageId]);
  for (const event of events.rows) {
    await db.query(`INSERT INTO outbox_events (organization_id, email_webhook_event_id, kind, payload)
      VALUES ($1::uuid,$2::uuid,'email.provider_event_received',jsonb_build_object('eventId',$2::uuid::text,'eventType',$3::text))
      ON CONFLICT (organization_id, email_webhook_event_id, kind) DO NOTHING`, [organizationId, event.id, event.event_type]);
  }
}

export function createWebhookRepository(pool: Pool, config: IntegrationEnvironment) {
  return {
    async process(job: { name: string; id?: string; data: unknown }) {
      const payload = parseOutboxJob(job);
      if (!payload) throw new Error("WEBHOOK_JOB_INVALID");
      await transaction(pool, async db => {
        const outbox = (await db.query(`SELECT kind, payload_version AS "payloadVersion", payload,
          email_webhook_event_id AS "emailWebhookEventId", state FROM outbox_events
          WHERE organization_id=$1 AND id=$2`, [payload.organizationId, payload.eventId])).rows[0];
        if (!outbox || outbox.kind !== "email.provider_event_received" || eventContractError(outbox)) throw new Error("WEBHOOK_EVENT_INVALID");
        if (outbox.state === "completed" || outbox.state === "failed") return;
        await db.query(`SELECT id FROM organizations WHERE id=$1 FOR UPDATE`, [payload.organizationId]);
        // Delivery lock serializes callback order and protects against concurrent duplicate processing.
        const source = (await db.query(`SELECT delivery_id FROM email_webhook_events
          WHERE organization_id=$1 AND id=$2`, [payload.organizationId, outbox.emailWebhookEventId])).rows[0];
        if (!source?.delivery_id) throw new Error("WEBHOOK_SOURCE_INVALID");
        const delivery = (await db.query(`SELECT id, state, provider, provider_message_id, last_provider_event_at
          FROM email_deliveries WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
        [payload.organizationId, source.delivery_id])).rows[0];
        const event = (await db.query(`SELECT id, state, event_type, provider_message_id, provider_created_at
          FROM email_webhook_events WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
        [payload.organizationId, outbox.emailWebhookEventId])).rows[0];
        if (!event || !delivery || delivery.provider !== "resend" ||
            delivery.provider_message_id !== event.provider_message_id) throw new Error("WEBHOOK_SCOPE_INVALID");
        if (event.state === "pending") {
          const later = !delivery.last_provider_event_at || event.provider_created_at > delivery.last_provider_event_at;
          const equalBounce = delivery.last_provider_event_at &&
            event.provider_created_at.getTime() === delivery.last_provider_event_at.getTime() && event.event_type === "email.bounced";
          if ((later || equalBounce) && delivery.state !== "bounced" &&
              ["submitted", "delivered", "unknown"].includes(delivery.state)) {
            const bounced = event.event_type === "email.bounced";
            await db.query(`UPDATE email_deliveries SET state=$3,
              submitted_at=COALESCE(submitted_at,clock_timestamp()),
              delivered_at=CASE WHEN $4 THEN delivered_at ELSE $5 END,
              bounced_at=CASE WHEN $4 THEN $5 ELSE NULL END,
              last_provider_event_at=$5, terminal_at=COALESCE(terminal_at,clock_timestamp()),
              error_code=NULL, updated_at=clock_timestamp()
              WHERE organization_id=$1 AND id=$2`,
            [payload.organizationId, delivery.id, bounced ? "bounced" : "delivered", bounced, event.provider_created_at]);
          }
          await db.query(`UPDATE email_webhook_events SET state='processed', processed_at=clock_timestamp()
            WHERE organization_id=$1 AND id=$2`, [payload.organizationId, event.id]);
        }
        await db.query(`UPDATE outbox_events SET state='completed', completed_at=clock_timestamp(),
          lease_token=NULL, lease_until=NULL, error_code=NULL WHERE organization_id=$1 AND id=$2
          AND state NOT IN ('completed','failed')`, [payload.organizationId, payload.eventId]);
      });
    },
    async reconcile() {
      await transaction(pool, async db => {
        const matches = await db.query<{ organization_id: string; id: string; provider_message_id: string }>(`
          SELECT d.organization_id, d.id, d.provider_message_id FROM email_deliveries d
          WHERE d.provider='resend' AND d.provider_message_id IS NOT NULL AND d.state<>'compacted'
          AND EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.provider_message_id=d.provider_message_id AND e.state='unmatched')
          ORDER BY d.id LIMIT 100 FOR UPDATE OF d SKIP LOCKED`);
        for (const row of matches.rows) await correlateWebhookEvents(db, row.organization_id, row.id, row.provider_message_id);
        await db.query(`UPDATE email_webhook_events SET state='orphaned', error_code='delivery_unmatched'
          WHERE id IN (SELECT id FROM email_webhook_events WHERE state='unmatched'
            AND received_at < clock_timestamp() - interval '7 days' ORDER BY received_at, id
            LIMIT 100 FOR UPDATE SKIP LOCKED)`);
      });
    },
    async retain() {
      const detailDays = config.WEBHOOK_DETAIL_RETENTION_DAYS;
      const deliveryDays = config.EMAIL_DELIVERY_RETENTION_DAYS;
      await transaction(pool, async db => {
        await db.query(`UPDATE email_webhook_events SET state='compacted', compacted_at=clock_timestamp(),
          event_type=NULL, provider_message_id=NULL, provider_created_at=NULL,
          processed_at=NULL, delivery_id=NULL, error_code=NULL
          WHERE id IN (SELECT e.id FROM email_webhook_events e WHERE e.state IN ('processed','ignored','orphaned')
            AND e.received_at < clock_timestamp() - $1::integer * interval '1 day'
            AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.email_webhook_event_id=e.id
              AND o.state NOT IN ('completed','failed'))
            ORDER BY e.received_at, e.id LIMIT 100 FOR UPDATE OF e SKIP LOCKED)`, [detailDays]);
        await db.query(`UPDATE email_deliveries SET state='compacted', compacted_at=clock_timestamp(),
          provider_message_id=NULL, submitted_at=NULL, delivered_at=NULL, bounced_at=NULL,
          last_provider_event_at=NULL, error_code=NULL
          WHERE id IN (SELECT d.id FROM email_deliveries d WHERE d.state IN ('delivered','bounced','failed','unknown','cancelled')
            AND d.terminal_at < clock_timestamp() - $1::integer * interval '1 day'
            AND NOT EXISTS (SELECT 1 FROM invitation_delivery_secrets s WHERE s.delivery_id=d.id)
            AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.email_delivery_id=d.id
              AND o.state NOT IN ('completed','failed'))
            AND NOT EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.delivery_id=d.id
              AND e.state IN ('pending','unmatched'))
            ORDER BY d.terminal_at, d.id LIMIT 100 FOR UPDATE OF d SKIP LOCKED)`, [deliveryDays]);
      });
    },
  };
}
