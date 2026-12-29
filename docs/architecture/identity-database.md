# Identity and tenancy database

Express owns the PostgreSQL 17 schema and its migration history. Migration 1 stores global identity, organization membership, invitation state, session token lineage and security history. Organization and membership APIs use that schema without modifying the applied migration.

## Organization and membership APIs

Version 1 routes under `/api/v1/organizations` require an authenticated cookie session. Writes also require the trusted Origin, JSON and the session-bound CSRF proof. Active members can read their own organizations. Owners administer their organization and its members. Foreign, removed and missing resources return 404. An active member without the required permission receives 403. Errors use the standard request-ID envelope.

| Method and path relative to `/api/v1/organizations` | Contract |
| --- | --- |
| `GET /` | Organization discovery returns `{data,nextCursor}` in UUID order with a default limit of 50 and maximum of 100. Each row includes `id`, `name`, `slug`, `createdAt` and the caller's `membership: {id,role}`. Resend the opaque `nextCursor` with the same page size and account. |
| `POST /` | An enabled account submits `{name}` and receives 201 with `{organization}`. Creation canonicalizes the name into a globally unique slug and commits the initial owner membership and creation audit together. |
| `GET /:organizationId` | Returns `{organization}` with `id`, `name`, `slug`, `createdAt` and only the caller's `membership: {id,role,joinedAt}`. |
| `PATCH /:organizationId` | An owner submits at least one of `{name,slug}` and receives the same projection as detail. Name is trimmed and limited to 120 characters. A submitted slug is trimmed, limited to 100 characters and canonicalized to lowercase ASCII letters, digits and hyphens. Invalid values return 400 and a duplicate slug returns 409. |
| `GET /:organizationId/memberships` | Owner-only `{data,nextCursor}`. Each row has `id`, `role`, `joinedAt`, `enabled` and `user: {displayName,normalizedEmail}`. Active memberships of disabled accounts appear with `enabled: false`. Removed memberships are excluded. |
| `PATCH /:organizationId/memberships/:membershipId` | Owner submits `{role,expected}`. Returns `{membership: {id,role,joinedAt}}`. Owners can choose manager, member or auditor for another membership. Repeating its reviewed current role is a no-op. |
| `DELETE /:organizationId/memberships/:membershipId` | Owner submits JSON `{expected}` and receives 204 on success. |
| `POST /:organizationId/ownership-transfer` | Owner submits `{membershipId,password,expected: {actorMembershipId,actor,target}}`. Returns `{membership: {id,role,joinedAt}}` for the successor. |

The membership directory applies optional case-insensitive literal `search` over display name and canonical email and optional `role` before taking a page. Search is limited to 120 characters and trimmed. Supply an integer `limit` between 1 and 100 or use the default of 50. Rows sort by ascending membership UUID. Send the opaque `nextCursor` with the same organization, normalized search, role and limit until it is null. The API verifies the cursor scope for discovery, membership and invitation lists. Malformed, foreign and incompatible cursors return 400 `INVALID_QUERY`. Start again from the first page if a saved cursor is rejected.

Settings and membership writes use the organization row lock and recheck authority after share-locking relevant accounts. Each reviewed value (`expected` for role/removal and `actor` and `target` for transfer) has `{role,joinedAt,enabled}`. Use the directory timestamp and the exact values reviewed. For the actor in a transfer, use the caller's membership from organization detail and `enabled: true`. A mismatch returns 409 `STALE_MEMBERSHIP` and requires a fresh review. These preconditions compare current values and can miss an intervening edit restored to the same values. Direct self-demotion is rejected. Self-removal share-locks the active owner accounts in stable order and requires another enabled owner to remain.

Transfer checks the current owner's password with bounded Argon2id before holding the tenant write lock. The transaction locks and rechecks the active session and both accounts, compares the current password verifier and reviewed memberships, promotes a different enabled member and demotes the actor to manager. Other owners retain their roles. Transfer attempts are limited to five per account per minute through Redis. Bad credentials use the generic 403 `CREDENTIAL_VERIFICATION_FAILED`; throttling returns 429 with `Retry-After` and limiter or verifier unavailability returns 503.

Role changes preserve explicit project grants and existing task assignments. The new role governs subsequent actions and assignment eligibility. Membership removal ends grants, deletes team roster rows and clears affected open-task assignments with task activity and outbox events. Other organizations and global sessions remain available to the user. Role changes, removals and transfers commit their audit records before publishing a tenant-scoped `access.changed` hint.

## Invitation APIs

| Endpoint | Authorization and contract |
| --- | --- |
| `POST /api/v1/organizations/:organizationId/invitations` | Current owner with session-bound CSRF. Accepts `{email,role}` for manager, member or auditor. Returns 201 with `{invitation,invitationOrigin}` for email delivery and all production modes. Legacy development/test issuance additionally returns `token` once. `invitationOrigin` comes from the configured trusted origin. |
| `GET /api/v1/organizations/:organizationId/invitations` | Current owner. Accepts `limit` and an opaque `cursor` from the same organization and page size. Returns `{data,nextCursor}` with recipient, role, sponsor membership ID and display name, timestamps, and effective state. |
| `DELETE /api/v1/organizations/:organizationId/invitations/:invitationId` | Current owner with session-bound CSRF. Returns `{invitation:{id,state}}` on revocation of an unexpired pending row. |
| `POST /api/v1/organizations/invitations/accept` | Signed-in account with matching canonical email and session-bound CSRF. Accepts `{token}` and returns `{membership:{organizationId,membershipId,role}}`. |
| `GET /api/v1/auth/invitations/capabilities` | Returns deployment-level `{manualProvisioning}`. The response is independent of identity and invitation. |
| `POST /api/v1/auth/invitations/provision` | Available for email-verified invitations, or legacy invitations under the explicit development/test policy. Requires the configured origin and JSON. Accepts exactly `{token,displayName,password}`. Returns 201 with `{provisioned:true}` and issues no session cookies. The recipient signs in through the normal login flow. |

New manual invitations last 24 hours. Older invitations retain their stored expiry. The directory displays historical pending rows with elapsed expiry as expired and projects pending offers with ineligible sponsors or roles as revoked. The existing partial unique index permits one stored pending row per organization and canonical email. Issuance rejects active members and duplicate usable offers. An owner issuing a replacement resolves an expired or invalid previous offer in the same transaction.

Tokens contain 256 random bits and PostgreSQL stores SHA-256 digests. Both redemption paths lock the organization and relevant account and invitation rows, then check pending state, expiry, eligible role, and active, enabled owner sponsorship. Removing or demoting an owner, including through transfer, revokes their pending offers in the authority transaction. Acceptance preserves an existing active membership and returns 409. A removed membership can be restored with the offered role. Ended project grants and removed team roster entries stay ended. The final consumption checks PostgreSQL time again and commits membership and audit together. Access hints are published after commit.

Account setup derives canonical email, organization and role from the invitation. It rejects active and refreshable browser sessions without rotating credentials. Argon2id hashing runs before the write transaction within the shared bounded password work queue. PostgreSQL's canonical email index arbitrates concurrent account creation across tenants. A uniqueness conflict leaves the losing offer available for signed-in acceptance. Account creation, membership, consumption and audit commit together. Setup uses a generic 409 for unusable offers and existing accounts, including disabled accounts. There is no public registration route.

Set `AUTH_ALLOW_MANUAL_INVITATION_PROVISIONING=true` only with explicit `NODE_ENV=development` or `NODE_ENV=test`. The default is `false`, and startup rejects the enabled setting in production. Email-mode issuance marks new offers `email`, stores only the verification digest on the invitation, and atomically creates delivery metadata, an AES-256-GCM encrypted retry token and an identifier-only outbox event. Existing offers retain `legacy` and can still be accepted by matching signed-in accounts. Legacy offers cannot provision production accounts. New-account provisioning requires the emailed bearer token and takes its email exclusively from the locked invitation. See [invitation delivery](invitation-email.md) for provider behavior, key rotation and recovery. The current frontend still exposes account setup only under the manual capability; production onboarding UI is separate work.

Issuance and signed-in acceptance use Redis budgets per account, with additional tenant and token budgets respectively. Setup limits requests by transport peer and token digest, then applies a keyed recipient limit and a global hash budget. The web proxy does not forward a trusted end-user address, so the peer budget is shared by requests from that proxy. Limits return 429 with `Retry-After: 60`. Limiter failure returns 503 before the protected operation. Invitation credentials and passwords are excluded from audit details and error payloads.

## Organization authorization foundation

`authorization/policy.ts` defines the approved owner, manager, member and auditor roles. Only an owner can manage organization settings, invitations, roles, teams, project creation and archive, explicit project grants, and organization security audit. All four roles can view their own membership. The platform administrator flag grants none of these tenant capabilities; a platform administrator needs an independent active membership. These capabilities are service policy names, not client claims or a new database permission system.

`createOrganizationAuthorization` resolves each request against PostgreSQL using user ID, organization ID, unremoved membership, enabled user and unarchived organization. It never accepts a client role or permission. A missing or inaccessible organization returns the same 404, and an active member lacking a capability receives 403. Authentication failures return 401. Errors use the normal request-ID envelope. Invalid UUIDs fail closed. The reusable authentication and organization middleware place verified context in `res.locals`.

The invitation lookup demonstrates resource scoping: authorize the caller first, then query by both invitation ID and verified organization ID. A foreign invitation and a missing invitation both return 404. Future repositories must apply the same tenant predicate to lists, counts, cursors, nested resources and mutations. A checked context is a snapshot, so mutation services must recheck and lock the actor's membership and relevant grants inside the write transaction. Do not use a previous request's context to authorize later writes. Revocation and role changes take effect on the next authorization query, without waiting for JWT expiry.

Project and team persistence begins in migration 2. Migration 3 adds milestones, tasks, activity, and the outbox. Owners' organization capability to create/archive projects or manage grants does not by itself grant access to arbitrary project content. Team and project services enforce active membership, tenant/project scope, explicit grant checks and serialized writes. Team membership alone grants no project access. PostgreSQL RLS remains deferred under the approved architecture.

## Teams and project access foundation

Migration 2 adds `teams`, `team_memberships`, `projects`, and `project_memberships`. Teams and projects belong to one organization and expose `(organization_id, id)` keys. Roster and grant rows use compound foreign keys to the resource and organization membership, so a row cannot connect tenants. Project access exists only as an explicit project membership row; team roster membership creates no grant. Teams have unique canonical names per organization, projects have unique keys per organization, and archive timestamps preserve identities. Team roster rows are removed on departure; project grants retain `ended_at` history. All references use `ON DELETE RESTRICT`.

### Team and project API

The versioned routes are mounted under `/api/v1/organizations/:organizationId` and require the existing cookie session and CSRF contract for mutations:

| Method and path | Operation and access |
| --- | --- |
| `POST /teams`, `GET /teams`, `GET /teams/:teamId`, `PATCH /teams/:teamId` | Create/list/read/update teams. Active tenant members can list/read; only owners can create/update (`teams.manage`). |
| `POST /teams/:teamId/memberships`, `GET /teams/:teamId/memberships`, `DELETE /teams/:teamId/memberships/:membershipId` | Enroll/list/remove roster members. Enrollment/removal requires owner permission and an active membership in that same organization. |
| `GET /teams/:teamId/eligible-members` | Owner-only directory of active, enabled organization members who are outside the specified roster. |
| `POST /projects`, `GET /projects`, `GET /projects/:projectId`, `PATCH /projects/:projectId` | Create/list/read/update/archive projects. Only owners create. Creator receives an explicit initial project grant. All project reads and updates require an active organization membership and active explicit grant. Owners and managers with grants can update titles; only owners with grants can archive. |
| `POST /projects/:projectId/grants`, `GET /projects/:projectId/grants`, `DELETE /projects/:projectId/grants/:membershipId` | Explicitly grant, list and revoke project access. Only owners can manage grants; targets must be active tenant memberships. Regranting an ended grant reuses its durable row and resets its grant time. |

### Project access and assignment

Under `/api/v1/organizations/:organizationId/projects/:projectId`, the following directories return `{data,nextCursor}` by ascending membership UUID. Search matches a literal, case-insensitive display-name substring across all eligible rows. Send `search` (up to 120 characters), `limit` (1–100, default 50) and the previous page's opaque `cursor`. Signed cursors bind the endpoint, active filter, organization, project, trimmed search and limit. Malformed or mismatched cursors return 400 `INVALID_QUERY`. No directory returns email.

| Read | Access and fields |
| --- | --- |
| `GET /grants` | Owner only. Includes ended grants and supports archived project history. Add `active=true` for current grants to active memberships. Each row has `memberId`, `grantedAt`, `endedAt`, and `member: {role,user: {displayName,enabled}}`. |
| `GET /grant-candidates` | Owner only. Enabled active organization members without a current project grant, including auditors. Returns `memberId`, `displayName` and `role`. |
| `GET /assignees` | Owner or manager with explicit project access. Same candidate fields for enabled active owners, managers and members with current grants. Both candidate routes require a live project. |

Grant administration is an organization capability. An active owner who knows a live project ID can restore access through the API even when no owner has a project grant. The workspace only discovers granted projects. Revoking the last owner grant can therefore remove the project from every owner's view. A recovery directory or a last-grant restriction would require a separate policy decision.

`POST /grants` accepts `{membershipId}` and returns 201 with `{grant: {projectId,memberId,active,grantedAt}}`. Duplicate active access returns 409. Foreign, removed or disabled targets return 404. **Client change** — replace old UUID grant cursors and send `{expectedGrantedAt}` on DELETE using the exact UTC timestamp with milliseconds from the reviewed grant. Missing or malformed preconditions return 400. A missing or replaced active grant returns 409. Refresh and review before retrying. Success returns 204. Regrant advances the timestamp on the same row. Audit records retain prior actions.

Grant and assignment writes take the organization lock before ordered account share locks. They recheck authority and eligibility under lock. Revocation ends only the selected grant and unassigns open, unarchived tasks in that project. Each cleanup increments the task version and commits activity and outbox together with the grant change and audit. Completed assignments and unrelated memberships remain intact. Task detail, creation and edit responses include `assignee.member.user.displayName` when assigned. This current display name identifies an existing assignment even when ineligible for a new one. It is not a historical name snapshot.

### Team directories and updates

Team directory, roster and eligible-member pages return `{data,nextCursor}` in ascending UUID order. The optional `search` performs a case-insensitive literal substring match on the team name or member display name. Search is limited to 120 characters and trimmed. The default `limit` is 50 and the supported range is 1–100. Use the opaque cursor with the same endpoint, organization, team where applicable, search and page size. Malformed and incompatible cursors return 400 `INVALID_QUERY`. Pagination continues from the last UUID even if the boundary row no longer matches.

Team data queries enforce active membership in their selection predicates. The eligible-member query also checks owner authority when selecting candidates, so a role change after the initial access check prevents candidate rows from being returned.

Team rows expose `id`, `organizationId`, `name`, `createdAt` and `rosterCount`. The count includes disabled accounts with active organization memberships. Roster rows expose `memberId`, `joinedAt` and `member: {id,role,enabled,user: {displayName}}`. Eligible-member rows expose only `id`, `role` and `user: {displayName}`.

Creation accepts `{name}` and returns 201 with `{team}`. Renaming requires `{name,expectedName}`, using the exact name the owner reviewed, and returns 200 with `{team}`. Names are trimmed, limited to 120 characters and unique within the tenant by canonical lowercase value. Duplicate names return 409 `TEAM_NAME_TAKEN`. A stale rename returns 409 `TEAM_CHANGED`. The name precondition compares current values and cannot detect an intervening rename that restored the original value.

Enrollment accepts `{membershipId}` and returns 201 with `{membership: {teamId,memberId,joinedAt}}`. Removed, disabled and foreign targets return 404. A duplicate enrollment returns 409 `TEAM_MEMBER_EXISTS`. Removal accepts a JSON object with optional `expectedJoinedAt` from the reviewed roster row and returns 204. A replaced assignment with a different join timestamp returns 409 `TEAM_ROSTER_CHANGED`. Removal affects only the selected roster entry. Organization membership, other rosters, independent project grants and task assignments are preserved.

Team writes serialize against membership changes with the organization row lock. Account share locks protect actor availability and enrollment eligibility through commit. Accepted changes and their audit records commit together, then publish a tenant-scoped `teams.changed` hint. Existing roster entries for disabled accounts remain visible with their availability marked.

All resource reads include the organization predicate; inaccessible or foreign resources return the same 404. Active members without the required organization permission receive 403. Platform administrator status grants no tenant or project access. An auditor with a grant can read but cannot update; a member with a grant can read, with status-only edits available on their assigned tasks. A team roster never grants project access.

A project PATCH with `archive: true` requires an owner with an active project grant and records `project.archived`. Archived projects disappear from normal project lists and detail, milestone, and task endpoints. Owners retain access to grant history through the grant listing.

Every write locks the organization row and rechecks the actor, target membership, resource and (for project edits) active grant inside one PostgreSQL transaction. Project creation and its creator grant commit together. Team roster changes, explicit grants/revocations and project changes commit with allowlisted audit events. Removing an organization member deletes team roster rows and ends active project grants in the same transaction as membership removal; reactivating that stable membership does not restore either relationship. A future explicit grant is required. These services do not alter migration 2.

## Password and credential services

New passwords must contain 15–128 Unicode characters. They are used exactly as supplied: no trimming, case conversion or truncation. `hashPassword` produces Argon2id PHC verifiers with an independent 16-byte random salt, 19,456 KiB memory, two iterations and one lane. The API pins `argon2` 0.45.2 and verifies the native package in its compiled Linux image. Stored verifiers are checked for type, format and bounded cost before native verification; malformed verifiers fail closed. Hashing and verification share a queue with at most two native jobs running and 16 waiting. Excess work receives a capacity error.

The internal credential service trims and lowercases email before a Prisma lookup. It checks the password and rejects disabled users. Unknown users run a synthetic dummy verifier to reduce timing-based enumeration. Unknown users, wrong passwords, locked fixture verifiers and disabled users all produce the same generic authentication failure. The verifier returns the observed credential version separately from the safe identity fields used by the API.

The account identity migration sets existing users to `legacy` origin, `review_required` recovery policy and credential version zero. Email verification and credential-change timestamps are null. Existing email addresses, password verifiers, memberships and sessions retain their stored values. PostgreSQL checks paired email proof fields, supported metadata values, nonnegative credential versions and proof for public-registration identities. New operator-provisioned accounts use `operator` origin. New seed, demo and manual invitation accounts use `synthetic` origin. Both use `operator_only` recovery policy. Existing email invitation flows leave account proof unset.

### Account and session lock order

Password verification runs before the transaction. Login takes a PostgreSQL `FOR SHARE` lock on the user, then checks enablement and the verified credential version before creating the session, refresh token and audit event together. Refresh and logout resolve the session owner with a read when needed, then lock the user `FOR SHARE` and the scoped session `FOR UPDATE`. They recheck session and token state before writing refresh tokens or audit events. Independent sessions can share the user lock.

Ownership transfer locks the organization first, then the actor and target user rows `FOR SHARE` in user ID order, then the actor session `FOR SHARE`. It rechecks the session, reviewed membership state and credential version before changing ownership. Credential writers that revoke sessions must update or exclusively lock the user first, then lock affected sessions before writing refresh tokens and audit. The development demo provisioner increments the credential version and records the database change time when replacing its password verifier. Existing demo sessions retain their established behavior.

The five account lifecycle audit actions for email verification, password reset, password change, profile update and recovery policy change are allowed in the global audit log. PostgreSQL rejects tenant-scoped events with those actions. The tenant audit contract remains scoped to organization and project activity.

### Identity proof persistence and admission

PostgreSQL stores three identity purposes: registration, password reset and existing-account email verification. Intake stores an encrypted canonical recipient while pending. Verification intake also binds the authenticated user and observed credential version. Anonymous reset intake remains unbound until issuance. A request can issue one challenge, and the database verifies its purpose, recipient and verification account against the pending intake. Terminal intake keeps the request and correlation IDs, purpose, state and timestamps. Apply the runtime-role grants after running the migration.

Challenges store the purpose-separated SHA-256 digest of a canonical 32-byte token. The issuer returns the opaque token in memory for the future delivery transaction. AES-GCM binds encrypted recipients to the row ID, purpose and intake or challenge context. Only live registration challenges retain encrypted recipient data. Consuming or invalidating a challenge clears the digest and ciphertext. The versioned recipient HMAC stays available for the rolling reservation window. Keep fingerprint and encryption keys separate. Retain overlapping decryption and fingerprint key versions for live data, and drain active intake, proof and quota windows before switching the fingerprint version used for new admission.

The caller owns the transaction. Account-bound issuance and completion lock the user first with `FOR NO KEY UPDATE`, then the recipient and the intake or challenge. Registration serializes through the recipient lock. Terminal intake expiry acquires only the intake lock. Issuance rechecks the database clock, current user, recipient and credential version after locking. Completion additionally checks the bound user and conditionally consumes the exact unexpired digest. Reset requires a verified recovery-eligible account and an intake newer than any recorded credential change. The point-in-time proof check is suitable for admission before password work. Commit authorization comes from consumption in the same transaction as the future account mutation. Keep Redis admission, Argon2id work and provider calls outside those transactions.

Configure the internal components with the validated overrides to `createIdentityChallengePolicy`. Redis atomically checks each group of counters and charges it only when every budget admits the operation. Counters expire after the listed window from their first admitted event. PostgreSQL enforces rolling recipient reservations across purposes, including reservations for proofs that have since been consumed or invalidated.

| Control | Default |
| --- | --- |
| Proof lifetime | Registration and verification 60 minutes, reset 30 minutes |
| Pending intake | 10 minutes |
| Recipient issuance | 90 seconds between reservations per purpose, three live proofs per purpose, three reservations per rolling hour and six per rolling day across purposes |
| Anonymous intake | 10/minute and 30/hour per transport peer, 120/minute deployment-wide, six/hour per recipient |
| Proof | 20/minute per peer, five completions per token per 15 minutes, six per recipient or account per 15 minutes after the cheap proof check |
| Password work | 20 Argon2id operations/minute deployment-wide and five confirmations per account per 15 minutes. Charge each hash or verification separately and reuse the existing password pool. |
| New delivery reservations | 30/minute and 500/day deployment-wide. The future worker can check this admission before opening the reservation transaction. |

Redis admission errors fail closed. Use the socket peer for transport admission. Public release requires the ingress to strip client-supplied forwarding headers, isolate the upstream API and accept a client address only from the known proxy path. Endpoint wiring, provider-attempt budgets, delivery retries and scheduled expiry and retention cleanup belong to the delivery and account integrations. Cleanup must keep recipient rows through active requests, proofs and their rolling quota windows.

## Authentication and browser contract

`POST /api/v1/auth/login` accepts JSON `{ "email": "...", "password": "..." }` and returns `{ "user": { "id", "normalizedEmail", "displayName", "platformAdmin" } }`. `POST /api/v1/auth/refresh` and `POST /api/v1/auth/logout` accept an empty JSON object and return 204. `GET /api/v1/auth/me` returns the same safe user shape. All auth responses use `Cache-Control: no-store`; tokens never appear in JSON. Errors use the API's `{ error: { code, message, requestId } }` format. Authentication failures are generic 401; rate limits return 429 with `Retry-After: 60`; Redis failure returns a safe 503 and blocks authentication.

The API sets `ws_access` as an HttpOnly, SameSite=Lax cookie on `/api` for 15 minutes, `ws_refresh` as an HttpOnly, SameSite=Lax cookie on `/api/v1/auth` until the session's absolute deadline, and a readable `ws_csrf` cookie on `/`. Production cookies are Secure. Send credentialed browser requests from the exact `AUTH_TRUSTED_ORIGIN`, with JSON content and the `ws_csrf` value in `X-CSRF-Token` for cookie-authenticated mutations. Login requires the trusted Origin and JSON content type. CORS handles valid preflight requests before authentication across `/api/v1` and grants credentialed access to the configured origin only. Actual mutations still check Origin and CSRF. Set `AUTH_TRUSTED_ORIGIN` without a trailing slash. The SameSite=Lax cookie policy requires the frontend and API to be same-site.

The frontend must use **single-flight refresh**. Share one in-progress refresh promise among requests in a browser session and retry pending API calls after it completes. A spent credential submitted for refresh is treated as reuse, including a near-simultaneous duplicate. Reuse revokes the session and active refresh credential. Send users to sign-in after this failure. Logout uses a valid access cookie or falls back to a live, unspent refresh credential under the session lock. Both paths require session-bound CSRF proof, revoke the session, and clear cookies. Logout issues no new tokens. `POST /api/v1/auth/refresh/logout` also accepts cookies issued with the former refresh-only path. Login and refresh clear that legacy cookie when issuing the current one. `me` checks JWT claims and current session and user state.

Access JWTs use pinned `jose` 6.2.18, HS256 only, a separate random 32-byte-or-larger base64url `AUTH_JWT_SECRET`, issuer `worksphere-api`, audience `worksphere-web`, subject, session ID, unique JWT ID, issue time and expiry. Refresh credentials contain 32 random bytes; PostgreSQL stores only their SHA-256 digests. Sessions expire seven days after creation, and rotation preserves that deadline. Rotation locks the session row, consumes the current token and inserts one successor in a transaction. Reuse revocation is returned as a transaction result and committed before the 401 response. Audit events record creation, revocation and reuse without secrets. Rate limits use Redis atomic minute buckets: login 20 attempts per source IP and 10 per canonical-email hash; refresh 60 per source IP. The API trusts the socket IP, not arbitrary forwarded headers. Use a trusted proxy configuration only after reviewing its deployment boundary.

## Implemented relationships

This diagram focuses on identity, sessions, and audit events. The sections below cover project, work, and processing relationships. The [Prisma schema](../../services/api/prisma/schema.prisma) includes [task comment storage and its scoped API](task-comments.md), durable notifications, provider integrations and attachment metadata.

```mermaid
erDiagram
    USERS ||--o{ MEMBERSHIPS : joins
    ORGANIZATIONS ||--o{ MEMBERSHIPS : contains
    ORGANIZATIONS ||--o{ INVITATIONS : issues
    MEMBERSHIPS ||--o{ INVITATIONS : sponsors
    MEMBERSHIPS o|--o{ INVITATIONS : accepts
    USERS ||--o{ AUTH_SESSIONS : opens
    AUTH_SESSIONS ||--o{ REFRESH_TOKENS : groups
    REFRESH_TOKENS o|--o| REFRESH_TOKENS : succeeds
    ORGANIZATIONS o|--o{ AUDIT_EVENTS : scopes
    USERS o|--o{ AUDIT_EVENTS : acts
    MEMBERSHIPS o|--o{ AUDIT_EVENTS : authors
```

| Record | PostgreSQL guarantee | Application responsibility |
| --- | --- | --- |
| User and organization | Unique canonical email and slug. Writes must supply trimmed, lowercase email without whitespace. Platform administrator is a global flag. | Normalize email on entry. Verify user identity, email syntax and credential hashes. A platform administrator needs a separate authorized membership to read private tenant content. |
| Membership | Unique organization/user pair, stable user and tenant identity, restricted role values. Foreign keys preserve referenced history when a member leaves. | Check active user, organization and membership on each request. Lock the organization for transfer, demotion or removal, and commit the successor owner and audit entry together. Protect each tenant's last active owner when disabling a global user. |
| Invitation | Sponsor and optional accepter reference (organization, membership). State checks require the accepter on acceptance. Unique 32-byte token digest and one pending offer per canonical address per organization. | Generate and hash an unpredictable token. Verify identity, email, expiry and authority and consume the offer atomically. Explicitly resolve an expired pending offer before reissue. |
| Session and refresh token | One session belongs to one user. Unique digest, same-session predecessor, immutable lineage, one successor per predecessor, and at most one unspent token per session. | Persist only a digest of a high-entropy token. Lock the user before the session, consume the current token and insert its successor atomically. Revoke on reuse and retain spent digests throughout the applicable session lifetime and reuse-detection window. A 32-byte check validates representation. The issuing service must perform the hashing. |
| Audit event | Member actors require both tenant and scoped membership. User/platform actors require a global user. System events carry neither actor FK. Global actions are allowlisted. A trigger rejects UPDATE, DELETE and TRUNCATE, including owner-issued ordinary DML. | Derive the actor, subject and tenant from the authorized mutation, allowlist details and commit the event with the change. Use a separate runtime login with SELECT/INSERT on audit and without DDL or table ownership. A privileged administrator can alter triggers. |

Tenant FKs enforce relationship integrity. Scoped queries must independently enforce read and write permissions, including on nested resources. PostgreSQL RLS is deferred. Hard deletes and key updates on referenced rows are restricted. Membership removal preserves the original author reference.

Owners control explicit project membership. Managers operate in granted projects, auditors have read-only access to authorized projects and activity, and members with explicit grants can update the status of their assigned tasks. Task comments and private attachments are implemented. Team membership grants no project access. Tasks have one assignee and at most one subtask level. Durable event and recipient deduplication records must survive the supported replay window. Migration 4 provides durable notification targets. The notification worker processes those targets.

## Milestones, tasks, activity and outbox (migration 3)

Migration 3 adds `milestones`, `tasks`, `activity`, and `outbox_events`. Milestones and tasks carry organization and project IDs; compound foreign keys prevent linking a task to another project's milestone, parent, or assignee. Assignment also requires an active direct project grant, active eligible membership (`owner`, `manager`, or `member`) and enabled user when assigned. Ending a grant or membership unassigns open work in the same transaction and records versioned activity and outbox events. A deferred constraint trigger rejects a second subtask level, including multirow writes; task identity and parent cannot change.

Task status uses the PostgreSQL/Prisma `task_status` enum: `TODO` (default), `IN_PROGRESS`, `IN_REVIEW`, `DONE`, `BLOCKED`. Priority uses `task_priority`: `LOW`, `MEDIUM` (default), `HIGH`, and `URGENT`. Both are required. `DONE` requires `completed_at`, and other statuses require it to be null. Creation accepts a validated initial status and sets completion time for `DONE`. Existing-task edits permit any distinct status transition. Entering `DONE` sets completion time; leaving it clears completion time. `version` starts at 1 and is exposed in task reads.

The versioned task edit endpoint is `PATCH /api/v1/organizations/:organizationId/projects/:projectId/tasks/:taskId`. Its strict JSON body requires positive safe integer `expectedVersion` and at least one of `title` (trimmed, 1–200 characters), `description` (up to 10,000 characters), `status`, `priority`, `dueOn` (valid ISO calendar date or null), `milestoneId` (same-project active milestone UUID or null), or `assigneeId` (active eligible direct project member UUID or null). Tenant, project, task identity, parent, version increment and completion timestamp are server controlled. Owners and managers with active explicit project grants can edit these fields. **Member write policy:** a member with an active grant can change only `status` on a task currently assigned to that member; a mixed request with another field is denied in full. Auditors cannot mutate tasks. Platform administrator status adds no project access. Any distinct valid status transition is permitted; an unchanged status is a no-op.

The mutation transaction locks the active organization row, rechecks active identity, membership, grant, project and scoped task, validates affected references, then performs one conditional update matching organization, project, task, `archived_at IS NULL` and `version = expectedVersion`. A successful state change increments the version exactly once and writes `task.updated` activity and a matching outbox event before commit. The activity delta records old and new values. An authorized visible task with a stale version returns HTTP 409 `{ "error": { "code": "CONFLICT", "message": "Task has changed. Reload it and reconcile your draft.", "requestId": "..." } }`; it does not return private task data, alter state or write an event. The client retains its draft and reloads through the authorized GET route. Missing or inaccessible scope returns 404; permitted scope with a forbidden operation returns 403. A request whose fields already equal current values, with the current expected version, returns 200 with the existing task and version, without activity or outbox. Repeating a prior request with its spent version returns 409 even if the values now match. Activity's unique task/version key and outbox's unique organization/activity/kind key deduplicate accepted event identities. Outbox dispatch and notification delivery run in separate processes after commit.

### Milestone and task API authorization

Versioned endpoints are mounted under `/api/v1/organizations/:organizationId/projects/:projectId`: `POST/GET /milestones`, `GET/PATCH /milestones/:milestoneId`, `POST/GET /tasks`, and `GET /tasks/:taskId`. Task and milestone lists order by ascending UUID and expose an opaque signed `nextCursor`. Each cursor binds the organization, project, resource, filters and page size. Pass it back with the same query until `nextCursor` is null. The default limit is 50 and the maximum is 100. Raw UUID cursors and mismatched or invalid cursors return HTTP 400 `INVALID_QUERY`. Clients holding old cursors should restart at page one. A page starts after the signed UUID even when the boundary row has since changed. Task filters are `status`, `priority`, `assigneeId`, `milestoneId`, `parentId`, and `overdue` (`true` or `false`). The three ID filters also accept `none` or `null` to select unassociated tasks. Overdue means incomplete with a due date before the current UTC date. Task list and detail responses include the version and the same display-name projection for the current assignment.

Every list, detail and nested operation checks active organization membership and an active explicit project grant. All four organization roles can read all milestones and tasks in that project. Team enrollment and platform administrator status grant no implicit access. Owners and managers with project access can create/update milestones and create tasks/subtasks with an eligible assignee. Auditors are read-only; members cannot create. Milestone creates accept a trimmed title (1–200 characters) and optional ISO calendar date or null. PATCH accepts either or both fields. Updates recheck scope in a serialized transaction. Milestones have no independent lifecycle status or optimistic version precondition. Later writes to the same field win. Tenant, project and identity fields are never accepted from the body. Task creation validates same-project milestone/parent references, one-level subtask depth and active eligible assignees (`owner`, `manager`, `member`).

Task creation and editing check scoped authorization before acquiring the organization lock and repeat the authoritative checks inside the transaction. Task creation commits the task, `task.created` activity and outbox event atomically. Revoking a project grant or removing a membership unassigns open tasks in that same serialized transaction, increments their versions and writes `task.assignment_revoked` activity/outbox pairs. Completed tasks preserve their historical assignee. Reopening revalidates the effective assignee and returns 400 when an ineligible assignee would remain. Include an explicit unassignment or eligible replacement in the same versioned edit. Activity preserves the old completion timestamp and any assignment change. Milestone writes have no task-activity side effect.

Activity is append only for the runtime writer and by trigger. A tenant/project-scoped task reference and member actor protect attribution; at most one activity row can claim each task's accepted version. Outbox rows reference an activity in the same tenant and have a stable event UUID and unique `(organization_id, activity_id, kind)` identity. Their identity and payload are immutable. The dispatcher uses retry count, next attempt, lease token/deadline, terminal timestamp and sanitized error code with the existing indexes for actionable events and expiring leases. Task status/project, assignee/deadline, overdue, parent, milestone and project/task activity history indexes support scoped reads. See the [dispatcher state transitions](workflows-and-realtime.md#outbox-and-worker-contract).

## Generate and build

Use the repository root lockfile and the API workspace. The CLI, client and adapter are pinned to 7.10.1. The client generator writes ESM TypeScript with .js import specifiers into the ignored `services/api/src/generated/prisma` directory. TypeScript compiles it into `dist`. The dev, typecheck, test, seed and build scripts regenerate the client. Generation requires no database connection or credentials.

```powershell
npm.cmd ci
npm.cmd run db:validate --workspace=@worksphere/api
npm.cmd run db:generate --workspace=@worksphere/api
npm.cmd run typecheck:api
npm.cmd run build:api
```

The API injects one Prisma client backed by its existing five-connection pg pool. Readiness queries that pool directly. Shutdown drains HTTP, disconnects Redis and Prisma, and closes the external pg pool once. The migration CLI runs in a separate process with its own directly supplied connection.

### Prisma CLI dependency security

Prisma CLI, Client and adapter remain pinned to 7.10.1. Its `@prisma/config@7.10.1` package pins `effect@3.20.0`, which is affected by [GHSA-7589-6fvf-x4pw](https://github.com/Effect-TS/effect/security/advisories/GHSA-7589-6fvf-x4pw). The root manifest directly lists `@prisma/config@7.10.1` as a development dependency and overrides only its Effect edge to patched `3.22.6`. This direct reference makes npm 11.12.1 apply the override across the workspace link; a root override alone was ignored. Remove the workaround when Prisma publishes a compatible patched config dependency and verify the resulting lockfile and both audits before doing so.

The affected path is Prisma CLI and migration/build tooling. The production API image's dependency-only install does not contain Effect. Before remediation, both full `npm audit` and `npm audit --omit=dev` reported three high findings through the same transitive chain; the latter report reflected lockfile classification rather than Effect being present in the production image. After remediation, both audits reported zero findings. A clean root `npm ci` installed Effect 3.22.6; Prisma validation, generation, migration status and the API and database suites passed. The migration image contains Effect 3.22.6 and returned up-to-date status against the existing development database. This override is a compatibility workaround until the upstream pin changes; keep the normal dependency review on future Prisma updates.

## Workflow and notification foundation (migration 4)

[Migration 4](../../services/api/prisma/migrations/20261210100000_workflow_notifications/migration.sql), `20261210100000_workflow_notifications`, adds three tables without changing the first three migrations. Workflow management, transactional recipient selection, the notification worker, inbox APIs and live delivery use this storage.

The project workflow API lists rules and creates or updates assignee-only status transition rules under `/api/v1/organizations/:organizationId/projects/:projectId/workflow-rules`. Reads need an active explicit project grant; owner and manager writes also need that grant. The existing session, trusted-origin and CSRF checks apply to writes. Rule changes lock the organization and write audit events atomically. A winning task status update checks enabled matching rules and the accepted assignee's active membership and project grant while holding the same organization lock. It writes any pending notification target with the task update, activity and outbox event in one transaction. Target selection never creates a notification record or Redis job. See the [workflow API and processing contract](workflows-and-realtime.md#workflow-rule-api).

| Model | Relationships and durable identity |
| --- | --- |
| `workflow_rules` | UUID identity, organization and compound organization/project FK. Uses the existing `task_status` enum, distinct from/to statuses, `enabled` (default true), and only the `assignee` recipient policy. Unique transition/policy per project, including disabled rules. |
| `notification_targets` | Composite primary key `(organization_id, source_event_id, recipient_id)`. Compound FKs reference the outbox event and membership in the same tenant. No rule FK: changing or deleting a rule cannot alter a recorded recipient decision. |
| `notifications` | UUID identity and unique `(organization_id, source_event_id, recipient_id)`. A single composite target FK requires all three values to match. Membership and source event are reached through that target, then activity and task through the existing outbox relationships. |

Migration 4 notifications store only `kind = 'task.status_changed'` and the event reference as their content representation. No task title, description or personal details are copied. Authorized reads resolve current content through the existing relationships; the worker validates the event's business meaning. Migration 5 extends this representation for reminders.

Targets default to pending with null `processed_at`. The lifecycle check requires a non-null outcome time for `created` or `suppressed`, at or after creation. A row trigger freezes organization, event, recipient and creation time, permits pending-to-terminal updates, and rejects changing either a terminal state or its outcome time. An identical replay update is allowed. Membership removal, user disablement and grant revocation preserve historical references; eligibility still requires service authorization.

Rule identity, organization, project and creation time are immutable. Rule transition, policy and enabled state may be edited within the constraints; PostgreSQL refreshes `updated_at` on updates. Notification identity, kind, source reference and creation time are immutable. `read_at` and `dismissed_at` remain independent nullable fields, each constrained to be at or after creation. Dismissal preserves uniqueness. Statement triggers reject ordinary DELETE/TRUNCATE of both durable tables, even for the table owner; restricted writers also lack these privileges. No retention deletion policy is implemented. Privileged administrators can still alter DDL.

### Named integrity and lookup objects

| Table | Constraints (in addition to required columns) | Indexes (including key indexes) |
| --- | --- | --- |
| `workflow_rules` | `workflow_rules_pkey`, `workflow_rules_organization_id_fkey`, `workflow_rules_project_fkey`, `workflow_rules_transition_policy_key`, `workflow_rules_distinct_status`, `workflow_rules_recipient_policy`, `workflow_rules_times` | Primary and transition/policy unique indexes; `workflow_rules_enabled_transition_idx` on organization/project/enabled/from/to. |
| `notification_targets` | `notification_targets_pkey`, `notification_targets_organization_id_fkey`, `notification_targets_event_fkey`, `notification_targets_recipient_fkey`, `notification_targets_lifecycle`, `notification_targets_times` | Primary index; `notification_targets_pending_idx` on creation/organization/event/recipient where pending; `notification_targets_recipient_idx` on organization/recipient/creation/event. |
| `notifications` | `notifications_pkey`, `notifications_organization_id_fkey`, `notifications_target_fkey`, `notifications_event_recipient_key`, `notifications_kind`, `notifications_times` | Primary and event/recipient unique indexes; `notifications_recipient_idx` on organization/recipient/creation/ID; `notifications_unread_idx` on the same columns where unread and undismissed. |

All seven new FKs use `ON DELETE RESTRICT ON UPDATE RESTRICT`. Five enabled triggers protect rule identity, target identity/outcome, notification identity, and target/notification retention: `workflow_rules_stable_identity`, `notification_targets_stable_identity`, `notifications_stable_identity`, `notification_targets_preserve_identity`, and `notifications_preserve_identity`. The first three call the corresponding `protect_workflow_rule`, `protect_notification_target`, and `protect_notification` functions; retention reuses `reject_identity_mutation`. Prisma models the ordinary keys, relations and indexes. SQL remains authoritative for checks, triggers and the two partial indexes, following migration 3's pattern.

The database prevents cross-tenant relationships and duplicate event/recipient records. The worker revalidates authorization and checks consistency between targets and notifications before recording completion. It commits notification insertion, target outcomes and event completion together and records contradictions as terminal failures for investigation. [Worker contract](workflows-and-realtime.md#notification-processing)

### Verification on 10 December 2026

`npm.cmd run db:validate -w @worksphere/api`, Prisma generation through the API prechecks, `npm.cmd run typecheck:api`, `npm.cmd run lint:api`, `npm.cmd run test:api` (67 tests), and `npm.cmd run build:api` passed. `node tests/e2e/run.mjs --integration` passed 140 tests across 11 files: 32 new workflow/notification tests and 108 existing regression tests, using the existing disposable PostgreSQL 17.12/Redis runner. Cases include tenant mismatches, immutable identity, terminal outcomes, independent read/dismissal, concurrent duplicate attempts and transaction rollback. `git diff --check` passed. This checkpoint covered the schema and disposable stores.

The isolated upgrade check deploys migrations 1–3, seeds synthetic records, snapshots all 15 existing tables, deploys migration 4, compares every existing row, checks status and repeats deployment. Catalog inspection verifies 19 named constraints, 10 indexes (including key indexes), and five enabled triggers. Table-owner DELETE/TRUNCATE attempts are separately checked. This isolated check left the persistent development database untouched.

## Reminder and analytics database foundation (migration 5)

[Migration 5](../../services/api/prisma/migrations/20261211100000_reminder_analytics_foundation/migration.sql) is a forward-only extension. Verification records show a clean install and a four-to-five upgrade on disposable PostgreSQL. The last documented persistent development state had four migrations. The current persistent migration ledger is unverified. It adds `reminder_occurrences` and `analytics_jobs` and extends the existing outbox and notification tables without recreating them or editing migrations 1–4. The [workflow architecture](workflows-and-realtime.md#scheduled-reminders-and-analytics) describes the implemented scheduling and processing paths.

`reminder_occurrences` has a UUID primary key and a unique `(organization_id,task_id,kind,due_on)` occurrence key. Compound organization/project/task and assignee grant FKs prevent cross-tenant and cross-project references. A check restricts kinds to due-today and overdue and requires the exact 09:00 UTC instant on the due date or following day. Identity, scheduled time and assignee snapshot are immutable. Due-time and task-scope indexes support bounded lookup; ordinary DELETE/TRUNCATE is rejected. A task may change due date or assignee without rewriting historical occurrence identity. The linked outbox event and notification target carry delivery or suppression state, so the occurrence has no competing state field.

`outbox_events.activity_id` becomes nullable only when `reminder_occurrence_id` supplies the alternative source. An XOR/kind check, compound occurrence FK, kind-match trigger, and unique `(organization_id,reminder_occurrence_id,kind)` index prevent missing, contradictory, foreign and duplicate reminder sources. The existing activity FK and activity/kind unique index remain; the immutable event trigger now covers the new source field. Existing task event payloads and historical rows remain valid. The `notifications.kind` check adds the two reminder kinds. A new trigger requires a reminder notification to match its reminder event. The status-change path keeps its established database behavior and worker validation. Target identity, deduplication, read/dismiss timestamps, and retention triggers remain intact.

`analytics_jobs` has a UUID primary key and a unique `(organization_id,project_id,snapshot_date,metric_version)` key shared by daily and manual requests. Compound project and optional requester membership FKs scope it to one tenant; `request_source` must be `scheduled` without requester or `manual` with requester. Metric version starts at 1, attempts are monotonic and limited to eight, and lease fields occur only in `leased`. Allowed nonterminal state changes are `pending → leased/failed`, `leased → pending/dispatched/completed/failed`, and `dispatched → leased/completed/failed`. Completed and failed rows are immutable. Completed rows alone contain a JSON result, `as_of`, `computed_at`, and terminal time; failed rows alone contain a sanitized error code. SQL checks the result envelope, scope IDs, version and metric group objects; the worker and FastAPI validate detailed metric values at runtime. Partial due and lease-expiry indexes support recovery, and a project/date index supports result reads. No automatic retention or operator replay is installed.

The restricted test writer gains SELECT/INSERT/UPDATE on the two new tables but no DELETE. Opt-in services implement runtime authorization, recipient revalidation, service authentication, scoped result access, and queue fencing.

## Author, deploy and test a migration

Migration seven, `20261213110000_comment_notifications`, is a forward-only extension. It gives `task_comments` a tenant-qualified unique key and `outbox_events` a nullable `comment_id` with a matching foreign key and unique `(organization_id,comment_id,kind)` event source. The source check permits exactly one of activity, reminder occurrence or comment, and the immutable-source trigger includes `comment_id`. An insert trigger checks the comment author, project and task identifiers in the minimal payload against the scoped comment. The notification kind check admits `task_comment.created`; its source trigger verifies the matching comment event. Existing event, target, notification and lifecycle identities remain intact. All seven migrations applied to disposable PostgreSQL; the persistent development ledger was not changed.

Use a dedicated local PostgreSQL 17 cluster with fresh storage on a separate loopback port. Provision empty databases named `worksphere_verify`, `worksphere_shadow` and `worksphere_test`. For example, with an isolated PostgreSQL container named `worksphere-schema-check` and its local administrative login `postgres`, run the following once after it is ready.

```powershell
docker exec worksphere-schema-check createdb -U postgres worksphere_verify
docker exec worksphere-schema-check createdb -U postgres worksphere_shadow
docker exec worksphere-schema-check createdb -U postgres worksphere_test
```

Supply direct PostgreSQL URLs through process environment variables. Encode credential components and use a secret store or ignored local configuration. An explicit Node invocation such as `node --env-file=.env node_modules/prisma/build/index.js migrate status --config services/api/prisma.config.ts` loads a local environment file from the repository root. The npm migration scripts read the caller's environment.

| Variable | Purpose |
| --- | --- |
| MIGRATION_DATABASE_URL | Direct DDL login for the explicitly selected database. Use the verification database while authoring. Use a dedicated deployment credential for release. |
| SHADOW_DATABASE_URL | Authoring only. Use the separate loopback worksphere_shadow database alongside worksphere_verify. Unset this for other targets. |
| TEST_DATABASE_URL | Restricted test-writer login on loopback worksphere_test. The suite validates the URL and checks current_database() before setup. |
| SEED_DATABASE_URL | Explicit fixture login on loopback worksphere_verify or worksphere_test. The seeder checks the server database before writes. |

1. **Author a future change.** Set the verification and shadow URLs. Run `npm.cmd run db:migrate:dev -w @worksphere/api -- --create-only --name change_name`. Review generated SQL, indexes, constraints, triggers, transaction boundaries and data impact. Apply the reviewed SQL to verification with `npm.cmd run db:migrate:dev -w @worksphere/api`. Stop and investigate any drift or reset prompt. The existing initial migration can be replayed directly.
2. **Replay from empty.** Unset the shadow URL, select the integration database as the migration target and verify its database name, port, cluster and role. Run the commands below. On a repeated deploy, expect no pending migrations.

```powershell
npm.cmd run db:deploy -w @worksphere/api
npm.cmd run db:status -w @worksphere/api
npm.cmd run db:deploy -w @worksphere/api
```

3. **Provision the test writer once per isolated cluster.** Run the test-role SQL in the migrated worksphere_test database as the migrator. It grants business-table DML and limits audit access to SELECT/INSERT. On local SCRAM installations set the test writer's password using the interactive psql password prompt. Use its URL for TEST_DATABASE_URL and SEED_DATABASE_URL. CI uses trust authentication only in its ephemeral PostgreSQL service, published on runner loopback.

```powershell
Get-Content -Raw services/api/tests/database-role.sql | docker exec -i worksphere-schema-check psql -X -v ON_ERROR_STOP=1 -U postgres -d worksphere_test
docker exec -it worksphere-schema-check psql -X -U postgres -d worksphere_test -c '\password worksphere_fixture_writer'
npm.cmd run db:seed -w @worksphere/api
npm.cmd run db:seed -w @worksphere/api
npm.cmd run test:db -w @worksphere/api
npm.cmd run test:api
```

The seed serializes concurrent runs and uses stable IDs in one transaction. Expect two organizations, six users, six memberships covering all four roles, one expired invitation and one audit event. The fixtures include a former member and a platform administrator with no tenant grant. One user is a manager in Cobalt and a member in Willow. Seeded identities have a locked password verifier. The expired invitation contains only a digest. The suite rolls back individual test writes and retains the synthetic fixtures.

For account identity upgrade coverage, apply migrations through `20261216100000_job_recovery` to an empty disposable `worksphere_test` database using the previous revision's migration tree. Apply the fixture before deploying the current migration, then provision the test writer as above. Use fresh fixture data for each upgrade run because the compatibility test rotates the legacy refresh token.

```powershell
Get-Content -Raw services/api/tests/account-identity-upgrade-fixture.sql | docker exec -i worksphere-schema-check psql -X -v ON_ERROR_STOP=1 -U postgres -d worksphere_test
npm.cmd run db:deploy -w @worksphere/api
$env:TEST_IDENTITY_UPGRADE = '1'
npm.cmd run test:db -w @worksphere/api -- tests/auth.integration.ts
Remove-Item Env:TEST_IDENTITY_UPGRADE
```

4. **Deploy to a retained database.** After isolated verification, check the direct target with `SELECT current_database(), current_user` and match host, port and cluster to the intended deployment. Inspect existing tables and migration history. Run deploy once and check status in a serialized migration job before rolling out the API. For Docker, build the API Dockerfile with `--target migrate` and run that image on the database network with MIGRATION_DATABASE_URL injected. Its default command deploys committed migrations. The API runtime image starts the server independently.

## Recovery

Migration 1 wraps DDL in a PostgreSQL transaction. On failure stop the rollout, inspect the actual schema and the failed row in _prisma_migrations, and check whether the transaction rolled back. Verify any repair on an isolated copy first. Use `prisma migrate resolve --rolled-back <name>` only after confirming or restoring the prior database state, or `--applied` only after verifying an independently completed repair. Resolve updates migration history. Re-deploy reviewed SQL and check catalog constraints and known rows. For data loss, restore backup/PITR to a separate database, verify contents and plan cutover. App rollback requires schema compatibility. Keep applied migration files immutable and use a new migration for later changes.

The Express CI job exercises the real database suite. API tests with injected readiness checks remain runnable independently. The [initial SQL](../../services/api/prisma/migrations/20261206131311_identity_tenancy/migration.sql) is authoritative for checks, filtered unique indexes and triggers that extend the [Prisma schema](../../services/api/prisma/schema.prisma).

## Local verification on 6 December 2026

| Check | Observed result |
| --- | --- |
| PostgreSQL 17.12 migration | Applied to an empty verification database using a separate shadow, then to an empty integration database. Repeat deploy had no pending migrations. Development deploy succeeded after its cluster and existing volume were identified. All three catalogs contained seven application tables, 38 named constraints, 17 explicit indexes and three enabled triggers. |
| Fixtures and tests | Repeated seeds retained two organizations, six users, six memberships, one expired invitation and one audit event. The restricted test writer passed 29 database checks. The Express suite passed 43 tests. API lint, typecheck, validation, generation and build passed locally. |
| Runtime and pool | Native tsx, compiled Windows Node 24.15.0 and Linux Node 24.23.0 under UID 1000 each queried both fixture organizations. The shared-pool test observed readiness and Prisma acquiring from the same pg pool. Concurrent close and simulated Prisma shutdown failure each ended the pool once. |
| Recovery drill | Stopping the isolated PostgreSQL container returned readiness 503 and liveness 200. Restart restored readiness 200. The verification API exited 0 after SIGTERM. All five original Compose services retained their identities and were healthy after the drill. |

Hosted CI for this database change remains pending.

## Organization creation and owner onboarding

`POST /api/v1/organizations` accepts `name`, optional `slug` and optional `firstOrganization`. Existing name-only requests continue to create additional organizations. First-organization requests require a canonical lowercase UUID in `Idempotency-Key`. Creation returns `201`. Replay of normalized matching input returns `200` with the organization if the caller still has active membership. A slug collision, key reused with conflicting input or a first-organization request after joining an active organization returns `409`.

Creation locks the caller account and rechecks the enabled account, active session and public-registration mailbox proof. Signed-in invitation acceptance shares this account lock before changing membership. After replay lookup and the first-organization check, creation applies the rolling limits of three successful creates per day and ten per 30 days. Redis admits up to five attempts per account and 20 per transport peer each hour. The same-origin proxy may share that peer budget. A Redis failure stops creation before the transaction. The organization, owner membership, global creator-scoped receipt and organization audit event commit together.

The owner checklist is available at `GET /api/v1/organizations/{organizationId}/onboarding`. It checks current invitations, active teammates, active projects, explicit teammate grants and assigned tasks. Its navigation exposes only a project the caller is entitled to open. Organization ownership and platform administration continue to require explicit grants for project content.
