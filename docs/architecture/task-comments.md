# Task comment API and data lifecycle

Top-level tasks and subtasks each have their own flat comment collection. All operations require an authenticated session, a live task and project, an active organization membership, an enabled account and an explicit project grant. Organization ownership, platform administration and team membership confer no project content access by themselves.

| Operation | Owner | Manager | Member | Auditor |
| --- | --- | --- | --- | --- |
| List or create | Both | Both | Both | List |
| Edit or delete own | Yes | Yes | Yes | No |
| Moderate another author’s comment | Yes | No | No | No |
| Edit another author’s comment | No | No | No | No |

## REST contract

The collection path is `/api/v1/organizations/:organizationId/projects/:projectId/tasks/:taskId/comments`.

| Method and suffix | JSON request | Success |
| --- | --- | --- |
| `GET` | Optional query parameters `limit` and `cursor` | `200` with `{ "data": [...], "nextCursor": null }` |
| `POST` | `{ "body": "Ready for review." }` | `201` with `{ "comment": {...} }` |
| `PATCH /:commentId` | `{ "expectedVersion": 1, "body": "Ready for final review." }` | `200` with the edited comment |
| `DELETE /:commentId` | `{ "expectedVersion": 2 }` | `200` with the deleted placeholder |
| `POST /:commentId/moderation` | `{ "expectedVersion": 2, "reason": "Contains restricted information." }` | `200` with the deleted placeholder |

Mutations require the work API’s trusted `Origin`, JSON content type, and matching session-bound CSRF cookie and header. Inputs have strict field allowlists. Authentication returns `401`. Missing or inaccessible scope returns `404`. Insufficient permissions return `403`. Invalid bodies and queries return `400`. A stale or deleted comment returns `409 CONFLICT` to a caller authorized for that operation. Errors follow the standard `{ "error": { "code": "...", "message": "...", "requestId": "..." } }` envelope and expose no current comment state. Route responses specify `Cache-Control: no-store`.

This example shows the fields returned after creation.

```json
{
  "comment": {
    "id": "1c1d25b3-3c11-47a6-b20a-9305df527d88",
    "body": "Ready for review.",
    "version": 1,
    "createdAt": "2026-12-13T08:00:00.000Z",
    "updatedAt": "2026-12-13T08:00:00.000Z",
    "editedAt": null,
    "deletedAt": null,
    "author": {
      "memberId": "3ac42814-25bf-4fb8-bca3-b972be028504",
      "displayName": "Example Author"
    }
  }
}
```

The API converts CRLF and CR to LF, trims ECMAScript whitespace at both ends, and counts Unicode code points after normalization. Each supplementary-plane character counts as one. Combining characters count separately. Interior line breaks and spaces are preserved. Empty values, NUL and unpaired UTF-16 surrogates are rejected. Bodies allow 1–5,000 code points, and moderation reasons allow 1–500. Render the body as escaped plain text with preserved line breaks.

Lists are ordered by ascending `createdAt`, then ascending UUID. The default page size is 50 and the supported range is 1–100. Provide the returned `nextCursor` with the same task and page size until the cursor is null. The HMAC binds the anchor to the collection, organization, project, task and page size. Edits and deletions preserve the ordering keys, so a soft-deleted anchor still works. Reads use a consistent database snapshot per request. Pages across requests can reflect concurrent inserts and updates. Refetch earlier pages to reconcile new inserts or changes.

## Persistence and transactions

Migration six creates `task_comments`. A compound foreign key ties the organization, project and task to one task row. Two compound foreign keys tie the author and optional deletion actor to the same organization’s historical membership rows. All three references restrict destructive parent changes. The primary key identifies the comment, and the scoped pagination index covers organization, project, task, creation time and ID. PostgreSQL checks positive versions, timestamp ordering, text bounds and consistent deletion metadata. An update trigger protects authorship, scope, creation order and deleted rows.

Mutation transactions lock the organization first and then share-lock the acting account. They recheck the live project grant, membership, account and task before applying comment policy. Edits and deletions compare the expected version in the scoped update and increment the comment’s own version. Every accepted edit sets `editedAt`, including an edit that submits identical normalized text. The task version and task activity stay independent.

Deletion clears the stored body in the same write and makes the row terminal. The placeholder preserves ID, version, timestamps and the safe author projection, with a null body. Display names become null when the author’s membership is removed or their account is disabled. Deletion actor and normalized moderation reason remain restricted database fields. Ordinary author deletion has no moderation reason. The live application stores only the current body and keeps no comment body archive. Existing backups or database recovery logs can still retain historical data within their operational lifecycle.

Each mutation commits an append-only `task_comment.created`, `task_comment.edited`, `task_comment.deleted` or `task_comment.moderated` audit event in the same transaction. Audit records include the actor, comment, task and project identifiers, author membership ID and accepted version. The database records the event timestamp. Comment bodies and moderation reasons are excluded from audit details and realtime payloads.

## Realtime and notification integration

After commit, the API publishes `{ "version": 1, "type": "comments.changed", "organizationId": "...", "projectId": "...", "taskId": "..." }` on the existing organization SSE transport. The stream checks the session, membership, explicit project grant and live task. This is a best-effort invalidation hint. The task and subtask detail interface renders plain-text comments, uses versioned author edits and deletion, and offers owner moderation with a required reason. It pages with signed cursors and refetches scoped comment queries after mutations, matching hints and stream reconciliation. Active edit drafts remain independent of task drafts. Durable comment notifications remain pending.

Creation notifications are pending. Resolve the eligible task creator from the scoped `task.created` activity and the current assignee from the accepted task state. Exclude the comment author, deduplicate by membership and record eligible targets in the comment transaction alongside a durable outbox event. Delivery must revalidate active account, membership, project access and resource scope and reuse the existing event-and-recipient uniqueness constraints. Emit no notifications for edits, author deletions or moderation, and include only identifiers. The existing outbox supports activity and reminder sources. Comment delivery needs a supported source, such as a scoped comment foreign key with a unique source and kind, plus matching worker validation before new events are produced. No comment delivery schema or worker changes ship with this API.
