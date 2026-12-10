BEGIN;

CREATE TABLE reminder_occurrences (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
  project_id uuid NOT NULL, task_id uuid NOT NULL, assignee_id uuid NOT NULL,
  kind text NOT NULL, due_on date NOT NULL, scheduled_at timestamptz(3) NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT reminder_occurrences_pkey PRIMARY KEY (id),
  CONSTRAINT reminder_occurrences_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT reminder_occurrences_organization_id_task_id_kind_due_on_key UNIQUE (organization_id, task_id, kind, due_on),
  CONSTRAINT reminder_occurrences_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reminder_occurrences_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reminder_occurrences_task_fkey FOREIGN KEY (organization_id, project_id, task_id) REFERENCES tasks(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reminder_occurrences_assignee_fkey FOREIGN KEY (organization_id, project_id, assignee_id) REFERENCES project_memberships(organization_id, project_id, member_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT reminder_occurrences_kind CHECK (kind IN ('task.due_today', 'task.overdue')),
  CONSTRAINT reminder_occurrences_schedule CHECK (
    (kind = 'task.due_today' AND scheduled_at = (due_on::timestamp + interval '9 hours') AT TIME ZONE 'UTC') OR
    (kind = 'task.overdue' AND scheduled_at = (due_on::timestamp + interval '1 day 9 hours') AT TIME ZONE 'UTC')
  )
);
CREATE INDEX reminder_occurrences_scheduled_at_id_idx ON reminder_occurrences(scheduled_at, id);
CREATE INDEX reminder_occurrences_organization_id_project_id_task_id_idx ON reminder_occurrences(organization_id, project_id, task_id);

CREATE FUNCTION protect_reminder_occurrence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'Reminder occurrence identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reminder_occurrences_immutable BEFORE UPDATE ON reminder_occurrences
  FOR EACH ROW EXECUTE FUNCTION protect_reminder_occurrence();
CREATE TRIGGER reminder_occurrences_preserve_identity BEFORE DELETE OR TRUNCATE ON reminder_occurrences
  FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();

ALTER TABLE outbox_events ALTER COLUMN activity_id DROP NOT NULL;
ALTER TABLE outbox_events ADD COLUMN reminder_occurrence_id uuid;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_reminder_occurrence_fkey
  FOREIGN KEY (organization_id, reminder_occurrence_id)
  REFERENCES reminder_occurrences(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX outbox_events_reminder_occurrence_kind_key
  ON outbox_events(organization_id, reminder_occurrence_id, kind);
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_source CHECK (
  (activity_id IS NOT NULL AND reminder_occurrence_id IS NULL AND kind NOT IN ('task.due_today', 'task.overdue')) OR
  (activity_id IS NULL AND reminder_occurrence_id IS NOT NULL AND kind IN ('task.due_today', 'task.overdue'))
);

CREATE OR REPLACE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.reminder_occurrence_id, OLD.kind,
      OLD.payload_version, OLD.payload, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.reminder_occurrence_id, NEW.kind,
      NEW.payload_version, NEW.payload, NEW.created_at) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION check_reminder_event_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reminder_occurrence_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM reminder_occurrences AS occurrence
    WHERE occurrence.organization_id = NEW.organization_id
      AND occurrence.id = NEW.reminder_occurrence_id AND occurrence.kind = NEW.kind
  ) THEN
    RAISE EXCEPTION 'Reminder event kind does not match occurrence' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_events_reminder_source BEFORE INSERT OR UPDATE OF reminder_occurrence_id, kind
  ON outbox_events FOR EACH ROW EXECUTE FUNCTION check_reminder_event_source();

ALTER TABLE notifications DROP CONSTRAINT notifications_kind;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind
  CHECK (kind IN ('task.status_changed', 'task.due_today', 'task.overdue'));
CREATE FUNCTION check_notification_source_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('task.due_today', 'task.overdue') AND NOT EXISTS (
    SELECT 1 FROM outbox_events AS event
    WHERE event.organization_id = NEW.organization_id AND event.id = NEW.source_event_id
      AND event.kind = NEW.kind AND event.reminder_occurrence_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Notification kind does not match source event' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notifications_source_kind BEFORE INSERT ON notifications
  FOR EACH ROW EXECUTE FUNCTION check_notification_source_kind();

CREATE TABLE analytics_jobs (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
  project_id uuid NOT NULL, snapshot_date date NOT NULL, metric_version integer NOT NULL DEFAULT 1,
  request_source text NOT NULL, requested_by_id uuid,
  state text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease_until timestamptz(3), lease_token uuid,
  completed_at timestamptz(3), error_code text,
  result jsonb, as_of timestamptz(3), computed_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT analytics_jobs_pkey PRIMARY KEY (id),
  CONSTRAINT analytics_jobs_identity_key UNIQUE (organization_id, project_id, snapshot_date, metric_version),
  CONSTRAINT analytics_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_jobs_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_jobs_requested_by_fkey FOREIGN KEY (organization_id, requested_by_id) REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT analytics_jobs_source CHECK (
    (request_source = 'scheduled' AND requested_by_id IS NULL) OR
    (request_source = 'manual' AND requested_by_id IS NOT NULL)
  ),
  CONSTRAINT analytics_jobs_version_attempts CHECK (metric_version = 1 AND attempts BETWEEN 0 AND 8),
  CONSTRAINT analytics_jobs_lifecycle CHECK (
    (state = 'pending' AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NULL) OR
    (state = 'leased' AND lease_until IS NOT NULL AND lease_token IS NOT NULL AND completed_at IS NULL) OR
    (state = 'dispatched' AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NULL) OR
    (state IN ('completed', 'failed') AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NOT NULL)
  ),
  CONSTRAINT analytics_jobs_outcome CHECK (
    (state = 'completed' AND error_code IS NULL AND result IS NOT NULL AND as_of IS NOT NULL AND computed_at IS NOT NULL) OR
    (state = 'failed' AND error_code IS NOT NULL AND btrim(error_code) <> ''
      AND result IS NULL AND as_of IS NULL AND computed_at IS NULL) OR
    (state IN ('pending', 'leased', 'dispatched') AND error_code IS NULL
      AND result IS NULL AND as_of IS NULL AND computed_at IS NULL)
  ),
  CONSTRAINT analytics_jobs_result CHECK (result IS NULL OR (
    jsonb_typeof(result) = 'object' AND result ->> 'version' = metric_version::text
    AND result ->> 'organizationId' = organization_id::text
    AND result ->> 'projectId' = project_id::text
    AND result ?& ARRAY['health', 'workload', 'cycleTime', 'delivery']
    AND jsonb_typeof(result -> 'health') = 'object'
    AND jsonb_typeof(result -> 'workload') = 'object'
    AND jsonb_typeof(result -> 'cycleTime') = 'object'
    AND jsonb_typeof(result -> 'delivery') = 'object'
  )),
  CONSTRAINT analytics_jobs_times CHECK (
    next_attempt_at >= created_at AND (lease_until IS NULL OR lease_until > created_at)
    AND (completed_at IS NULL OR completed_at >= created_at)
    AND (as_of IS NULL OR as_of >= created_at)
    AND (computed_at IS NULL OR (computed_at >= as_of AND computed_at <= completed_at))
  )
);
CREATE INDEX analytics_jobs_due_idx ON analytics_jobs(next_attempt_at, id) WHERE state IN ('pending', 'dispatched');
CREATE INDEX analytics_jobs_expiring_leases_idx ON analytics_jobs(lease_until, id) WHERE state = 'leased';
CREATE INDEX analytics_jobs_organization_id_project_id_snapshot_date_id_idx
  ON analytics_jobs(organization_id, project_id, snapshot_date DESC, id);

CREATE FUNCTION protect_analytics_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.project_id, OLD.snapshot_date, OLD.metric_version,
      OLD.request_source, OLD.requested_by_id, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.project_id, NEW.snapshot_date, NEW.metric_version,
      NEW.request_source, NEW.requested_by_id, NEW.created_at) THEN
    RAISE EXCEPTION 'Analytics job identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('completed', 'failed') AND OLD IS DISTINCT FROM NEW THEN
    RAISE EXCEPTION 'Analytics job outcome is terminal' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> NEW.state AND NOT (
    (OLD.state = 'pending' AND NEW.state IN ('leased', 'failed')) OR
    (OLD.state = 'leased' AND NEW.state IN ('pending', 'dispatched', 'completed', 'failed')) OR
    (OLD.state = 'dispatched' AND NEW.state IN ('leased', 'completed', 'failed'))
  ) THEN
    RAISE EXCEPTION 'Invalid analytics job transition' USING ERRCODE = '23514';
  END IF;
  IF OLD.state = 'leased' AND NEW.state = 'leased' AND OLD.lease_token IS DISTINCT FROM NEW.lease_token THEN
    RAISE EXCEPTION 'Analytics lease token cannot change in place' USING ERRCODE = '23514';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'Analytics attempt count cannot decrease' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_jobs_protect BEFORE UPDATE ON analytics_jobs
  FOR EACH ROW EXECUTE FUNCTION protect_analytics_job();
CREATE TRIGGER analytics_jobs_preserve_identity BEFORE DELETE OR TRUNCATE ON analytics_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();

COMMIT;
