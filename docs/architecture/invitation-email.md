# Invitation email and recipient onboarding

The API issues email invitations with `INVITATION_VERIFICATION_MODE=email` and an enabled `EMAIL_PROVIDER`. Mailpit is local only; Resend is the hosted adapter. Other integrations may remain disabled. Production refuses Mailpit and manual account provisioning. Provider credentials belong in local ignored configuration or deployment secrets. The default configuration needs no provider credentials. For Resend's `onboarding@resend.dev` sender, set `RESEND_TEST_SENDER_RECIPIENT` to the registered Resend mailbox on both the API and email worker. Authorized issuance to unsupported recipients returns `503 EMAIL_UNAVAILABLE` before creating the invitation. The worker rechecks queued mail before sending. Provider acceptance is shown separately from delivery.

Issuance requires the existing owner, tenant, enabled-account, Origin and CSRF checks. One transaction inserts the invitation digest, delivery, temporary encrypted token, audit and `email.delivery_requested` outbox event. The event contains only `{deliveryId}`. Email issuance and every production issuance omit `token` from the owner response. The legacy local mode retains its one-time manual token response; provisioning from that token additionally requires the existing explicit development/test flag.

`FRONTEND_ORIGIN` must equal `AUTH_TRUSTED_ORIGIN` and contain only an HTTP(S) origin; production requires HTTPS. Links use `/invitations/accept#<opaque-token>`. Names are escaped in HTML and controls removed from subject/body names. Messages include plain text and HTML, offered role, inviter, organization, 24-hour expiry and unexpected-invitation advice. No attachment, tracking tag or pixel is added. Disable tracking/link rewriting in the hosted provider account before enabling hosted delivery.

## Local setup

Use a disposable migrated PostgreSQL database and isolated Redis when verifying this feature. Do not start workers against a retained database merely to inspect status.

Set these values in an ignored local environment: `EMAIL_PROVIDER=mailpit`, `EMAIL_FROM=worksphere@example.test`, `INVITATION_VERIFICATION_MODE=email`, and equal frontend/auth trusted origins. Generate a fresh key with `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"` and put it in `INVITATION_TOKEN_ENCRYPTION_KEYS` as a JSON object such as `{"local_v1":"<generated-key>"}`. Set `INVITATION_TOKEN_ENCRYPTION_KEY_VERSION=local_v1`. Do not copy key material into logs or tracked files.

Once the intended disposable stores are prepared, `docker compose --profile email --profile outbox up -d --build mailpit api dispatcher email-worker notification-worker` starts local delivery. Compose uses explicit development mode by default for these local API/email services; a deployment must set `NODE_ENV=production` and hosted provider settings. Mailpit SMTP has no published host port in Compose; the UI binds only `127.0.0.1:8025`. Use `MAILPIT_UI_PORT` to change the UI port. No external recipient delivery occurs through Mailpit.

For native workers, build with `npm.cmd run build:api`, then run `npm.cmd run start:dispatcher` and `npm.cmd run start:email-worker` separately. Set `MAILPIT_HOST` and `MAILPIT_PORT` to the isolated local SMTP listener. Stop the services with the same profiles and explicit service names. Do not remove persistent volumes.

The disposable runner includes Mailpit automatically for invitation integration tests:

```powershell
node tests/e2e/run.mjs --integration --integration-file=tests/email.integration.ts
```

It creates fresh PostgreSQL, Redis and Mailpit containers, uses synthetic credentials and removes only its own containers afterward. Mailpit host ports default to 55125/55825 and can be overridden with `E2E_MAILPIT_SMTP_PORT`/`E2E_MAILPIT_HTTP_PORT`. CI uses its own Mailpit service and needs no real provider secret.

## Delivery and recovery

The durable dispatcher routes email events to `worksphere-email`; notification events retain their existing queue. Jobs contain tenant/event IDs and a contract version, with stable queue IDs. The email worker reloads and validates the event, organization, invitation, current sponsor, expiry and stored provider before reserving a send. It uses the existing lock order and releases all transactions before network calls. Attempts and a fresh lease token commit first. The result can update only the same unexpired lease, checked after its row lock is acquired.

`pending` advances to `sending`, then `submitted` after provider acceptance. Submission is not proof of mailbox delivery. Confirmed rate limits/server failures retry at 30 seconds, 2 minutes, 10 minutes, 30 minutes, 2 hours, 6 hours and 12 hours, at most eight submissions and within both invitation expiry and a configurable deadline capped at 23 hours from creation. Retry-After can lengthen a delay only within that deadline. Permanent rejection fails immediately. Resend requests use the same `invitation-<delivery-uuid>` idempotency key, bounded HTTP duration and sanitized status codes; provider response bodies are never logged or stored. See [Resend's idempotency contract](https://resend.com/docs/dashboard/emails/idempotency-keys).

A timeout, ambiguous response, or expired `sending` lease after interruption becomes terminal operational `unknown`. It is never automatically resubmitted. Redis loss or a worker restart is recovered through dispatcher reconciliation and durable rows; duplicate jobs cannot reserve a second live lease. An SMTP Message-ID is stable but does not guarantee exactly-once SMTP delivery. A send already in flight may finish after revocation; acceptance still rejects the link.

Inspect only IDs, state, attempts, timestamps and sanitized error codes using authorized database access. For `unknown`, reconcile provider acceptance without sending again. Signed callbacks can resolve a matching message ID; unresolved outcomes require controlled operator investigation. Do not reset unknown rows to pending or change their idempotency keys. A change to organization/inviter text, sender or frontend origin between retries can cause a provider idempotency-body conflict; it fails safely and requires replacement. Do not edit versioned templates in place.

## Token encryption and rotation

The token has 256 cryptographically random bits. Its existing SHA-256 digest remains the acceptance verifier. The retry copy uses AES-256-GCM, a fresh 12-byte nonce, an appended 16-byte authentication tag and associated data binding tenant, invitation and delivery IDs. The stored key version selects a 32-byte deployment key. Only delivery/rotation code decrypts. The API needs encryption key access; protect both API and worker deployment identities and database roles accordingly. Logical component isolation is not a substitute for secret-store access controls.

Ciphertext is physically deleted in the transaction recording submission, permanent failure or cancellation; acceptance and revocation also remove it. A 30-second worker sweep removes expired or unavailable invitation secrets, including unknown outcomes. Cleanup resumes on startup. Unknown ciphertext survives only while the invitation remains usable. Database backups and WAL can retain deleted ciphertext according to operational retention.

To rotate, deploy a keyset containing old keys plus a new current version to API and worker, then run `npm.cmd run email:rotate-secrets --workspace=@worksphere/api` against the explicitly intended database. Rotation locks bounded batches, authenticates and re-encrypts each row with fresh nonces, and rolls back a batch on authentication/key failure. Verify no live or expired stored row references the old version after cleanup, and that backups requiring it have aged out, before removing an old key. Concurrent writes use the new version; locked rows can be revisited in a later rotation pass. Never print ciphertext or keysets when inspecting progress.

## Recipient API

`POST /api/v1/auth/invitations/provision` requires the trusted Origin and JSON body `{token,displayName,password}`. It permits email-mode invitations, or explicitly gated local legacy offers. Canonical account email, tenant and role are derived exclusively from the locked invitation; clients cannot choose another email. Existing peer/token/recipient/hash rate limits and bounded Argon2id hashing apply. Active browser sessions are rejected.

Account, membership, invitation acceptance and audit commit in one transaction. Existing canonical-email uniqueness and tenant/invitation locks serialize duplicate-account creation, acceptance and revocation. Any failure rolls back all creation effects. Existing accounts use normal sign-in plus `/api/v1/organizations/invitations/accept`, including legacy offers with matching email. Provisioning returns `{provisioned:true}` and no session; normal sign-in is required afterward.

The current frontend supports recipient onboarding and exposes sanitized invitation delivery states. Signed delivery/bounce callbacks, reconciliation and metadata compaction are implemented and tested; a hosted invitation was delivered and reconciled through Resend. Operator recovery interfaces and production deployment/monitoring remain follow-up work.
