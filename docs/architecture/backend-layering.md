# Express backend responsibilities

Organization, project, and work HTTP endpoints use domain controller factories.
Routes register paths and methods, compose authentication and request protection,
apply cache headers, and dispatch to controller handlers. The work router mounts
the comment router after the existing authentication and CSRF middleware.

Controllers validate body, path, and query inputs, read the authenticated identity
and request ID, decode scoped cursors, invoke services, and construct responses.
They preserve domain error codes and forward unexpected errors to the shared
HTTP error handler. Project candidate handlers bind their directory scope when
registered. Access and team invalidations remain after successful service calls.

Services decide permissions and business rules and own transaction lifetimes.
Organization locking, account locking, authorization rechecks, task version
conflicts, audit records, activity records, outbox writes, and publication remain
in their existing order. Repository calls receive the same client or transaction
client; they neither open transactions nor commit independently.

Repositories contain scoped organization discovery and reads, project/team
lookups, task and milestone lookups and pagination, milestone persistence, and
the tenant/project/version-qualified task update. Authorization decisions and
not-found/conflict decisions remain in services. Projection constants are shared
from repositories to keep returned fields consistent.

Separation is incomplete for invitation and membership administration, project
roster/grant mutation and cleanup, task creation, activity/outbox writes, and
workflow notification targeting: their persistence remains inline in services.
Those flows combine state-dependent policy checks, locks, and coordinated writes.
Further extraction needs explicit domain operations and transaction-focused
coverage; repositories must preserve the same transaction and lock order.

The production API image still requires a complete rebuild and startup
verification using deployment-equivalent configuration. Local source checks do
not establish that deployment boundary.
