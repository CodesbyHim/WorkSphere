BEGIN;

CREATE TABLE identity_challenge_recipients (
    fingerprint_key_version TEXT NOT NULL CHECK (fingerprint_key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    recipient_fingerprint BYTEA NOT NULL CHECK (octet_length(recipient_fingerprint) = 32),
    created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (fingerprint_key_version, recipient_fingerprint)
);

CREATE TABLE identity_email_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    purpose TEXT NOT NULL CHECK (purpose IN ('registration','password_reset','verify_existing_email')),
    fingerprint_key_version TEXT CHECK (fingerprint_key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    recipient_fingerprint BYTEA CHECK (octet_length(recipient_fingerprint) = 32),
    recipient_ciphertext BYTEA CHECK (octet_length(recipient_ciphertext) BETWEEN 17 AND 1296),
    recipient_nonce BYTEA CHECK (octet_length(recipient_nonce) = 12),
    encryption_key_version TEXT CHECK (encryption_key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    user_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    credential_version INTEGER CHECK (credential_version >= 0),
    request_id UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','suppressed','expired')),
    created_at TIMESTAMPTZ(3) NOT NULL,
    expires_at TIMESTAMPTZ(3) NOT NULL,
    resolved_at TIMESTAMPTZ(3),
    UNIQUE (id, purpose),
    CONSTRAINT identity_email_requests_times CHECK (
        expires_at > created_at AND (
            (status = 'pending' AND resolved_at IS NULL)
            OR (status IN ('processed','suppressed') AND resolved_at >= created_at AND resolved_at < expires_at)
            OR (status = 'expired' AND resolved_at >= expires_at)
        ) AND (status = 'pending' OR resolved_at IS NOT NULL)
    ),
    CONSTRAINT identity_email_requests_data CHECK (
        (status = 'pending' AND fingerprint_key_version IS NOT NULL AND recipient_fingerprint IS NOT NULL
            AND recipient_ciphertext IS NOT NULL AND recipient_nonce IS NOT NULL AND encryption_key_version IS NOT NULL
            AND ((purpose = 'verify_existing_email' AND user_id IS NOT NULL AND credential_version IS NOT NULL)
                OR (purpose <> 'verify_existing_email' AND user_id IS NULL AND credential_version IS NULL)))
        OR (status <> 'pending' AND fingerprint_key_version IS NULL AND recipient_fingerprint IS NULL
            AND recipient_ciphertext IS NULL AND recipient_nonce IS NULL AND encryption_key_version IS NULL
            AND user_id IS NULL AND credential_version IS NULL)
    )
);
CREATE INDEX identity_email_requests_user_id_idx ON identity_email_requests (user_id);
CREATE INDEX identity_email_requests_pending_expiry_idx ON identity_email_requests (expires_at, id) WHERE status = 'pending';
CREATE INDEX identity_email_requests_pending_recipient_idx ON identity_email_requests
    (fingerprint_key_version, recipient_fingerprint, expires_at) WHERE status = 'pending';

CREATE TABLE identity_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intake_id UUID NOT NULL UNIQUE,
    purpose TEXT NOT NULL CHECK (purpose IN ('registration','password_reset','verify_existing_email')),
    fingerprint_key_version TEXT,
    recipient_fingerprint BYTEA,
    recipient_ciphertext BYTEA CHECK (octet_length(recipient_ciphertext) BETWEEN 17 AND 1296),
    recipient_nonce BYTEA CHECK (octet_length(recipient_nonce) = 12),
    encryption_key_version TEXT CHECK (encryption_key_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    user_id UUID REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    credential_version INTEGER CHECK (credential_version >= 0),
    token_digest BYTEA UNIQUE CHECK (octet_length(token_digest) = 32),
    issued_at TIMESTAMPTZ(3) NOT NULL,
    expires_at TIMESTAMPTZ(3) NOT NULL,
    consumed_at TIMESTAMPTZ(3),
    invalidated_at TIMESTAMPTZ(3),
    FOREIGN KEY (intake_id, purpose) REFERENCES identity_email_requests(id, purpose) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT identity_challenges_recipient_fkey FOREIGN KEY (fingerprint_key_version, recipient_fingerprint)
        REFERENCES identity_challenge_recipients(fingerprint_key_version, recipient_fingerprint)
        MATCH FULL ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT identity_challenges_subject CHECK (
        (purpose = 'registration' AND user_id IS NULL AND credential_version IS NULL)
        OR (purpose <> 'registration' AND user_id IS NOT NULL AND credential_version IS NOT NULL)
    ),
    CONSTRAINT identity_challenges_times CHECK (
        expires_at > issued_at AND (consumed_at IS NULL OR consumed_at >= issued_at AND consumed_at < expires_at)
        AND (invalidated_at IS NULL OR invalidated_at >= issued_at)
        AND (consumed_at IS NULL OR invalidated_at IS NULL)
    ),
    CONSTRAINT identity_challenges_data CHECK (
        ((consumed_at IS NULL AND invalidated_at IS NULL) AND token_digest IS NOT NULL AND recipient_fingerprint IS NOT NULL
            AND ((purpose = 'registration' AND recipient_ciphertext IS NOT NULL AND recipient_nonce IS NOT NULL AND encryption_key_version IS NOT NULL)
                OR (purpose <> 'registration' AND recipient_ciphertext IS NULL AND recipient_nonce IS NULL AND encryption_key_version IS NULL)))
        OR ((consumed_at IS NOT NULL OR invalidated_at IS NOT NULL) AND token_digest IS NULL
            AND recipient_ciphertext IS NULL AND recipient_nonce IS NULL AND encryption_key_version IS NULL)
    )
);
CREATE INDEX identity_challenges_user_id_idx ON identity_challenges (user_id);
CREATE INDEX identity_challenges_recipient_issued_idx ON identity_challenges (fingerprint_key_version, recipient_fingerprint, issued_at);
CREATE INDEX identity_challenges_pending_recipient_idx ON identity_challenges
    (fingerprint_key_version, recipient_fingerprint, purpose, expires_at) WHERE consumed_at IS NULL AND invalidated_at IS NULL;
CREATE INDEX identity_challenges_pending_expiry_idx ON identity_challenges (expires_at, id)
    WHERE consumed_at IS NULL AND invalidated_at IS NULL;

-- Check transient intake scope on insert. The durable foreign key survives intake data erasure.
CREATE FUNCTION protect_identity_challenge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM 1 FROM identity_email_requests r
        WHERE r.id = NEW.intake_id AND r.purpose = NEW.purpose AND r.status = 'pending'
            AND r.fingerprint_key_version = NEW.fingerprint_key_version AND r.recipient_fingerprint = NEW.recipient_fingerprint
            AND NEW.issued_at >= r.created_at AND NEW.issued_at < r.expires_at
            AND (NEW.purpose <> 'verify_existing_email'
                OR (r.user_id = NEW.user_id AND r.credential_version = NEW.credential_version))
        FOR SHARE;
        IF NOT FOUND OR NEW.consumed_at IS NOT NULL OR NEW.invalidated_at IS NOT NULL THEN
            RAISE EXCEPTION 'Invalid identity challenge intake scope' USING ERRCODE = '23514', CONSTRAINT = 'identity_challenges_intake_scope';
        END IF;
    ELSIF (NEW.id, NEW.intake_id, NEW.purpose, NEW.user_id, NEW.credential_version, NEW.issued_at, NEW.expires_at)
        IS DISTINCT FROM (OLD.id, OLD.intake_id, OLD.purpose, OLD.user_id, OLD.credential_version, OLD.issued_at, OLD.expires_at)
        OR (OLD.consumed_at IS NOT NULL OR OLD.invalidated_at IS NOT NULL)
            AND (NEW.consumed_at, NEW.invalidated_at) IS DISTINCT FROM (OLD.consumed_at, OLD.invalidated_at)
        OR NEW.token_digest IS NOT NULL AND NEW.token_digest IS DISTINCT FROM OLD.token_digest
        OR NEW.recipient_ciphertext IS NOT NULL AND (NEW.recipient_ciphertext, NEW.recipient_nonce, NEW.encryption_key_version)
            IS DISTINCT FROM (OLD.recipient_ciphertext, OLD.recipient_nonce, OLD.encryption_key_version)
        OR (NEW.fingerprint_key_version, NEW.recipient_fingerprint) IS DISTINCT FROM (OLD.fingerprint_key_version, OLD.recipient_fingerprint)
            AND (NEW.recipient_fingerprint IS NOT NULL OR OLD.issued_at > clock_timestamp() - INTERVAL '24 hours') THEN
        RAISE EXCEPTION 'Invalid identity challenge transition' USING ERRCODE = '23514', CONSTRAINT = 'identity_challenges_transition';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER identity_challenges_protect BEFORE INSERT OR UPDATE ON identity_challenges
    FOR EACH ROW EXECUTE FUNCTION protect_identity_challenge();

CREATE FUNCTION protect_identity_email_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.status <> 'pending' OR NEW.status = 'pending'
        OR (NEW.id, NEW.purpose, NEW.request_id, NEW.created_at, NEW.expires_at)
            IS DISTINCT FROM (OLD.id, OLD.purpose, OLD.request_id, OLD.created_at, OLD.expires_at)
        OR NEW.status = 'processed' AND NOT EXISTS (SELECT 1 FROM identity_challenges WHERE intake_id = OLD.id) THEN
        RAISE EXCEPTION 'Invalid identity email request transition' USING ERRCODE = '23514', CONSTRAINT = 'identity_email_requests_transition';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER identity_email_requests_protect BEFORE UPDATE ON identity_email_requests
    FOR EACH ROW EXECUTE FUNCTION protect_identity_email_request();

COMMIT;
