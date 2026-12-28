import type { Pool } from "pg";
import type { IntegrationEnvironment } from "../config/integrations.js";

export async function sweepIdentityMail(pool: Pool, config: IntegrationEnvironment) {
  await pool.query(`WITH due AS MATERIALIZED (
    SELECT c.id FROM identity_challenges c WHERE c.expires_at<=clock_timestamp()
      AND c.consumed_at IS NULL AND c.invalidated_at IS NULL ORDER BY c.expires_at,c.id LIMIT 100 FOR UPDATE SKIP LOCKED
  ) UPDATE identity_challenges c SET invalidated_at=GREATEST(c.issued_at,clock_timestamp()), token_digest=NULL,
    recipient_ciphertext=NULL,recipient_nonce=NULL,encryption_key_version=NULL FROM due WHERE c.id=due.id`);
  await pool.query(`WITH due AS MATERIALIZED (
    SELECT r.id FROM identity_email_requests r WHERE r.status='pending' AND
      (r.expires_at<=clock_timestamp() OR EXISTS (SELECT 1 FROM outbox_events o WHERE o.identity_intake_id=r.id AND o.state='failed'))
    ORDER BY r.expires_at,r.id LIMIT 100 FOR UPDATE SKIP LOCKED
  ), instant AS MATERIALIZED (SELECT date_trunc('milliseconds',clock_timestamp()) AS now)
  UPDATE identity_email_requests r SET status=CASE WHEN r.expires_at<=instant.now THEN 'expired' ELSE 'suppressed' END,
    resolved_at=instant.now,recipient_ciphertext=NULL,recipient_nonce=NULL,encryption_key_version=NULL,
    recipient_fingerprint=NULL,fingerprint_key_version=NULL,user_id=NULL,credential_version=NULL FROM due,instant WHERE r.id=due.id`);
  await pool.query(`WITH due AS MATERIALIZED (
    SELECT d.id FROM email_deliveries d WHERE d.scope='identity' AND (
      (d.state='sending' AND d.lease_until<=clock_timestamp()) OR
      (d.state='pending' AND (d.send_deadline<=clock_timestamp()
        OR EXISTS (SELECT 1 FROM outbox_events e WHERE e.identity_delivery_id=d.id AND e.state='failed')
        OR EXISTS (SELECT 1 FROM identity_challenges c WHERE c.id=d.challenge_id
          AND (c.consumed_at IS NOT NULL OR c.invalidated_at IS NOT NULL OR c.expires_at<=clock_timestamp())))))
    ORDER BY d.send_deadline,d.id LIMIT 100 FOR UPDATE SKIP LOCKED
  ) UPDATE email_deliveries d SET state=CASE WHEN d.state='sending' THEN 'unknown' ELSE 'failed' END,
    error_code=CASE WHEN d.state='sending' THEN 'worker_interrupted' ELSE 'identity_delivery_unavailable' END,
    terminal_at=clock_timestamp(),updated_at=clock_timestamp(),lease_token=NULL,lease_until=NULL FROM due WHERE d.id=due.id`);
  await pool.query(`DELETE FROM identity_delivery_secrets s WHERE s.delivery_id IN (
    SELECT k.delivery_id FROM identity_delivery_secrets k JOIN email_deliveries d ON d.id=k.delivery_id
    WHERE d.state NOT IN ('pending','sending') ORDER BY k.delivery_id LIMIT 100 FOR UPDATE OF k SKIP LOCKED)`);
  await pool.query(`WITH done AS MATERIALIZED (
    SELECT e.id FROM outbox_events e WHERE e.scope='identity' AND e.state NOT IN ('completed','failed') AND
      (EXISTS (SELECT 1 FROM identity_email_requests r WHERE r.id=e.identity_intake_id AND r.status<>'pending')
      OR EXISTS (SELECT 1 FROM email_deliveries d WHERE d.id=e.identity_delivery_id AND d.state NOT IN ('pending','sending')))
    ORDER BY e.created_at,e.id LIMIT 100 FOR UPDATE SKIP LOCKED
  ) UPDATE outbox_events e SET state='completed',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL,error_code=NULL
    FROM done WHERE e.id=done.id`);
  await pool.query(`WITH old AS MATERIALIZED (
    SELECT c.id FROM identity_challenges c WHERE c.recipient_fingerprint IS NOT NULL AND
      (c.consumed_at IS NOT NULL OR c.invalidated_at IS NOT NULL) AND c.issued_at<=clock_timestamp()-interval '24 hours'
    ORDER BY c.issued_at,c.id LIMIT 100 FOR UPDATE SKIP LOCKED
  ) UPDATE identity_challenges c SET fingerprint_key_version=NULL,recipient_fingerprint=NULL FROM old WHERE c.id=old.id`);
  await pool.query(`WITH old AS MATERIALIZED (
    SELECT d.id FROM email_deliveries d WHERE d.scope='identity' AND d.state IN ('submitted','delivered','bounced','failed','unknown','cancelled')
      AND COALESCE(d.terminal_at,d.submitted_at)<clock_timestamp()-$1::integer*interval '1 day'
      AND NOT EXISTS (SELECT 1 FROM identity_delivery_secrets s WHERE s.delivery_id=d.id)
      AND NOT EXISTS (SELECT 1 FROM outbox_events e WHERE e.identity_delivery_id=d.id AND e.state NOT IN ('completed','failed'))
      AND NOT EXISTS (SELECT 1 FROM email_webhook_events w WHERE w.state IN ('pending','unmatched')
        AND (w.delivery_id=d.id OR w.provider_message_id=d.provider_message_id))
    ORDER BY COALESCE(d.terminal_at,d.submitted_at),d.id LIMIT 100 FOR UPDATE OF d SKIP LOCKED
  ) UPDATE email_deliveries d SET state='compacted',compacted_at=clock_timestamp(),terminal_at=COALESCE(d.terminal_at,d.submitted_at),
    provider_message_id=NULL,submitted_at=NULL,delivered_at=NULL,bounced_at=NULL,last_provider_event_at=NULL,error_code=NULL,
    notice_fingerprint=NULL,notice_fingerprint_version=NULL FROM old WHERE d.id=old.id`, [config.EMAIL_DELIVERY_RETENTION_DAYS]);
  await pool.query("SELECT retire_identity_email_work()");
}
