# Disposable local incident drills

From the repository root, with existing Node dependencies, a generated Prisma
client, Docker engine, and cached `postgres:17.12-alpine`, `redis:7.4.12-alpine`
and `axllent/mailpit:v1.29.2` images:

```powershell
node --import tsx tests/operations/run-local-drills.mjs
```

The [runner](../../tests/operations/run-local-drills.mjs) refuses image downloads
with `--pull=never`. It creates uniquely named containers, a tmpfs PostgreSQL
cluster, transient Redis, and a local Mailpit inbox. All published ports bind to
loopback and are allocated dynamically. It never loads `.env` files. Credentials
and invitation encryption keys are generated for this run; recipients use
`example.test`. No hosted provider is configured. Existing containers, databases
and volumes are not used as drill targets.

It applies existing migrations to `worksphere_test` and uses the restricted
fixture writer. It runs actual Express routes, authentication, CSRF checks,
domain services, transactions, outbox dispatcher, BullMQ notification worker and
a separate production email-worker process. FastAPI is outside these drills;
its readiness check is a synthetic successful function.

The database baseline accepts a task transition and processes its notification.
For 25 seconds, disposable triggers delay each activity and notification insert
by 1.2 seconds, exceeding the application's 750 ms SQL deadline. This is sustained
database-side write latency: the fault remains across repeated HTTP writes and
background attempts. It does not simulate network latency or disk failure.
A separate connection samples `pg_stat_activity` to confirm `PgSleep` waits.
Reads remain usable. Failed edits must preserve task version, activity and outbox
counts; failed notification attempts must leave no effect. Removing the triggers
restores writes; the pending notification must complete once, including after
redelivery. The loop finishes its last bounded request before removing the fault,
so the observed fault window is slightly longer than 25 seconds.

Email uses the real SMTP adapter through a loopback gateway. Healthy traffic
reaches Mailpit. Unavailability returns SMTP `451` before message submission.
Delivery work and its encrypted secret remain durable, and the normal 30-second
first backoff is observed without altering clocks or eligibility timestamps.
Recovery must submit once on the second attempt. A separate outage exhausts a
configured two-attempt budget and removes its secret; queue redelivery must not
resend it. The production default attempt budget and later backoff intervals are
unchanged and are not timed by this drill.

A connection-loss case verifies the conservative `unknown` outcome and no
automatic resend. SMTP cannot guarantee exactly-once physical delivery: a lost
acknowledgment or interrupted worker can leave delivery uncertain even after
provider acceptance. A stable Message-ID is not provider-enforced idempotency.
This local case disconnects before submission; it does not reproduce acceptance
followed by acknowledgment loss. Unknown work requires investigation and the
supported replacement lifecycle; it is not eligible pending work. Invitation
acceptance is separate from provider submission.

Safe HTTP failures currently return `500 INTERNAL_ERROR` with a request ID.
Worker codes are sanitized. Assertions cover counts, retries, secret lifecycle
and log redaction without writing invitation tokens or message content to
evidence. Docker statistics are a single observation, not a capacity benchmark.

The runner writes its timeline and before/after resource inventory to
`tmp/local-engineering/drills.json`. Successful exit requires all assertions;
inspect `result`, cleanup errors and owned-container inventory too. It closes
workers, sockets and pools and removes only its own containers and disposable
volumes in `finally`. Avoid force-killing the runner during cleanup. If cleanup
is interrupted, identify its resources by their unique `worksphere.local-drill`
label before manual removal. No persistent reset or general Docker prune is needed.
