#!/usr/bin/env bun
// CI helper for scripts/schema-values-latency.py. It reaches the node only through the SDK.
//   ci-node.ts version          the node's app API version and build; refuses a node on another app API version
//   ci-node.ts schemas          the app-owned schemas the node lists, as JSON (run on the owner socket)
//   ci-node.ts read             stdin: a JSON list of read items; stdout: the SDK results
//   ci-node.ts write            stdin: a JSON list of mutations; stdout: the SDK write result
// Run it under `lastdb dev exec`, which sets the socket and the app id. The SDK finds the socket.
import { connect, type ReadItem, type WriteItem } from "@lastdb/app-sdk";

const [op] = process.argv.slice(2);
const client = connect({ clientName: "lastsecrets", timeoutMs: 60_000 });
const stdinJson = async (): Promise<unknown> => JSON.parse(await Bun.stdin.text());

if (op === "version") {
  const version = await client.checkVersion();
  console.log(JSON.stringify({ app_api_version: version.app_api_version, build: version.build }));
} else if (op === "schemas") {
  const owned = (await client.listSchemas()).schemas.filter((schema) => schema.owner_app_id === "lastsecrets");
  console.log(JSON.stringify(owned.map((schema) => schema.name).sort()));
} else if (op === "read") {
  console.log(JSON.stringify((await client.read({ reads: await stdinJson() as ReadItem[] })).results));
} else if (op === "write") {
  console.log(JSON.stringify(await client.write({ mutations: await stdinJson() as WriteItem[] })));
} else {
  console.error("usage: ci-node.ts version|schemas|read|write");
  process.exit(2);
}
