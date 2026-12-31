# Production deployment and operations

The Azure deployment uses this standalone Compose configuration. Verify each release
against the running environment before treating a local build or health check as
production evidence.
Use `compose.yaml` unchanged for local development. Use `compose.production.yaml`
**alone** for staging and production. Do not combine the two Compose files.

The current Azure baseline is the WorkSphere core deployment. Use the [manual demo activation](#manual-demo-activation-on-azure) for the next release and verify each enabled integration through the live HTTPS origin.

## Resources and isolation

Initial sizing estimates for a small team (not measured capacity):

| Service | Initial RAM estimate | Storage / access |
| --- | --- | --- |
| Next.js | 256?512 MiB | Stateless; host loopback 3000 |
| Express | 256?512 MiB | Stateless; host loopback 4000 for signed webhooks only |
| FastAPI | 128?256 MiB | Stateless; private 8000 |
| Nine workers/schedulers | 50?150 MiB each | Shared API image; distinct processes; three integration workers optional until providers configured |
| PostgreSQL 17 | 512 MiB?1 GiB | Persistent SSD volume; private 5432 |
| Redis 7 | Up to 768 MiB container | Persistent AOF volume; private 6379; 512 MiB dataset limit, noeviction |
| Host TLS proxy | 32?128 MiB | Certificate files; public TCP 80/443 |

A single Linux VM with **2?4 vCPU, 8 GiB RAM and 40?80 GiB SSD** is a reasonable
low-cost starting architecture for all processes. Build images in CI to avoid build
RAM pressure on the host. This has a single-host failure domain; it is not HA.
Choose region, support, backup storage and measured workload before buying. Budget
separately for off-host backups, disk growth, bandwidth, domain and any provider plans.
A managed PostgreSQL service reduces maintenance but requires private connectivity;
the current pg configuration does not explicitly configure TLS for public managed
connections. Do not expose it to an Internet database endpoint as-is.

Prefer a separate staging VM; otherwise use separate Compose project names,
`.env.staging`/`.env.production`, loopback ports, databases, volumes, domains,
JWT/encryption/internal secrets, Resend credentials/webhook destinations and S3
projects and credentials. Never share production data or sessions with staging.
All configuration variables are enumerated in `.env.production.example` and
`compose.production.yaml`; the template contains names and empty secret values only.

## Prepare a release

1. Copy `.env.production.example` into an ignored environment file or inject equivalent
   values from the host secret store. Restrict file ACLs to the deployment operator.
   Generate independent random passwords, a base64url JWT secret of at least 32 bytes,
   and an analytics internal secret of at least 32 characters. Set an immutable
   `IMAGE_TAG`, dedicated `POSTGRES_DB`, and exact HTTPS `AUTH_TRUSTED_ORIGIN` without
   a trailing slash. The production parser rejects HTTP origins and development providers.
2. Set `MIGRATION_DATABASE_URL` to the separate migrator account, for example
   `postgresql://worksphere_migrator:<URL-encoded-password>@postgres:5432/<database>`.
   The bundled Postgres entrypoint creates this cluster administrator on first boot.
   Keep it out of API/worker environments and restrict its use to operators.
3. Always specify the file, project, and environment explicitly. Examples below use
   `worksphere-production`; use `worksphere-staging` with its own file for staging.
   `docker compose ... config --quiet` validates without printing secrets. Never attach
   expanded Compose configuration or full container inspect output to evidence.

```sh
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml config --quiet
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml --profile tools build web api analytics migrate
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml up -d --no-build postgres redis
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml --profile tools run --rm migrate
```

4. Provision the runtime role **after migrations**. Supply `POSTGRES_RUNTIME_PASSWORD`
   from the same protected environment through the operator shell (without echoing).
   The script uses the existing explicit application grants, permits no schema creation,
   and grants no superuser, migration or recovery-operator membership. For a later
   migration adding tables, review/update grants before deploying the new application.
   The reviewed release script checks actual runtime privileges after migrations and
   stops before application recreation if required grants are missing or excessive.
   It does not automatically grant new privileges. See the
   [release procedure](release-pipeline.md) for digest bundles and recovery.

```sh
# POSTGRES_RUNTIME_PASSWORD must already be exported securely in this shell.
# -T avoids terminal echo; SQL and password are never command-line arguments.
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml exec -T -e POSTGRES_RUNTIME_PASSWORD postgres psql -U worksphere_migrator -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 < infra/runtime-role.sql
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml up -d --no-build --wait
```

`POSTGRES_DB` in the shell command must match the protected environment file. No
application startup command runs migrations or seeds. Do not run development migration
or fixture commands against production. Existing migrations remain immutable.
For a synthetic demonstration workspace, use the separate
[production provisioning command](production-provisioning.md) after installing runtime grants.
The migration image includes development tooling intentionally; application images
contain production dependencies only, with npm/Yarn and global Python installer
tooling removed. API shutdown closes active SSE responses before draining HTTP. Runtime SQL grants are idempotent; rotate the
runtime password with coordinated connection restarts. Set DB/Redis disk and memory
alerts before traffic. Redis AOF everysec can lose approximately one second on host
failure; PostgreSQL durable jobs and reconciliation remain authoritative.

## TLS and proxy contract

Adapt `infra/nginx.conf.example` on the host after choosing a domain. Replace its
reserved domain, upstream ports and certificate paths, test `nginx -t`, obtain a valid
certificate and automate renewal. Open only TCP 80/443 publicly; restrict SSH to
operators. Docker publishes web/API only on loopback; Postgres/Redis/FastAPI publish
no ports. `frontend` and `infrastructure` are internal Docker networks. Web also joins an edge bridge so the host proxy can reach its loopback-published
port. API, email-worker and attachment-worker join an egress bridge for provider calls.

The public origin goes through Next.js, which forwards same-origin cookies and CSRF
headers to Express. Production auth cookies already use Secure, HttpOnly (except CSRF),
and SameSite=Lax. Preserve the canonical Host and overwrite forwarded protocol/host
at the trusted TLS proxy. Express does not trust arbitrary forwarded client addresses;
its transport-peer rate budget remains deliberate. Keep these internal ports private.
Verify login/refresh/logout through **real HTTPS** before release; loopback HTTP cannot
prove browser Secure cookie behavior.

SSE uses HTTP/1.1, no proxy buffering/cache, 75-second inactivity timeouts and the
existing 25-second heartbeat. Keep application SSE connection/revalidation caps.
Attachment requests stream with no proxy request buffering, a 10 MiB proxy cap and
60-second application upload deadline (proxy timeout 75 seconds). The application
still enforces its own streamed byte limit. The only direct API route exposed by
the proxy is `/api/v1/webhooks/resend`, preserving the raw signed body; Express
retains its tighter 32 KiB webhook limit and signature/deduplication checks.
Do not log query strings, cookies, invitation tokens or provider payloads.

## Manual demo activation on Azure

Use the existing HTTPS origin and the `worksphere-production-fresh` Compose project. Schedule a single rollout window and check for overlapping workflow or manual releases. Keep the previous projects stopped and preserve their volumes.

1. **Record the running baseline.** Confirm the 11 core services, the 14 applied migrations and runtime grants. Record actual image IDs, locally available rollback references, the protected environment and Compose/overlay revision. Verify a recoverable backup and the project labels and mounts for `worksphere-production-fresh_postgres_data` at `/var/lib/postgresql/data` and `worksphere-production-fresh_redis_data` at `/data`. Preserve stable JWT, database and Redis configuration. Use the [backup and restore runbook](backup-restore.md).
2. **Prepare reviewed images.** Build and scan the new API, web and migrator from the same reviewed revision. Use the new API reference for the API and every worker. The migrator is a tool for future use, and this update adds no migrations. Keep the existing analytics image. Keep the Azure PostgreSQL and Redis containers running if their actual patched images pass evidence review. The reported tags are `worksphere-postgres:17.12-patched-v3` and `worksphere-redis:7.4.12-patched-20261231`. Match each tag to the running image ID. Use the patched data images described below for repeatable fresh installs or separately approved replacements.
3. **Configure Resend in the protected environment.** Reuse the Azure `RESEND_API_KEY` and the signature secret for the actual callback endpoint in `RESEND_WEBHOOK_SIGNING_SECRET`. Set `EMAIL_PROVIDER=resend`, `EMAIL_FROM=onboarding@resend.dev`, `INVITATION_VERIFICATION_MODE=email` and `RESEND_TEST_SENDER_RECIPIENT` to the Resend account's registered mailbox. Set `REGISTRATION_ALLOWED_RECIPIENTS` to that mailbox for the demo. Leave `TRUST_INVITATION_MAILBOX_PROOF=false` unless separately approved. Verify the configured mailbox with the operator and confirm proof links will not be rewritten or tracked. The testing sender delivers only to the account mailbox. Invitations to other recipients are unavailable. [Resend testing sender behavior](https://resend.com/docs/guides/neon-integration)
4. **Set independent versioned keys.** Generate three different 32-byte random values encoded as unpadded base64url. Run the following on a trusted operator host into a fresh protected file, then transfer the resulting assignments into the protected deployment environment. Keep any existing live key versions for pending work and use the documented rotation procedure if keys already exist.

   ```sh
   umask 077
   keyfile=$(mktemp)
   node -e '
     const {randomBytes} = require("node:crypto");
     const key = () => randomBytes(32).toString("base64url");
     const keyset = () => ({currentVersion: "v1", versions: {v1: key()}});
     console.log("INVITATION_TOKEN_ENCRYPTION_KEY_VERSION=v1");
     console.log("INVITATION_TOKEN_ENCRYPTION_KEYS=" + JSON.stringify({v1: key()}));
     console.log("IDENTITY_EMAIL_KEYS=" + JSON.stringify({fingerprints: keyset(), encryption: keyset()}));
   ' > "$keyfile"
   ```

   Use the file through a protected editor or secret store, then remove the temporary file after transfer. Keep keys and mailbox configuration out of shell history, deployment output and screenshots. [Key rotation and pending work](../architecture/identity-email.md#local-verification-and-rollout)
5. **Configure private storage.** Prefer an existing Supabase project dedicated to WorkSphere storage. If the existing project has unrelated data, create a dedicated Free Plan project if a free slot is available, create a private bucket, and generate that project's S3 credentials. A private bucket protects unauthenticated access. Project S3 access keys bypass RLS and can access all buckets in that project, so use a separate project for any staging or unrelated data. The current adapter uses server-side static S3 keys. Configure `OBJECT_STORAGE_PROVIDER=supabase`, `OBJECT_STORAGE_ENDPOINT` (HTTPS S3 API endpoint), `OBJECT_STORAGE_REGION`, `OBJECT_STORAGE_BUCKET`, `OBJECT_STORAGE_ACCESS_KEY_ID` and `OBJECT_STORAGE_SECRET_ACCESS_KEY` from that same project. Check upload quota, browser access to the signed-download hostname and private-bucket behavior. If credentials are shared with unrelated assets and a dedicated project is unavailable, defer attachment activation. [S3 credential scope](https://supabase.com/docs/guides/storage/s3/authentication) | [Supabase plan limits](https://supabase.com/docs/guides/platform/billing-faq)
6. **Confirm ingress and set feature gates.** Keep `AUTH_TRUSTED_ORIGIN=https://worksphere.eastasia.cloudapp.azure.com` without a trailing slash. Compose derives `FRONTEND_ORIGIN`. Verify Nginx already forwards `POST /api/v1/webhooks/resend` at that HTTPS origin with the raw body and signed headers. Subscribe to `email.delivered` and `email.bounced` and validate the exact route and secret. Keep per-client limits on the identity and organization creation routes at the trusted edge. Set `IDENTITY_EMAIL_ENABLED=true`, `REGISTRATION_ENABLED=true`, `ACCOUNT_EMAIL_VERIFICATION_ENABLED=true` and `PASSWORD_RECOVERY_ENABLED=true` after rehearsing each flow. With both providers ready, set `INTEGRATIONS_ENABLED=true`. The web container receives runtime gates plus derived restriction booleans. It needs recreation to pick up environment changes.
7. **Recreate only the intended services.** Use the new standalone Compose file, protected project settings, and final reviewed image references. Set `API_IMAGE`, `WEB_IMAGE`, `MIGRATE_IMAGE`, `ANALYTICS_IMAGE`, `POSTGRES_IMAGE` and `REDIS_IMAGE` to the intended references. Account for overrides from the prior release environment or historical overlay and verify resolved **image names only**. The old overlay overrides the API and several workers individually and omits the three optional workers. Use the shared API image setting instead of including that overlay. Default image tag interpolation still requires a valid `IMAGE_TAG`. Review runtime grants against the target API using the read-only verifier in the release workflow.

   ```sh
   compose=(docker compose --env-file .env.production-fresh -p worksphere-production-fresh -f compose.production.yaml)
   "${compose[@]}" --profile tools --profile integrations config --quiet
   "${compose[@]}" --profile tools --profile integrations config --images
   "${compose[@]}" ps
   "${compose[@]}" run --rm --no-deps -T --pull never --entrypoint node \
     -v "$PWD/infra/runtime-verify.cjs:/release-runtime-verify.cjs:ro" api /release-runtime-verify.cjs
   "${compose[@]}" --profile integrations up -d --no-deps --no-build --pull never --wait --wait-timeout 180 \
     dispatcher notification-worker reminder-scheduler analytics-scheduler analytics-dispatcher analytics-worker \
     email-worker webhook-worker attachment-worker
   "${compose[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 180 api web
   ```

   Pull reviewed registry digests or load reviewed artifacts before these commands. Host-local references must exist on Azure. If email is ready and storage must wait, keep `INTEGRATIONS_ENABLED=false` and `OBJECT_STORAGE_PROVIDER=disabled`, stop any already running attachment worker, and omit `attachment-worker` from the targeted startup. Email, signed callbacks and identity gates can run with their individually configured provider in manual Compose. The reviewed release workflow groups all three optional workers under one toggle.
8. **Verify through HTTPS before recording.** Check the [demo checklist](#demo-readiness-checklist). Store sanitized evidence and the exact image references privately.

### Demo readiness checklist

- [ ] Verify TLS, landing and login pages, session cookies, sign-out, and the provisioned owner, manager and member journeys. Check role and project boundaries.
- [ ] Confirm restricted registration and recovery copy, generic responses for ineligible recipients, approved-mailbox registration, proof expiry and single use. Check verification and recovery only on eligible fixtures. The single mailbox can represent only one identity at a time. Use separate staged scenarios for existing unverified accounts and new registration. Keep controlled recovery for privileged or synthetic demo accounts.
- [ ] Check an approved invitation, a rejected invitation to a synthetic non-allowed address, signed callback reconciliation and queue progress. If the approved mailbox already has an account, test signed-in invitation acceptance.
- [ ] Upload and download a synthetic file, confirm unauthorized access is denied and check storage cleanup. Confirm API/worker/analytics readiness and data volume names after rollout.
- [ ] Record the reviewed image identities, scan results and exceptions, HTTPS and provider checks, and rollback references before filming.

### Rollback

For an integration issue, disable the affected identity gates on API/web and recreate those containers. For queued work, keep compatible workers, keys and callbacks through the drain where safe. To stop submissions immediately, stop `email-worker` and keep the webhook worker configured while callbacks settle. If invitation issuance must also pause, temporarily block the invitation creation POST at ingress while leaving the signed callback route active. Pause attachments separately and retain the existing provider/bucket if files already exist. For application rollback, restore the prior protected environment and Compose configuration, restore the previously recorded image references, stop newly introduced optional workers as appropriate and recreate only the affected application services. Check binary compatibility with current schema and version 2 jobs first. Keep PostgreSQL, Redis, stored objects, credential changes and revocations. Verify HTTPS, role access, health and queue progress again. See [account lifecycle rollout](#account-lifecycle-rollout) and the separate [reviewed workflow rollback](release-pipeline.md#application-rollback).

## Account lifecycle rollout

1. Keep `REGISTRATION_ENABLED`, `ACCOUNT_EMAIL_VERIFICATION_ENABLED`,
   `PASSWORD_RECOVERY_ENABLED` and `TRUST_INVITATION_MAILBOX_PROOF` off for the
   initial application deployment. Run the additive migrations and apply the
   current `infra/runtime-role.sql` using the migration and role steps above.
   The release host verifies grants before restarting the application. For a
   release that introduces grants, coordinate the migration and grant steps with
   the operator before the release host reaches that check. Schedule the
   [90-day receipt cleanup](production-provisioning.md#organization-creation-receipts).
2. Deploy version 2-compatible dispatcher, email worker and webhook worker before
   enabling identity mail on the API. Use the deployment secret store for
   `IDENTITY_EMAIL_KEYS` and keep compatible encryption and fingerprint versions
   on the API and email worker. Rehearse key rotation and pending-proof retention.
   [Identity email keys, rotation and retention](../architecture/identity-email.md#local-verification-and-rollout)
3. In staging, verify the hosted sender domain and signed callback handling. Turn
   off click tracking and link rewriting for proof messages. Keep the API private
   behind the trusted ingress and enforce per-client rate limits there, including
   limits for account proof, password and organization creation requests. Verify the
   shared proxy-peer budget under expected load. Establish the
   [controlled recovery handoff](production-provisioning.md#controlled-account-recovery)
   for operator, platform and review-required accounts.
4. Enable `IDENTITY_EMAIL_ENABLED` with matching providers, sender, origin and
   keys. Confirm worker readiness and queue processing before enabling individual
   account gates. Set registration and recovery flags on both the API and web.
   Enable existing-account verification on the API after validating authenticated
   request and redemption. Treat trusted invitation proof as a separate approval
   for newly issued production invitations. Check [identity email flows](../architecture/identity-email.md).

Pause issuance by disabling the affected gates on the API and web. Keep compatible
workers, callbacks, keys and retention running while existing work drains. Deploy
a forward fix if a prior revision cannot process version 2 jobs, verify current
runtime grants or preserve credential-version and session checks. Rehearse any
binary rollback against the current schema and durable work in staging. Preserve
the current PostgreSQL credentials, credential versions, session revocations and
consumed-proof records throughout rollback. Never restore superseded account
password hashes or reopen used refresh tokens or proofs.

## Verification and operations gates

- Build all three application images plus migration tooling; inspect configured and
  actual runtime UIDs. Do not substitute old cached images for a current build result.
- Verify clean migrations on disposable data, runtime-role permissions, API `/ready`,
  analytics `/ready`, frontend proxy requests, auth success/invalid/origin rejection,
  SSE delivery, upload boundaries, job execution and scheduler-created work.
- Check PostgreSQL and Redis data across restarts; verify network publication and
  unauthorized Redis/analytics denial. Health checks for background processes probe
  DB/Redis dependencies; they do not prove queue progress. Alert on queue age, exhausted
  work and scheduler/worker operational logs as described in `observability.md`.
- `unless-stopped` recovers exited processes; Docker health status alone does not
  restart unhealthy processes. Configure external monitoring/recovery before release.
- Configure encrypted off-host PostgreSQL backups and storage backups; choose RPO/RTO
  and retention. Restore into a separate database and verify known records before launch.
  Volume persistence alone is not a backup. Back up Redis AOF only as secondary queue
  recovery; reconcile durable jobs after restore.
- Monitor disk, memory, CPU, health, dependency failures, queue age and certificate
  renewal. Application container logs rotate at 10 MiB x 3; configure host data-service
  log rotation and sanitized centralized retention separately.
- Run dependency and image CVE scans before release. Existing CI covers lint, types
  and tests. The container workflow builds images and checks non-root configuration.
  Registry publishing, staging deployment, production approval and rollback setup are
  described in the [release pipeline](release-pipeline.md); workflow execution and
  external settings require independent verification.
- Record immutable image IDs/digests and prior release tag. Back up before migrations;
  review compatibility before rolling back application tags. Never automatically undo
  schema migrations. Test a rollback in staging before production approval.

Do not run `down -v` against development/staging/production projects. For disposable
verification only, remove containers first and then remove the two exact task-owned
volumes after verifying their Compose project labels. Keep `.vscode/` and private
planning files out of images and Git changes.


## Rebuild and review patched images

The API and web runtimes and Prisma migration target upgrade installed packages from signed Bookworm repositories during image build and remove APT lists. This covers packages outside the previous exact runtime pins, including `libzstd1`. Runtime application images still run as `node` and omit npm/Yarn tooling. Prisma retains its tooling and runs as `node`. The analytics image retains its existing Debian pin file and stays on the deployed source tag for this rollout.

Build the standalone data-store recipes only when a new artifact is needed. They keep upstream entrypoints and apply signed Alpine package updates. The PostgreSQL build requires Alpine's gosu 1.19-r6 or newer from the base release's repository, replaces the downloaded entrypoint binary path with the APK-managed binary and verifies the switch to the PostgreSQL UID at build time. Do not mix Alpine branches or bypass signature verification.

```sh
docker build --pull --no-cache -f services/api/Dockerfile --target runtime -t worksphere-api:"$release" .
docker build --pull --no-cache -f apps/web/Dockerfile --target runtime -t worksphere-web:"$release" .
docker build --pull --no-cache -f services/api/Dockerfile --target migrate -t worksphere-migrate:"$release" .
docker build --pull --no-cache -f infra/postgres.Dockerfile -t worksphere-postgres:"$release" .
docker build --pull --no-cache -f infra/redis.Dockerfile -t worksphere-redis:"$release" .
```

These recipes reproduce the upgrade procedure using supportable packages. Repository contents change over time. Record the base and resulting image digests, installed packages and unsuppressed scan results for each reviewed release. Supply digest-qualified `POSTGRES_BASE` and `REDIS_BASE` via build arguments if reproducing a reviewed base. Retain approved image artifacts/digests for exact redeployment. Verify PostgreSQL privilege switching, runtime data and health, Redis authenticated PING and persistence, application runtime UIDs and migration tooling before replacing images.

The supplied amd64 scans total 6 critical and 209 high findings before patching. The supplied patched candidates plus unchanged analytics total 6 critical and 173 high. The PostgreSQL scan identifies an earlier patched tag and still finds Go standard library issues in the inherited gosu executable. The operator recorded 5 critical and 149 high after the final patch, a reduction of 61 findings. The exact deployed PostgreSQL v3 image needs its own scan and privilege-switching evidence before attributing that total to the new build. These counts are aggregate scanner findings. Examples in the supplied reports include `libzstd1` 1.5.4+dfsg2-5 with a fix in 1.5.4+dfsg2-5+deb12u1 and remaining Debian zlib and analytics SQLite findings with no fix listed in those scans. Residual risks were accepted for the portfolio demonstration only. The deployment and new artifacts require their own verification and review.
