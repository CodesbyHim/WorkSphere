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

Services decide permissions and business rules. They own transaction lifetimes,
lock order, authorization rechecks, conflict handling, and event construction.
Each repository call within a mutation receives the service's transaction client.
Organization membership removal passes that same client through project grant and
roster cleanup, work assignment cleanup, and the audit and outbox writes. Live
invalidations are published after commit by the existing service or controller.

The organization repository handles invitation and membership persistence, including
the initial owner, role changes, and conditional invitation consumption. The
identity repository supplies account and session queries for these flows. The
project repository owns grant and roster writes. The work repository handles
task insertion, scoped task and milestone queries, assignment cleanup, task
activity, and the tenant/project/version-qualified task update.

The audit repository appends history rows. The invitation email repository
persists delivery and encrypted-secret rows. The outbox write repository adds
durable producer events and notification targets within the originating
transaction. Dispatch and delivery continue through the existing worker
repositories.

Further consolidation of standalone directory queries and metadata updates can
be considered separately. Those paths have their own authorization and projection
requirements.

The production API image still requires a complete rebuild and startup
verification using deployment-equivalent configuration. Local source checks do
not establish that deployment boundary.
