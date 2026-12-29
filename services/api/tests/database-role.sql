-- Run once as the migrator in a dedicated test cluster, after migrate deploy.
BEGIN;
DO $$
BEGIN
    IF current_database() <> 'worksphere_test' THEN
        RAISE EXCEPTION 'Expected isolated worksphere_test database';
    END IF;
END;
$$;
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'worksphere_fixture_writer') THEN
        CREATE ROLE worksphere_fixture_writer LOGIN;
    END IF;
END $$;
GRANT CONNECT ON DATABASE worksphere_test TO worksphere_fixture_writer;
GRANT USAGE ON SCHEMA public TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON users, organizations, memberships, invitations,
    auth_sessions, refresh_tokens, teams, team_memberships, projects, project_memberships TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON team_memberships TO worksphere_fixture_writer;
GRANT SELECT, INSERT ON audit_events TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON milestones, tasks, outbox_events TO worksphere_fixture_writer;
GRANT SELECT, INSERT ON activity TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_rules TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON notification_targets, notifications TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON reminder_occurrences, analytics_jobs TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON task_comments TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON email_deliveries TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON email_webhook_events TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON task_attachments TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON invitation_delivery_secrets TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE ON identity_challenges, identity_challenge_recipients, identity_email_requests TO worksphere_fixture_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON identity_delivery_secrets TO worksphere_fixture_writer;
GRANT EXECUTE ON FUNCTION retire_identity_email_work() TO worksphere_fixture_writer;
GRANT SELECT, INSERT ON organization_create_receipts TO worksphere_fixture_writer;
COMMIT;
