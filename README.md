# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

**Current status:** The repository contains the npm workspace foundation and design documentation. Application functionality, infrastructure configuration, and test suites are planned.

## Planned capabilities

- Manage organizations, teams, invitations, and role-based access.
- Plan projects and milestones, assign tasks and subtasks, and collaborate through comments and attachments.
- Automate notifications and reminders with workflow rules, follow live updates, and review activity and audit history.
- Analyze project health, workload, cycle time, and delivery through dashboards and reports.

Next.js renders the interface. Express owns business rules and permissions, backed by PostgreSQL. Redis and BullMQ support a separate worker for asynchronous jobs. FastAPI processes organization-scoped inputs for analytics. GitHub Actions will run checks and release workflows.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/web` | npm workspace for the planned Next.js UI |
| `services/api` | npm workspace for the planned Express API and separate BullMQ worker |
| `services/analytics` | Placeholder for the planned FastAPI service and reusable Python metrics package |
| `tests/e2e` | Placeholder for Playwright browser tests |
| `infra` | Placeholder for deployment and infrastructure configuration |
| `docs` | Product requirements, architecture, and engineering documentation |

## Local foundation

The root package declares Node.js 24 and npm 11. This foundation was verified with Node.js 24.15.0 and npm 11.12.1. From the repository root in PowerShell, list the two workspace packages with:

```powershell
npm.cmd pkg get name --workspaces
```

npm workspaces let npm manage both JavaScript packages from the repository root. The root `package-lock.json` records both local packages and will record exact dependency versions as dependencies are added. The analytics service will manage its Python dependencies separately.

The root `.env.example` contains comments only. No environment file is needed for the current foundation.

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
