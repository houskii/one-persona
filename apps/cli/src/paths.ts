/**
 * Default state/paths resolution + locating the `op-contextd` binary.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** apps/cli/src (or apps/cli/dist) -> repo root is three levels up. */
export const REPO_ROOT = resolve(here, "..", "..", "..");

export function defaultStateRoot(): string {
  return process.env.ONE_PERSONA_HOME ?? join(homedir(), ".one-persona");
}

export function defaultStateDir(): string {
  return join(defaultStateRoot(), "state");
}

export function defaultSocketPath(): string {
  return process.env.ONE_PERSONA_SOCKET ?? join(defaultStateRoot(), "run", "contextd.sock");
}

export function defaultServerUrl(): string {
  return process.env.ONE_PERSONA_SERVER_URL ?? "http://127.0.0.1:8765";
}

/** Locate the `op-contextd` binary: env override -> target/debug -> target/release -> PATH. */
export function locateContextdBinary(): string {
  const env = process.env.ONE_PERSONA_CONTEXTD_BIN;
  if (env && existsSync(env)) return env;
  const candidates = [
    join(REPO_ROOT, "target", "debug", "op-contextd"),
    join(REPO_ROOT, "target", "release", "op-contextd"),
    join(process.cwd(), "target", "debug", "op-contextd"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "op-contextd";
}
