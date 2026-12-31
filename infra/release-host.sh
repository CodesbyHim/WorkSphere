#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 6 ]]; then
  echo 'Usage: release-host.sh staging|production SHA true|false deploy|rollback MANIFEST_BASE64 true' >&2
  exit 2
fi
environment=$1 release_sha=$2 integrations=$3 operation=$4 manifest_base64=$5 schema_compatible=$6
if [[ ! "$environment" =~ ^(staging|production)$ || ! "$release_sha" =~ ^[0-9a-f]{40}$ ||
      ! "$integrations" =~ ^(true|false)$ || ! "$operation" =~ ^(deploy|rollback)$ ||
      ! "$manifest_base64" =~ ^[A-Za-z0-9+/=]+$ || "$schema_compatible" != true ]]; then
  echo 'Invalid release arguments or schema compatibility not confirmed.' >&2
  exit 2
fi

cd /srv/worksphere
exec 9> .release-lock
flock -n 9 || { echo 'Another host release is running.' >&2; exit 1; }
project="worksphere-$environment"
if [[ "$environment" == production ]]; then
  selector=.release-production.project
  if [[ -e "$selector" || -L "$selector" ]]; then
    if [[ ! -f "$selector" || -L "$selector" || ! -O "$selector" ||
          ! "$(stat -c %a -- "$selector")" =~ ^(400|600)$ ]]; then
      echo 'Production project selector must be an operator-owned regular file with mode 0400 or 0600.' >&2
      exit 1
    fi
    if cmp -s "$selector" <(printf '%s\n' worksphere-production-fresh); then
      project=worksphere-production-fresh
    elif ! cmp -s "$selector" <(printf '%s\n' worksphere-production); then
      echo 'Invalid production Compose project selection.' >&2
      exit 1
    fi
  elif compgen -G '.release-production-fresh*' >/dev/null ||
       [[ -e .env.production-fresh || -L .env.production-fresh ]]; then
    echo 'Explicit production project selection is required when fresh production files exist.' >&2
    exit 1
  fi
fi

target=${project#worksphere-}
env_file=".env.$target"
release_state=".release-$target"
state="$release_state.json"
previous="$release_state.previous.json"
if [[ "$target" == production-fresh && ( -L "$env_file" || "$env_file" -ef .env.production ) ]]; then
  echo 'Fresh production requires its own environment file.' >&2
  exit 1
fi
phase=preflight
temporary_env=$(mktemp "$release_state.XXXXXX")
temporary_json=$(mktemp "$release_state.XXXXXX")
cleanup() {
  result=$?
  rm -f "$temporary_env" "$temporary_json"
  if (( result != 0 )); then
    printf 'Release failed during %s; containers/schema may be partially updated. Last successful state retained; no automatic rollback.\n' "$phase" >&2
  fi
}
trap cleanup EXIT
[[ -f "$env_file" && -f compose.production.yaml && -f infra/runtime-verify.cjs ]]
[[ "$(git rev-parse HEAD)" == "$release_sha" ]]
git diff --quiet HEAD -- compose.production.yaml infra
[[ -z "$(git ls-files --others --exclude-standard -- infra)" ]]
git merge-base --is-ancestor "$release_sha" origin/main
grep -Eq '^IMAGE_REGISTRY=ghcr\.io/codesbyhim/worksphere/$' "$env_file"
docker info >/dev/null
python3 infra/release.py host-env "$release_sha" "$manifest_base64" > "$temporary_env"
printf 'INTEGRATIONS_ENABLED=%s\n' "$integrations" >> "$temporary_env"
printf '%s' "$manifest_base64" | base64 --decode > "$temporary_json"
python3 - "$project" "$operation" "$state" "$previous" "$temporary_json" <<'PY'
import json, sys
from pathlib import Path

project, operation, state, previous, candidate = sys.argv[1:]
project_binding = project if project == 'worksphere-production-fresh' else None
history = [json.loads(path.read_text()) for path in map(Path, (state, previous)) if path.is_file()]
if any(record.get('compose_project') != project_binding for record in history):
    raise SystemExit('Release history belongs to a different Compose project or has no project binding')
candidate_path = Path(candidate)
manifest = json.loads(candidate_path.read_text())
if project_binding:
    manifest['compose_project'] = project_binding
    candidate_path.write_text(json.dumps(manifest) + '\n')
if operation == 'rollback' and manifest not in history:
    raise SystemExit('Rollback target has no verified host history')
PY

# Shell variables take precedence over env files: remove inherited image overrides.
unset IMAGE_TAG IMAGE_REGISTRY WEB_IMAGE API_IMAGE ANALYTICS_IMAGE MIGRATE_IMAGE INTEGRATIONS_ENABLED
compose=(docker compose --env-file "$env_file" --env-file "$temporary_env"
  -p "$project" -f compose.production.yaml)
"${compose[@]}" version >/dev/null
"${compose[@]}" up --help | grep -q -- '--wait-timeout'
"${compose[@]}" --profile integrations --profile tools config --quiet

verify_store_volume() {
  local service=$1 mount_path=$2 volume_key="${1}_data"
  local container volume mount_format attachment ownership
  volume="${project}_${volume_key}"
  container=$("${compose[@]}" ps -q "$service")
  [[ "$container" =~ ^[0-9a-f]{12,64}$ ]] || return 1
  printf -v mount_format '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}{{range .Mounts}}{{if eq .Destination "%s"}} {{.Type}} {{.Name}} {{.RW}}{{end}}{{end}}' "$mount_path"
  attachment=$(docker inspect --type container --format "$mount_format" "$container") || return 1
  [[ "$attachment" == "$project $service volume $volume true" ]] || return 1
  ownership=$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}} {{.Driver}}{{if .Options}} custom{{end}}' "$volume") || return 1
  [[ "$ownership" == "$project $volume_key local" ]]
}

if ! verify_store_volume postgres /var/lib/postgresql/data || ! verify_store_volume redis /data; then
  printf 'PostgreSQL or Redis is missing its expected Compose-managed data volume for %s.\n' "$project" >&2
  exit 1
fi
# Expand these variables inside PostgreSQL, rather than in the operator shell.
# shellcheck disable=SC2016
"${compose[@]}" exec -T postgres sh -ec 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null
[[ "$("${compose[@]}" exec -T redis redis-cli --raw PING)" == PONG ]]
phase=pull
"${compose[@]}" pull web api analytics migrate
if [[ "$operation" == deploy ]]; then
  phase=migration-preflight
  database=$("${compose[@]}" exec -T postgres printenv POSTGRES_DB)
  "${compose[@]}" --profile tools run --rm --no-deps -T --entrypoint node migrate -e '
    const u = new URL(process.env.MIGRATION_DATABASE_URL);
    if (!["postgres:","postgresql:"].includes(u.protocol) || u.hostname!=="postgres" ||
        (u.port && u.port!=="5432") || decodeURIComponent(u.username)!=="worksphere_migrator" ||
        decodeURIComponent(u.pathname.slice(1))!==process.argv[1] ||
        process.env.POSTGRES_DB!==process.argv[1] || u.search) process.exit(1);
  ' "$database"
  phase=migration
  "${compose[@]}" --profile tools run --rm --no-deps migrate
fi
phase=runtime-privileges
"${compose[@]}" run --rm --no-deps -T --entrypoint node \
  -v "$PWD/infra/runtime-verify.cjs:/release-runtime-verify.cjs:ro" api /release-runtime-verify.cjs

phase=application-start
if [[ "$integrations" == false ]]; then
  "${compose[@]}" --profile integrations stop -t 60 email-worker webhook-worker attachment-worker
fi
"${compose[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 \
  api web analytics dispatcher notification-worker reminder-scheduler \
  analytics-scheduler analytics-dispatcher analytics-worker
if [[ "$integrations" == true ]]; then
  phase=integration-start
  "${compose[@]}" --profile integrations up -d --no-deps --no-build --wait --wait-timeout 180 \
    email-worker webhook-worker attachment-worker
fi
phase=functional-smoke
"${compose[@]}" exec -T web node -e '
  (async () => {
    for (const [path, status] of [["/login",200],["/api/v1/auth/me",401]]) {
      const r = await fetch("http://127.0.0.1:3000"+path,{redirect:"manual",signal:AbortSignal.timeout(5000)});
      if(r.status!==status) throw Error("Release smoke failed");
      if(status===401 && !(r.headers.get("content-type")||"").includes("application/json")) throw Error("Proxy response missing");
    }
  })().catch(()=>process.exit(1));'
"${compose[@]}" ps
phase=record-success
if [[ -f "$state" ]] && ! python3 - "$state" "$temporary_json" <<'PY'
import json, sys
old, new = [json.load(open(p)) for p in sys.argv[1:]]
sys.exit(0 if (old['sha'], old['images']) == (new['sha'], new['images']) else 1)
PY
then
  cp "$state" "$previous.tmp"
  mv -f "$previous.tmp" "$previous"
fi
mv -f "$temporary_env" "$release_state"
mv -f "$temporary_json" "$state"
printf 'Application %s verified for %s (%s) at %s.\n' "$operation" "$environment" "$project" "$release_sha"
