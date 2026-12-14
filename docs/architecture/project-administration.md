# Project administration and explicit access recovery

Organization administrative authority remains separate from project content authorization. Owners can discover minimal project administration records and explicitly grant their own membership access. Normal project discovery, project content, tasks, milestones, comments, workflows, analytics and project audit history continue to require an active personal project grant. The platform administrator flag confers no tenant authority.

## Directory contract

`GET /api/v1/organizations/:organizationId/projects/administration` returns `{data,nextCursor}`. It is registered before the dynamic project detail route. Every row contains exactly:

```json
{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","title":"Example project","archivedAt":null,"hasActiveGrant":false}
```

`title` is the project name. `archivedAt` is a UTC timestamp for archived projects, otherwise null. `hasActiveGrant` reflects the requesting owner's active same-tenant project membership. No description, project key, creation time, task count, other member, analytics or content enrichment is returned. Archived projects remain discoverable for administration, including their retained grant indicator; that indicator does not make archived content available.

Only `limit` (default 50, integer 1 to 100), `cursor` and `search` are accepted. Name search follows existing administrative directories: trimmed, case-insensitive literal substring, at most 120 printable characters. Search is normalized to lowercase for cursor binding. Unknown parameters, invalid limits and malformed or incompatible cursors return `400 INVALID_QUERY` using the existing request-ID error envelope.

Rows use ascending UUID keysets (`id > boundary`), scoped to the organization before `limit + 1`. The existing HMAC-SHA256 UUID cursor helper signs the collection/version, authenticated viewer, organization, normalized search, page size and boundary UUID. A cursor is not authority. Pagination is deterministic for a fixed collection but does not provide a snapshot across requests or a total count; concurrent changes may affect later pages.

Each request checks enabled account, active membership, current owner role and live organization through PostgreSQL. Managers, members and auditors receive 403; missing, foreign, removed, disabled or archived organization scopes receive 404. Unauthenticated requests receive 401. Reads use the existing audit-reader pattern: repeatable-read authorization/data snapshot, tenant and live-owner predicates in the data query, then fresh owner authorization before returning. Revocations committed before the last check discard the page. A later revocation cannot erase already returned information. Directory responses and handled directory failures after authentication use `Cache-Control: no-store`.

## Recovery and consistency

The interface at `/api/workspace/organizations/:organizationId/project-administration` uses the existing owner administration gate and appears only in current-owner navigation. Search and cursor pages show project lifecycle and personal access. Projects without grants receive no content link. Archived projects receive neither a recovery action nor a content link.

For an active project without a personal grant, the owner opens a labeled native confirmation dialog explaining that their current organization membership will gain project content access. Confirmation calls the existing `POST /api/v1/organizations/:organizationId/projects/:projectId/grants` with `{membershipId: currentMembershipId}`. Cancel restores focus. No automatic grant, new mutation, owner-grant prohibition or automatic mutation retry is introduced.

The existing service locks the organization first, then takes ordered account share locks and rechecks the actor and target before validating the live project. Ownership transfer, demotion, membership removal, project archive and other grant mutations serialize on that organization lock. Account disable updates coordinate through PostgreSQL account row locks; no new account-disable workflow is added. Tenant eligibility, uniqueness and existing archive restrictions remain unchanged. The accepted grant and existing `project.access_granted` audit event commit together, with actor and target membership correctly retained. Audit failure rolls back the grant. Duplicate active grants conflict without creating another successful event. Revocation/regrant remains possible under existing policy.

After the mutation settles, normal project discovery and administrative grant indicators are invalidated. A fresh ordinary project detail request must authorize access before the UI reports it confirmed. Duplicate grants and uncertain responses follow the same authoritative reconciliation, with no write replay. Failure to verify access reports an unconfirmed result and asks for a directory refresh; submitting a request alone never establishes success. A subsequent revocation can still remove access and ordinary navigation always reauthorizes.

## Cache, realtime and limitations

Directory query keys include verified viewer, session generation, organization, administration collection, normalized search, cursor and page size (25 in the UI). Queries consume cancellation signals and have no inactive retention. Existing logout/session replacement and organization switching isolate caches. Existing owner-demotion reconciliation removes administrative queries; late canceled responses cannot repopulate them. Access errors withdraw records and navigation.

Existing post-commit `access.changed` hints reset the administrative project collection after canceling in-flight reads, alongside normal workspace reconciliation and audit withdrawal. Successful self-grants produce the existing audit event visible through authorized organization and project history. No redundant recovery-specific audit action or new SSE message is added. Focus, reconnect and explicit refresh preserve existing reconciliation and dirty-navigation behavior. Project metadata/archive changes do not currently publish a dedicated directory hint, so their directory appearance may require refresh; the mutation and ordinary project access still check authoritative lifecycle state.

The directory provides no restore/unarchive operation. A retained grant on an archived project does not permit content access. Disabled roster cleanup, auditor assignment policies, stronger reviewed-value revisions, platform operations and general role dashboards remain separate work. Normal project listing and its existing frontend first-page limit are unchanged; the directory's authorized Open project link remains available after reconciliation. No migration or dependency is required.

Focused coverage is in the [API tests](../../services/api/tests/project-administration.test.ts), [PostgreSQL scenarios](../../services/api/tests/project-administration.integration.ts), [component scenarios](../../apps/web/src/app/api/workspace/project-administration.test.tsx) and [browser acceptance](../../tests/e2e/project-administration.spec.ts).
