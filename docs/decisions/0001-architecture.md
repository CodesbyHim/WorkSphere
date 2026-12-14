# 0001. WorkSphere architecture

**Status:** Approved architectural decision. The implementation notes below record adoption and deferred areas.

## Decisions

| Decision | Alternatives and trade-offs |
| --- | --- |
| Use a monorepo with npm workspaces for `apps/web` and `services/api`. Keep the Python service in `services/analytics`, and keep `tests/e2e`, `infra`, and `docs` at the repository root. | Separate repositories allow independent release practices but make cross-service changes and review more involved. npm workspaces share one JavaScript lockfile. Python keeps its own dependency setup. |
| Use Next.js App Router, React, TypeScript, and Tailwind CSS. Use TanStack Query for API data, React Hook Form for form state, and Zod for input schemas. | A client-only app or global state store could work. App Router supports server-rendered layouts, and the selected libraries handle API state and forms with less shared application state. |
| Use Express 5, TypeScript, PostgreSQL and Prisma 7.10.1 with the process-owned pg pool. | Generated ESM types and reviewed SQL migrations support scoped compound foreign keys. SQL adds checks, filtered unique indexes and audit immutability. See the [implemented schema and approved access decisions](../architecture/identity-database.md). |
| Use Python 3.11, FastAPI, and Pydantic for analytics and keep a reusable streaming metrics package. | Analytics in Express would reduce service calls. The separate Python component meets the processing requirements and enables reuse, while adding a service contract, authentication, and failure handling. |
| Use short-lived access tokens, refresh rotation, and server-side role and resource checks. | Server sessions are another way to manage identity. Token rotation requires durable session tracking and explicit revocation and reuse behavior. Tenant and resource permissions still require a server check. |
| Use Redis and BullMQ with a worker entry point inside `services/api`, launched separately. Use a PostgreSQL transactional outbox for durable events. | Direct queue publishing is simpler but leaves a failure gap after a database commit. The outbox adds dispatch and replay logic. Durable idempotency means retrying a job can produce the same result without duplicating its effect. |
| Use optimistic locking for task edits. | Holding a lock while a person edits can block others. Checking the last-read version at save time allows parallel editing and requires the UI to handle conflicts. |
| Use Server-Sent Events for live task and project changes. | Polling is simple but delays updates and repeats requests. WebSockets support two-way messaging. SSE fits server-to-browser updates alongside REST writes and needs reconnect and proxy timeout handling. |
| Use Vitest for both TypeScript applications, React Testing Library, Supertest, pytest, HTTPX, and Playwright. | Jest can cover JavaScript tests. One runner keeps the JavaScript setup common. API, database, Python, and browser tools cover the behavior at their respective boundaries. |
| Use Docker Compose in `compose.yaml` and GitHub Actions for checks and release automation. Publish OpenAPI/Swagger and a Postman collection. | Larger orchestration systems add setup and operating cost. Compose is suitable for a small deployment but needs explicit migration, rollback, persistence, and backup procedures. |
| Use private object storage, sandbox email, and signed webhooks. Exclude subscription plans and payments from the current scope. Provider and hosting choices are provisional. | Calendar integration supports scheduling, while signed delivery callbacks support verification and retry recovery for the notification workflow. Sandbox and deployment verification depend on account access. |

## Implementation notes

- The protected workspace uses TanStack Query for organization discovery and the active organization’s project summary. The organization creation form uses React Hook Form and Zod. Local React state holds task drafts and UI interactions. The same-origin API client carries credentials, and Express uses Zod at service boundaries. See the [workspace data and form lifecycle](../architecture/frontend-authentication.md#workspace-server-state-and-forms).
- Prisma 7.10.1, seven forward migrations, durable notification and analytics processing, and scoped work, inbox, and access invalidations are implemented. The [task comment API](../architecture/task-comments.md) adds its own audit and invalidation contracts and uses the durable notification worker for creation events. Operator-controlled replay and dedicated project-metadata invalidation remain pending.
- The Python package ships a standalone export processor alongside FastAPI metrics. Application report jobs, private storage, and provider delivery remain future integrations.
- Docker Compose and four CI quality jobs are implemented. Image publishing, deployment automation, provider and hosting choices, and formal API publication remain pending.

See the [architecture overview](../architecture/overview.md) for ownership and data flow.

The local Compose stack builds production-style images for the three application services. Web reaches Express on the frontend bridge. Express also joins the infrastructure bridge for PostgreSQL, Redis, and FastAPI. Host access uses loopback publications. The same Compose project also supports starting only the data services for native development. See the [application container design](../architecture/overview.md#application-containers).
