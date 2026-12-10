-- Synthetic representative rows for a disposable four-migration upgrade test.
BEGIN;
INSERT INTO organizations(id,slug,name) VALUES ('00000000-033b-4000-8000-000000000001','upgrade-fixture','Upgrade fixture');
INSERT INTO users(id,normalized_email,display_name,password_hash) VALUES ('00000000-033b-4000-8000-000000000011','upgrade@example.test','Upgrade Fixture','!');
INSERT INTO memberships(id,organization_id,user_id,role) VALUES ('00000000-033b-4000-8000-000000000021','00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000011','owner');
INSERT INTO projects(id,organization_id,project_key,title) VALUES ('00000000-033b-4000-8000-000000000061','00000000-033b-4000-8000-000000000001','UPGRADE','Upgrade project');
INSERT INTO project_memberships(organization_id,project_id,member_id) VALUES ('00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000061','00000000-033b-4000-8000-000000000021');
INSERT INTO tasks(id,organization_id,project_id,title,due_on,assignee_id) VALUES ('00000000-033b-4000-8000-000000000081','00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000061','Historical task','2027-01-15','00000000-033b-4000-8000-000000000021');
INSERT INTO activity(id,organization_id,project_id,task_id,actor_member_id,actor_kind,kind,accepted_version,delta) VALUES ('00000000-033b-4000-8000-000000000091','00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000061','00000000-033b-4000-8000-000000000081','00000000-033b-4000-8000-000000000021','member','task.updated',2,'{}');
INSERT INTO outbox_events(id,organization_id,activity_id,kind,payload) VALUES ('00000000-033b-4000-8000-000000000092','00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000091','task.updated','{}');
INSERT INTO notification_targets(organization_id,source_event_id,recipient_id,state,processed_at) VALUES ('00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000092','00000000-033b-4000-8000-000000000021','created',now());
INSERT INTO notifications(id,organization_id,source_event_id,recipient_id) VALUES ('00000000-033b-4000-8000-000000000093','00000000-033b-4000-8000-000000000001','00000000-033b-4000-8000-000000000092','00000000-033b-4000-8000-000000000021');
COMMIT;
