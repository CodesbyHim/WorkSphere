# Core data relationships

PostgreSQL is the authoritative store. Every tenant-owned project, task, grant,
attachment, activity and job carries an organization ID. Compound foreign keys
keep nested references within the same organization and project. Application
queries still check the caller's current identity, membership, role and explicit
project grant; foreign keys alone do not authorize reads. The complete column,
constraint, index and worker-state definitions are in the [Prisma schema](../../services/api/prisma/schema.prisma)
and committed migrations.

```mermaid
erDiagram
    USERS ||--o{ AUTH_SESSIONS : opens
    AUTH_SESSIONS ||--o{ REFRESH_TOKENS : rotates
    USERS ||--o{ MEMBERSHIPS : joins
    ORGANIZATIONS ||--o{ MEMBERSHIPS : contains
    ORGANIZATIONS ||--o{ INVITATIONS : issues
    MEMBERSHIPS ||--o{ INVITATIONS : sponsors
    ORGANIZATIONS ||--o{ TEAMS : owns
    TEAMS ||--o{ TEAM_MEMBERSHIPS : enrolls
    MEMBERSHIPS ||--o{ TEAM_MEMBERSHIPS : participates
    ORGANIZATIONS ||--o{ PROJECTS : owns
    PROJECTS ||--o{ PROJECT_MEMBERSHIPS : grants
    MEMBERSHIPS ||--o{ PROJECT_MEMBERSHIPS : receives
    PROJECTS ||--o{ MILESTONES : plans
    PROJECTS ||--o{ TASKS : contains
    MILESTONES o|--o{ TASKS : groups
    TASKS o|--o{ TASKS : parents
    PROJECT_MEMBERSHIPS o|--o{ TASKS : assigned
    TASKS ||--o{ TASK_COMMENTS : discusses
    TASKS ||--o{ TASK_ATTACHMENTS : stores
    TASKS ||--o{ ACTIVITY : records
    ORGANIZATIONS ||--o{ AUDIT_EVENTS : traces
    ORGANIZATIONS ||--o{ OUTBOX_EVENTS : queues
    ORGANIZATIONS ||--o{ ANALYTICS_JOBS : computes
    PROJECTS ||--o{ ANALYTICS_JOBS : scopes
    ORGANIZATIONS ||--o{ EMAIL_DELIVERIES : sends
    ORGANIZATIONS ||--o{ EMAIL_WEBHOOK_EVENTS : receives
```

The diagram emphasizes business relationships. Outbox events also support reminder,
comment, attachment and webhook sources with distinct scoped constraints. Audit
events retain actor attribution and are append-only. Notification targets, inbox
records and worker leases have their own uniqueness and lifecycle constraints; see
[workflow processing](workflows-and-realtime.md) and the
[identity database guide](identity-database.md).
