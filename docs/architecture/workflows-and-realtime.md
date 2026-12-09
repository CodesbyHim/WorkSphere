# Workflow Automation and Real-Time Architecture

Migration 4, project workflow rules, transactional recipient selection and the BullMQ outbox dispatcher are implemented. Notification processing, inbox APIs, SSE, reminders and analytics jobs remain planned.

PostgreSQL is authoritative for pending work and durable outcomes. The dispatcher uses BullMQ and Redis for recoverable delivery. Transient live hints belong to the planned SSE implementation. See the [implemented database guarantees](identity-database.md#workflow-and-notification-foundation-migration-4).

## Migration boundary

The first three migrations remain unchanged. **Migration 4**, `20261210100000_workflow_notifications`, adds workflow rules, notification targets, and in-app notifications. It has been applied to the persistent local development database. Task collaboration (comments and attachments) is deferred to a later migration. A subsequent migration may add worker/outbox operational fields only when implementation proves they are required. Applied history is not renumbered or edited.

## Workflow and notification contract

Rules are project-scoped and owned by one organization. A rule matches one distinct `from_status` and `to_status`, has `enabled`, and uses the only initial recipient policy, `assignee`. No organization-wide rules, executable expressions, rule-versioning infrastructure, or additional recipient policies are introduced. Uniqueness covers `(organization_id, project_id, from_status, to_status, recipient_policy)`; compound foreign keys scope every rule, target, and notification to its organization and parent event/project.

An accepted task status mutation evaluates enabled rules for the old and new statuses inside the same PostgreSQL transaction as the version-checked task update, activity row, and outbox row. Current-version no-ops and stale updates create no targets or notifications. The assignee is resolved from the accepted task state and checked for active organization membership, supported role, enabled user and explicit active project grant. The organization lock serializes this decision with rule changes and access revocation. Each target stores immutable organization, source outbox event and recipient membership identity, separately from its mutable pending outcome. The database allows pending to become created or suppressed once, then freezes the outcome and `processed_at` timestamp. Retries and replay will use that stored target and never recompute recipients.

## Workflow rule API

Routes under `/api/v1/organizations/:organizationId/projects/:projectId/workflow-rules` require an authenticated session and explicit active project grant. `GET` lists safe rule fields with UUID cursor pagination (`limit` 1–100, default 50) for owners, managers, members and auditors with project access. `POST` creates an assignee rule with distinct supported `fromStatus` and `toStatus`, explicit `recipientPolicy: "assignee"`, and optional boolean `enabled` (default true). `PATCH /:ruleId` changes `fromStatus`, `toStatus` or `enabled`; disabling preserves history. Writes require owner or manager role plus explicit project access, trusted Origin, JSON and session CSRF proof. Foreign or inaccessible resources return 404, unauthorized project readers receive 403, invalid requests receive 400 and duplicate transition policies receive 409. Successful configuration changes create scoped audit events in the same transaction. Rule changes take the organization lock and recheck authorization before writing.

Target decisions are `pending`, `created`, or `suppressed`, with a decision timestamp. Before creating an in-app notification, the worker revalidates active user, organization membership, project grant, and parent-resource scope. A revoked recipient becomes `suppressed`. Notification creation and the target decision are one PostgreSQL transaction. A unique key on `(organization_id, source_event_id, recipient_id)` makes concurrent execution and replay idempotent. Notification reads and mutations repeat authorization checks and use separate idempotent `read_at` and `dismissed_at` timestamps. Dismissal does not remove the deduplication key.

Only in-app notifications are in scope. Email, SMS, provider receipts, and external delivery state are deferred. Existing optimistic concurrency, CSRF, session revocation, project authorization, and activity/outbox atomicity remain unchanged.

## Outbox and worker contract

Migration 3 currently defines `outbox_events` with immutable `id`, `organization_id`, `activity_id`, `kind`, `payload_version`, `payload`, and `created_at`; mutable `state`, `attempts`, `next_attempt_at`, `lease_until`, `lease_token`, `completed_at`, and sanitized `error_code`; uniqueness on `(organization_id,id)` and `(organization_id,activity_id,kind)`; an actionable index for `pending`/`dispatched`; and an expiring-lease index for `leased`. Allowed states are `pending`, `leased`, `dispatched`, `completed`, and `failed`.

One PostgreSQL statement claims due `pending` or `dispatched` rows and expired `leased` rows using `FOR UPDATE SKIP LOCKED`. It writes `leased`, a new random token and an expiry, then commits before Redis I/O. Attempt reservation and result writes reacquire the row and check its organization, event, state, token and expiry using the database clock. An expired lease can be reclaimed directly. A late producer write cannot overwrite a durable terminal outcome.

The `worksphere-outbox` queue carries `dispatch-event` jobs with the strict payload `{ organizationId, eventId, version: 1 }`. The stable BullMQ ID is `outbox-<organization UUID>-<event UUID>`. The dispatcher recognizes version 1 of `task.created`, `task.updated`, and `task.assignment_revoked`, including the seeded creation payload. Unsupported contracts and malformed payloads become inspectable failures. The consumer will load the authoritative event and related records by tenant and event ID in PostgreSQL. An event without targets will receive a durable `completed` outcome after its scope and contract are checked, with zero notifications.

| Dispatcher result | PostgreSQL transition |
| --- | --- |
| Redis accepts delivery, or the queue already holds a waiting, delayed, active, prioritized or waiting-children job | `leased → dispatched`, with the next reconciliation scheduled |
| Retryable lookup failure with budget left, or an unconfirmed enqueue or requeue response | `leased → pending`, with exponential backoff and jitter |
| Invalid contract, mismatched queue job, or exhausted delivery budget with an unavailable, missing or terminal job | `leased → failed`, with a terminal timestamp and sanitized error code |
| Consumer processing (Task 030) | Will persist its terminal outcome and target decisions in PostgreSQL |

An attempt is reserved before adding a missing job or requeueing a retained failed or completed job. A failed lookup uses one attempt while budget remains. Leasing alone and successful healthy-job checks do not use attempts. Retry delay is jittered between half and all of an exponentially increasing 1-second window, capped at 60 seconds. After an unconfirmed delivery at the limit, the dispatcher checks the stable ID once more when the row is due. A healthy job can still be recorded as dispatched. When Redis remains unavailable, the row becomes inspectable as failed. This budget counts dispatch and recovery, separate from future consumer attempts.

Reconciliation uses the same lease path as first delivery. A missing job is added under the original ID. A retained terminal job moves back to waiting through BullMQ’s atomic terminal-state retry. Waiting and active jobs remain in place. Redis job completion does not establish a PostgreSQL outcome. Crashes can produce repeat delivery, so the consumer must enforce durable idempotency using the event and recipient identities. A failed event remains visible in PostgreSQL. Operator replay tooling and retention policy remain open.

The dispatcher uses a dedicated Redis producer and a two-connection PostgreSQL pool. It stops claiming on shutdown, finishes the current event within a ten-second process deadline and closes both stores. An unfinished lease expires and becomes eligible for another dispatcher. See the [dispatcher runbook](../../README.md#run-the-outbox-dispatcher).

The API Redis client remains responsible for authentication rate limits and readiness. BullMQ outage handling must not weaken fail-closed rate limiting or change the API readiness contract. Task writes remain PostgreSQL transactions when Redis is unavailable; dispatch retries later.

## SSE contract

Authenticated SSE is exposed by Express through the same-origin Next.js proxy, with cookie authentication, no-store streaming headers, and organization-scoped connections. The stream filters by current project grants. Payloads contain only minimal invalidation types and scoped identifiers; details are fetched through the authorized API.

Session and organization/project authorization are checked on connection and before scoped emission. Idle connections periodically revalidate so expiry, logout, membership removal, and project-access revocation close the stream. Proposed configurable defaults are 100 connections per process, a 25-second heartbeat, and a 60-second authorization check. Disconnect and shutdown remove registrations.

Redis Pub/Sub is a transient hint channel. UUIDs, timestamps, and ordinary sequence ids are not assumed to be commit-ordered replay cursors. On connection and reconnection, the frontend performs an authoritative API refetch and periodically reconciles after a lost hint. Events never replace a dirty task draft or in-flight save; the existing expected-version conflict review remains authoritative.

## Scheduled reminders and analytics

Reminder occurrences need a durable identity based on organization, task, reminder kind, and scheduled occurrence, with uniqueness preventing duplicates. A scheduler records each occurrence before enqueueing; missed runs scan a bounded window using the same key. Eligibility uses current unarchived, incomplete task and current assignee/project state. Timezone, grace-window, and retention policy remain open product decisions.

Analytics jobs use a tenant-scoped durable identity and store status, attempts, and a sanitized terminal result or error in PostgreSQL. The worker sends only minimized, validated organization/project inputs to FastAPI and authenticates the service request with a deployment-held credential. Retryable errors use bounded backoff; exhausted jobs remain replayable without duplicating a result. Metric definitions, export shape, and artifact retention remain open product and service-contract decisions.

## Retention and operations

Initial retention is configurable and non-destructive. Outbox events and target deduplication keys outlive the configured replay window. Notifications may be retained separately from target keys; read and dismissal timestamps do not authorize deletion. Failed jobs remain inspectable and replayable. Audit records follow the existing append-only policy. No automatic cleanup or mandatory duration is introduced here. Replay-window length, notification history, failed-job retention, and audit retention remain open operational policy decisions.

## Open architectural decisions

The initial recipient policy is fixed to assignee in migration 4. Open decisions include SSE limits and intervals, reminder timezone and grace window, the analytics credential and input/result contract, and retention and operator replay policy.
