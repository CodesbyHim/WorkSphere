# Operational logs and health checks

WorkSphere writes one-line JSON operational events to each service process's standard output. Collect standard output and standard error from the API, analytics service, dispatcher, schedulers, and each worker in the deployment's log platform. The API emits HTTP request status and duration events. FastAPI does the same with the same correlation header. Worker events identify their component, stable event name, outcome, sanitized error code, duration when available, and opaque durable job/event IDs where useful. IDs are for log correlation only.

## Correlation

Send `X-Request-Id` with a 1–64 character value matching `[A-Za-z0-9][A-Za-z0-9._-]*`. Both HTTP services replace missing, duplicated, oversized, or malformed values with a UUID. Responses include `X-Request-Id`; safe error bodies retain the same ID. Express passes the ID to analytics readiness checks. Asynchronous analytics requests use a stable `analytics-<job UUID>` correlation value and retain the durable job ID in worker events. Recovery audit events have their own durable request ID.

Do not treat a request ID as identity or authorization. Avoid putting personal data or secrets in caller-supplied IDs.

## Health, dependencies, and queues

- `GET /health` is process liveness and intentionally performs no dependency calls.
- `GET /ready` on Express checks PostgreSQL and Redis within bounded deadlines and reports analytics availability. Analytics loss alone does not make the core API unready. FastAPI readiness reports its process lifecycle.
- Dependency availability is included only in the readiness response and is not an authenticated monitoring endpoint. Keep health routes behind the deployment's network boundary; do not publish internal service ports directly.
- Worker failures, retries, and completions are visible in that worker process's logs. These are process-local event streams; they are not a shared durable counter or a complete queue inventory. The API's readiness result describes the API process only.
- For an operator-authorized bounded queue snapshot, run `npm run jobs:recovery -- summary`. It reports `pending`, `dispatched`, `leased`, and `failed` separately for `outbox_events` and `analytics_jobs`; `pending` and `dispatched` are waiting work, `leased` is processing, and `failed` is terminal. Each state is sampled up to 1,000 rows. `capped: true` means at least 1,000 rows were found, not an exact total. It uses the existing partial indexes for waiting and leased states, a 2-second SQL statement deadline, and a read-only transaction. No IDs, payloads, or tenant fields are returned. Access requires the same `worksphere_recovery_operator` database role as inspection and recovery.
- For durable terminal records, run the operator recovery CLI with the least-privileged recovery identity: `npm run jobs:recovery -- inspect FAMILY JOB_ID`. It returns the sanitized state, attempts, recovery budget, and error code for an eligible failed job. To recover, first inspect the cause and use the documented controlled command `npm run jobs:recovery -- recover FAMILY JOB_ID --confirm INCIDENT_REFERENCE`. Recovery is audited and bounded. The result remains a single JSON value on standard output; its operational event is written to standard error. The CLI does not expose job rows or unbounded totals; use a secured metrics pipeline for trends beyond the bounded snapshot.

## Investigation and alerting

On the deployment host, use the protected environment and recorded release tag to
inspect process health. These read-only commands do not print Compose secrets:

```sh
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml ps
curl --fail --silent --show-error http://127.0.0.1:4000/ready
```

Use the public HTTPS origin for an external browser-path check. A local readiness
response proves store connectivity at that moment; it does not prove email,
attachment, webhook or queue progress. Configure an external probe and an owned
alert destination for consecutive failures. Test one alert delivery and record the
time to detection and recovery in private operations evidence.

Search JSON events by `requestId`, `component`, `event`, `outcome`, `errorCode`, and `jobId`/`eventId`. Start with the API request failure, then follow its request ID to downstream readiness or analytics logs. For asynchronous work, search by durable job/event ID and inspect the corresponding failed row with the recovery CLI. Worker processes are separate deployments: collect logs and health for every process independently.

Candidate alerts should be tuned to observed baselines and deployment objectives:

- readiness failing for PostgreSQL or Redis across consecutive probes;
- sustained HTTP 5xx rate or elevated request latency;
- repeated worker queue/dispatch failures, retries, or terminal-job growth;
- analytics failure rate or processing duration exceeding its service objective;
- external email, webhook, storage, or cleanup failures persisting beyond the retry window.

Do not alert on a single transient event without context. Route alerts to an owned on-call destination and test the delivery path before relying on it.

## Access and limitations

Production deployment must centralize and retain per-process logs, restrict log and recovery-CLI access by role, protect log transport/storage, and redact at ingestion as a second boundary. Do not log passwords, cookies, tokens, message contents, recipient addresses, storage credentials, signed URLs, webhook bodies, connection strings, or request payloads. Never add request IDs, tenant IDs, user IDs, or job IDs as metrics labels.

HTTP metric events are emitted by each API process to its own logs; worker outcome events are emitted by each worker process. No persistent metrics backend, metrics scrape endpoint, dashboard, alert delivery, or production monitoring configuration is included. Aggregated counters and histograms require a secured log/metrics pipeline; a process restart loses any in-memory state. The CLI summary is a bounded operator snapshot, not an exact large-queue counter; use a secured metrics pipeline for long-term trends. Production alerting, access controls, retention, and incident drills remain deployment work.
