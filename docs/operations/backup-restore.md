# Backup and isolated restore

PostgreSQL is authoritative for accounts, tenant data, audit history and durable
jobs. Redis is a transient queue/live transport; its AOF is secondary recovery
material. Private attachment bytes live in the configured object store and require
their own versioning or backup policy. A database dump alone does not restore files.

## Production operator procedure

Choose an encrypted off-host destination, retention and recovery objectives before
enabling a schedule. Use a dedicated backup login with only the read privileges and
connection rights needed by `pg_dump`. Do not use the application runtime or
migrator credential for scheduled backups. Monitor backup exit status, age, size,
destination access, and restoration results. Keep backup files and logs out of Git,
CI artifacts and public URLs.

On the deployment host, set a protected output path and run a transactionally
consistent custom-format dump through the private PostgreSQL container. Supply
credentials through the operator's protected environment; never place passwords in
command arguments. Adapt the database name and
Compose project only after confirming the target. This command is **operator-run**;
it is not executed by application startup or release automation.

```sh
umask 077
: "${POSTGRES_DB:?Set the intended production database name}"
: "${PGPASSWORD:?Load the backup-role password from the protected secret store}"
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml exec -T -e PGPASSWORD postgres \
  pg_dump -U worksphere_backup -d "$POSTGRES_DB" -Fc --no-owner --no-privileges > "$PROTECTED_BACKUP_PATH"
```

Check the command's exit status, file size and `pg_restore --list` output. Copy the
result to encrypted off-host storage. Record its digest, timestamp, database identity,
schema migration level and object-store backup point in private operations evidence.
Do not send the dump to a public artifact store. Coordinate attachment backup
consistency with metadata: verify a known authorized attachment object and record
the object version or snapshot identifier. Test retention and access controls.

Restore into a **separate, disposable PostgreSQL instance**, never the live database.
Give the restore process an isolated database name and credentials. Check the target
identity before `pg_restore`; use `--exit-on-error`, `--no-owner` and
`--no-privileges`. Verify migration history, a known tenant record, relationships,
authorized sign-in with synthetic accounts where appropriate, and a known attachment
against a separately restored private object-store snapshot. Reconcile durable jobs
before restarting dispatchers because the restored PostgreSQL state may predate Redis.
Record elapsed time against the recovery objective. A rollback of application images
does not replace this restore procedure.

For a local method rehearsal with **synthetic data only**, the following script uses
two fresh PostgreSQL containers, no published ports or volumes, a custom-format
dump and one known-record assertion. It removes the exact task-owned containers and
temporary dump in `finally`. It does not validate a production backup or object-store
restore:

```powershell
powershell -ExecutionPolicy Bypass -File tests/operations/restore-smoke.ps1
```

Do not run a production backup, restore, credential change or infrastructure
modification without the deployment owner's explicit approval.
