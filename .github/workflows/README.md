# CI

`ci-required.yml` is the gate of record. GitHub is the source of truth for
`EdgeVector/lastsecrets`. The `ci-required` job is the required check on `main`.
It needs three jobs:

- `gate` runs shell syntax checks, a frozen install, typecheck, and a per-file bun build.
- `node-proof` runs twice, on the newest stable LastDB release and on the newest nightly. The nightly job is the gate.
  The app also checks Homebrew stable every six hours. A manual stable refresh runs the command again.
  A stable failure does not fail `ci-required` and does not block a merge.
  Each job starts a node with `lastdb dev up` on macos-15 and installs this checkout on it. It runs the manifest's own
  `install.prepare` and `install.probe` steps in a clean checkout, then the app's own check
  (`scripts/check-on-node.sh`): synthetic secrets written and read back through the app's commands, with the output compared.
  It deletes the session at the end.
- `app-ci-rules` lints the repo against the owner's three app rules (SDK or `lastdb` command only, `lastdb dev` for CI nodes,
  the SDK as a normal dependency) and fails on a finding.

`schema-values-latency.yml` runs the normal LastSecrets CLI on fresh `lastdb dev` nodes.
It compares the old app (the PR base, or the previous main on a push) with the new app.
Both arms run the same newest stable LastDB release, downloaded prebuilt and checked against its release checksums.
A compatible release requires both measurements and a verified archive. Timings are advisory.
If Homebrew does not yet support the manifest API, the workflow reports a wait.
It is a measurement of the app change, so it has no nightly job.
Daemon-vs-daemon comparisons belong in lastdb's own benchmark CI.
Each arm is one `lastdb dev` session with its own fresh home. It installs its own checkout on that node and runs the compiled CLI
as that installed app, on the app socket. The script reaches a node only through the `lastdb` command and the SDK
(`scripts/ci-node.ts`). It builds no socket path and calls no raw route.
Each arm records the node build and API version.
Two balanced pairs compare the CLI requests of the two arms.
The seed has 64 records with 4096 bytes per value. Both arms create 64 more records during the timed requests.
All known values, metadata membership, repeat setup, deletion, and reopen remain required.
Reopen (`lastdb dev stop` then `start`) and repeated setup must keep the values and the record metadata.
Before the timed updates of this app, 12 metadata entries move to the root index row. The updates and the delete must remove them from that row.
Timings are advisory.
Raw values stay in process memory and the generated encrypted homes. CLI value output never enters an artifact or error.
The required comparison rejects failed operations, incomplete samples, and failed artifact checks. It does not prove a primary upgrade.
