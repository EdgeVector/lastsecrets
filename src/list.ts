// `list` options, filters and JSON output. Metadata only: no value is read here.
import type { SecretMetadata } from "./storage.ts";

export type ListOptions = {
  config?: string;
  json: boolean;
  provider?: string;
  env?: string;
  olderThanDays?: number;
};

export function parseListArgs(args: readonly string[]): ListOptions {
  const opts: ListOptions = { json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (!["config", "provider", "env", "older-than"].includes(key)) throw new Error(`unknown option: --${key}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    if (key === "config") opts.config = value;
    else if (key === "provider") opts.provider = value;
    else if (key === "env") opts.env = value;
    else opts.olderThanDays = parseDays(value);
  }
  return opts;
}

function parseDays(value: string): number {
  const match = /^([0-9]{1,5})d$/.exec(value);
  if (!match) throw new Error("--older-than takes a number of days, such as 30d");
  return Number(match[1]);
}

/** Provider and env match exactly. Age is measured from the last update. */
export function filterSecrets(
  secrets: readonly SecretMetadata[],
  opts: ListOptions,
  now = Date.now(),
): SecretMetadata[] {
  const cutoff = opts.olderThanDays === undefined ? undefined : now - opts.olderThanDays * 86_400_000;
  return secrets.filter((secret) =>
    (opts.provider === undefined || secret.provider === opts.provider) &&
    (opts.env === undefined || secret.environment === opts.env) &&
    (cutoff === undefined || Date.parse(secret.updatedAt) < cutoff),
  );
}

export function buildListJson(secrets: readonly SecretMetadata[]) {
  return {
    schema: "lastsecrets.list.v1",
    total: secrets.length,
    secrets: secrets.map((secret) => ({
      slug: secret.slug,
      ref: secret.ref,
      label: secret.label,
      provider: secret.provider,
      purpose: secret.purpose,
      env: secret.environment,
      created_at: secret.createdAt,
      updated_at: secret.updatedAt,
    })),
  };
}
