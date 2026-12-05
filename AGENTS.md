# WorkSphere engineering instructions

## Work within the task

- Read the existing code, nearest instructions, and product requirements before editing. Match existing patterns, keep changes focused, and explain significant technical decisions.
- Follow applicable AI-use and disclosure rules. Review generated code for correctness, security, and licensing. Keep confidential materials, credentials, and personal data out of prompts, external services, logs, and tracked files. Use synthetic fixtures and provider sandboxes.
- Respect the current task's limits on staging, commits, pushes, installs, and deployments. Report actual changes, checks, failures, and limitations.

## Architecture and code

- Put the Next.js UI in `apps/web`, the Express business API and separate worker entry point in `services/api`, and FastAPI and the reusable metrics package in `services/analytics`. PostgreSQL is authoritative. FastAPI processes tenant-scoped inputs and returns derived results. Redis supports the queue and transient live messages.
- Keep HTTP handling, validation, business rules, and database access distinct. Use clear names and typed inputs and outputs. Reuse domain logic between the API and worker. Keep React client components focused on interactivity.
- Validate untrusted input at service boundaries. Keep response and error formats consistent, paginate large lists, propagate request IDs, and redact sensitive data.

## Security and integrity

- Verify identity, active membership, role, and resource scope on the server. Scope reads and writes to the authorized organization, including nested resources, attachments, reports, live subscriptions, and jobs. Treat tenant IDs supplied by clients as input to validate.
- Use short-lived access tokens and atomically rotate hashed refresh tokens. Revoke sessions on logout and handle token reuse. Protect cookie-authenticated requests against cross-site forgery. Apply least privilege to user and service credentials.
- Use database constraints for ownership, relationships, and uniqueness. Apply related writes in a transaction. Keep activity and audit records for important changes.
- Compare the expected task version in the update itself. Return a conflict when another edit wins, and preserve the losing draft in the UI. Commit the accepted edit, activity record, and outbox event together.
- Make worker effects safe to repeat using durable uniqueness. Use bounded retries, track exhausted jobs, and provide controlled recovery. Verify webhook signatures before processing and deduplicate provider events.
- Keep real credentials in local environment configuration or the deployment secret store. Track only placeholder templates. Check Git and Docker exclusions before adding a new credential format or changing a build context.

## Tests, Git, and evidence

- Run relevant checks and say exactly what ran. For changed behavior, cover success, invalid input, authorization or boundary cases, and a failure path. Use real PostgreSQL and Redis for behavior that depends on their constraints, transactions, or retries.
- Use Vitest with React Testing Library for UI components and Supertest for Express HTTP tests. Use pytest and HTTPX for Python, and Playwright for critical browser journeys.
- When Git work is authorized, use a focused branch and pull request linked to an issue. Make meaningful commits, follow the review checklist and branch rules, and keep evidence of collaboration and conflict resolution.
- Update setup steps, API contracts, runbooks, and architectural decisions when behavior changes. Link actual checks and sanitized evidence in the relevant issue, pull request, or project documentation. Label mocks and partial work explicitly.
