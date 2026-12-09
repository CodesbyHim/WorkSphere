# Architecture overview

The [Workflow Automation and Real-Time Architecture](workflows-and-realtime.md) covers workflow rules, transactional recipient selection, outbox dispatch and durable notification processing. It also describes planned SSE, reminders and analytics jobs.

This describes the approved design and planned service boundaries.

## Repository foundation

`apps/web` and `services/api` are npm workspaces managed by the root `package.json` and `package-lock.json`. The Next.js App Router provides sign-in and a protected workspace shell. The Express API exposes `/health`, `/ready`, and `/api/v1`. The server entry point validates configuration, owns the dependency connections, and injects the checks into the application factory. Tests can supply the same check functions with controlled results and run independently of Docker. See the [frontend authentication design](frontend-authentication.md).

`services/analytics` is a separate Python 3.11 distribution. Uvicorn serves the FastAPI application, which exposes health, readiness, API identification, and OpenAPI documentation. Readiness tracks the FastAPI lifespan. The distribution also includes `worksphere_metrics`, which is importable without loading the HTTP service. Express retains ownership of core business data. See the [local analytics setup](../../README.md#run-analytics-locally) for installation, startup, documentation URLs, and checks.

`tests/e2e` and `infra` are reserved for browser tests and deployment configuration.

## Local data services

The root [Compose file](../../compose.yaml) runs PostgreSQL and Redis under the `worksphere` project. Windows clients use loopback port mappings. The API joins `worksphere_infrastructure` and connects by service name and internal port. The [local setup guide](../../README.md#run-postgresql-and-redis-locally) covers prerequisites, credentials, addresses, health, startup, and safe shutdown.

| Service | Storage and recovery |
| --- | --- |
| PostgreSQL 17 | The server stores its database files and write-ahead log in `worksphere_postgres_data` at `/var/lib/postgresql/data`. A replacement container mounts the same cluster and can read previously committed transactions. |
| Redis 7.4 | Redis keeps keys in memory and records writes in an append-only file (AOF) on `worksphere_redis_data` at `/data`. On startup, Redis replays that file. With `appendfsync everysec`, a sudden host failure can lose roughly the last second of writes. |

At a configured memory limit, `maxmemory-policy noeviction` makes Redis reject writes that need more memory. Evicting arbitrary keys could otherwise delete pending jobs or queue metadata. PostgreSQL will remain the authoritative record for recovering and deduplicating business effects. Redis authenticates its default user with a password hash supplied at startup.

Both services use compact, patch-versioned official Alpine images. PostgreSQL 17 is supported through November 2029 and appears in Prisma's supported database matrix. Redis 7.4 has long-term support through December 2029 and meets BullMQ's Redis 6.2 minimum. Application-level migration and queue checks belong to their respective integration tasks. [PostgreSQL version policy](https://www.postgresql.org/support/versioning/) · [Prisma database support](https://docs.prisma.io/docs/orm/reference/supported-databases) · [Redis database lifecycle](https://redis.io/docs/latest/operate/rs/installing-upgrading/product-lifecycle/) · [BullMQ compatibility](https://docs.bullmq.io/guide/redis-tm-compatibility/) · [BullMQ persistence and eviction guidance](https://docs.bullmq.io/guide/going-to-production)

## Service connectivity and readiness

Express liveness answers whether its HTTP process can respond. Readiness answers whether the core API can accept work. It requires a listening process, an authenticated PostgreSQL query returning 1, and an authenticated Redis PING returning PONG. A FastAPI outage affects analytics only. The checks run concurrently with a two-second ceiling per check, so one slow service can delay a readiness response by at most its check budget under normal scheduling.

- The process-owned PostgreSQL pool reuses up to five connections and releases idle ones after ten seconds. Acquisition and server statement deadlines are 750 ms each, with a one-second client query timeout. Prisma 7.10.1 and readiness share this pool. Shutdown disconnects Prisma before ending the pool. See the [identity and tenancy schema](identity-database.md).
- The Redis client authenticates once per connection. Task 020A fixed a startup defect: auth rate limiting previously used a lazy client before any readiness probe established its connection, so an initial login could return `AUTH_UNAVAILABLE` until `/ready` ran. Authentication and readiness now call the same single-flight connection lifecycle. A later request can reconnect after a failed handshake or disconnect without a readiness probe. Connection and command timeouts remain 750 ms, with a one-second socket timeout for pending commands. Offline buffering and automatic command retries remain disabled; rate limiting still fails closed. Future BullMQ workers may need dedicated connections and different retry settings for blocking jobs.
- Task 020A live verification used a compiled API and disposable PostgreSQL/Redis containers. Invalid credentials returned `401 AUTHENTICATION_FAILED` on the first request, before any `/ready` call; pausing Redis changed login to `503 AUTH_UNAVAILABLE`; unpausing Redis restored `401 AUTHENTICATION_FAILED` without a readiness probe or API restart. The temporary containers were removed, and the original data containers remained healthy. The isolated suite passed 106/106 tests, the API unit suite 67/67, and the frontend suite 21/21. Browser cookie and cross-tab checks remain pending.
- Express sends an HTTP GET to FastAPI's `/ready` with the validated inbound request ID (or one generated by middleware). The one-second fetch deadline includes response reading. The client checks the HTTP status and JSON body. A timeout, transport error, or unexpected body becomes a sanitized unavailable status. Introduce service authentication before adding protected analytics operations.
- The earlier landing page allowed three seconds for Express readiness. Task 020 replaces that page with a protected workspace; its server layout checks `auth/me` without caching. The build can complete with all application servers stopped. On shutdown Express drains active HTTP requests, closes remaining HTTP connections at ten seconds, disconnects Redis, and ends the pool.

See the [startup and troubleshooting guide](../../README.md#start-the-connected-services) for environment precedence, addresses, and manual checks.

### Local outage verification

Task 010 used the then-current production Next.js build, compiled Express server, FastAPI, and the existing WorkSphere data containers. The historical landing page built with the application backends stopped. Each live check requested fresh server-rendered HTML. That landing page was replaced in Task 020; the table below records the Task 010 drill, not current frontend behavior.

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

All builds use the repository root as their context. The root `.dockerignore` excludes credentials, Git metadata, private planning and reference material, local dependencies, and build outputs. Dockerfiles copy manifests before code where the dependency install can be reused by Docker's layer cache. The final stages copy the files needed to run each app. Use the [Compose runbook](../../README.md#run-the-complete-stack-in-docker) for startup, health checks, networking, switching to native development, and preserving data volumes.

Task 011 verified all five services on Docker Desktop for Linux amd64. Express stayed ready and restarted successfully while FastAPI was stopped. FastAPI and Express logged graceful shutdown and exited with status 0. Next.js handled SIGTERM and returned its expected status 143. The original PostgreSQL and Redis containers retained their named storage throughout. Runtime checks covered the three application UIDs, credential and private-file exclusion, and an independent Linux import of `worksphere_metrics`.

## Planned service architecture

```mermaid
flowchart LR
    Browser["Browser"] <-->|HTTPS| Proxy["Reverse proxy"]
    Proxy -->|Pages| Web["Next.js UI"]
    Proxy <-->|REST and SSE| API["Express API"]
    Web -->|Server-side reads when needed| API
    API <-->|Business data and outbox| DB[("PostgreSQL")]
    Worker["Node worker"] <-->|Outbox and durable results| DB
    Worker <-->|BullMQ jobs and live events| Redis[("Redis")]
    API <-->|Live event channel| Redis
    Worker <-->|Authenticated analytics requests| Python["FastAPI and metrics package"]
    Worker -->|Sandbox sends| Email["Email provider"]
    Email -->|Signed callbacks| Proxy
    API <-->|Private attachments| Storage["Object storage"]
    Worker -->|Report files| Storage
```

| Component | Responsibility |
| --- | --- |
| `apps/web` | Renders role-specific pages, protected navigation, forms, and live updates. Uses API responses to display permitted data. |
| `services/api` | Express owns identities, memberships, sessions, project data, workflow rules, notifications, file and report metadata, and history. It validates requests and checks organization and record access. |
| Worker in `services/api` | Runs as a separate process with the same business modules. Dispatches pending events and handles notifications, reminders, analytics, retries, and recovery. |
| `services/analytics` | FastAPI authenticates service requests and computes derived results from scoped inputs. The reusable Python package streams large task-activity exports and generates reports. |
| PostgreSQL | Stores authoritative business records and the relationships, transaction history, and durable job state the application needs to recover. |
| Redis and BullMQ | Hold the job queue and transient live events. PostgreSQL retains the information needed to recover pending work and deduplicate business effects. |
| Infrastructure and providers | The proxy handles public HTTPS. PostgreSQL, Redis, and FastAPI stay on the internal network. Object storage holds private file bytes. The email provider handles sandbox delivery and callbacks. |

## One task update

1. The browser sends an edit with the version the user opened. Express checks the session, membership, role, and task access.
2. PostgreSQL updates the task only if the version still matches. The accepted edit, activity record, and outbox entry commit in one transaction. A stale edit returns a conflict and the UI preserves the draft.
3. The dispatcher forwards pending outbox events to BullMQ. The notification worker rechecks access and records target outcomes in PostgreSQL. A durable event and recipient key makes notification creation safe to repeat. Failed events remain inspectable for controlled recovery.
4. Express sends a tenant-scoped update through Server-Sent Events (SSE), an HTTP connection that lets the server push updates to an open browser. The browser refreshes the task through the authorized API. The application should refetch after reconnecting because transient events may be missed.
5. For an analytics job, the worker reads tenant-scoped inputs and calls FastAPI. FastAPI computes the results. The worker persists report status and ownership through the Express business modules.

PostgreSQL is authoritative because it can enforce relationships and commit related writes together, even when requests race or a worker stops. Express owns the schema, migrations, access policy, and record lifecycle. FastAPI can be independently deployed because its boundary is the analytics input and output contract. The Python service needs scoped input and service credentials, with core record creation and changes handled by Express and its worker.
