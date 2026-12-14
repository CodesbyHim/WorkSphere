BEGIN;

CREATE UNIQUE INDEX task_comments_organization_id_id_key ON task_comments(organization_id, id);
ALTER TABLE outbox_events ADD COLUMN comment_id uuid;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_comment_fkey
  FOREIGN KEY (organization_id, comment_id) REFERENCES task_comments(organization_id, id)
  ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX outbox_events_comment_kind_key
  ON outbox_events(organization_id, comment_id, kind);

ALTER TABLE outbox_events DROP CONSTRAINT outbox_events_source;
ALTER TABLE outbox_events ADD CONSTRAINT outbox_events_source CHECK (
  (activity_id IS NOT NULL AND reminder_occurrence_id IS NULL AND comment_id IS NULL
    AND kind NOT IN ('task.due_today', 'task.overdue', 'task_comment.created')) OR
  (activity_id IS NULL AND reminder_occurrence_id IS NOT NULL AND comment_id IS NULL
    AND kind IN ('task.due_today', 'task.overdue')) OR
  (activity_id IS NULL AND reminder_occurrence_id IS NULL AND comment_id IS NOT NULL
    AND kind = 'task_comment.created')
);

CREATE OR REPLACE FUNCTION protect_outbox_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.id, OLD.organization_id, OLD.activity_id, OLD.reminder_occurrence_id,
      OLD.comment_id, OLD.kind, OLD.payload_version, OLD.payload, OLD.created_at) IS DISTINCT FROM
     (NEW.id, NEW.organization_id, NEW.activity_id, NEW.reminder_occurrence_id,
      NEW.comment_id, NEW.kind, NEW.payload_version, NEW.payload, NEW.created_at) THEN
    RAISE EXCEPTION 'Outbox event identity and payload are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION check_comment_event_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.comment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_comments AS comment
    WHERE comment.organization_id = NEW.organization_id AND comment.id = NEW.comment_id
      AND comment.author_member_id = (NEW.payload ->> 'authorMemberId')::uuid
      AND comment.project_id = (NEW.payload ->> 'projectId')::uuid
      AND comment.task_id = (NEW.payload ->> 'taskId')::uuid
  ) THEN
    RAISE EXCEPTION 'Comment event source does not match payload' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER outbox_events_comment_source BEFORE INSERT OR UPDATE OF comment_id, kind, payload
  ON outbox_events FOR EACH ROW EXECUTE FUNCTION check_comment_event_source();

ALTER TABLE notifications DROP CONSTRAINT notifications_kind;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind
  CHECK (kind IN ('task.status_changed', 'task.due_today', 'task.overdue', 'task_comment.created'));
CREATE OR REPLACE FUNCTION check_notification_source_kind() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('task.due_today', 'task.overdue', 'task_comment.created') AND NOT EXISTS (
    SELECT 1 FROM outbox_events AS event
    WHERE event.organization_id = NEW.organization_id AND event.id = NEW.source_event_id
      AND event.kind = NEW.kind
      AND ((NEW.kind = 'task_comment.created' AND event.comment_id IS NOT NULL)
        OR (NEW.kind IN ('task.due_today', 'task.overdue') AND event.reminder_occurrence_id IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'Notification kind does not match source event' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
