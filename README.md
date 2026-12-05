# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

**Current status:** The Next.js frontend serves an initial landing page. The Express API serves health, readiness, and version information. Application workflows and supporting services are planned.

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
| `services/analytics` | Placeholder for the planned FastAPI service and reusable Python metrics package |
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

npm manages both JavaScript workspaces through the root `package-lock.json`. The analytics service will manage its Python dependencies separately.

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

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
