# Architecture overview

This guide describes the application architecture. The [workflow and real-time design](workflows-and-realtime.md) covers rules, transactional targeting, durable jobs, SSE, reminders, and project analytics. The [audit history API](audit-history.md) defines owner organization access, granted owner/auditor project access, safe event projections and signed pagination. The browser provides scoped audit browsing.

## Repository foundation

`apps/web` and `services/api` are npm workspaces managed by the root `package.json` and `package-lock.json`. The Next.js App Router provides sign-in and a protected workspace shell. The Express API exposes `/health`, `/ready`, and `/api/v1`. The server entry point validates configuration, owns the dependency connections, and injects the checks into the application factory. Tests can supply the same check functions with controlled results and run independently of Docker. See the [frontend authentication design](frontend-authentication.md).

`services/analytics` is a separate Python 3.11 distribution. Uvicorn serves the FastAPI application, which exposes health, readiness, API identification, and OpenAPI documentation. Readiness tracks the FastAPI lifespan. The distribution also includes `worksphere_metrics`, which is importable without loading the HTTP service. Express retains ownership of core business data. See the [local analytics setup](../local-development.md#run-analytics-locally) for installation, startup, documentation URLs, and checks.

`tests/e2e` runs browser journeys and isolated PostgreSQL/Redis verification. `infra` is reserved for deployment configuration.

## Local data services

The root [Compose file](../../compose.yaml) runs PostgreSQL and Redis under the `worksphere` project. Windows clients use loopback port mappings. The API joins `worksphere_infrastructure` and connects by service name and internal port. The [local setup guide](../local-development.md#run-postgresql-and-redis-locally) covers prerequisites, credentials, addresses, health, startup, and safe shutdown.

| Service | Storage and recovery |
| --- | --- |
| PostgreSQL 17 | The server stores its database files and write-ahead log in `worksphere_postgres_data` at `/var/lib/postgresql/data`. A replacement container mounts the same cluster and can read previously committed transactions. |
| Redis 7.4 | Redis keeps keys in memory and records writes in an append-only file (AOF) on `worksphere_redis_data` at `/data`. On startup, Redis replays that file. With `appendfsync everysec`, a sudden host failure can lose roughly the last second of writes. |

At a configured memory limit, `maxmemory-policy noeviction` makes Redis reject writes that need more memory. Evicting arbitrary keys could otherwise delete pending jobs or queue metadata. PostgreSQL is the authoritative record for recovering and deduplicating business effects. Redis authenticates its default user with a password hash supplied at startup.

Both services use compact, patch-versioned official Alpine images. PostgreSQL 17 is supported through November 2029 and appears in Prisma's supported database matrix. Redis 7.4 has long-term support through December 2029 and meets BullMQ's Redis 6.2 minimum. The disposable integration suites exercise the application migrations, dispatch, and recovery. [PostgreSQL version policy](https://www.postgresql.org/support/versioning/) · [Prisma database support](https://docs.prisma.io/docs/orm/reference/supported-databases) · [Redis database lifecycle](https://redis.io/docs/latest/operate/rs/installing-upgrading/product-lifecycle/) · [BullMQ compatibility](https://docs.bullmq.io/guide/redis-tm-compatibility/) · [BullMQ persistence and eviction guidance](https://docs.bullmq.io/guide/going-to-production)

## Service connectivity and readiness

Express liveness answers whether its HTTP process can respond. Readiness answers whether the core API can accept work. It requires a listening process, an authenticated PostgreSQL query returning 1, and an authenticated Redis PING returning PONG. A FastAPI outage affects analytics only. The checks run concurrently with a two-second ceiling per check, so one slow service can delay a readiness response by at most its check budget under normal scheduling.

- The process-owned PostgreSQL pool reuses up to five connections and releases idle ones after ten seconds. Acquisition and server statement deadlines are 750 ms each, with a one-second client query timeout. Prisma 7.10.1 and readiness share this pool. Shutdown disconnects Prisma before ending the pool. See the [identity and tenancy schema](identity-database.md).
- The Redis client authenticates once per connection. A startup defect previously affected the first login: auth rate limiting previously used a lazy client before any readiness probe established its connection, so an initial login could return `AUTH_UNAVAILABLE` until `/ready` ran. Authentication and readiness now call the same single-flight connection lifecycle. A later request can reconnect after a failed handshake or disconnect without a readiness probe. Connection and command timeouts remain 750 ms, with a one-second socket timeout for pending commands. Offline buffering and automatic command retries remain disabled; rate limiting still fails closed. BullMQ workers use dedicated Redis connections and retry settings.
- Historical authentication outage verification used a compiled API and disposable PostgreSQL/Redis containers. Invalid credentials returned `401 AUTHENTICATION_FAILED` on the first request, before any `/ready` call; pausing Redis changed login to `503 AUTH_UNAVAILABLE`; unpausing Redis restored `401 AUTHENTICATION_FAILED` without a readiness probe or API restart. The temporary containers were removed, and the original data containers remained healthy. The isolated suite passed 106/106 tests, the API unit suite 67/67, and the frontend suite 21/21. This historical run covered HTTP authentication. The browser runbook records subsequent cookie coverage and remaining multi-tab cases.
- Express sends an HTTP GET to FastAPI's `/ready` with the validated inbound request ID (or one generated by middleware). The one-second fetch deadline includes response reading. The client checks the HTTP status and JSON body. A timeout, transport error, or unexpected body becomes a sanitized unavailable status. Introduce service authentication before adding protected analytics operations.
- The earlier landing page allowed three seconds for Express readiness. The protected workspace replaced that page. Its server layout checks `auth/me` without caching. The build can complete with all application servers stopped. On shutdown Express drains active HTTP requests, closes remaining HTTP connections at ten seconds, disconnects Redis, and ends the pool.

See the [startup and troubleshooting guide](../local-development.md#start-the-connected-services) for environment precedence, addresses, and manual checks.

### Local outage verification

The initial dependency-outage drill used the production Next.js build of the time, compiled Express, FastAPI, and the local data containers. The checks below describe the historical landing page.

| Observed condition | Express liveness / readiness | Landing page |
| --- | --- | --- |
| All services running | 200 / 200, all three dependencies available | Core API ready |
| PostgreSQL stopped | 200 / 503, PostgreSQL unavailable | Core API unavailable |
| Same PostgreSQL container restarted | 200 / 200, all available | Core API ready |
| Redis stopped | 200 / 503, Redis unavailable | Core API unavailable |
| Same Redis container restarted | 200 / 200, all available | Core API ready |
| FastAPI stopped | 200 / 200, analytics unavailable | Core API ready |
| Express stopped | Listener closed | HTTP 200, Core API unavailable |

The API retained the supplied request ID in the outage responses. After the drill, both original container IDs were healthy and the three temporary application listeners were closed.

## Application containers

The web and API builds use the root npm lockfile and the official Node Debian slim image. Next.js traces runtime dependencies from the monorepo root into its standalone output. The web image includes the nested `apps/web/server.js` entry point and copies the generated static files into `apps/web/.next/static`. It verifies workspace requests on demand using the API origin supplied when the container starts. The API compiles TypeScript in one stage and installs lockfile-pinned production dependencies in another. Its runtime contains compiled JavaScript and production dependencies.

Analytics uses the official Python 3.11 Debian slim image. Its build creates a wheel using the pinned build backend and installs it into a virtual environment with the repository's dependency constraints. The runtime copies that environment and starts the existing Uvicorn entry point. All three run as non-root users and use exec-form commands so Docker can deliver shutdown signals directly to the application.

All builds use the repository root as their context. The root `.dockerignore` excludes credentials, Git metadata, private planning and reference material, local dependencies, and build outputs. Dockerfiles copy manifests before code where the dependency install can be reused by Docker's layer cache. The final stages copy the files needed to run each app. Use the [Compose runbook](../local-development.md#run-the-complete-stack-in-docker) for startup, health checks, networking, switching to native development, and preserving data volumes.

The initial container smoke verified all five services on Docker Desktop for Linux amd64. Express stayed ready and restarted successfully while FastAPI was stopped. FastAPI and Express logged graceful shutdown and exited with status 0. Next.js handled SIGTERM and returned its expected status 143. The original PostgreSQL and Redis containers retained their named storage throughout. Runtime checks covered the three application UIDs, credential and private-file exclusion, and an independent Linux import of `worksphere_metrics`.

## Current service architecture

![WorkSphere system architecture with browser, API, persistence, workers and external adapters](../assets/architecture.svg)

~~~mermaid
flowchart LR
    Browser["Browser"] <-->|Pages, REST and SSE| Web["Next.js UI and same-origin proxy"]
    Web <-->|Authorized requests and SSE| API["Express API"]
    API <-->|Business data, audit and outbox| DB[("PostgreSQL")]
    Schedulers["Reminder and analytics schedulers"] -->|Durable jobs and occurrences| DB
    Dispatchers["Dispatchers"] <-->|Claims and leases| DB
    Dispatchers -->|Stable job IDs| Redis[("Redis and BullMQ")]
    Redis -->|Job delivery| Workers["Notification and analytics workers"]
    Workers <-->|Durable outcomes| DB
    Workers -->|Live invalidations| Redis
    Redis -->|Transient hints| API
    Workers <-->|Authenticated metrics requests| Python["FastAPI"]
    Exports["Supplied JSONL export"] --> CLI["Standalone Python CLI"]
    CLI --> Reports["CSV and JSON files or streams"]
~~~

| Component | Responsibility and boundary |
| --- | --- |
| `apps/web` | Protected layouts, authorized API reads and mutations, and browser reconciliation. |
| `services/api` | Business records, tenant access policy, session handling, audit, activity, workflow rules, inbox, and project analytics results. |
| Schedulers, dispatchers, and workers | Schedule reminders and project snapshots, deliver BullMQ jobs, and commit durable results or notification outcomes. |
| PostgreSQL | Authoritative business data, integrity constraints, append-only history, durable identities and jobs. |
| Redis | Rate-limit buckets, queue delivery, and best-effort live hints. Recovery of unfinished work uses PostgreSQL. |
| `services/analytics` | FastAPI calculates metrics from scoped inputs. The CLI processes supplied exports independently of the HTTP service and PostgreSQL. |

Local Compose separates the web-facing and infrastructure bridges. Mailpit/RustFS support local email and private object storage; Resend and private S3-compatible storage (verified with Supabase; R2 supported but not hosted-verified) provide external adapters. Signed Resend callbacks use the dedicated webhook worker. The existing Azure setup uses HTTPS through Nginx and Let's Encrypt. The upgraded release still requires rollout verification, monitoring checks and an isolated restore.

## Security and data boundaries

- **Session and account lifecycle.** Password verifiers use Argon2id. The browser uses same-origin cookies through Next.js. The API rotates hashed refresh tokens atomically and clears sessions on logout or detected reuse. The API guards mutations with a trusted origin, session-bound CSRF proof, and applicable rate limits. Registration, mailbox verification, and recovery use purpose-bound, expiring, single-use email proof with bounded intake and delivery retries. Password change and recovery revoke sessions according to the credential policy. [Frontend authentication](frontend-authentication.md) · [Identity persistence](identity-database.md#authentication-and-browser-contract) · [Identity email](identity-email.md)
- **Tenant and project access.** Active organization membership, role, and an explicit project grant govern content access, including nested tasks, attachments, analytics, and live reconciliation. Owners have a separate project administration directory for metadata and grant management. Owners still require a grant for restricted content, and platform administration supplies no tenant authority. Members can change only the status of their own assigned tasks. Auditors use read-only project views. [Project administration](project-administration.md) · [Audit history](audit-history.md)
- **Private attachments and email.** The API authorizes uploads and download requests at task scope. A short-lived presigned URL serves an authorized download. Durable cleanup tracks object deletion and retries. Mailpit and RustFS cover local integration paths, while Resend and a private S3-compatible bucket serve the hosted configuration. The Resend callback path verifies signatures and deduplicates provider deliveries. [Attachment lifecycle](attachment-cleanup.md) · [Email callbacks](email-webhooks.md)
- **Analytics isolation.** The worker obtains bounded project inputs from PostgreSQL and calls FastAPI with an internal service credential. FastAPI validates and computes the response without accessing the business database. The worker persists the snapshot and job outcome. The separate Python CLI processes supplied JSONL exports into CSV or JSON. [Analytics contract](workflows-and-realtime.md#analytics-contract) · [Standalone export processor](advanced-python-processing.md)

## Workspace queries

Owners and managers see project delivery counts, overdue and upcoming work, and a short progress preview. Members see counts scoped to their own assignments and can page through **My tasks** within their active organization. Auditors see read-only project discovery. Dashboard reads use a repeatable-read PostgreSQL snapshot and active-grant predicates across counts and previews. Grouped aggregates cover the full authorized scope, while deadline and project previews cap their results. This keeps the initial read independent of a request per project.

Project discovery searches titles and project keys on the server and returns bounded cursor pages. Assigned-task searches also run on the server and can combine a title search with a status filter. Both apply authorization before returning a page. [HTTP contracts](../api/README.md)

## CI and deployment

GitHub Actions runs frontend, API, PostgreSQL/Redis integration, Python, and Chromium checks. Container checks are separate from the digest-bound release workflow, which requires exact-revision CI, image scans and approval before deployment. Local Compose supports an isolated development environment with independently enabled worker profiles. Azure rollout for the upgraded version is pending. [Deployment strategy](../operations/deployment-strategy.md) · [Release pipeline](../operations/release-pipeline.md)

## One task update

1. The browser sends an edit with the version the user opened. Express checks the session, membership, role, and task access.
2. PostgreSQL updates the task only if the version still matches. The accepted edit, activity record, and outbox entry commit in one transaction. A stale edit returns a conflict and the UI preserves the draft.
3. The dispatcher forwards pending outbox events to BullMQ. The notification worker rechecks access and records target outcomes in PostgreSQL. A durable event and recipient key makes notification creation safe to repeat. Exhausted events retain a sanitized error and terminal state for inspection. The controlled recovery CLI can replay eligible terminal jobs within a bounded budget.
4. Express sends a tenant-scoped update through Server-Sent Events (SSE), an HTTP connection that lets the server push updates to an open browser. The browser refreshes the task through the authorized API. The application refetches on reconnect and reconciles every 60 seconds while visible because transient events may be missed.
5. For an analytics job, the worker reads tenant-scoped inputs and calls FastAPI. FastAPI computes the results. The worker persists the project snapshot result and job status. The browser reads results through the authorized Express API.

PostgreSQL is authoritative because it can enforce relationships and commit related writes together, even when requests race or a worker stops. Express owns the schema, migrations, access policy, and record lifecycle. FastAPI can be independently deployed because its boundary is the analytics input and output contract. The Python service needs scoped input and service credentials, with core record creation and changes handled by Express and its worker.

## Backend HTTP and persistence boundaries

See [backend responsibilities](backend-layering.md) for organization, project and
work controllers, scoped repositories, transaction ownership and remaining inline
persistence.
