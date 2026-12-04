// One requested operator maintenance episode on owned generated CI data.
// Uses the public SDK and ordinary CLI; records facts for manual review, not expected results.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, mkdtempSync, writeFileSync, lstatSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawnSync } from "node:child_process";

if (process.env.GITHUB_ACTIONS !== "true" || process.env.LASTDB_DEV_ACTIVE !== "1") {
  throw new Error("Run this operator capture only in its generated CI dev session");
}
const source = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const configPath = process.env.LASTSECRETS_CONFIG || join(realpathSync(process.env.LASTDB_APP_DATA), "config.json");
const configBytes = readFileSync(configPath);
const config = JSON.parse(configBytes);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const mode = process.argv[2];
if (mode === "config") {
  const phaseSource = realpathSync(process.argv[3] || source);
  const manifest = JSON.parse(readFileSync(join(phaseSource, "lastdb-app.json")));
  console.log(JSON.stringify({ config_path: configPath, config_sha256: hash(configBytes),
    configVersion: config.configVersion, schemaHash: config.schemaHash, schemaName: config.schemaName,
    indexSchemaHash: config.indexSchemaHash, indexSchemaName: config.indexSchemaName,
    schemaFieldAliases: config.schemaFieldAliases, manifest_source: phaseSource,
    schemas_sha256: hash(JSON.stringify(manifest.schemas)) }));
} else if (mode === "put") {
  const phaseSource = realpathSync(process.argv[3]);
  const [slug, label] = process.argv.slice(4);
  if (!slug || !/^[a-z0-9][a-z0-9_-]*$/.test(slug) || !label) throw new Error("Supply the owned slug and metadata label");
  const value = randomBytes(32).toString("hex");
  const result = spawnSync(join(phaseSource, "bin/registry-lastsecrets"), ["put", slug,
    "--label", label, "--provider", "ci-example", "--purpose", "release qualification", "--env", "ci", "--value-stdin"],
  { cwd: phaseSource, env: { ...process.env, OBS_SENTRY_DSN: "" }, input: Buffer.from(value + "\n"),
    timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
  const publicOutput = (bytes) => {
    const output = Buffer.from(bytes ?? "");
    const occurrences = output.toString("utf8").split(value).length - 1;
    return { bytes: output.length, sha256: hash(output), raw_generated_value_occurrences: occurrences,
      ...(occurrences ? { unsafe_output_withheld: true } : { text: output.toString("utf8") }) };
  };
  console.log(JSON.stringify({ schema: "lastsecrets.put.capture.v1", ref: `lastsecrets://${slug}`,
    stdin_sha256: hash(value + "\n"), exit_code: result.status, signal: result.signal,
    stdout: publicOutput(result.stdout), stderr: publicOutput(result.stderr) }));
  process.exitCode = result.status ?? 1;
} else if (mode === "maintenance") {
  const slugs = process.argv.slice(3);
  if (slugs.length !== 2 || slugs.some((slug) => !/^[a-z0-9][a-z0-9_-]*$/.test(slug))) {
    throw new Error("Supply the two owned generated secret slugs");
  }
  const schema = "lastsecrets/LastSecretIndex";
  if (config.indexSchemaName !== schema && config.indexSchemaHash !== schema) {
    throw new Error("The metadata schema is outside this operator scope");
  }
  const aliases = config.schemaFieldAliases?.[schema];
  const names = ["key", "payload_json", "updated_at"].map((name) => aliases?.[name]);
  if (names.some((name) => typeof name !== "string")) throw new Error("Exact installed field aliases are required");
  const [keyField, payloadField, timeField] = names;
  const report = { schema: "lastsecrets.manual-maintenance.v1", config_path: configPath,
    selected_home: process.env.LASTDB_HOME, operations: [], restoration: [] };
  const sensitive = new Set();
  const environment = { ...process.env, OBS_SENTRY_DSN: "" };
  const canonical = (value) => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
  const recordHash = (record) => record ? hash(JSON.stringify(canonical(record))) : null;
  function call(args, input) {
    return spawnSync(join(source, "bin/registry-lastsecrets"), args, {
      cwd: source, env: environment, input, timeout: 120_000, maxBuffer: 2 * 1024 * 1024,
    });
  }
  function safeOutput(bytes) {
    const output = Buffer.from(bytes ?? "");
    const occurrences = [...sensitive].reduce((total, value) => total +
      (output.toString("utf8").split(value).length - 1), 0);
    return { bytes: output.length, sha256: hash(output), raw_generated_token_occurrences: occurrences,
      ...(occurrences ? { unsafe_output_withheld: true } : { text: output.toString("utf8") }) };
  }
  function capture(label, args, input) {
    const result = call(args, input);
    const observed = { operation: label, exit_code: result.status, signal: result.signal,
      stdout: safeOutput(result.stdout), stderr: safeOutput(result.stderr),
      ...(result.error ? { transport_error: result.error.constructor.name } : {}) };
    report.operations.push(observed);
    return observed;
  }
  async function valueDigests() {
    return Promise.all(slugs.map((slug) => new Promise((done) => {
      execFile(join(source, "bin/registry-lastsecrets"), ["get", slug], {
        cwd: source, env: environment, timeout: 120_000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer",
      }, (error, stdout) => {
        const output = Buffer.from(stdout ?? "");
        if (!error && output.length) {
          const value = output.toString("utf8").replace(/\n$/, "");
          if (value) sensitive.add(value);
        }
        done({ ref: `lastsecrets://${slug}`, exit_code: error ? (typeof error.code === "number" ? error.code : null) : 0,
          stdout_sha256: hash(output), bytes: output.length });
      });
    })));
  }
  const { connect } = await import("@lastdb/app-sdk");
  const client = await connect({ appId: "lastsecrets", requireApiVersion: 0, timeoutMs: 30_000 });
  async function readRow(key) {
    const result = await client.read([{ schema, key: { hash: key, range: null }, limit: 2 }]);
    const item = result[0];
    if (result.length !== 1 || !item || "error" in item || item.next_cursor !== null || item.records.length > 1) {
      throw new Error("The exact metadata row read is unconfirmed");
    }
    if (!item.records.length) return null;
    const row = item.records[0];
    if (row.key.hash !== key || row.key.range !== null || typeof row.revision !== "string" || !row.revision) {
      throw new Error("The metadata row identity is outside this operator scope");
    }
    return row;
  }
  async function mutate(item) {
    const reply = await client.write([item]);
    if (reply.status !== "applied" || reply.written !== 1 || reply.revisions.length !== 1 || !reply.revisions[0]) {
      throw new Error("The metadata maintenance write has no exact acknowledgement");
    }
    return reply.revisions[0];
  }
  async function episode(key, label) {
    const original = await readRow(key);
    const entry = { scope: label, key, originally_present: original !== null,
      original_metadata_sha256: recordHash(original?.record), value_digests_before: await valueDigests() };
    report.operations.push(entry);
    let revision, failure;
    try {
      // The operator intentionally edits the owned metadata String through the public API.
      // No source mutation, fake transport, fixed reply or expected-outcome assertion is used.
      const record = { [keyField]: key, [payloadField]: randomBytes(12).toString("hex"),
        [timeField]: new Date().toISOString() };
      entry.edit_write_started = true;
      revision = await mutate({ op: original ? "replace" : "create", schema,
        key: { hash: key, range: null }, record,
        ...(original ? { revision: original.revision } : {}) });
      entry.edited_metadata_sha256 = recordHash((await readRow(key))?.record);
      capture(`${label}: list`, ["list"]);
      capture(`${label}: search`, ["search", "ci-example"]);
      capture(`${label}: admin-slice`, ["admin-slice"]);
      const value = randomBytes(32).toString("hex");
      sensitive.add(value);
      entry.attempted_value_stdin_sha256 = hash(value + "\n");
      capture(`${label}: put`, ["put", slugs[0], "--label", "Maintenance input", "--provider", "ci-example",
        "--purpose", "release qualification", "--env", "ci", "--value-stdin"], Buffer.from(value + "\n"));
      entry.value_digests_after = await valueDigests();
      entry.metadata_after_commands_sha256 = recordHash((await readRow(key))?.record);
    } catch (error) { failure = error; }
    finally {
      if (revision) {
        try {
          // Only replace/delete the exact revision this episode wrote. Never overwrite a changed row.
          await mutate({ op: original ? "replace" : "delete", schema, key: { hash: key, range: null },
            revision, ...(original ? { record: original.record } : {}) });
          const restored = await readRow(key);
          report.restoration.push({ scope: label, completed: true,
            present: restored !== null, metadata_sha256: recordHash(restored?.record), value_digests: await valueDigests() });
        } catch (error) {
          report.restoration.push({ scope: label, completed: false, error_type: error.constructor.name });
          throw failure ? new AggregateError([failure, error], "Maintenance and exact restoration failed") : error;
        }
      } else if (entry.edit_write_started) report.restoration.push({ scope: label, completed: false,
        reason: "edit_write_unconfirmed; no unsafe restoration was attempted" });
    }
    if (failure) throw failure;
  }
  let work, workIdentity, failure;
  try {
    const bucket = `__bucket_${String(createHash("sha256").update(slugs[0]).digest()[0] % 32).padStart(2, "0")}__`;
    await episode("__all__", "present root maintenance");
    await episode(bucket, "present bucket maintenance");
    work = mkdtempSync(join(process.env.TMPDIR, "lastsecrets-guard-capture-"));
    workIdentity = lstatSync(work);
    const first = `ghp_${randomBytes(20).toString("hex")}`;
    const second = `ghp_${randomBytes(20).toString("hex")}`;
    sensitive.add(first);
    sensitive.add(second);
    const text = `${first} ${second} ${first}\n`;
    writeFileSync(join(work, "credential-review.txt"), text, { mode: 0o600, flag: "wx" });
    report.guard_input = { distinct_generated_tokens: 2, total_occurrences: 3, bytes: Buffer.byteLength(text),
      sha256: hash(text) };
    capture("guard: repeated and neighboring credentials", ["guard", join(work, "credential-review.txt")]);
  } catch (error) {
    failure = error;
    report.failure = { type: error.constructor.name };
  } finally {
    if (work) {
      try {
        const current = lstatSync(work);
        if (current.isSymbolicLink() || current.uid !== process.getuid() ||
            current.dev !== workIdentity.dev || current.ino !== workIdentity.ino) {
          throw new Error("The owned guard input directory was replaced");
        }
        unlinkSync(join(work, "credential-review.txt"));
        rmdirSync(work);
        report.guard_input_cleanup = "removed";
      } catch (error) {
        report.guard_input_cleanup = "failed";
        failure = failure ? new AggregateError([failure, error], "Maintenance and owned cleanup failed") : error;
      }
    }
    console.log(JSON.stringify(report));
  }
  if (failure) throw new Error("Manual maintenance capture could not complete; review its value-free report");
} else {
  throw new Error("Usage: capture-maintenance.mjs config|put|maintenance [PHASE_SOURCE|OWNED_SLUGS]");
}
