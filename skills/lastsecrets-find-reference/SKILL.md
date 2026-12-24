---
name: lastsecrets-find-reference
description: "Find the correct stored secret by its metadata and return a lastsecrets locator without reading its value."
---

# Find reference

Run `lastsecrets search "$term"` or `lastsecrets list`. To narrow a review, `lastsecrets list --json` takes `--provider`, `--env` and `--older-than 90d`. Verify the intended provider, environment and purpose against the returned metadata. If two entries match, resolve which credential the operation uses.

Use `lastsecrets ref "$slug"` to obtain the `lastsecrets://` locator. Persist only that locator in project records, config, documentation, and tool output. The environment label is metadata on a slug. It does not make a separate namespace.

A listed locator confirms a metadata entry. To verify a credential, use it in the authorized operation and report only whether that operation succeeded.
