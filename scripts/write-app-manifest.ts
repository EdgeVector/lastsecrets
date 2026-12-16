#!/usr/bin/env bun
// Write the schemas the installer places into lastdb-app.json.
// A registry app lists every schema, with every field typed (decision A8).
// The list is the canonical definition. This reads source definitions only.
// It never contacts a node or Schema Service, and it does not declare schemas.
import { LASTDB_APP_API_VERSION, type DatabasesSchema, type SchemaFieldValueType } from "@lastdb/app-sdk";
import type { FieldType } from "../src/schema.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalSchema } from "../src/canonical-vocabulary.ts";
import { LAST_SECRET_INDEX_SCHEMA, LAST_SECRET_SCHEMA, lastSecretIndexSchema, lastSecretSchema } from "../src/schema.ts";

const path = fileURLToPath(new URL("../lastdb-app.json", import.meta.url));
const packagePath = fileURLToPath(new URL("../package.json", import.meta.url));
const manifest = JSON.parse(readFileSync(path, "utf8"));
const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
manifest.version = pkg.version;
// The one app API version LastDB binds; any other value is refused with version_mismatch.
manifest.app_api_version = LASTDB_APP_API_VERSION;
const schemaNames = [LAST_SECRET_SCHEMA, LAST_SECRET_INDEX_SCHEMA];
manifest.access = { read: schemaNames, write: [...schemaNames], extensions: [] };

function fieldType(value: FieldType): SchemaFieldValueType {
  if (typeof value === "string") return value === "String" ? "string" : "date_time";
  if ("Array" in value) return { array: fieldType(value.Array) };
  return { object: Object.fromEntries(Object.entries(value.Object).map(([name, type]) => [name, fieldType(type)])) };
}

manifest.schemas = [lastSecretSchema, lastSecretIndexSchema].map(({ schema }): DatabasesSchema => {
  const source = canonicalSchema(schema);
  return {
    name: source.name,
    descriptive_name: source.descriptive_name,
    purpose_statement: source.purpose_statement,
    record_keys: source.record_keys,
    fields: Object.fromEntries(source.fields.map((name) => {
      const type = source.field_types[name];
      if (!type) throw new Error(`${source.name} has an untyped field: ${name}`);
      return [name, {
        type: fieldType(type),
        description: source.field_descriptions[name],
        classifications: source.field_classifications?.[name],
        version: source.field_versions?.[name],
      }];
    })),
  };
});
writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
console.log(`Updated LastSecrets manifest with ${manifest.schemas.length} canonical owned schemas.`);
