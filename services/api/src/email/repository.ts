import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { decryptInvitationToken, encryptInvitationToken, type EncryptedToken, type SecretScope } from "./secrets.js";
import type { EmailOutcome, EmailProvider } from "./provider.js";
import { invitationTemplate } from "./template.js";
import { parseOutboxJob, eventContractError, type OutboxJobPayload } from "../outbox/contract.js";
import { isInvitableRole } from "../organizations/invitation-contract.js";
import { correlateWebhookEvents } from "./webhooks.js";

export const emailRetryDelays = [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000] as const;
type Delivery = SecretScope & EncryptedToken & {
  id: string; state: string; attempts: number; nextAttemptAt: Date; leaseUntil: Date | null;
  createdAt: Date; expiresAt: Date; invitationState: string; verificationMode: string;
  organization: string; archivedAt: Date | null; inviter: string; role: string;
  sponsorRole: string; removedAt: Date | null; disabledAt: Date | null;
  recipient: string; provider: string; idempotencyKey: string; templateVersion: number;
};

async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try { await db.query("BEGIN"); const result = await work(db); await db.query("COMMIT"); return result; }
  catch (error) { await db.query("ROLLBACK"); throw error; }
  finally { db.release(); }
}

export function createEmailRepository(pool: Pool, config: IntegrationEnvironment, provider: EmailProvider) {
  async function completeEvent(db: PoolClient, job: OutboxJobPayload) {
    await db.query(`UPDATE outbox_events SET state='completed', completed_at=clock_timestamp(),
      lease_token=NULL, lease_until=NULL, error_code=NULL WHERE organization_id=$1 AND id=$2
      AND state NOT IN ('completed','failed')`, [job.organizationId, job.eventId]);
  }
  async function terminal(db: PoolClient, row: Delivery, state: "cancelled" | "failed" | "unknown", code: string) {
    await db.query(`UPDATE email_deliveries SET state=$3, error_code=$4, terminal_at=clock_timestamp(),
      lease_token=NULL, lease_until=NULL, updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2`,
    [row.organizationId, row.id, state, code]);
    if (state !== "unknown") await db.query(`DELETE FROM invitation_delivery_secrets WHERE organization_id=$1 AND delivery_id=$2`, [row.organizationId, row.id]);
  }

  async function claim(job: OutboxJobPayload) {
    return transaction(pool, async db => {
      const event = (await db.query(`SELECT kind, payload_version AS "payloadVersion", payload,
        email_delivery_id AS "emailDeliveryId", state FROM outbox_events WHERE organization_id=$1 AND id=$2`,
      [job.organizationId, job.eventId])).rows[0];
      if (!event || event.kind !== "email.delivery_requested" || eventContractError(event)) throw new Error("EMAIL_EVENT_INVALID");
      if (["completed", "failed"].includes(event.state)) return;
      // Match invitation administration's lock order: organization, sponsor account, invitation, delivery.
      await db.query(`SELECT id FROM organizations WHERE id=$1 FOR UPDATE`, [job.organizationId]);
      await db.query(`SELECT u.id FROM users u JOIN memberships m ON m.user_id=u.id
        JOIN invitations i ON i.inviter_id=m.id JOIN email_deliveries d ON d.invitation_id=i.id
        WHERE d.organization_id=$1 AND d.id=$2 FOR SHARE OF u`, [job.organizationId, event.emailDeliveryId]);
      await db.query(`SELECT i.id FROM invitations i JOIN email_deliveries d ON d.invitation_id=i.id
        WHERE d.organization_id=$1 AND d.id=$2 FOR UPDATE OF i`, [job.organizationId, event.emailDeliveryId]);
      const row = (await db.query<Delivery>(`SELECT d.id, d.id AS "deliveryId", d.organization_id AS "organizationId",
        d.invitation_id AS "invitationId", d.state, d.attempts, d.next_attempt_at AS "nextAttemptAt",
        d.lease_until AS "leaseUntil", d.created_at AS "createdAt", d.provider, d.idempotency_key AS "idempotencyKey",
        d.template_version AS "templateVersion", i.expires_at AS "expiresAt", i.state AS "invitationState",
        i.verification_mode AS "verificationMode", i.normalized_email AS recipient, i.offered_role AS role,
        o.name AS organization, o.archived_at AS "archivedAt", u.display_name AS inviter,
        m.role AS "sponsorRole", m.removed_at AS "removedAt", u.disabled_at AS "disabledAt",
        s.ciphertext, s.nonce, s.key_version AS "keyVersion"
        FROM email_deliveries d JOIN invitations i ON i.id=d.invitation_id AND i.organization_id=d.organization_id
        JOIN organizations o ON o.id=d.organization_id JOIN memberships m ON m.id=i.inviter_id
        JOIN users u ON u.id=m.user_id LEFT JOIN invitation_delivery_secrets s ON s.delivery_id=d.id
        WHERE d.organization_id=$1 AND d.id=$2 FOR UPDATE OF d`, [job.organizationId, event.emailDeliveryId])).rows[0];
      if (!row) throw new Error("EMAIL_DELIVERY_MISSING");
      const now: Date = (await db.query("SELECT clock_timestamp() AS now")).rows[0].now;
      if (!["pending", "sending"].includes(row.state)) { await completeEvent(db, job); return; }
      if (row.invitationState !== "pending" || row.expiresAt <= now || row.archivedAt || row.sponsorRole !== "owner" ||
          row.removedAt || row.disabledAt || !isInvitableRole(row.role) || row.verificationMode !== "email") {
        await terminal(db, row, "cancelled", "invitation_unavailable"); await completeEvent(db, job); return;
      }
      if (row.state === "sending") {
        if (row.leaseUntil && row.leaseUntil > now) return;
        // A crashed worker may have submitted. Preserve uncertainty, including for SMTP.
        await terminal(db, row, "unknown", "worker_interrupted"); await completeEvent(db, job); return;
      }
      if (row.nextAttemptAt > now) return;
      const deadline = Math.min(row.expiresAt.getTime(), row.createdAt.getTime() + config.EMAIL_RETRY_DEADLINE_HOURS * 3_600_000);
      if (row.attempts >= config.EMAIL_RETRY_MAX_ATTEMPTS || now.getTime() + config.EMAIL_API_TIMEOUT_MS >= deadline) {
        await terminal(db, row, "failed", "retry_exhausted"); await completeEvent(db, job); return;
      }
      if (row.provider !== config.EMAIL_PROVIDER) {
        await terminal(db, row, "failed", "provider_configuration_changed"); await completeEvent(db, job); return;
      }
      let token: string;
      try { token = decryptInvitationToken(config, row, row); }
      catch { await terminal(db, row, "failed", "secret_unavailable"); await completeEvent(db, job); return; }
      const message = { ...invitationTemplate({ origin: config.FRONTEND_ORIGIN!, token,
        organization: row.organization, inviter: row.inviter, role: row.role, version: row.templateVersion }),
      from: config.EMAIL_FROM!, to: row.recipient, idempotencyKey: row.idempotencyKey };
      const leaseToken = randomUUID();
      await db.query(`UPDATE email_deliveries SET state='sending', attempts=attempts+1, lease_token=$3,
        lease_until=clock_timestamp()+$4::integer*interval '1 millisecond', updated_at=clock_timestamp()
        WHERE organization_id=$1 AND id=$2`, [row.organizationId, row.id, leaseToken, config.EMAIL_API_TIMEOUT_MS + 30_000]);
      return { row, leaseToken, message, deadline };
    });
  }

  return {
    async process(job: { name: string; id?: string; data: unknown }) {
      const payload = parseOutboxJob(job);
      if (!payload) throw new Error("EMAIL_JOB_INVALID");
      const claimed = await claim(payload);
      if (!claimed) return;
      // No transaction or row lock is held while talking to a provider.
      const outcome: EmailOutcome = await provider.send(claimed.message).catch(() => ({ state: "unknown", code: "provider_outcome_unknown" }));
      await transaction(pool, async db => {
        const { row, leaseToken, deadline } = claimed;
        const locked = await db.query(`SELECT id FROM email_deliveries WHERE organization_id=$1 AND id=$2
          AND state='sending' AND lease_token=$3 FOR UPDATE`, [row.organizationId, row.id, leaseToken]);
        if (!locked.rowCount) return;
        const now: Date = (await db.query("SELECT clock_timestamp() AS now")).rows[0].now;
        // Check the lease after acquiring its lock. A stale owner cannot finish a newer attempt.
        const valid = await db.query(`SELECT id FROM email_deliveries WHERE id=$1 AND lease_until>clock_timestamp()`, [row.id]);
        if (!valid.rowCount) return;
        if (outcome.state === "submitted") {
          await db.query(`UPDATE email_deliveries SET state='submitted', provider_message_id=$3,
            submitted_at=clock_timestamp(), lease_token=NULL, lease_until=NULL, error_code=NULL, updated_at=clock_timestamp()
            WHERE organization_id=$1 AND id=$2`, [row.organizationId, row.id, outcome.messageId]);
          if (row.provider === "resend") await correlateWebhookEvents(db, row.organizationId, row.id, outcome.messageId);
          await db.query(`DELETE FROM invitation_delivery_secrets WHERE organization_id=$1 AND delivery_id=$2`, [row.organizationId, row.id]);
          await completeEvent(db, payload);
        } else if (outcome.state === "retry") {
          const delay = Math.max(emailRetryDelays[row.attempts] ?? Infinity, outcome.retryAfterMs ?? 0);
          if (row.attempts + 1 >= config.EMAIL_RETRY_MAX_ATTEMPTS || now.getTime() + delay + config.EMAIL_API_TIMEOUT_MS >= deadline) {
            await terminal(db, row, "failed", "retry_exhausted"); await completeEvent(db, payload); return;
          }
          await db.query(`UPDATE email_deliveries SET state='pending', next_attempt_at=$3, error_code=$4,
            lease_token=NULL, lease_until=NULL, updated_at=clock_timestamp() WHERE organization_id=$1 AND id=$2`,
          [row.organizationId, row.id, new Date(now.getTime() + delay), outcome.code]);
          await db.query(`UPDATE outbox_events SET state='pending', next_attempt_at=$3,
            lease_token=NULL, lease_until=NULL WHERE organization_id=$1 AND id=$2 AND state NOT IN ('completed','failed')`,
          [payload.organizationId, payload.eventId, new Date(now.getTime() + delay)]);
        } else {
          await terminal(db, row, outcome.state, outcome.code); await completeEvent(db, payload);
        }
      });
    },
    async sweep() {
      await transaction(pool, async db => {
        // Recovery must not depend on another queue delivery: the dispatcher itself may be exhausted.
        await db.query(`UPDATE email_deliveries SET state='unknown', error_code='worker_interrupted',
          terminal_at=clock_timestamp(), lease_token=NULL, lease_until=NULL, updated_at=clock_timestamp()
          WHERE state='sending' AND lease_until<=clock_timestamp()`);
        await db.query(`UPDATE email_deliveries d SET state='failed', error_code='dispatch_failed',
          terminal_at=clock_timestamp(), updated_at=clock_timestamp() WHERE d.state='pending' AND EXISTS (
            SELECT 1 FROM outbox_events e WHERE e.organization_id=d.organization_id AND e.email_delivery_id=d.id AND e.state='failed')`);
        await db.query(`UPDATE outbox_events e SET state='completed', completed_at=clock_timestamp(),
          lease_token=NULL, lease_until=NULL, error_code=NULL FROM email_deliveries d
          WHERE e.organization_id=d.organization_id AND e.email_delivery_id=d.id
          AND d.state NOT IN ('pending','sending') AND e.state NOT IN ('completed','failed')`);
        await db.query(`DELETE FROM invitation_delivery_secrets s USING email_deliveries d
          WHERE s.delivery_id=d.id AND d.state IN ('submitted','delivered','bounced','failed','cancelled')`);
      });
      // Physical deletion also covers unknown ciphertext and sponsor changes outside invitation administration.
      await pool.query(`DELETE FROM invitation_delivery_secrets s USING invitations i, memberships m, users u, organizations o
        WHERE s.invitation_id=i.id AND i.inviter_id=m.id AND m.user_id=u.id AND o.id=i.organization_id
        AND (s.expires_at<=clock_timestamp() OR i.state<>'pending' OR m.role<>'owner' OR m.removed_at IS NOT NULL
          OR u.disabled_at IS NOT NULL OR o.archived_at IS NOT NULL)`);
    },
    async rotateSecrets(batchSize = 100) {
      return transaction(pool, async db => {
        const rows = (await db.query<SecretScope & EncryptedToken>(`SELECT organization_id AS "organizationId",
          invitation_id AS "invitationId", delivery_id AS "deliveryId", ciphertext, nonce, key_version AS "keyVersion"
          FROM invitation_delivery_secrets WHERE key_version<>$1 AND expires_at>clock_timestamp()
          ORDER BY delivery_id LIMIT $2 FOR UPDATE SKIP LOCKED`, [config.INVITATION_TOKEN_ENCRYPTION_KEY_VERSION, batchSize])).rows;
        for (const row of rows) {
          const encrypted = encryptInvitationToken(config, row, decryptInvitationToken(config, row, row));
          await db.query(`UPDATE invitation_delivery_secrets SET ciphertext=$3, nonce=$4, key_version=$5
            WHERE organization_id=$1 AND delivery_id=$2`, [row.organizationId, row.deliveryId, encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion]);
        }
        return rows.length;
      });
    },
  };
}
