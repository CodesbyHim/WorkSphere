"""Release boundary tests. All GitHub/registry/host commands are mocked."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import shlex
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch
import urllib.error

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("release", ROOT / "infra/release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
SHA = "a" * 40
REPO = "CodesbyHim/WorkSphere"


def manifest(sha=SHA, run=12):
    return {"version": 1, "sha": sha, "repository": REPO.lower(), "run_id": run,
            "ci_run_id": 11, "images": {
                name: f"ghcr.io/{REPO.lower()}/worksphere-{name}@sha256:{str(i) * 64}"
                for i, name in enumerate(release.IMAGES)}}


class EvidenceTests(unittest.TestCase):
    def test_real_migration_preflight_javascript(self):
        script = (ROOT / "infra/release-host.sh").read_text()
        code = re.search(r"--entrypoint node migrate -e '(.*?)' \"\$database\"", script, re.S)[1]
        good = "postgresql://worksphere_migrator:synthetic@postgres:5432/release_test"
        for url, success in ((good, True), (good.replace("postgres:5432", "other:5432"), False),
                             (good.replace("worksphere_migrator", "worksphere_runtime"), False),
                             (good.replace("release_test", "other_database"), False),
                             (good + "?schema=other", False), ("invalid", False)):
            result = subprocess.run(["node", "-e", code, "release_test"],
                                    env=dict(os.environ, MIGRATION_DATABASE_URL=url, POSTGRES_DB="release_test"), capture_output=True, timeout=10)
            self.assertEqual(result.returncode == 0, success, url)

    def test_real_smoke_javascript(self):
        script = (ROOT / "infra/release-host.sh").read_text()
        code = re.search(r"exec -T web node -e '(.*?)'\n", script, re.S)[1]
        for login, auth, content, success in ((200, 401, "application/json", True), (500, 401, "application/json", False),
                                             (200, 200, "application/json", False), (200, 401, "text/html", False)):
            fixture = f"global.fetch=async (url)=>({{status:url.endsWith('/login')?{login}:{auth},headers:{{get:()=>'{content}'}}}});"
            result = subprocess.run(["node", "-e", fixture + code], capture_output=True, timeout=10)
            self.assertEqual(result.returncode == 0, success)

    def test_identity(self):
        self.assertEqual(release.validate(manifest(), SHA, REPO), manifest())
        for mutate in (lambda m: m.update(sha="b" * 40),
                       lambda m: m["images"].pop("migrate"),
                       lambda m: m["images"].update(web="ghcr.io/foreign/image@sha256:" + "0" * 64),
                       lambda m: m.update(run_id=0),
                       lambda m: m["images"].update(api="image:mutable-tag")):
            with self.subTest(mutate=mutate):
                candidate = manifest()
                mutate(candidate)
                with self.assertRaises(ValueError):
                    release.validate(candidate, SHA, REPO)

    def test_scan_evidence(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            m = manifest()
            (root / "release.json").write_text(json.dumps(m))
            for name, ref in m["images"].items():
                (root / f"image-{name}.txt").write_text(ref)
                (root / f"scan-{name}.json").write_text(json.dumps({
                    "SchemaVersion": 2, "ArtifactType": "container_image",
                    "Metadata": {"RepoDigests": [ref]}, "Results": [{"Target": "OS"}]}))
            self.assertEqual(release.verify_bundle(root, SHA, REPO), m)
            with patch.dict(os.environ, GITHUB_RUN_ID="12", GITHUB_REPOSITORY=REPO), \
                 patch.object(release.sys, "argv", ["release.py", "bundle", directory, SHA, "11"]):
                release.main()
            self.assertEqual(release.verify_bundle(root, SHA, REPO), m)
            report = root / "scan-api.json"
            good = report.read_text()
            for bad in ("{}", good.replace("sha256:", "sha512:"), good.replace('"Results": [{"Target": "OS"}]', '"Results": []')):
                report.write_text(bad)
                with self.assertRaises(ValueError):
                    release.verify_bundle(root, SHA, REPO)
            report.unlink()
            with self.assertRaises(FileNotFoundError):
                release.verify_bundle(root, SHA, REPO)

    def test_required_ci_latest_attempt(self):
        run = {"id": 3, "head_sha": SHA, "head_branch": "main", "event": "push",
               "status": "completed", "conclusion": "success", "run_attempt": 2}
        jobs = [{"name": name, "conclusion": "success"} for name in release.CHECKS]
        def api(path):
            return {"jobs": jobs} if "/jobs?" in path else {"workflow_runs": [run]}
        with patch.object(release, "gh", side_effect=api):
            self.assertEqual(release.verify_ci(REPO, SHA), 3)
            for field, bad in (("conclusion", "failure"), ("status", "in_progress"), ("head_sha", "b" * 40),
                               ("head_branch", "topic"), ("event", "pull_request")):
                old = run[field]
                run[field] = bad
                with self.assertRaises(ValueError):
                    release.verify_ci(REPO, SHA)
                run[field] = old
            for conclusion in ("skipped", "failure", None):
                jobs[0]["conclusion"] = conclusion
                with self.assertRaises(ValueError):
                    release.verify_ci(REPO, SHA)
            jobs.pop()
            with self.assertRaises(ValueError):
                release.verify_ci(REPO, SHA)
        with patch.object(release, "gh", return_value={"workflow_runs": []}):
            with self.assertRaises(ValueError):
                release.verify_ci(REPO, SHA)

    def test_pagination(self):
        with patch.object(release, "gh", side_effect=[{"jobs": list(range(100))}, {"jobs": [100]}]):
            self.assertEqual(len(list(release.pages("jobs", "jobs"))), 101)

    def test_registry_only_404_is_missing(self):
        from io import BytesIO
        def token():
            return BytesIO(b'{"token":"synthetic-token"}')
        with patch.dict(os.environ, GH_TOKEN="synthetic", GITHUB_ACTOR="fixture"):
            with patch.object(release.urllib.request, "urlopen", side_effect=[token(), urllib.error.HTTPError("url", 404, "missing", {}, None)]):
                self.assertEqual(release.registry_digest(REPO, "api", SHA), "")
            for status in (401, 403, 429, 500):
                with patch.object(release.urllib.request, "urlopen", side_effect=[token(), urllib.error.HTTPError("url", status, "failed", {}, None)]):
                    with self.assertRaises(ValueError):
                        release.registry_digest(REPO, "api", SHA)
            response = BytesIO(b"{}")
            response.headers = {"Docker-Content-Digest": "sha256:" + "e" * 64}
            with patch.object(release.urllib.request, "urlopen", side_effect=[token(), response]):
                self.assertEqual(release.registry_digest(REPO, "api", SHA),
                                 f"ghcr.io/{REPO.lower()}/worksphere-api@sha256:" + "e" * 64)

    def test_rollback_review_provenance(self):
        run = {"path": ".github/workflows/release.yml", "head_branch": "main", "event": "workflow_dispatch", "conclusion": "success"}
        jobs = [{"name": name, "conclusion": "success"} for name in ("security_review", "staging")]
        with patch.object(release, "gh", return_value=run), patch.object(release, "pages", return_value=jobs), \
             patch.object(release, "verify_bundle", return_value=manifest()), \
             patch.object(release.sys, "argv", ["release.py", "rollback", "12", SHA]):
            release.main()
            for field, bad in (("conclusion", "failure"), ("head_branch", "topic"), ("path", ".github/workflows/other.yml")):
                old = run[field]
                run[field] = bad
                with self.assertRaises(ValueError):
                    release.main()
                run[field] = old
            jobs[0]["conclusion"] = "skipped"
            with self.assertRaises(ValueError):
                release.main()


class HostTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="worksphere-release-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "infra").mkdir()
        (self.root / "bin").mkdir()
        shutil.copy(ROOT / "infra/release.py", self.root / "infra/release.py")
        shutil.copy(ROOT / "infra/runtime-verify.cjs", self.root / "infra/runtime-verify.cjs")
        (self.root / "compose.production.yaml").write_text("# mock Compose boundary\n")
        for target in ("staging", "production"):
            (self.root / f".env.{target}").write_text("IMAGE_REGISTRY=ghcr.io/codesbyhim/worksphere/\n")
        script = (ROOT / "infra/release-host.sh").read_text().replace("cd /srv/worksphere", f'cd "{self.root.as_posix()}"')
        (self.root / "host.sh").write_text(script, newline="\n")
        self.bash = os.environ.get("BASH_EXE") or shutil.which("bash")
        if os.name == "nt":
            self.bash = r"C:\Program Files\Git\bin\bash.exe"
        self.env = dict(os.environ, FIXTURE_SHA=SHA, GITHUB_REPOSITORY=REPO, LOG="commands.log")
        mocks = {
            "python3": f'exec {shlex.quote(Path(sys.executable).as_posix())} "$@"\n',
            "git": '''case "$1" in
  rev-parse) echo "${HEAD_SHA:-$FIXTURE_SHA}";;
  diff) test "${DIRTY:-false}" = false;;
  merge-base) test "${OFF_MAIN:-false}" = false;;
  ls-files) :;;
esac
''',
            "flock": 'test "${LOCKED:-false}" = false\n',
            "stat": 'echo "${SELECTOR_MODE:-600}"\n',
            "docker": '''echo "$*" >> "$LOG"
if [[ -n "${FAIL_AT:-}" && "$*" == *"$FAIL_AT"* ]]; then exit 1; fi
case "${*: -2}" in
  '-q postgres'|'-q redis')
    if [[ "${VOLUME_FAULT:-}" == missing ]]; then exit 0; fi
    case "$*" in
      *' -p worksphere-production-fresh '*) prefix=c;;
      *' -p worksphere-production '*) prefix=d;;
      *' -p worksphere-staging '*) prefix=b;;
      *) exit 1;;
    esac
    if [[ "${*: -1}" == postgres ]]; then suffix=1; else suffix=2; fi
    printf '%s0000000000%s\\n' "$prefix" "$suffix"
    ;;
esac
if [[ "$1" == inspect ]]; then
  case "${*: -1}" in
    b*) project=worksphere-staging;;
    c*) project=worksphere-production-fresh;;
    d*) project=worksphere-production;;
    *) exit 1;;
  esac
  if [[ "${*: -1}" == *1 ]]; then service=postgres; else service=redis; fi
  volume="${project}_${service}_data"
  kind=volume
  writable=true
  case "${VOLUME_FAULT:-}" in
    legacy-mount) volume="worksphere-production_${service}_data";;
    legacy-redis) if [[ "$service" == redis ]]; then volume="worksphere-production_redis_data"; fi;;
    wrong-container-project) project=worksphere-production;;
    bind) kind=bind;;
    read-only) writable=false;;
  esac
  echo "$project $service $kind $volume $writable"
fi
if [[ "$1 $2" == 'volume inspect' ]]; then
  volume="${*: -1}"
  project="${volume%_*_data}"
  key="${volume#${project}_}"
  case "${VOLUME_FAULT:-}" in
    wrong-volume-owner) project=worksphere-production;;
    wrong-volume-key) key=foreign_data;;
    custom-volume) echo "$project $key local custom"; exit 0;;
  esac
  echo "$project $key local"
fi
if [[ "$*" == *"redis-cli --raw PING"* ]]; then echo PONG; fi
if [[ "$*" == *"up --help"* ]]; then echo '--wait-timeout'; fi
if [[ "$*" == *"printenv POSTGRES_DB"* ]]; then echo release_test; fi
if [[ "$*" == *"image inspect"* ]]; then echo "${IMAGE_REVISION:-$RELEASE_SHA}"; fi
if [[ "$*" == *" stop -t 60 "* ]]; then echo stopped > optional; fi
if [[ "$*" == *" up "* && "$*" == *"email-worker"* ]]; then echo running > optional; fi
''',
        }
        for name, body in mocks.items():
            path = self.root / "bin" / name
            path.write_text("#!/usr/bin/env bash\n" + body, newline="\n")
            path.chmod(0o755)

    def run_host(self, operation="deploy", integrations="false", compatible="true", candidate=None, environment="staging", **env):
        encoded = base64.b64encode(json.dumps(candidate or manifest()).encode()).decode()
        # Set PATH inside Bash so Windows path separators cannot change mock resolution.
        invocation = 'export PATH="$PWD/bin:$PATH"; exec bash host.sh "$@"'
        return subprocess.run([self.bash, "-c", invocation, "fixture", environment, SHA, integrations, operation, encoded, compatible],
                              cwd=self.root, env=dict(self.env, **env), text=True, capture_output=True, timeout=20)

    def log(self):
        path = self.root / "commands.log"
        return path.read_text() if path.exists() else ""

    def select_fresh_project(self):
        (self.root / ".release-production.project").write_bytes(b"worksphere-production-fresh\n")
        shutil.copy(self.root / ".env.production", self.root / ".env.production-fresh")

    def assert_compose_project(self, project, target):
        compose = [command for command in self.log().splitlines() if command.startswith("compose ")]
        self.assertTrue(compose)
        for command in compose:
            self.assertIn(f" -p {project} -f compose.production.yaml ", command)
            self.assertTrue(command.startswith(f"compose --env-file .env.{target} --env-file .release-{target}."))

    def test_deploy_disables_existing_workers_and_records_after_smoke(self):
        (self.root / "optional").write_text("running")
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "optional").read_text().strip(), "stopped")
        self.assertEqual(json.loads((self.root / ".release-staging.json").read_text()), manifest())
        self.assertIn("WEB_IMAGE=ghcr.io/", (self.root / ".release-staging").read_text())
        log = self.log()
        self.assertLess(log.index("run --rm --no-deps migrate"), log.index("/release-runtime-verify.cjs"))
        self.assertLess(log.index(" stop -t 60 "), log.index(" up -d "))
        self.assertIn("--wait-timeout 180", log)
        self.assertNotIn("down", log)
        self.assert_compose_project("worksphere-staging", "staging")

    def test_default_production_keeps_legacy_compose_project_and_history_format(self):
        (self.root / ".release-production.previous.json").write_text(json.dumps(manifest()))
        result = self.run_host(environment="production", operation="rollback",
                               COMPOSE_PROJECT_NAME="worksphere-production-fresh")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_compose_project("worksphere-production", "production")
        self.assertEqual(json.loads((self.root / ".release-production.json").read_text()), manifest())

    def test_fresh_deploy_and_rollback_use_only_selected_project_and_history(self):
        self.select_fresh_project()
        legacy = self.root / ".release-production.json"
        legacy.write_text(json.dumps(manifest()))
        legacy_override = self.root / ".release-production"
        legacy_override.write_text("legacy\n")
        result = self.run_host(environment="production", integrations="true",
                               COMPOSE_PROJECT_NAME="worksphere-production")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_compose_project("worksphere-production-fresh", "production-fresh")
        fresh_state = self.root / ".release-production-fresh.json"
        self.assertEqual(json.loads(fresh_state.read_text()),
                         dict(manifest(), compose_project="worksphere-production-fresh"))
        self.assertEqual(json.loads(legacy.read_text()), manifest())
        self.assertEqual(legacy_override.read_text(), "legacy\n")
        self.assertIn(" run --rm --no-deps migrate", self.log())
        (self.root / "commands.log").unlink()
        result = self.run_host(environment="production", operation="rollback")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_compose_project("worksphere-production-fresh", "production-fresh")
        self.assertNotIn(" run --rm --no-deps migrate", self.log())

    def test_invalid_selector_fails_before_docker(self):
        path = self.root / ".release-production.project"
        for value in (b"", b"worksphere-staging\n", b"worksphere-production-fresh \n",
                      b"worksphere-production-fresh\nworksphere-production\n", b"../production\n"):
            with self.subTest(value=value):
                path.write_bytes(value)
                result = self.run_host(environment="production")
                self.assertIn("Invalid production Compose project selection", result.stderr)
                self.assertEqual(self.log(), "")
        self.select_fresh_project()
        result = self.run_host(environment="production", SELECTOR_MODE="664")
        self.assertIn("mode 0400 or 0600", result.stderr)
        self.assertEqual(self.log(), "")

    def test_missing_fresh_config_or_selector_does_not_fall_back(self):
        self.select_fresh_project()
        (self.root / ".env.production-fresh").unlink()
        result = self.run_host(environment="production")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.log(), "")
        self.select_fresh_project()
        (self.root / ".release-production.project").unlink()
        result = self.run_host(environment="production")
        self.assertIn("Explicit production project selection is required", result.stderr)
        self.assertEqual(self.log(), "")

    def test_fresh_config_cannot_alias_legacy_environment_file(self):
        self.select_fresh_project()
        config = self.root / ".env.production-fresh"
        config.unlink()
        os.link(self.root / ".env.production", config)
        result = self.run_host(environment="production")
        self.assertIn("Fresh production requires its own environment file", result.stderr)
        self.assertEqual(self.log(), "")

    def test_fresh_selection_leaves_staging_and_explicit_legacy_selection_available(self):
        self.select_fresh_project()
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_compose_project("worksphere-staging", "staging")
        (self.root / "commands.log").unlink()
        (self.root / ".release-production.project").write_bytes(b"worksphere-production\n")
        result = self.run_host(environment="production")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_compose_project("worksphere-production", "production")

    def test_fresh_rollback_rejects_legacy_history_even_if_copied(self):
        self.select_fresh_project()
        legacy = self.root / ".release-production.json"
        legacy.write_text(json.dumps(manifest()))
        result = self.run_host(environment="production", operation="rollback")
        self.assertIn("no verified host history", result.stderr)
        shutil.copy(legacy, self.root / ".release-production-fresh.previous.json")
        result = self.run_host(environment="production", operation="rollback")
        self.assertIn("different Compose project or has no project binding", result.stderr)
        self.assertNotIn("compose ", self.log())

    def test_fresh_project_rejects_missing_or_foreign_stores_before_health_and_migrations(self):
        self.select_fresh_project()
        for fault in ("missing", "legacy-mount", "legacy-redis", "wrong-container-project", "bind", "read-only",
                      "wrong-volume-owner", "wrong-volume-key", "custom-volume"):
            with self.subTest(fault=fault):
                result = self.run_host(environment="production", VOLUME_FAULT=fault)
                self.assertIn("missing its expected Compose-managed data volume", result.stderr)
                self.assertNotIn("pg_isready", self.log())
                self.assertNotIn("pull web", self.log())
                self.assertFalse((self.root / ".release-production-fresh.json").exists())

    def test_enables_workers(self):
        result = self.run_host(integrations="true")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "optional").read_text().strip(), "running")
        self.assertIn("INTEGRATIONS_ENABLED=true", (self.root / ".release-staging").read_text())
        self.assertNotIn(" stop ", self.log())

    def test_preflight_rejections(self):
        for kwargs in ({"HEAD_SHA": "b" * 40}, {"DIRTY": "true"}, {"OFF_MAIN": "true"},
                       {"LOCKED": "true"}, {"compatible": "false"}, {"candidate": manifest("b" * 40)}):
            with self.subTest(kwargs=kwargs):
                result = self.run_host(**kwargs)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("run --rm", self.log())
                self.assertFalse((self.root / ".release-staging.json").exists())
        (self.root / ".env.staging").unlink()
        self.assertNotEqual(self.run_host().returncode, 0)

    def test_failure_keeps_healthy_history(self):
        old = manifest("b" * 40, 7)
        (self.root / ".release-staging.json").write_text(json.dumps(old))
        for boundary, phase in (("config --quiet", "preflight"), ("pg_isready", "preflight"),
                                ("redis-cli --raw PING", "preflight"), ("--entrypoint node migrate", "migration-preflight"),
                                ("pull web", "pull"), ("run --rm --no-deps migrate", "migration"),
                                ("/release-runtime-verify.cjs", "runtime-privileges"),
                                (" up -d ", "application-start"), ("exec -T web", "functional-smoke")):
            with self.subTest(boundary=boundary):
                result = self.run_host(FAIL_AT=boundary)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"failed during {phase}", result.stderr)
                self.assertEqual(json.loads((self.root / ".release-staging.json").read_text()), old)
                self.assertFalse((self.root / ".release-staging").exists())

    def test_optional_start_failure_retains_success_state(self):
        result = self.run_host(integrations="true", FAIL_AT="--profile integrations up")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("failed during integration-start", result.stderr)
        self.assertFalse((self.root / ".release-staging.json").exists())

    def test_distinct_healthy_release_rotates_history(self):
        old = manifest("b" * 40, 7)
        (self.root / ".release-staging.json").write_text(json.dumps(old))
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((self.root / ".release-staging.previous.json").read_text()), old)

    def test_rollback_requires_history_and_compatibility_and_never_migrates(self):
        self.assertNotEqual(self.run_host(operation="rollback").returncode, 0)
        (self.root / ".release-staging.previous.json").write_text(json.dumps(manifest()))
        self.assertNotEqual(self.run_host(operation="rollback", compatible="false").returncode, 0)
        result = self.run_host(operation="rollback")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("run --rm --no-deps migrate", self.log())

    def test_failed_deploy_can_restore_last_successful_state(self):
        (self.root / ".release-staging.json").write_text(json.dumps(manifest()))
        result = self.run_host(operation="rollback")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_same_image_retry_preserves_previous_release(self):
        previous = manifest("b" * 40, 7)
        (self.root / ".release-staging.previous.json").write_text(json.dumps(previous))
        (self.root / ".release-staging.json").write_text(json.dumps(manifest(run=9)))
        result = self.run_host()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((self.root / ".release-staging.previous.json").read_text()), previous)

    def test_partial_publication_reuse_and_failure_boundaries(self):
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        block = workflow.split("      - name: Build and publish commit-tagged image\n", 1)[1]
        block = block.split("        run: |\n", 1)[1].split("      - name: Scan published", 1)[0]
        (self.root / "publish.sh").write_text("set -euo pipefail\n" + textwrap.dedent(block), newline="\n")
        ref = manifest()["images"]["web"]
        (self.root / "bin/python3").write_text(f'''#!/usr/bin/env bash
count=$(cat registry-count 2>/dev/null || echo 0)
count=$((count+1))
echo "$count" > registry-count
case "$PUBLICATION" in
  existing|bad-label) echo '{ref}';;
  missing) if ((count>=3)); then echo '{ref}'; fi;;
  race) if ((count>=2)); then echo '{ref}'; fi;;
  error) exit 1;;
esac
''', newline="\n")
        for mode, build, push, success in (("existing", False, False, True), ("missing", True, True, True),
                                          ("race", True, False, True), ("error", False, False, False),
                                          ("bad-label", False, False, False)):
            with self.subTest(mode=mode):
                for name in ("commands.log", "registry-count", "output"):
                    (self.root / name).unlink(missing_ok=True)
                environment = dict(self.env, PUBLICATION=mode, RELEASE_SHA=SHA, NAME="web", TARGET="runtime",
                                   DOCKERFILE="apps/web/Dockerfile", GH_TOKEN="synthetic-token", GITHUB_ACTOR="fixture",
                                   RUNNER_TEMP=self.root.as_posix(), GITHUB_OUTPUT="output")
                if mode == "bad-label":
                    environment["IMAGE_REVISION"] = "b" * 40
                result = subprocess.run([self.bash, "-c", 'export PATH="$PWD/bin:$PATH"; exec bash publish.sh'],
                                        cwd=self.root, env=environment, text=True, capture_output=True, timeout=20)
                self.assertEqual(result.returncode == 0, success, result.stderr)
                self.assertEqual("build --target" in self.log(), build)
                self.assertEqual("push ghcr.io/" in self.log(), push)
                if success:
                    self.assertEqual((self.root / "image-web.txt").read_text().strip(), ref)


if __name__ == "__main__":
    unittest.main()
