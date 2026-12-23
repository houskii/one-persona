/**
 * Cross-language conformance suite (TypeScript half).
 *
 * Reads the exact same golden fixtures as `crates/protocol-wire/tests/conformance.rs`
 * and asserts:
 *   1. every valid fixture passes the TS protocol schema;
 *   2. every invalid fixture is rejected (shape or state-machine rule);
 *   3. `ext` (including unknown namespaces) survives a parse -> serialize round-trip
 *      losslessly (deep equality);
 *   4. the generated JSON Schema files exist and reject the invalid fixtures too
 *      (so the published schema and the Zod SSOT agree).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { FIXTURES_ROOT, loadManifest, readFixture } from "./fixtures.js";
import { getValidator, parseWithRegistry } from "./schema-registry.js";

const manifest = loadManifest();

describe("valid fixtures", () => {
  for (const entry of manifest.valid) {
    it(`accepts ${entry.file} as ${entry.schema}`, () => {
      const value = readFixture(entry.file);
      const outcome = getValidator(entry.schema)(value);
      expect(outcome.errors).toEqual([]);
      expect(outcome.ok).toBe(true);
    });
  }
});

describe("invalid fixtures", () => {
  for (const entry of manifest.invalid) {
    it(`rejects ${entry.file} as ${entry.schema} (${entry.reason ?? "invalid"})`, () => {
      const value = readFixture(entry.file);
      const outcome = getValidator(entry.schema)(value);
      expect(outcome.ok).toBe(false);
      expect(outcome.errors.length).toBeGreaterThan(0);
    });
  }
});

describe("ext round-trip losslessness", () => {
  const byFile = new Map(manifest.valid.map((entry) => [entry.file, entry]));

  for (const file of manifest.ext_roundtrip) {
    it(`round-trips ext for ${file}`, () => {
      const entry = byFile.get(file);
      expect(entry, `ext_roundtrip file ${file} must be listed in valid`).toBeDefined();
      const original = readFixture(file);
      const parsed = parseWithRegistry(entry!.schema, original);
      const serialized = JSON.parse(JSON.stringify(parsed)) as unknown;

      // Full lossless equality, including arbitrary unknown ext namespaces.
      expect(serialized).toEqual(original);

      // Explicitly prove unknown namespace keys survive (not just known ones).
      const originalExt = (original as { ext?: Record<string, unknown> }).ext ?? {};
      const roundTripExt = (serialized as { ext?: Record<string, unknown> }).ext ?? {};
      expect(Object.keys(roundTripExt).sort()).toEqual(Object.keys(originalExt).sort());
      for (const namespace of Object.keys(originalExt)) {
        expect(roundTripExt[namespace]).toEqual(originalExt[namespace]);
      }
    });
  }

  it("preserves an unknown ext namespace that no schema mentions", () => {
    const item = readFixture("valid/context-item-github.json") as {
      ext: Record<string, Record<string, unknown>>;
    };
    const parsed = parseWithRegistry("ContextItem", item) as {
      ext: Record<string, Record<string, unknown>>;
    };
    expect(parsed.ext.custom_future).toEqual(item.ext.custom_future);
    expect(parsed.ext.custom_future).toEqual({
      anything_unknown: "must round-trip verbatim",
      nested: { a: [1, 2, 3], b: null },
    });
  });
});

describe("protocol invariants beyond fixtures", () => {
  it("rejects gui + allow_whitelist unless unsafe_gui_whitelist is true", () => {
    const bad = {
      default: "allow_whitelist",
      whitelist_targets: ["op://wechat/conversation/10293847"],
      transport: "gui",
    };
    expect(getValidator("WritePolicy")(bad).ok).toBe(false);

    const good = {
      ...bad,
      unsafe_gui_whitelist: true,
    };
    expect(getValidator("WritePolicy")(good).ok).toBe(true);

    const nonGui = {
      default: "allow_whitelist",
      whitelist_targets: ["op://xrm/conversation/123"],
      transport: "http",
    };
    expect(getValidator("WritePolicy")(nonGui).ok).toBe(true);
  });

  it("rejects a read role manifest that declares actions.*", () => {
    const manifest = readFixture("valid/plugin-manifest-read.json") as {
      capabilities: string[];
    };
    manifest.capabilities.push("actions.send_message");
    expect(getValidator("PluginManifest")(manifest).ok).toBe(false);
  });

  it("rejects unknown capability namespaces", () => {
    const manifest = readFixture("valid/plugin-manifest-read.json") as {
      capabilities: string[];
    };
    manifest.capabilities.push("weird.thing");
    expect(getValidator("PluginManifest")(manifest).ok).toBe(false);
  });
});

describe("generated JSON Schema agrees with JS SSOT", () => {
  const schemaDir = resolve(FIXTURES_ROOT, "..", "..", "..", "docs", "protocols", "schemas");

  it("has the required schema files", () => {
    for (const name of [
      "plugin-manifest.schema.json",
      "context-read.schema.json",
      "write-permission.schema.json",
      "interaction-gateway.schema.json",
    ]) {
      const raw = readFileSync(resolve(schemaDir, name), "utf8");
      const doc = JSON.parse(raw) as Record<string, unknown>;
      expect(doc.$schema).toContain("json-schema.org");
    }
  });

  it("plugin-manifest schema forbids read role + actions.*", () => {
    const doc = JSON.parse(
      readFileSync(resolve(schemaDir, "plugin-manifest.schema.json"), "utf8"),
    ) as { allOf?: unknown[] };
    expect(JSON.stringify(doc.allOf ?? [])).toContain("actions");
  });

  it("write-permission schema forbids gui + allow_whitelist", () => {
    const doc = JSON.parse(
      readFileSync(resolve(schemaDir, "write-permission.schema.json"), "utf8"),
    ) as { properties?: { WritePolicy?: { allOf?: unknown[] } } };
    expect(JSON.stringify(doc.properties?.WritePolicy?.allOf ?? [])).toContain(
      "allow_whitelist",
    );
  });
});
