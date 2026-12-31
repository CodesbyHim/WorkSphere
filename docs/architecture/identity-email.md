# Account lifecycle email

Identity delivery uses the existing dispatcher, email and webhook queues, provider adapters and workers. Tenant jobs keep their version 1 payloads and stable IDs. Identity jobs use version 2, an explicit identity scope and a kind-specific stable ID. Their durable payloads contain only intake, delivery or webhook identifiers and the supported webhook event type. The dispatcher sends identity work only to the email or webhook queue. Tenant notification, audit and SSE readers retain their organization predicates.

## Transactions and delivery scope

Internal intake creation commits one request and one outbox event. The worker rechecks pending intake and checks deployment reservation admission before opening the issuance transaction. It resolves account eligibility asynchronously, locks the user first when bound, then the recipient and intake, and applies the existing durable recipient limits. Accepted issuance commits the challenge, delivery, encrypted retry copy, send outbox event and terminal intake state together. Unknown, superseded and ineligible requests are suppressed. Resend leaves other valid challenges intact.

Identity delivery has either a matching challenge and purpose or a global credential-mutation audit event and its user. A credential notice records a keyed recipient fingerprint for rechecking at send time. Notice creation belongs in the caller's credential/audit transaction. The caller can use deployment reservation admission before entering that transaction. Recovery and verification proofs are reevaluated against the account, canonical address and credential version just before a send lease is reserved. Registration proofs also recheck canonical account availability. The worker locks the user, recipient and challenge before the delivery and outbox rows, then releases those locks before calling the provider.

Proof links use the trusted frontend origin and fixed fragments at `/register/verify`, `/reset-password` and `/account/verify-email`. Security notices are token-free. The sender, origin, provider and template version are frozen per identity delivery. Incompatible configuration terminates the pending delivery. The AES-GCM retry copy is bound to the challenge, delivery and purpose in its own context. The existing provider adapter gets a stable delivery idempotency key. Verify hosted sender-domain click tracking and link rewriting are disabled before admitting public proof traffic. Provider acceptance and callbacks only update delivery state.

## Retry and retention

Proof emails have a 15-minute delivery deadline and need at least five minutes of proof validity after the configured provider timeout. Notices have a 24-hour deadline. Four total attempts are allowed, with delays of 30 seconds, two minutes and five minutes for definite transient failures. Redis provider admission uses a shared per-provider minute window with initial partitions of 40 attempts for invitations, 20 for password recovery and 20 for other identity mail. Retries use the same partition. Admission failures leave work queued within its durable deadline. An uncertain result or expired sending lease becomes terminal `unknown`. Late results cannot update a different or expired lease.

The email worker erases identity retry secrets on submission, cancellation, failure or uncertainty. Its bounded sweep expires intake and challenges, ends unavailable deliveries, retires quota fingerprints after the rolling window, and compacts aged deliveries. Signed callbacks resolve provider and message ID under the delivery lock, inherit that row's scope, and use the existing global deduplication key. Webhook compaction keeps deduplication tombstones. The database maintenance function retires eligible terminal identity outbox records, then aged unreferenced challenge deliveries, challenges, intake receipts and unused recipient rows. Compacted notice IDs retain deduplication against the source audit event. The runtime role can execute this function and lacks general outbox DELETE permission.

## Local verification and rollout

Apply the migration and runtime-role grants to isolated PostgreSQL first. Use disposable Redis and Mailpit and the existing delivery workers. The identity worker reads `IDENTITY_EMAIL_ENABLED`, which defaults to `false`. `IDENTITY_EMAIL_KEYS` accepts an object with `fingerprints` and `encryption` entries. Each entry has a `currentVersion` and a `versions` object mapping versions to distinct 32-byte base64url keys. Supply key values in ignored local configuration or the deployment secret store.

```powershell
node tests/e2e/run.mjs --integration --integration-file=tests/identity-email.integration.ts
```

Deploy the dispatcher and both email workers with version 2 support before allowing identity producers. Keep public account endpoints gated through the integrated release check. To pause identity traffic, stop producers and set `IDENTITY_EMAIL_ENABLED=false` on the email worker while retaining the keyset and upgraded workers. Keep callback and cleanup processing active. Before removing an old encryption key, deploy overlapping versions and run the existing `email:rotate-secrets` command. That command rotates live invitation and identity delivery copies. Retain old versions while pending intake or registration proofs still reference them. Coordinate fingerprint-version changes after draining active intake, proofs and quota windows.

See the [invitation email runbook](invitation-email.md), [callback lifecycle](email-webhooks.md) and [identity database lock order](identity-database.md) for the shared operational contract.

## Authenticated mailbox verification

Enable the API gate `ACCOUNT_EMAIL_VERIFICATION_ENABLED` only when the API and upgraded email worker have the same enabled identity email settings and keyring. Both gates default off. An authenticated caller posts `{currentPassword}` to `POST /api/v1/auth/account/email-verification/request` and receives `202 {"accepted":true}` after the authorized request. The proof binds the stored address and credential version. The fragment landing page clears the URL and lets the signed-in account explicitly submit the token. `POST /api/v1/auth/account/email-verification/complete` accepts `{token}` and returns `204`. Both operations enforce exact Origin, session-bound CSRF and a 4 KiB JSON limit.

Completion locks the enabled account and current session, consumes the challenge and closes sibling verification work in the same transaction as the mailbox-proof update and global audit. Verification preserves the existing recovery policy. Legacy accounts retain their prior access. Synthetic accounts are ineligible for this flow.

Enable `TRUST_INVITATION_MAILBOX_PROOF` only in an approved production Resend deployment. It records eligibility on new email invitations at issuance. Redeeming a marked invitation by creating the recipient's account records email proof and the verified-email recovery classification. The flag must still be enabled at redemption. Signed-in acceptance preserves existing account metadata. Manual and local email onboarding produce unverified synthetic accounts. Provider callbacks record delivery status only.

## Public registration

`REGISTRATION_ENABLED` defaults to `false` in the API and web. Set it on both for a local registration test. The API and email worker require enabled identity email and the same versioned keys. The web uses its own server setting for the sign-in link and registration pages. Keep the flag off in production until the integrated identity release, supported recovery procedures and first-organization routing have been verified.

Set `REGISTRATION_ALLOWED_RECIPIENTS` on the API and email worker to an optional comma-separated list of up to 100 addresses. Entries use the same trim, lower-case and validation rules as public identity email. Empty or absent leaves the list unrestricted. Malformed entries fail startup. With the Resend test sender, registration also requires `RESEND_TEST_SENDER_RECIPIENT`. Admitted anonymous requests follow the same encrypted intake path. The worker suppresses ineligible intake during issuance and rechecks queued deliveries before reserving a send. The API checks the current restriction at proof check and consumption. Apply settings to both processes together. Proofs rejected under a stricter policy remain subject to normal expiry and single-use checks.

The three JSON POSTs under `/api/v1/auth/registration` require an exact trusted Origin and have a 4 KiB body limit. `request` returns the same `202` for valid addresses regardless of eligibility or recipient throttling. `check` returns an empty `204` for a usable registration proof. `complete` returns `201` after atomically creating the verified global account, closing applicable proofs and intake, and appending a global audit event. An existing browser session blocks completion. The new account signs in through the normal flow and starts without tenant memberships or project and platform privileges.

Use the trusted same-origin web proxy or an explicitly approved ingress. Keep the API privately reachable and unrestricted proxy trust disabled. API per-peer admission uses the socket peer, so traffic through one proxy shares that budget. Before public rollout, configure per-client request limits at the trusted edge, strip untrusted forwarding headers, and verify capacity with the deployed ingress. Keep proof fragments, request bodies, cookies and recipient addresses out of ingress logs and telemetry.

Roll out version 2-compatible dispatcher, email worker and webhook worker before enabling the public producer. Align the worker sender and frontend origin with the API. Unrestricted hosted delivery requires a verified sending domain, disabled link rewriting and click tracking, and verified signed callback handling. Demonstration rollout can use the Resend testing sender with the registered recipient and the same webhook and link controls. [Azure demo activation](../operations/production-deployment.md#manual-demo-activation-on-azure) To stop new registration intake, disable the API and web flags. Keep workers and keys available to finish processing existing identity work within its deadlines.

```powershell
node tests/e2e/run.mjs --integration --integration-file=tests/registration.integration.ts
npm.cmd run build:web
node tests/e2e/run.mjs --registration
```

## Authenticated account settings

`GET /api/v1/auth/account` returns `{ account }` with `id`, `normalizedEmail`, `displayName`, `emailVerifiedAt`, `selfServiceRecoveryAvailable` and `canRequestEmailVerification`. It requires an enabled account and current access session. Organization membership is optional. `PATCH /api/v1/auth/account` accepts only `{ displayName }` and returns the same shape. Names are trimmed and checked for length and unsupported characters. An actual edit and its global `user.profile_updated` audit event commit together. Submitting the stored name returns the current account without generating another event.

`POST /api/v1/auth/account/password` accepts `{ currentPassword, newPassword }`. It confirms the current password, checks the 15–128 character policy and rejects an unchanged password. Profile and password writes require the exact trusted origin, session-bound CSRF, strict JSON with a 4 KiB limit and Redis admission. Profile saves allow 20 requests per account per minute. Password change shares the Argon2 queue, the five-per-account confirmation limit per 15 minutes and the 20-per-minute deployment budget. It allows 10 attempts per minute per transport peer, which may be the shared web proxy. All account responses use `Cache-Control: no-store`.

Password verification and hashing run before the mutation transaction. Inside it, the API locks the account first, then rechecks the enabled account, initiating session and observed credential version. Replacement advances the credential version and database timestamp, revokes every session and outstanding refresh token, invalidates credential-bound proofs and retires pending proof-email work. The global `user.password_changed` audit event and any applicable mail outbox record commit in the same transaction. Success returns `204`, clears the authentication cookies and requires normal sign-in. Losing credential races and revoked sessions return the generic authentication failure. The existing SSE check closes revoked sessions when it next revalidates.

A verified, deliverable account mailbox receives one token-free notice when identity email is enabled, including controlled-recovery accounts. Unverified and synthetic accounts use audit evidence alone. The API can produce notices with `IDENTITY_EMAIL_ENABLED=true` and valid mail settings and keys while all public identity feature gates remain off. Password changes themselves work with identity email disabled. [Controlled recovery](../operations/production-provisioning.md#controlled-account-recovery)

## Public password recovery

`PASSWORD_RECOVERY_ENABLED` defaults to `false` in the API and web. Local verification requires the API and upgraded email worker to share enabled identity email settings and versioned keys. Public rollout requires verified hosted sender and callback settings, disabled link tracking and rewriting, and a trusted ingress with per-client limits. The API uses the socket peer for admission and does not trust arbitrary forwarded addresses.

The three JSON POSTs under `/api/v1/auth/password-reset` require the exact trusted Origin and a 4 KiB body limit. `request` accepts an email and returns generic `202` for valid addresses. When using the testing sender, verification and recovery email and credential notices are deliverable only to the configured test mailbox. Account settings reflect current delivery eligibility. Anonymous reset intake keeps a generic response. The worker issues proofs only for enabled accounts with verified mailbox evidence and explicitly permitted `verified_email` recovery. Platform, operator, synthetic and review-required identities remain on controlled recovery. Legacy accounts need their own approved recovery classification.

`check` accepts a token and returns `204` for a usable, version-bound proof without consuming it. `complete` accepts the token and new password, and returns `204` without authentication cookies. Use a signed-out browser or private window. Completion takes the account lock before challenge and delivery work. It writes the new credential and version, revokes sessions and refresh tokens, closes superseded proofs and queued deliveries, and records one global audit event and one token-free notice in the same transaction. The worker suppresses anonymous reset intake at or before the credential-change timestamp. Provider submissions already under a send lease can finish, and their obsolete proof fails redemption.

Old access tokens fail subsequent authenticated requests and old refresh tokens cannot rotate. Existing SSE connections follow the configured session revalidation interval. Already-authorized requests can finish under their existing transaction rules.

```powershell
node tests/e2e/run.mjs --integration --integration-file=tests/password-recovery.integration.ts
npm.cmd run build:web
node tests/e2e/run.mjs --password-recovery
```

The focused browser run writes only under `test-results/password-recovery-playwright` with traces, screenshots and video disabled.
