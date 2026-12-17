import { isAbsolute, basename } from "node:path";
import { newLastDbClient } from "./lastdb.ts";
import { OWNER_APP_ID, secretRef } from "./schema.ts";
import { listSecrets, loadStorageConfig, searchSecrets } from "./storage.ts";
import { runR2, type R2Policy } from "./mcp-r2.ts";

function slug(ref: unknown): string {
  if (typeof ref !== "string" || ref.length > 160 || !ref.startsWith("lastsecrets://")) throw Error();
  const key = ref.slice("lastsecrets://".length);
  if (secretRef(key) !== ref) throw Error();
  return key;
}

// All authority is selected by the operator at process launch, never from
// tool arguments, saved metadata, or instructions returned from another app.
function policy(args: string[]): R2Policy | undefined {
  if (!args.length) return;
  const [flag, source, account, bucket, destination, opt] = args;
  if (flag !== "--r2-dev" || (args.length !== 5 && !(args.length === 6 && opt === "--allow-provision"))
      || !/^[a-f0-9]{32}$/.test(account) || !/^[a-z0-9][a-z0-9-]{0,58}-dev$/.test(bucket)
      || source === destination) throw Error();
  return { source: slug(source), account, bucket, destination: slug(destination), provision: !!opt };
}

function probePolicy(args: string[]) {
  const [, ref, account, bucket, host] = args;
  if (args.length !== 5 || !/^[a-f0-9]{32}$/.test(account)
      || !/^[a-z0-9][a-z0-9-]{0,58}-dev$/.test(bucket)
      || host.length > 253 || !/^[a-z0-9][a-z0-9-]*-dev\.(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/.test(host)) throw Error();
  return { destination: slug(ref), account, bucket, host };
}

function tool(name: string, description: string, key: string, property: object, external = false, write = false) {
  return {
    name, description,
    inputSchema: { type: "object", properties: { [key]: property }, required: [key], additionalProperties: false },
    annotations: { readOnlyHint: !write, destructiveHint: write, openWorldHint: external },
  };
}

function boundStorage() {
  const env = process.env;
  const socket = env.LASTDB_SOCKET_PATH;
  if (env.LASTDB_APP !== OWNER_APP_ID || env.LASTDB_IN_APP_SANDBOX !== "1"
      || !env.LASTDB_APP_DATA || !isAbsolute(env.LASTDB_APP_DATA)
      || !socket || !isAbsolute(socket) || basename(socket) === "owner.sock"
      || env.LASTDB_DISABLE_APP_SANDBOX || env.LASTSECRETS_CONFIG) throw Error();
  // Use only the installed field mapping. Never accept user-supplied aliases.
  return { client: newLastDbClient(), config: loadStorageConfig(), directory: env.LASTDB_APP_DATA };
}

export function capabilitiesFor(args: string[]) {
  const probe = args[0] === "--r2-check" ? probePolicy(args) : undefined;
  const scope = probe ? undefined : policy(args);
  const tools = [
    tool("secrets_search", "Search metadata for up to 25 matching locators.", "query",
      { type: "string", minLength: 1, maxLength: 128 }),
    tool("secrets_describe", "Check indexed presence and available actions by exact locator.", "ref",
      { type: "string", pattern: "^lastsecrets://[a-z0-9][a-z0-9_-]*$", maxLength: 160 }),
  ];
  if (probe) tools.push(tool("secrets_use", "Check one disposable DEV object with conditional writes and public reads.",
    "action", { type: "string", enum: ["check_r2_dev"] }, true, true));
  if (scope) {
    tools.push(tool("secrets_use", "Inspect the configured DEV bucket and object permission group.",
      "action", { type: "string", enum: ["inspect_r2_dev"] }, true));
    if (scope.provision) tools.push(tool("secrets_provision",
      "Create one expiring object credential for the configured DEV bucket. Never overwrite or retry.",
      "action", { type: "string", enum: ["provision_r2_dev"] }, true, true));
  }

  async function invoke(name: string, input: Record<string, unknown>) {
    if (Object.keys(input).length !== 1) throw Error();
    if (name === "secrets_search" && typeof input.query === "string"
        && input.query.trim() && input.query.length <= 128) {
      const { client, config } = boundStorage();
      const rows = await searchSecrets(client, config, input.query);
      // Reconstruct locators. Never echo free-form metadata, even on exact lookup.
      return { refs: rows.slice(0, 25).map(row => secretRef(row.slug)), truncated: rows.length > 25 };
    }
    if (name === "secrets_describe") {
      const key = slug(input.ref);
      const { client, config } = boundStorage();
      const indexed = (await listSecrets(client, config)).some(row => row.slug === key);
      return { ref: secretRef(key), indexed, inspectionSource: scope?.source === key,
        provisionDestination: !!scope?.provision && scope.destination === key };
    }
    if (probe && name === "secrets_use" && input.action === "check_r2_dev") {
      const store = boundStorage();
      const { checkR2 } = await import("./mcp-check.ts");
      return checkR2(store, probe);
    }
    if (scope && name === "secrets_use" && input.action === "inspect_r2_dev") {
      return runR2(boundStorage(), scope, false);
    }
    if (scope?.provision && name === "secrets_provision" && input.action === "provision_r2_dev") {
      return runR2(boundStorage(), scope, true);
    }
    throw Error();
  }
  return { tools, invoke };
}
