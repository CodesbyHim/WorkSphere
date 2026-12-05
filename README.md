# WorkSphere

WorkSphere is a multi-tenant project management and workflow automation platform in development. A tenant is one organization. WorkSphere is designed to help organizations coordinate work and track delivery within their own workspace.

**Current status:** The repository contains design documentation and ignore rules. Application functionality, infrastructure, and test suites are planned.

## Planned capabilities

- Manage organizations, teams, invitations, and role-based access.
- Plan projects and milestones, assign tasks and subtasks, and collaborate through comments and attachments.
- Automate notifications and reminders with workflow rules, follow live updates, and review activity and audit history.
- Analyze project health, workload, cycle time, and delivery through dashboards and reports.

Next.js renders the interface. Express owns business rules and permissions, backed by PostgreSQL. Redis and BullMQ support a separate worker for asynchronous jobs. FastAPI processes organization-scoped inputs for analytics. GitHub Actions will run checks and release workflows.

## Planned repository layout

| Path | Purpose |
| --- | --- |
| `apps/web` | Next.js UI with React, TypeScript, Tailwind CSS, TanStack Query, React Hook Form, and Zod |
| `services/api` | Express 5 and TypeScript business API, Prisma integration, and a separately running BullMQ worker |
| `services/analytics` | FastAPI and Pydantic endpoints and the reusable Python metrics package |
| `tests/e2e` | Playwright tests that exercise the product through a browser |
| `infra` | Deployment and infrastructure configuration |
| `docs` | Product requirements, architecture, and engineering documentation |
| `compose.yaml` | Planned local service configuration for Docker Compose |

npm workspaces will manage the JavaScript projects from the repository root. The planned local toolchain is Node.js 24, npm 11, Python 3.11, Git, and Docker Desktop with WSL 2 and Compose. Add verified installation, migration, seed, run, test, and deployment commands when the corresponding workflows exist.

Commit only placeholder environment templates. The root `.dockerignore` applies when the build context is the repository root. A build context is the directory Docker can read during a build. If a service uses its own directory as the context, add equivalent exclusions there and check whether a Dockerfile-specific ignore file takes precedence.

## Project documentation

- [Engineering instructions](AGENTS.md)
- [Contribution workflow](docs/contributing.md)
- [Product and engineering requirements](docs/requirements.md)
- [Architecture overview](docs/architecture/overview.md)
- [Approved architecture decision](docs/decisions/0001-architecture.md)
