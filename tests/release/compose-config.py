"""Validate real Compose interpolation with synthetic values; starts no services."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CORE = ("dispatcher", "notification-worker", "reminder-scheduler", "analytics-scheduler",
        "analytics-dispatcher", "analytics-worker", "email-worker", "webhook-worker", "attachment-worker")
values = {
    "IMAGE_TAG": "synthetic", "IMAGE_REGISTRY": "ghcr.io/codesbyhim/worksphere/",
    "POSTGRES_DB": "release_test", "POSTGRES_MIGRATOR_PASSWORD": "synthetic-migrator",
    "POSTGRES_RUNTIME_PASSWORD": "synthetic-runtime", "REDIS_PASSWORD": "synthetic-redis",
    "AUTH_JWT_SECRET": "synthetic-jwt-secret-only-for-compose-validation",
    "ANALYTICS_INTERNAL_SECRET": "synthetic-analytics-secret-only-for-compose-validation",
    "AUTH_TRUSTED_ORIGIN": "https://release.example.invalid",
    "MIGRATION_DATABASE_URL": "postgresql://worksphere_migrator:synthetic-migrator@postgres:5432/release_test",
}
environment = {k: v for k, v in os.environ.items() if k not in values and k not in {
    "WEB_IMAGE", "API_IMAGE", "ANALYTICS_IMAGE", "MIGRATE_IMAGE", "INTEGRATIONS_ENABLED"}}
with tempfile.TemporaryDirectory(prefix="worksphere-release-config-") as directory:
    env_file = Path(directory) / "synthetic.env"
    env_file.write_text("\n".join(f"{k}={v}" for k, v in values.items()) + "\n")
    overrides = Path(directory) / "release.env"
    command = ["docker", "compose", "--env-file", str(env_file), "--env-file", str(overrides),
               "-p", "worksphere-release-config", "-f", str(ROOT / "compose.production.yaml"),
               "--profile", "integrations", "--profile", "tools", "config", "--format", "json"]
    for enabled in ("true", "false"):
        refs = {name: f"ghcr.io/codesbyhim/worksphere/worksphere-{name}@sha256:" + str(i) * 64
                for i, name in enumerate(("web", "api", "analytics", "migrate"))}
        overrides.write_text("\n".join(f"{name.upper()}_IMAGE={ref}" for name, ref in refs.items())
                             + f"\nINTEGRATIONS_ENABLED={enabled}\n")
        result = subprocess.run(command, cwd=ROOT, env=environment, text=True, capture_output=True, check=True, timeout=30)
        services = json.loads(result.stdout)["services"]
        for name, ref in refs.items():
            assert services[name]["image"] == ref, name
        for name in CORE:
            assert services[name]["image"] == refs["api"], name
        for name in ("api", "email-worker", "webhook-worker", "attachment-worker"):
            assert services[name]["environment"]["INTEGRATIONS_ENABLED"] == enabled, name
        print(f"PASS: all four digest references, all workers and integration toggle={enabled}")
    overrides.write_text("")
    result = subprocess.run(command, cwd=ROOT, env=environment, text=True, capture_output=True, check=True, timeout=30)
    assert json.loads(result.stdout)["services"]["api"]["image"] == "ghcr.io/codesbyhim/worksphere/worksphere-api:synthetic"
    print("PASS: manual tag configuration remains valid")
