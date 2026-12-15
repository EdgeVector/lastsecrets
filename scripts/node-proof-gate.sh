#!/usr/bin/env bash
# Node proof on a fresh lastdb dev session (Tom, 2026-12-15).
# Expects LASTDB_BIN and related env from app-lastdb-gates.
set -euo pipefail

cd "$(dirname "$0")/.."
test -n "${LASTDB_BIN:-}"
export PATH="$LASTDB_BIN:$PATH"

cleanup() {
  lastdb dev down --delete >/dev/null 2>&1 || true
}
trap cleanup EXIT

lastdb dev up --json
lastdb dev install owner "$PWD"

git clone --quiet --no-hardlinks "$PWD" "$RUNNER_TEMP/registry-source"
lastdb dev exec --as-app lastsecrets owner -- bash scripts/run-manifest-steps.sh prepare "$RUNNER_TEMP/registry-source"
lastdb dev exec --as-app lastsecrets owner -- bash scripts/run-manifest-steps.sh probe "$RUNNER_TEMP/registry-source"

bun install --frozen-lockfile
bun run typecheck
lastdb dev exec --as-app lastsecrets owner -- bash scripts/check-on-node.sh

{
  echo "## LastSecrets node-proof on LastDB ${LASTDB_CHANNEL}"
  echo
  echo "App \`$GITHUB_SHA\` on LastDB $LASTDB_CHANNEL \`$LASTDB_VERSION\` (\`${LASTDB_TAG:-}\` at \`${LASTDB_REVISION:-}\`), a fresh \`lastdb dev\` node."
  echo "The manifest install steps and the app's own commands ran as the installed app."
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

cleanup
trap - EXIT