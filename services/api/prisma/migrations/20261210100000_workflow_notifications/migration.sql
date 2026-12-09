BEGIN;

CREATE TABLE workflow_rules (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL,
  from_status task_status NOT NULL, to_status task_status NOT NULL,
  enabled boolean NOT NULL DEFAULT true, recipient_policy text NOT NULL DEFAULT 'assignee',
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT workflow_rules_pkey PRIMARY KEY (id),
  CONSTRAINT workflow_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT workflow_rules_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT workflow_rules_transition_policy_key UNIQUE (organization_id, project_id, from_status, to_status, recipient_policy),
  CONSTRAINT workflow_rules_distinct_status CHECK (from_status <> to_status),
  CONSTRAINT workflow_rules_recipient_policy CHECK (recipient_policy = 'assignee'),
  CONSTRAINT workflow_rules_times CHECK (updated_at >= created_at)
);
CREATE INDEX workflow_rules_enabled_transition_idx ON workflow_rules(organization_id, project_id, enabled, from_status, to_status);

CREATE TABLE notification_targets (
  organization_id uuid NOT NULL, source_event_id uuid NOT NULL, recipient_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, processed_at timestamptz(3),
  CONSTRAINT notification_targets_pkey PRIMARY KEY (organization_id, source_event_id, recipient_id),
  CONSTRAINT notification_targets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notification_targets_event_fkey FOREIGN KEY (organization_id, source_event_id) REFERENCES outbox_events(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notification_targets_recipient_fkey FOREIGN KEY (organization_id, recipient_id) REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notification_targets_lifecycle CHECK (
    (state = 'pending' AND processed_at IS NULL)
    OR (state IN ('created', 'suppressed') AND processed_at IS NOT NULL)
  ),
  CONSTRAINT notification_targets_times CHECK (processed_at >= created_at)
);
CREATE INDEX notification_targets_pending_idx ON notification_targets(created_at, organization_id, source_event_id, recipient_id) WHERE state = 'pending';
CREATE INDEX notification_targets_recipient_idx ON notification_targets(organization_id, recipient_id, created_at, source_event_id);

CREATE TABLE notifications (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
  source_event_id uuid NOT NULL, recipient_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'task.status_changed',
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at timestamptz(3), dismissed_at timestamptz(3),
  CONSTRAINT notifications_pkey PRIMARY KEY (id),
  CONSTRAINT notifications_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_target_fkey FOREIGN KEY (organization_id, source_event_id, recipient_id) REFERENCES notification_targets(organization_id, source_event_id, recipient_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT notifications_event_recipient_key UNIQUE (organization_id, source_event_id, recipient_id),
  CONSTRAINT notifications_kind CHECK (kind = 'task.status_changed'),
  CONSTRAINT notifications_times CHECK (read_at >= created_at AND dismissed_at >= created_at)
);
CREATE INDEX notifications_recipient_idx ON notifications(organization_id, recipient_id, created_at, id);
CREATE INDEX notifications_unread_idx ON notifications(organization_id, recipient_id, created_at, id) WHERE read_at IS NULL AND dismissed_at IS NULL;

CREATE FUNCTION protect_workflow_rule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.project_id, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.project_id, NEW.created_at) THEN
    RAISE EXCEPTION 'Workflow rule identity and scope are immutable' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER workflow_rules_stable_identity BEFORE UPDATE ON workflow_rules
  FOR EACH ROW EXECUTE FUNCTION protect_workflow_rule();

CREATE FUNCTION protect_notification_target() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.organization_id, OLD.source_event_id, OLD.recipient_id, OLD.created_at) IS DISTINCT FROM
     (NEW.organization_id, NEW.source_event_id, NEW.recipient_id, NEW.created_at) THEN
    RAISE EXCEPTION 'Notification target identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state <> 'pending' AND (OLD.state, OLD.processed_at) IS DISTINCT FROM (NEW.state, NEW.processed_at) THEN
    RAISE EXCEPTION 'Notification target outcome is terminal' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_targets_stable_identity BEFORE UPDATE ON notification_targets
  FOR EACH ROW EXECUTE FUNCTION protect_notification_target();

CREATE FUNCTION protect_notification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.source_event_id, OLD.recipient_id, OLD.kind, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.source_event_id, NEW.recipient_id, NEW.kind, NEW.created_at) THEN
    RAISE EXCEPTION 'Notification identity and content reference are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notifications_stable_identity BEFORE UPDATE ON notifications
  FOR EACH ROW EXECUTE FUNCTION protect_notification();

-- Ordinary DML cannot erase replay identity; privileged retention remains a future policy.
CREATE TRIGGER notification_targets_preserve_identity BEFORE DELETE OR TRUNCATE ON notification_targets
  FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();
CREATE TRIGGER notifications_preserve_identity BEFORE DELETE OR TRUNCATE ON notifications
  FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();

COMMIT;
