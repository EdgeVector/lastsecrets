#!/usr/bin/env bash
# Ordinary app commands on the existing generated CI node; manual result review.
# Values flow only from the generator to stdin and from get to a digest pipe.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${LASTDB_DEV_ACTIVE:-}" = 1 ] || { echo 'Run this capture on the CI dev session'; exit 1; }
cd "$(dirname "$0")/.."
owned_capture="$(python3 scripts/cleanup-capture.py create --parent "${TMPDIR:-/tmp}")"
work="$(jq -r .path <<< "$owned_capture")"
capture_parent="$(jq -r .parent <<< "$owned_capture")"
capture_device="$(jq -r .device <<< "$owned_capture")"
capture_inode="$(jq -r .inode <<< "$owned_capture")"
cleanup() {
  # Drain both owned digest pipelines even when one command failed.
  wait || true
  python3 scripts/cleanup-capture.py remove --path "$work" --parent "$capture_parent" \
    --device "$capture_device" --inode "$capture_inode"
}
trap cleanup EXIT
export LASTSECRETS_CONFIG="$work/config.json"
unset OBS_SENTRY_DSN
app() { ./bin/registry-lastsecrets "$@"; }
tag="ci-capture-$$"
slug_a="$tag-a"
slug_b="$tag-b"

app init > "$work/init.txt"
bun scripts/capture-maintenance.mjs put "$PWD" "$slug_a" 'Original A' > "$work/put-a.json"
bun scripts/capture-maintenance.mjs put "$PWD" "$slug_b" 'Original B' > "$work/put-b.json"
app get "$slug_a" | shasum -a 256 > "$work/a-before.sha256" &
digest_a_pid=$!
app get "$slug_b" | shasum -a 256 > "$work/b.sha256" &
digest_b_pid=$!
digest_failed=0
wait "$digest_a_pid" || digest_failed=1
wait "$digest_b_pid" || digest_failed=1
if [ "$digest_failed" -ne 0 ]; then exit 1; fi
app list > "$work/list.txt"
app search ci-example > "$work/search.txt"
app admin-slice > "$work/metadata.json"

bun scripts/capture-maintenance.mjs put "$PWD" "$slug_a" 'Rotated A' > "$work/rotate-a.json"
app get "$slug_a" | shasum -a 256 > "$work/a-rotated.sha256"
OBS_SENTRY_DSN=lastsecrets://obs-sentry-dsn-ci app get "$slug_a" | shasum -a 256 > "$work/a-with-unresolved-telemetry.sha256"
app delete "$slug_a" "$slug_b" > "$work/delete.json"
app list > "$work/final-list.txt"
for name in a-before.sha256 b.sha256 a-rotated.sha256 a-with-unresolved-telemetry.sha256 metadata.json delete.json final-list.txt; do
  echo "capture: $name"
  cat "$work/$name"
done
echo 'Ordinary LastSecrets CLI results captured; no expected-result comparisons performed.'
