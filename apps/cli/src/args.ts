/**
 * Tiny zero-dependency CLI argument parser (built on Node's `util.parseArgs`
 * semantics but hand-rolled so unknown flags, `--flag=value`, short flags,
 * subcommand nesting and boolean flags behave predictably).
 */

export interface ParsedArgs {
  /** Positional arguments after the subcommand path. */
  positionals: string[];
  /** Parsed flags (`--name value`, `--name=value`, `--flag`). */
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "stdin",
  "no-open",
  "quiet",
  "verbose",
]);

/** Parse argv (already stripped of node + script) into positionals + flags. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
        i += 1;
        continue;
      }
      const name = arg.slice(2);
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
        i += 1;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        // `--flag` with no value: treat as boolean unless the next token is a
        // sensible value for known value flags.
        flags[name] = true;
        i += 1;
        continue;
      }
      flags[name] = next;
      i += 2;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1 && !/^-\d/.test(arg)) {
      const name = arg.slice(1);
      if (name === "h") {
        flags.help = true;
        i += 1;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[name] = next;
        i += 2;
      } else {
        flags[name] = true;
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
    i += 1;
  }
  return { positionals, flags };
}

export function flagString(flags: Record<string, string | boolean>, name: string, fallback?: string): string | undefined {
  const v = flags[name];
  if (typeof v === "string") return v;
  if (v === true) return "";
  return fallback;
}

export function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  const v = flags[name];
  return v === true || v === "true" || v === "1";
}

export function flagNumber(flags: Record<string, string | boolean>, name: string, fallback?: number): number | undefined {
  const v = flags[name];
  if (typeof v !== "string" || v.trim() === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Required flag accessor that throws a friendly message when missing. */
export function requireFlag(flags: Record<string, string | boolean>, name: string): string {
  const v = flags[name];
  if (typeof v !== "string" || v === "") throw new UsageError(`missing required flag --${name}`);
  return v;
}

export class UsageError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}
