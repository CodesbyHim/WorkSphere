# Advanced Python Processing Contract

## Status and scope

This document defines the standalone task-activity processing contract.
It covers a reusable processor for versioned task/activity exports, productivity
metrics, current overdue-work metrics, deterministic reports, a command-line
interface, and benchmark evidence.

FastAPI's `POST /api/v1/project-metrics` uses the version-one project snapshot
contract and `worksphere_metrics.project_metrics`. The same package provides
the separate, dependency-free export processor.

The exact formulas are WorkSphere project definitions. The standalone processor
consumes supplied exports. Integration with a PostgreSQL export endpoint and the
web application's reporting interface is deferred. The existing analytics image
already packages the `worksphere_metrics` modules, while the benchmark and
fixtures run from the source checkout.

## Authoritative source data

PostgreSQL is authoritative. The task and activity structures are defined by
the migration at
[`services/api/prisma/migrations/20261209100000_milestones_tasks_activity_outbox/migration.sql`](../../services/api/prisma/migrations/20261209100000_milestones_tasks_activity_outbox/migration.sql).

Task snapshots use only processing fields:

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `organizationId` | UUID | yes | Tenant scope |
| `projectId` | UUID | yes | Project scope |
| `taskId` | UUID | yes | Task identity |
| `version` | positive integer | yes | Authoritative accepted task version at `asOf` |
| `status` | task-status enum | yes | State at `asOf` |
| `dueOn` | UTC calendar date or `null` | yes | Due date at `asOf` |
| `assigneeId` | UUID or `null` | yes | Opaque project-member identity |
| `createdAt` | UTC timestamp | yes | Task creation time |
| `updatedAt` | UTC timestamp | yes | Last task update time |
| `completedAt` | UTC timestamp or `null` | yes | Current accepted completion time |
| `archivedAt` | UTC timestamp or `null` | yes | Archive time, if archived |

Task titles, descriptions, priorities, milestone IDs, parent IDs, display
names, email addresses, and credentials are not exported.

Activity rows use the database fields `id`, `organization_id`, `project_id`,
`task_id`, `actor_member_id`, `actor_kind`, `kind`, `occurred_at`,
`accepted_version`, and `delta`. The activity writer is
[`event`](../../services/api/src/work/service.ts#L40), and task mutations are
implemented in [`updateTask`](../../services/api/src/work/service.ts#L77).

Only the following allowlisted activity fields are exported:

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `organizationId` | UUID | yes | Must equal the header tenant |
| `projectId` | UUID | yes | Must equal the header project when present |
| `activityId` | UUID | yes | Activity identity |
| `taskId` | UUID | yes | Referenced task |
| `occurredAt` | UTC timestamp | yes | Activity occurrence time |
| `acceptedVersion` | positive integer | yes | Accepted task version |
| `actorKind` | `"member"` or `"system"` | yes | Actor classification |
| `actorMemberId` | UUID or `null` | yes | Present only for member actors |
| `kind` | `"task.created"` or `"task.updated"` | yes | Supported task activity kind |
| `delta` | allowlisted object | yes | Required state changes only |

For `task.created`, `delta` may contain only:

```json
{
  "taskId": "UUID",
  "status": "TODO|IN_PROGRESS|IN_REVIEW|DONE|BLOCKED",
  "assigneeId": "UUID or null"
}
```

`parentId`, `milestoneId`, and `priority` are written by the API but are not
needed by the processor and are excluded from the export.

For `task.updated`, `delta` may contain only these fields, each represented by
the existing API `{ "old": ..., "new": ... }` shape:

```json
{
  "status": { "old": "TODO", "new": "DONE" },
  "dueOn": { "old": "YYYY-MM-DD or null", "new": "YYYY-MM-DD or null" },
  "assigneeId": { "old": "UUID or null", "new": "UUID or null" },
  "completedAt": { "old": "UTC timestamp or null", "new": "UTC timestamp or null" }
}
```

The API may also write title, description, priority, milestone, and parent
changes to activity deltas. Those fields must not be exported because they are
not required for this processor. No unsupported activity field may be invented
or renamed in the export.

## Version-one JSONL input contract

The export is UTF-8 JSON Lines. Each physical line contains exactly one JSON
object. The first line is the only header record.

### Header

```json
{
  "recordType": "header",
  "format": "worksphere.task-activity-export",
  "version": 1,
  "organizationId": "UUID",
  "projectId": "UUID or null",
  "periodStart": "UTC timestamp",
  "periodEnd": "UTC timestamp",
  "asOf": "UTC timestamp",
  "exportedAt": "UTC timestamp"
}
```

Rules:

- Exactly one header is required and it must be first.
- `periodStart < periodEnd <= asOf`.
- The reporting interval is half-open: `[periodStart, periodEnd)`.
- `organizationId` is mandatory.
- `projectId` is required and nullable. A null project scope permits multiple projects;
  every record still carries its concrete project ID.
- All timestamps must be timezone-aware UTC timestamps. Offset timestamps are
  normalized to UTC before comparison and output.
- Dates use ISO `YYYY-MM-DD`.
- JSON objects reject duplicate keys rather than applying “last key wins”.
- Unknown fields, unsupported versions, malformed JSON, invalid UTF-8, and
  blank or trailing non-JSON lines are errors.

### Task snapshot records

```json
{
  "recordType": "task",
  "organizationId": "UUID",
  "projectId": "UUID",
  "taskId": "UUID",
  "version": 7,
  "status": "IN_PROGRESS",
  "dueOn": "2027-01-15",
  "assigneeId": "UUID or null",
  "createdAt": "2027-01-01T10:00:00Z",
  "updatedAt": "2027-01-10T12:00:00Z",
  "completedAt": null,
  "archivedAt": null
}
```

Snapshots must appear before the first activity record. This permits bounded
task-state initialization and makes referential validation deterministic.
Every task ID must occur exactly once. A task snapshot is authoritative at
`asOf`; it is not a mechanism for reconstructing arbitrary historical task
state. The exporter must obtain the snapshot consistently with the declared
`asOf`.

Snapshot validation includes:

- `version >= 1`.
- `createdAt <= updatedAt <= asOf`.
- `completedAt`, when present, is at or after `createdAt`.
- `archivedAt`, when present, is at or after `createdAt` and no later than
  `asOf` for an archived-at-observation snapshot.
- `status == "DONE"` iff `completedAt` is non-null, matching the database
  constraint.
- A task is archived at `asOf` only when `archivedAt <= asOf`.
- Project and organization IDs match the header scope.

### Activity records

```json
{
  "recordType": "activity",
  "organizationId": "UUID",
  "projectId": "UUID",
  "activityId": "UUID",
  "taskId": "UUID",
  "occurredAt": "2027-01-05T10:00:00Z",
  "acceptedVersion": 3,
  "actorKind": "member",
  "actorMemberId": "UUID",
  "kind": "task.updated",
  "delta": {
    "status": {
      "old": "TODO",
      "new": "IN_PROGRESS"
    }
  }
}
```

Activity records must:

- Refer to a task snapshot in the same export.
- Match the header organization and optional project scope.
- Have `occurredAt <= asOf`.
- Use `acceptedVersion >= 1`.
- Have a member actor and member ID together, or a system actor and null member
  ID.
- Use only the supported `kind` and exact allowlisted delta shapes.
- Be ordered by `(occurredAt, activityId)` ascending. Equal timestamps are
  therefore deterministic.
- Appear after all task snapshots.

The processor rejects activity records with an accepted version greater than
the referenced task snapshot version. It also rejects any repeated
`(taskId, acceptedVersion)` pair, including a pair repeated under a different
activity ID. This prevents conflicting accepted versions from being silently
deduplicated.

### Missing and inconsistent history

- A missing task snapshot is a hard invalid-input failure because current
  overdue work and activity attribution cannot be verified.
- Missing activity history is not fabricated. A task snapshot may have no
  matching activity rows; its activity-based metrics then contribute nothing,
  while snapshot-based overdue metrics remain valid.
- A `DONE` task without a completion activity is not counted as an activity
  completion event. The snapshot remains authoritative for current state.
- A task created in `DONE` status has no accepted transition into `DONE` in
  the export unless a separate valid activity records one; it does not
  automatically count as a completion event.
- Archived tasks are excluded from current overdue metrics when archived at
  `asOf`. Their valid activity may still contribute to productivity when the
  activity falls inside the reporting interval, subject to the selected
  attribution policy.
- Inconsistent versions, invalid status transitions, duplicate IDs, or
  activity after the snapshot observation time are hard failures.

The reader checks the declared order and scope, positive unique accepted versions
bounded by the task snapshot version, and the internal consistency of each
allowlisted transition. Activity timestamps and versions serve different
purposes. The reader validates the declared timestamp/ID order and does not
replay state across rows or fill version gaps. The authorized exporter is
responsible for supplying authentic snapshots and history.

### Export trust boundary

An appropriately authorized exporter or operator must provide the input. The
header and scope checks validate consistency within the export. Authentication,
membership checks, and authorization belong at the export source. The schema
admits only allowlisted fields and errors omit raw records. Reports still contain
opaque organization, project, task, and assignee IDs, so apply the same access
controls used for the source export.

### Bounded reading and record limits

Version one uses incremental reads from a binary stream decoded as strict
UTF-8. It never calls `read()` without a bound and never materializes the
input file.

The implementation must enforce:

- Maximum individual physical record size: **1 MiB**, including the newline.
- Maximum total input bytes: **2 GiB**.
- Maximum task snapshot count: **1,000,000**.
- Maximum activity record count: **10,000,000**.

These are the CLI and API defaults. Python callers can pass explicit
`ReaderLimits` through the API. Exceeding any configured limit is an
invalid-input/resource-limit failure. The implementation must account for
overlong lines before attempting unbounded JSON parsing.

## Streaming processing architecture

The processor belongs in `services/analytics/worksphere_metrics/` and must
remain importable without FastAPI. It should use standard-library iterators,
generators, `json`, `csv`, `sqlite3`, `tempfile`, `pathlib`, and related
modules only.

Processing stages:

1. Read and validate the header.
2. Read task snapshots incrementally, storing only the task state required for
   overdue calculation and activity attribution.
3. Read activities in declared order.
4. Insert activity IDs and `(task_id, accepted_version)` keys into a temporary
   SQLite database with unique constraints.
5. Update incremental productivity aggregates.
6. Produce overdue summary and details from task state.
7. Serialize the report deterministically.

The reusable processor API is
`worksphere_metrics.processor.process_export(stream, *, limits=...)`.
It accepts a caller-owned binary stream, including non-seekable streams, and
returns a typed `TaskActivityReport` only after the validated reader is fully
exhausted. The reader owns and cleans up its temporary SQLite state; the
processor does not close the caller's input stream or create another database.

### Memory and disk guarantees

The processor uses `O(U + D + R + M)` Python-managed memory, where:

- `U` is the number of unique task IDs in the export.
- `D` is the number of overdue-task details retained in the returned report
  (`D <= U`).
- `R` is the bounded current-record/parser state.
- `M` is fixed aggregation state.

Activity count does not itself require an in-memory list. The task map is
necessary because overdue work is defined from authoritative snapshots and
activity attribution is task-based. The reader and processor each maintain
task-scoped state, but neither retains all activity records, activity IDs, or
accepted versions in Python. SQLite's configured 2 MiB page cache is separate
from Python allocations. Memory grows with task cardinality.

Temporary SQLite disk usage is `O(U + E + V)`, where `U` is the number of task
snapshot IDs, `E` is the number of unique activity IDs, and `V` is the number of
unique `(task_id, accepted_version)` pairs, for bounded key widths, plus SQLite
page and index overhead.
The reader tracks snapshot IDs in SQLite for exact duplicate rejection. The
database is created in a unique temporary directory, with private permissions
on POSIX and access controlled by the temporary parent's ACL on Windows.
SQLite is configured with a 2 MiB page-cache target and disabled memory mapping.
Transactions commit in batches of at most 1,000 records. Accepted versions are
indexed as canonical decimal text to preserve exact uniqueness for positive
integers wider than SQLite's signed integer range.

The version-one reader is exposed as
`worksphere_metrics.export_reader.open_export(stream, *, limits=...)`. It
accepts a caller-owned binary stream and yields the typed header, task snapshot,
and activity records inside a context manager. Consume the iterator within that
context; leaving early closes the iterator and releases temporary SQLite state.
Reader errors expose stable codes for invalid input, unsupported contracts,
resource limits, input-read failures, and temporary-storage failures without
embedding record contents.

SQLite inserts should use bounded transactions, such as batches of at most
1,000 records. The processor must commit before continuing beyond each batch;
it must not hold one transaction for the complete export. A small bounded
validation cache may be used, but it must not grow with activity count.

The temporary database is deleted on success and failure using a `TemporaryDirectory`
or equivalent `try/finally` cleanup. A cleanup error is attached to an existing
failure. If processing otherwise succeeded, failed cleanup stops publication and
returns a storage failure. The CLI reports cleanup failures to stderr.

Insufficient disk space, SQLite errors, input read errors, and serialization
errors are processing failures. They must stop processing, avoid publishing a
partial output file, and return the documented failure code.

The processor sorts overdue details by `(dueOn, projectId, taskId)` and returns
them as a tuple. Sorting and the list-to-tuple conversion require transient
space proportional to overdue detail count. Both serializers iterate the tuple
directly.

## Productivity metrics

All productivity metrics use the half-open interval `[periodStart, periodEnd)`.
An activity at `periodStart` is included; an activity at `periodEnd` is
excluded. UTC timestamps retain microsecond precision for comparisons.

| Metric | Definition |
| --- | --- |
| `completedTaskCount` | Unique task IDs with at least one accepted transition from a non-`DONE` status into `DONE` inside the interval |
| `completionEventCount` | Total accepted transitions from a non-`DONE` status into `DONE` inside the interval |
| `reopenedTaskCount` | Unique task IDs with at least one accepted transition from `DONE` to a non-`DONE` status inside the interval |
| `activeTaskCount` | Unique task IDs with a non-empty allowlisted `task.updated` delta in the interval or a `task.created` activity in the interval |
| `throughputPerDay` | `completedTaskCount / duration_days`, where duration is the exact UTC interval duration divided by 86,400 seconds |

Repeated completion and reopening behavior:

- A task can contribute at most one `completedTaskCount` and one
  `reopenedTaskCount`, but every valid completion transition contributes to
  `completionEventCount`.
- A completion after a reopening is a separate completion event and does not
  create a second unique completed task.
- Activity IDs and accepted versions are deduplicated by rejection, never by
  silently ignoring a duplicate.
- A task created directly in `DONE` does not qualify as a completion unless a
  valid accepted `task.updated` transition into `DONE` is present.
- Archived tasks are not excluded from productivity solely because they are
  archived at `asOf`; activities inside the interval remain historical
  evidence. The report must expose counts of archived snapshot tasks and
  all input activity records attributable to archived tasks so this limitation
  is visible. An empty filtered `task.updated` delta does not qualify a task as
  active.
- Productivity is activity-based attribution. It does not identify which
  person performed the work, because the export records actor identity but the
  project-defined metrics are task counts.
- Empty interval duration is invalid. The interval must have positive duration.
- `throughputPerDay` is rounded to six decimal places using decimal
  half-even rounding for deterministic output. Integer counts are exact.

## Current overdue-work metrics

Overdue work is calculated only from authoritative task snapshots at `asOf`.
It is not reconstructed from activity history and does not describe historical
late completions.

A task qualifies when all of the following hold:

1. `dueOn < UTC date(asOf)`.
2. `status != "DONE"`.
3. It is not archived at `asOf`.

The output contains:

- `overdueTaskCount`.
- `overdueTaskDays`, the sum of `UTC date(asOf) - dueOn` in calendar days.
- Individual details with `taskId`, `projectId`, `assigneeId`, `dueOn`, and
  `daysOverdue`.

Details are ordered by `(dueOn, projectId, taskId)` ascending. The project ID
is included even when the header has no project scope.

Edge cases:

- A task due on the UTC calendar date of `asOf` is due today, not overdue.
- A missing due date is excluded.
- Archived tasks are excluded when archived at or before `asOf`.
- A reopened task is currently overdue when its snapshot status is not `DONE`
  and its due date is before the observation date.
- A task completed after its due date is a late completion, not currently
  overdue.
- A task completed on or before its due date is not overdue.

## Output contract

JSON and CSV reports contain equivalent information. The JSON report is:

```json
{
  "version": 1,
  "format": "worksphere.task-activity-report",
  "scope": {
    "organizationId": "UUID",
    "projectId": "UUID or null"
  },
  "period": {
    "start": "UTC timestamp",
    "end": "UTC timestamp",
    "asOf": "UTC timestamp"
  },
  "productivity": {
    "completedTaskCount": 0,
    "completionEventCount": 0,
    "reopenedTaskCount": 0,
    "activeTaskCount": 0,
    "throughputPerDay": 0.000000
  },
  "overdue": {
    "overdueTaskCount": 0,
    "overdueTaskDays": 0,
    "tasks": []
  },
  "input": {
    "taskSnapshotCount": 0,
    "activityRecordCount": 0,
    "archivedTaskSnapshotCount": 0,
    "archivedTaskActivityRecordCount": 0,
    "duplicateCount": 0,
    "warningCount": 0
  }
}
```

Version one has no permissive warning mode, so `duplicateCount` is always zero
for successful processing and `warningCount` is reserved for non-fatal
diagnostics explicitly approved by a later contract.

JSON rules:

- Keys use the order shown above.
- Arrays are deterministically sorted.
- Null values are represented as JSON `null`.
- Counts and day totals are integers.
- `throughputPerDay` has six decimal places.
- UTC timestamps use `Z`.
- `worksphere_metrics.reports.write_json_report(report: TaskActivityReport,
  stream: TextIO) -> None` writes JSON text to a caller-owned text stream. File
  output uses UTF-8. It writes the report sections in contract order and emits
  each overdue-task detail as it iterates; it does not build a second list or
  complete JSON document.

CSV uses one simple table rather than multiple files:

```text
rowType,group,name,taskId,projectId,assigneeId,dueOn,daysOverdue,value,unit
metadata,report,version,,,,,,1,
metadata,report,format,,,,,,worksphere.task-activity-report,
metadata,scope,organizationId,,,,,,ORG,
metadata,scope,projectId,,,,,,,
metadata,period,start,,,,,,2027-01-01T00:00:00Z,
metadata,period,end,,,,,,2027-01-11T00:00:00Z,
metadata,period,asOf,,,,,,2027-01-12T00:00:00Z,
metric,input,activityRecordCount,,,,,,13,activities
metric,input,archivedTaskActivityRecordCount,,,,,,2,activities
metric,input,archivedTaskSnapshotCount,,,,,,1,tasks
metric,input,duplicateCount,,,,,,0,records
metric,input,taskSnapshotCount,,,,,,11,tasks
metric,input,warningCount,,,,,,0,warnings
metric,overdue,overdueTaskCount,,,,,,3,tasks
metric,overdue,overdueTaskDays,,,,,,10,task-days
metric,productivity,activeTaskCount,,,,,,5,tasks
metric,productivity,completedTaskCount,,,,,,3,tasks
metric,productivity,completionEventCount,,,,,,4,events
metric,productivity,reopenedTaskCount,,,,,,1,tasks
metric,productivity,throughputPerDay,,,,,,0.300000,tasks/day
overdue_task,overdue,,TASK,PROJECT,MEMBER,2027-01-10,5,,
```

Metadata rows use `rowType=metadata`; report version and format, organization
and project scope, and period start, end, and `asOf` are recorded in the
`value` column. A null project scope is an empty value. Metrics include all
productivity fields, both overdue totals, and every input count, including
`archivedTaskActivityRecordCount`. Metric rows are ordered by `(group, name)`;
metadata rows appear first and overdue detail rows last.

The exact column order is fixed as:

```text
rowType,group,name,taskId,projectId,assigneeId,dueOn,daysOverdue,value,unit
```

Aggregate rows are ordered by metric group and metric name. Detail rows follow
in `(dueOn, projectId, taskId)` order. Empty fields represent null in CSV;
numeric zero is written as `0`, not an empty field. CSV is UTF-8 with CRLF row
terminators and is written with Python's standard `csv` module.

CSV prefixes a single quote to textual fields starting with a tab, carriage
return, line feed, or a formula marker (`=`, `+`, `-`, `@` and their full-width
forms). Formula markers are also detected after leading whitespace.
Numeric fields are emitted as validated numbers, never formulas.
`worksphere_metrics.reports.write_csv_report(report: TaskActivityReport,
stream: TextIO) -> None` uses `csv.writer`; callers opening a file should use
UTF-8 and `newline=""`. The writer emits each metric and overdue detail row
incrementally.

File output is written to a same-directory temporary file, flushed and closed,
then atomically replaced. The destination is never published until processing
and serialization succeed. If input and output resolve to the same file, the
CLI must reject the request before reading because replacing the input would
destroy the source. Stdout cannot provide atomic replacement; a broken pipe or
write failure may leave a partial stream, so callers requiring atomicity must
use a file output. The CLI owns and closes file streams it opens, but does not
close caller-owned stdin or stdout. Reader temporary SQLite state is released
when processing exits its context; its task state and the returned overdue
details remain proportional to the number of task snapshots. A same-directory
temporary report can require additional disk space while the previous output
still exists.

Use trusted input and output directories. Path resolution and file identity
checks reject stable path, symlink, and hard-link aliases of the input before
reading. The checks and final replacement are separate filesystem operations,
so directory entries and links must stay under the operator's control for the
duration of the command. For a destination symlink pointing to another file,
replacement publishes the report at the link's pathname and preserves its
target. Shell redirection happens outside the process. Atomic replacement
assumes a filesystem with that guarantee and does not ensure power-loss
durability.

## CLI contract

The supported command is:

```text
python -m worksphere_metrics.cli process \
  --input export.jsonl \
  --output report.json \
  --format json
```

Options:

- `--input PATH` or `-` for stdin.
- `--output PATH` or `-` for stdout.
- `--format json|csv`.

For example, from `services/analytics` after installing the Python development
environment:

```powershell
python -m worksphere_metrics.cli process --input export.jsonl --output report.json --format json
python -m worksphere_metrics.cli process --input export.jsonl --output report.csv --format csv
```

The public entry point is `worksphere_metrics.cli.main(argv=None) -> int`.
It calls `process_export` with the default `ReaderLimits`; limits and report
metadata cannot be overridden through CLI flags. Input is fully validated and
processed before serialization begins, including when output is stdout.
Diagnostics are written to stderr. Missing/unreadable input, invalid records,
and resource-limit failures return 2. Unsupported export contracts return 3.
Output and filesystem failures,
including temporary-output cleanup failures, return 4. Input-reading,
temporary-SQLite, reader-cleanup, serialization, and unexpected processing
failures return 5. Standard argument-parser usage errors return 2 and help
returns 0. File reports are published by atomic replacement only after
successful serialization. Stdout may contain a partial report if a later
output write fails.

The default validation mode is strict and is the only version-one mode. There
is no permissive mode and no `--strict` flag. CLI arguments cannot override
period or scope metadata in the header. Input metadata is authoritative.

Version-one default resource limits are:

- 1 MiB per physical record.
- 2 GiB input.
- 1,000,000 task snapshots.
- 10,000,000 activity records.
- SQLite temporary storage subject to available disk space.

Stable exit codes:

| Code | Meaning |
| ---: | --- |
| 0 | Successful processing |
| 2 | Invalid input or resource limit |
| 3 | Unsupported export contract |
| 4 | Output or filesystem failure |
| 5 | Unexpected processing failure |

Errors are sanitized, stable, and written to stderr. They must not include
credentials, full records, or unbounded input content.

## Benchmark contract

The benchmark compares:

1. The streaming processor.
2. A materialized/list-based reference processor.

Both paths must use the same validated JSONL input, metric semantics, duplicate
rules, and expected-result comparison. The reference path is a benchmark
control, not a production implementation.

Datasets must be generated deterministically from a documented seed and must
include:

- Multiple activity volumes with fixed unique task cardinality.
- Additional datasets with increasing unique task cardinality.
- Completions, reopenings, missing due dates, overdue snapshots, archived
  tasks, and UTC-boundary events.

Each run records:

- Wall-clock duration using `time.perf_counter()`.
- Records processed per second.
- Peak Python allocation using `tracemalloc`.
- Temporary SQLite disk usage.
- Dataset seed, record counts, unique task counts, and output digest.

Each case is repeated, with the median reported. The report must state the
Python version, operating system, CPU, filesystem, and command used.
`tracemalloc` measures traced Python allocations; it does not measure total
process resident memory, interpreter overhead, SQLite native allocations, or
the operating-system page cache. No unsupported performance threshold is
claimed. Results must first be independently verified for semantic equality
between both processing paths.

## Testing and acceptance criteria

Implementation must add tests for:

- Strict header, snapshot, activity, UUID, enum, date, and UTC validation.
- Duplicate JSON keys, malformed JSON, invalid UTF-8, unsupported versions, and
  unexpected fields.
- Tenant/project scope mismatches and referential integrity.
- Duplicate task IDs, activity IDs, and accepted task versions.
- Snapshot-before-activity ordering.
- Missing history, inconsistent versions, archived tasks, and `DONE` snapshots.
- Half-open interval boundaries and UTC date boundaries.
- Repeated completion and reopening behavior.
- Current overdue details, due-today tasks, missing due dates, and late
  completions.
- Deterministic JSON and CSV output.
- CSV formula injection protection.
- Atomic output and same input/output rejection.
- Insufficient disk space and processing failure cleanup where practical.

Acceptance requires:

- Existing analytics tests continue to pass without contract changes.
- The processor uses bounded incremental reads and no complete-input list.
- Exact activity uniqueness uses temporary SQLite.
- Synthetic expected results are independently calculated.
- Streaming and materialized benchmark results are equivalent.
- Benchmark evidence reports duration, throughput, traced allocations, and
  temporary disk use without inventing thresholds.
- No production database, schema, migration, or external Python dependency is
  introduced.

## Synthetic fixtures and benchmark

### Deterministic synthetic datasets

`benchmarks/generate_synthetic.py` creates synthetic version-one JSONL exports
without real application data or personal information. Its deterministic IDs,
timestamps, task snapshots and activity ordering use a fixed namespace and
Python `random.Random(seed)`.

Run it from `services/analytics`:

```powershell
& .\.venv\Scripts\python.exe -m benchmarks.generate_synthetic `
  --output ..\..\tmp\synthetic_smoke.jsonl `
  --seed 202703 --tasks 1000 --activities 10000 `
  --projects 20 --assignees 100 `
  --completion-frequency 0.20 --reopening-frequency 0.10
```

The generator validates argument bounds and creates task snapshots before
activities. It varies projects and assignees, includes unassigned tasks,
missing and overdue due dates, archived snapshots, creation and status
activities, repeated completions/reopenings, in-period and outside-period
events, and due-today tasks. Activity versions are unique per task and
activities are emitted in `(occurredAt, activityId)` order.

### Independently verified known-answer fixture

`benchmarks/fixtures/synthetic_known.jsonl` is a small human-readable synthetic
export. `synthetic_known_expected.json` contains values calculated separately
from that fixture, not from the processor under test.

The independent calculation is:

- As of 2027-01-12, task 101 is overdue by 2 calendar days, so the overdue
  count is 1 and overdue-task-days is 2. The due-today task 104 and missing-
  due-date tasks 105/106 are excluded; task 102 is DONE; task 103 is archived.
- Task 101 has accepted completions on 2027-01-02 and 2027-01-04, and a
  reopening on 2027-01-03 and 2027-01-05. Task 106 completes on 2027-01-08.
  Therefore completed unique tasks are 2, completion events are 3, and reopened
  unique tasks are 1.
- Active tasks are task 101 (allowlisted updates), task 103 (task.created), and
  task 106 (allowlisted completion update), for 3 active tasks. The 10-day
  reporting interval from 2027-01-01 to 2027-01-11 gives
  `2 / 10 = 0.200000`.
- The fixture has 6 task snapshots and 7 activity records. It has 1 archived
  snapshot and 1 activity attributable to that archived snapshot.

Process and serialize the fixture manually:

```powershell
New-Item -ItemType Directory -Force ..\..\tmp | Out-Null
& .\.venv\Scripts\python.exe -m worksphere_metrics.cli process `
  --input benchmarks\fixtures\synthetic_known.jsonl `
  --output ..\..\tmp\synthetic_known_report.json --format json
& .\.venv\Scripts\python.exe -m worksphere_metrics.cli process `
  --input benchmarks\fixtures\synthetic_known.jsonl `
  --output ..\..\tmp\synthetic_known_report.csv --format csv
```

The implementation-free expected JSON is independent evidence. The pytest suite
checks both streaming and materialized processors against it.

### Materialized benchmark reference

`benchmarks/benchmark_processing.py` implements a benchmark-only reference
control. It opens the export with the production reader, loads the complete
validated header/task/activity collection into a list, and sends that collection
through the existing `_build_report` aggregation logic. It does not weaken
tenant, scope, ordering, snapshot, or uniqueness validation. The reference path
is not called from FastAPI and is not a second production processor.

### Benchmark measurement

The benchmark uses `time.perf_counter()`, `tracemalloc`, temporary SQLite
directory tracking, and `statistics.median`. Each approach gets a fresh input
stream and fresh temporary reader state. Synthetic generation, reference report
construction, and JSON serialization for the displayed SHA-256 are outside the
timed region. The clock includes file open, validation, aggregation, and cleanup
in both paths. Tracemalloc covers the same processing with fresh tracing for
each run. Temporary SQLite file sizes are sampled after closing the SQLite
connection and before directory removal. The total record throughput is
`(task_snapshot_count + activity_record_count) / elapsed_seconds`.

Tracemalloc reports traced Python allocations only. It excludes total process
RAM, interpreter/native SQLite allocations, and operating-system cache.
Temporary disk measures end-of-run file sizes. It excludes any transient
rollback journal space released before sampling. Both processors retain task
state and overdue details proportional to task cardinality. The materialized
control also retains every validated record.

Run the default matrix from `services/analytics`:

```powershell
& .\.venv\Scripts\python.exe -m benchmarks.benchmark_processing `
  --seed 202703 --repetitions 3 `
  --activity-volumes 10000 50000 100000 `
  --task-volumes 1000 5000 10000 `
  --activity-task-ratio 10 --projects 20 --assignees 100
```

Use `--work-directory` to retain generated inputs for manual inspection.
Normally benchmark inputs use an automatically deleted temporary directory.

### Actual local benchmark evidence

The initial reduced matrix was recorded on 2026-12-12 with Python
3.11.9 on Windows 10 (`win32`), Intel64 Family 6 Model 151 Stepping 2,
GenuineIntel, seed `202703`, and three repetitions. The 10,000/50,000 activity
volumes fixed task cardinality at 1,000. Group B used 100, 500, and 1,000 tasks
with a 10:1 activity-to-task ratio.

The suggested 100,000-activity and 10,000-task scenarios were not completed
within the local execution window. The table preserves the earlier measurements.
The generator's event chronology and reopening frequency were corrected later, so
these timings describe the earlier generator and validator. The original raw
logs, digests, and full invocation are unavailable.

| Group | Approach | Tasks | Activities | Median seconds | Median throughput | Traced peak | Temp disk | Equivalent |
|---|---|---:|---:|---:|---:|---:|---:|:---:|
| A | streaming | 1,000 | 10,000 | 5.334950 | 2,061.87/s | 788.7 KiB | 1.93 MiB | yes |
| A | materialized | 1,000 | 10,000 | 6.090317 | 1,806.15/s | 10.25 MiB | 1.93 MiB | yes |
| A | streaming | 1,000 | 50,000 | 32.771419 | 1,556.23/s | 801.7 KiB | 9.26 MiB | yes |
| A | materialized | 1,000 | 50,000 | 36.262548 | 1,406.41/s | 48.32 MiB | 9.26 MiB | yes |
| B | streaming | 100 | 1,000 | 0.609570 | 1,804.55/s | 156.1 KiB | 232.0 KiB | yes |
| B | materialized | 100 | 1,000 | 0.583609 | 1,884.82/s | 1.09 MiB | 232.0 KiB | yes |
| B | streaming | 500 | 5,000 | 3.040543 | 1,808.89/s | 433.5 KiB | 1000.0 KiB | yes |
| B | materialized | 500 | 5,000 | 2.992387 | 1,838.00/s | 5.16 MiB | 1000.0 KiB | yes |
| B | streaming | 1,000 | 10,000 | 5.943194 | 1,850.86/s | 796.4 KiB | 1.93 MiB | yes |
| B | materialized | 1,000 | 10,000 | 6.197859 | 1,774.81/s | 10.24 MiB | 1.93 MiB | yes |

In this environment the streaming path was faster in the two Group A activity
growth cases, while the materialized control was marginally faster in the
smallest and middle Group B cases. Streaming does not establish a universal
speed advantage. The clear measured memory trade-off is that traced Python
allocation grew from 788.7 KiB to 801.7 KiB for streaming from 10,000 to
50,000 activities, while the materialized reference grew from 10.25 MiB to
48.32 MiB. Temporary SQLite disk grew with activity count and was equal for
both paths in every case. Both paths remained non-constant-memory, and the
traced-memory figures are not process RSS. Current local performance is recorded
in the reproducible run below.

## Historical local verification

The local checks below covered incremental processing, productivity and overdue calculations, CSV and JSON output, input validation, safe errors and deterministic known-answer fixtures.

| Requirement | Implementation and evidence | Status |
| --- | --- | --- |
| Reusable Python package and incremental activity processing | [Reader](../../services/analytics/worksphere_metrics/export_reader.py), [processor](../../services/analytics/worksphere_metrics/processor.py), and [reader tests](../../services/analytics/tests/test_export_reader.py) for bounded nonseekable reads, uniqueness, resource caps, and early cleanup | Implemented and verified locally |
| Productivity and overdue calculations | [Processor tests](../../services/analytics/tests/test_export_processor.py) cover half-open periods, UTC dates, reopenings, direct creation in DONE, missing versions, empty deltas, archived tasks, due-today tasks, late completion, and exact rounding | Implemented and verified locally |
| Sample export and independently calculated results | [Synthetic input](../../services/analytics/benchmarks/fixtures/synthetic_known.jsonl), [hand-calculated values](../../services/analytics/benchmarks/fixtures/synthetic_known_expected.json), [JSON report](../../services/analytics/benchmarks/fixtures/synthetic_known_report.json), and [CSV report](../../services/analytics/benchmarks/fixtures/synthetic_known_report.csv). The known-answer calculation above predates comparison with the CLI output. | Verified locally |
| Deterministic reporting and runnable setup | [Report tests](../../services/analytics/tests/test_export_reports.py), [CLI tests](../../services/analytics/tests/test_export_cli.py), and [local analytics guide](../local-development.md#run-analytics-locally) | Implemented and verified locally |
| Validation, safe errors, and failure paths | Reader and CLI suites cover malformed input, duplicate keys, scope, missing references, a real SQLite `SQLITE_FULL` condition induced by the page cap, output replacement failure, a closed stdout pipe, and sanitized errors | Verified locally, with two symbolic-link cases skipped for Windows host privileges |
| Performance and correctness benchmark | [Benchmark code](../../services/analytics/benchmarks/benchmark_processing.py), [benchmark tests](../../services/analytics/tests/test_benchmarks.py), the historical reduced matrix, and the later smoke below | Verified locally through the smoke sizes. The earlier matrix reached 50,000 activities and 1,000 tasks. |
| Continuous integration | The [Python job](../../.github/workflows/ci.yml) discovers the export coverage through `testpaths = ["tests"]`. PR #10 merged the processor and its tests. | Current workflow configuration verified in source |
| Application integration | A PostgreSQL export endpoint and the web reporting interface sit outside the standalone processor. | Deferred |

### Local checks

From `services/analytics`, using the existing Python 3.11.9 virtual environment:

| Command | Result |
| --- | --- |
| `python -m pytest -W error` | 150 passed, 2 skipped. Existing analytics (7), health (14), and configuration (7) tests passed. |
| `python -m pytest --collect-only -q` | 152 collected |
| `python -m ruff check .` | Passed |
| `python -m ruff format --check .` | 26 files formatted |
| `python -m pip check` | No broken requirements |

The known-answer CLI commands returned 0 for both formats, with empty stderr.
For each format, file output and stdout matched byte for byte. JSON preserved
`0.200000` as a number, and CSV preserved the same decimal precision and
represented the null project scope and assignee as empty cells.

### Post-correction benchmark smoke

```powershell
& .\.venv\Scripts\python.exe -m benchmarks.benchmark_processing `
  --seed 202703 --repetitions 3 --activity-volumes 60 --task-volumes 20 `
  --activity-task-ratio 6 --projects 3 --assignees 5
```

The command returned 0 on Windows 10 with Python 3.11.9, Intel64 Family 6
Model 151 Stepping 2, and NTFS for the checkout and temporary files. The figures
below are medians of three runs. Both paths produced equal reports and matching
SHA-256 digests in each case.

| Approach | Tasks | Activities | Seconds | Records/s | Traced Python peak | SQLite disk |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Streaming | 60 | 60 | 0.029301 | 4,095.42 | 96.3 KiB | 28.0 KiB |
| Materialized | 60 | 60 | 0.029143 | 4,117.64 | 150.4 KiB | 28.0 KiB |
| Streaming | 20 | 120 | 0.038296 | 3,655.72 | 74.5 KiB | 60.0 KiB |
| Materialized | 20 | 120 | 0.035925 | 3,897.02 | 169.0 KiB | 60.0 KiB |

### Reproducible local benchmark — 2026-12-27

Revision `32df0ebc966102f588670b93dab9ef5912bdd5cb`, Python 3.11.9,
Windows build 10.0.26300 (`platform` reports Windows 10), Intel Core i5-12450HX
(8 cores, 12 logical processors), 16,873,545,728 bytes installed RAM, NTFS.
Docker was running concurrently, and the incident verification overlapped part
of the benchmark. These are local observations, not isolated capacity targets.

From `services/analytics`, using the existing environment:

```powershell
& ./.venv/Scripts/python.exe -u -m benchmarks.benchmark_processing `
  --seed 202703 --repetitions 3 --activity-volumes 10000 100000 `
  --task-volumes 1000 10000 --activity-task-ratio 10 --projects 20 --assignees 100 `
  --work-directory ../../tmp/local-engineering/datasets
```

The workload uses the existing deterministic generator,
seed `202703`, with two activity volumes at fixed task cardinality and two task
cardinalities at a 10:1 ratio. The largest input is 49,487,538 bytes: one header,
10,000 valid snapshots and 100,000 valid activities. All four inputs validated
with zero malformed records; strict mode rejects malformed input rather than
skipping it. Generated datasets can be deleted after recording their hashes and
counts. No dataset or large report is tracked.

| Group | Approach | Tasks | Activities | Median seconds | Records/s | Peak traced Python | SQLite disk |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | Streaming | 1,000 | 10,000 | 2.945862 | 3,734.05 | 783.4 KiB | 1.92 MiB |
| A | Materialized | 1,000 | 10,000 | 3.208051 | 3,428.87 | 9.49 MiB | 1.92 MiB |
| A | Streaming | 1,000 | 100,000 | 34.584973 | 2,920.34 | 790.4 KiB | 18.84 MiB |
| A | Materialized | 1,000 | 100,000 | 37.947525 | 2,661.57 | 83.58 MiB | 18.84 MiB |
| B | Streaming | 1,000 | 10,000 | 3.030037 | 3,630.32 | 792.1 KiB | 1.92 MiB |
| B | Materialized | 1,000 | 10,000 | 3.152726 | 3,489.04 | 9.48 MiB | 1.92 MiB |
| B | Streaming | 10,000 | 100,000 | 35.383330 | 3,108.81 | 6.85 MiB | 19.35 MiB |
| B | Materialized | 10,000 | 100,000 | 40.792608 | 2,696.57 | 93.99 MiB | 19.35 MiB |

Both approaches produced equivalent reports in every repetition. The largest
report's SHA-256 was
`e9e8324ac04a18b884549108a76c928389c48757118a0300364b990436d1292b`.
Separate CLI JSON/CSV executions returned 0; all 13 summary metrics and all 1,188
overdue details agreed field by field and in order. The JSON digest also matched the benchmark.
Input counters were 10,000 snapshots, 100,000 activities, 589 archived snapshots,
5,890 activities on archived tasks, zero duplicates and zero warnings.
An intentionally malformed input returned exit 2, a sanitized line-numbered
error and no output file.

Targeted processing checks:

```powershell
& ./.venv/Scripts/python.exe -m pytest -W error tests/test_export_reader.py `
  tests/test_export_processor.py tests/test_export_reports.py `
  tests/test_export_cli.py tests/test_benchmarks.py
```

Result: 122 passed, two existing Windows symlink privilege skips, 2.73 seconds.
These include independently calculated known answers, malformed/scope/uniqueness
validation, bounded reads, output formats and failures. The materialized control
shares validation and aggregation code with streaming; equality alone is not an
independent proof of metric correctness.

Duration, throughput, traced allocation and end-of-run SQLite disk use follow the
measurement contract above. Tracemalloc excludes native allocations and RSS.
Task state and overdue details still grow with task cardinality; SQLite storage
grows with activity uniqueness. No throughput target, total-memory bound, hosted
result or extrapolation beyond these inputs is claimed.
