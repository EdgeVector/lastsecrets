# LastSecrets compatibility contract

LastSecrets 1.0.0 establishes this public contract under the
[common app versioning policy](https://github.com/EdgeVector/lastdb/blob/main/docs/app-versioning.md).
Within each stable major, compatible functionality increments MINOR and compatible
fixes increment PATCH.
A breaking public change requires MAJOR, or a new explicitly selected interface
that leaves the existing interface available. Registry channels are delivery
lanes, separate from this compatibility promise.

## Commands, references and output

The documented commands are `init`, `schema-json`, `vocabulary-json`, `ref`,
`put`, `get`, `exec`, `delete`, `list`, `search`, `admin-slice`, `guard` and `help`. Their existing
documented arguments, meanings and stdout/stderr roles remain supported.
Accidental acceptance of unused arguments is not an interface. The registry
host supplies installed command/version metadata; the direct source launcher
does not implement a separate `--version` option.

- `put <slug>` requires `--label`, `--provider`, `--purpose`, `--env` and
  `--value-stdin`. It stores complete stdin text without trimming, and refuses
  text that is empty or only whitespace.
  Replacing the same slug preserves `createdAt`, replaces value and supplied
  metadata, and advances `updatedAt`; repeated puts are not an idempotence API.
- `get <slug>` prints plaintext only on explicit retrieval. It writes stored
  text and adds one LF if the text did not already end with LF. Missing, empty or
  whitespace-only values fail. This is a text interface; a byte-exact mode would be a separate
  opt-in interface. Diagnostics go to stderr.
- Slugs match `[a-z0-9][a-z0-9_-]*`. `ref <slug>` emits
  `lastsecrets://<slug>`. Commands accept bare slugs, not an input URI, and do not
  silently normalize case or whitespace. A reference keeps its identity when
  its value rotates. `--env` is metadata, not a second key or namespace; using
  the same slug replaces that secret.
- `put`, `list` and `search` preserve the default metadata layout: seven
  tab-separated fields, in order: slug, reference, `label=`, `provider=`,
  `purpose=`, `env=`, `value=<redacted>`. Field contents are unescaped and may
  contain tabs/newlines. Existing layout compatibility is retained; new
  automation should use `list --json` or `admin-slice` JSON. There is no
  universal `--json` flag.
- `exec --env VAR=<slug> [--env ...] -- command [args...]` reads all slugs in
  one batched read and runs the command with each value in its variable, without
  trailing newlines. It writes no value itself. A missing, blank or NUL-bearing
  value fails before the command starts. Exit status is the command's, or 128
  plus the signal number.
- Metadata commands expose no raw value. Metadata fields are intentionally
  non-secret; callers must not place credentials in them. Search examines
  metadata, not values. Valid root/bucket duplicates retain bucket precedence.
  Invalid present metadata in a requested row causes an error, not an empty result, omission or
  automatic reconstruction. Missing rows remain valid.
- `guard [PATH...]` returns findings and redacted previews with location/rule
  information. All detected spans on a displayed line, including repeated and
  overlapping detections, are redacted. Detection is heuristic: a clean result
  means no recognized finding, not proof that every possible secret is absent.

Successful storage commands return 0; failures return nonzero. Guard returns 0
when clean and 1 for findings or failure. Unknown command/usage returns 2;
argument/runtime failures commonly return 1. Preserve these documented meanings.
Exact help/error prose, JSON whitespace and object-key order are not machine
parsing interfaces. `--help`, `-h` and `help` print usage to stdout and exit 0,
overall and per command.

## Machine-readable JSON

Existing field names, types and meanings stay compatible. Callers must tolerate
additional optional fields and handle unfamiliar error codes conservatively.
Renaming a required field, changing its type/meaning or changing the default
envelope requires a new major or explicitly selected interface.

`admin-slice` success uses `schema: "lastsecrets.admin.slice.v1"`,
`app_id: "lastsecrets"`, `captured_at` (string), `total` (number), and `secrets`
(array). Rows have string fields `slug`, `label`, `provider`, `purpose`, `env`
and `updated_at`. No raw value is included. For example, `env` cannot be silently
renamed to `environment`. Failure uses nonzero exit and stderr, not a JSON
success envelope.

`list --json` success uses `schema: "lastsecrets.list.v1"`, `total` (number) and
`secrets` (array). Rows have string fields `slug`, `ref`, `label`, `provider`,
`purpose`, `env`, `created_at` and `updated_at`. No raw value is included.
`--provider` and `--env` match exactly; `--older-than 30d` keeps rows last
updated more than 30 days ago. The filters also apply to the tab layout.

`delete` uses `schema: "lastsecrets.delete.v1"`. Common refusal/operation fields
are `ok` (boolean), `code` (string), `delete_outcome`, `metadata_cleanup`,
`post_read`, `full_record_absence_verified` and
`secret_value_tip_absence_verified`. Normal operation receipts additionally
contain `refs`, `metadata_absent_refs`, `rollup_absent_refs`, `scope`, `atomic`,
`provider_revoked`, `historical_erasure_proved` and `backup_erasure_proved`.
Argument/config refusals can omit those additional fields; callers must not
assume the full normal receipt on every error.

The three outcome fields are strings; the two absence-verification fields are
booleans. The three reference collections are arrays of locator strings;
`scope` is a string, and `atomic`, `provider_revoked` and the two erasure-proof
fields are booleans. Current known outcome values retain their meanings;
callers treat unfamiliar values as unconfirmed rather than successful.

`schema-json` and `vocabulary-json` export declared schema/vocabulary, not secret
data. Supported schema identities, keys and existing field meanings remain
compatible; implementation hashes and formatting are not version pins.

## Mutation and failure semantics

The root row, target bucket and candidate patch are validated before a `put` secret write.
Malformed present rows are refused without discarding other entries. Valid
writes still commit secret and metadata in separate requests: a later conflict
or uncertain reply can return failure after the value changed. Nonzero exit is
not a rollback or unchanged-state guarantee. Callers must resolve uncertain
outcomes before deciding on another mutation.

`delete` accepts 1–63 distinct exact slugs and optional `--config PATH`. It uses
revision-conditioned deletion and fresh metadata cleanup/readback; it does not
automatically retry uncertain mutations. Receipts describe local observations,
not a distributed transaction or permanent absence. `acknowledged` means the
deletion phase completed; already-absent keys can complete without a delete
request. `unknown` is conservative uncertainty, not proof a request was sent.
Exit 0 means local metadata absence checks completed successfully.

The current receipt reports `atomic: false`, `provider_revoked: false`,
`full_record_absence_verified: false`, `secret_value_tip_absence_verified: false`,
`historical_erasure_proved: false` and `backup_erasure_proved: false`. Deleting a
local record does not revoke a provider credential or prove removal of
historical/backup bytes. LastDB owns retention and backup correctness.

## Configuration and stored data

Configuration selection remains: explicit `--config`, then
`LASTSECRETS_CONFIG`, then `LASTDB_APP_DATA/config.json`, then
`~/.lastsecrets/config.json`. A missing selected file does not silently select
another store. SDK socket discovery is independent: `LASTDB_SOCKET_PATH`, then
`owner.sock` under `LASTDB_HOME` or the default home (`~/.lastdb`).
Saved `nodeUrl`/`--node-url` is legacy config metadata, not transport routing.
Saved field aliases take precedence over installed profiles.

Preserve valid configuration version 1 and access through the separately owned
`lastsecrets/LastSecret` and `lastsecrets/LastSecretIndex` schemas. Existing
unsupported hash-only configurations do not become supported by promotion.
Secret keys remain slugs. Legacy string/enveloped values and valid `__all__`
plus 32-bucket metadata remain readable with the same precedence. Ordinary
upgrades preserve values and metadata. Promotion introduces no schema, access,
key, SDK, config format or data conversion.

## Release sources and qualification

`lastdb-app.json` and `package.json` declare the release version. Registry
command metadata follows that release; CLI observability also derives its
release string from `package.json`. Dependency locks and schema/config versions
are independent. The canonical checker runs in the existing source gate.

Required CI keeps manifest prepare/probe and ordinary app operations on the nightly LastDB.
Stable lane advisory until a stable LastDB that supports the app API declared in `lastdb-app.json` ships; re-require it after that release. The
existing opt-in upgrade capture qualifies an immutable candidate against the
installed 0.3.2 source on the same generated local-relay home, without candidate
init. Review value digests, metadata/config/schema/alias preservation, updates,
deletion, reopen, metadata refusal, guard privacy and owned cleanup before
publication. A green capture alone is not a manual comparison or qualification
of a different source. Evidence remains in CI artifacts, not Git.

## 4.0.0

This release requires LastDB app API 5. Nodes on earlier app APIs must use the previous compatible release.

## 5.0.0

LastSecrets 5 requires LastDB app API 6 and uses SDK 7.9.0. It keeps the two
owned schemas, configuration version, field aliases and metadata buckets.
Nodes on app API 5 continue to use LastSecrets 4.

The historical upgrade capture still names its original baseline. A node
that refuses either app cannot establish preservation across that upgrade.
Review an actual supported upgrade on an isolated home before publication.

## 5.1.0

The optional `mcp` command provides metadata discovery and operator-scoped
DEV bucket operations over stdio. It has no plaintext retrieval operation.
Existing commands and record formats remain unchanged.

## 5.2.0

Adds the separately selected `--r2-check` mode to the MCP command.
Newly issued DEV credentials include a bucket-specific purpose so the
operation can reject unrelated records. Earlier records are unchanged.

## 5.2.1

The provider check requires an explicit checksum refusal for an equal-length
wrong body and a second miss before creating the object. The bounded check
uses up to twelve requests. A passing receipt includes `checksumRefusal`.

## 5.3.0

Adds `exec`, `list --json`, the `list` filters and `help`. `put` and `get` refuse
whitespace-only values. Piped output is no longer cut at 64 KiB. Record formats,
schemas, configuration and the default tab layout are unchanged.

## 5.3.1

`guard` rejects unsupported options before scanning paths (supporting `--` before
literal dash-prefixed paths) and does not report AWS Secrets Manager ARN locators
or ARN patterns as raw secret assignments. Record formats, schemas, configuration
and storage behavior are unchanged.

## 5.3.2

`guard` parses AWS Secrets Manager ARN prefixes and values in linear time without
backtracking and omits attached option values from unsupported-option errors.
Record formats, schemas, configuration and storage behavior are unchanged.
