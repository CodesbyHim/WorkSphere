# Reviewed image release and rollback

The [quality workflow](../../.github/workflows/ci.yml) runs frontend, API, Python and
browser checks. The [container workflow](../../.github/workflows/containers.yml)
checks production builds and locked npm/Python dependencies. The separately dispatched
[release workflow](../../.github/workflows/release.yml) builds four images from one
reviewed commit on `main`, publishes commit-tagged images to GHCR, scans each digest,
requires a security review before staging, and optionally continues through a
production environment approval. A `verified-release` artifact holds `release.json`,
the four image references and four raw scan reports. Staging and production consume
that same bundle and use digest references, rather than resolving tags again.
Local/mock verification does not establish hosted release success.

The manual Azure demo rollout uses targeted service recreation and supports reviewed host-local patched images. Keep the workflow's four-image digest bundle and verified history for workflow deployments. The workflow leaves the running data stores in place. The manual runbook covers optional `POSTGRES_IMAGE` and `REDIS_IMAGE` overrides, the data image recipes and the operator's rollback record. [Manual Azure rollout](production-deployment.md#manual-demo-activation-on-azure)

## Required GitHub and host setup

1. Protect `main` and require Express, Frontend, Python and Chromium core workflow, code review,
   and restricted workflow edits. Configure the `release-security` environment with
   required security reviewers. Configure `staging` and `production` environments
   separately; `production` must require an authorized human reviewer. Without those
   settings, a declared environment alone is not an approval gate. Restrict deployment
   branches to `main`, prevent self-review and administrator bypass where available,
   and keep approval permissions separate from package writers. Verify these settings
   before dispatch; this change does not configure GitHub settings. The release token
   requires `actions: read` for CI and previous artifact evidence.
2. Allow the workflow's `GITHUB_TOKEN` to publish GHCR packages. Restrict package
   writes and make commit tags immutable in registry settings where supported. The
   workflow reuses visible existing tags without rebuilding/replacing them. Only an
   authenticated registry 404 allows publication; authorization errors/outages fail
   closed. It rechecks after building, but cannot atomically exclude independent
   writers. Registry policy or exclusive package-write access must prevent that race. Keep packages private unless release access
   has been explicitly approved.
3. Set environment-scoped `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, and
   `DEPLOY_KNOWN_HOSTS` for staging and production. Use a dedicated SSH identity and
   an independently verified host key. Configure a read-only GHCR credential on
   each host; never copy the workflow's publish token there.
4. Keep an operator-managed checkout at `/srv/worksphere` on each host, with
   `compose.production.yaml` and the reviewed revision checked out. Configure the
   protected `.env.staging`, `.env.production` or `.env.production-fresh` with all required Compose settings,
   including `IMAGE_REGISTRY=ghcr.io/codesbyhim/worksphere/` in lowercase. The release
   script requires that exact SHA for both deployment and rollback, clean tracked
   `infra/` and Compose files, no extra untracked `infra/` files, and main ancestry in
   the host's fetched `origin/main`. Before approval, fetch main and check out the target
   revision on each host. Keep `.release-*` history files across checkout changes.
   The target must include this bundle protocol; historical tag-only releases are
   not eligible rollback targets. Provision staging stores and
   credentials separately; this workflow does not create infrastructure. For an
   isolated first production install, select its dedicated project as described below.
5. Choose a backup retention, destination, recovery objective and restore test.
   Verify a recoverable backup before approving a production deployment that may run
   migrations. Enter a non-secret backup reference in the workflow form. The workflow
   validates its shape for both production operations; the reviewer must verify the
   underlying backup and compatibility. A reference is not restore evidence. Restore
   into a separate database and verify a known record and required private files;
   preserve the [backup and restore procedure](backup-restore.md).

The scan step uses a pinned Trivy action and downloads its vulnerability database on
the GitHub runner. Allow roughly 100–200 MiB of compressed database transfer and
at least 1–2 GiB of temporary disk space; actual size changes (one
[measured example](https://blog.nissaar.com/thin-clients-fat-databases/) reported
about 104 MiB compressed and 1.2 GiB unpacked). It saves unsuppressed
JSON vulnerability reports at all severities for 90 days, including unfixed findings.
The scan does not automatically fail on
the known residual findings. The `release-security` reviewer must compare all four
reports with the private residual inventory and current applicability. Reject new
applicable or unmitigated findings; do not approve solely because the job completed.
The earlier conditional residual-risk decision applies only while its assumptions
and mitigations still hold. No scanner database is downloaded by reading this guide.

## Select the Compose project

Staging uses `worksphere-staging` and `.env.staging`. Production defaults to
`worksphere-production` and `.env.production` on an existing host with no fresh
production files. To select an isolated production installation, the deployment
operator creates `.release-production.project` in `/srv/worksphere` before
dispatch. Write the exact project name followed by one LF newline. The selector
must be a regular file owned by the user running the release with mode `0400` or
`0600`, and should be kept in the operator-managed checkout with the protected
environment files.

```sh
cd /srv/worksphere
umask 077
printf '%s\n' worksphere-production-fresh > .release-production.project
```

For that project, prepare a separate protected `.env.production-fresh`, a fresh
database, and independent project-owned storage. Choose unused loopback ports
and the approved HTTPS origin. Start only its PostgreSQL and Redis stores using
`-p worksphere-production-fresh`, the selected env file, and the reviewed Compose
file. Verify the containers mount `worksphere-production-fresh_postgres_data`
and `worksphere-production-fresh_redis_data` before preparing the database. The
release host verifies the live mounts and Compose ownership labels before health
checks, pulls, migrations, or application changes. It expects standard local
Compose volumes without custom driver options. Both deploy and rollback enforce
this check.

An invalid selector, a missing fresh env file, or an absent selector alongside
fresh configuration or release history stops the release. To explicitly select
the legacy project where both installations exist, write `worksphere-production`
in the selector after reviewing that target. Staging keeps its own project even
when the production selector exists. Use a genuine recovery reference for the
selected production database and its private files. For a fresh installation,
verify recovery from a backup of its synthetic baseline.

## Deployment

The selected full SHA must belong to main and the latest main-push run of `ci.yml`
for that exact SHA must have succeeded, including all four required jobs in its
latest attempt. Missing, skipped, failed or still-running evidence blocks progress.

Dispatch **Reviewed release** on `main` with `operation=deploy`, the full SHA,
`schema_compatible=true` after reviewing migration compatibility, the actual
integration-worker setting, and whether to continue to production. Migrations must
support the still-running application while they execute; use compatible additive
changes and defer removal until older binaries are no longer rollback candidates.

A fresh dispatch can resume a partial publication: reuse already published images,
build only missing images, scan all four again and assemble a complete bundle. A
failed scan/publication cannot reach security approval or staging. Published images
carry a revision label that must match the selected SHA, including reused images;
unlabelled historical images fail closed and must not be replaced. There is no
image deletion or retagging recovery procedure. Retain the complete original
successful bundle outside short-lived runner storage; expired/deleted evidence
blocks workflow rollback. Do not substitute an arbitrary digest or missing report.

Host prerequisites: Bash, Python 3, Git, GNU core utilities (`flock`, `base64`), Docker
with Compose v2 supporting `--wait-timeout`, a running dedicated PostgreSQL/Redis
project, read-only GHCR login, protected environment configuration, and reviewed
runtime grants. The migration URL must target the bundled `postgres:5432`, the
same database as Postgres, and the `worksphere_migrator` identity. URL query options
are deliberately rejected for this single-host configuration. `config --quiet`
validates without exposing resolved credentials. A host lock prevents overlapping
manual/workflow operations.

After pulling the four digests, deploy runs migrations and verifies actual runtime
ACLs with the target API image before recreating applications. The gate checks
ordinary application grants, append-only audit/activity, restricted deletes and
absence of elevated/migrator/DDL/ownership/migration-ledger privileges. New tables
need reviewed grants; apply `infra/runtime-role.sql` as documented in the deployment
guide and retry if this gate fails. Rollback skips migrations and still checks ACLs.

`integrations_enabled` overrides the protected file's integration toggle. False
stops existing email, webhook and attachment workers before core recreation; it
preserves containers, jobs and persistent volumes. True starts/recreates all three
with the selected digest. The API receives the same effective setting.

Readiness waits are bounded at 180 seconds for each Compose start. The functional
smoke gate requires `/login` to return 200 and an anonymous frontend-proxied
`/api/v1/auth/me` request to return JSON 401, each with a five-second deadline.
Only after these checks pass does the script update `.release-staging`,
`.release-production` or `.release-production-fresh` (digest environment overrides)
and its `.json` manifest. Fresh production records include their Compose project
and use independent history. The reviewed registry artifact keeps its original
format.
The `.previous.json` manifest retains the previous distinct healthy release;
redeploying the same images does not displace that rollback identity.

Include the release overrides in later manual Compose commands:

```sh
docker compose --env-file .env.production --env-file .release-production -p worksphere-production -f compose.production.yaml ps
docker compose --env-file .env.production-fresh --env-file .release-production-fresh -p worksphere-production-fresh -f compose.production.yaml ps
```

A failure reports its phase and preserves the last successful release state.
Migrations and some containers may already have changed: those files describe
last verified success, not a claim that the live stack is unchanged. Diagnose
before retrying; there is no automatic rollback or reverse migration. Host state
files use atomic rename individually, not a database transaction; retain a copy of
the last verified bundle for recovery from disk/write failure during recording.

Capture workflow run, CI run, manifest, migration outcome, backup/restore reference,
approvals and staging/production observations in private evidence. Automated smoke
checks do not prove authenticated tenant journeys, queue progress, real HTTPS
cookies, email delivery, signed callbacks or private attachment operations. Verify
those in staging before approving production, then check production explicitly.

## Application rollback

Record the last healthy published commit SHA before deployment. If the new release
fails, diagnose the cause and confirm the previous application binaries still work
with the applied schema. Dispatch **Reviewed release** with `operation=rollback` and
that previous SHA, `rollback_run_id` pointing to its original successful deployment
run, and `schema_compatible=true` only after the compatibility review. The bundle
must match either the host's `.previous.json` (after a successful newer deployment)
or its last healthy `.json` (after a partial failed deployment). Each host enforces
its own selected project history; if staging and production histories differ, stop and reconcile them
before dispatching the joint rollback. A historical commit/tag alone is insufficient. The workflow rehearses the rollback in staging, then requires
production environment approval. The host script pulls the previous images and
recreates application containers **without reversing database migrations**. It uses
the target revision's Compose configuration; operators must restore that checkout
on both hosts before dispatch. A rollback of the fresh project requires a target
revision that supports the fresh project selector and its bound history. An ingress
fallback to a preserved legacy installation uses the unchanged legacy deployment and
stores under a separate operator procedure. The original successful security/staging evidence
and all four reports must exist, and the current security approval gate still applies. It
does not restore deleted data or roll back external provider changes. If schema
compatibility is uncertain, stop and use the reviewed restore plan instead of
running an incompatible older application. Verify readiness, sign-in, a scoped read,
worker progress and the original failure after rollback.

The host script prints Compose status but does not configure monitoring, alert
delivery, backup storage, SSH or registry policy. These are external release gates.
