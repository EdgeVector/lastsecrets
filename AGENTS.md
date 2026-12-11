## Keep generated output out of Git

- Do not commit raw logs, samples, request/reply dumps, generated receipts, or build artifacts.
- The CI summary and artifacts are the validation record. Link the run in the PR.
- Keep secrets out of all output.
- The required `generated-evidence` check enforces this
  ([policy](https://github.com/EdgeVector/.github/tree/main/generated-evidence)).

## No tests

This repository has no test suite. Do not write, add, or restore tests or test
coverage requirements. Use the non-test build, format, lint, secret and
deployment checks.

# LastSecrets Agent Instructions

## Schema-owned values

The secret schema and the metadata summary schema own their values.
The installer places both schemas from `lastdb-app.json`.
The app addresses them by the exact names `lastsecrets/LastSecret` and `lastsecrets/LastSecretIndex`.
These schemas hold different records. Do not combine them as alternate keys.
Canonical field reuse supplies definitions only. It does not share record values.
`init` writes the local config. It does not contact LastDB and it does not declare schemas.
Field aliases select field names; they never select the record-ownership model.
Do not change a real user's home during source or CI work.

Use LastSecrets for all secret writes and reads in this repo.

- Store raw values only with `lastsecrets put <slug> ... --value-stdin`.
- Retrieve raw values only at the point of use with `lastsecrets get <slug>`.
- Persist only `lastsecrets://<slug>` locators in Brain, docs, logs,
  PR bodies, CI configs, and source files.
- Run `lastsecrets guard [PATH...]` before publishing docs or automation changes
  that mention credentials.
- If LastSecrets is unavailable, stop before handling raw secret material and ask
  the operator how to proceed.
- This repository has no test suite. The gate runs shell syntax checks, typecheck, and a per-file bun build.
