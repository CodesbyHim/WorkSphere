# Browser verification

## Run the browser suite

The Playwright suite exercises the production Next.js build against real Express, FastAPI, PostgreSQL, Redis, and dedicated workers. Use Node 24.15.0, npm 11.12.1, Python 3.11 with the [analytics dependencies](local-development.md#run-analytics-locally) installed, and Docker Engine. The runner starts FastAPI for the browser suite. Leave loopback ports 3400 (web), 4400 (API), 8000 (FastAPI), 55434 (PostgreSQL) and 55381 (Redis) free, or set `E2E_POSTGRES_PORT` and/or `E2E_REDIS_PORT` to available ports. Defaults remain 55434 and 55381 for existing local setups and hosted CI. Values must be decimal ports from 1 through 65535, distinct from each other and the web/API/analytics ports. Set `PYTHON` to the interpreter that has the analytics dependencies.

```powershell
npm.cmd ci
npm.cmd run db:generate --workspace=@worksphere/api
$env:PYTHON = (Resolve-Path .\services\analytics\.venv\Scripts\python.exe).Path
npm.cmd run build:web
npm.cmd run test:e2e
node tests/e2e/run.mjs --e2e-file=analytics.spec.ts
node tests/e2e/run.mjs --integration
node tests/e2e/run.mjs --integration --integration-pool=forks --integration-reuse-worker
node tests/e2e/run.mjs --integration --integration-pool=forks --integration-file=tests/comments.integration.ts
node tests/e2e/run.mjs --integration --analytics-only
node tests/e2e/run.mjs --scheduler-smoke
& $env:PYTHON tests/e2e/sanitize_traces_test.py
```

The commands after `npm.cmd run test:e2e` provide focused browser, store, and diagnostic checks. The separate integration and scheduler commands use disposable stores and do not require a Next.js build. `--integration-pool=forks` selects process isolation for Windows runs where Vitest's default thread pool can crash natively. `--integration-reuse-worker` adds Vitest's `--no-isolate` with one fork worker and serial file execution; every integration file and assertion still runs against one disposable database. A recorded local run passed 363 tests in 28 files twice with this mode on Windows. `--integration-file=tests/name.integration.ts` limits a diagnostic run to one file. A full run without the reusable worker option can fail at worker startup after many files; keep such an invocation marked failed rather than treating focused reruns as a green full suite.

Ordinary browser discovery runs the core journeys. Run the local Mailpit/RustFS browser journeys explicitly with `node tests/e2e/run.mjs --browser-integrations --e2e-file=integrations.spec.ts`; the runner starts both fixtures with synthetic credentials. Ordinary database integration discovery includes the RustFS attachment suite and excludes the hosted Supabase suite. `node tests/e2e/run.mjs --integration --integration-file=tests/attachments-rustfs.integration.ts --integration-pool=forks` starts a disposable RustFS fixture. A full `--integration` run starts both RustFS and Mailpit. Hosted Resend and Supabase verification remains opt-in under [hosted integration verification](testing-hosted-integrations.md); ordinary CI needs no hosted credentials.

On Linux use `npm` instead of `npm.cmd`. Windows defaults to installed Microsoft Edge (Chromium); set `E2E_BROWSER_CHANNEL=chrome` to use installed Chrome. Linux CI uses Playwright's Chromium: install only that engine with `npx --no-install playwright install --with-deps chromium`. Channel configuration follows [Playwright's browser options](https://playwright.dev/docs/browsers).

The runner creates uniquely named, disposable PostgreSQL 17.12 and Redis 7.4.12 containers without host mounts or named volumes. All interfaces bind to loopback. It applies existing migrations to a new `worksphere_test` cluster, installs the restricted fixture writer, and seeds reserved UUIDs and `example.test` users. Passwords, signing keys and the analytics internal bearer credential are generated per run and passed in memory/environment; `.env` is neither read nor changed. Fixtures have deterministic business values and IDs; authentication secrets and one auxiliary member ID vary per run. A locked fixture account is made password-authenticatable only inside this disposable cluster. Separate owner and manager accounts drive the concurrency test.

The runner removes only containers it created (including anonymous volumes) and stops its application processes in `finally`, on normal success or command failure. It does not use development Compose services or volumes, or reset any existing database. Runs must be sequential because test ports are dedicated to the runner. Hard termination of the runner or machine can require removing its specific `worksphere-e2e-*` containers manually; do not use broad Docker prune commands. If a port is unavailable, release that test port or use the optional overrides above. Windows reserves some high port ranges; `netsh interface ipv4 show excludedportrange protocol=tcp` identifies them.

Before creating resources, the runner refuses occupied test ports, and readiness checks fail if an owned application process exits. This prevents an existing listener from being treated as the test API or web server.

Playwright retains raw traces, screenshots and error context under ignored `test-results/`; the runner's `finally` block stops owned processes and removes its disposable containers without deleting those files. On Chromium job failure, CI runs the sanitizer and uploads only generated files under `test-results/sanitized-traces/`, for three days, and only if sanitization succeeds. The sanitizer keeps a small set of trace metadata (record type, HTTP method/status, loopback origin and timings), drops free text, request/response content, unknown fields and archive members, and fails on malformed records. Screenshots, error-context Markdown, workflow diagnostic JSON, raw traces and authentication storage state are not uploaded. The sanitizer's synthetic-data regression tests run in the Chromium job. The job keeps its existing read-only permissions and pinned actions.

For a local focused diagnostic trace, set `E2E_CAPTURE_TRACE=1` while running the affected journey; the normal failure-only trace behavior remains the default. Local traces may contain synthetic authentication material and must not be shared or attached to issues. To create a shareable trace manually, run `python tests/e2e/sanitize_traces.py test-results` and review the generated archives in `test-results/sanitized-traces/` before sharing.

The organization administration browser journeys disable traces and screenshots. They cover first-organization creation, settings conflicts, draft-safe navigation, member filtering and removal, password confirmation, and owner navigation reconciliation across tabs.

The isolated browser runner explicitly enables manual invitation account setup in its test API. Invitation journeys cover clipboard copy, removal of the fragment from history, signed-in and newly provisioned access, revocation and owner access loss. They disable screenshots and traces for those journeys. Use synthetic identities and credentials with the disposable runner.

Team journeys cover directory navigation, create validation, rename, an eligible member from a later page, and confirmed roster removal. A read-only browser observes team changes through the live workspace, and a separate journey verifies that ownership transfer removes administration controls and organization removal clears the open team view. The 390 px check uses an independently created long organization name. The administration journeys also exercise settings, membership and invitation controls at 390 px. Run the team journeys with `node tests/e2e/run.mjs --e2e-file=teams.spec.ts`. These journeys disable screenshots and traces.

The project, milestone and task browser journey checks that project and task creation preserve the document and that GET requests avoid HTTP 429. Its diagnostics record method, status, a route label and the stream retry interval without recording the organization ID, headers containing credentials, query strings or bodies. The creation and two-tab transfer journeys use dedicated synthetic owners and the normal Redis limits. Run the complete suite when investigating establishment quotas because other journeys can reuse the same account within a quota window.

The project work directory journey uses dedicated synthetic owner and auditor identities and enough milestones and tasks to require a second page. It covers combined filters, a filtered-empty state, milestone edits observed by a read-only session, an auditor API denial, and one-level subtask creation, navigation and editing. It also checks document width with a long milestone title at 390 px. The existing two-editor journey covers stale task saves and draft reconciliation.

Run `node tests/e2e/run.mjs --e2e-file=frontend-readiness.spec.ts --e2e-output=workspace-layout-review` to check the signed-in layout with synthetic fixtures at 1440, 1280, 768, 390, and 320 CSS pixels. Use a fresh output name for each run. The journey checks the skip link, navigation and account disclosure, organization identity, project search, task filters, edit focus, ownership dialog, notification positioning, reduced motion, and document width. It also checks that opening the dashboard makes one project-list request and leaves project content lookups until the user opens a project.

The journey captures workspace, project, milestone, task, administration, and account views under its dedicated ignored output directory. The role, analytics, comments, notifications, audit, and local integration journeys capture additional populated views. Add `--browser-integrations --e2e-file=integrations.spec.ts` with a separate output name for locally delivered invitations and a successful attachment round trip using Mailpit and RustFS.

On 2026-12-29, the workspace redesign passed all 34 core Playwright journeys in installed Edge with disposable PostgreSQL and Redis. An earlier run exposed two regressions from removing the account email from the header and a Windows worker exit in the two-tab session test. The email was restored, and all three journeys passed on rerun. After the final narrow-header CSS adjustment, `node tests/e2e/run.mjs --e2e-files=frontend-readiness.spec.ts,teams.spec.ts` passed all three focused journeys. The frontend suite passed 214 tests. Frontend lint, type checking, production build, browser test type checking, and `git diff --check` passed.

For public experience verification, pass a unique name such as `--e2e-output=public-experience-review`. The runner places the Playwright output and last-run state under that new directory in `test-results/` and rejects an existing name. The public journey expects registration to be disabled. Run `--registration --password-recovery --account-email-verification` to check all three opt-in account lifecycle journeys on one disposable Mailpit stack. See the [product gallery](public-experience.md).

The final integrated local review recorded passing evidence for 38 distinct core browser journeys, 5 opt-in browser journeys and 450 default database cases across full and focused runs. The opt-ins covered two Mailpit/RustFS integration journeys and three identity journeys. Windows process exits interrupted full browser reruns. A focused RustFS pass covered the attachment-worker case interrupted in the full database run. These results establish local coverage across runs. Clean uninterrupted verification and required remote CI are pending.

## Historical verification

### Workflow and authorization regression — 2026-12-11

The complete Playwright suite passed 11 real-stack journeys on fresh disposable PostgreSQL and Redis. It covers independent task editors, stale-draft conflict reconciliation, authentication and refresh/logout, role boundaries, cross-tenant isolation, organization switching, workflow notifications and redelivery, project-grant and organization-membership revocation, missed SSE recovery, scheduled reminders, and analytics refresh with persisted known metrics. The organization-membership journey uses a dedicated synthetic member and verifies that an open browser session removes the task content and edit action after the owner revokes membership.

The two-editor journey verifies version conflicts and activity/outbox integrity. A separate inbox journey verifies notification redelivery. Combined verification on the same contested task remains open. Natural token expiry, simultaneous multi-tab refresh, additional browser engines and assistive-technology coverage remain open. Drafts are in memory.

The project access journey in `workflow.spec.ts` uses three independent sessions. At 390 px the owner searches and grants access, checks horizontal fit, cancels a revocation with Escape and confirms it on a second review. A granted manager receives 403 from the grant directory, discovers a newly granted member in an already open task form and creates an assigned task. Revocation clears the member’s open task, removes the manager’s candidate option and shows the new unassigned version and activity. The separate long-organization-name overflow check remains in the teams suite.

### Analytics and reminders regression — 2026-12-11

The complete browser regression passed **10/10** Playwright tests on fresh PostgreSQL and Redis. The new analytics journey uses a real authorized refresh request, durable PostgreSQL job, BullMQ dispatcher and worker, authenticated FastAPI metrics route, and production frontend. Its FastAPI test wrapper injects exactly one synthetic HTTP 503, then forwards the retry to the actual calculation route; it does not substitute a mocked metric response. The runner creates the internal bearer credential in process memory, starts the FastAPI wrapper, analytics dispatcher and worker, and tears them down with the rest of the disposable stack. The scheduler itself is independently covered in real-store tests; this browser journey exercises the authorized refresh entry point.

The deterministic project contains four current tasks: two `TODO` and two `DONE`, one overdue incomplete task, two unassigned open tasks (one overdue), one valid first-in-progress/completion pair, one completed task without cycle history, and one on-time plus one late completion. PostgreSQL records the durable job as completed on attempt two after the injected 503. The UI renders 50.0% completion, status counts, one overdue incomplete task, the unassigned workload, cycle-time sample size one, delivery counts, snapshot date and computation freshness. A repeated refresh returns the same completed job identity without another row. The granted manager reads the result; revoking the manager's project grant makes the same request return 404, and a foreign-tenant owner also receives 404.

The test fixtures clear only disposable Redis login and SSE handshake rate-limit counters before each browser journey. This keeps independent synthetic journeys from spending one another's admission budgets while preserving the API's actual rate limiting within each journey; no application configuration is relaxed.

Recorded analytics regression: Prisma schema validation and client generation passed; API unit tests **100/100**; serial PostgreSQL/Redis integration **236/236 across 20 files**; API typecheck, lint and production build passed; FastAPI **28/28**, Ruff check and format check passed; frontend **70/70**, typecheck, lint and production build passed; browser TypeScript check passed; the complete browser suite passed **10/10**. Normal Compose configuration validated without an analytics credential and omitted analytics services; the analytics profile validated with a generated secret. A disposable Linux Compose run started the analytics scheduler, dispatcher and worker, then stopped all three within the configured 15-second grace period; each emitted its `*_STOPPED` marker with no shutdown-deadline or cleanup-failure marker. Its project-scoped containers and volumes and temporary empty env file were removed. The full command list is recorded in the [Analytics verification commands](#analytics-verification-commands).

#### Analytics verification commands

| Area | Command or procedure | Result |
| --- | --- | --- |
| Prisma | `npm.cmd run db:validate --workspace=@worksphere/api`; `npm.cmd run db:generate --workspace=@worksphere/api` | Valid; client generated |
| API unit | `npm.cmd run test:api` | 100 passed |
| PostgreSQL/Redis | `node tests/e2e/run.mjs --integration` | 236 passed, serial, 20 files |
| API checks | `npm.cmd run typecheck:api`; `npm.cmd run lint:api`; `npm.cmd run build:api` | All passed |
| FastAPI | `.\.venv\Scripts\python.exe -m pytest`; `.\.venv\Scripts\python.exe -m ruff check .`; `.\.venv\Scripts\python.exe -m ruff format --check .` from `services/analytics` | 28 passed; both Ruff checks passed |
| Frontend | `npm.cmd run test:web`; `npm.cmd run typecheck:web`; `npm.cmd run lint:web`; `npm.cmd run build:web` | 70 passed; all checks passed |
| Browser | `node node_modules/typescript/bin/tsc --project tests/e2e/tsconfig.json`; `node tests/e2e/run.mjs` | Typecheck passed; 10/10 journeys passed |
| Compose | Default `config --quiet`; `--profile analytics config --quiet` using an empty env file and synthetic process variables | Both passed; no analytics service in default profile; no secret required while disabled |
| Runtime stop | Disposable analytics-profile Compose stack with synthetic internal credential | Scheduler, dispatcher and worker emitted clean stop markers within 15 seconds; containers and volumes removed |
| Worktree | `git diff --check` | Passed |

The reminder journey uses the real scheduler implementation with a controlled clock. A synthetic assigned task produces one durable due-today occurrence, event and target. The running dispatcher and notification worker deliver it to an already open recipient inbox through SSE without a page reload. The browser checks label, unread count, task navigation, read and dismissal; database assertions confirm event completion, one notification, preserved timestamps, and no activity or task-version change. A second scheduler tick creates nothing. Both reminder kinds are covered across the PostgreSQL integration suite. The separate `node tests/e2e/run.mjs --scheduler-smoke` mode starts the opt-in scheduler on disposable stores and verifies bounded process exit; the real PostgreSQL integration suite verifies prompt scheduler-loop abort.

The additional journeys revoke a synthetic recipient's project grant through the owner API and observe the open task, editor controls and inbox clear without reloading; the backend denies later task access while retaining the notification row. Another journey disconnects the viewer during a committed task edit, reconnects and observes the authorized task refetch; it then blocks the stream and advances the browser clock 60 seconds to verify periodic refetch independently of a replacement hint. The two-editor journey observes a live newer-version notice while preserving the dirty draft and version-one baseline, receives HTTP 409 on stale save, then explicitly reconciles to version three. A separate clean task view refreshes to version two and shows the corresponding activity. Organization membership revocation was added in the later workflow regression. This checkpoint did not cover hosted CI or long-running reliability.

### Initial workspace regression — 2026-12-09

Final local browser run: **5/5 passed**, installed headless Edge, production Next.js build. Each run used fresh stores, and cleanup succeeded.

| Journey | Observed assertions |
| --- | --- |
| Two independent editors | Owner A and granted manager B both edit version 1. A changes title/priority: PATCH 200, v2. B changes title/description: PATCH 409, `CONFLICT`. Complete seven-field local draft survives; original/draft/latest title and saved priority are checked. Applying A's title and B's description sends zero PATCH requests. Explicit save sends expectedVersion 2: PATCH 200, v3. Reloaded contexts agree on title, description, priority and version. Timeline displays accepted v3. |
| Database integrity | Checks after A's save and after rejection both show v2 and exactly one update activity/outbox pair. Final task is v3 with combined fields, exactly two `task.updated` activities (v2/v3), and exactly one matching outbox row per activity. Creation v1 and its outbox are counted separately. Stored deltas match both accepted updates. |
| Authentication | Anonymous direct protected link redirects; invalid login returns 401; valid login, reload restoration, refresh 204, logout and subsequent protected denial pass. Refresh is triggered by clearing only the access cookie while retaining the real refresh cookie; natural 15-minute expiry was not waited out. |
| Authorization | Owner and explicitly granted manager edit; assigned member has status-only controls and a successful status save, with title PATCH denied 403. Auditor sees history without edit controls and receives 403 on PATCH. Platform admin without tenant membership sees no task and PATCH returns 404. Cross-tenant task direct link and GET deny access without showing foreign task data. |
| Workflow and layout | Organization switching, granted project navigation, owner project/milestone/task creation, task detail, activity rendering and editing pass. Desktop 1280px and mobile 390px have no horizontal document overflow in detail/edit states. Tab from Title focuses Description. This is a focused keyboard check, not a complete accessibility audit. |

During implementation, the initial browser runs failed on test assumptions (populated textarea label matching, status-only editor fields, homepage headings) and exposed real navigation defects. Workspace project cards lacked links, sidebar anchors could not reach organization/project routes, and task list/create/back paths were relative. These paths are now absolute protected workspace links, covered by the browser journeys. An initial Redis port fell inside Windows' reserved range and was replaced by 55381. A failed container start exposed a cleanup gap; creation is now tracked before startup. Early API activity tests lacked the access cookie; the authenticated test requests were corrected. These failures were not recorded as passes.

Final other checks: frontend **56 tests**, API **67 unit tests**, PostgreSQL/Redis **108 integration tests**; frontend lint, typecheck, production build; API lint/typecheck; E2E TypeScript check and runner syntax; npm audit (zero vulnerabilities); actionlint 1.7.7 and `git diff --check` passed. These totals describe the original workspace verification.

Executed commands (root directory, PowerShell):

```powershell
npm.cmd run test:web
npm.cmd run lint:web
npm.cmd run typecheck:web
npm.cmd run build:web
npm.cmd run test:api
npm.cmd run lint:api
npm.cmd run typecheck:api
node tests/e2e/run.mjs --integration
npm.cmd run test:e2e
node node_modules/typescript/bin/tsc --project tests/e2e/tsconfig.json
node --check tests/e2e/run.mjs
npm.cmd audit --audit-level=low
docker run --rm --mount "type=bind,source=$($PWD.Path),target=/repo,readonly" -w /repo rhysd/actionlint:1.7.7 -color .github/workflows/ci.yml
git diff --check
```

The dependency audit passed on a rerun after the initial network restriction. This checkpoint preceded the worker and live notification journeys.

## Task comment browser checkpoint

The focused comment journey uses independent writer, owner and auditor sessions on fresh disposable PostgreSQL and Redis. It verifies creation, editing, realtime reconciliation, author deletion with placeholders, owner moderation, auditor read-only presentation and no document overflow at 390 px. The existing two-editor task conflict journey runs alongside it to check task draft independence. Comment pagination and stale-version review also have focused component coverage.

A separate comment notification journey creates an isolated synthetic recipient and task. It observes the committed event and two intended notifications, verifies that the comment author has no target, and waits for the recipient's open inbox to reconcile through SSE. It checks the generic label, absence of body content, task navigation, read and dismissal, and no second notification after edit and deletion. The published notification can remain as generic history after deletion. The existing task conflict journey is retained.


## Integrated concurrency acceptance

`tests/e2e/workflow.spec.ts` contains the combined concurrency journey. Run it with
`node tests/e2e/run.mjs --e2e-file=workflow.spec.ts --e2e-name="combined concurrency"`
after building the web application. The runner owns disposable PostgreSQL/Redis,
applies all seven migrations, starts the production frontend, API, dispatcher and
notification worker, and cleans them up. Run runner invocations sequentially;
even integration mode reserves the application ports.

Two independent editor sessions hold version 1 and distinct drafts. An enabled
TODO-to-DONE assignee rule makes the winning status edit observable in the durable
inbox. The test verifies HTTP 200/version 2, actual stale HTTP 409, unchanged
persisted task/activity/outbox counts after rejection, one notification for the
accepted event, and unchanged notification identity after supported completed-job
redelivery. An auditor observes accepted activity through authoritative reads.
The losing draft survives realtime invalidation and conflict review. Applying
review choices sends no mutation; deliberate resubmission creates version 3 and
its own activity/outbox evidence, separate from the original race.

SSE supplies reconciliation hints; PostgreSQL and authenticated refetch remain
authoritative. This journey does not establish uninterrupted realtime delivery,
crash recovery at every boundary, natural session expiry, or production capacity.
Existing transaction rollback and worker failure suites remain complementary.
