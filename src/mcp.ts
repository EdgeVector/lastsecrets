// The transport receives only public tool definitions and value-free receipts.
import { once } from "node:events";
import pkg from "../package.json" with { type: "json" };
import { capabilitiesFor } from "./mcp-tools.ts";

const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const serverInfo = { name: "lastsecrets", version: pkg.version };
const capabilities = { tools: { listChanged: false } };
const instructions = "Use locators only. Never submit credentials. Provisioning requires a separately authorized launch. Reconcile an uncertain outcome before any retry.";
type ObjectMap = Record<string, unknown>;

function object(o: unknown): o is ObjectMap {
  return o !== null && typeof o === "object" && !Array.isArray(o);
}

function error(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function session(args: string[]) {
  const { tools, invoke } = capabilitiesFor(args);
  let initialized = false;
  return async (message: unknown) => {
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return error(null, -32600, "Invalid request");
    }
    const { id, method, params = {} } = message;
    if (id === undefined) return; // Notifications never dispatch a method.
    if (typeof id !== "string" && !Number.isSafeInteger(id)) return error(null, -32600, "Invalid ID");
    if (!object(params)) return error(id, -32602, "Invalid parameters");
    const meta = params._meta;
    const version = object(meta) ? meta["io.modelcontextprotocol/protocolVersion"] : undefined;
    if (version !== undefined) {
      if (version !== modern) return error(id, -32022, "Unsupported protocol version");
      if (!object(meta) || !object(meta["io.modelcontextprotocol/clientInfo"])
          || !object(meta["io.modelcontextprotocol/clientCapabilities"])) {
        return error(id, -32602, "Missing client metadata");
      }
    } else if (method === "initialize" && typeof params.protocolVersion === "string") {
      const protocolVersion = legacy.includes(params.protocolVersion) ? params.protocolVersion : legacy[0];
      initialized = true;
      return { jsonrpc: "2.0", id, result: { protocolVersion, capabilities, serverInfo, instructions } };
    } else if (!initialized && method !== "ping") {
      return error(id, -32600, "Initialize first");
    }

    let result: ObjectMap;
    if (method === "ping") result = {};
    else if (method === "server/discover" && version) {
      result = { supportedVersions: [modern], capabilities, instructions };
    } else if (method === "tools/list") result = { tools };
    else if (method === "tools/call") {
      const { name, arguments: input = {} } = params;
      if (typeof name !== "string" || !object(input) || !tools.some(t => t.name === name)) {
        return error(id, -32602, "Invalid or unavailable tool");
      }
      try {
        const receipt = await invoke(name, input);
        result = { isError: "ok" in receipt && !receipt.ok, content: [{ type: "text", text: JSON.stringify(receipt) }], structuredContent: receipt };
      } catch {
        // Never serialize a thrown object, request payload, provider response or SDK diagnostic.
        const text = name === "secrets_provision"
          ? "Provisioning not confirmed. Check the destination and provider before retrying."
          : "Operation refused or unavailable. Check arguments, app binding and scope.";
        result = { isError: true, content: [{ type: "text", text }] };
      }
    } else return error(id, -32601, "Method not found");

    if (version) {
      if (method === "server/discover" || method === "tools/list") {
        result.ttlMs = 0;
        result.cacheScope = "private";
      }
      result.resultType = "complete";
      result._meta = { "io.modelcontextprotocol/serverInfo": serverInfo };
    }
    return { jsonrpc: "2.0", id, result };
  };
}

// Bound input even when the peer never sends a newline. Discard an incomplete
// frame at EOF so a disconnected client cannot accidentally launch a mutation.
export async function serve(args: string[]) {
  const dispatch = session(args);
  const frame = Buffer.alloc(64 * 1024);
  let n = 0;
  for await (const chunk of process.stdin) {
    for (const byte of chunk) {
      if (byte !== 10) {
        if (n < frame.length) frame[n] = byte;
        n = Math.min(n + 1, frame.length + 1);
        continue;
      }
      let parsed: unknown;
      if (n <= frame.length) {
        try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(0, n))); }
        catch { /* malformed frames receive a fixed parse error */ }
      }
      n = 0;
      const reply = parsed === undefined ? error(null, -32700, "Parse error") : await dispatch(parsed);
      if (reply && !process.stdout.write(JSON.stringify(reply) + "\n")) await once(process.stdout, "drain");
    }
  }
}
