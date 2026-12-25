# LastSecrets

**Keep secrets on your Mac in LastDB and use them by reference. Secret values are never indexed.**

A [LastDB](https://lastdb.com) app. LastDB lets you build collaborative apps without running infrastructure.

[All apps](https://lastdb.com/apps) · [Install LastDB](https://lastdb.com/docs/install) · [Build an app](https://lastdb.com/developer)

See [VERSIONING.md](VERSIONING.md) for compatibility and version sources.

LastSecrets stores local secrets in LastDB while keeping raw secret values out of automatic search indexes.

Other apps and documents store `lastsecrets://...` references, not raw values.

## Install (public)

```sh
git clone https://github.com/EdgeVector/lastsecrets.git
cd lastsecrets && bun install && bun link
# after lastdb is running:
lastsecrets init
```

## Use

Store a secret from stdin:

```sh
printf '%s' "$TOKEN" | lastsecrets put schema-r2-dev \
  --label "Schema resolver R2 dev token" \
  --provider cloudflare \
  --purpose schema-resolver-pack-upload \
  --env dev \
  --value-stdin
```

Retrieve only when the raw value is needed:

```sh
lastsecrets get schema-r2-dev
```

Run a command with values in its environment, without printing them:

```sh
lastsecrets exec --env CLOUDFLARE_API_TOKEN=schema-r2-dev -- ./deploy.sh
```

`exec` reads all named slugs in one batch and exits with the command's status.
`lastsecrets ref schema-r2-dev` prints the stable reference. `lastsecrets help`
and `lastsecrets <command> --help` print usage.

`list` and `search` return metadata only. Metadata (`slug`, `label`,
`provider`, `purpose`, `environment`) is searchable, so do not put secret
material in those fields.

## Development

```sh
bun run typecheck
```

The `gate` job runs `scripts/ci.sh`. This repository has no test suite.
