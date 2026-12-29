-- Run after migrate deploy, via psql as the migrator. Never log expanded SQL.
\set ON_ERROR_STOP on
\getenv runtime_password POSTGRES_RUNTIME_PASSWORD
BEGIN;
SELECT 'CREATE ROLE worksphere_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION'
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'worksphere_runtime') \gexec
SELECT format('ALTER ROLE worksphere_runtime PASSWORD %L', :'runtime_password') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON users, organizations, memberships, invitations,
    auth_sessions, refresh_tokens, teams, team_memberships, projects, project_memberships TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON team_memberships TO worksphere_runtime;
GRANT SELECT, INSERT ON audit_events TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON milestones, tasks, outbox_events TO worksphere_runtime;
GRANT SELECT, INSERT ON activity TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_rules TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON notification_targets, notifications TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON reminder_occurrences, analytics_jobs TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON task_comments TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON email_deliveries TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON email_webhook_events TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON task_attachments TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON invitation_delivery_secrets TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE ON identity_challenges, identity_challenge_recipients, identity_email_requests TO worksphere_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON identity_delivery_secrets TO worksphere_runtime;
GRANT EXECUTE ON FUNCTION retire_identity_email_work() TO worksphere_runtime;
GRANT SELECT, INSERT ON organization_create_receipts TO worksphere_runtime;
COMMIT;
