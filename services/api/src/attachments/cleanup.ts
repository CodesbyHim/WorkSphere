import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { eventContractError, parseOutboxJob } from "../outbox/contract.js";
import type { ObjectStorage } from "./storage.js";

const delays = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000];
async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
  catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}
function expectedKey(organizationId: string, attachmentId: string) {
  return `attachments/${organizationId}/${attachmentId}`;
}
export function createAttachmentCleanup(pool: Pool, storage: ObjectStorage, maxAttempts = 8) {
  let orphanCursor: string | undefined;
  return {
    async process(job: { name: string; id?: string; data: unknown }) {
      const payload = parseOutboxJob(job);
      if (!payload) throw new Error("ATTACHMENT_JOB_INVALID");
      const claim = await transaction(pool, async db => {
        const event = (await db.query(`SELECT id,kind,payload_version AS "payloadVersion",payload,
          attachment_id AS "attachmentId",state,attempts,lease_until,next_attempt_at FROM outbox_events
          WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [payload.organizationId, payload.eventId])).rows[0];
        if (!event || event.kind !== "attachment.delete_requested" || eventContractError(event))
          throw new Error("ATTACHMENT_EVENT_INVALID");
        if (["completed", "failed"].includes(event.state) || (event.state === "leased" && event.lease_until > new Date()) ||
            (event.state === "pending" && event.next_attempt_at > new Date())) return;
        const row = (await db.query(`SELECT id,object_key,state FROM task_attachments
          WHERE organization_id=$1 AND id=$2 FOR UPDATE`, [payload.organizationId, event.attachmentId])).rows[0];
        if (!row || row.object_key !== expectedKey(payload.organizationId, event.attachmentId))
          throw new Error("ATTACHMENT_SCOPE_INVALID");
        if (row.state === "deleted") {
          await db.query(`UPDATE outbox_events SET state='completed',completed_at=clock_timestamp(),
            lease_token=NULL,lease_until=NULL,error_code=NULL WHERE id=$1`, [event.id]);
          return;
        }
        if (row.state !== "deleting") throw new Error("ATTACHMENT_STATE_INVALID");
        if (event.attempts >= maxAttempts) {
          await db.query(`UPDATE outbox_events SET state='failed',completed_at=clock_timestamp(),
            lease_token=NULL,lease_until=NULL,error_code='STORAGE_RETRY_EXHAUSTED' WHERE id=$1`, [event.id]);
          return;
        }
        const token = randomUUID();
        await db.query(`UPDATE outbox_events SET state='leased',attempts=attempts+1,
          lease_token=$2,lease_until=clock_timestamp()+interval '30 seconds',error_code=NULL
          WHERE id=$1`, [event.id, token]);
        return { token, key: row.object_key, attachmentId: row.id, attempt: event.attempts + 1 };
      });
      if (!claim) return;
      try { await storage.delete(claim.key); }
      catch {
        await transaction(pool, async db => {
          const row = (await db.query(`SELECT lease_until,attempts FROM outbox_events WHERE organization_id=$1 AND id=$2
            AND state='leased' AND lease_token=$3 FOR UPDATE`, [payload.organizationId,payload.eventId,claim.token])).rows[0];
          if (!row || row.lease_until <= new Date()) return;
          const exhausted = row.attempts >= maxAttempts;
          await db.query(`UPDATE outbox_events SET state=$4,lease_token=NULL,lease_until=NULL,
            completed_at=CASE WHEN $4='failed' THEN clock_timestamp() ELSE NULL END,
            next_attempt_at=clock_timestamp()+$5::integer*interval '1 millisecond',
            error_code=CASE WHEN $4='failed' THEN 'STORAGE_RETRY_EXHAUSTED' ELSE NULL END
            WHERE organization_id=$1 AND id=$2 AND lease_token=$3`, [payload.organizationId,payload.eventId,claim.token,
            exhausted ? "failed" : "pending", delays[Math.min(row.attempts - 1, delays.length - 1)]]);
        });
        return;
      }
      await transaction(pool, async db => {
        const event = (await db.query(`SELECT lease_until,attachment_id FROM outbox_events WHERE organization_id=$1 AND id=$2
          AND state='leased' AND lease_token=$3 FOR UPDATE`, [payload.organizationId,payload.eventId,claim.token])).rows[0];
        if (!event || event.lease_until <= new Date() || event.attachment_id !== claim.attachmentId) return;
        const row = (await db.query(`SELECT state,object_key FROM task_attachments WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
          [payload.organizationId,claim.attachmentId])).rows[0];
        if (!row || row.object_key !== claim.key || row.state !== "deleting") throw new Error("ATTACHMENT_SCOPE_INVALID");
        await db.query(`UPDATE task_attachments SET state='deleted',deleted_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE organization_id=$1 AND id=$2`, [payload.organizationId,claim.attachmentId]);
        await db.query(`UPDATE outbox_events SET state='completed',completed_at=clock_timestamp(),
          lease_token=NULL,lease_until=NULL,error_code=NULL WHERE organization_id=$1 AND id=$2`, [payload.organizationId,payload.eventId]);
      });
    },
    async reconcile() {
      await transaction(pool, async db => {
        const expired = await db.query<{ organization_id: string; id: string }>(`
          UPDATE task_attachments SET state='deleting',updated_at=clock_timestamp()
          WHERE id IN (SELECT id FROM task_attachments WHERE state='pending' AND expires_at<=clock_timestamp()
            ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)
          RETURNING organization_id,id`);
        for (const row of expired.rows) await db.query(`INSERT INTO outbox_events (organization_id,attachment_id,kind,payload)
          VALUES ($1::uuid,$2::uuid,'attachment.delete_requested',jsonb_build_object('attachmentId',$2::uuid::text))
          ON CONFLICT (organization_id,attachment_id,kind) DO NOTHING`, [row.organization_id,row.id]);
        const missing = await db.query<{ organization_id: string; id: string }>(`
          SELECT a.organization_id,a.id FROM task_attachments a WHERE a.state='deleting'
          AND NOT EXISTS (SELECT 1 FROM outbox_events o WHERE o.organization_id=a.organization_id AND o.attachment_id=a.id)
          ORDER BY a.id LIMIT 100 FOR UPDATE OF a SKIP LOCKED`);
        for (const row of missing.rows) await db.query(`INSERT INTO outbox_events (organization_id,attachment_id,kind,payload)
          VALUES ($1::uuid,$2::uuid,'attachment.delete_requested',jsonb_build_object('attachmentId',$2::uuid::text))
          ON CONFLICT (organization_id,attachment_id,kind) DO NOTHING`, [row.organization_id,row.id]);
      });
    },
    async sweepOrphans() {
      const page = await storage.list("attachments/", orphanCursor);
      orphanCursor = page.nextCursor;
      for (const object of page.objects) {
        const match = /^attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(object.key);
        if (!match || !object.lastModified || object.lastModified.getTime() > Date.now() - 3_600_000) continue;
        const row = await pool.query(`SELECT EXISTS(SELECT 1 FROM organizations WHERE id=$1) AS organization_exists,
          EXISTS(SELECT 1 FROM task_attachments WHERE object_key=$2) AS attachment_exists`, [match[1],object.key]);
        if (row.rows[0]?.organization_exists && !row.rows[0]?.attachment_exists) await storage.delete(object.key);
      }
    },
  };
}
