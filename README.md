# WorkSphere

WorkSphere is running at [https://worksphere.eastasia.cloudapp.azure.com](https://worksphere.eastasia.cloudapp.azure.com). Container setup, resources and release gates are documented in [production deployment](docs/operations/production-deployment.md).

Local invitation mail and secure recipient onboarding setup are documented in [invitation email](docs/architecture/invitation-email.md). Mailpit delivery is opt-in and uses no external provider account.

WorkSphere is a multi-tenant project management and workflow automation platform. Each organization has its own workspace, members, projects, and work history.

## Current capabilities

- Sign in to a protected workspace, switch organizations, and work in explicitly granted projects. Create projects and milestones, edit tasks with version checks and draft recovery, and view task history.
- Configure assignee workflow rules, receive in-app notifications and scheduled reminders, and view project health, workload, cycle time, and delivery when the corresponding worker profiles are running.
- Create an organization from the workspace. Owners can edit its settings, manage memberships, transfer ownership with password confirmation, issue and revoke invitations, and manage teams and rosters. Active members can browse teams. Signed-in recipients can accept invitations addressed to their account. Project access requires an explicit grant.
- Owners can search, grant and revoke access from project pages. Granted owners and managers can search eligible assignees by name when creating or editing tasks. Granted owners and managers can manage milestones and create one-level subtasks from a parent task. Project members can open milestones and their associated tasks, navigate between parents and subtasks, and page through project work with combined filters.
- Process a supplied JSONL export with the standalone Python CLI and produce CSV or JSON reports.

## Current limitations

- Manual invitation account setup remains limited to development and test. A separate [production provisioning command](docs/operations/production-provisioning.md) creates a synthetic evaluation workspace. Milestones support a title and optional due date. The task editor keeps unsaved drafts in the current page.
- Private attachments, audit browsing, provider integrations, and controlled failed-job recovery are available within their documented configuration and operator limits. Read-only organization and project [audit APIs](docs/architecture/audit-history.md) provide safe, authorized history, including transactional milestone events.
- Database-backed export generation, application reporting jobs and downloads are outside the current implementation. Production email, webhook, attachment and role-login journeys still need end-to-end operator verification.

Next.js renders the workspace and proxies browser requests to Express. Express owns business rules and permissions. PostgreSQL holds authoritative state across ten forward migrations. Redis and BullMQ support queues and transient live updates. Dedicated workers process durable jobs, and FastAPI computes metrics from scoped inputs.

The [task comment API and interface](docs/architecture/task-comments.md) support authorized listing and creation, author edits and deletion, and owner moderation on tasks and subtasks. The existing outbox and notification worker deliver generic in-app comment notifications to eligible task creators and assignees.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/web` | Next.js frontend with the App Router, TypeScript, Tailwind CSS, and ESLint |
| `services/api` | Express business API, durable job processing, TypeScript and HTTP tests |
| `services/analytics` | Authenticated FastAPI metrics service and reusable Python metrics package |
| `compose.yaml` | Local web/API and data services, persistent volumes, and opt-in processing profiles |
| `tests/e2e` | Disposable PostgreSQL/Redis integration and production-browser verification |
| `infra` | Runtime database grants, reverse-proxy template and pinned runtime packages |
| `docs` | Product requirements, architecture, and engineering documentation |

## Run the complete stack in Docker

Start Docker Desktop in Linux container mode. Configure the ignored root `.env` using the [data service setup](#run-postgresql-and-redis-locally). Set `AUTH_JWT_SECRET` to a random base64url value as described in `.env.example` and set `AUTH_TRUSTED_ORIGIN` to the exact browser origin. Stop native servers on the host ports reserved for Compose. Run from the repository root in PowerShell.

```powershell
docker compose config --quiet
docker compose up -d --wait postgres redis
```

Apply the [committed database migrations](#prepare-the-database) before starting the applications. Compose does not run the migrator during application startup.

```powershell
docker compose up -d --build --wait web api
docker compose ps
```

| Service | Windows URL or address by default | Address within the Compose network |
| --- | --- | --- |
| Web | `http://127.0.0.1:3000` | `web:3000` on `frontend` |
| Express | `http://127.0.0.1:4000/ready` | `api:4000` on both networks |
| FastAPI | Not published to the host | `analytics:8000` on `infrastructure` when the analytics profile is enabled |
| PostgreSQL | `127.0.0.1:5432` | `postgres:5432` on `infrastructure` |
| Redis | `127.0.0.1:6379` | `redis:6379` on `infrastructure` |

`WEB_PORT` and `API_PORT` override published application ports. `ANALYTICS_PORT` configures native FastAPI, which has no Compose host mapping. Compose uses service names and fixed internal ports. Published ports bind to loopback.

Startup waits for PostgreSQL and Redis before starting Express, and for Express readiness before starting Next.js. Core readiness tolerates an unavailable FastAPI service. If startup fails, check `docker compose ps`, `docker compose logs --tail 50 web api`, and the Express readiness response. Use `docker compose config --quiet` to validate without printing resolved credentials.

Stop the core application with `docker compose stop web api` while keeping PostgreSQL and Redis running. If you enabled optional services, stop them with the same profiles and service names used to start them. To remove the stack and retain the named volumes, run `docker compose --profile outbox --profile reminders --profile analytics down` for an all-profile stack. **Adding `--volumes` to `down` deletes stored data.**

This local stack uses production-style images. Enable `outbox` for the dispatcher and notification worker. Enable `reminders` alongside `outbox` for scheduled reminder delivery. Enable `analytics` separately for FastAPI and project-snapshot processing. The separate [production Compose configuration](compose.production.yaml) supports the deployed Azure stack; staging infrastructure and automated release controls remain to be verified. See the [container build and runtime design](docs/architecture/overview.md#application-containers).

### Prepare the database

For a fresh local database, run `npm.cmd ci` from the repository root. Set `MIGRATION_DATABASE_URL` in the shell to the direct PostgreSQL connection for the intended database and DDL login. Clear any authoring-only `SHADOW_DATABASE_URL` from that shell. The npm migration scripts read the process environment. Confirm the database identity, login, host, port, and ledger before deploying to a retained volume. Rehearse upgrades on an isolated copy first.

```powershell
npm.cmd run db:deploy -w @worksphere/api
npm.cmd run db:status -w @worksphere/api
```

Run the status check after deploy and investigate a failure before starting the API or workers. To run the migrator in Docker, use the API Dockerfile's `migrate` target and inject the direct URL on the database network as described in the [migration runbook](docs/architecture/identity-database.md#author-deploy-and-test-a-migration).

## Run the outbox dispatcher and notification worker

The dispatcher and notification worker are opt-in processes separate from Express. Use disposable PostgreSQL and Redis stores for verification. Regular `docker compose up` and API startup leave both processes disabled.

For a native run, point `POSTGRES_*` and `REDIS_*` at the isolated stores and apply the existing migrations there. Build once and run each startup command in its own terminal with the same isolated store settings.

```powershell
npm.cmd run build:api
npm.cmd run start:dispatcher
npm.cmd run start:notification-worker -w @worksphere/api
```

The start scripts use the root `.env` for unset variables. For a Compose project already configured with disposable stores and migrated PostgreSQL, run `docker compose --profile outbox up --build dispatcher notification-worker`. Stop with Ctrl+C. For automated verification with fresh PostgreSQL and Redis containers, run `node tests/e2e/run.mjs --integration`.

The reminder scheduler is a separate opt-in process. It selects assigned, incomplete tasks at 09:00 UTC on their due date and again at 09:00 UTC the next day if still overdue. It catches up for 24 hours; the worker rechecks the task, assignee, access, and delivery window before delivery and suppresses stale reminders. Durable occurrence keys and outbox reconciliation prevent duplicates and recover after Redis loss. Normal API and Compose startup do not start the scheduler. Start it only with the dispatcher and notification worker against a migrated, intended database:

```powershell
npm.cmd run start:reminder-scheduler -w @worksphere/api
# Or, for an isolated Compose project:
docker compose --profile reminders --profile outbox up --build reminder-scheduler dispatcher notification-worker
```

The scheduler scans at most 50 organizations per tick, creates at most 50 occurrences per organization and 500 total, and advances through organizations across ticks. The scheduler's five-minute poll and default 24-hour catch-up window are configurable. Worker delivery uses a 24-hour eligibility bound. Verify startup and bounded stop on disposable stores with `node tests/e2e/run.mjs --scheduler-smoke`.

| Variable | Default | Accepted range |
| --- | ---: | ---: |
| `OUTBOX_BATCH_SIZE` | 5 events | 1–50 |
| `OUTBOX_LEASE_MS` | 30,000 ms | 10,000–300,000 |
| `OUTBOX_POLL_MS` | 1,000 ms | 100–60,000 |
| `OUTBOX_RECONCILE_MS` | 60,000 ms | 1,000–3,600,000 |
| `OUTBOX_MAX_ATTEMPTS` | 8 | 1–20 |
| `NOTIFICATION_WORKER_CONCURRENCY` | 2 jobs | 1–8 |
| `REMINDER_POLL_MS` | 300,000 ms | 60,000–3,600,000 |
| `REMINDER_BATCH_SIZE` | 500 occurrences | 1–500 |
| `REMINDER_ORGANIZATION_BATCH_SIZE` | 50 organizations | 1–50 |
| `REMINDER_CATCHUP_MS` | 86,400,000 ms | 60,000–86,400,000 |
| `SSE_MAX_CONNECTIONS` | 100 streams/process | 1–100 |
| `SSE_MAX_CONNECTIONS_PER_USER` | 5 streams/user/process | 1–5 |
| `SSE_HEARTBEAT_MS` | 25,000 ms | 5,000–60,000 |
| `SSE_REVALIDATE_MS` | 60,000 ms | 10,000–120,000 |

Inspect terminal failures with an authorized, read-only query of `outbox_events` where `state = 'failed'`. Use the event ID, organization ID, attempts, terminal timestamp and error code for diagnosis. With separate database roles, give the dispatcher and worker outbox lifecycle update access. The worker also needs scoped reads for event and recipient checks, row-lock privileges on organizations, users and targets, notification insert access, and target outcome update access. Keep payloads out of operational logs. [Outbox and worker contract](docs/architecture/workflows-and-realtime.md#outbox-and-worker-contract)

## Run PostgreSQL and Redis locally

On Windows, start Docker Desktop with the WSL2 Linux engine and the Docker Compose plugin. Run `docker version` and `docker compose version` in PowerShell. The first command should show both Client and Server versions. Run the commands below from the repository root.

1. Run `if (!(Test-Path .env)) { Copy-Item .env.example .env }`. If you already have a root `.env`, add any missing infrastructure settings from the template.
2. Set `POSTGRES_PASSWORD` and `REDIS_PASSWORD` to different randomly generated local passwords. The example leaves both blank so startup requires an explicit choice. Hex strings work without dotenv escaping.
3. The first PostgreSQL startup creates the database and login specified by `POSTGRES_DB` and `POSTGRES_USER` (both default to `worksphere_dev`). These settings and the initial password apply when the volume is empty. For an existing database, change credentials in PostgreSQL and update the local configuration together.
4. If a default host port is in use, set `POSTGRES_PORT` or `REDIS_PORT` to an available port in `.env`.

```powershell
docker compose config --quiet
docker compose up -d --wait postgres redis
docker compose ps
```

An **image** packages a program and its runtime. A **container** is a running instance of an image. Each **service** in Compose describes how Docker runs one of these programs. The first startup downloads missing images. `--wait` waits for both health checks to pass. PostgreSQL uses `pg_isready` to check that it accepts connections. Redis must return `PONG` to an authenticated client. The `unless-stopped` restart policy brings an exited service back up when Docker is running and respects a manual stop.

| Service | From Windows (default) | From a future container on the Compose network | Named volume and mount |
| --- | --- | --- | --- |
| PostgreSQL | `127.0.0.1:5432` | `postgres:5432` | `postgres_data` at `/var/lib/postgresql/data` |
| Redis | `127.0.0.1:6379` | `redis:6379` | `redis_data` at `/data` |

A **port mapping** forwards connections from a Windows port to the service's port inside Docker. Binding to `127.0.0.1` limits that entry point to this computer. Docker's dedicated `infrastructure` network lets containers find each other by service name. Inside a container, `127.0.0.1` means that container itself. Changing a host port leaves the internal address in the table intact.

Use the local PostgreSQL login and database from `.env`. Redis uses the default user and `REDIS_PASSWORD`. The ignored `.env` stores plaintext, and anyone with Docker administrative access can inspect container environments. Keep file access local and use `docker compose config --quiet` for validation because the full configuration can display passwords. These credentials are for development. PostgreSQL's initial login has administrative privileges.

Redis's health check runs `redis-cli` inside the container, where `REDISCLI_AUTH` supplies its password automatically. A PONG from that command does not indicate passwordless access. Earlier local connectivity checks verified that an unauthenticated request receives `NOAUTH`, while the running container and native `.env` credentials receive PONG. The API now connects Redis for the first auth request without a prior readiness probe. During Redis outages login and refresh return HTTP 503, and a later request can reconnect after recovery.

To stop the services and keep their containers, run `docker compose stop postgres redis`. To remove the project containers and network while keeping their named volumes, run `docker compose down`. Use the startup command above to bring them back. **Adding `--volumes` to `down` deletes the stored database and Redis data.** A named volume outlives a container. Keep separate backups for recovery from volume or disk loss. See the [storage and queue settings](docs/architecture/overview.md#local-data-services) for how each service uses its volume.

## Run the frontend locally

Use Node.js 24.x and npm 11.x. The repository specifies npm 11.12.1. From the repository root in PowerShell, install the locked dependencies and start the development server:

```powershell
npm.cmd ci
npm.cmd run dev:web
```

Open the exact origin configured as `AUTH_TRUSTED_ORIGIN` (the template uses [http://127.0.0.1:3000](http://127.0.0.1:3000)). The root route opens the protected workspace; unauthenticated visitors reach `/login`. Press `Ctrl+C` to stop the server. Use the same hostname consistently: `localhost` and `127.0.0.1` do not share host-only cookies.

Next.js development resources allow only the additional `127.0.0.1` host needed by this native setup. Restart `next dev` after changing `next.config.mjs`. A local smoke check verified HTTP 101 for the trusted HMR WebSocket origin. Wildcard origins remain disallowed.

Run these commands from the repository root:

| Command | Purpose |
| --- | --- |
| `npm.cmd run lint:web` | Check the frontend with ESLint |
| `npm.cmd run typecheck:web` | Generate Next.js route types and check TypeScript |
| `npm.cmd run test:web` | Run frontend Vitest and React Testing Library tests |
| `npm.cmd run build:web` | Create the production build |
| `npm.cmd run start:web` | Serve the production build after it succeeds |

npm manages both JavaScript workspaces through the root `package-lock.json`. The analytics service manages its Python dependencies separately.

## Start the connected services

After installing the JavaScript and Python dependencies described in this guide, start the services from the repository root. Keep a separate PowerShell terminal open for each application.

| Order | Command | What to check |
| --- | --- | --- |
| 1 | `docker compose up -d --wait postgres redis` | Both stores show `healthy` in `docker compose ps`. |
| 2 | [Prepare the database](#prepare-the-database) | The intended database has all committed migrations. |
| 3 | `npm.cmd run dev:api` | `(Invoke-WebRequest http://127.0.0.1:4000/ready).Content` shows dependency availability. |
| 4 | `npm.cmd run dev:web` | Open the configured frontend origin on port 3000 and verify the sign-in page. |
| Optional | Start [FastAPI](#run-analytics-locally) and the [analytics processes](#run-project-analytics-processing) if needed | Native FastAPI answers on port 8000. The core workspace can start before analytics. |

Use the root `.env` described in the [local data service setup](#run-postgresql-and-redis-locally). Express loads it at startup and reuses the Compose database name, login, passwords, and published ports. `POSTGRES_HOST` and `REDIS_HOST` both default to `127.0.0.1`. FastAPI reads the root file when launched from the root and selects its own settings. Compose uses the root file for interpolation. For these tools, existing shell variables take precedence. Configure `AUTH_TRUSTED_ORIGIN` to exactly match the browser origin, including the scheme and port, without a trailing slash. Browser API calls use the same-origin Next.js proxy so the backend's SameSite=Lax cookies are sent to the frontend origin.

Express uses `ANALYTICS_BASE_URL` (default `http://127.0.0.1:8000`). Next.js reads only `CORE_API_BASE_URL` from the shared file if the variable is absent from its process environment. The default is `http://127.0.0.1:4000`. A shell setting or an already-loaded Next.js workspace setting takes precedence. Use HTTP or HTTPS origins without embedded credentials, paths, query strings, or fragments. Restart the affected app after changing settings. Next.js uses this server-only origin to verify protected requests and to proxy browser API calls. The production build works offline from both application backends. See the [frontend authentication design](docs/architecture/frontend-authentication.md).

For the alternative Docker workflow, see [Run the complete stack in Docker](#run-the-complete-stack-in-docker). Stop the application containers first when following the native startup steps above.

### Provision a synthetic demo workspace

The regular `db:seed` fixtures remain locked and limited to `worksphere_verify` and `worksphere_test`. For manual browser verification, the separate demo command creates `demo.owner@example.test`, one organization, an owner membership, an explicit project grant, a project, milestone, and task. Run it only against the intended local `worksphere_dev` database after applying migrations. It requires `NODE_ENV=development`, an explicitly set loopback `POSTGRES_HOST` (`127.0.0.1` or `::1`), PostgreSQL port, database, username and password in the ignored `.env`, and a password entered locally. If an older `.env` omits `POSTGRES_HOST`, add `POSTGRES_HOST=127.0.0.1` after confirming that is the native database address; the demo command intentionally does not use the API's default. Run the command on the Windows host, not inside the API container where `POSTGRES_HOST=postgres`. It verifies `current_database()` and `current_user` before writing. Repeated runs update only the reserved demo user's password hash and do not duplicate records; conflicting reserved IDs or keys fail safely.

From the repository root in PowerShell, after reviewing the target values in your ignored `.env`:

```powershell
$secureDemoPassword = Read-Host 'Demo password (15–128 characters)' -AsSecureString
try {
  $env:NODE_ENV = 'development'
  $env:DEMO_PASSWORD = ([pscredential]::new('demo', $secureDemoPassword)).GetNetworkCredential().Password
  npm.cmd run db:demo --workspace=@worksphere/api
} finally {
  Remove-Item Env:DEMO_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
}
```

Sign in at the configured frontend origin with `demo.owner@example.test` and the entered password. No demo password is stored in the repository or printed by the command. A historical repeat-run check used a separate disposable PostgreSQL container.

### Troubleshoot readiness

- If Express exits on startup, check the **field names** in its diagnostic and the root template. Both store passwords, the JWT signing secret, and the exact trusted browser origin must be configured. Check for stale shell overrides before editing the file.
- If `/health` answers but `/ready` returns 503, read the `dependencies` object in the JSON response. Check the named store with `docker compose ps`. Verify host port and login settings and start a stopped store with `docker compose start --wait postgres` or `docker compose start --wait redis`. Refresh readiness after recovery.
- If only analytics is unavailable, check `http://127.0.0.1:8000/ready` directly and compare its origin with `ANALYTICS_BASE_URL`. Core API work can continue while analytics is down.
- If sign-in or the workspace says authentication is unavailable, check Express readiness and `CORE_API_BASE_URL`, then retry. If mutations are rejected, confirm `AUTH_TRUSTED_ORIGIN` matches the exact browser origin and use one hostname consistently.

## Run the API locally

Express contracts and credential-free Postman examples are described in the [API documentation guide](docs/api/README.md). Set `API_DOCS_ENABLED=true` to serve the local read-only Swagger UI at `/docs` and the specification at `/openapi.json`; exposure is disabled by default in every environment.

Use the same Node.js and npm prerequisites as the frontend. From the repository root in PowerShell:

```powershell
npm.cmd ci
npm.cmd run dev:api
```

The API listens on `http://127.0.0.1:4000` by default. Press `Ctrl+C` to drain requests and close its dependency connections. Start the stores, configure authentication and data-store settings, and [prepare the intended database](#prepare-the-database) before starting Express. `API_HOST` takes an IPv4 or IPv6 address and `API_PORT` takes an integer from 1 through 65535.

| Endpoint | Response |
| --- | --- |
| `GET /health` | HTTP 200 with `{"status":"ok"}` when the API can respond |
| `GET /ready` | HTTP 200 when the listener, PostgreSQL, and Redis are ready. HTTP 503 with the standard `NOT_READY` error during shutdown or a core outage. Completed checks report `available` or `unavailable` for each dependency, including optional analytics. |
| `GET /api/v1` | HTTP 200 with the API name and version |

Check liveness with `Invoke-RestMethod http://127.0.0.1:4000/health`. Responses include an `X-Request-Id` header. Error responses include a stable code, a safe message, and the same request ID in the response body.

| Command | Purpose |
| --- | --- |
| `npm.cmd run lint:api` | Check API code with ESLint |
| `npm.cmd run typecheck:api` | Check TypeScript for source code, tests, and test configuration |
| `npm.cmd run test:api` | Run Vitest and Supertest checks |
| `npm.cmd run build:api` | Compile API source code to `services/api/dist` |
| `npm.cmd run start:api` | Start the compiled API after a successful build |

## Run analytics locally

Use Python 3.11 with pip. The following commands run from the repository root in PowerShell and were verified with Python 3.11.9:

```powershell
python -m venv services/analytics/.venv
$analyticsPython = ".\services\analytics\.venv\Scripts\python.exe"
& $analyticsPython -m pip install -c services/analytics/constraints-py311.txt -e "./services/analytics[dev]"
& $analyticsPython -m app.main
```

The local API listens on `http://127.0.0.1:8000`. Open [Swagger UI](http://127.0.0.1:8000/docs) or fetch the [OpenAPI JSON](http://127.0.0.1:8000/openapi.json). Press `Ctrl+C` to stop Uvicorn.

FastAPI Swagger and OpenAPI are intended for internal engineering use. In deployment, keep the service on the private infrastructure network. The metrics operation documents its bearer scheme, streamed JSON request, 2,000,000-byte body limit, 5,000-task limit, correlation header, response, and safe errors. Import `docs/api/worksphere-analytics.postman_collection.json` for a synthetic request; set its credential variable only in a local unsynced environment.

The service reads `.env` from the current directory, so start it from the repository root to use the shared configuration. To override `ANALYTICS_HOST` or `ANALYTICS_PORT`, edit the root `.env`, copying `.env.example` only if the file is missing. The host accepts IPv4 or IPv6 addresses and the port accepts integers from 1 through 65535. Values already set in the shell take precedence.

| Endpoint | Response |
| --- | --- |
| `GET /health` | HTTP 200 with `{"status":"ok"}` |
| `GET /ready` | HTTP 200 with `{"status":"ready"}` after application startup, or HTTP 503 while it is unready |
| `GET /api/v1` | HTTP 200 with the analytics service name and API version |
| `POST /api/v1/project-metrics` | HTTP 200 with versioned project metrics; requires the deployment-held bearer secret |

### Run project analytics processing

When analytics processing is enabled, set `ANALYTICS_INTERNAL_SECRET` to the same random value in the dedicated worker and FastAPI environments. The analytics worker requires a secret of at least 32 characters and fails closed when it is absent; the normal API and default Compose profile do not require it. It must never be sent by a browser or copied into frontend code. The protected metrics endpoint rejects missing, invalid, malformed, or mismatched requests.

Analytics scheduling and processing are opt-in. Normal application startup does not enable background analytics and does not require the internal analytics credential. To enable the full isolated processing profile, set a randomly generated `ANALYTICS_INTERNAL_SECRET` of at least 32 characters in the process/deployment secret store, prepare the intended database, then run:

```powershell
docker compose --profile analytics up -d --build --wait analytics analytics-scheduler analytics-dispatcher analytics-worker
```

Stop these services with `docker compose --profile analytics stop analytics analytics-scheduler analytics-dispatcher analytics-worker` using the same profile configuration.

For native processing, build the API with `npm.cmd run build:api`. Run `npm.cmd run start:analytics-scheduler`, `npm.cmd run start:analytics-dispatcher`, and `npm.cmd run start:analytics-worker` in separate terminals. Point the worker's `ANALYTICS_BASE_URL` at the native FastAPI service and provide the same internal secret to FastAPI and the worker. Use the same intended, migrated PostgreSQL and Redis settings for all Express processing services.

The scheduler creates one snapshot per active project for the current UTC date, on the first eligible five-minute tick; older missed dates are skipped. A tick visits at most 50 organizations and creates at most 100 jobs. Owners and managers with current project access may request a refresh; the scheduled and manual paths share the same project/date identity, so repeated requests return the existing job rather than enqueueing duplicates. A failed daily job remains terminal and visible until a later daily key; refresh is not an operator retry control.

The project analytics API and workspace show the latest completed result, its snapshot date, `asOf` and computation time, and the latest pending/processing or failed job. A failed job exposes a sanitized error code, not exception text or request data. Access is checked against the current session, organization membership and explicit project grant for each read and refresh. Refresh requires trusted-origin and CSRF proof, and is limited to 120 requests per user per minute. The browser only calls Express; the internal bearer credential is used from the analytics worker to FastAPI and is never sent to the browser or written to logs.

Metric definitions and the durable job lifecycle are in the [analytics architecture contract](docs/architecture/workflows-and-realtime.md#analytics-contract). In brief: health reports completion percentage, status counts and overdue incomplete tasks; workload reports open and overdue counts by assignee plus unassigned totals; cycle time is first accepted in-progress transition to the accepted completion, in seconds; delivery reports on-time/late outcomes among completed tasks with due dates. Empty denominators are unavailable (`null`), not zero. Inputs include only active project tasks, are limited to 5,000 tasks and 2,000,000 bytes, and never include task descriptions or personal display data. FastAPI validates the versioned payload and response; the worker rejects oversized or malformed results.

The PostgreSQL job row is authoritative (`pending`, `leased`/`dispatched`, `completed`, or terminal `failed`). The BullMQ ID is stable per durable job; dispatch reconciliation repairs Redis loss and restart. The worker commits the result before acknowledging its queue delivery, and lease tokens fence stale workers. Network, 429 and 5xx failures retry with jitter for at most eight reserved attempts; permanent authentication/input/contract failures are recorded with sanitized codes. The default backoff ceiling is 15 minutes. No database transaction or organization lock is held during the FastAPI call. Scheduler, dispatcher and worker concurrency, polling, lease, request timeout and retry limits are bounded; shutdown is bounded to 10 seconds (Compose grants 15 seconds).

| Variable | Default | Accepted range |
| --- | ---: | ---: |
| `ANALYTICS_SCHEDULER_POLL_MS` | 300,000 ms | 60,000–3,600,000 |
| `ANALYTICS_SCHEDULER_BATCH_SIZE` | 100 jobs | 1–500 |
| `ANALYTICS_SCHEDULER_ORGANIZATION_BATCH_SIZE` | 50 organizations | 1–50 |
| `ANALYTICS_DISPATCHER_BATCH_SIZE` | 5 jobs | 1–50 |
| `ANALYTICS_DISPATCHER_LEASE_MS` | 60,000 ms | 10,000–300,000 |
| `ANALYTICS_DISPATCHER_POLL_MS` | 1,000 ms | 100–60,000 |
| `ANALYTICS_DISPATCHER_RECONCILE_MS` | 60,000 ms | 1,000–3,600,000 |
| `ANALYTICS_WORKER_CONCURRENCY` | 2 jobs | 1–8 |
| `ANALYTICS_HTTP_TIMEOUT_MS` | 5,000 ms | 1,000–30,000 |
| `ANALYTICS_RETRY_BASE_MS` | 30,000 ms | 100–300,000 |
| `ANALYTICS_RETRY_MAX_MS` | 900,000 ms | 1,000–3,600,000 |

Run the dedicated real-store analytics and processing tests through `node tests/e2e/run.mjs --integration --analytics-only`. The [browser runbook](docs/testing-browser.md) records the real production-stack analytics journey and final verification evidence. Do not start the opt-in workers against persistent development data merely to inspect job status.

Readiness covers the FastAPI application lifecycle. Responses carry an `X-Request-Id` header and errors use the shared WorkSphere JSON envelope.

`pyproject.toml` declares the build backend, runtime dependencies, and optional development tools. `constraints-py311.txt` pins the transitive versions resolved on Python 3.11, including AnyIO, which also provides the pytest plugin for HTTPX tests. The editable install lets Uvicorn and pytest load changes from the source tree.

```powershell
Push-Location services/analytics
try {
    & .\.venv\Scripts\python.exe -m pip check
    & .\.venv\Scripts\python.exe -m pytest
    & .\.venv\Scripts\python.exe -m ruff check .
    & .\.venv\Scripts\python.exe -m ruff format --check .
} finally {
    Pop-Location
}
```

The standalone task/activity processor validates an authorized JSONL export and
generates JSON or CSV reports. It expects a supplied export file or stream.
Integration with a PostgreSQL export endpoint and the web reporting interface
is deferred. From `services/analytics`, run:

```powershell
& .\.venv\Scripts\python.exe -m worksphere_metrics.cli process --input export.jsonl --output report.json --format json
& .\.venv\Scripts\python.exe -m worksphere_metrics.cli process --input export.jsonl --output report.csv --format csv
```

Use `-` for stdin or stdout. File reports are atomically replaced after
processing; stdout may be partial if writing fails. See the [advanced Python
processing contract](docs/architecture/advanced-python-processing.md) for the
input limits, report schemas, and exit codes.

The synthetic fixture and benchmark tools run locally alongside the processor:

```powershell
Push-Location services/analytics
& .\.venv\Scripts\python.exe -m benchmarks.generate_synthetic `
  --output ..\..\tmp\synthetic_smoke.jsonl `
  --seed 202703 --tasks 1000 --activities 10000 --projects 20 --assignees 100
& .\.venv\Scripts\python.exe -m worksphere_metrics.cli process `
  --input benchmarks\fixtures\synthetic_known.jsonl `
  --output ..\..\tmp\synthetic_known_report.json --format json
& .\.venv\Scripts\python.exe -m benchmarks.benchmark_processing `
  --seed 202703 --repetitions 3 --activity-volumes 60 --task-volumes 20 `
  --activity-task-ratio 6 --projects 3 --assignees 5
Pop-Location
```

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Continuous integration

The [CI workflow](.github/workflows/ci.yml) runs on pull requests targeting `main` and pushes to `main`. **Frontend**, **Express**, **Python**, and **Chromium core workflow** run independently on Ubuntu and require only the repository and public dependencies. CI uses Node.js 24.15.0 with its bundled npm 11.12.1 and Python 3.11. [Run the equivalent checks locally](docs/contributing.md#run-the-ci-checks-locally). The focused browser job creates isolated stores; see [browser prerequisites, commands and observed evidence](docs/testing-browser.md). Image build and dependency checks are configured separately; registry publishing and controlled deployment require the [release setup](docs/operations/release-pipeline.md).

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview and service flow](docs/architecture/overview.md)
- [Core database ER diagram](docs/architecture/data-model.md)
- [Production provisioning](docs/operations/production-provisioning.md)
- [Operations and monitoring](docs/operations/observability.md)
- [Backup and isolated restore](docs/operations/backup-restore.md)
- [Reviewed release and rollback](docs/operations/release-pipeline.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)

### Controlled job recovery

The operator CLI inspects one terminal job at a time and can recover eligible `notification`, `reminder`, `attachment`, `webhook`, and `analytics` jobs. Build the API first, then run `npm run jobs:recovery --workspace=@worksphere/api -- inspect FAMILY JOB_ID` or `npm run jobs:recovery --workspace=@worksphere/api -- recover FAMILY JOB_ID --confirm INC-REFERENCE`. Output contains only IDs, state, counts, timestamps, and sanitized error codes. The reference is operator-supplied metadata, not proof of identity.

Provision a dedicated `worksphere_recovery_operator` PostgreSQL role and grant it only to an authenticated operational login with the minimum table read/update and audit insert privileges required by the CLI. Use a protected operator connection configuration. The CLI checks database role membership and records `current_user` in an append-only audit event. Deployment must verify the actual login-to-human mapping; this repository does not provision production roles. Inspect the failed record and its error code before recovery. A recovery transaction retains the original ID, copies current attempts into cumulative history, increments a two-recovery limit, and requeues through the existing dispatcher. Keep the dispatcher and family worker running; a crash between database commit and queue reconciliation is recovered by a later dispatcher pass. Never manually resend a delivery in `sending` or `unknown`; investigate the provider outcome and signed callbacks, then use the invitation replacement workflow if appropriate.
