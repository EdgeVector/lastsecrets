import type { QueryRow } from "./lastdb.ts";
import { ALL_SECRETS_INDEX_KEY } from "./schema.ts";
import { INDEX_BUCKET_KEYS, indexBucketKey } from "./index-rows.ts";

/** Metadata only: never retain payload excerpts, secret values, or SDK causes. */
export class MetadataIndexError extends Error {
  constructor(readonly code: string) {
    super(`LastSecrets metadata: ${code}.`);
    this.name = "MetadataIndexError";
  }
}

export type MetadataEntry = {
  slug: string;
  ref: string;
  label: string;
  provider: string;
  purpose: string;
  environment: string;
  createdAt: string;
  updatedAt: string;
};
export type MetadataIndexRow = { key: string; revision: string; entries: MetadataEntry[] };
const ENTRY_FIELDS = ["slug", "ref", "label", "provider", "purpose", "environment", "createdAt", "updatedAt"] as const;

export function validMetadataTime(value: unknown): boolean {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validKey(key: string): boolean {
  return key === ALL_SECRETS_INDEX_KEY || INDEX_BUCKET_KEYS.includes(key);
}

/** Preserve each complete entry object; refuse unknown fields rather than dropping them. */
export function validateMetadataEntries(value: unknown, key: string): MetadataEntry[] {
  if (!validKey(key)) throw new MetadataIndexError("rollup_metadata_ambiguous");
  if (!Array.isArray(value)) throw new MetadataIndexError("rollup_payload_invalid");
  const seen = new Set<string>();
  return value.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new MetadataIndexError("reply_shape_ambiguous");
    }
    const entry = item as Record<string, unknown>;
    if (Object.keys(entry).length !== ENTRY_FIELDS.length ||
        ENTRY_FIELDS.some((field) => !Object.hasOwn(entry, field) || typeof entry[field] !== "string" ||
          !(entry[field] as string).trim()) ||
        !validMetadataTime(entry.createdAt) || !validMetadataTime(entry.updatedAt)) {
      throw new MetadataIndexError("rollup_entry_invalid");
    }
    const slug = entry.slug as string;
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(slug) || entry.ref !== `lastsecrets://${slug}` || seen.has(slug) ||
        (key !== ALL_SECRETS_INDEX_KEY && indexBucketKey(slug) !== key)) {
      throw new MetadataIndexError("rollup_entry_identity_ambiguous");
    }
    seen.add(slug);
    return item as MetadataEntry;
  });
}

/** Only null means absent. Every present row must be complete and in the requested scope. */
export function parseMetadataRow(row: QueryRow | null | undefined, key: string): MetadataIndexRow | null {
  if (!validKey(key)) throw new MetadataIndexError("rollup_metadata_ambiguous");
  if (row === null) return null;
  if (row === undefined) throw new MetadataIndexError("metadata_batch_ambiguous");
  if (row.key?.hash !== key || row.key.range !== null || typeof row.revision !== "string" || !row.revision ||
      row.fields?.key !== key || typeof row.fields.payload_json !== "string" || !validMetadataTime(row.fields.updated_at)) {
    throw new MetadataIndexError("rollup_metadata_ambiguous");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(row.fields.payload_json); } catch {
    throw new MetadataIndexError("rollup_payload_invalid");
  }
  return { key, revision: row.revision, entries: validateMetadataEntries(parsed, key) };
}

/** Cross-row root/bucket copies are valid; callers retain the established bucket precedence. */
export function parseMetadataRows(
  rows: readonly (QueryRow | null | undefined)[],
  keys: readonly string[],
): (MetadataIndexRow | null)[] {
  if (rows.length !== keys.length || new Set(keys).size !== keys.length) {
    throw new MetadataIndexError("metadata_batch_ambiguous");
  }
  return keys.map((key, position) => parseMetadataRow(rows[position], key));
}
