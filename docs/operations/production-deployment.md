# Production deployment and operations

The Azure deployment uses this standalone Compose configuration. Verify each release
against the running environment before treating a local build or health check as
production evidence.
Use `compose.yaml` unchanged for local development. Use `compose.production.yaml`
**alone** for staging and production. Do not combine the two Compose files.

The upgraded workspace release is pending merge and Azure verification. See the [deployment strategy](deployment-strategy.md#azure-release-after-merge) for the release handoff and VM deallocation guidance.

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
buckets/credentials. Never share production data or sessions with staging.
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
For a synthetic evaluation workspace, use the separate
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

## Existing provider compatibility

No provider account was accessed for this task. Keep integrations disabled for isolated
smoke verification. For deployment, configure the existing Resend sender/domain,
API key, webhook signing secret and HTTPS callback; use email verification mode plus
versioned AES encryption keys. Configure `OBJECT_STORAGE_PROVIDER=supabase` with the
existing HTTPS S3 endpoint, region, private bucket and scoped S3 credentials. Existing
AWS SDK signing and 60-second signed downloads remain in use. Browser downloads go
directly to the signed HTTPS object URL; keep its hostname reachable. Do not expose
S3 credentials to Next.js build arguments or browser variables.

Enable `INTEGRATIONS_ENABLED=true`, `EMAIL_PROVIDER=resend`,
`INVITATION_VERIFICATION_MODE=email` and hosted storage together, then start with
`--profile integrations`. That profile starts email, webhook and attachment workers;
all core workers/schedulers start by default. In the reviewed release workflow,
`integrations_enabled=false` explicitly stops any previously running optional
workers and overrides the API toggle without removing persistent data. Omitting a
Compose profile in manual commands alone does not stop existing workers.
Integration workers intentionally fail
configuration validation if their provider is disabled. See existing integration
architecture/runbooks for verified provider behavior. Public documentation:
[Supabase S3 authentication](https://supabase.com/docs/guides/storage/s3/authentication)
and [S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility).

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


## Runtime security package pins

The three runtime stages share `infra/debian-runtime-packages.txt`: exact Bookworm
security versions for glibc, util-linux, PAM, shadow and zlib. Application dependency
locks and language runtime versions remain unchanged. Only existing OS packages
are upgraded. The pin reader accepts Windows CRLF checkouts. Refresh these pins
when changing a base image; missing versions or required downgrades deliberately
fail the build. Keep the configured Debian signature checks enabled and rescan the
resulting images; cached builds do not establish current CVE status.

The pinned runtime package updates removed six fixable CVEs from each application image in the recorded local scan. Residual findings
remain (web/API: 2 critical + 5 high each; analytics: 2 critical + 21 high). Some
refer to absent components or mismatched product associations, and others have no
compatible Bookworm fix. No findings are suppressed. A production release requires
review and explicit acceptance of any documented residual risk; local health/smoke
success is not security approval. The detailed inventory and conditional acceptance
record are retained in private release evidence; recheck their assumptions and rescan
every candidate image before release.
