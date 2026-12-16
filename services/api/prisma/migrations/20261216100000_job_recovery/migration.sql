ALTER TABLE outbox_events
  ADD COLUMN recovery_count integer NOT NULL DEFAULT 0,
  ADD COLUMN prior_attempts_total integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT outbox_events_recovery_budget CHECK (recovery_count BETWEEN 0 AND 2 AND prior_attempts_total >= 0);

ALTER TABLE analytics_jobs
  ADD COLUMN recovery_count integer NOT NULL DEFAULT 0,
  ADD COLUMN prior_attempts_total integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT analytics_jobs_recovery_budget CHECK (recovery_count BETWEEN 0 AND 2 AND prior_attempts_total >= 0);

CREATE OR REPLACE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE recovering boolean;
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.reminder_occurrence_id, OLD.comment_id,
      OLD.email_delivery_id, OLD.email_webhook_event_id, OLD.attachment_id, OLD.kind, OLD.payload_version,
      OLD.payload, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.reminder_occurrence_id, NEW.comment_id,
      NEW.email_delivery_id, NEW.email_webhook_event_id, NEW.attachment_id, NEW.kind, NEW.payload_version,
      NEW.payload, NEW.created_at) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE='23514';
  END IF;
  recovering := COALESCE(OLD.state='failed' AND NEW.state='pending' AND OLD.recovery_count<2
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

CREATE OR REPLACE FUNCTION protect_analytics_job() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE recovering boolean;
BEGIN
  IF (OLD.id,OLD.organization_id,OLD.project_id,OLD.snapshot_date,OLD.metric_version,
      OLD.request_source,OLD.requested_by_id,OLD.created_at) IS DISTINCT FROM
     (NEW.id,NEW.organization_id,NEW.project_id,NEW.snapshot_date,NEW.metric_version,
      NEW.request_source,NEW.requested_by_id,NEW.created_at) THEN
    RAISE EXCEPTION 'Analytics job identity is immutable' USING ERRCODE='23514';
  END IF;
  recovering := COALESCE(OLD.state='failed' AND NEW.state='pending' AND OLD.recovery_count<2
    AND NEW.recovery_count=OLD.recovery_count+1
    AND NEW.prior_attempts_total=OLD.prior_attempts_total+OLD.attempts
    AND NEW.attempts=0 AND NEW.completed_at IS NULL AND NEW.error_code IS NULL
    AND NEW.lease_token IS NULL AND NEW.lease_until IS NULL
    AND to_regrole('worksphere_recovery_operator') IS NOT NULL
    AND pg_has_role(current_user,to_regrole('worksphere_recovery_operator'),'member'),false);
  IF OLD.state IN ('completed','failed') AND OLD IS DISTINCT FROM NEW AND NOT recovering THEN
    RAISE EXCEPTION 'Analytics job outcome is terminal' USING ERRCODE='23514';
  END IF;
  IF (NEW.recovery_count,NEW.prior_attempts_total) IS DISTINCT FROM
     (OLD.recovery_count,OLD.prior_attempts_total) AND NOT recovering THEN
    RAISE EXCEPTION 'Invalid analytics recovery counters' USING ERRCODE='23514';
  END IF;
  IF OLD.state<>NEW.state AND NOT recovering AND NOT (
    (OLD.state='pending' AND NEW.state IN ('leased','failed')) OR
    (OLD.state='leased' AND NEW.state IN ('pending','dispatched','completed','failed')) OR
    (OLD.state='dispatched' AND NEW.state IN ('leased','completed','failed'))
  ) THEN
    RAISE EXCEPTION 'Invalid analytics job transition' USING ERRCODE='23514';
  END IF;
  IF OLD.state='leased' AND NEW.state='leased' AND OLD.lease_token IS DISTINCT FROM NEW.lease_token THEN
    RAISE EXCEPTION 'Analytics lease token cannot change in place' USING ERRCODE='23514';
  END IF;
  IF NEW.attempts<OLD.attempts AND NOT recovering THEN
    RAISE EXCEPTION 'Analytics attempt count cannot decrease' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
