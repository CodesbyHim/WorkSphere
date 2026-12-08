BEGIN;

CREATE TYPE task_status AS ENUM ('TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'BLOCKED');
CREATE TYPE task_priority AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');

CREATE TABLE milestones (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL,
  title text NOT NULL, due_on date, archived_at timestamptz(3),
  CONSTRAINT milestones_pkey PRIMARY KEY (id),
  CONSTRAINT milestones_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT milestones_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT milestones_title CHECK (btrim(title) <> '')
);
CREATE UNIQUE INDEX milestones_organization_id_project_id_id_key ON milestones(organization_id, project_id, id);
CREATE INDEX milestones_organization_id_project_id_due_on_id_idx ON milestones(organization_id, project_id, due_on, id);

CREATE FUNCTION reject_milestone_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.project_id) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.project_id) THEN
    RAISE EXCEPTION 'Milestone identity and scope are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER milestones_stable_identity BEFORE UPDATE ON milestones FOR EACH ROW
  EXECUTE FUNCTION reject_milestone_identity_change();

CREATE TABLE tasks (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL,
  title text NOT NULL, description text NOT NULL DEFAULT '', status task_status NOT NULL DEFAULT 'TODO',
  priority task_priority NOT NULL DEFAULT 'MEDIUM',
  version integer NOT NULL DEFAULT 1, due_on date, completed_at timestamptz(3), archived_at timestamptz(3),
  parent_id uuid, milestone_id uuid, assignee_id uuid,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT tasks_pkey PRIMARY KEY (id),
  CONSTRAINT tasks_organization_id_project_id_id_key UNIQUE (organization_id, project_id, id),
  CONSTRAINT tasks_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT tasks_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT tasks_parent_fkey FOREIGN KEY (organization_id, project_id, parent_id) REFERENCES tasks(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT tasks_milestone_fkey FOREIGN KEY (organization_id, project_id, milestone_id) REFERENCES milestones(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT tasks_assignee_fkey FOREIGN KEY (organization_id, project_id, assignee_id) REFERENCES project_memberships(organization_id, project_id, member_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT tasks_title CHECK (btrim(title) <> ''),
  CONSTRAINT tasks_version CHECK (version >= 1),
  CONSTRAINT tasks_not_self_parent CHECK (parent_id IS DISTINCT FROM id),
  CONSTRAINT tasks_completion CHECK ((status = 'DONE') = (completed_at IS NOT NULL)),
  CONSTRAINT tasks_times CHECK (updated_at >= created_at AND completed_at >= created_at AND archived_at >= created_at)
);
CREATE INDEX tasks_organization_id_project_id_status_updated_at_id_idx ON tasks(organization_id, project_id, status, updated_at, id);
CREATE INDEX tasks_organization_id_assignee_id_due_on_id_idx ON tasks(organization_id, assignee_id, due_on, id);
CREATE INDEX tasks_organization_id_project_id_parent_id_idx ON tasks(organization_id, project_id, parent_id);
CREATE INDEX tasks_organization_id_project_id_milestone_id_idx ON tasks(organization_id, project_id, milestone_id);
CREATE INDEX tasks_overdue_idx ON tasks(organization_id, due_on, id) WHERE due_on IS NOT NULL AND completed_at IS NULL AND archived_at IS NULL;

CREATE TABLE activity (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, project_id uuid NOT NULL,
  task_id uuid, actor_member_id uuid, actor_kind text NOT NULL, kind text NOT NULL,
  occurred_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, accepted_version integer, delta jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT activity_pkey PRIMARY KEY (id),
  CONSTRAINT activity_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT activity_project_fkey FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT activity_task_fkey FOREIGN KEY (organization_id, project_id, task_id) REFERENCES tasks(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT activity_actor_fkey FOREIGN KEY (organization_id, actor_member_id) REFERENCES memberships(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT activity_actor_scope CHECK ((actor_kind = 'member' AND actor_member_id IS NOT NULL) OR (actor_kind = 'system' AND actor_member_id IS NULL)),
  CONSTRAINT activity_kind_delta CHECK (btrim(kind) <> '' AND jsonb_typeof(delta) = 'object'),
  CONSTRAINT activity_version CHECK (accepted_version IS NULL OR (task_id IS NOT NULL AND accepted_version > 0))
);
CREATE UNIQUE INDEX activity_organization_id_id_key ON activity(organization_id, id);
CREATE UNIQUE INDEX activity_one_accepted_version ON activity(organization_id, project_id, task_id, accepted_version) WHERE accepted_version IS NOT NULL;
CREATE INDEX activity_organization_id_project_id_occurred_at_id_idx ON activity(organization_id, project_id, occurred_at, id);
CREATE INDEX activity_organization_id_project_id_task_id_occurred_at_id_idx ON activity(organization_id, project_id, task_id, occurred_at, id);

CREATE TABLE outbox_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, activity_id uuid NOT NULL,
  kind text NOT NULL, payload_version integer NOT NULL DEFAULT 1, payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, state text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease_until timestamptz(3), lease_token uuid, completed_at timestamptz(3), error_code text,
  CONSTRAINT outbox_events_pkey PRIMARY KEY (id),
  CONSTRAINT outbox_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT outbox_events_activity_fkey FOREIGN KEY (organization_id, activity_id) REFERENCES activity(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT outbox_events_version_attempts CHECK (payload_version > 0 AND attempts >= 0),
  CONSTRAINT outbox_events_payload CHECK (btrim(kind) <> '' AND jsonb_typeof(payload) = 'object'),
  CONSTRAINT outbox_events_lifecycle CHECK (
    (state = 'pending' AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NULL)
    OR (state = 'leased' AND lease_until IS NOT NULL AND lease_token IS NOT NULL AND completed_at IS NULL)
    OR (state = 'dispatched' AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NULL)
    OR (state IN ('completed', 'failed') AND lease_until IS NULL AND lease_token IS NULL AND completed_at IS NOT NULL)
  ),
  CONSTRAINT outbox_events_times CHECK (next_attempt_at >= created_at AND (lease_until IS NULL OR lease_until > created_at) AND completed_at >= created_at),
  CONSTRAINT outbox_events_error CHECK (error_code IS NULL OR (state = 'failed' AND btrim(error_code) <> ''))
);
CREATE UNIQUE INDEX outbox_events_organization_id_id_key ON outbox_events(organization_id, id);
CREATE UNIQUE INDEX outbox_events_organization_id_activity_id_kind_key ON outbox_events(organization_id, activity_id, kind);
CREATE INDEX outbox_events_pending_idx ON outbox_events(next_attempt_at, id) WHERE state IN ('pending', 'dispatched');
CREATE INDEX outbox_events_expiring_leases_idx ON outbox_events(lease_until, id) WHERE state = 'leased';

CREATE FUNCTION reject_task_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.project_id, OLD.parent_id, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.project_id, NEW.parent_id, NEW.created_at) THEN
    RAISE EXCEPTION 'Task identity and parent are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tasks_stable_identity BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION reject_task_identity_change();

CREATE FUNCTION check_task_assignee() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.assignee_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.assignee_id IS DISTINCT FROM OLD.assignee_id) THEN
    PERFORM 1 FROM project_memberships grant_row
      JOIN memberships member ON (member.organization_id, member.id) = (grant_row.organization_id, grant_row.member_id)
      JOIN users person ON person.id = member.user_id
      WHERE (grant_row.organization_id, grant_row.project_id, grant_row.member_id) =
        (NEW.organization_id, NEW.project_id, NEW.assignee_id)
        AND grant_row.ended_at IS NULL AND member.removed_at IS NULL AND person.disabled_at IS NULL
        AND member.role IN ('owner', 'manager', 'member')
      FOR SHARE OF grant_row, member, person;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Task assignee needs an active eligible project grant' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tasks_eligible_assignee BEFORE INSERT OR UPDATE OF assignee_id ON tasks
  FOR EACH ROW EXECUTE FUNCTION check_task_assignee();

CREATE FUNCTION check_task_parent_depth() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tasks child JOIN tasks parent
      ON (child.organization_id, child.project_id, child.parent_id) = (parent.organization_id, parent.project_id, parent.id)
    WHERE parent.parent_id IS NOT NULL AND (child.id = NEW.id OR parent.id = NEW.id)
  ) THEN
    RAISE EXCEPTION 'Tasks permit one subtask level' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER tasks_one_subtask_level AFTER INSERT OR UPDATE ON tasks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_task_parent_depth();

CREATE TRIGGER activity_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON activity
  FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();
CREATE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.kind, OLD.payload_version, OLD.payload, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.kind, NEW.payload_version, NEW.payload, NEW.created_at) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_events_stable_payload BEFORE UPDATE ON outbox_events FOR EACH ROW EXECUTE FUNCTION protect_outbox_event();

COMMIT;
