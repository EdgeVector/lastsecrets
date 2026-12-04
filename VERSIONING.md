# LastSecrets compatibility contract

LastSecrets remains experimental at 0.x. Its metadata administration, configuration aliases and secret lifecycle interfaces have not been frozen as a reviewed 1.0 contract. Promotion needs the contract and upgrade evidence required by the [common LastDB app versioning policy](https://github.com/EdgeVector/lastdb/blob/main/docs/app-versioning.md); production use alone does not establish readiness.

A `stable` registry channel is a distribution lane. It does not change the app's declared stability or compatibility promise.

## Supported public surface

The current surface is the documented `lastsecrets` command set, its options and output, stable `lastsecrets://<slug>` references, config selection, and the `lastsecrets/LastSecret` and `lastsecrets/LastSecretIndex` schema identities and keys. These two schemas own separate records. Ordinary compatible upgrades preserve existing secrets, metadata and valid saved configurations.

Secret input uses stdin at the point of use. Metadata listing and search stay redacted; raw retrieval remains an explicit command. This release changes no secret handling, schema, key layout, SDK dependency or configuration format.

While experimental, an incompatible public change increments the minor version and receives an explicit compatibility review. Compatible fixes, documentation and release tooling increment the patch. Experimental status does not permit data loss.

## Version sources and release evidence

`lastdb-app.json` and `package.json` produce the app version. Runtime version output imports `package.json`. Bun's lockfile contains dependency resolution and its own lock/config format versions, not another app release version. Schema/config constants and dependencies are independently versioned.

The existing required source gate runs the canonical vendored checker. Existing CI also prepares and probes the registry package and runs ordinary secret commands on an isolated `lastdb dev` node, with owned session cleanup. The separately dispatched stable-upgrade capture is historical evidence for its exact pinned sources, not automatic qualification of a later release. Review actual current CI results before publication.
