# Reviewed image release and rollback

The [quality workflow](../../.github/workflows/ci.yml) runs frontend, API, Python and
browser checks. The [container workflow](../../.github/workflows/containers.yml)
checks production builds and locked npm/Python dependencies. The separately dispatched
[release workflow](../../.github/workflows/release.yml) builds four images from one
reviewed commit on `main`, publishes commit-tagged images to GHCR, scans each image,
requires a security review before staging, and optionally continues through a
production environment approval. It has not been executed as part of this document.

## Required GitHub and host setup

1. Protect `main` and require successful quality and container checks, code review,
   and restricted workflow edits. Configure the `release-security` environment with
   required security reviewers. Configure `staging` and `production` environments
   separately; `production` must require an authorized human reviewer. Without those
   settings, a declared environment alone is not an approval gate.
2. Allow the workflow's `GITHUB_TOKEN` to publish GHCR packages. Restrict package
   writes and make commit tags immutable in registry settings where supported. The
   workflow refuses a visible existing tag, but the registry must enforce tag
   immutability against other writers. Keep packages private unless release access
   has been explicitly approved.
3. Set environment-scoped `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, and
   `DEPLOY_KNOWN_HOSTS` for staging and production. Use a dedicated SSH identity and
   an independently verified host key. Configure a read-only GHCR credential on
   each host; never copy the workflow's publish token there.
4. Keep an operator-managed checkout at `/srv/worksphere` on each host, with
   `compose.production.yaml` and the reviewed revision checked out. Configure the
   protected `.env.staging` or `.env.production` with all required Compose settings,
   including `IMAGE_REGISTRY=ghcr.io/<owner>/<repository>/` in lowercase. The release
   script checks the host checkout SHA for deployments. Provision staging stores and
   credentials separately; this workflow does not create infrastructure.
5. Choose a backup retention, destination, recovery objective and restore test.
   Verify a recoverable backup before approving a production deployment that may run
   migrations. Enter a non-secret backup reference in the workflow form. The workflow
   validates its shape; the reviewer must verify the underlying backup and compatibility.

The scan step uses a pinned Trivy action and downloads its vulnerability database on
the GitHub runner. Allow roughly 100–200 MiB of compressed database transfer and
at least 1–2 GiB of temporary disk space; actual size changes (one
[measured example](https://blog.nissaar.com/thin-clients-fat-databases/) reported
about 104 MiB compressed and 1.2 GiB unpacked). It saves unsuppressed
critical/high JSON reports for seven days. The scan does not automatically fail on
the known residual findings. The `release-security` reviewer must compare all four
reports with the private residual inventory and current applicability. Reject new
applicable or unmitigated findings; do not approve solely because the job completed.
The earlier conditional residual-risk decision applies only while its assumptions
and mitigations still hold. No scanner database is downloaded by reading this guide.

## Deployment

Dispatch **Reviewed release** on `main` with `operation=deploy`, the full 40-character
commit SHA, the actual integration-worker setting, and whether to continue to
production. Publishing and scanning occur first; staging then pulls the four images,
runs committed migrations with the separate migrator identity, and recreates app and
worker containers. Review staging health, browser journeys and provider behavior
before approving production. The release script writes a separate, non-secret
`.release-staging` or `.release-production` tag file only after the application
containers report healthy. Include that file after the protected environment file
in later manual Compose commands:

```sh
docker compose --env-file .env.production --env-file .release-production -p worksphere-production -f compose.production.yaml ps
```

Capture the image digest and workflow run ID, commit SHA, migrations, staging
observations, backup reference, production approval and health result in private
release evidence. A healthy container does not prove email delivery, signed callback
processing or private attachment operations.

## Application rollback

Record the last healthy published commit SHA before deployment. If the new release
fails, diagnose the cause and confirm the previous application binaries still work
with the applied schema. Dispatch **Reviewed release** with `operation=rollback` and
that previous SHA. The workflow rehearses the rollback in staging, then requires
production environment approval. The host script pulls the previous images and
recreates application containers **without reversing database migrations**. It
does not restore deleted data or roll back external provider changes. If schema
compatibility is uncertain, stop and use the reviewed restore plan instead of
running an incompatible older application. Verify readiness, sign-in, a scoped read,
worker progress and the original failure after rollback.

The host script prints Compose status but does not configure monitoring, alert
delivery, backup storage, SSH or registry policy. These are external release gates.
