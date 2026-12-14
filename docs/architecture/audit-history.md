# Audit history API

Express and PostgreSQL authorize and serve read-only audit history. The browser audit interface is pending. Task activity remains a separate API with its existing access rules.

## Contracts and access

| GET collection under `/api/v1` | Required current authority |
| --- | --- |
| `/organizations/:organizationId/audit-events` | Enabled account, active owner membership, live organization. No project grant required. |
| `/organizations/:organizationId/projects/:projectId/audit-events` | Enabled account, active owner or auditor membership, live organization and project, explicit active project grant. |

Managers and members cannot browse either collection. Auditors cannot browse organization history. Platform administrator status confers no tenant access; independently authorized memberships and grants still apply. Missing, foreign, removed, disabled or inaccessible scopes return `404 NOT_FOUND`; insufficient role returns `403 FORBIDDEN`. Session authentication failures return `401 AUTHENTICATION_FAILED`.

Both endpoints accept only `limit` (default 50, integer 1–100), `cursor` and optional exact `action` from the inventory below. Malformed identifiers return 404. Unsupported query keys, actions, limits and invalid cursors return `400 INVALID_QUERY`. Errors use the existing `{error:{code,message,requestId}}` envelope. Responses, including handled failures, use `Cache-Control: no-store`.

The typed success response is `AuditPageResponse` in `services/api/src/audit/contract.ts`:

```json
{
  "data": [{
    "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "action": "milestone.updated",
    "occurredAt": "2026-12-14T00:00:00.000Z",
    "actor": {
      "kind": "member",
      "memberId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "displayName": "Unavailable actor"
    },
    "subject": {"type": "milestone", "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"},
    "details": {"changedFields": ["title"]}
  }],
  "nextCursor": null
}
```

## Projection inventory

Known actions expose only event ID, action, UTC timestamp, safe actor, expected subject type and stored subject UUID, plus the summaries explicitly listed below. A subject-type mismatch receives the generic unknown projection. Historical identifiers do not imply that the subject exists or that the viewer can open its content. The API constructs no resource links.

| Supported exact actions | Subject type | Additional allowed details |
| --- | --- | --- |
| `organization.created`, `organization.updated`, `organization.ownership_transferred` | organization | None |
| `membership.role_changed` | membership | Allowlisted previous and new roles, projected as `previousRole`, `role` |
| `membership.removed` | membership | None |
| `membership.resource_access_ended` | membership | Nonnegative safe integer `endedProjectGrants`, `removedTeamMemberships` |
| `invitation.created`, `invitation.accepted`, `invitation.revoked` | invitation | None |
| `team.created`, `team.updated` | team | None |
| `team.member_enrolled`, `team.member_removed` | team_membership | None; subject ID identifies the team, not a roster row |
| `project.created`, `project.updated`, `project.archived` | project | None |
| `project.access_granted`, `project.access_revoked` | project_membership | None; subject ID identifies the project, not a grant row |
| `workflow_rule.created`, `workflow_rule.updated` | workflow_rule | None |
| `task_comment.created`, `task_comment.edited`, `task_comment.deleted`, `task_comment.moderated` | task_comment | Positive safe integer `acceptedVersion` |
| `milestone.created` | milestone | None |
| `milestone.updated` | milestone | `changedFields` limited to `title`, `dueOn` (accepted update fields, without values) |

These 26 tenant action types are the filter allowlist. Global runtime actions `session.created`, `session.revoked`, `refresh.reuse_detected`, `user.created`, and the schema-permitted but currently unwritten `user.disabled`, `platform_admin.changed` are excluded, even if a malformed producer attaches a tenant ID. Null-organization rows never enter tenant collections.

All other tenant action types have organization projection `{id,occurredAt,action:"unknown",actor:null,subject:null,details:{}}`; they cannot be selected by an unsupported action filter. They are excluded from project history. Raw JSON, before/after values, request IDs, user IDs, session IDs, passwords, credentials, tokens, emails, invitation recipient information, project titles/keys, team names, task content, rule configuration, comment bodies and moderation reasons are absent from success responses. Unknown detail fields are never copied. Organization owners without a project grant see administrative event/subject identifiers and approved summaries, which confer no project content access.

## Authoritative project scoping

`audit/repository.ts` applies the organization predicate and a fixed action/subject mapping in SQL before ordering, cursor comparison and `LIMIT`:

- Project and grant writers store the project UUID directly in `subject_key`; only their exact action and subject-type pairs qualify. The requested project is independently authorized as live and same-tenant.
- Workflow rules resolve the subject UUID through `workflow_rules` with both organization and project predicates. Writer-provided `detail.projectId` must also match.
- Comments resolve the subject UUID through retained `task_comments`, verifying organization, project, `detail.projectId` and `detail.taskId`. Soft-deleted and moderated comments remain attributable without retrieving bodies or reasons.
- Milestones resolve the subject UUID through `milestones`, verifying organization, project and writer-provided `detail.projectId`.

Metadata alone is never sufficient. Other tenant administrative actions are excluded. Missing, mismatched, unknown or unresolvable project references are excluded, including deleted rule rows. Archived project audit is unavailable through the project endpoint; safe identifiers can remain in organization history. No fabricated historical relationships or milestone backfill is performed. Existing milestone identity triggers preserve project ownership; supported comment/rule mutations do not move resources between projects. Future producers or resource-moving operations require an explicit mapping/provenance review.

The database returns at most `limit + 1` rows. No broad organization page is filtered in application memory. The existing organization/time/UUID index can support backward keyset scans; relational probes use existing resource keys. Sparse project histories can require scanning more organization index entries than the returned page size. This is not a constant-work or production-scale latency guarantee. The focused integration suite measures the actual SQL with EXPLAIN ANALYZE/BUFFERS against 4,001 interleaved synthetic events and verifies 51 returned rows at limit 50. No additional index is currently justified by that limited evidence.

## Cursor and authorization semantics

Rows sort by `(occurredAt DESC, id DESC)` with a strict tuple boundary. A domain-separated HMAC-SHA256 signs the timestamp/UUID payload and collection kind/version, viewer user and retained membership IDs, organization, optional project, normalized exact action (or null) and page size. Secret/key handling follows existing signed cursor conventions. Cursors are opaque continuation values, not credentials, and contain no unrestricted metadata. Tampering or incompatible reuse is rejected.

Each page performs database authorization within a repeatable-read transaction, then performs a fresh availability/role/grant check before returning the page. A request beginning after a committed revocation cannot continue on old authority. Revocation after the final check is still possible; the API does not erase already returned data or claim to lock readers against future changes.

`now()` reflects transaction start time, not commit order. UUID tie-breaking provides deterministic ordering for equal timestamps. Cross-request traversal is not an immutable snapshot: concurrent inserts, late commits or authority changes can affect subsequent pages. There is no total count or gapless commit sequence guarantee.

## Historical actors and integrity

Retained same-organization membership IDs preserve attribution. Enabled active actors may show their current display name, which is not a historical name snapshot. Removed or disabled actors retain membership IDs and use `Unavailable actor`. System events use `System`; other actor kinds use `Unavailable actor` without user identifiers. Unknown events suppress actors completely. Actor availability does not determine event visibility.

Milestone creation and each accepted update append `milestone.created` or `milestone.updated` in the existing organization-locked transaction. Details store project ID and, for updates, only accepted field names. HTTP request IDs propagate into persistence. Owner/manager permissions, last-write-wins updates, API responses and post-commit realtime invalidation remain unchanged. Audit insertion failure rolls back the mutation and prevents invalidation. No activity or notification is added solely for milestone auditing.

Existing append-only triggers reject ordinary audit UPDATE, DELETE and TRUNCATE. Runtime roles should have SELECT/INSERT only, without ownership or DDL. These protections do not prevent a privileged database administrator from changing enforcement. No audit mutation, purge, export or recovery endpoint is introduced. All seven existing migrations remain unchanged; no dependency is added.

## Browser integration prerequisites

The frontend can consume `AuditPageResponse`, the exact action inventory and these two routes through the existing authenticated proxy. Cache keys must include session/viewer, organization, optional project, filter and page size. Purge pages on logout/session replacement, tenant changes, demotion, membership loss and grant revocation; reconcile on focus/reconnect and existing access invalidations. Reset continuation when filters or page size change. Handle 401/403/404 by withdrawing stale history and 400 by resetting the cursor. Render unavailable actors and generic unknown occurrences; treat stored subjects as text unless current content authorization independently permits navigation. No automatic write retry is relevant to these read-only collections.

Audit UI, advanced filtering/export, role dashboards, project recovery, platform operations, global disable workflows and consolidated browser verification remain outside this implementation.

## Local verification

On 2026-12-14, the complete Express unit/API suite passed 118 tests. Disposable PostgreSQL/Redis verification applied all seven migrations and passed the [focused audit/milestone suite](../../services/api/tests/audit.integration.ts) (5 tests), existing authorization suite (5) and task/milestone foundation suite (11). API lint, type checking, production build and Prisma validation passed. The focused query-plan fixture returned 51 rows from 4,001 interleaved events in 3.616ms locally; its bitmap scan examined all 4,001 organization entries and filtered out 3,800. This is limited synthetic evidence, not a production latency promise. Frontend, browser and Python suites were not run for these backend changes.
