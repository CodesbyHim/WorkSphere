# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

The Next.js landing page displays core API readiness. Express checks PostgreSQL, Redis, and the FastAPI readiness endpoint. Application workflows and analytics calculations are planned.

The first PostgreSQL migration implements the identity and organization tables. See the [database schema, migration, seed and test guide](docs/architecture/identity-database.md).

## Planned capabilities

- Manage organizations, teams, invitations, and role-based access.
- Plan projects and milestones, assign tasks and subtasks, and collaborate through comments and attachments.
- Automate notifications and reminders with workflow rules, follow live updates, and review activity and audit history.
- Analyze project health, workload, cycle time, and delivery through dashboards and reports.

Next.js renders the interface. Express owns business rules and permissions, backed by PostgreSQL. Redis and BullMQ support a separate worker for asynchronous jobs. FastAPI processes organization-scoped inputs for analytics. The CI workflow defines checks for all three application services.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/web` | Next.js frontend with the App Router, TypeScript, Tailwind CSS, and ESLint |
| `services/api` | Express API foundation with TypeScript and HTTP tests |
| `services/analytics` | FastAPI service foundation and reusable Python metrics package |
| `compose.yaml` | Local PostgreSQL and Redis services, network, and persistent volumes |
| `tests/e2e` | Placeholder for Playwright browser tests |
| `infra` | Placeholder for deployment and infrastructure configuration |
| `docs` | Product requirements, architecture, and engineering documentation |

## Run the complete stack in Docker

Start Docker Desktop in Linux container mode. Use the same ignored root `.env` and development credentials as the [data service setup](#run-postgresql-and-redis-locally). Stop any native WorkSphere servers using ports 3000, 4000, or 8000 before starting the stack.

```powershell
docker compose config --quiet
docker compose build web api analytics
docker compose up -d --wait
docker compose ps
```

| Service | Windows URL or address by default | Address within the Compose network |
| --- | --- | --- |
| Web | `http://127.0.0.1:3000` | `web:3000` on `frontend` |
| Express | `http://127.0.0.1:4000/ready` | `api:4000` on both networks |
| FastAPI | `http://127.0.0.1:8000/docs` | `analytics:8000` on `infrastructure` |
| PostgreSQL | `127.0.0.1:5432` | `postgres:5432` on `infrastructure` |
| Redis | `127.0.0.1:6379` | `redis:6379` on `infrastructure` |

`WEB_PORT`, `API_PORT`, and `ANALYTICS_PORT` override published application ports. Internal ports stay fixed. Compose sets service-name URLs at runtime and passes the data-store credentials only to the services that use them. The native host and URL settings in `.env` apply to the Windows workflow. Service listeners inside containers bind to `0.0.0.0` so peer containers can reach them. All published ports bind to Windows loopback.

Startup waits for PostgreSQL and Redis before starting Express, and for Express readiness before starting Next.js. FastAPI starts independently. The web health check verifies the page can render, including during an API outage. If a service stays unhealthy, check `docker compose ps`, run `docker compose logs --tail 50 web api analytics`, and check the Express readiness response for dependency status. Use `docker compose config --quiet` because resolved configuration can include credentials.

Run `docker compose stop web api analytics` to switch back to native development while keeping PostgreSQL and Redis running. Run `docker compose stop` to stop all five services or `docker compose down` to remove containers and networks while retaining named volumes. **Adding `--volumes` to `down` deletes the stored data.**

This local stack uses production-style application images. Public TLS, staging and production configuration, the worker image, and deployment and recovery automation are pending. See the [container build and runtime design](docs/architecture/overview.md#application-containers).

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

To stop the services and keep their containers, run `docker compose stop postgres redis`. To remove the project containers and network while keeping their named volumes, run `docker compose down`. Use the startup command above to bring them back. **Adding `--volumes` to `down` deletes the stored database and Redis data.** A named volume outlives a container. Keep separate backups for recovery from volume or disk loss. See the [storage and queue settings](docs/architecture/overview.md#local-data-services) for how each service uses its volume.

## Run the frontend locally

Use Node.js 24.x and npm 11.x. The repository specifies npm 11.12.1. From the repository root in PowerShell, install the locked dependencies and start the development server:

```powershell
npm.cmd ci
npm.cmd run dev:web
```

Open [http://localhost:3000](http://localhost:3000) to view the landing page. Press `Ctrl+C` to stop the server.

Run these commands from the repository root:

| Command | Purpose |
| --- | --- |
| `npm.cmd run lint:web` | Check the frontend with ESLint |
| `npm.cmd run typecheck:web` | Generate Next.js route types and check TypeScript |
| `npm.cmd run build:web` | Create the production build |
| `npm.cmd run start:web` | Serve the production build after it succeeds |

npm manages both JavaScript workspaces through the root `package-lock.json`. The analytics service manages its Python dependencies separately.

## Start the connected services

After installing the JavaScript and Python dependencies described in this guide, start the services from the repository root. Keep a separate PowerShell terminal open for each application.

| Order | Command | What to check |
| --- | --- | --- |
| 1 | `docker compose up -d --wait postgres redis` | Both stores show `healthy` in `docker compose ps`. |
| 2 | `& .\services\analytics\.venv\Scripts\python.exe -m app.main` | FastAPI answers on port 8000. It can also start later. |
| 3 | `npm.cmd run dev:api` | `(Invoke-WebRequest http://127.0.0.1:4000/ready).Content` shows dependency availability. |
| 4 | `npm.cmd run dev:web` | Open the landing page on port 3000 and refresh to check again. |

Use the root `.env` described in the [local data service setup](#run-postgresql-and-redis-locally). Express loads it at startup and reuses the Compose database name, login, passwords, and published ports. `POSTGRES_HOST` and `REDIS_HOST` both default to `127.0.0.1`. FastAPI reads the root file when launched from the root and selects its own settings. Compose uses the root file for interpolation. For these tools, existing shell variables take precedence.

Express uses `ANALYTICS_BASE_URL` (default `http://127.0.0.1:8000`). Next.js reads only `CORE_API_BASE_URL` from the shared file if the variable is absent from its process environment. The default is `http://127.0.0.1:4000`. A shell setting or an already-loaded Next.js workspace setting takes precedence. Use HTTP or HTTPS origins without embedded credentials, paths, query strings, or fragments. Restart the affected app after changing settings. The frontend fetches readiness on the server when a page is requested. The browser receives the status label, and the production build works offline from both application backends.

For the alternative Docker workflow, see [Run the complete stack in Docker](#run-the-complete-stack-in-docker). Stop the application containers first when following the native startup steps above.

### Troubleshoot readiness

- If Express exits on startup, check the **field names** in its diagnostic and the root template. Both store passwords must be present. Check for stale shell overrides before editing the file.
- If `/health` answers but `/ready` returns 503, read the `dependencies` object in the JSON response. Check the named store with `docker compose ps`. Verify host port and login settings and start a stopped store with `docker compose start --wait postgres` or `docker compose start --wait redis`. Refresh readiness after recovery.
- If only analytics is unavailable, check `http://127.0.0.1:8000/ready` directly and compare its origin with `ANALYTICS_BASE_URL`. Core API work can continue while analytics is down.
- If the page shows **Core API unavailable**, check Express readiness directly, confirm `CORE_API_BASE_URL`, then refresh. The page uses the same fallback for an unreachable API, a 503, a timeout, or an invalid response.

## Run the API locally

Use the same Node.js and npm prerequisites as the frontend. From the repository root in PowerShell:

```powershell
npm.cmd ci
npm.cmd run dev:api
```

The API listens on `http://127.0.0.1:4000` by default. Press `Ctrl+C` to drain requests and close its dependency connections. Configure the store passwords before starting Express. `API_HOST` takes an IPv4 or IPv6 address and `API_PORT` takes an integer from 1 through 65535.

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

The service reads `.env` from the current directory, so start it from the repository root to use the shared configuration. To override `ANALYTICS_HOST` or `ANALYTICS_PORT`, edit the root `.env`, copying `.env.example` only if the file is missing. The host accepts IPv4 or IPv6 addresses and the port accepts integers from 1 through 65535. Values already set in the shell take precedence.

| Endpoint | Response |
| --- | --- |
| `GET /health` | HTTP 200 with `{"status":"ok"}` |
| `GET /ready` | HTTP 200 with `{"status":"ready"}` after application startup, or HTTP 503 while it is unready |
| `GET /api/v1` | HTTP 200 with the analytics service name and API version |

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

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Continuous integration

The [CI workflow](.github/workflows/ci.yml) runs on pull requests targeting `main` and pushes to `main`. **Frontend**, **Express**, and **Python** run independently on Ubuntu and require only the repository and public dependencies. CI uses Node.js 24.15.0 with its bundled npm 11.12.1 and Python 3.11. [Run the equivalent checks locally](docs/contributing.md#run-the-ci-checks-locally).

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
