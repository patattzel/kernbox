#!/usr/bin/env bash
# Run against a fresh disposable Compose volume.
set -euo pipefail
base="http://127.0.0.1:${KERNBOX_PORT:-3000}"
jar=$(mktemp)
trap 'rm -f "$jar"' EXIT
account=$(jq -nc --arg username "${LOCAL_AUTH_ADMIN_USER:?}" --arg password "${LOCAL_AUTH_ADMIN_PASSWORD:?}" '{username:$username,password:$password}')
post() {
  curl -fsS --max-time 90 -b "$jar" -c "$jar" -H "Origin: $base" \
    -H 'Content-Type: application/json' --data "$2" "$base$1"
}
ready() {
  curl -fsS --retry 20 --retry-delay 2 --retry-all-errors --max-time 5 "$base/health" | jq -e '.status=="ok"'
}
ready
curl -fsS "$base/auth/status" | jq -e '.needsLocalSetup==false'
post /auth/local/login "$account" | jq -e '.user.role=="admin"'
curl -fsS -b "$jar" "$base/api/me" | jq -e \
  --argjson stored "${MAX_INSTANCES_PER_USER:-12}" --argjson running "${MAX_RUNNING_PER_USER:-3}" \
  --argjson templates "${MAX_TEMPLATES_PER_USER:-16}" --argjson snapshots "${MAX_SNAPSHOTS_PER_INSTANCE:-8}" \
  '.limits | .maxInstancesPerUser == $stored and .maxRunningPerUser == $running and
   .maxTemplatesPerUser == $templates and .maxSnapshotsPerInstance == $snapshots'
id=$(post /api/instances '{"name":"smoke","distro":"alpine","memoryMiB":128,"cpus":1,"autoStart":true}' | jq -er '.instance.id')
post "/api/instances/$id/exec" '{"shell":true,"command":"echo alive > /tmp/smoke"}' | jq -e '.exitCode==0'
post "/api/instances/$id/hibernate" '{}' | jq -e '.instance.status=="hibernated"'
docker compose restart kernbox
ready
: > "$jar"
post /auth/local/login "$account" | jq -e '.user.role=="admin"'
post "/api/instances/$id/start" '{}' | jq -e '.instance.status=="running"'
post "/api/instances/$id/exec" '{"shell":true,"command":"cat /tmp/smoke"}' | jq -e '.stdout=="alive\n"'
