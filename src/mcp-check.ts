// A single disposable object. Only the S3 endpoint receives signed requests.
import { createHash, randomBytes } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { getSecret } from "./storage.ts";
import { reserve, type Store } from "./mcp-r2.ts";

type Probe = { destination: string; account: string; bucket: string; host: string };
const digest = (data: Buffer) => createHash("sha256").update(data).digest();

async function signingClient(store: Store, scope: Probe, endpoint: string) {
  const row = await getSecret(store.client, store.config, scope.destination);
  if (row.slug !== scope.destination || row.provider !== "cloudflare" || row.environment !== "dev"
      || row.label !== "R2 DEV object access" || !row.purpose.startsWith("Object access for " + scope.bucket + " until ")) {
    throw Error();
  }
  const saved = JSON.parse(row.secretValue);
  if (saved.endpoint !== endpoint || typeof saved.access_key_id !== "string"
      || !/^[a-f0-9]{32}$/.test(saved.access_key_id)
      || typeof saved.secret_access_key !== "string" || !/^[a-f0-9]{64}$/.test(saved.secret_access_key)) {
    throw Error();
  }
  return new AwsClient({ accessKeyId: saved.access_key_id, secretAccessKey: saved.secret_access_key,
    region: "auto", service: "s3", retries: 0 });
}

async function read(url: string, expected?: Buffer) {
  // Independent public GET. No bypass request header, query string or cache purge.
  const reply = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
  try {
    const status = reply.headers.get("cf-cache-status")?.toUpperCase() ?? "";
    if (reply.status !== (expected ? 200 : 404) || reply.headers.has("age")
        || !["", "BYPASS", "DYNAMIC"].includes(status)) throw Error();
    if (!expected) return;
    const reader = reply.body?.getReader();
    if (!reader) throw Error();
    try {
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > expected.length
            || !expected.subarray(offset, offset + value.length).equals(value)) throw Error();
        offset += value.length;
      }
      if (offset !== expected.length) throw Error();
    } finally { reader.releaseLock(); }
  } finally { await reply.body?.cancel(); }
}

// Require the specific S3 checksum error. An auth, routing or generic
// bad-request failure provides no evidence of content validation.
async function requireDigestRefusal(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw Error();
  try {
    if (response.status !== 400) throw Error();
    const buffer = Buffer.alloc(8192);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > buffer.length) throw Error();
      buffer.set(value, n);
      n += value.length;
    }
    if (!/<Error(?:\s[^>]*)?>\s*<Code>(?:BadDigest|XAmzContentSHA256Mismatch)<\/Code>/.test(
      buffer.toString("utf8", 0, n))) throw Error();
  } finally { await reader.cancel(); }
}

export async function checkR2(store: Store, scope: Probe) {
  const endpoint = "https://" + scope.account + ".r2.cloudflarestorage.com";
  const client = await signingClient(store, scope, endpoint);
  // Leave the marker in place even after a timeout. No blind replay on reconnect.
  reserve(store.directory, "probe/" + scope.account + "/" + scope.bucket);
  const path = "/provider-proof-only/" + randomBytes(16).toString("hex") + "/latest";
  const url = endpoint + "/" + scope.bucket + path;
  const publicUrl = "https://" + scope.host + path;
  const first = randomBytes(64);
  const second = Buffer.from(first);
  second[0] ^= 1;
  const start = performance.now();
  let requests = 0;
  let stage = "initial_miss";

  async function put(data: Buffer, etag?: string, outcome: "accept" | "collision" | "bad_digest" = "accept") {
    const hash = digest(data);
    requests++;
    const response = await client.fetch(url, {
      method: "PUT", body: new Uint8Array(data), redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: {
        "x-amz-content-sha256": hash.toString("hex"), "x-amz-checksum-sha256": (outcome === "bad_digest" ? digest(first) : hash).toString("base64"),
        ...(etag ? { "if-match": etag } : { "if-none-match": "*" }),
      },
    });
    if (outcome === "bad_digest") return requireDigestRefusal(response);
    await response.body?.cancel();
    if (response.status !== (outcome === "collision" ? 412 : 200)) throw Error();
  }

  async function head(data: Buffer) {
    requests++;
    const response = await client.fetch(url, {
      method: "HEAD", headers: { "x-amz-checksum-mode": "ENABLED" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    const tag = response.headers.get("etag");
    if (response.status !== 200 || response.headers.get("content-length") !== String(data.length)
        || response.headers.get("x-amz-checksum-sha256") !== digest(data).toString("base64")
        || !tag || !/^"[a-f0-9]{32}"$/i.test(tag)) throw Error();
    return tag;
  }

  const observe = async (expected?: Buffer) => { requests++; await read(publicUrl, expected); };
  const timing = () => ({ requests, elapsedMs: Math.ceil(performance.now() - start) });
  try {
    await observe();
    stage = "wrong_digest";
    // Sign the actual second body while supplying the first body's checksum.
    // Both bodies are exactly 64 bytes. The key must still be absent.
    await put(second, undefined, "bad_digest");
    stage = "absent_after_refusal";
    await observe();
    stage = "create";
    await put(first);
    stage = "initial_head";
    const tag = await head(first);
    stage = "create_visibility";
    await observe(first);
    stage = "create_collision";
    await put(second, undefined, "collision");
    stage = "conditional_update";
    await put(second, tag);
    stage = "update_visibility";
    await observe(second);
    stage = "stale_update";
    await put(first, tag, "collision");
    stage = "final_head";
    if (await head(second) === tag) throw Error();
    stage = "final_visibility";
    await observe(second);
    return { ok: true, checksumRefusal: true, ...timing() };
  } catch {
    return { ok: false, stage, ...timing() };
  }
}
