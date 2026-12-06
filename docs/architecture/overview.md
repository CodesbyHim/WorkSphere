# Architecture overview

This describes the approved design and planned service boundaries.

## Repository foundation

`apps/web` and `services/api` are npm workspaces managed by the root `package.json` and `package-lock.json`. The web workspace serves a static landing page from the Next.js App Router in `apps/web/src/app`. The Express API exposes `/health`, `/ready`, and `/api/v1`. The application factory configures routes and middleware, while the server entry point validates configuration and manages the listener. API readiness currently reflects the process lifecycle. During shutdown, the server stops accepting connections and allows up to ten seconds for active requests to finish.

`services/analytics` is a separate Python 3.11 distribution. Uvicorn serves the FastAPI application, which exposes health, readiness, API identification, and OpenAPI documentation. Readiness tracks the FastAPI lifespan. The distribution also includes `worksphere_metrics`, which is importable without loading the HTTP service. Express retains ownership of core business data. See the [local analytics setup](../../README.md#run-analytics-locally) for installation, startup, documentation URLs, and checks.

`tests/e2e` and `infra` are reserved for browser tests and deployment configuration.

## Local data services

The root [Compose file](../../compose.yaml) runs two data services under the `worksphere` project. Windows clients use loopback port mappings. A future application container can join `worksphere_infrastructure` and connect using the service name and internal port. Express and FastAPI currently report process readiness independently of these stores. The [local setup guide](../../README.md#run-postgresql-and-redis-locally) covers Docker prerequisites, credentials, addresses, health, startup, and safe shutdown.

| Service | Storage and recovery |
| --- | --- |
| PostgreSQL 17 | The server stores its database files and write-ahead log in `worksphere_postgres_data` at `/var/lib/postgresql/data`. A replacement container mounts the same cluster and can read previously committed transactions. |
| Redis 7.4 | Redis keeps keys in memory and records writes in an append-only file (AOF) on `worksphere_redis_data` at `/data`. On startup, Redis replays that file. With `appendfsync everysec`, a sudden host failure can lose roughly the last second of writes. |

At a configured memory limit, `maxmemory-policy noeviction` makes Redis reject writes that need more memory. Evicting arbitrary keys could otherwise delete pending jobs or queue metadata. PostgreSQL will remain the authoritative record for recovering and deduplicating business effects. Redis authenticates its default user with a password hash supplied at startup.

Both services use compact, patch-versioned official Alpine images. PostgreSQL 17 is supported through November 2029 and appears in Prisma's supported database matrix. Redis 7.4 has long-term support through December 2029 and meets BullMQ's Redis 6.2 minimum. Application-level migration and queue checks belong to their respective integration tasks. [PostgreSQL version policy](https://www.postgresql.org/support/versioning/) · [Prisma database support](https://docs.prisma.io/docs/orm/reference/supported-databases) · [Redis database lifecycle](https://redis.io/docs/latest/operate/rs/installing-upgrading/product-lifecycle/) · [BullMQ compatibility](https://docs.bullmq.io/guide/redis-tm-compatibility/) · [BullMQ persistence and eviction guidance](https://docs.bullmq.io/guide/going-to-production)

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
3. The worker forwards pending outbox events to BullMQ. A durable event and recipient key makes notification creation safe to repeat. Failed jobs remain inspectable for controlled recovery.
4. Express sends a tenant-scoped update through Server-Sent Events (SSE), an HTTP connection that lets the server push updates to an open browser. The browser refreshes the task through the authorized API. The application should refetch after reconnecting because transient events may be missed.
5. For an analytics job, the worker reads tenant-scoped inputs and calls FastAPI. FastAPI computes the results. The worker persists report status and ownership through the Express business modules.

PostgreSQL is authoritative because it can enforce relationships and commit related writes together, even when requests race or a worker stops. Express owns the schema, migrations, access policy, and record lifecycle. FastAPI can be independently deployed because its boundary is the analytics input and output contract. The Python service needs scoped input and service credentials, with core record creation and changes handled by Express and its worker.
