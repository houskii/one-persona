/**
 * Local macOS Vision OCR helper tests (hermetic — no `swiftc` or compiled
 * helper is ever spawned):
 *  - `normalizeOcrText` control-char stripping, whitespace collapsing, ellipsis.
 *  - `helperBinary` non-darwin / missing-swiftc no-ops; compile-once cache with
 *    0700 perms and atomic rename via the injectable `compiler` hook.
 *  - `extractImagesText` batch extraction, timeout/error handling, temp-dir
 *    cleanup via the injectable `runner` hook.
 *  - Curator OCR enrichment is disabled unless explicitly configured; when
 *    enabled it appends `[OCR: ...]` for image attachments.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ContextEvent } from "@one-persona/protocol";

import {
  CuratorScenario,
  defaultOcrCacheDir,
  extractImagesText,
  helperBinary,
  normalizeOcrText,
  OCR_TEXT_CHARS,
  SWIFT_SOURCE,
  type ChildResult,
  type ProcessRunner,
} from "../src/index.js";
import { InMemoryGateway, makeMessage, makeMessageEvent } from "./helpers.js";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

/** Runner that writes a fake executable at the target path (via compiler) and echoes JSON. */
function makeFakeCompiler() {
  let compileCalls = 0;
  return {
    get calls() {
      return compileCalls;
    },
    async compiler(_swiftc: string, _sourcePath: string, outPath: string): Promise<boolean> {
      compileCalls += 1;
      writeFileSync(outPath, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(outPath, 0o700);
      return true;
    },
  };
}

describe("normalizeOcrText", () => {
  it("strips control characters and collapses whitespace", () => {
    expect(normalizeOcrText("  Hello\u0007   world\u0001\n\tsecond   line  ")).toBe("Hello world second line");
    expect(normalizeOcrText("a\u007fb")).toBe("ab");
    expect(normalizeOcrText("\u0000\u0008\u000b\u000c\u000e\u001f")).toBe("");
    expect(normalizeOcrText(null)).toBe("");
    expect(normalizeOcrText(undefined)).toBe("");
  });

  it("keeps short text untouched and truncates long text with an ellipsis", () => {
    expect(normalizeOcrText("short text")).toBe("short text");
    const long = "x".repeat(400);
    const out = normalizeOcrText(long);
    expect(out.length).toBeLessThanOrEqual(OCR_TEXT_CHARS);
    expect(out.endsWith("…")).toBe(true);
    expect(out.slice(0, -1)).toBe("x".repeat(OCR_TEXT_CHARS - 1));
    // Custom limit.
    expect(normalizeOcrText("abcdefghij", 5)).toBe("abcd…");
  });
});

describe("helperBinary", () => {
  it("no-ops on non-darwin platforms", async () => {
    const cache = tempDir("ocr-cache-");
    const bin = await helperBinary({ cacheDir: cache, platform: "linux", compiler: makeFakeCompiler().compiler });
    expect(bin).toBeNull();
  });

  it("no-ops when swiftc is absent", async () => {
    const cache = tempDir("ocr-cache-");
    const bin = await helperBinary({ cacheDir: cache, platform: "darwin", swiftcPath: null, compiler: makeFakeCompiler().compiler });
    expect(bin).toBeNull();
  });

  it("compiles once into <cacheDir>/vision-ocr-<sha12> with 0700 perms and reuses it", async () => {
    const cache = tempDir("ocr-cache-");
    const fake = makeFakeCompiler();
    const first = await helperBinary({ cacheDir: cache, platform: "darwin", swiftcPath: "/usr/bin/swiftc", compiler: fake.compiler });
    expect(first).not.toBeNull();
    expect(fake.calls).toBe(1);
    const name = first!.split("/").pop()!;
    expect(name).toMatch(/^vision-ocr-[0-9a-f]{12}$/);
    // 0700 perms on the compiled binary.
    const mode = statSync(first!).mode & 0o777;
    expect(mode).toBe(0o700);
    // Second call reuses the cached binary (no recompile).
    const second = await helperBinary({ cacheDir: cache, platform: "darwin", swiftcPath: "/usr/bin/swiftc", compiler: fake.compiler });
    expect(second).toBe(first);
    expect(fake.calls).toBe(1);
    // No staged temp file left behind in the cache dir.
    const entries = readdirSync(cache);
    expect(entries).toEqual([name]);
  });

  it("returns null when compilation fails and leaves no target", async () => {
    const cache = tempDir("ocr-cache-");
    const bin = await helperBinary({
      cacheDir: cache,
      platform: "darwin",
      swiftcPath: "/usr/bin/swiftc",
      compiler: async () => false,
    });
    expect(bin).toBeNull();
    expect(readdirSync(cache)).toEqual([]);
  });

  it("default cache dir honors ONE_PERSONA_HOME", () => {
    const prev = process.env.ONE_PERSONA_HOME;
    process.env.ONE_PERSONA_HOME = "/tmp/one-persona-test-home";
    try {
      expect(defaultOcrCacheDir()).toBe("/tmp/one-persona-test-home/cache");
    } finally {
      if (prev === undefined) delete process.env.ONE_PERSONA_HOME;
      else process.env.ONE_PERSONA_HOME = prev;
    }
    expect(typeof SWIFT_SOURCE).toBe("string");
    expect(SWIFT_SOURCE).toContain("VNRecognizeTextRequest");
  });
});

describe("extractImagesText", () => {
  const okRunner = (captured?: { args?: string[]; tempDir?: string }): ProcessRunner => async (_cmd, args): Promise<ChildResult> => {
    captured!.args = args;
    captured!.tempDir = args[0] ? args[0].replace(/\/img_\d+\.bin$/, "") : undefined;
    // Verify the blobs were written before we echo the OCR result back.
    const payload = args.map((p) => ({
      path: p,
      text: `text of ${readFileSync(p, "utf8").trim()}`,
      error: null,
    }));
    return { stdout: JSON.stringify(payload), stderr: "", code: 0, timedOut: false };
  };

  it("returns {} for an empty batch without touching the filesystem", async () => {
    expect(await extractImagesText([], { cacheDir: tempDir("c-") })).toEqual({});
  });

  it("batch-extracts OCR text and removes the 0700 temp dir in finally", async () => {
    const cache = tempDir("ocr-cache-");
    const compiler = makeFakeCompiler();
    const captured: { args?: string[]; tempDir?: string } = {};
    const results = await extractImagesText(
      [
        ["k1", Buffer.from("alpha")],
        ["k2", Buffer.from("beta")],
        ["k3", Buffer.alloc(0)],
      ],
      { cacheDir: cache, platform: "darwin", swiftcPath: "/usr/bin/swiftc", compiler: compiler.compiler, runner: okRunner(captured) },
    );
    expect(results).toEqual({ k1: "text of alpha", k2: "text of beta" });
    expect(captured.args).toHaveLength(2);
    // The temp dir was removed in `finally`.
    expect(existsSync(captured.tempDir!)).toBe(false);
  });

  it("returns {} cleanly on a timeout and still cleans up the temp dir", async () => {
    const cache = tempDir("ocr-cache-");
    const captured: { args?: string[]; tempDir?: string } = {};
    const timeoutRunner: ProcessRunner = async (_cmd, args) => {
      captured.args = args;
      captured.tempDir = args[0]?.replace(/\/img_\d+\.bin$/, "");
      return { stdout: "", stderr: "killed", code: null, timedOut: true };
    };
    const results = await extractImagesText([["k1", Buffer.from("alpha")]], {
      cacheDir: cache,
      platform: "darwin",
      swiftcPath: "/usr/bin/swiftc",
      compiler: makeFakeCompiler().compiler,
      runner: timeoutRunner,
      timeout: 10,
    });
    expect(results).toEqual({});
    expect(existsSync(captured.tempDir!)).toBe(false);
  });

  it("returns {} on a non-zero exit, malformed JSON, and per-item errors", async () => {
    const cache = tempDir("ocr-cache-");
    const run = (res: Partial<ChildResult>): ProcessRunner => async (): Promise<ChildResult> => ({
      stdout: "",
      stderr: "",
      code: 0,
      timedOut: false,
      ...res,
    });
    const base = { cacheDir: cache, platform: "darwin" as const, swiftcPath: "/usr/bin/swiftc", compiler: makeFakeCompiler().compiler };
    expect(await extractImagesText([["k1", Buffer.from("x")]], { ...base, runner: run({ code: 2 }) })).toEqual({});
    expect(await extractImagesText([["k1", Buffer.from("x")]], { ...base, runner: run({ stdout: "not-json" }) })).toEqual({});
    expect(await extractImagesText([["k1", Buffer.from("x")]], { ...base, runner: run({ stdout: '{"not":"array"}' }) })).toEqual({});
    // A runner that throws is swallowed.
    const throwing: ProcessRunner = async () => {
      throw new Error("spawn failed");
    };
    expect(await extractImagesText([["k1", Buffer.from("x")]], { ...base, runner: throwing })).toEqual({});
    // Per-item error entries are skipped; successful items are kept.
    const mixed: ProcessRunner = async (_cmd, args) => ({
      stdout: JSON.stringify([
        { path: args[0], text: "good", error: null },
        { path: args[0], text: "bad", error: "invalid_image" },
        { path: "/nonexistent", text: "ghost", error: null },
      ]),
      stderr: "",
      code: 0,
      timedOut: false,
    });
    expect(await extractImagesText([["k1", Buffer.from("x")]], { ...base, runner: mixed })).toEqual({ k1: "good" });
  });

  it("no-ops when the helper binary cannot be resolved (non-darwin)", async () => {
    const cache = tempDir("ocr-cache-");
    let ran = false;
    const runner: ProcessRunner = async () => {
      ran = true;
      return { stdout: "[]", stderr: "", code: 0, timedOut: false };
    };
    const results = await extractImagesText([["k1", Buffer.from("x")]], {
      cacheDir: cache,
      platform: "linux",
      compiler: makeFakeCompiler().compiler,
      runner,
    });
    expect(results).toEqual({});
    expect(ran).toBe(false);
  });
});

describe("Curator OCR enrichment", () => {
  function imageMessageEvent(sourceId: string, nativeId: string, text: string): ContextEvent {
    const message = makeMessage({ sourceId, nativeId, conversationNativeId: "c-ocr", text });
    (message as { attachments?: unknown[] }).attachments = [
      { id: "ImgKey12345", kind: "image", urn: "op://demo/media/images/ImgKey12345", fetchable: true },
    ];
    return { ...makeMessageEvent({ eventId: `evt-${sourceId}-${nativeId}`, sourceId, message }), seq: 1 };
  }

  it("is disabled unless an ocr hook is configured (deterministic, no fetch)", async () => {
    const dir = tempDir("orch-ocr-off-");
    const gw = new InMemoryGateway();
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000 });
    curator.onEvents([imageMessageEvent("demo", "m1", "look at this")]);
    const summary = await curator.flush();
    expect(summary).not.toBeNull();
    expect(summary!.digestItems[0]!.text).toContain("look at this");
    expect(summary!.digestItems[0]!.text).not.toContain("[OCR:");
  });

  it("appends [OCR: ...] for image attachments when enabled", async () => {
    const dir = tempDir("orch-ocr-on-");
    const gw = new InMemoryGateway();
    const fetched: string[] = [];
    const seen: string[] = [];
    const curator = new CuratorScenario({
      gateway: gw,
      stateDir: dir,
      batchWindowMs: 60_000,
      ocr: {
        fetchImage: async (urn) => {
          fetched.push(urn);
          return Buffer.from("fake-image-bytes");
        },
        ocr: async (items) => {
          const out: Record<string, string> = {};
          for (const [key] of items) {
            seen.push(key);
            out[key] = "  收据 金额 42 元 \u0007 ";
          }
          return out;
        },
      },
    });
    curator.onEvents([imageMessageEvent("demo", "m1", "look at this")]);
    const summary = await curator.flush();
    expect(summary).not.toBeNull();
    expect(fetched).toEqual(["op://demo/media/images/ImgKey12345"]);
    expect(seen).toHaveLength(1);
    const text = summary!.digestItems[0]!.text;
    expect(text).toContain("look at this");
    expect(text).toContain("[OCR: 收据 金额 42 元]");
  });

  it("swallows fetch/OCR failures and leaves message text unchanged", async () => {
    const dir = tempDir("orch-ocr-fail-");
    const gw = new InMemoryGateway();
    const curator = new CuratorScenario({
      gateway: gw,
      stateDir: dir,
      batchWindowMs: 60_000,
      ocr: {
        fetchImage: async () => {
          throw new Error("boom");
        },
        ocr: async () => {
          throw new Error("ocr boom");
        },
      },
    });
    curator.onEvents([imageMessageEvent("demo", "m1", "plain text")]);
    const summary = await curator.flush();
    expect(summary!.digestItems[0]!.text).toContain("plain text");
    expect(summary!.digestItems[0]!.text).not.toContain("[OCR:");
  });
});
