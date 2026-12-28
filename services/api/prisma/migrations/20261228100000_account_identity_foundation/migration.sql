BEGIN;

ALTER TABLE users
    ADD COLUMN email_verified_at TIMESTAMPTZ(3),
    ADD COLUMN email_verification_method TEXT,
    ADD COLUMN identity_origin TEXT NOT NULL DEFAULT 'legacy',
    ADD COLUMN email_recovery_policy TEXT NOT NULL DEFAULT 'review_required',
    ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN credential_changed_at TIMESTAMPTZ(3),
    ADD CONSTRAINT users_email_verification_pair CHECK (
        (email_verified_at IS NULL) = (email_verification_method IS NULL)
    ),
    ADD CONSTRAINT users_email_verification_method CHECK (
        email_verification_method IN ('registration', 'email_invitation', 'authenticated_challenge', 'historical_email_invitation')
    ),
    ADD CONSTRAINT users_identity_origin CHECK (
        identity_origin IN ('legacy', 'public_registration', 'email_invitation', 'operator', 'synthetic')
    ),
    ADD CONSTRAINT users_email_recovery_policy CHECK (
        email_recovery_policy IN ('review_required', 'verified_email', 'operator_only')
    ),
    ADD CONSTRAINT users_credential_version CHECK (credential_version >= 0),
    ADD CONSTRAINT users_public_registration_proof CHECK (
        identity_origin <> 'public_registration' OR email_verified_at IS NOT NULL
    );

ALTER TABLE audit_events DROP CONSTRAINT audit_events_global_action;
ALTER TABLE audit_events
    ADD CONSTRAINT audit_events_global_action CHECK (
        organization_id IS NOT NULL OR action IN (
            'user.created', 'user.disabled', 'session.created', 'session.revoked', 'refresh.reuse_detected',
            'platform_admin.changed', 'user.email_verified', 'user.password_reset', 'user.password_changed',
            'user.profile_updated', 'user.recovery_policy_changed'
        )
    ),
    ADD CONSTRAINT audit_events_account_lifecycle_global CHECK (
        organization_id IS NULL OR action NOT IN (
            'user.email_verified', 'user.password_reset', 'user.password_changed',
            'user.profile_updated', 'user.recovery_policy_changed'
        )
    );

COMMIT;
