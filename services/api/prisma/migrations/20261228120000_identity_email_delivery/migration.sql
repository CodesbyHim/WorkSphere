BEGIN;

ALTER TABLE identity_challenges ADD CONSTRAINT identity_challenges_id_purpose_key UNIQUE (id, purpose);
INSERT INTO identity_challenge_recipients (fingerprint_key_version, recipient_fingerprint)
SELECT DISTINCT fingerprint_key_version, recipient_fingerprint FROM identity_email_requests WHERE status='pending'
ON CONFLICT DO NOTHING;
ALTER TABLE identity_email_requests ADD CONSTRAINT identity_email_requests_recipient_fkey
  FOREIGN KEY (fingerprint_key_version, recipient_fingerprint)
  REFERENCES identity_challenge_recipients(fingerprint_key_version, recipient_fingerprint)
  MATCH FULL ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE email_deliveries
  ALTER COLUMN organization_id DROP NOT NULL,
  ALTER COLUMN invitation_id DROP NOT NULL,
  ADD COLUMN scope text NOT NULL DEFAULT 'tenant',
  ADD COLUMN challenge_id uuid UNIQUE,
  ADD COLUMN mutation_audit_id uuid UNIQUE REFERENCES audit_events(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN notice_user_id uuid REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN notice_fingerprint bytea,
  ADD COLUMN notice_fingerprint_version text,
  ADD COLUMN identity_sender text,
  ADD COLUMN identity_origin text,
  ADD COLUMN send_deadline timestamptz(3),
  ADD CONSTRAINT email_deliveries_scope_id_key UNIQUE (scope, id),
  ADD CONSTRAINT email_deliveries_id_challenge_kind_key UNIQUE (id, challenge_id, kind),
  ADD CONSTRAINT email_deliveries_challenge_fkey FOREIGN KEY (challenge_id, kind)
    REFERENCES identity_challenges(id, purpose) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE email_deliveries DROP CONSTRAINT email_deliveries_kind;
ALTER TABLE email_deliveries ADD CONSTRAINT email_deliveries_scope CHECK (
  (scope = 'tenant' AND kind = 'invitation' AND organization_id IS NOT NULL AND invitation_id IS NOT NULL
    AND num_nonnulls(challenge_id, mutation_audit_id, notice_user_id, notice_fingerprint,
      notice_fingerprint_version, identity_sender, identity_origin, send_deadline) = 0)
  OR (scope = 'identity' AND organization_id IS NULL AND invitation_id IS NULL AND attempts <= 4
    AND identity_sender IS NOT NULL AND identity_origin IS NOT NULL AND send_deadline IS NOT NULL
    AND send_deadline > created_at AND (
      (kind IN ('registration','password_reset','verify_existing_email') AND challenge_id IS NOT NULL
        AND num_nonnulls(mutation_audit_id, notice_user_id, notice_fingerprint, notice_fingerprint_version) = 0)
      OR (kind IN ('password_reset_notice','password_change_notice') AND challenge_id IS NULL
        AND mutation_audit_id IS NOT NULL AND notice_user_id IS NOT NULL AND
        ((state = 'compacted' AND num_nonnulls(notice_fingerprint, notice_fingerprint_version) = 0)
          OR (state <> 'compacted' AND notice_fingerprint IS NOT NULL AND octet_length(notice_fingerprint) = 32
            AND notice_fingerprint_version IS NOT NULL AND notice_fingerprint_version ~ '^[A-Za-z0-9._-]{1,64}$')))
  ))
);

CREATE FUNCTION guard_identity_email_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE deadline timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.scope, OLD.challenge_id, OLD.mutation_audit_id, OLD.notice_user_id, OLD.identity_sender,
        OLD.identity_origin, OLD.send_deadline) IS DISTINCT FROM
       (NEW.scope, NEW.challenge_id, NEW.mutation_audit_id, NEW.notice_user_id, NEW.identity_sender,
        NEW.identity_origin, NEW.send_deadline) OR
       (OLD.scope = 'identity' AND
        ((OLD.id, OLD.kind, OLD.provider, OLD.idempotency_key, OLD.template_version, OLD.created_at) IS DISTINCT FROM
         (NEW.id, NEW.kind, NEW.provider, NEW.idempotency_key, NEW.template_version, NEW.created_at)
         OR NEW.attempts < OLD.attempts
         OR (OLD.state <> NEW.state AND NOT (
           (OLD.state='pending' AND NEW.state IN ('sending','failed','cancelled')) OR
           (OLD.state='sending' AND NEW.state IN ('pending','submitted','failed','unknown','cancelled')) OR
           (OLD.state IN ('submitted','delivered','unknown') AND NEW.state IN ('delivered','bounced')) OR
           (NEW.state='compacted' AND OLD.state IN ('submitted','delivered','bounced','failed','unknown','cancelled'))))
         OR (NEW.state <> 'compacted' AND (OLD.notice_fingerprint, OLD.notice_fingerprint_version)
           IS DISTINCT FROM (NEW.notice_fingerprint, NEW.notice_fingerprint_version)))) THEN
      RAISE EXCEPTION 'Delivery scope and source are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.scope = 'identity' THEN
    IF NEW.challenge_id IS NOT NULL THEN
      SELECT LEAST(issued_at + interval '15 minutes', expires_at) INTO deadline FROM identity_challenges
      WHERE id = NEW.challenge_id AND purpose = NEW.kind AND consumed_at IS NULL AND invalidated_at IS NULL;
    ELSE
      SELECT occurred_at + interval '24 hours' INTO deadline FROM audit_events
      WHERE id = NEW.mutation_audit_id AND organization_id IS NULL AND subject_type = 'user'
        AND subject_key = NEW.notice_user_id AND
        action = CASE NEW.kind WHEN 'password_reset_notice' THEN 'user.password_reset'
                              WHEN 'password_change_notice' THEN 'user.password_changed' END;
    END IF;
    IF deadline IS NULL OR NEW.send_deadline > deadline OR NEW.state <> 'pending' THEN
      RAISE EXCEPTION 'Invalid identity delivery source or deadline' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER email_deliveries_identity BEFORE INSERT OR UPDATE ON email_deliveries
  FOR EACH ROW EXECUTE FUNCTION guard_identity_email_delivery();

CREATE TABLE identity_delivery_secrets (
  delivery_id uuid PRIMARY KEY,
  challenge_id uuid NOT NULL,
  purpose text NOT NULL,
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) = 59),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  key_version text NOT NULL CHECK (key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  FOREIGN KEY (delivery_id, challenge_id, purpose) REFERENCES email_deliveries(id, challenge_id, kind)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

ALTER TABLE email_webhook_events
  ADD COLUMN scope text NOT NULL DEFAULT 'tenant',
  ADD CONSTRAINT email_webhook_events_scope_id_key UNIQUE (scope, id),
  ADD CONSTRAINT email_webhook_events_scope_delivery_fkey FOREIGN KEY (scope, delivery_id)
    REFERENCES email_deliveries(scope, id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE email_webhook_events DROP CONSTRAINT email_webhook_events_details;
ALTER TABLE email_webhook_events ADD CONSTRAINT email_webhook_events_details CHECK (
  (scope = 'tenant' OR (scope = 'identity' AND organization_id IS NULL)) AND (
    (state = 'compacted' AND delivery_id IS NULL AND event_type IS NULL AND provider_message_id IS NULL AND
      provider_created_at IS NULL AND processed_at IS NULL AND error_code IS NULL AND compacted_at IS NOT NULL)
    OR (state <> 'compacted' AND compacted_at IS NULL AND (
      (scope = 'tenant' AND (
        (organization_id IS NULL AND delivery_id IS NULL AND state IN ('unmatched','orphaned')) OR
        (organization_id IS NOT NULL AND ((delivery_id IS NULL AND state IN ('unmatched','orphaned','ignored')) OR
          (delivery_id IS NOT NULL AND state IN ('pending','processed','ignored'))))))
      OR (scope = 'identity' AND delivery_id IS NOT NULL AND state IN ('pending','processed','ignored')))))
);
CREATE OR REPLACE FUNCTION guard_webhook_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.provider, OLD.event_id_digest) IS DISTINCT FROM
     (NEW.id, NEW.provider, NEW.event_id_digest) OR
     (OLD.organization_id IS NOT NULL AND OLD.organization_id IS DISTINCT FROM NEW.organization_id) OR
     (OLD.delivery_id IS NOT NULL AND OLD.delivery_id IS DISTINCT FROM NEW.delivery_id AND
       NOT (NEW.state = 'compacted' AND NEW.delivery_id IS NULL)) OR
     ((OLD.organization_id IS DISTINCT FROM NEW.organization_id OR OLD.scope IS DISTINCT FROM NEW.scope) AND
       NOT (OLD.scope = 'tenant' AND OLD.organization_id IS NULL AND OLD.state = 'unmatched'
         AND NEW.state = 'pending' AND NEW.delivery_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'Webhook event identity and scope are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE outbox_events
  ALTER COLUMN organization_id DROP NOT NULL,
  ADD COLUMN scope text NOT NULL DEFAULT 'tenant',
  ADD COLUMN identity_intake_id uuid UNIQUE REFERENCES identity_email_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD COLUMN identity_delivery_id uuid UNIQUE,
  ADD COLUMN identity_webhook_id uuid UNIQUE,
  ADD CONSTRAINT outbox_events_identity_delivery_fkey FOREIGN KEY (scope, identity_delivery_id)
    REFERENCES email_deliveries(scope, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT outbox_events_identity_webhook_fkey FOREIGN KEY (scope, identity_webhook_id)
    REFERENCES email_webhook_events(scope, id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_source;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_source CHECK (
  (scope = 'tenant' AND organization_id IS NOT NULL
    AND num_nonnulls(identity_intake_id, identity_delivery_id, identity_webhook_id) = 0 AND (
  (activity_id IS NOT NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NULL AND attachment_id IS NULL
    AND kind NOT IN ('task.due_today', 'task.overdue', 'task_comment.created', 'email.delivery_requested',
      'email.provider_event_received', 'attachment.delete_requested', 'identity.email_intake', 'identity.email_delivery', 'identity.email_webhook')) OR
  (activity_id IS NULL AND reminder_occurrence_id IS NOT NULL AND comment_id IS NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NULL AND attachment_id IS NULL
    AND kind IN ('task.due_today', 'task.overdue')) OR
  (activity_id IS NULL AND reminder_occurrence_id IS NULL AND comment_id IS NOT NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NULL AND attachment_id IS NULL
    AND kind = 'task_comment.created') OR
  (activity_id IS NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND email_delivery_id IS NOT NULL AND email_webhook_event_id IS NULL AND attachment_id IS NULL
    AND kind = 'email.delivery_requested') OR
  (activity_id IS NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NOT NULL AND attachment_id IS NULL
    AND kind = 'email.provider_event_received') OR
  (activity_id IS NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NULL AND attachment_id IS NOT NULL
    AND kind = 'attachment.delete_requested')
  )) OR
  (scope = 'identity' AND organization_id IS NULL AND payload_version = 2
    AND num_nonnulls(activity_id, reminder_occurrence_id, comment_id, email_delivery_id, email_webhook_event_id, attachment_id) = 0
    AND num_nonnulls(identity_intake_id, identity_delivery_id, identity_webhook_id) = 1
    AND ((kind = 'identity.email_intake' AND identity_intake_id IS NOT NULL)
      OR (kind = 'identity.email_delivery' AND identity_delivery_id IS NOT NULL)
      OR (kind = 'identity.email_webhook' AND identity_webhook_id IS NOT NULL)))
);
CREATE OR REPLACE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE recovering boolean;
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.reminder_occurrence_id, OLD.comment_id,
      OLD.email_delivery_id, OLD.email_webhook_event_id, OLD.attachment_id, OLD.kind, OLD.payload_version,
      OLD.payload, OLD.created_at, OLD.scope, OLD.identity_intake_id, OLD.identity_delivery_id, OLD.identity_webhook_id) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.reminder_occurrence_id, NEW.comment_id,
      NEW.email_delivery_id, NEW.email_webhook_event_id, NEW.attachment_id, NEW.kind, NEW.payload_version,
      NEW.payload, NEW.created_at, NEW.scope, NEW.identity_intake_id, NEW.identity_delivery_id, NEW.identity_webhook_id) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE='23514';
  END IF;
  recovering := COALESCE(OLD.scope='tenant' AND OLD.state='failed' AND NEW.state='pending' AND OLD.recovery_count<2
    AND NEW.recovery_count=OLD.recovery_count+1
    AND NEW.prior_attempts_total=OLD.prior_attempts_total+OLD.attempts
    AND NEW.attempts=0 AND NEW.completed_at IS NULL AND NEW.error_code IS NULL
    AND NEW.lease_token IS NULL AND NEW.lease_until IS NULL
    AND to_regrole('worksphere_recovery_operator') IS NOT NULL
    AND pg_has_role(current_user,to_regrole('worksphere_recovery_operator'),'member'),false);
  IF (NEW.recovery_count,NEW.prior_attempts_total) IS DISTINCT FROM
     (OLD.recovery_count,OLD.prior_attempts_total) AND NOT recovering THEN
    RAISE EXCEPTION 'Invalid outbox recovery counters' USING ERRCODE='23514';
  END IF;
  IF NEW.attempts<OLD.attempts AND NOT recovering THEN
    RAISE EXCEPTION 'Outbox attempts cannot decrease' USING ERRCODE='23514';
  END IF;
  IF OLD.state='failed' AND OLD IS DISTINCT FROM NEW AND NOT recovering THEN
    RAISE EXCEPTION 'Outbox failure is terminal' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION check_identity_outbox_payload() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected jsonb;
BEGIN
  IF NEW.identity_intake_id IS NOT NULL THEN
    SELECT jsonb_build_object('intakeId', id::text) INTO expected FROM identity_email_requests
      WHERE id = NEW.identity_intake_id AND status = 'pending';
  ELSIF NEW.identity_delivery_id IS NOT NULL THEN
    SELECT jsonb_build_object('deliveryId', id::text) INTO expected FROM email_deliveries
      WHERE id = NEW.identity_delivery_id AND scope = 'identity' AND state = 'pending';
  ELSIF NEW.identity_webhook_id IS NOT NULL THEN
    SELECT jsonb_build_object('eventId', id::text, 'eventType', event_type) INTO expected FROM email_webhook_events
      WHERE id = NEW.identity_webhook_id AND scope = 'identity' AND state = 'pending' AND event_type IS NOT NULL;
  END IF;
  IF expected IS NULL OR NEW.payload <> expected THEN
    RAISE EXCEPTION 'Identity outbox payload must contain only its source identifiers' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_events_identity_payload BEFORE INSERT ON outbox_events
  FOR EACH ROW WHEN (NEW.scope = 'identity') EXECUTE FUNCTION check_identity_outbox_payload();

CREATE OR REPLACE FUNCTION guard_email_compaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'compacted' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Compacted delivery identity is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state = 'compacted' THEN
    IF (OLD.id, OLD.organization_id, OLD.invitation_id, OLD.provider, OLD.idempotency_key, OLD.terminal_at)
       IS DISTINCT FROM (NEW.id, NEW.organization_id, NEW.invitation_id, NEW.provider, NEW.idempotency_key,
         CASE WHEN OLD.scope = 'identity' AND OLD.state = 'submitted' THEN NULL ELSE NEW.terminal_at END) OR
       (OLD.state NOT IN ('delivered','bounced','failed','unknown','cancelled') AND
        NOT (OLD.scope = 'identity' AND OLD.state = 'submitted' AND NEW.terminal_at = OLD.submitted_at)) OR
       COALESCE(OLD.terminal_at, OLD.submitted_at) > clock_timestamp() - interval '1 day' OR
       EXISTS (SELECT 1 FROM invitation_delivery_secrets s WHERE s.delivery_id = OLD.id) OR
       EXISTS (SELECT 1 FROM identity_delivery_secrets s WHERE s.delivery_id = OLD.id) OR
       EXISTS (SELECT 1 FROM outbox_events o WHERE o.email_delivery_id = OLD.id AND o.state NOT IN ('completed','failed')) OR
       EXISTS (SELECT 1 FROM outbox_events o WHERE o.identity_delivery_id = OLD.id AND o.state NOT IN ('completed','failed')) OR
       EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.delivery_id = OLD.id AND e.state IN ('unmatched','pending')) OR
       EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.provider_message_id = OLD.provider_message_id
         AND OLD.provider_message_id IS NOT NULL AND e.state IN ('unmatched','pending')) THEN
      RAISE EXCEPTION 'Delivery has active references or is inside retention window' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION guard_webhook_compaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'compacted' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Webhook tombstone is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state = 'compacted' THEN
    IF (OLD.id, OLD.scope, OLD.organization_id, OLD.provider, OLD.event_id_digest, OLD.received_at)
       IS DISTINCT FROM (NEW.id, NEW.scope, NEW.organization_id, NEW.provider, NEW.event_id_digest, NEW.received_at) OR
       OLD.state NOT IN ('processed','ignored','orphaned') OR
       OLD.received_at > clock_timestamp() - interval '1 day' OR
       EXISTS (SELECT 1 FROM outbox_events o WHERE (o.email_webhook_event_id = OLD.id OR o.identity_webhook_id = OLD.id) AND o.state NOT IN ('completed','failed')) THEN
      RAISE EXCEPTION 'Webhook event is active or inside retention window' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Maintenance can remove eligible identity data without a general DELETE grant.
CREATE FUNCTION retire_identity_email_work() RETURNS void LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.outbox_events o WHERE o.id IN (
    SELECT e.id FROM public.outbox_events e WHERE e.scope = 'identity' AND e.state IN ('completed','failed')
      AND e.completed_at < clock_timestamp() - interval '7 days'
      AND (EXISTS (SELECT 1 FROM public.identity_email_requests r WHERE r.id=e.identity_intake_id AND r.status <> 'pending')
        OR EXISTS (SELECT 1 FROM public.email_deliveries d WHERE d.id=e.identity_delivery_id AND d.state='compacted')
        OR EXISTS (SELECT 1 FROM public.email_webhook_events w WHERE w.id=e.identity_webhook_id AND w.state='compacted'))
    ORDER BY e.completed_at,e.id LIMIT 100 FOR UPDATE OF e SKIP LOCKED
  );
  DELETE FROM public.email_deliveries d WHERE d.id IN (
    SELECT s.id FROM public.email_deliveries s WHERE s.scope='identity' AND s.state='compacted'
      AND s.challenge_id IS NOT NULL AND s.terminal_at < clock_timestamp() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM public.outbox_events o WHERE o.identity_delivery_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM public.email_webhook_events w WHERE w.delivery_id=s.id)
    ORDER BY s.terminal_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  );
  DELETE FROM public.identity_challenges c WHERE c.id IN (
    SELECT s.id FROM public.identity_challenges s WHERE s.recipient_fingerprint IS NULL
      AND COALESCE(s.consumed_at,s.invalidated_at) < clock_timestamp() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM public.email_deliveries d WHERE d.challenge_id=s.id)
    ORDER BY s.issued_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  );
  DELETE FROM public.identity_email_requests r WHERE r.id IN (
    SELECT s.id FROM public.identity_email_requests s WHERE s.resolved_at < clock_timestamp() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM public.identity_challenges c WHERE c.intake_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM public.outbox_events o WHERE o.identity_intake_id=s.id)
    ORDER BY s.resolved_at,s.id LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  );
  DELETE FROM public.identity_challenge_recipients k WHERE (k.fingerprint_key_version,k.recipient_fingerprint) IN (
    SELECT s.fingerprint_key_version,s.recipient_fingerprint FROM public.identity_challenge_recipients s
    WHERE s.created_at < clock_timestamp() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.identity_challenges c WHERE c.fingerprint_key_version=s.fingerprint_key_version
        AND c.recipient_fingerprint=s.recipient_fingerprint)
      AND NOT EXISTS (SELECT 1 FROM public.identity_email_requests r WHERE r.fingerprint_key_version=s.fingerprint_key_version
        AND r.recipient_fingerprint=s.recipient_fingerprint)
    ORDER BY s.created_at,s.fingerprint_key_version,s.recipient_fingerprint LIMIT 100 FOR UPDATE OF s SKIP LOCKED
  );
END;
$$;
REVOKE ALL ON FUNCTION retire_identity_email_work() FROM PUBLIC;

COMMIT;
