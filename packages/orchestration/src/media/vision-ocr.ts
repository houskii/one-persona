/**
 * Local macOS Vision OCR helper for extracting text from chat images without
 * external APIs — a TypeScript port of the legacy
 * `plugins/memory_local/vision_ocr.py`.
 *
 * Design:
 *  - `normalizeOcrText` strips control characters, collapses whitespace and
 *    truncates with an ellipsis (default 300 chars).
 *  - The embedded Swift Vision source is compiled ONCE with `swiftc -O` into
 *    `<cacheDir>/vision-ocr-<sha12>` (0700 perms, atomic rename) on `darwin`.
 *    On non-darwin or when `swiftc` is missing, the helper cleanly no-ops
 *    (`helperBinary()` -> null, `extractImagesText()` -> {}).
 *  - `extractImagesText(items, options)` writes blobs into a 0700 temp dir,
 *    runs the helper with a timeout + process-group cleanup, removes the temp
 *    dir in `finally`, and returns `Record<string, string>` of `key -> text`.
 *  - Injectable `runner` / `compiler` hooks let unit tests run hermetically
 *    without spawning `swiftc` or the compiled helper.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Default OCR text cap (chars), matching the Python `OCR_TEXT_CHARS`. */
export const OCR_TEXT_CHARS = 300;
/** Compile timeout (ms) for the one-time Swift build. */
export const OCR_COMPILE_TIMEOUT_MS = 45_000;
/** Per-batch OCR run timeout (ms). */
export const OCR_RUN_TIMEOUT_MS = 30_000;

/** Embedded Swift Vision OCR CLI (identical to the legacy `SWIFT_SOURCE`). */
export const SWIFT_SOURCE = `import Foundation
import Vision
import ImageIO

struct OcrResult: Encodable {
    let path: String
    let text: String
    let error: String?
}

func recognize(path: String) -> OcrResult {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return OcrResult(path: path, text: "", error: "invalid_image")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let observations = request.results ?? []
        let lines = observations.compactMap { $0.topCandidates(1).first?.string }
        return OcrResult(path: path, text: lines.joined(separator: "\\n"), error: nil)
    } catch {
        return OcrResult(path: path, text: "", error: error.localizedDescription)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
let results = args.map(recognize)
do {
    let data = try JSONEncoder().encode(results)
    FileHandle.standardOutput.write(data)
} catch {
    fputs("encode_failed: \\(error)\\n", stderr)
    exit(1)
}
`;

/** Default cache dir: `$ONE_PERSONA_HOME/cache` or `~/.one-persona/cache`. */
export function defaultOcrCacheDir(): string {
  const home = process.env.ONE_PERSONA_HOME?.trim() || join(homedir(), ".one-persona");
  return join(home, "cache");
}

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Normalize raw OCR output for storage:
 *  - strip control chars `[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`
 *  - collapse each line's whitespace, drop empty lines, join with a space
 *  - truncate to `limit` chars, ending in an ellipsis when cut
 */
export function normalizeOcrText(text: string | null | undefined, limit = OCR_TEXT_CHARS): string {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(CONTROL_RE, "");
  const lines = cleaned.split(/\r\n|\r|\n/).map((line) => line.replace(/\s+/g, " ").trim());
  const compact = lines.filter((l) => l !== "").join(" ").trim();
  if (limit && compact.length > limit) {
    const head = compact.slice(0, limit - 1).replace(/\s+$/, "");
    return `${head}…`;
  }
  return compact;
}

/** Result of a helper/compiler child process. */
export interface ChildResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

/**
 * Injectable process runner. Must spawn the command with an explicit argv
 * array (no shell), enforce `timeoutMs` and tear down the whole process group
 * on timeout. `detached` opts into POSIX process-group isolation.
 */
export type ProcessRunner = (command: string, args: string[], opts: { timeoutMs: number; cwd?: string }) => Promise<ChildResult>;

/**
 * Default runner: spawns with `detached: true` (own process group), sends
 * SIGTERM to the whole group (`-pid`) on timeout, then SIGKILL after a short
 * grace period so grandchildren never leak.
 */
export const defaultProcessRunner: ProcessRunner = (command, args, opts) => {
  return new Promise<ChildResult>((resolve) => {
    const isPosix = process.platform !== "win32";
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: isPosix,
      shell: false,
    });
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        if (isPosix) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      const hard = setTimeout(() => killGroup("SIGKILL"), 1_500);
      hard.unref?.();
    }, opts.timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    };
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
  });
};

/** Injectable compiler hook; returns the staged binary path on success. */
export type Compiler = (swiftc: string, sourcePath: string, outPath: string, timeoutMs: number) => Promise<boolean>;

/** Options for `helperBinary` / `extractImagesText`. */
export interface VisionOcrOptions {
  /** Cache directory for the compiled helper (default `defaultOcrCacheDir()`). */
  cacheDir?: string;
  /** Platform override for tests (default `process.platform`). */
  platform?: NodeJS.Platform;
  /** `swiftc` path lookup override (default env `PATH` + `/usr/bin/swiftc`). */
  swiftcPath?: string | null;
  /** Process runner override (tests). */
  runner?: ProcessRunner;
  /** Compiler override (tests): stand in for `swiftc -O` without spawning it. */
  compiler?: Compiler;
}

const sha12 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);

/** Locate `swiftc` on `PATH` or at `/usr/bin/swiftc`. Returns null when absent. */
export function findSwiftc(envPath = process.env.PATH): string | null {
  if (envPath) {
    for (const dir of envPath.split(":")) {
      if (!dir) continue;
      const candidate = join(dir, "swiftc");
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* keep looking */
      }
    }
  }
  try {
    if (statSync("/usr/bin/swiftc").isFile()) return "/usr/bin/swiftc";
  } catch {
    /* not installed */
  }
  return null;
}

/** Default compiler: runs `swiftc -O <src> -o <staged>` then chmods 0700. */
const defaultCompiler: Compiler = async (swiftc, sourcePath, outPath, timeoutMs) => {
  const res = await defaultProcessRunner(swiftc, ["-O", sourcePath, "-o", outPath], { timeoutMs });
  if (res.timedOut || res.code !== 0) return false;
  try {
    chmodSync(outPath, 0o700);
    return existsSync(outPath);
  } catch {
    return false;
  }
};

/**
 * Compile the Swift Vision helper once and reuse it across runs.
 *
 * Returns the binary path, or null on non-darwin / when `swiftc` is missing /
 * when compilation fails. The target `<cacheDir>/vision-ocr-<sha12>` is built
 * into a PID-staged temp file (0700) and atomically renamed into place.
 */
export async function helperBinary(options: VisionOcrOptions = {}): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const cacheDir = options.cacheDir ?? defaultOcrCacheDir();
  const digest = sha12(SWIFT_SOURCE);
  const target = join(cacheDir, `vision-ocr-${digest}`);
  if (isExecutable(target)) return target;
  const swiftc = options.swiftcPath !== undefined ? options.swiftcPath : findSwiftc();
  if (!swiftc) return null;
  const compile = options.compiler ?? defaultCompiler;
  try {
    mkdirMode0700(cacheDir);
    if (isExecutable(target)) return target;
    const staged = join(cacheDir, `.vision-ocr-${process.pid}-${digest}`);
    const buildDir = mkdtempSync(join(tmpdir(), "persona-ocr-build-"));
    try {
      const src = join(buildDir, "vision_ocr.swift");
      writeFileSync(src, SWIFT_SOURCE, "utf8");
      const ok = await compile(swiftc, src, staged, OCR_COMPILE_TIMEOUT_MS);
      if (!ok || !isExecutable(staged)) {
        safeUnlink(staged);
        return null;
      }
      try {
        chmodSync(staged, 0o700);
      } catch {
        /* best effort */
      }
      renameSync(staged, target);
      return target;
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

function mkdirMode0700(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}

function isExecutable(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function safeUnlink(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    /* ignore */
  }
}

export interface ExtractImagesTextOptions extends VisionOcrOptions {
  /** OCR run timeout (ms), default `OCR_RUN_TIMEOUT_MS`. */
  timeout?: number;
  /** Max text chars per image, default `OCR_TEXT_CHARS`. */
  limit?: number;
}

/**
 * Run macOS Vision OCR on a batch of `[key, bytes]` pairs. Returns `{key: text}`
 * for every successful item (items whose OCR errored or returned no text are
 * omitted). A 0700 temp dir holds the blobs and is always removed in
 * `finally`; the helper runs with a timeout and process-group cleanup.
 */
export async function extractImagesText(
  items: ReadonlyArray<readonly [string, Uint8Array | Buffer]>,
  options: ExtractImagesTextOptions = {},
): Promise<Record<string, string>> {
  if (!items || items.length === 0) return {};
  const binary = await helperBinary(options);
  if (!binary) return {};
  const timeout = options.timeout ?? OCR_RUN_TIMEOUT_MS;
  const limit = options.limit ?? OCR_TEXT_CHARS;
  const runner = options.runner ?? defaultProcessRunner;
  const tempDir = mkdtempSync(join(tmpdir(), "persona-ocr-"));
  try {
    chmodSync(tempDir, 0o700);
  } catch {
    /* best effort */
  }
  try {
    const pathToKey = new Map<string, string>();
    const paths: string[] = [];
    let index = 0;
    for (const [key, blob] of items) {
      if (!blob || blob.length === 0) {
        index += 1;
        continue;
      }
      const filePath = join(tempDir, `img_${index}.bin`);
      writeFileSync(filePath, blob);
      pathToKey.set(filePath, key);
      paths.push(filePath);
      index += 1;
    }
    if (paths.length === 0) return {};
    let result: ChildResult;
    try {
      result = await runner(binary, paths, { timeoutMs: timeout });
    } catch {
      return {};
    }
    if (result.timedOut || result.code !== 0) return {};
    let payload: unknown;
    try {
      payload = JSON.parse(result.stdout);
    } catch {
      return {};
    }
    if (!Array.isArray(payload)) return {};
    const out: Record<string, string> = {};
    for (const entry of payload) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { path?: unknown; text?: unknown; error?: unknown };
      const key = typeof rec.path === "string" ? pathToKey.get(rec.path) : undefined;
      if (key === undefined || rec.error) continue;
      out[key] = normalizeOcrText(typeof rec.text === "string" ? rec.text : "", limit);
    }
    return out;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** List files in a directory (test helper for temp-dir cleanup assertions). */
export function listDirEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
