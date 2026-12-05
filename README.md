# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

**Current status:** The Next.js frontend serves an initial landing page. Application workflows, supporting services, and test suites are planned.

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
| `services/api` | npm workspace for the planned Express API and separate BullMQ worker |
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

The landing page requires no environment variables.

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
