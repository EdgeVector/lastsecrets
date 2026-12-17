// Cloudflare account token management. Never log a request, raw response,
// credential, provider error, token identifier or storage exception.
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { LastDbClient } from "./lastdb.ts";
import { LAST_SECRET_SCHEMA, secretRef } from "./schema.ts";
import { getSecret, listSecrets, putSecret, SECRET_FIELDS } from "./storage.ts";

export type R2Policy = {
  account: string; bucket: string; source: string; destination: string; provision: boolean;
};
export type Store = { client: LastDbClient; config: Config; directory: string };
type Obj = Record<string, unknown>;
const group = "Workers R2 Storage Bucket Item Write";
const idPattern = /^[a-f0-9]{32}$/;

function object(o: unknown): Obj {
  if (o === null || typeof o !== "object" || Array.isArray(o)) throw Error();
  return o as Obj;
}

function single(items: unknown): Obj {
  if (!Array.isArray(items) || items.length !== 1) throw Error();
  return object(items[0]);
}

function sha256(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function provider(account: string, bearer: string) {
  if (!/^[A-Za-z0-9_-]{20,512}$/.test(bearer)) throw Error();
  return async (path: string, body?: Obj) => {
    const reply = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error", signal: AbortSignal.timeout(12_000),
    });
    if (!reply.ok) throw Error();
    const envelope = object(await reply.json());
    if (envelope.success !== true) throw Error();
    if (path === "/tokens" && !body && envelope.result_info != null) {
      const info = object(envelope.result_info);
      if (!Array.isArray(envelope.result) || (info.total_pages !== undefined && info.total_pages !== 1 && info.total_pages !== 0)
          || (info.total_count !== undefined && info.total_count !== envelope.result.length)) throw Error();
    }
    return envelope.result;
  };
}

// This durable, value-free marker intentionally survives a crash or a lost
// POST reply. Reconcile in the provider before clearing it manually.
export function reserve(directory: string, resource: string) {
  const fd = openSync(join(directory, "r2-issue-" + sha256(resource)), "wx", 0o600);
  closeSync(fd);
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function checkPolicy(token: Obj, resource: string, permission: string, expires: number) {
  const rule = single(token.policies);
  const resources = object(rule.resources);
  const expiry = typeof token.expires_on === "string" ? Date.parse(token.expires_on) : NaN;
  if (token.status !== "active" || rule.effect !== "allow" || Object.keys(resources).length !== 1
      || resources[resource] !== "*" || single(rule.permission_groups).id !== permission
      || !(expiry > Date.now() && expiry <= expires)) throw Error();
}

export async function runR2(store: Store, scope: R2Policy, issue: boolean) {
  const { client, config, directory } = store;
  const { account, bucket, source, destination } = scope;
  if (issue && !scope.provision) throw Error();
  const index = await listSecrets(client, config);
  if (!index.some(row => row.slug === source)) throw Error();
  if (issue && (index.some(row => row.slug === destination) || await client.queryByKey({
    schemaHash: LAST_SECRET_SCHEMA, keyHash: destination, fields: SECRET_FIELDS,
  }))) throw Error();

  const auth = await getSecret(client, config, source);
  if (auth.slug !== source) throw Error();
  const api = provider(account, auth.secretValue.trim());
  const base = "/r2/buckets/" + bucket;
  const target = object(await api(base));
  if (target.name !== bucket || (target.jurisdiction ?? "default") !== "default") throw Error();
  if (object(await api(base + "/domains/managed")).enabled !== false) throw Error();
  const groups = await api("/tokens/permission_groups?name=" + encodeURIComponent(group));
  if (!Array.isArray(groups)) throw Error();
  const permission = single(groups.filter(g => object(g).name === group)).id;
  if (typeof permission !== "string" || !idPattern.test(permission)) throw Error();
  const ref = secretRef(destination);
  if (!issue) return { bucket, managedPublicAccess: false, permissionAvailable: true, destination: ref };

  // One account-owned S3 object policy, one default-jurisdiction bucket.
  const resource = "com.cloudflare.edge.r2.bucket." + account + "_default_" + bucket;
  const expires = Math.floor(Date.now() / 1000 + 86400) * 1000;
  const expires_on = new Date(expires).toISOString().replace(".000Z", "Z");
  const name = "lastsecrets-dev-" + sha256(resource).slice(0, 24);
  const existing = await api("/tokens");
  if (!Array.isArray(existing) || existing.some(t => typeof object(t).name !== "string" || object(t).name === name)) throw Error();
  reserve(directory, resource);
  const issued = object(await api("/tokens", {
    name, expires_on,
    policies: [{ effect: "allow", resources: { [resource]: "*" }, permission_groups: [{ id: permission }] }],
  }));
  if (typeof issued.id !== "string" || !idPattern.test(issued.id)
      || typeof issued.value !== "string" || !issued.value.length) throw Error();
  checkPolicy(issued, resource, permission, expires);
  const value = JSON.stringify({
    access_key_id: issued.id, secret_access_key: sha256(issued.value),
    endpoint: "https://" + account + ".r2.cloudflarestorage.com",
  });
  await putSecret(client, config, {
    slug: destination, label: "R2 DEV object access", environment: "dev",
    provider: "cloudflare", purpose: "Object access for " + bucket + " until " + expires_on, value,
  }, "create");
  const saved = await getSecret(client, config, destination);
  if (saved.slug !== destination || saved.secretValue !== value
      || !(await listSecrets(client, config)).some(row => row.slug === destination)) throw Error();
  return { bucket, ref, expires_on, created: true, readBack: true };
}
