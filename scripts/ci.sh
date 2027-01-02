#!/usr/bin/env bash
# Merge gate for lastsecrets. Run by .github/workflows/ci-required.yml.
set -euo pipefail
cd "$(dirname "$0")/.."

python3 scripts/check-app-versioning.py
shopt -s nullglob 2>/dev/null || true

echo "== manifest =="
want_version="$(jq -r .version package.json)"
jq -e --arg version "$want_version" '
  .app_id == "lastsecrets" and .version == $version and .app_api_version == 6
  and (.schemas | all(.fields | type == "object" and all(.type != null)))
  and (.dependencies | type == "object")
  and (.dependencies | to_entries | all(.value | type == "string" and length > 0))
' lastdb-app.json >/dev/null || {
  echo "lastdb-app.json: expected the package version, API 6 schema fields and a dependency map" >&2
  exit 1
}

echo "== shell syntax =="
for f in scripts/*.sh; do
  [ -e "$f" ] || continue
  echo "bash -n $f"
  bash -n "$f"
done

echo "== dependencies =="
bash scripts/bun-install-frozen.sh

echo "== typecheck / build =="
bun run typecheck
for f in src/*.ts; do
  [ -e "$f" ] || continue
  echo "bun build $f"
  bun build "$f" --target=bun --outfile=/dev/null
done

echo "ci gate PASSED"
