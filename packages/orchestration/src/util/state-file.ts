/**
 * Atomic local state persistence helpers for L3 orchestration.
 *
 * Every state file lives inside `stateDir` with `0700` directory / `0600`
 * file permissions and is written via temp file + fsync + rename so a crash
 * or concurrent reader never observes a partially written file.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

/** Recursively create a directory with `0700` permissions (best effort chmod). */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore on platforms that do not support chmod */
  }
}

/** Read and parse a JSON state file. Returns `undefined` when missing/corrupt. */
export function readJsonFile<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8");
    if (raw.trim() === "") return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Write JSON to `path` atomically: write to a sibling temp file (0600), fsync,
 * then rename over the destination. Renames within the same directory are
 * atomic on POSIX.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  const dir = dirname(path);
  ensureDir(dir);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, payload, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
    try {
      chmodSync(path, 0o600);
    } catch {
      /* ignore */
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** Convenience: path inside a state dir. */
export function statePath(stateDir: string, name: string): string {
  return join(stateDir, name);
}

/** Ensure a state directory exists. */
export function ensureStateDir(stateDir: string): void {
  ensureDir(stateDir);
}
