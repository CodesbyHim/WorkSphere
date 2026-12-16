BEGIN;

ALTER TABLE email_deliveries ADD COLUMN compacted_at timestamptz(3);
ALTER TABLE email_deliveries DROP CONSTRAINT email_deliveries_state;
ALTER TABLE email_deliveries ADD CONSTRAINT email_deliveries_state CHECK
  (state IN ('pending','sending','submitted','delivered','bounced','failed','unknown','cancelled','compacted'));
ALTER TABLE email_deliveries DROP CONSTRAINT email_deliveries_state_times;
ALTER TABLE email_deliveries ADD CONSTRAINT email_deliveries_state_times CHECK (
  (state = 'pending' AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL AND submitted_at IS NULL) OR
  (state = 'sending' AND attempts > 0 AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL AND submitted_at IS NULL) OR
  (state = 'submitted' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND terminal_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL) OR
  (state = 'delivered' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND delivered_at IS NOT NULL AND bounced_at IS NULL AND terminal_at IS NOT NULL) OR
  (state = 'bounced' AND submitted_at IS NOT NULL AND provider_message_id IS NOT NULL AND bounced_at IS NOT NULL AND terminal_at IS NOT NULL) OR
  (state IN ('failed','unknown','cancelled') AND terminal_at IS NOT NULL AND delivered_at IS NULL AND bounced_at IS NULL) OR
  (state = 'compacted' AND terminal_at IS NOT NULL AND compacted_at IS NOT NULL AND
    provider_message_id IS NULL AND submitted_at IS NULL AND delivered_at IS NULL AND bounced_at IS NULL AND
    last_provider_event_at IS NULL AND error_code IS NULL AND lease_until IS NULL AND lease_token IS NULL)
);
ALTER TABLE email_deliveries ADD CONSTRAINT email_deliveries_compacted_at CHECK
  ((state = 'compacted') = (compacted_at IS NOT NULL));

ALTER TABLE email_webhook_events ADD COLUMN compacted_at timestamptz(3);
ALTER TABLE email_webhook_events DROP CONSTRAINT email_webhook_events_state;
ALTER TABLE email_webhook_events ADD CONSTRAINT email_webhook_events_state CHECK
  (state IN ('unmatched','pending','processed','orphaned','ignored','compacted'));
ALTER TABLE email_webhook_events DROP CONSTRAINT email_webhook_events_details;
ALTER TABLE email_webhook_events ADD CONSTRAINT email_webhook_events_details CHECK (
  (state = 'compacted' AND delivery_id IS NULL AND event_type IS NULL AND provider_message_id IS NULL AND
    provider_created_at IS NULL AND processed_at IS NULL AND error_code IS NULL AND compacted_at IS NOT NULL) OR
  (state <> 'compacted' AND compacted_at IS NULL AND (
    (organization_id IS NULL AND delivery_id IS NULL AND state IN ('unmatched','orphaned')) OR
    (organization_id IS NOT NULL AND ((delivery_id IS NULL AND state IN ('unmatched','orphaned','ignored')) OR
      (delivery_id IS NOT NULL AND state IN ('pending','processed','ignored'))))))
);

CREATE FUNCTION guard_email_compaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'compacted' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Compacted delivery identity is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state = 'compacted' THEN
    IF (OLD.id, OLD.organization_id, OLD.invitation_id, OLD.provider, OLD.idempotency_key, OLD.terminal_at)
       IS DISTINCT FROM (NEW.id, NEW.organization_id, NEW.invitation_id, NEW.provider, NEW.idempotency_key, NEW.terminal_at) OR
       OLD.state NOT IN ('delivered','bounced','failed','unknown','cancelled') OR
       OLD.terminal_at > clock_timestamp() - interval '1 day' OR
       EXISTS (SELECT 1 FROM invitation_delivery_secrets s WHERE s.delivery_id = OLD.id) OR
       EXISTS (SELECT 1 FROM outbox_events o WHERE o.email_delivery_id = OLD.id AND o.state NOT IN ('completed','failed')) OR
       EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.delivery_id = OLD.id AND e.state IN ('unmatched','pending')) OR
       EXISTS (SELECT 1 FROM email_webhook_events e WHERE e.provider_message_id = OLD.provider_message_id
         AND OLD.provider_message_id IS NOT NULL AND e.state IN ('unmatched','pending')) THEN
      RAISE EXCEPTION 'Delivery has active references or is inside retention window' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER email_delivery_compaction BEFORE UPDATE ON email_deliveries
  FOR EACH ROW WHEN (OLD.state = 'compacted' OR NEW.state = 'compacted') EXECUTE FUNCTION guard_email_compaction();

CREATE FUNCTION guard_webhook_compaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state = 'compacted' THEN
    IF NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Webhook tombstone is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.state = 'compacted' THEN
    IF (OLD.id, OLD.organization_id, OLD.provider, OLD.event_id_digest, OLD.received_at)
       IS DISTINCT FROM (NEW.id, NEW.organization_id, NEW.provider, NEW.event_id_digest, NEW.received_at) OR
       OLD.state NOT IN ('processed','ignored','orphaned') OR
       OLD.received_at > clock_timestamp() - interval '1 day' OR
       EXISTS (SELECT 1 FROM outbox_events o WHERE o.email_webhook_event_id = OLD.id AND o.state NOT IN ('completed','failed')) THEN
      RAISE EXCEPTION 'Webhook event is active or inside retention window' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER email_webhook_compaction BEFORE UPDATE ON email_webhook_events
  FOR EACH ROW WHEN (OLD.state = 'compacted' OR NEW.state = 'compacted') EXECUTE FUNCTION guard_webhook_compaction();

CREATE FUNCTION guard_webhook_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.provider, OLD.event_id_digest) IS DISTINCT FROM
     (NEW.id, NEW.provider, NEW.event_id_digest) OR
     (OLD.organization_id IS NOT NULL AND OLD.organization_id IS DISTINCT FROM NEW.organization_id) OR
     (OLD.delivery_id IS NOT NULL AND OLD.delivery_id IS DISTINCT FROM NEW.delivery_id AND
       NOT (NEW.state = 'compacted' AND NEW.delivery_id IS NULL)) OR
     (OLD.organization_id IS NULL AND NEW.organization_id IS NOT NULL AND
       NOT (OLD.state = 'unmatched' AND NEW.state = 'pending' AND NEW.delivery_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'Webhook event identity and tenant association are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER email_webhook_identity BEFORE UPDATE ON email_webhook_events
  FOR EACH ROW EXECUTE FUNCTION guard_webhook_identity();

COMMIT;
