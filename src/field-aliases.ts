/** App-local field aliases scoped to exact registered schema identities.
 * Field values, cursor bytes, and key values remain opaque.
 * The names are translated around each SDK `read` and `write` call.
 */
import type { ReadItem, ReadResult, WriteItem, WritePending, WriteResult } from "@lastdb/app-sdk";
export type FieldAliasProfiles = Record<string, Record<string, string>>;
type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : null;
}
function profile(value: ObjectValue, profiles: FieldAliasProfiles): Record<string, string> | undefined {
  const id = value.schema_name ?? value.schema;
  return typeof id === "string" && Object.hasOwn(profiles, id) ? profiles[id] : undefined;
}
function rename(name: string, aliases: Record<string, string>, strict: boolean): string {
  const [root, ...path] = name.split(".");
  const target = root && Object.hasOwn(aliases, root) ? aliases[root] : undefined;
  if (target) return [target, ...path].join(".");
  if (strict && !Object.values(aliases).includes(root ?? "")) throw new Error(`Unmapped local field ${name}`);
  return name;
}
function renameObject(value: ObjectValue, aliases: Record<string,string>, strict: boolean): ObjectValue {
  const names = new Set<string>();
  return Object.fromEntries(Object.entries(value).map(([name, item]) => {
    const target = rename(name, aliases, strict);
    if (names.has(target)) throw new Error(`Field alias collision at ${target}`);
    names.add(target);
    return [target, item];
  }));
}
function encodeItem(input: unknown, profiles: FieldAliasProfiles): unknown {
  if (Array.isArray(input)) return input.map((item) => encodeItem(item, profiles));
  const value = object(input);
  if (!value) return input;
  const result = {...value};
  const aliases = profile(value, profiles);
  if (aliases) {
    for (const key of ["fields", "fields_and_values", "record"]) {
      const fields = value[key];
      if (Array.isArray(fields)) result[key] = fields.map((field) => typeof field === "string" ? rename(field, aliases, true) : field);
      else if (object(fields)) result[key] = renameObject(fields as ObjectValue, aliases, true);
    }
    const expected = object(value.expected);
    if (expected && typeof expected.field === "string") result.expected = {...expected, field:rename(expected.field, aliases, true)};
  }
  for (const key of ["reads", "mutations"]) {
    if (Array.isArray(value[key])) result[key] = (value[key] as unknown[]).map((item) => encodeItem(item, profiles));
  }
  return result;
}
function decodeItem(input: unknown, profiles: FieldAliasProfiles, fallback?: Record<string,string>): unknown {
  if (Array.isArray(input)) return input.map((item) => decodeItem(item, profiles, fallback));
  const value = object(input);
  if (!value) return input;
  const aliases = profile(value, profiles) ?? fallback;
  const result = {...value};
  if (aliases) {
    const inverse = Object.fromEntries(Object.entries(aliases).map(([local, canonical]) => [canonical, local]));
    for (const key of ["fields", "record"]) {
      const fields = object(value[key]);
      if (fields) result[key] = renameObject(fields, inverse, false);
    }
  }
  for (const key of ["results", "result", "response", "rows", "records", "data", "hits"]) {
    if (value[key] !== undefined) result[key] = decodeItem(value[key], profiles, aliases);
  }
  return result;
}
/** The two SDK calls that carry field names. */
export type FieldPlane = {
  read(reads: readonly ReadItem[]): Promise<ReadResult[]>;
  write(mutations: readonly WriteItem[]): Promise<WriteResult | WritePending>;
};
export function fieldAliasPlane(inner: FieldPlane, profiles: FieldAliasProfiles = {}): FieldPlane {
  if (!Object.keys(profiles).length) return inner;
  return {
    async read(reads) {
      const results = await inner.read(encodeItem(reads, profiles) as ReadItem[]);
      return results.map((item, index) => {
        const read = object(reads[index]);
        return decodeItem(item, profiles, read ? profile(read, profiles) : undefined) as ReadResult;
      });
    },
    write: (mutations) => inner.write(encodeItem(mutations, profiles) as WriteItem[]),
  };
}
export function parseFieldAliases(input: unknown): FieldAliasProfiles | undefined {
  if (input === undefined) return undefined;
  const value = object(input);
  if (!value) throw new Error("Invalid schema field aliases in config");
  const output: FieldAliasProfiles = {};
  for (const [schema, fields] of Object.entries(value)) {
    const aliases = object(fields);
    if (!schema || !aliases || Object.values(aliases).some((name) => typeof name !== "string" || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name))) {
      throw new Error("Invalid canonical field alias in config");
    }
    const entries = Object.entries(aliases) as [string,string][];
    if (new Set(entries.map(([,name]) => name)).size !== entries.length) throw new Error("Duplicate canonical field aliases in config");
    Object.defineProperty(output, schema, {value:Object.fromEntries(entries),enumerable:true});
  }
  return output;
}
