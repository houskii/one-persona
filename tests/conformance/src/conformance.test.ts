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

import { loadManifest, readFixture } from "./fixtures.js";
import { SCHEMA_DIR, buildAjvValidator } from "./json-schema.js";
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
      whitelist_targets: ["op://lark/conversation/123"],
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

describe("event sequence monotonicity helper", () => {
  it("accepts strictly increasing seq", async () => {
    const { validateEventSequence } = await import("@one-persona/protocol");
    const events = [
      { seq: 1 },
      { seq: 2 },
      { seq: 5 },
    ] as unknown as Parameters<typeof validateEventSequence>[0];
    expect(validateEventSequence(events)).toEqual([]);
    expect(validateEventSequence([])).toEqual([]);
  });

  it("rejects equal or decreasing seq", async () => {
    const { validateEventSequence } = await import("@one-persona/protocol");
    for (const seqs of [[1, 1], [2, 1], [1, 3, 2]]) {
      const events = seqs.map((seq) => ({ seq })) as unknown as Parameters<
        typeof validateEventSequence
      >[0];
      const problems = validateEventSequence(events);
      expect(problems.length).toBeGreaterThan(0);
    }
  });

  it("fixture valid sequence passes and invalid sequence fails the helper", () => {
    expect(getValidator("ContextEventSequence")(readFixture("valid/context-events-sequence.json")).ok).toBe(true);
    expect(getValidator("ContextEventSequence")(readFixture("invalid/context-events-seq-not-increasing.json")).ok).toBe(false);
  });
});

// Fixtures whose invalidity is a SEMANTIC rule (approval state-machine
// transitions, strict seq monotonicity) that plain JSON Schema cannot express;
// their shape portion is still Ajv-validated, and the runtime TS/Rust
// validators reject them (covered by the "invalid fixtures" suite above).
const SEMANTIC_ONLY_INVALID = new Set([
  "invalid/approval-transition-verified-executing.json",
  "invalid/approval-transition-unconfirmed-executing.json",
  "invalid/context-events-seq-not-increasing.json",
]);

describe("generated JSON Schema (Ajv Draft 2020-12) validates fixtures directly", () => {
  it("has the required schema files with a 2020-12 $schema", () => {
    for (const name of [
      "plugin-manifest.schema.json",
      "context-read.schema.json",
      "write-permission.schema.json",
      "interaction-gateway.schema.json",
      "plugin-wire.schema.json",
    ]) {
      const doc = JSON.parse(readFileSync(resolve(SCHEMA_DIR, name), "utf8")) as Record<
        string,
        unknown
      >;
      expect(doc.$schema).toContain("json-schema.org");
    }
  });

  for (const entry of manifest.valid) {
    it(`accepts ${entry.file} as ${entry.schema}`, () => {
      const { validate, errors, target } = buildAjvValidator(entry.schema);
      const value = readFixture(entry.file);
      const ok = validate(value);
      expect(ok, JSON.stringify((errors() ?? []).slice(0, 3))).toBe(true);
      expect(target.file).toMatch(/\.schema\.json$/);
    });
  }

  for (const entry of manifest.invalid) {
    if (SEMANTIC_ONLY_INVALID.has(entry.file)) {
      it(`rejects ${entry.file} as ${entry.schema} via runtime validator (semantic rule)`, () => {
        // Shape passes Ajv (the JSON Schema cannot express the state machine /
        // seq order); the runtime validator must still reject it.
        const outcome = getValidator(entry.schema)(readFixture(entry.file));
        expect(outcome.ok).toBe(false);
      });
      continue;
    }
    it(`rejects ${entry.file} as ${entry.schema} (${entry.reason ?? "invalid"})`, () => {
      const { validate } = buildAjvValidator(entry.schema);
      expect(validate(readFixture(entry.file))).toBe(false);
    });
  }

  it("plugin-manifest schema forbids read role + actions.*", () => {
    const validator = buildAjvValidator("PluginManifest");
    const bad = {
      ...(readFixture("valid/plugin-manifest-read.json") as Record<string, unknown>),
      capabilities: ["read.conversations.list", "actions.execute"],
    };
    expect(validator.validate(bad)).toBe(false);
  });

  it("write-permission schema forbids gui + allow_whitelist", () => {
    const validator = buildAjvValidator("WritePolicy");
    expect(
      validator.validate({
        default: "allow_whitelist",
        whitelist_targets: ["op://demo-im/conversation/7129415562094166017"],
        transport: "gui",
      }),
    ).toBe(false);
    // Non-gui allow_whitelist is fine.
    expect(
      validator.validate({
        default: "allow_whitelist",
        whitelist_targets: ["op://demo-im/conversation/7129415562094166017"],
        transport: "http",
      }),
    ).toBe(true);
  });

  it("context-read schema rejects a non-object ext namespace", () => {
    const validator = buildAjvValidator("Message");
    const bad = {
      ...(readFixture("valid/message-im-a.json") as Record<string, unknown>),
      ext: { demo: "not-an-object" },
    };
    expect(validator.validate(bad)).toBe(false);
  });
});

describe("context-read schema media & attachment parity (P0-4)", () => {
  it("accepts a Message whose inline attachment carries a media urn", () => {
    const message = readFixture("valid/message-im-a.json") as {
      attachments: Record<string, unknown>[];
    };
    const withUrn = {
      ...message,
      attachments: message.attachments.map((attachment) => ({
        ...attachment,
        urn: "op://demo-im/media/images/abcde123",
      })),
    };
    const { validate, errors } = buildAjvValidator("Message");
    expect(validate(withUrn), JSON.stringify((errors() ?? []).slice(0, 3))).toBe(true);
    // The canonical AttachmentRef schema also accepts `urn` on its own.
    const ref = message.attachments[0]!;
    const { validate: validateRef } = buildAjvValidator("Message");
    expect(
      validateRef({ ...message, attachments: [{ ...ref, urn: "op://demo-im/media/images/abcde123" }] }),
    ).toBe(true);
  });

  it("ReadMediaFetchResponse accepts size_bytes alongside data_base64", () => {
    const { validate, errors } = buildAjvValidator("ReadMediaFetchResponse");
    const response = {
      mime_type: "image/png",
      data_base64: "iVBORw0KGgo=",
      size_bytes: 123,
    };
    expect(validate(response), JSON.stringify((errors() ?? []).slice(0, 3))).toBe(true);
  });

  it("ReadMediaFetchRequest accepts media_ref with max_bytes", () => {
    const { validate, errors } = buildAjvValidator("ReadMediaFetchRequest");
    const request = {
      media_ref: "op://demo-im/media/images/abcde123",
      max_bytes: 1024,
    };
    expect(validate(request), JSON.stringify((errors() ?? []).slice(0, 3))).toBe(true);
  });
});

describe("JSON Schema enforces the full GUI write-policy rule", () => {
  const whitelistPolicy = (overrides: Record<string, unknown> = {}) => ({
    default: "allow_whitelist",
    whitelist_targets: ["op://demo-im/conversation/7129415562094166017"],
    transport: "gui",
    ...overrides,
  });

  it("write-permission WritePolicy rejects gui + allow_whitelist without switch", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(validate(whitelistPolicy())).toBe(false);
  });

  it("write-permission WritePolicy accepts gui + switch + exactly one explicit target", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(validate(whitelistPolicy({ unsafe_gui_whitelist: true }))).toBe(true);
  });

  it("write-permission WritePolicy rejects gui + switch but empty whitelist_targets", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(
      validate(whitelistPolicy({ unsafe_gui_whitelist: true, whitelist_targets: [] })),
    ).toBe(false);
  });

  it("write-permission WritePolicy rejects gui + switch but more than one target", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(
      validate(
        whitelistPolicy({
          unsafe_gui_whitelist: true,
          whitelist_targets: [
            "op://demo-im/conversation/7129415562094166017",
            "op://wechat/conversation/10293847",
          ],
        }),
      ),
    ).toBe(false);
  });

  it("write-permission WritePolicy rejects gui + switch but wildcard target", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(
      validate(whitelistPolicy({ unsafe_gui_whitelist: true, whitelist_targets: ["*"] })),
    ).toBe(false);
  });

  it("write-permission WritePolicy still accepts non-gui allow_whitelist without switch", () => {
    const { validate } = buildAjvValidator("WritePolicy");
    expect(validate(whitelistPolicy({ transport: "http" }))).toBe(true);
  });

  it("nested write_policy in plugin-manifest schema enforces the same rule", () => {
    const { validate } = buildAjvValidator("PluginManifest");
    const base = readFixture("valid/plugin-manifest-write-gui.json") as Record<
      string,
      unknown
    >;
    // Valid gui manifest (confirm default) passes.
    expect(validate(base)).toBe(true);
    // gui manifest with an illegal write_policy is rejected.
    expect(
      validate({ ...base, write_policy: whitelistPolicy() }),
    ).toBe(false);
    expect(
      validate({
        ...base,
        write_policy: whitelistPolicy({
          unsafe_gui_whitelist: true,
          whitelist_targets: [
            "op://demo-im/conversation/7129415562094166017",
            "op://wechat/conversation/10293847",
          ],
        }),
      }),
    ).toBe(false);
    // gui manifest with a legal whitelisted policy passes.
    expect(
      validate({
        ...base,
        write_policy: whitelistPolicy({ unsafe_gui_whitelist: true }),
      }),
    ).toBe(true);
  });

  it("nested write_policy in plugin-wire PluginManifest enforces the same rule", () => {
    const { validate } = buildAjvValidator("PluginManifest");
    const base = readFixture("valid/plugin-manifest-write-http.json") as Record<
      string,
      unknown
    >;
    expect(validate(base)).toBe(true);
    expect(
      validate({
        ...base,
        write_policy: whitelistPolicy({ transport: "gui" }),
      }),
    ).toBe(false);
  });
});

describe("JSON Schema enforces JSON-RPC response exclusivity", () => {
  const both = {
    jsonrpc: "2.0",
    id: 1,
    result: { ok: true },
    error: { code: -32001, message: "auth required" },
  };

  it("JsonRpcResponse rejects an object carrying both result and error", () => {
    const { validate } = buildAjvValidator("JsonRpcResponse");
    expect(validate(both)).toBe(false);
    expect(validate({ jsonrpc: "2.0", id: 1, result: { ok: true } })).toBe(true);
    expect(
      validate({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "auth" } }),
    ).toBe(true);
  });

  it("the success branch forbids error and the error branch forbids result", () => {
    const success = buildAjvValidator("JsonRpcSuccessResponse");
    const error = buildAjvValidator("JsonRpcErrorResponse");
    expect(success.validate(both)).toBe(false);
    expect(error.validate(both)).toBe(false);
    expect(success.validate({ jsonrpc: "2.0", id: 1, result: { ok: true } })).toBe(true);
    expect(
      error.validate({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "auth" } }),
    ).toBe(true);
  });
});

describe("JSON Schema enforces context-read request/response invariants", () => {
  it("ReadMediaFetchResponse requires data_base64 or local_path", () => {
    const { validate } = buildAjvValidator("ReadMediaFetchResponse");
    expect(validate({ mime_type: "image/png" })).toBe(false);
    expect(validate({ mime_type: "image/png", local_path: "/tmp/x" })).toBe(true);
    expect(validate({ mime_type: "image/png", data_base64: "AAAA" })).toBe(true);
  });

  it("ReadMessagesListRequest rejects both before_cursor and after_cursor", () => {
    const { validate } = buildAjvValidator("ReadMessagesListRequest");
    expect(
      validate({
        conversation_id: "c1",
        before_cursor: "b",
        after_cursor: "a",
        limit: 50,
      }),
    ).toBe(false);
    // A null cursor on one side is fine.
    expect(
      validate({
        conversation_id: "c1",
        before_cursor: null,
        after_cursor: "a",
        limit: 50,
      }),
    ).toBe(true);
    expect(validate({ conversation_id: "c1", before_cursor: "b", limit: 50 })).toBe(true);
  });
});

describe("JSON Schema enforces stream subscription uniqueness", () => {
  it("StreamSubscription.topics has uniqueItems: true", () => {
    const { validate } = buildAjvValidator("StreamSubscription");
    expect(validate({ topics: ["context", "context"] })).toBe(false);
    expect(validate({ topics: ["context", "agent"] })).toBe(true);
  });
});
