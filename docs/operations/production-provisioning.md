# Production evaluation workspace provisioning

This one-off command creates a new synthetic organization, three accounts, one project,
three project grants, a milestone and a task. It requires the restricted
`worksphere_runtime` database login and refuses an existing organization slug or any
existing account email. A failed run rolls back all writes. A second run fails without
changing passwords or records. Development seed and demo commands remain local only.

Run from the repository root on the deployment host after migrations and runtime-role
grants are installed. Build the API image from the revision containing this command,
with a new immutable `IMAGE_TAG` in the protected `.env.production` file. The running
PostgreSQL service must belong to the `worksphere-production` Compose project. This
one-off job does not restart the live API. The same API image contains the Resend
signing-secret validation fix. Rebuild and redeploy only that image and its affected
containers; no database migration or secret change is needed.

```sh
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml config --quiet
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml build api
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml up -d --no-deps --no-build --force-recreate --wait api
```

If integration workers are already enabled, recreate the three workers that also
parse the Resend setting. This uses the rebuilt API image. Do not run this step when
those workers are intentionally disabled.

```sh
docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml --profile integrations up -d --no-deps --no-build --force-recreate --wait email-worker webhook-worker attachment-worker
```

Then run the provisioning command once, using the same new `IMAGE_TAG`:

```sh
read -r -p 'Expected production database name: ' expected_db
python3 -c '
import getpass
import json
import sys

print("New organization slug: ", end="", file=sys.stderr, flush=True)
slug = input()
accounts = {}
for role in ("owner", "manager", "employee"):
    print(f"{role} example.test email: ", end="", file=sys.stderr, flush=True)
    email = input()
    password = getpass.getpass(f"{role} password (15 to 128 characters): ")
    accounts[role] = {"email": email, "password": password}
json.dump({"organizationSlug": slug, **accounts}, sys.stdout)
' | docker compose --env-file .env.production -p worksphere-production -f compose.production.yaml run --rm -T --no-deps api node services/api/dist/provisioning/production-command.js --database "$expected_db" --confirm-production-provisioning
```

The prompts run on the operator host. Passwords pass through standard input, never
through command arguments or Compose environment variables. Use distinct lower-case
`@example.test` addresses and unique passwords. The command checks the configured
database name, host, port, runtime login and the connected PostgreSQL identity before
writing. It prints only the new organization ID on success. Do not pipe its input or
expanded Compose configuration into logs.

## Controlled account recovery

An enabled user who knows their password can change it from **Account settings**, including users with controlled recovery. Ask the user to sign in again afterward. A suspected unauthorized change should go to the deployment’s security or account-support contact for investigation. Use the global audit request ID and event time when correlating the report. Keep passwords and proof links out of support tickets, logs and audit notes.

If the user cannot sign in and settings show that self-service recovery is unavailable, direct them to the WorkSphere support contact or the administrator who set up the account. The designated operator must establish identity and authorization independently using trusted account or provisioning records and the deployment’s approved support process. Mailbox access alone is insufficient for controlled recovery. Escalate unresolved cases to the account owner or security team. Keep recovery policy and verification evidence intact during the handoff. This release provides no operator credential-reset command or UI. The deployment owner must establish the supported operator handoff before enabling public account lifecycle features.

## Organization creation receipts

Keep creation receipts for 90 days. They support authorized retry after a lost response and enforce the rolling creation quotas. Schedule `SELECT retire_organization_create_receipts();` daily using the migration owner or an authorized maintenance role with explicit function execute and receipt read and delete privileges. Each call deletes at most 1,000 expired rows and skips rows locked by other maintenance calls. If a call returns 1,000, repeat in separate transactions within the maintenance window. Monitor the oldest receipt timestamp and alert on sustained backlog. The function leaves the organization and append-only audit history intact.
