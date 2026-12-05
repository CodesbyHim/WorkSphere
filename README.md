# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

**Current status:** The Next.js frontend serves an initial landing page. The Express API and FastAPI analytics service provide health, readiness, and version endpoints. Application workflows and analytics calculations are planned.

## Planned capabilities

- Manage organizations, teams, invitations, and role-based access.
- Plan projects and milestones, assign tasks and subtasks, and collaborate through comments and attachments.
- Automate notifications and reminders with workflow rules, follow live updates, and review activity and audit history.
- Analyze project health, workload, cycle time, and delivery through dashboards and reports.

Next.js renders the interface. Express owns business rules and permissions, backed by PostgreSQL. Redis and BullMQ support a separate worker for asynchronous jobs. FastAPI processes organization-scoped inputs for analytics. GitHub Actions will run checks and release workflows.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/web` | Next.js frontend with the App Router, TypeScript, Tailwind CSS, and ESLint |
| `services/api` | Express API foundation with TypeScript and HTTP tests |
| `services/analytics` | FastAPI service foundation and reusable Python metrics package |
| `tests/e2e` | Placeholder for Playwright browser tests |
| `infra` | Placeholder for deployment and infrastructure configuration |
| `docs` | Product requirements, architecture, and engineering documentation |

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

## Run the API locally

Use the same Node.js and npm prerequisites as the frontend. From the repository root in PowerShell:

```powershell
npm.cmd ci
npm.cmd run dev:api
```

The API listens on `http://127.0.0.1:4000` by default. Press `Ctrl+C` to stop it. To customize the address or port, copy `.env.example` to `.env` at the repository root. `API_HOST` takes an IPv4 or IPv6 address and `API_PORT` takes an integer from 1 through 65535. Values already set in the shell take precedence. The landing page requires no environment variables.

| Endpoint | Response |
| --- | --- |
| `GET /health` | HTTP 200 with `{"status":"ok"}` when the API can respond |
| `GET /ready` | HTTP 200 with `{"status":"ready"}` when the process is ready to accept requests. Readiness currently covers the API process only |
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

The service reads `.env` from the current directory, so start it from the repository root to use the shared configuration. Copy `.env.example` to `.env` if you need to override `ANALYTICS_HOST` or `ANALYTICS_PORT`. The host accepts IPv4 or IPv6 addresses and the port accepts integers from 1 through 65535. Values already set in the shell take precedence.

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

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
