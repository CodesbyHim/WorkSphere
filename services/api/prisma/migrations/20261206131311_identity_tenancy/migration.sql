BEGIN;

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "normalized_email" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "platform_admin" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ(3),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(3),

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removed_at" TIMESTAMPTZ(3),

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "normalized_email" TEXT NOT NULL,
    "offered_role" TEXT NOT NULL,
    "inviter_id" UUID NOT NULL,
    "accepted_member_id" UUID,
    "token_digest" BYTEA NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" TEXT,

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "session_id" UUID NOT NULL,
    "digest" BYTEA NOT NULL,
    "predecessor_id" UUID,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID,
    "actor_kind" TEXT NOT NULL,
    "actor_member_id" UUID,
    "actor_user_id" UUID,
    "action" TEXT NOT NULL,
    "subject_type" TEXT NOT NULL,
    "subject_key" UUID,
    "request_id" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "detail" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_normalized_email_key" ON "users"("normalized_email");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE INDEX "memberships_user_id_removed_at_idx" ON "memberships"("user_id", "removed_at");

-- CreateIndex
CREATE INDEX "memberships_organization_id_role_idx" ON "memberships"("organization_id", "role");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_organization_id_user_id_key" ON "memberships"("organization_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_organization_id_id_key" ON "memberships"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_digest_key" ON "invitations"("token_digest");

-- CreateIndex
CREATE INDEX "invitations_organization_id_state_expires_at_idx" ON "invitations"("organization_id", "state", "expires_at");

-- CreateIndex
CREATE INDEX "auth_sessions_user_id_revoked_at_idx" ON "auth_sessions"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "auth_sessions_expires_at_idx" ON "auth_sessions"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_digest_key" ON "refresh_tokens"("digest");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_session_id_id_key" ON "refresh_tokens"("session_id", "id");

-- CreateIndex
CREATE INDEX "audit_events_organization_id_occurred_at_id_idx" ON "audit_events"("organization_id", "occurred_at", "id");

-- CreateIndex
CREATE INDEX "audit_events_actor_user_id_occurred_at_idx" ON "audit_events"("actor_user_id", "occurred_at");

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_inviter_id_fkey" FOREIGN KEY ("organization_id", "inviter_id") REFERENCES "memberships"("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organization_id_accepted_member_id_fkey" FOREIGN KEY ("organization_id", "accepted_member_id") REFERENCES "memberships"("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_predecessor_id_fkey" FOREIGN KEY ("session_id", "predecessor_id") REFERENCES "refresh_tokens"("session_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_organization_id_actor_member_id_fkey" FOREIGN KEY ("organization_id", "actor_member_id") REFERENCES "memberships"("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Store canonical emails only. Reject embedded whitespace, including tabs.
ALTER TABLE users
    ADD CONSTRAINT users_email_canonical CHECK (normalized_email = lower(btrim(normalized_email)) AND normalized_email <> '' AND normalized_email !~ '[[:space:]]'),
    ADD CONSTRAINT users_identity_present CHECK (btrim(display_name) <> '' AND btrim(password_hash) <> ''),
    ADD CONSTRAINT users_disabled_time CHECK (disabled_at >= created_at);
ALTER TABLE organizations
    ADD CONSTRAINT organizations_name_slug CHECK (btrim(name) <> '' AND slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    ADD CONSTRAINT organizations_archive_time CHECK (archived_at >= created_at);
ALTER TABLE memberships
    ADD CONSTRAINT memberships_role CHECK (role IN ('owner', 'manager', 'member', 'auditor')),
    ADD CONSTRAINT memberships_removed_time CHECK (removed_at >= joined_at);
ALTER TABLE invitations
    ADD CONSTRAINT invitations_email_canonical CHECK (normalized_email = lower(btrim(normalized_email)) AND normalized_email <> '' AND normalized_email !~ '[[:space:]]'),
    ADD CONSTRAINT invitations_role CHECK (offered_role IN ('owner', 'manager', 'member', 'auditor')),
    ADD CONSTRAINT invitations_digest_size CHECK (octet_length(token_digest) = 32),
    ADD CONSTRAINT invitations_valid_times CHECK (expires_at > created_at AND (resolved_at IS NULL OR resolved_at >= created_at)),
    ADD CONSTRAINT invitations_resolution CHECK (
        (state = 'pending' AND resolved_at IS NULL AND accepted_member_id IS NULL)
        OR (state = 'accepted' AND resolved_at IS NOT NULL AND resolved_at < expires_at AND accepted_member_id IS NOT NULL)
        OR (state = 'revoked' AND resolved_at IS NOT NULL AND accepted_member_id IS NULL)
        OR (state = 'expired' AND resolved_at IS NOT NULL AND resolved_at >= expires_at AND accepted_member_id IS NULL)
    );
CREATE UNIQUE INDEX invitations_one_pending_email ON invitations (organization_id, normalized_email) WHERE state = 'pending';

ALTER TABLE auth_sessions
    ADD CONSTRAINT auth_sessions_valid_times CHECK (expires_at > created_at AND revoked_at >= created_at),
    ADD CONSTRAINT auth_sessions_revocation_reason CHECK (revoke_reason IS NULL OR (revoked_at IS NOT NULL AND btrim(revoke_reason) <> ''));
ALTER TABLE refresh_tokens
    ADD CONSTRAINT refresh_tokens_digest_size CHECK (octet_length(digest) = 32),
    ADD CONSTRAINT refresh_tokens_valid_times CHECK (expires_at > issued_at AND used_at >= issued_at),
    ADD CONSTRAINT refresh_tokens_distinct_parent CHECK (id IS DISTINCT FROM predecessor_id);
CREATE UNIQUE INDEX refresh_tokens_one_successor ON refresh_tokens (predecessor_id) WHERE predecessor_id IS NOT NULL;
CREATE UNIQUE INDEX refresh_tokens_one_unspent ON refresh_tokens (session_id) WHERE used_at IS NULL;

ALTER TABLE audit_events
    ADD CONSTRAINT audit_events_actor_scope CHECK (
        (actor_kind = 'member' AND organization_id IS NOT NULL AND actor_member_id IS NOT NULL AND actor_user_id IS NULL)
        OR (actor_kind IN ('platform', 'user') AND actor_user_id IS NOT NULL AND actor_member_id IS NULL)
        OR (actor_kind = 'system' AND actor_user_id IS NULL AND actor_member_id IS NULL)
    ),
    ADD CONSTRAINT audit_events_global_action CHECK (
        organization_id IS NOT NULL OR action IN ('user.created', 'user.disabled', 'session.created', 'session.revoked', 'refresh.reuse_detected', 'platform_admin.changed')
    ),
    ADD CONSTRAINT audit_events_metadata CHECK (btrim(request_id) <> '' AND btrim(subject_type) <> '' AND btrim(action) <> '' AND jsonb_typeof(detail) = 'object');

-- Membership attribution must survive deactivation without being reassigned.
CREATE FUNCTION reject_identity_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Changes to immutable identity data are prohibited' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER memberships_stable_identity BEFORE UPDATE ON memberships FOR EACH ROW
    WHEN ((OLD.id, OLD.organization_id, OLD.user_id) IS DISTINCT FROM (NEW.id, NEW.organization_id, NEW.user_id))
    EXECUTE FUNCTION reject_identity_mutation();
CREATE TRIGGER refresh_tokens_stable_lineage BEFORE UPDATE ON refresh_tokens FOR EACH ROW
    WHEN ((OLD.id, OLD.session_id, OLD.digest, OLD.predecessor_id) IS DISTINCT FROM (NEW.id, NEW.session_id, NEW.digest, NEW.predecessor_id))
    EXECUTE FUNCTION reject_identity_mutation();
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_identity_mutation();

COMMIT;
