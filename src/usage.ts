// Usage text. It holds no caller input.
const COMMANDS: Record<string, { lines: string[]; about: string }> = {
  init: {
    lines: ["init [--config PATH] [--node-url URL]"],
    about: "Write the local config with the exact schema names. The installer places the schemas.",
  },
  "schema-json": { lines: ["schema-json"], about: "Print the declared secret schema. Reads no value." },
  "vocabulary-json": { lines: ["vocabulary-json"], about: "Print the canonical field definitions. Reads no value." },
  put: {
    lines: ["put <slug> --label TEXT --provider TEXT --purpose TEXT --env TEXT --value-stdin [--config PATH]"],
    about: "Store or replace a value from stdin. Empty or whitespace-only input is refused.",
  },
  get: {
    lines: ["get <slug> [--config PATH]"],
    about: "Print the stored value to stdout. This is the only command that prints a value.",
  },
  exec: {
    lines: ["exec --env VAR=<slug> [--env VAR=<slug> ...] [--config PATH] -- command [args...]"],
    about: "Run a command with stored values in its environment. Exit status is the command's.",
  },
  delete: {
    lines: ["delete <slug> [<slug> ...] [--config PATH]"],
    about: "Delete exact local slugs and repair metadata; emit a value-free JSON receipt.",
  },
  ref: { lines: ["ref <slug>"], about: "Print the lastsecrets:// locator of a slug." },
  list: {
    lines: ["list [--json] [--provider NAME] [--env NAME] [--older-than DAYSd] [--config PATH]"],
    about: "List metadata, never values. --older-than 30d keeps entries last updated over 30 days ago.",
  },
  mcp: {
    lines: [
      "mcp",
      "mcp --r2-dev SOURCE_REF ACCOUNT_ID BUCKET DESTINATION_REF [--allow-provision]",
      "mcp --r2-check DESTINATION_REF ACCOUNT_ID BUCKET READ_HOST",
    ],
    about: "Serve metadata tools over stdio. The flags add operator-scoped DEV bucket operations.",
  },
  search: { lines: ["search <term> [--config PATH]"], about: "Search metadata, never values." },
  "admin-slice": { lines: ["admin-slice [--config PATH]"], about: "Emit metadata-only JSON for the admin delivery path." },
  guard: { lines: ["guard [PATH...]"], about: "Scan text files for values that should be locators." },
};

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

/** Usage for one command, or null when there is no such command. */
export function commandUsage(command: string): string | null {
  if (!Object.hasOwn(COMMANDS, command)) return null;
  const { lines, about } = COMMANDS[command]!;
  const usageLines = lines.map((line, i) => `${i === 0 ? "usage:" : "      "} lastsecrets ${line}`);
  return [...usageLines, "", about].join("\n");
}

export function usage(): string {
  const entries = Object.values(COMMANDS).flatMap((command) => command.lines);
  return [
    ...entries.map((line, i) => `${i === 0 ? "usage:" : "      "} lastsecrets ${line}`),
    "       lastsecrets help [command]",
    "",
    "Run `lastsecrets <command> --help` for one command.",
  ].join("\n");
}
