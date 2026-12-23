/**
 * Loads the shared golden fixtures under `tests/conformance/fixtures/`.
 *
 * Both this TypeScript suite (`@one-persona/protocol`) and the Rust suite
 * (`crates/protocol-wire`) read exactly these files, so a divergence between
 * the TS and Rust wire types is caught by one side failing.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
/** src -> tests/conformance */
const PACKAGE_ROOT = resolve(here, "..");

export const FIXTURES_ROOT = resolve(PACKAGE_ROOT, "fixtures");

export interface FixtureEntry {
  file: string;
  schema: string;
  reason?: string;
}

export interface FixtureManifest {
  description: string;
  valid: FixtureEntry[];
  invalid: FixtureEntry[];
  ext_roundtrip: string[];
}

export function loadManifest(): FixtureManifest {
  const raw = readFileSync(resolve(FIXTURES_ROOT, "manifest.json"), "utf8");
  return JSON.parse(raw) as FixtureManifest;
}

export function readFixture(relativeFile: string): unknown {
  const raw = readFileSync(resolve(FIXTURES_ROOT, relativeFile), "utf8");
  return JSON.parse(raw) as unknown;
}

export function readFixtureText(relativeFile: string): string {
  return readFileSync(resolve(FIXTURES_ROOT, relativeFile), "utf8");
}
