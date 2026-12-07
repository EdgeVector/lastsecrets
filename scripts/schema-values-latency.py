#!/usr/bin/env python3
"""Hosted-CI latency for the actual CLI. Each app version runs on its own fresh `lastdb dev` node.

Old app vs new app: both arms run the same released LastDB (the newest stable in CI). Each arm is one `lastdb dev` session
(one node holds one version of an app). The script reaches a node only through the `lastdb` command and
the SDK (scripts/ci-node.ts): it builds no socket path and calls no raw route.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import stat
import statistics
import subprocess
import time

OPERATIONS = ("get", "create", "update", "list", "search", "admin_slice")
SECRET_FIELDS = ("slug", "label", "provider", "purpose", "environment", "secret_value", "created_at", "updated_at")
SUMMARY_FIELDS = ("key", "payload_json", "updated_at")
# The metadata list rows of src/index-rows.ts: the root row, then 32 bucket rows.
# An app before the buckets writes only the root row.
SUMMARY_ROOT = "__all__"
SUMMARY_KEYS = (SUMMARY_ROOT,) + tuple(f"__bucket_{bucket:02d}__" for bucket in range(32))


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def save(path, value):
    path.write_text(json.dumps(value, sort_keys=True, indent=2) + "\n")


def audit_output(output, records):
    require(output.is_dir() and not output.is_symlink(), "The retained output directory is absent or unsafe")
    files = []
    # Fixed depth two: the owned result files and one level of arm directories.
    for entry in output.iterdir():
        require(not entry.is_symlink(), "A retained path is a symlink")
        if entry.is_file():
            files.append(entry)
        else:
            require(entry.is_dir() and entry.name.startswith("pair-"), "An unexpected retained directory exists")
            for child in entry.iterdir():
                require(child.is_file() and not child.is_symlink(), "A nested retained path is not an ordinary file")
                files.append(child)
    require(files, "There is no measurement output to retain")
    prefixes = [value(index, generation)[:16].encode() for generation in (0, 1) for index in range(records * 2)]
    for path in files:
        require(path.stat().st_size <= 10 * 1024 * 1024, "A retained file exceeds the bounded review size")
        with path.open("rb") as stream:
            tail = b""
            while chunk := stream.read(1024 * 1024):
                combined = tail + chunk
                require(not any(prefix in combined for prefix in prefixes), "Generated value bytes appear in output; do not upload it")
                tail = combined[-15:]
    print(f"Retained output check passed for {len(files)} files. No generated value prefix appears.")


def value(index, generation=0):
    # Public generated workload bytes, never credentials from a user or service.
    return hashlib.sha256(f"lastsecrets-ci/{generation}/{index}".encode()).hexdigest() * 64


def slug(index):
    return f"ci-record-{index:06d}"


def command(binary, node, config, verb, *arguments, payload=None, allow_failure=False, operation=None):
    if operation is not None:
        cpu_before = resource.getrusage(resource.RUSAGE_CHILDREN)
    started = time.perf_counter_ns()
    result = subprocess.run([str(binary), verb, *arguments, "--config", str(config)],
                            input=payload, text=True, capture_output=True,
                            env=node.cli_environment(config), timeout=120)
    elapsed = (time.perf_counter_ns() - started) / 1e6
    if operation is not None:
        cpu_after = resource.getrusage(resource.RUSAGE_CHILDREN)
        observation = {"operation": operation, "elapsed_ms": elapsed,
            "waited_child_cpu_ms": 1000 * (cpu_after.ru_utime + cpu_after.ru_stime
                - cpu_before.ru_utime - cpu_before.ru_stime)}
        # No arguments, output, or generated value bytes enter this file.
        with (config.parent / "cli-observations.jsonl").open("a") as stream:
            stream.write(json.dumps(observation, sort_keys=True) + "\n")
    # CLI output can contain a generated value. Never copy it into an error or log.
    if result.returncode and verb == "init":
        # This control command never fetches value bytes. The output audit
        # still checks this file before any artifact upload.
        (config.parent / f"failed-{verb}.stderr").write_text(result.stderr)
    if result.returncode and verb == "delete":
        try:
            receipt = json.loads(result.stdout)
            status = {key: receipt[key] for key in ("code", "delete_outcome", "metadata_cleanup", "post_read")
                      if isinstance(receipt.get(key), str) and re.fullmatch(r"[a-z_]{1,50}", receipt[key])}
        except (ValueError, TypeError, AttributeError):
            status = {}
        save(config.parent / "delete-status.json", status)
    require(result.returncode == 0 or allow_failure, f"Actual CLI {verb} failed; no value is retained in this error")
    return result, elapsed


def put(binary, node, config, index, generation=0, operation=None):
    return command(binary, node, config, "put", slug(index), "--label", slug(index),
                   "--provider", "ci-example", "--purpose", "generated CI record", "--env", "ci",
                   "--value-stdin", payload=value(index, generation), operation=operation)[1]


def listed(text, expected):
    lines = [line for line in text.splitlines() if line]
    require(len(lines) == len(expected) and {line.split("\t")[0] for line in lines} == expected,
            "The complete metadata membership differs")
    require(all("value=<redacted>" in line for line in lines), "A metadata result lacks its redaction marker")


def schemas(config):
    cfg = json.loads(config.read_text())
    aliases = cfg.get("schemaFieldAliases", {})
    return aliases, cfg["schemaHash"], cfg["indexSchemaHash"]


def read_records(node, reads):
    results = node.read(reads)
    require(isinstance(results, list) and len(results) == len(reads), "The known-key read batch is incomplete")
    for read, result in zip(reads, results):
        require(isinstance(result, dict) and not result.get("error")
                and isinstance(result.get("records"), list) and "next_cursor" in result and result["next_cursor"] is None
                and len(result["records"]) <= 1, "An exact known-key read is incomplete or ambiguous")
        for row in result["records"]:
            require(isinstance(row, dict) and row.get("key") == read["key"]
                    and isinstance(row.get("record"), dict)
                    and isinstance(row.get("revision"), str) and re.fullmatch(r"[a-f0-9]{64}", row["revision"])
                    and "file" in row and (row["file"] is None or isinstance(row["file"], dict)),
                    "A known-key read returned an invalid record")
    return results


def snapshot(node, config, expected, absent=()):
    aliases, record_schema, summary = schemas(config)
    requests = [(record_schema, key, SECRET_FIELDS) for key in expected] + [(summary, key, SUMMARY_FIELDS) for key in SUMMARY_KEYS]
    requests.extend((record_schema, key, SECRET_FIELDS) for key in absent)
    reads = [{"schema": schema, "key": {"hash": key, "range": None}, "limit": 2} for schema, key, _ in requests]
    records, members = {}, {}
    for start in range(0, len(reads), 64):
        for offset, item in enumerate(read_records(node, reads[start:start + 64])):
            schema, key, declared_fields = requests[start + offset]
            result = item["records"]
            summary_row = schema == summary
            if key in absent and schema == record_schema:
                require(result == [], "A deleted key still returns a record")
                continue
            if summary_row and result == []:
                # A home has only the summary rows that an app wrote.
                continue
            require(len(result) == 1, "A known record is absent or ambiguous")
            row = result[0]
            fields = row["record"]
            require(set(fields) == {aliases.get(schema, {}).get(field, field) for field in declared_fields},
                    "A known record lacks declared fields")
            if summary_row:
                name = aliases.get(summary, {}).get("payload_json", "payload_json")
                members[key] = sorted(item["slug"] for item in json.loads(fields[name]))
            else:
                name = aliases.get(record_schema, {}).get("secret_value", "secret_value")
                require(fields[name] == {"value": expected[key]}, "A complete generated value differs")
            # Reopen and repeated setup must keep the values, revision and attached file.
            # Only a hash of the values is kept: generated value bytes never enter the output.
            records[f"{schema}/{key}"] = {
                "fields_sha256": hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest(),
                "revision": row["revision"], "file": row["file"]}
    # Each known slug is in exactly one summary row.
    listed = [item for key in SUMMARY_KEYS for item in members.get(key, [])]
    require(len(listed) == len(set(listed)) == len(expected) and set(listed) == set(expected),
            "The maintained metadata summary differs")
    records["summary-root"] = members.get(SUMMARY_ROOT)
    return records


def move_to_root(node, config, slugs):
    """Give the fresh home the root-row state of an existing home for these slugs.

    One native batch removes each entry from its bucket row and creates the root
    row with them, the state an app before the buckets leaves. The actual app must
    then list, update, and delete these entries through the root row.
    """
    aliases, _, summary = schemas(config)
    name = lambda field: aliases.get(summary, {}).get(field, field)
    reads = [{"schema": summary, "key": {"hash": key, "range": None}, "limit": 2} for key in SUMMARY_KEYS]
    results = read_records(node, reads)
    rows, revisions = {}, {}
    for key, item in zip(SUMMARY_KEYS, results):
        if item["records"]:
            row = item["records"][0]
            rows[key] = json.loads(row["record"][name("payload_json")])
            revisions[key] = row["revision"]
    require(SUMMARY_ROOT not in rows, "A fresh home of this app already has a root summary row")
    now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    wanted, moved, mutations = set(slugs), [], []

    def mutation(key, mutation_type, entries):
        fields = {name("key"): key, name("updated_at"): now,
                  name("payload_json"): json.dumps(entries, separators=(",", ":"))}
        base = {"schema": summary, "key": {"hash": key, "range": None}}
        revision = revisions.get(key)
        require(mutation_type == "create" or isinstance(revision, str), "The root move lacks a record revision")
        return {**base, "op": "create" if mutation_type == "create" else "replace", "record": fields,
                **({"revision": revision} if mutation_type != "create" else {})}
    for key, entries in rows.items():
        kept = [entry for entry in entries if entry["slug"] not in wanted]
        if len(kept) != len(entries):
            moved.extend(entry for entry in entries if entry["slug"] in wanted)
            mutations.append(mutation(key, "update", kept))
    require(sorted(entry["slug"] for entry in moved) == sorted(wanted), "A selected summary entry is absent")
    mutations.append(mutation(SUMMARY_ROOT, "create", sorted(moved, key=lambda entry: entry["slug"])))
    written = node.write(mutations)
    revisions = written.get("revisions")
    require(written.get("status") == "applied" and written.get("written") == len(mutations) and isinstance(revisions, list)
            and len(revisions) == len(mutations)
            and all(isinstance(revision, str) and re.fullmatch(r"[a-f0-9]{64}", revision) for revision in revisions),
            "The root summary setup was not acknowledged")


def require_cloud_off(node, output, phase):
    # `lastdb status --json` reports whether this home is on cloud sync: no saved connection, no environment,
    # no payment hold, no error. A `lastdb dev` node syncs through the local relay of its session, which holds
    # the accepted-write captures and the per-database progress of that relay only.
    cloud = node.status().get("cloud_sync")
    fields = ("connected", "environment", "captures_accepted", "payment_hold", "last_error")
    require(isinstance(cloud, dict) and cloud.get("connected") is False and cloud.get("environment") is None
            and cloud.get("payment_hold") is False and cloud.get("last_error") is None,
            "The generated comparison node must keep cloud backup off")
    save(output / f"cloud-off-{phase}.json", {key: cloud.get(key) for key in fields})


def validate_cleanup(receipt):
    """The scoped completion receipt of `lastdb admin storage cleanup --wait --json`."""
    if (receipt.get("phase") != "complete" or receipt.get("complete") is not True
            or receipt.get("scope") != "already_deleted_records_in_active_main_and_cas_stores"
            or receipt.get("backup_copies_excluded") is not True
            or receipt.get("live_cas_orphan_repair_included") is not False
            or receipt.get("last_error") is not None):
        raise RuntimeError("cleanup lacks a scoped completion receipt")
    for name in ("main", "cas"):
        state = receipt[name]
        if state["tiered_runs"] or state["merging_runs"] or state["held_retired_bytes"]:
            raise RuntimeError(f"cleanup completed with unfinished {name} work")
        for measure in ("frontier", "generation"):
            key = name + "_" + measure
            if receipt["completed_through"][key] < receipt["target"][key]:
                raise RuntimeError(f"cleanup did not cover its {name} target")
    if not receipt.get("request_id") or receipt.get("completed_at") is None:
        raise RuntimeError("cleanup lacks a durable request identity or completion time")


def finish_setup(node, output):
    # Setup reclamation is a one-time cost, outside the steady-state requests.
    # A write answers after its record is on disk, so there is no separate flush.
    receipt = node.cleanup()
    validate_cleanup(receipt)
    save(output / "setup-cleanup.json", receipt)


class Node:
    """One `lastdb dev` session with one owner node. The only way in is the `lastdb` command and the SDK."""

    def __init__(self, session, source, output):
        self.session, self.source, self.output = session, Path(source), output
        self.helper = str(Path(__file__).resolve().parent / "ci-node.ts")
        self.home = None
        self.app_env = None

    def dev(self, *arguments, payload=None, quiet=False):
        result = subprocess.run(["lastdb", "dev", "--session", self.session, *arguments], input=payload,
                                text=True, capture_output=True, timeout=600)
        # A `lastdb dev` reason names a state or a path, never a value. A command it runs may print one.
        require(result.returncode == 0,
                f"lastdb dev {arguments[0]} failed" + ("" if quiet else f": {result.stderr.strip()[:300]}"))
        return result.stdout

    def refresh(self):
        """The environment `lastdb dev exec` gives its command, as the part that differs from ours."""
        lines = self.dev("exec", "--as-app", "lastsecrets", "owner", "--", "env", quiet=True).splitlines()
        pairs = [line.split("=", 1) for line in lines if "=" in line]
        self.app_env = {name: item for name, item in pairs if os.environ.get(name) != item}
        status = json.loads(self.dev("status", "--json"))
        self.home = Path(status["nodes"][0]["home"])
        require(status["nodes"][0].get("ready") is True, "The node is not ready")

    def start(self):
        self.dev("up", "--json")
        self.dev("install", "owner", str(self.source))
        self.refresh()

    def restart(self):
        self.dev("stop", "owner")
        self.dev("start", "owner")
        self.refresh()

    def close(self):
        self.dev("down", "--delete")

    def cli_environment(self, config):
        environment = {name: item for name, item in os.environ.items()
                       if not name.startswith(("LASTDB", "FOLD", "LASTSECRETS", "SENTRY", "OBS_", "OTEL_"))
                       and name not in ("GH_TOKEN", "GITHUB_TOKEN", "ANTHROPIC_API_KEY")}
        environment.update(self.app_env)
        environment.update(LASTSECRETS_CONFIG=str(config))
        return environment

    def helper_call(self, operation, payload=None, owner=False):
        scope = () if owner else ("--as-app", "lastsecrets")
        output = self.dev("exec", *scope, "owner", "--", "bun", self.helper, operation,
                          payload=None if payload is None else json.dumps(payload), quiet=True)
        return json.loads(output)

    def read(self, reads):
        return self.helper_call("read", reads)

    def write(self, mutations):
        return self.helper_call("write", mutations)

    def version(self):
        return self.helper_call("version", owner=True)

    def owned_schemas(self):
        return self.helper_call("schemas", owner=True)

    def status(self):
        return json.loads(self.dev("exec", "owner", "--", "lastdb", "status", "--json", quiet=True))

    def cleanup(self):
        return json.loads(self.dev("exec", "owner", "--", "lastdb", "admin", "storage", "cleanup", "--wait", "--json",
                                   quiet=True))

    def disk_breakdown(self):
        """Allocated and apparent bytes of this session's node home, with a bounded walk."""
        stack, entries, deadline = [(self.home, 0)], 0, time.monotonic() + 15
        allocated = apparent = 0
        while stack:
            parent, depth = stack.pop()
            require(depth <= 12 and time.monotonic() <= deadline, "The owned-home size check exceeded its bound")
            for path in parent.iterdir():
                entries += 1
                require(entries <= 1_000_000, "The owned-home size check exceeded its bound")
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                if stat.S_ISDIR(info.st_mode):
                    stack.append((path, depth + 1))
                elif stat.S_ISREG(info.st_mode):
                    allocated += info.st_blocks * 512
                    apparent += info.st_size
        return {"whole_home": {"allocated_bytes": allocated, "apparent_bytes": apparent}}


def arm(args, label, pair):
    output = args.output / f"pair-{pair}-{label}"
    output.mkdir(mode=0o700)
    candidate = label == "candidate"
    binary = args.candidate if candidate else args.baseline
    node = Node(f"pair{pair}-{label}", args.candidate_source if candidate else args.baseline_source, output)
    config = output / "config.json"
    expected = {slug(index): value(index) for index in range(args.records)}
    removed = [slug(index) for index in range(args.records * 2 - 8, args.records * 2)]
    samples = {operation: [] for operation in OPERATIONS}
    try:
        # A fresh session, then this arm's own checkout installed on it: the installer places the manifest
        # schemas and the grant, so the app declares nothing. No arm changes an old home.
        node.start()
        # Record the observed node build and API.
        version = node.version()
        home = {"build": version["build"], "api_version": version["api_version"]}
        save(output / "node-version.json", home)
        require(home["api_version"] >= 40, "The hosted operation requires the API 40 batched record contract")
        require_cloud_off(node, output, "before-setup")
        command(binary, node, config, "init")
        # Individual CLI calls define the latency workload. Verification batches all known keys.
        for index in range(args.records):
            put(binary, node, config, index)
        original_config = json.loads(config.read_text())
        before = snapshot(node, config, expected)
        save(output / "before-records.json", before)
        require_cloud_off(node, output, "after-setup")
        finish_setup(node, output)
        node.restart()
        require_cloud_off(node, output, "before-measure")
        # Read known values first; a repeated init must not hide a reopen failure.
        after = snapshot(node, config, expected)
        require(before == after, "Reopen changed a value or the record metadata")
        save(output / "after-records.json", after)
        if candidate:
            command(binary, node, config, "init")
            current = json.loads(config.read_text())
            require(all(current[name] == original_config[name] for name in ("schemaHash", "indexSchemaHash")),
                    "Repeated setup changed a saved definition identity")
            require(snapshot(node, config, expected) == before, "Repeated setup changed a value or the record metadata")
            require(node.owned_schemas() == ["lastsecrets/LastSecret", "lastsecrets/LastSecretIndex"],
                    "The actual app does not own exactly its two schemas")
        for index in range(args.records):
            result, elapsed = command(binary, node, config, "get", slug(index), operation="get")
            require(result.stdout.rstrip("\n") == expected[slug(index)], "The actual app returned a different value")
            samples["get"].append(elapsed)
        for index in range(args.records, args.records * 2):
            samples["create"].append(put(binary, node, config, index, operation="create"))
            expected[slug(index)] = value(index)
        if candidate:
            # An existing home keeps its entries in the root row. The timed updates must
            # move the first four to their buckets, and the delete must repair the root row.
            move_to_root(node, config, [slug(index) for index in range(4)] + removed)
        for index in range(args.records):
            samples["update"].append(put(binary, node, config, index, generation=1, operation="update"))
            expected[slug(index)] = value(index, 1)
        for _ in range(args.records):
            for operation, verb, arguments in (("list", "list", ()), ("search", "search", ("ci-example",)),
                                               ("admin_slice", "admin-slice", ())):
                result, elapsed = command(binary, node, config, verb, *arguments, operation=operation)
                samples[operation].append(elapsed)
                if operation == "admin_slice":
                    result = json.loads(result.stdout)
                    require(result["total"] == len(expected) and {item["slug"] for item in result["secrets"]} == set(expected),
                            "The admin metadata membership differs")
                else:
                    listed(result.stdout, set(expected))
        measured = snapshot(node, config, expected)
        if candidate:
            require(measured["summary-root"] == sorted(removed), "An update left its entry in the root row")
        receipt = json.loads(command(binary, node, config, "delete", *removed)[0].stdout)
        require(receipt.get("ok") is True, "The actual batch delete did not complete")
        for key in removed:
            del expected[key]
        listed(command(binary, node, config, "list")[0].stdout, set(expected))
        final = snapshot(node, config, expected, removed)
        if candidate:
            require(final["summary-root"] == [], "The delete left an entry in the root row")
        require_cloud_off(node, output, "after-measure")
        node.restart()
        require_cloud_off(node, output, "after-reopen")
        require(snapshot(node, config, expected, removed) == final, "Reopen changed the final records")
        observations = [json.loads(line) for line in (output / "cli-observations.jsonl").read_text().splitlines()]
        require(len(observations) == args.records * len(OPERATIONS) and all(
            [row["elapsed_ms"] for row in observations if row["operation"] == operation] == samples[operation]
            for operation in OPERATIONS), "The CLI observations do not match every timed sample")
        result = {"label":label,"pair":pair,"samples_ms":samples,"seed_records":args.records,"value_bytes":4096,
                  "remaining":len(expected),"unchanged_seed_records":len(before) - 1,"repeat_setup":candidate,
                  "lastdb_channel":args.lastdb_channel,"lastdb_revision":args.lastdb_revision,"lastdb_tag":args.lastdb_tag,
                  "node_build":home["build"],"api_version":home["api_version"],"fresh_home":True,
                  "reopen":True,"batch_delete":True,"disk":node.disk_breakdown(),
                  "cli_observations": {"count":len(observations),"sha256":hashlib.sha256(
                      (output / "cli-observations.jsonl").read_bytes()).hexdigest()}}
        save(output / "result.json", result)
        return result
    finally:
        node.close()


def render(args, summary):
    observed = sorted({(item["node_build"], item["api_version"]) for item in summary["arms"]}, key=str)
    lines = ["## LastSecrets fresh-home CLI latency", "",
             f"Before app `{args.baseline_revision}` and after app `{args.candidate_revision}` "
             f"both run on LastDB {args.lastdb_channel} `{args.lastdb_tag}` (`{args.lastdb_revision}`), each on its own `lastdb dev` node.",
             "The comparison measures the app change only.",
             "Observed node build and API: " + ", ".join(f"{build} / API {api}" for build, api in observed) + ".",
             f"Two balanced AB/BA pairs use {args.records} seed records and 4096 bytes per value, plus equal timed creates.",
             f"Each operation retains {args.records} actual CLI samples per arm.",
             "Each arm creates its own fresh node and home, installs its own checkout on it, and runs as that installed app on the app socket. No arm changes an old home.",
             "Field values, record metadata, and metadata membership remain equal across reopen.",
             "This app also repeats setup. Before its timed updates, 12 metadata entries move to the root summary row.",
             "Four timed updates must move their entries back to bucket rows. The delete must remove the other eight from the root row.",
             "Timings are advisory.",
             "Times include the CLI process and all app requests. They do not isolate database latency.", "",
             "| Operation | Before P50 ms | After P50 ms | Before P95 ms | After P95 ms | P95 change |", "|---|---:|---:|---:|---:|---:|"]
    for operation in OPERATIONS:
        cells = {}
        for label in ("baseline","candidate"):
            arms = [item for item in summary["arms"] if item["label"] == label]
            require(len(arms) == 2, "Both balanced pairs are required")
            cells[label] = []
            for percentile in (.50,.95):
                values = [sorted(item["samples_ms"][operation]) for item in arms]
                require(all(len(samples) == args.records and all(math.isfinite(item) and item > 0 for item in samples) for samples in values),
                        "A measurement is invalid or incomplete")
                cells[label].append(statistics.median(samples[math.ceil(len(samples) * percentile) - 1] for samples in values))
        old, new = cells["baseline"], cells["candidate"]
        lines.append(f"| {operation} | {old[0]:.3f} | {new[0]:.3f} | {old[1]:.3f} | {new[1]:.3f} | {(new[1]/old[1]-1)*100:+.1f}% |")
    lines.extend(["", "Create and update tails remain separate for each arm:", "",
        "| Arm | Operation | P95 ms | Maximum ms | Calls above 100 ms |", "|---|---|---:|---:|---:|"])
    for arm in summary["arms"]:
        for operation in ("create", "update"):
            samples = sorted(arm["samples_ms"][operation])
            lines.append(f"| {arm['label']} / pair {arm['pair']} | {operation} | "
                f"{samples[math.ceil(len(samples)*.95)-1]:.3f} | {samples[-1]:.3f} | {sum(item>100 for item in samples)} |")
    lines.extend(["", "Each timed CLI call retains its child CPU time.",
        "This recipe is a separate experiment from earlier runs: the node comes from `lastdb dev`, the app runs on the app socket, and the daemon and host counters are no longer read. No earlier sample is removed or trimmed."])
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("baseline", "candidate", "baseline-source", "candidate-source", "output"):
        parser.add_argument("--" + name, type=Path, required=name == "output")
    for name in ("baseline-revision", "candidate-revision", "lastdb-channel", "lastdb-revision", "lastdb-tag"):
        parser.add_argument("--" + name)
    parser.add_argument("--records", type=int, default=64)
    parser.add_argument("--audit-only", action="store_true")
    args = parser.parse_args()
    require(os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted", "Hosted CI only")
    require(args.records >= 64 and args.records <= 1024, "Use a declared 64 to 1024 record seed")
    runner = Path(os.environ["RUNNER_TEMP"]).resolve()
    require(args.output.parent.resolve().is_relative_to(runner), "The output must use this runner's temporary directory")
    if args.audit_only:
        audit_output(args.output, args.records)
        return
    require(all(getattr(args, name) for name in ("baseline", "candidate", "baseline_source", "candidate_source",
                "baseline_revision", "candidate_revision", "lastdb_channel", "lastdb_revision", "lastdb_tag")),
            "All exact source and program inputs are required")
    require(all(re.fullmatch(r"[a-f0-9]{40}", getattr(args, name)) for name in
                ("baseline_revision", "candidate_revision", "lastdb_revision")), "Exact source revisions are required")
    # A nightly tag names its source commit. A stable tag is its version; the lastdb-node action checks it against the manifest.
    tag_forms = {"stable": r"v[0-9]+\.[0-9]+\.[0-9]+", "nightly": rf"nightly-[0-9]{{8}}-{args.lastdb_revision[:9]}"}
    require(args.lastdb_channel in tag_forms and re.fullmatch(tag_forms[args.lastdb_channel], args.lastdb_tag),
            "The LastDB tag must be a release tag of the stated channel")
    require(not args.output.exists() and args.output.parent.resolve().is_relative_to(runner), "A fresh runner output path is required")
    args.output.mkdir(mode=0o700)
    summary = {"complete":False,"sources":{name:str(item) for name,item in vars(args).items()},"arms":[],
               "program_sha256":{name:file_hash(getattr(args,name)) for name in ("baseline","candidate")}}
    try:
        for pair, order in enumerate((("baseline","candidate"),("candidate","baseline"))):
            for label in order:
                summary["arms"].append(arm(args,label,pair))
        text = render(args, summary)
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as stream:
            stream.write(text)
        summary["complete"] = True
    finally:
        save(args.output / "comparison.json", summary)


def file_hash(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


if __name__ == "__main__":
    main()
