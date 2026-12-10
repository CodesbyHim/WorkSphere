# Workflow Automation and Real-Time Architecture

Migration 4, project workflow rules, transactional recipient selection, the BullMQ outbox dispatcher, durable notification processing, inbox APIs, authenticated SSE and frontend management/inbox views are implemented. Reminders and analytics jobs remain planned.

PostgreSQL is authoritative for pending work and durable outcomes. The dispatcher uses BullMQ and Redis for recoverable delivery. Transient live hints belong to the planned SSE implementation. See the [implemented database guarantees](identity-database.md#workflow-and-notification-foundation-migration-4).

## Migration boundary

The first three migrations remain unchanged. **Migration 4**, `20261210100000_workflow_notifications`, adds workflow rules, notification targets, and in-app notifications. It has been applied to the persistent local development database. Task collaboration (comments and attachments) is deferred to a later migration. A subsequent migration may add worker/outbox operational fields only when implementation proves they are required. Applied history is not renumbered or edited.

## Workflow and notification contract

Rules are project-scoped and owned by one organization. A rule matches one distinct `from_status` and `to_status`, has `enabled`, and uses the only initial recipient policy, `assignee`. No organization-wide rules, executable expressions, rule-versioning infrastructure, or additional recipient policies are introduced. Uniqueness covers `(organization_id, project_id, from_status, to_status, recipient_policy)`; compound foreign keys scope every rule, target, and notification to its organization and parent event/project.

An accepted task status mutation evaluates enabled rules for the old and new statuses inside the same PostgreSQL transaction as the version-checked task update, activity row, and outbox row. Current-version no-ops and stale updates create no targets or notifications. The assignee is resolved from the accepted task state and checked for active organization membership, supported role, enabled user and explicit active project grant. The organization lock serializes this decision with rule changes and access revocation. Each target stores immutable organization, source outbox event and recipient membership identity, separately from its mutable pending outcome. The database allows pending to become created or suppressed once, then freezes the outcome and `processed_at` timestamp. Retries use the persisted target even after rule changes or task reassignment.

## Workflow rule API

Routes under `/api/v1/organizations/:organizationId/projects/:projectId/workflow-rules` require an authenticated session and explicit active project grant. `GET` lists safe rule fields with UUID cursor pagination (`limit` 1–100, default 50) for owners, managers, members and auditors with project access. `POST` creates an assignee rule with distinct supported `fromStatus` and `toStatus`, explicit `recipientPolicy: "assignee"`, and optional boolean `enabled` (default true). `PATCH /:ruleId` changes `fromStatus`, `toStatus` or `enabled`; disabling preserves history. Writes require owner or manager role plus explicit project access, trusted Origin, JSON and session CSRF proof. Foreign or inaccessible resources return 404, unauthorized project readers receive 403, invalid requests receive 400 and duplicate transition policies receive 409. Successful configuration changes create scoped audit events in the same transaction. Rule changes take the organization lock and recheck authorization before writing.

Inbox reads and mutations repeat current authorization checks. The durable representation has independent `read_at` and `dismissed_at` timestamps and preserves the deduplication key after dismissal.

Only in-app notifications are in scope. Email, SMS, provider receipts, and external delivery state are deferred. Existing optimistic concurrency, CSRF, session revocation, project authorization, and activity/outbox atomicity remain unchanged.

## Outbox and worker contract

Migration 3 currently defines `outbox_events` with immutable `id`, `organization_id`, `activity_id`, `kind`, `payload_version`, `payload`, and `created_at`; mutable `state`, `attempts`, `next_attempt_at`, `lease_until`, `lease_token`, `completed_at`, and sanitized `error_code`; uniqueness on `(organization_id,id)` and `(organization_id,activity_id,kind)`; an actionable index for `pending`/`dispatched`; and an expiring-lease index for `leased`. Allowed states are `pending`, `leased`, `dispatched`, `completed`, and `failed`.

One PostgreSQL statement claims due `pending` or `dispatched` rows and expired `leased` rows using `FOR UPDATE SKIP LOCKED`. It writes `leased`, a new random token and an expiry, then commits before Redis I/O. Attempt reservation and result writes reacquire the row and check its organization, event, state, token and expiry using the database clock. An expired lease can be reclaimed directly. A late producer write cannot overwrite a durable terminal outcome.

The `worksphere-outbox` queue carries `dispatch-event` jobs with the strict payload `{ organizationId, eventId, version: 1 }`. The stable BullMQ ID is `outbox-<organization UUID>-<event UUID>`. The dispatcher and worker recognize version 1 of `task.created`, `task.updated`, and `task.assignment_revoked`, including the seeded creation payload.

| Dispatcher result | PostgreSQL transition |
| --- | --- |
| Redis accepts delivery, or the queue already holds a waiting, delayed, active, prioritized or waiting-children job | `leased → dispatched`, with the next reconciliation scheduled |
| Retryable lookup failure with budget left, or an unconfirmed enqueue or requeue response | `leased → pending`, with exponential backoff and jitter |
| Invalid contract, mismatched queue job, or exhausted delivery budget with an unavailable, missing or terminal job | `leased → failed`, with a terminal timestamp and sanitized error code |
| Valid consumer delivery and durable target outcomes | `pending`, `leased` or `dispatched` → `completed`, clearing lease fields and setting the terminal timestamp |
| Permanent consumer contract, scope or target contradiction | `pending`, `leased` or `dispatched` → `failed`, clearing lease fields and recording a terminal timestamp and sanitized error code |

An attempt is reserved before adding a missing job or requeueing a retained failed or completed job. A failed lookup uses one attempt while budget remains. Leasing and healthy-job checks leave the counter alone. Retry delay is jittered between half and all of an exponentially increasing 1-second window, capped at 60 seconds. After an unconfirmed delivery at the limit, the dispatcher checks the stable ID again when the row is due. A healthy job can still be recorded as dispatched. When Redis remains unavailable, the row becomes inspectable as failed.

Reconciliation uses the first-delivery lease path. A missing job is added under the original ID. A retained terminal job moves back to waiting through BullMQ’s atomic terminal-state retry if PostgreSQL still records unfinished work. Waiting and active jobs remain in place, even at the delivery limit. Ordinary processor errors fail the single BullMQ attempt. The dispatcher supplies the next attempt through the same durable budget and marks an exhausted event failed. BullMQ independently recovers one stalled execution per delivery reservation. Redis and BullMQ provide at-least-once delivery.

The dispatcher uses a dedicated Redis producer and a two-connection PostgreSQL pool. The notification worker owns a Redis command and blocking connection, uses bounded reconnect backoff, renews its 30-second job lock every 15 seconds and checks for stalls every 30 seconds. Its PostgreSQL pool is capped at the configured concurrency and its PostgreSQL 17 transaction deadline is eight seconds. SIGTERM and SIGINT stop intake and allow up to ten seconds to finish and close resources. A shutdown deadline exits the process so BullMQ can recover an unacknowledged job or PostgreSQL can release an abandoned lease. See the [startup commands and configuration](../../README.md#run-the-outbox-dispatcher-and-notification-worker).

The API Redis client remains responsible for authentication rate limits and readiness. BullMQ outage handling must not weaken fail-closed rate limiting or change the API readiness contract. Task writes remain PostgreSQL transactions when Redis is unavailable; dispatch retries later.

## Notification processing

The worker validates the job name, payload shape, version and stable identity before querying PostgreSQL. Invalid envelopes and missing tenant/event pairs fail only the queue job. The worker takes the organization lock before locking and rereading the event. It checks the activity, task and project association using authoritative records. A valid zero-target event completes without a notification. Targets require a task status-change activity because the stored notification kind is `task.status_changed`.

Under the organization lock, the worker checks the persisted recipient's enabled user, active organization membership, eligible role, explicit project grant, and current access to the organization, project and task. A user row share lock also orders concurrent global disablement. Ineligible recipients become `suppressed` with a processed timestamp. Eligible recipients receive a minimal notification and a timestamped `created` outcome. Membership and project-grant revocations use the same organization lock as the worker.

One transaction verifies target consistency, writes notifications and target outcomes, then verifies all targets are settled before recording event completion. The unique event/recipient key guards duplicate notification creation. The worker preserves terminal target outcomes and notification read and dismissal state. A pending or suppressed target with a notification or a created target without one fails the event for investigation and preserves the contradictory data. Unsupported versions and kinds and malformed or inconsistent event references also become durable failures. Database and other processing errors roll back and return a sanitized retryable failure.

The worker may commit while the dispatcher still holds a lease. It clears the lease as part of the terminal write. A stale dispatcher result is fenced by the lease-token check, and later reconciliation skips terminal rows. Redeliveries of completed and failed events acknowledge without writing. This covers lost acknowledgments and missing Redis jobs after a durable commit. Operator replay and destructive retention are deferred.

## SSE contract

`GET /api/v1/organizations/:organizationId/notifications` returns `{data,nextCursor}` with at most 100 rows (default 50), newest first by `(createdAt,id)`. A cursor must identify a currently visible, undismissed row. Each row contains only `id`, `kind`, `createdAt`, `readAt`, `dismissedAt`, `projectId` and `taskId`; the authorized task API resolves display content. `GET .../notifications/unread-count` returns `{count}` and excludes dismissed or currently inaccessible rows. `POST .../notifications/:notificationId/read` and `POST .../notifications/:notificationId/dismiss` accept an empty JSON object and return `{notification}` with the same safe fields. Repeated writes retain their original timestamps; read and dismissal are independent. Mutations require the trusted Origin, session-bound CSRF proof, and a fail-closed Redis limit of 120 attempts per user per minute. All operations require an active user, session, tenant membership, notification ownership, project grant and accessible task. Foreign and inaccessible notification IDs return the same 404. Mutations take the organization lock used by access revocation.

`GET /api/v1/organizations/:organizationId/events` uses the HTTP-only access cookie through the same-origin Next.js proxy. It requires an active session and organization membership, checks trusted browser origin metadata, and rate limits establishment through the existing fail-closed auth Redis connection. The response is `text/event-stream`, `no-store`, and `X-Accel-Buffering: no`; heartbeat comments arrive every 25 seconds. The only event name is `invalidate`. Version 1 payloads are `{version:1,type:"tasks.changed",organizationId,projectId,taskId}`, `{version:1,type:"notifications.changed",organizationId,recipientId,projectId,taskId}`, and `{version:1,type:"access.changed",organizationId}`. No task content or notification text is sent. The last type closes affected organization streams so clients reconnect and refetch.

Each API process permits at most 100 streams total and five per user. `SSE_MAX_CONNECTIONS`, `SSE_MAX_CONNECTIONS_PER_USER`, `SSE_HEARTBEAT_MS`, and `SSE_REVALIDATE_MS` set validated limits and intervals; defaults are 100, 5, 25,000 ms and 60,000 ms. These limits are process-local, not distributed quotas. Session and membership are checked on connection, before emission and every 60 seconds while idle. Project grants and task existence are checked before related hints. Disconnect, backpressure and graceful shutdown close streams and release subscriptions and timers. No PostgreSQL connection is held for a stream's lifetime.

Dedicated Redis Pub/Sub connections carry validated, minimal invalidations across API and worker processes. Task creation and accepted version changes, durable worker notification completion, inbox writes and relevant access changes publish after their PostgreSQL transactions commit. Publication failure is logged with a sanitized message and never undoes durable state. Pub/Sub is a transient hint channel: duplicates are harmless, missed messages require authoritative API refetch, and there is no replay or `Last-Event-ID` contract. The frontend refetches on connection and reconnection, reconciles every 60 seconds and on browser visibility/connectivity return, and coalesces duplicate hints. Events never replace a dirty task draft or in-flight save; the expected-version conflict review remains authoritative. See [frontend behavior](frontend-authentication.md#workflow-rules-inbox-and-live-reconciliation-task-032).

## Scheduled reminders and analytics

Reminder occurrences need a durable identity based on organization, task, reminder kind, and scheduled occurrence, with uniqueness preventing duplicates. A scheduler records each occurrence before enqueueing; missed runs scan a bounded window using the same key. Eligibility uses current unarchived, incomplete task and current assignee/project state. Timezone, grace-window, and retention policy remain open product decisions.

Analytics jobs use a tenant-scoped durable identity and store status, attempts, and a sanitized terminal result or error in PostgreSQL. The worker sends only minimized, validated organization/project inputs to FastAPI and authenticates the service request with a deployment-held credential. Retryable errors use bounded backoff; exhausted jobs remain replayable without duplicating a result. Metric definitions, export shape, and artifact retention remain open product and service-contract decisions.

## Retention and operations

Initial retention is configurable and non-destructive. Outbox events and target deduplication keys outlive the configured replay window. Notifications may be retained separately from target keys; read and dismissal timestamps do not authorize deletion. Failed jobs remain inspectable and replayable. Audit records follow the existing append-only policy. No automatic cleanup or mandatory duration is introduced here. Replay-window length, notification history, failed-job retention, and audit retention remain open operational policy decisions.

## Open architectural decisions

The initial recipient policy is fixed to assignee in migration 4. Open decisions include SSE limits and intervals, reminder timezone and grace window, the analytics credential and input/result contract, and retention and operator replay policy.
