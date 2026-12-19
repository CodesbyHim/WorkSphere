#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 4 ]]; then
  echo 'Usage: release-host.sh staging|production COMMIT_SHA true|false deploy|rollback' >&2
  exit 2
fi
environment=$1
release_sha=$2
integrations=$3
operation=$4
if [[ ! "$environment" =~ ^(staging|production)$ || ! "$release_sha" =~ ^[0-9a-f]{40}$ ||
      ! "$integrations" =~ ^(true|false)$ || ! "$operation" =~ ^(deploy|rollback)$ ]]; then
  echo 'Invalid release arguments.' >&2
  exit 2
fi

cd /srv/worksphere
env_file=".env.$environment"
if [[ ! -f "$env_file" || ! -f compose.production.yaml ]]; then
  echo 'Release files are missing on the deployment host.' >&2
  exit 1
fi
if [[ "$operation" == deploy && "$(git rev-parse HEAD)" != "$release_sha" ]]; then
  echo 'The deployment checkout does not match the requested commit.' >&2
  exit 1
fi
if ! git diff --quiet -- compose.production.yaml || ! git diff --cached --quiet -- compose.production.yaml; then
  echo 'The deployment Compose file differs from the checked-out commit.' >&2
  exit 1
fi
if ! grep -Eq '^IMAGE_REGISTRY=ghcr\.io/[a-z0-9_.-]+/[a-z0-9_.-]+/$' "$env_file"; then
  echo 'The protected environment requires a lowercase GHCR image prefix.' >&2
  exit 1
fi
export IMAGE_TAG="$release_sha"
tag_file=".release-$environment"
temporary_tag=$(mktemp ".release-$environment.XXXXXX")
trap 'rm -f "$temporary_tag"' EXIT
printf 'IMAGE_TAG=%s\n' "$release_sha" > "$temporary_tag"
compose=(docker compose --env-file "$env_file" --env-file "$temporary_tag" \
  -p "worksphere-$environment" -f compose.production.yaml)
"${compose[@]}" config --quiet
"${compose[@]}" pull web api analytics migrate
if [[ "$operation" == deploy ]]; then
  "${compose[@]}" --profile tools run --rm migrate
fi
"${compose[@]}" up -d --no-deps --no-build --wait \
  api web analytics dispatcher notification-worker reminder-scheduler \
  analytics-scheduler analytics-dispatcher analytics-worker
if [[ "$integrations" == true ]]; then
  "${compose[@]}" --profile integrations up -d --no-deps --no-build --wait \
    email-worker webhook-worker attachment-worker
fi
"${compose[@]}" ps
mv -f "$temporary_tag" "$tag_file"
printf 'Application %s completed for %s at %s.\n' "$operation" "$environment" "$release_sha"
