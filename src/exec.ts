// `exec`: run one command with stored values in its environment.
// A value goes only into the child's environment. No message here carries a
// value, a command argument or a caller's --env text, because a caller can
// paste a value where a slug belongs.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { Config } from "./config.ts";
import type { LastDbClient } from "./lastdb.ts";
import { isBlankValue, rowToSecret, SECRET_FIELDS, secretSchemaId } from "./storage.ts";

export type ExecBinding = { name: string; slug: string };
export type ExecRequest = { config?: string; bindings: ExecBinding[]; command: string[] };

const SHAPE = "exec takes --env VAR=<slug> [--env VAR=<slug> ...] [--config PATH] -- command [args...]";

export function parseExecArgs(args: readonly string[]): ExecRequest {
  const split = args.indexOf("--");
  if (split < 0 || split === args.length - 1) throw new Error(SHAPE);
  const request: ExecRequest = { bindings: [], command: args.slice(split + 1) };
  for (let i = 0; i < split; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (i + 1 >= split || value === undefined) throw new Error(SHAPE);
    if (flag === "--config") {
      request.config = value;
      continue;
    }
    if (flag !== "--env") throw new Error(SHAPE);
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=([a-z0-9][a-z0-9_-]*)$/.exec(value);
    if (!match) throw new Error("exec --env needs VAR=<slug>, with a bare LastSecrets slug");
    const name = match[1]!;
    if (request.bindings.some((binding) => binding.name === name)) {
      throw new Error(`exec --env names ${name} twice`);
    }
    request.bindings.push({ name, slug: match[2]! });
  }
  if (request.bindings.length === 0) throw new Error(SHAPE);
  return request;
}

/**
 * Read every slug in one batched read. Trailing newlines are left out of the
 * variable, as `$(lastsecrets get <slug>)` does; the stored text is unchanged.
 */
export async function resolveExecEnv(
  client: LastDbClient,
  config: Pick<Config, "schemaHash" | "schemaName">,
  bindings: readonly ExecBinding[],
): Promise<Record<string, string>> {
  const slugs = [...new Set(bindings.map((binding) => binding.slug))];
  const rows = await client.queryByKeys({
    schemaHash: secretSchemaId(config),
    keys: slugs,
    fields: SECRET_FIELDS,
  });
  const env: Record<string, string> = {};
  for (const { name, slug } of bindings) {
    const row = rows[slugs.indexOf(slug)];
    if (!row) throw new Error(`exec: no secret for ${name}`);
    const value = rowToSecret(row).secretValue;
    if (isBlankValue(value)) throw new Error(`exec: the secret for ${name} has no value`);
    // The runtime error for a NUL byte quotes the whole value, so refuse first.
    if (value.includes("\0")) throw new Error(`exec: the secret for ${name} cannot go in an environment variable`);
    env[name] = value.replace(/(\r?\n)+$/, "");
  }
  return env;
}

/** Run the command with inherited stdio and return its exit status. */
export function runWithEnv(command: readonly string[], env: Record<string, string>): Promise<number> {
  const [file, ...args] = command as [string, ...string[]];
  return new Promise((resolve, reject) => {
    // A spawn error can quote the options, which hold the values. Replace it.
    const refused = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException)?.code;
      reject(new Error(`exec: could not start the command${typeof code === "string" ? ` (${code})` : ""}`));
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { stdio: "inherit", env: { ...process.env, ...env } });
    } catch (error) {
      refused(error);
      return;
    }
    // The terminal sends SIGINT to the child as well; the parent only waits.
    const onInterrupt = () => {};
    const onStop = (signal: NodeJS.Signals) => { child.kill(signal); };
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onStop);
    process.on("SIGHUP", onStop);
    const done = () => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onStop);
      process.off("SIGHUP", onStop);
    };
    child.once("error", (error) => { done(); refused(error); });
    child.once("exit", (code, signal) => {
      done();
      resolve(code ?? 128 + (signal ? constants.signals[signal] ?? 0 : 0));
    });
  });
}
