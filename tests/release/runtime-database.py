"""Opt-in real PostgreSQL ACL regression using cached images and tmpfs only.

Run: python tests/release/runtime-database.py
No pulls, published ports, persistent volumes, or existing databases are used.
"""
from pathlib import Path
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
NAME = "worksphere-release-" + uuid.uuid4().hex[:10]
PASSWORD = "synthetic-release-fixture-password"
LABEL = "worksphere.release-test=" + NAME


def docker(*args, input=None, check=True):
    return subprocess.run(["docker", *args], input=input, text=True, capture_output=True,
                          check=check, timeout=90)


def sql(statement):
    return docker("exec", "-i", NAME, "psql", "-U", "worksphere_migrator", "-d", "release_test",
                  "-v", "ON_ERROR_STOP=1", input=statement)


def verify(success):
    result = docker("run", "--rm", "--pull=never", "--network", NAME, "--label", LABEL,
                    "--env", "POSTGRES_HOST=" + NAME, "--env", "POSTGRES_PORT=5432",
                    "--env", "POSTGRES_DB=release_test", "--env", "POSTGRES_USER=worksphere_runtime",
                    "--env", "POSTGRES_PASSWORD=" + PASSWORD,
                    "--mount", f"type=bind,source={ROOT / 'infra/runtime-verify.cjs'},target=/release-runtime-verify.cjs,readonly",
                    "--entrypoint", "node", "worksphere-api:task055a", "/release-runtime-verify.cjs", check=False)
    assert (result.returncode == 0) == success, result.stderr


try:
    for image in ("postgres:17.12-alpine", "worksphere-migrate:task055a", "worksphere-api:task055a"):
        docker("image", "inspect", image, "--format", "{{.Id}}")
    docker("network", "create", "--internal", "--label", LABEL, NAME)
    docker("run", "-d", "--pull=never", "--name", NAME, "--label", LABEL, "--network", NAME,
           "--tmpfs", "/var/lib/postgresql/data:rw", "--env", "POSTGRES_USER=worksphere_migrator",
           "--env", "POSTGRES_DB=release_test", "--env", "POSTGRES_PASSWORD=" + PASSWORD,
           "--env", "POSTGRES_RUNTIME_PASSWORD=" + PASSWORD, "postgres:17.12-alpine")
    for _ in range(30):
        if docker("exec", NAME, "pg_isready", "-U", "worksphere_migrator", "-d", "release_test", check=False).returncode == 0:
            break
        time.sleep(1)
    else:
        raise RuntimeError("Disposable PostgreSQL readiness timed out")
    docker("run", "--rm", "--pull=never", "--network", NAME, "--label", LABEL,
           "--mount", f"type=bind,source={ROOT / 'services/api/prisma'},target=/workspace/services/api/prisma,readonly",
           "--env", f"MIGRATION_DATABASE_URL=postgresql://worksphere_migrator:{PASSWORD}@{NAME}:5432/release_test",
           "worksphere-migrate:task055a")
    sql((ROOT / "infra/runtime-role.sql").read_text())
    verify(True)
    print("PASS: all current migrations and runtime grants")
    sql("REVOKE SELECT ON tasks FROM worksphere_runtime;")
    verify(False)
    sql("GRANT SELECT ON tasks TO worksphere_runtime;")
    print("PASS: missing required grant rejected")
    sql("REVOKE DELETE ON identity_delivery_secrets FROM worksphere_runtime;")
    verify(False)
    sql("GRANT DELETE ON identity_delivery_secrets TO worksphere_runtime;")
    print("PASS: missing identity secret retirement grant rejected")
    for privilege in ("UPDATE", "DELETE"):
        sql(f"GRANT {privilege} ON organization_create_receipts TO worksphere_runtime;")
        verify(False)
        sql(f"REVOKE {privilege} ON organization_create_receipts FROM worksphere_runtime;")
    print("PASS: excess organization creation receipt grants rejected")
    sql("""BEGIN;
        INSERT INTO users (normalized_email, display_name, password_hash)
        VALUES ('receipt-operator@example.test', 'Receipt Fixture', '!');
        INSERT INTO organizations (slug, name)
        SELECT 'receipt-' || n, 'Receipt Fixture' FROM generate_series(1, 1002) AS n;
        INSERT INTO organization_create_receipts (creator_id, operation_id, fingerprint, organization_id, created_at)
        SELECT u.id, gen_random_uuid(), decode(repeat('00', 32), 'hex'), o.id,
          now() - CASE WHEN o.slug = 'receipt-1002' THEN interval '89 days' ELSE interval '91 days' END
        FROM users u CROSS JOIN organizations o
        WHERE u.normalized_email = 'receipt-operator@example.test' AND o.slug LIKE 'receipt-%';
        DO $$
        BEGIN
          IF has_function_privilege('worksphere_runtime', 'retire_organization_create_receipts()', 'EXECUTE') THEN
            RAISE EXCEPTION 'API role can invoke receipt retirement';
          END IF;
          IF retire_organization_create_receipts() <> 1000 THEN
            RAISE EXCEPTION 'Unexpected first receipt retirement batch size';
          END IF;
          IF retire_organization_create_receipts() <> 1 THEN
            RAISE EXCEPTION 'Unexpected second receipt retirement batch size';
          END IF;
          IF (SELECT count(*) FROM organization_create_receipts) <> 1 OR
             (SELECT count(*) FROM organizations WHERE slug LIKE 'receipt-%') <> 1002 THEN
            RAISE EXCEPTION 'Receipt retirement changed retained receipts or organizations';
          END IF;
        END $$;
        ROLLBACK;""")
    print("PASS: receipt retirement enforces 90 days, bounded batches and maintenance privileges")
    sql("ALTER ROLE worksphere_runtime SUPERUSER;")
    verify(False)
    sql("ALTER ROLE worksphere_runtime NOSUPERUSER;")
    print("PASS: elevated role rejected")
    sql("GRANT CREATE ON DATABASE release_test TO worksphere_runtime;")
    verify(False)
    sql("REVOKE CREATE ON DATABASE release_test FROM worksphere_runtime;")
    print("PASS: database DDL grant rejected")
    sql("CREATE ROLE unrelated_privileged_role; GRANT unrelated_privileged_role TO worksphere_runtime;")
    verify(False)
    sql("REVOKE unrelated_privileged_role FROM worksphere_runtime;")
    print("PASS: extra role membership rejected")
    sql("GRANT SELECT ON _prisma_migrations TO worksphere_runtime;")
    verify(False)
    sql("REVOKE SELECT ON _prisma_migrations FROM worksphere_runtime;")
    print("PASS: migration ledger grant rejected")
    sql("GRANT UPDATE ON audit_events TO worksphere_runtime;")
    verify(False)
    sql("REVOKE UPDATE ON audit_events FROM worksphere_runtime;")
    print("PASS: append-only audit violation rejected")
    sql("CREATE TABLE new_release_table (id integer);")
    verify(False)
    print("PASS: new ungranted migrated table rejected")
    sql("DROP TABLE new_release_table;")
    verify(True)
    print("PASS: restored valid ACLs")
finally:
    # Unique generated names and exact labels prevent touching pre-existing infrastructure.
    result = docker("inspect", NAME, "--format", '{{index .Config.Labels "worksphere.release-test"}}', check=False)
    if result.returncode == 0 and result.stdout.strip() == NAME:
        docker("rm", "-f", NAME)
    result = docker("network", "inspect", NAME, "--format", '{{index .Labels "worksphere.release-test"}}', check=False)
    if result.returncode == 0 and result.stdout.strip() == NAME:
        docker("network", "rm", NAME)
