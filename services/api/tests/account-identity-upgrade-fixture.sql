-- Load before the account identity migration in a disposable integration database.
BEGIN;
DO $$
BEGIN
    IF current_database() <> 'worksphere_test' OR EXISTS (
        SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users'
            AND column_name = 'credential_version'
    ) THEN
        RAISE EXCEPTION 'Expected the previous schema in an isolated worksphere_test database';
    END IF;
END;
$$;

INSERT INTO users (id, normalized_email, display_name, password_hash, platform_admin, disabled_at) VALUES
    ('00000000-0000-4000-8000-000000000901', 'upgrade-active@example.test', 'Upgrade Active',
     '$argon2id$v=19$m=19456,t=2,p=1$iqc0H85Zsr7IgyMQdSMrxQ$Yot86vi6TRFvqx0RS0wBp54bx6omBLKsZwAENIIG1E8', false, NULL),
    ('00000000-0000-4000-8000-000000000902', 'upgrade-disabled@example.test', 'Upgrade Disabled',
     '$argon2id$v=19$m=19456,t=2,p=1$iqc0H85Zsr7IgyMQdSMrxQ$Yot86vi6TRFvqx0RS0wBp54bx6omBLKsZwAENIIG1E8', false, now()),
    ('00000000-0000-4000-8000-000000000903', 'upgrade-admin@example.test', 'Upgrade Administrator',
     '$argon2id$v=19$m=19456,t=2,p=1$iqc0H85Zsr7IgyMQdSMrxQ$Yot86vi6TRFvqx0RS0wBp54bx6omBLKsZwAENIIG1E8', true, NULL);

INSERT INTO organizations (id, slug, name) VALUES
    ('00000000-0000-4000-8000-000000000910', 'identity-upgrade-fixture', 'Identity Upgrade Fixture');
INSERT INTO memberships (id, organization_id, user_id, role) VALUES
    ('00000000-0000-4000-8000-000000000911', '00000000-0000-4000-8000-000000000910', '00000000-0000-4000-8000-000000000901', 'manager'),
    ('00000000-0000-4000-8000-000000000912', '00000000-0000-4000-8000-000000000910', '00000000-0000-4000-8000-000000000902', 'owner');
INSERT INTO invitations (organization_id, inviter_id, accepted_member_id, normalized_email, offered_role, state,
    token_digest, expires_at, resolved_at, verification_mode)
VALUES ('00000000-0000-4000-8000-000000000910', '00000000-0000-4000-8000-000000000912', '00000000-0000-4000-8000-000000000911',
    'upgrade-active@example.test', 'manager', 'accepted', decode(repeat('91', 32), 'hex'), now() + interval '1 day', now(), 'email');
INSERT INTO audit_events (actor_kind, actor_user_id, action, subject_type, subject_key, request_id, detail)
VALUES ('user', '00000000-0000-4000-8000-000000000901', 'user.created', 'user', '00000000-0000-4000-8000-000000000901',
    'identity-upgrade-fixture', '{"method":"email_invitation"}');

INSERT INTO auth_sessions (id, user_id, expires_at) VALUES
    ('00000000-0000-4000-8000-000000000920', '00000000-0000-4000-8000-000000000901', now() + interval '1 day');
-- Digest of Buffer.alloc(32, 51).toString('base64url') in the synthetic integration test.
INSERT INTO refresh_tokens (session_id, digest, expires_at) VALUES
    ('00000000-0000-4000-8000-000000000920', decode('28f943cffb39fd37e62483942d6d7137dc50788bd9dded168f79d02875de71df', 'hex'),
     now() + interval '1 day');
COMMIT;
