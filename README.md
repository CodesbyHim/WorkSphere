<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/src/app/brand-assets/lockup-dark.svg">
  <img src="apps/web/src/app/brand-assets/lockup-light.svg" alt="WorkSphere" width="220">
</picture>

# WorkSphere

**Plan projects, assign work, and see what needs attention.** WorkSphere is a multi-tenant project management and team collaboration platform. Each organization gets its own workspace for projects, tasks, conversations, workflow automation, and delivery reporting.

[Explore screenshots](docs/public-experience.md#product-gallery) · [Run a local demo](docs/local-development.md) · [Read the architecture](docs/architecture/overview.md)

![WorkSphere landing page with an interactive project workflow preview](docs/assets/screenshots/landing.webp)

An updated video walkthrough of the current workspace is planned. The [guided demo](docs/local-development.md#guided-demonstration) covers the main workflows today.

## What teams can do

- **Plan and assign work.** Organize projects with milestones, tasks, subtasks, priorities, and due dates. Search and page through authorized projects or find assignments across projects in **My tasks**.
- **Collaborate where the work happens.** Discuss tasks, share private attachments when storage is configured, and review activity history. Concurrent edits surface a conflict and keep the losing draft in the editor.
- **Stay on top of delivery.** See project progress and overdue work. With background processing enabled, use workflow rules, in-app notifications, reminders, and project analytics for health, workload, cycle time, and on-time delivery.
- **Set up a workspace.** Invite teammates, manage membership and teams, and grant project access explicitly. Self-service registration, email verification, and password recovery are available with the corresponding identity configuration.

### Role-specific workspaces

| Role | What they can do |
| --- | --- |
| Owner | Manage organization settings, invitations, membership, project administration, and organization audit history. Organization ownership alone does not grant access to restricted project content. |
| Manager | Manage tasks and milestones and track delivery in projects they can access. |
| Member | Use **My tasks**, update status on assigned tasks, and collaborate within permitted projects. Task planning fields such as assignee, priority, and due date are managed by owners and managers with access. |
| Auditor | Read authorized project work and project history with read-only access. |
| Platform administrator | Use a separate service-status workspace. Tenant access still requires organization membership and the relevant project grants. |

![Manager dashboard with delivery totals, overdue work and project progress](docs/assets/screenshots/manager-dashboard.webp)

## Architecture

Next.js serves the browser experience and proxies same-origin calls to the TypeScript Express API. Express enforces access and uses Prisma with PostgreSQL. Redis and BullMQ deliver background work, and FastAPI computes project metrics from bounded inputs.

[![WorkSphere architecture showing the browser, API, database, workers, analytics and optional providers](docs/assets/architecture.svg)](docs/architecture/overview.md)

The API checks active membership, role, and project grants on the server. Security controls include Argon2id password hashing, session rotation and revocation, trusted-origin and CSRF checks, rate limits, scoped audit history, short-lived attachment downloads, and expiring single-use email challenges. PostgreSQL commits accepted task edits, activity, and an outbox event together. Live updates use server-sent events to prompt authorized refetches. [Engineering design](docs/architecture/overview.md#security-and-data-boundaries)

## Quick start

Use Docker Engine with Compose, Node.js 24, and npm 11. Clone the repository, copy `.env.example` to an ignored `.env`, and set fresh local secrets. The [setup guide](docs/local-development.md) walks through dependencies, migrations, and a synthetic account. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) to explore the landing page or sign in. The guide also covers local Mailpit, RustFS, and optional analytics.

## Hosted demonstration

The WorkSphere core deployment is hosted on Azure. The existing demonstration uses provisioned owner, manager and member accounts. This release adds an option for approved-mailbox registration. With Resend's test sender, identity email and invitations can reach only the registered Resend mailbox. Attachments require private storage scoped to the WorkSphere project. [Hosted application](https://worksphere.eastasia.cloudapp.azure.com/) | [Activation and demo checklist](docs/operations/production-deployment.md#manual-demo-activation-on-azure)

The integration activation and new image verification are pending on Azure. Unrestricted self-service registration needs a verified sending domain, deliverable email, signed callbacks and the normal identity rollout checks. The [image patch and scan procedure](docs/operations/production-deployment.md#rebuild-and-review-patched-images) records the remaining risk in the demonstration images. [Browser verification](docs/testing-browser.md) | [Reviewed release and rollback](docs/operations/release-pipeline.md)

## Documentation

- **Explore the product** with the [screenshot gallery](docs/public-experience.md) and [local demo guide](docs/local-development.md).
- **Review the engineering** with the [architecture](docs/architecture/overview.md), [data model](docs/architecture/data-model.md), and [API contracts and Postman collections](docs/api/README.md).
- **Run and maintain it** with the [deployment runbook](docs/operations/production-deployment.md), [monitoring guide](docs/operations/observability.md), [backup and restore procedures](docs/operations/backup-restore.md), and [job recovery guide](docs/operations/job-recovery.md).
- **Contribute** using the [contribution workflow](docs/contributing.md) and [engineering instructions](AGENTS.md).
