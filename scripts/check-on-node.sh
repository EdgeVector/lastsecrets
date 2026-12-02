#!/usr/bin/env bash
# The app's own check on a real node: writes and reads through the app's own commands, with the output compared.
# Run it as the installed app: lastdb dev exec --as-app lastsecrets owner -- bash scripts/check-on-node.sh
# The SDK finds the app socket from LASTDB_SOCKET_PATH, which `lastdb dev exec --as-app` sets.
# Every value is a synthetic string made here. The script never prints a value: it prints only pass or fail lines.
set -euo pipefail
cd "$(dirname "$0")/.."

work="$(mktemp -d "${TMPDIR:-/tmp}/lastsecrets-check.XXXXXX")"
trap 'rm -rf "$work"' EXIT
# A config file of its own, so the check never touches a config on the machine.
export LASTSECRETS_CONFIG="$work/config.json"
# A set OBS_SENTRY_DSN must not change what `get` prints (the hazard recorded 2026-09-07).
unset OBS_SENTRY_DSN
app=(bun src/cli.ts)
tag="ci-check-$$"
slug_a="$tag-a"
slug_b="$tag-b"
value_a1="synthetic-a1-$tag-$RANDOM$RANDOM"
value_a2="synthetic-a2-$tag-$RANDOM$RANDOM"
value_b="synthetic-b-$tag-$RANDOM$RANDOM"
fail() { echo "check-on-node: $*" >&2; exit 1; }
put() { printf '%s' "$2" | "${app[@]}" put "$1" --label "$3" --provider ci-example --purpose "ci check" --env ci --value-stdin > "$work/put.out"; }

"${app[@]}" init > /dev/null
put "$slug_a" "$value_a1" "label one"
put "$slug_b" "$value_b" "label b"

[ "$("${app[@]}" get "$slug_a")" = "$value_a1" ] || fail "get did not return the value that put wrote (a)"
[ "$("${app[@]}" get "$slug_b")" = "$value_b" ] || fail "get did not return the value that put wrote (b)"

# A second put of the same slug replaces the record and moves its metadata.
put "$slug_a" "$value_a2" "label two"
[ "$("${app[@]}" get "$slug_a")" = "$value_a2" ] || fail "the replace did not change the value"
[ "$("${app[@]}" get "$slug_b")" = "$value_b" ] || fail "the replace of one slug changed another slug"

"${app[@]}" list > "$work/list.out"
for slug in "$slug_a" "$slug_b"; do
  grep -q "^$slug	lastsecrets://$slug	" "$work/list.out" || fail "list does not show $slug"
done
grep -q "label=label two" "$work/list.out" || fail "list does not show the replaced label"
if grep -q -e "$value_a1" -e "$value_a2" -e "$value_b" "$work/list.out"; then fail "list shows a value"; fi
"${app[@]}" search ci-example > "$work/search.out"
grep -q "^$slug_a	" "$work/search.out" || fail "search does not show $slug_a"
"${app[@]}" admin-slice > "$work/slice.json"
jq -e --arg a "$slug_a" --arg b "$slug_b" '(.secrets | map(.slug)) as $s | ($s | index($a)) != null and ($s | index($b)) != null' "$work/slice.json" > /dev/null \
  || fail "admin-slice does not show both slugs"
if grep -q -e "$value_a1" -e "$value_a2" -e "$value_b" "$work/slice.json"; then fail "admin-slice shows a value"; fi

# `get` with a Sentry DSN in the environment still prints the value.
[ "$(OBS_SENTRY_DSN=lastsecrets://obs-sentry-dsn-ci "${app[@]}" get "$slug_a" 2> /dev/null)" = "$value_a2" ] || fail "get printed another value under OBS_SENTRY_DSN"

"${app[@]}" delete "$slug_a" "$slug_b" > "$work/delete.json"
jq -e '.ok == true' "$work/delete.json" > /dev/null || fail "the batch delete did not complete"
"${app[@]}" list > "$work/list-after.out"
if grep -q -e "$slug_a" -e "$slug_b" "$work/list-after.out"; then fail "list still shows a deleted slug"; fi
if "${app[@]}" get "$slug_a" > /dev/null 2>&1; then fail "get still returns a deleted slug"; fi
echo "check-on-node: ok ($tag)"
