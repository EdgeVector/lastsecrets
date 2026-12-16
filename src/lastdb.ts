import {
  AppApiError,
  connect,
  ContractMismatchError,
  NodeVersionError,
  type LastDbClient as SdkClient,
  SplitCallError,
  TransportError,
  type FieldValues,
  type ReadResult,
  // The SDK reply record is named Record. That name would hide TypeScript's Record.
  type Record as SdkRecord,
  type WriteItem,
} from "@lastdb/app-sdk";

import { profilesFor } from "./canonical-vocabulary.ts";
import { fieldAliasPlane, type FieldAliasProfiles, type FieldPlane } from "./field-aliases.ts";
import { newNativeBatchClient, type NativeBatchClient } from "./batch.ts";
import {
  LAST_SECRET_INDEX_SCHEMA,
  LAST_SECRET_SCHEMA,
  lastSecretIndexSchema,
  lastSecretSchema,
} from "./schema.ts";

export type QueryRow = {
  fields: Record<string, unknown>;
  key: { hash: string | null; range: string | null };
  revision: string;
};

export type LastDbClient = {
  readonly schemaFieldAliases: FieldAliasProfiles;
  nativeBatch: NativeBatchClient;
  createRecord(opts: {
    schemaHash: string;
    fields: Record<string, unknown>;
    keyHash: string;
  }): Promise<void>;
  updateRecord(opts: {
    schemaHash: string;
    fields: Record<string, unknown>;
    keyHash: string;
    revision: string;
  }): Promise<void>;
  queryByKey(opts: {
    schemaHash: string;
    keyHash: string;
    fields: string[];
  }): Promise<QueryRow | null>;
  /**
   * Exact key reads of one schema through `POST /app/v6/read`, in key order
   * (null for an absent key). A read the node does not confirm fails the
   * whole call: an unread row must never look like an absent row.
   */
  queryByKeys(opts: {
    schemaHash: string;
    keys: readonly string[];
    fields: string[];
  }): Promise<(QueryRow | null)[]>;
};

export class LastSecretsError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, cause?: unknown) {
    super(message);
    this.name = "LastSecretsError";
    this.code = code;
    this.cause = cause;
  }
}

// Local Mini is Unix-socket only. DEFAULT_NODE_URL is the loopback marker stored in config.
const DEFAULT_NODE_URL = "http://127.0.0.1";

export function defaultNodeUrl(): string {
  return process.env.LASTSECRETS_NODE_URL ?? DEFAULT_NODE_URL;
}

/** Local field names for the two installed schemas. The installer places the canonical names. */
export function installedFieldAliases(): FieldAliasProfiles {
  return {
    ...profilesFor(lastSecretSchema.schema, [LAST_SECRET_SCHEMA]),
    ...profilesFor(lastSecretIndexSchema.schema, [LAST_SECRET_INDEX_SCHEMA]),
  };
}

export function newLastDbClient(opts: {
  queryTimeoutMs?: number;
  schemaFieldAliases?: FieldAliasProfiles;
} = {}): LastDbClient {
  const queryTimeoutMs = opts.queryTimeoutMs ?? 30_000;
  const fieldProfiles: FieldAliasProfiles = {
    ...installedFieldAliases(),
    ...opts.schemaFieldAliases,
  };
  // The SDK finds the socket: LASTDB_SOCKET_PATH (the launcher sets the app socket), else owner.sock under
  // LASTDB_HOME (default ~/.lastdb). It sends X-LastDB-App from LASTDB_APP, retries retryable refusals,
  // splits a list over the contract limit and checks every request and reply against the contract.
  // One app API version, no range: the first request asks the node for its version (GET /app/v6/version)
  // and a node that serves another one is refused before any read or write is sent to it.
  let opened: Promise<SdkClient> | undefined;
  const open = (): Promise<SdkClient> => {
    opened ??= (async () => {
      try {
        const client = connect({ clientName: "lastsecrets", timeoutMs: queryTimeoutMs });
        await client.checkVersion();
        return client;
      } catch (err) {
        throw mapSdkError(err);
      }
    })();
    return opened;
  };
  const sdk: FieldPlane = fieldAliasPlane({
    read: async (reads) => (await (await open()).read({ reads: [...reads] })).results,
    write: async (mutations) => (await open()).write({ mutations: [...mutations] }),
  }, fieldProfiles);

  const readKeyBatch = async (
    schema: string,
    keys: string[],
    fields: string[],
  ): Promise<(QueryRow | null)[]> => {
    if (keys.length === 0) return [];
    let results: ReadResult[];
    try {
      results = await sdk.read(keys.map((key) => ({ kind: "key", schema, key: { hash: key }, limit: 2 })));
    } catch (err) {
      if (err instanceof LastSecretsError) throw err;
      throw mapSdkError(err);
    }
    if (results.length !== keys.length) {
      throw new LastSecretsError("batch_read_ambiguous", "LastDB returned an incomplete batch read.");
    }
    return results.map((item, position) => pointRow(item, keys[position]!, fields));
  };

  const writeRecord = async (
    schema: string,
    hash: string,
    fields: Record<string, unknown>,
    revision?: string,
  ) => {
    const key = { hash };
    const record = fields as FieldValues;
    const mutation: WriteItem = revision === undefined
      ? { op: "create", schema, key, record }
      : { op: "replace", schema, key, revision, record };
    let written;
    try {
      written = await sdk.write([mutation]);
    } catch (err) {
      throw mapSdkError(err);
    }
    // A node whose key may only propose answers `pending`: the record has not changed yet.
    if (written.status !== "applied") {
      throw new LastSecretsError("record_write_pending", "LastDB took the write as a proposal; the record has not changed yet.");
    }
  };

  return {
    get schemaFieldAliases() { return {...fieldProfiles}; },
    nativeBatch: newNativeBatchClient({
      read: (reads) => sdk.read(reads),
      write: (mutations) => sdk.write(mutations),
    }),
    async createRecord({ schemaHash, fields, keyHash }) {
      await writeRecord(schemaHash, keyHash, fields);
    },
    async updateRecord({ schemaHash, fields, keyHash, revision }) {
      await writeRecord(schemaHash, keyHash, fields, revision);
    },
    async queryByKey({ schemaHash, keyHash, fields }) {
      return (await readKeyBatch(schemaHash, [keyHash], fields))[0] ?? null;
    },
    async queryByKeys({ schemaHash, keys, fields }) {
      return readKeyBatch(schemaHash, [...keys], fields);
    },
  };
}

function pointRow(result: ReadResult, key: string, fields: string[]): QueryRow | null {
  if ("error" in result) {
    // not_found here means the schema name is wrong. An absent key is an empty record list.
    throw new LastSecretsError(
      result.error.code || "record_read_failed",
      `LastDB did not confirm the read of key ${key}: ${redactKnownSecretWords(result.error.message)}`,
    );
  }
  if (!("records" in result) || result.next_cursor !== null || result.records.length > 1) {
    throw new LastSecretsError("batch_read_ambiguous", `LastDB did not confirm the read of key ${key}.`);
  }
  if (result.records.length === 0) return null;
  return rowFromRecord(result.records[0]!, key, fields);
}

function rowFromRecord(row: SdkRecord, key: string, fields: string[]): QueryRow {
  if (row.key.hash !== key || row.key.range !== null || typeof row.revision !== "string" || row.revision.length === 0) {
    throw new LastSecretsError("batch_read_ambiguous", `LastDB returned another record for key ${key}.`);
  }
  const record = row.record as Record<string, unknown>;
  return {
    fields: Object.fromEntries(fields.filter((field) => Object.hasOwn(record, field)).map((field) => [field, record[field]])),
    key: { hash: key, range: null },
    revision: row.revision,
  };
}

function mapSdkError(err: unknown): Error {
  if (err instanceof LastSecretsError) return err;
  if (err instanceof SplitCallError) return mapSdkError(err.cause);
  if (err instanceof AppApiError) {
    return new LastSecretsError(
      err.code,
      `LastDB refused the request (HTTP ${err.status} ${err.code}): ${redactKnownSecretWords(err.error.message)}`,
      err,
    );
  }
  if (err instanceof NodeVersionError) {
    return new LastSecretsError(
      "node_version",
      `This LastDB node (${err.build}) serves app API ${err.reported}. This LastSecrets release needs app API ${err.expected}. ` +
        "Run `lastdb app upgrade lastsecrets` to get the LastSecrets release for this LastDB, or update LastDB.",
      err,
    );
  }
  if (err instanceof TransportError) {
    return new LastSecretsError(
      "service_unreachable",
      `LastDB is not reachable over its Unix socket (${err.message}).`,
      err,
    );
  }
  if (err instanceof ContractMismatchError) {
    // The message names the schema path that failed, never a field value.
    return new LastSecretsError("contract_mismatch", `LastDB request or reply outside the contract: ${redactKnownSecretWords(err.message)}`, err);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function redactKnownSecretWords(value: string): string {
  return value.replace(/(secret_value|value|token|password|credential)=\S+/gi, "$1=<redacted>");
}
