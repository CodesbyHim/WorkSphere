BEGIN;

ALTER TABLE invitations ADD COLUMN verification_mode text NOT NULL DEFAULT 'legacy';
ALTER TABLE invitations ADD CONSTRAINT invitations_verification_mode
  CHECK (verification_mode IN ('legacy', 'email'));
CREATE UNIQUE INDEX invitations_organization_id_id_key ON invitations(organization_id, id);

CREATE TABLE email_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  invitation_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'invitation',
  template_version integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz(3) NOT NULL DEFAULT now(),
  lease_until timestamptz(3),
  lease_token uuid,
  provider text NOT NULL DEFAULT 'resend',
  provider_message_id text,
  idempotency_key text NOT NULL UNIQUE,
  submitted_at timestamptz(3),
  delivered_at timestamptz(3),
  bounced_at timestamptz(3),
  last_provider_event_at timestamptz(3),
  error_code text,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  terminal_at timestamptz(3),
  CONSTRAINT email_deliveries_org_id_key UNIQUE (organization_id, id),
  CONSTRAINT email_deliveries_org_id_invitation_id_key UNIQUE (organization_id, id, invitation_id),
  CONSTRAINT email_deliveries_invitation_fkey FOREIGN KEY (organization_id, invitation_id)
    REFERENCES invitations(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT email_deliveries_provider CHECK (provider IN ('resend', 'mailpit')),
  CONSTRAINT email_deliveries_kind CHECK (kind = 'invitation'),
  CONSTRAINT email_deliveries_state CHECK (state IN ('pending', 'sending', 'submitted', 'delivered', 'bounced', 'failed', 'unknown', 'cancelled')),
  CONSTRAINT email_deliveries_attempts CHECK (attempts BETWEEN 0 AND 8 AND template_version > 0),
  CONSTRAINT email_deliveries_lease CHECK ((lease_until IS NULL) = (lease_token IS NULL)),
  CONSTRAINT email_deliveries_lease_state CHECK ((state = 'sending') = (lease_until IS NOT NULL)),
  CONSTRAINT email_deliveries_state_times CHECK (
    (state = 'pending' AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL AND submitted_at IS NULL) OR
    (state = 'sending' AND attempts > 0 AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL AND submitted_at IS NULL) OR
    (state = 'submitted' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL) OR
    (state = 'delivered' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND delivered_at IS NOT NULL AND bounced_at IS NULL AND terminal_at IS NOT NULL) OR
    (state = 'bounced' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND bounced_at IS NOT NULL AND terminal_at IS NOT NULL) OR
    (state IN ('failed', 'unknown', 'cancelled') AND terminal_at IS NOT NULL AND delivered_at IS NULL AND bounced_at IS NULL)
  ),
  CONSTRAINT email_deliveries_error_code CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_.-]{1,80}$')
);
CREATE UNIQUE INDEX email_deliveries_provider_message_key ON email_deliveries(provider, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX email_deliveries_due_idx ON email_deliveries(next_attempt_at, id) WHERE state IN ('pending', 'sending');
CREATE INDEX email_deliveries_invitation_idx ON email_deliveries(organization_id, invitation_id, created_at);

CREATE TABLE invitation_delivery_secrets (
  organization_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  delivery_id uuid NOT NULL UNIQUE,
  ciphertext bytea NOT NULL,
  nonce bytea NOT NULL,
  key_version text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3) NOT NULL,
  PRIMARY KEY (organization_id, delivery_id),
  CONSTRAINT invitation_delivery_secrets_invitation_fkey FOREIGN KEY (organization_id, invitation_id)
    REFERENCES invitations(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT invitation_delivery_secrets_delivery_fkey FOREIGN KEY (organization_id, delivery_id, invitation_id)
    REFERENCES email_deliveries(organization_id, id, invitation_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT invitation_delivery_secrets_nonce CHECK (octet_length(nonce) = 12),
  CONSTRAINT invitation_delivery_secrets_ciphertext CHECK (octet_length(ciphertext) >= 16),
  CONSTRAINT invitation_delivery_secrets_key_version CHECK (key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
  CONSTRAINT invitation_delivery_secrets_expiry CHECK (expires_at > created_at)
);
CREATE FUNCTION check_invitation_delivery_secret_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE invitation_expiry timestamptz(3);
BEGIN
  SELECT expires_at INTO invitation_expiry FROM invitations
    WHERE organization_id = NEW.organization_id AND id = NEW.invitation_id;
  IF invitation_expiry IS NULL OR NEW.expires_at > invitation_expiry THEN
    RAISE EXCEPTION 'Delivery secret cannot outlive its invitation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invitation_delivery_secrets_expiry BEFORE INSERT OR UPDATE OF organization_id, invitation_id, expires_at
  ON invitation_delivery_secrets FOR EACH ROW EXECUTE FUNCTION check_invitation_delivery_secret_expiry();

CREATE TABLE email_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid,
  provider text NOT NULL DEFAULT 'resend',
  event_id_digest text NOT NULL,
  event_type text,
  provider_message_id text,
  provider_created_at timestamptz(3),
  received_at timestamptz(3) NOT NULL DEFAULT now(),
  processed_at timestamptz(3),
  delivery_id uuid,
  state text NOT NULL DEFAULT 'unmatched',
  error_code text,
  CONSTRAINT email_webhook_events_dedup_key UNIQUE (provider, event_id_digest),
  CONSTRAINT email_webhook_events_org_id_key UNIQUE (organization_id, id),
  CONSTRAINT email_webhook_events_org_fkey FOREIGN KEY (organization_id)
    REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT email_webhook_events_delivery_fkey FOREIGN KEY (organization_id, delivery_id)
    REFERENCES email_deliveries(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT email_webhook_events_provider CHECK (provider = 'resend'),
  CONSTRAINT email_webhook_events_digest CHECK (event_id_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT email_webhook_events_type CHECK (event_type IS NULL OR event_type IN ('email.delivered', 'email.bounced')),
  CONSTRAINT email_webhook_events_state CHECK (state IN ('unmatched', 'pending', 'processed', 'orphaned', 'ignored')),
  CONSTRAINT email_webhook_events_details CHECK (
    (organization_id IS NULL AND delivery_id IS NULL AND state IN ('unmatched', 'orphaned')) OR
    (organization_id IS NOT NULL AND ((delivery_id IS NULL AND state IN ('unmatched', 'orphaned', 'ignored')) OR
      (delivery_id IS NOT NULL AND state IN ('pending', 'processed', 'ignored'))))
  ),
  CONSTRAINT email_webhook_events_processed CHECK ((state = 'processed') = (processed_at IS NOT NULL)),
  CONSTRAINT email_webhook_events_error CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_.-]{1,80}$')
);
CREATE INDEX email_webhook_events_unmatched_idx ON email_webhook_events(provider_message_id, state, received_at);
CREATE INDEX email_webhook_events_delivery_idx ON email_webhook_events(delivery_id, provider_created_at);

CREATE TABLE task_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  creator_membership_id uuid NOT NULL,
  object_key text NOT NULL UNIQUE,
  filename text NOT NULL,
  declared_media_type text NOT NULL,
  detected_media_type text,
  size_bytes bigint NOT NULL,
  sha256 text,
  state text NOT NULL DEFAULT 'pending',
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3),
  deleted_at timestamptz(3),
  failure_code text,
  CONSTRAINT task_attachments_org_id_key UNIQUE (organization_id, id),
  CONSTRAINT task_attachments_task_fkey FOREIGN KEY (organization_id, project_id, task_id)
    REFERENCES tasks(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT task_attachments_creator_fkey FOREIGN KEY (organization_id, creator_membership_id)
    REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT task_attachments_size CHECK (size_bytes BETWEEN 1 AND 10485760),
  CONSTRAINT task_attachments_state CHECK (state IN ('pending', 'quarantined', 'ready', 'deleting', 'deleted', 'rejected')),
  CONSTRAINT task_attachments_media_type CHECK (detected_media_type IS NULL OR detected_media_type IN (
    'image/png', 'image/jpeg', 'image/webp', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv')),
  CONSTRAINT task_attachments_sha256 CHECK (sha256 IS NULL OR sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT task_attachments_filename CHECK (length(filename) BETWEEN 1 AND 255),
  CONSTRAINT task_attachments_object_key CHECK (length(object_key) BETWEEN 1 AND 512),
  CONSTRAINT task_attachments_failure_code CHECK (failure_code IS NULL OR failure_code ~ '^[a-z0-9_.-]{1,80}$'),
  CONSTRAINT task_attachments_lifecycle CHECK (
    (state = 'pending' AND expires_at IS NOT NULL AND deleted_at IS NULL AND failure_code IS NULL) OR
    (state = 'quarantined' AND expires_at IS NOT NULL AND deleted_at IS NULL AND failure_code IS NULL
      AND detected_media_type IS NOT NULL AND declared_media_type = detected_media_type AND sha256 IS NOT NULL) OR
    (state = 'ready' AND expires_at IS NULL AND deleted_at IS NULL AND failure_code IS NULL
      AND detected_media_type IS NOT NULL AND declared_media_type = detected_media_type AND sha256 IS NOT NULL) OR
    (state = 'deleting' AND deleted_at IS NULL AND failure_code IS NULL) OR
    (state = 'deleted' AND deleted_at IS NOT NULL AND failure_code IS NULL) OR
    (state = 'rejected' AND deleted_at IS NULL AND failure_code IS NOT NULL)
  )
);
CREATE INDEX task_attachments_task_page_idx ON task_attachments(organization_id, project_id, task_id, created_at, id);
CREATE INDEX task_attachments_cleanup_idx ON task_attachments(state, expires_at) WHERE state IN ('pending', 'quarantined', 'deleting');

ALTER TABLE outbox_events ADD COLUMN email_delivery_id uuid;
ALTER TABLE outbox_events ADD COLUMN email_webhook_event_id uuid;
ALTER TABLE outbox_events ADD COLUMN attachment_id uuid;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_email_delivery_fkey
  FOREIGN KEY (organization_id, email_delivery_id) REFERENCES email_deliveries(organization_id, id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_webhook_event_fkey
  FOREIGN KEY (organization_id, email_webhook_event_id) REFERENCES email_webhook_events(organization_id, id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_attachment_fkey
  FOREIGN KEY (organization_id, attachment_id) REFERENCES task_attachments(organization_id, id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX outbox_events_email_delivery_kind_key ON outbox_events(organization_id, email_delivery_id, kind);
CREATE UNIQUE INDEX outbox_events_webhook_event_kind_key ON outbox_events(organization_id, email_webhook_event_id, kind);
CREATE UNIQUE INDEX outbox_events_attachment_kind_key ON outbox_events(organization_id, attachment_id, kind);

ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_source;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_source CHECK (
  (activity_id IS NOT NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND email_delivery_id IS NULL AND email_webhook_event_id IS NULL AND attachment_id IS NULL
    AND kind NOT IN ('task.due_today', 'task.overdue', 'task_comment.created', 'email.delivery_requested',
      'email.provider_event_received', 'attachment.delete_requested')) OR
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
);

CREATE OR REPLACE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.reminder_occurrence_id, OLD.comment_id,
      OLD.email_delivery_id, OLD.email_webhook_event_id, OLD.attachment_id, OLD.kind, OLD.payload_version,
      OLD.payload, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.reminder_occurrence_id, NEW.comment_id,
      NEW.email_delivery_id, NEW.email_webhook_event_id, NEW.attachment_id, NEW.kind, NEW.payload_version,
      NEW.payload, NEW.created_at) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION check_external_outbox_payload() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE expected jsonb;
BEGIN
  IF NEW.email_delivery_id IS NOT NULL THEN
    SELECT jsonb_build_object('deliveryId', delivery.id::text) INTO expected
      FROM email_deliveries AS delivery
      WHERE delivery.organization_id = NEW.organization_id AND delivery.id = NEW.email_delivery_id
        AND delivery.state = 'pending';
  ELSIF NEW.email_webhook_event_id IS NOT NULL THEN
    SELECT jsonb_build_object('eventId', event.id::text, 'eventType', event.event_type)
      INTO expected FROM email_webhook_events AS event
      WHERE event.organization_id = NEW.organization_id AND event.id = NEW.email_webhook_event_id
        AND event.event_type IS NOT NULL AND event.state = 'pending';
  ELSIF NEW.attachment_id IS NOT NULL THEN
    SELECT jsonb_build_object('attachmentId', attachment.id::text) INTO expected
      FROM task_attachments AS attachment
      WHERE attachment.organization_id = NEW.organization_id AND attachment.id = NEW.attachment_id
        AND attachment.state = 'deleting';
  ELSE
    RETURN NEW;
  END IF;
  IF NEW.payload_version <> 1 OR expected IS NULL OR NEW.payload <> expected THEN
    RAISE EXCEPTION 'External outbox payload must contain only its source identifiers' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_events_external_payload BEFORE INSERT OR UPDATE OF
  email_delivery_id, email_webhook_event_id, attachment_id, payload_version, payload
  ON outbox_events FOR EACH ROW EXECUTE FUNCTION check_external_outbox_payload();

COMMIT;
