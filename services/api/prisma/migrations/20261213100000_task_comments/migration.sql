BEGIN;

-- Use the same boundary whitespace as ECMAScript trim. PostgreSQL counts code
-- points with char_length. Text values must already have LF line endings.
CREATE FUNCTION valid_task_comment_text(value text, maximum integer) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT char_length(value) BETWEEN 1 AND maximum
    AND position(chr(13) IN value) = 0
    AND value = btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF');
$$;

CREATE TABLE task_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  author_member_id uuid NOT NULL,
  body text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  edited_at timestamptz(3),
  deleted_at timestamptz(3),
  deleted_by_member_id uuid,
  moderation_reason text,
  CONSTRAINT task_comments_task_fkey FOREIGN KEY (organization_id, project_id, task_id)
    REFERENCES tasks (organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT task_comments_author_fkey FOREIGN KEY (organization_id, author_member_id)
    REFERENCES memberships (organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT task_comments_deleter_fkey FOREIGN KEY (organization_id, deleted_by_member_id)
    REFERENCES memberships (organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT task_comments_version_check CHECK (version > 0),
  CONSTRAINT task_comments_timestamps_check CHECK (
    updated_at >= created_at
    AND (edited_at IS NULL OR edited_at BETWEEN created_at AND updated_at)
    AND (deleted_at IS NULL OR deleted_at = updated_at)
  ),
  CONSTRAINT task_comments_lifecycle_check CHECK (
    (deleted_at IS NULL AND deleted_by_member_id IS NULL AND moderation_reason IS NULL
      AND body IS NOT NULL AND valid_task_comment_text(body, 5000))
    OR
    (deleted_at IS NOT NULL AND version > 1 AND deleted_by_member_id IS NOT NULL AND body IS NULL
      AND ((deleted_by_member_id = author_member_id AND moderation_reason IS NULL)
        OR (deleted_by_member_id <> author_member_id AND moderation_reason IS NOT NULL
          AND valid_task_comment_text(moderation_reason, 500))))
  )
);

CREATE INDEX task_comments_task_page_idx
  ON task_comments (organization_id, project_id, task_id, created_at, id);

CREATE FUNCTION protect_task_comment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.id, OLD.organization_id, OLD.project_id, OLD.task_id, OLD.author_member_id, OLD.created_at)
    IS DISTINCT FROM ROW(NEW.id, NEW.organization_id, NEW.project_id, NEW.task_id, NEW.author_member_id, NEW.created_at)
    OR OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Comment identity and deleted state are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER task_comments_stable_identity BEFORE UPDATE ON task_comments
  FOR EACH ROW EXECUTE FUNCTION protect_task_comment();

COMMIT;
