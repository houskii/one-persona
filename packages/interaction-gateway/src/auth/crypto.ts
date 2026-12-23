/**
 * Low-level credential primitives: hashing, opaque token generation,
 * constant-time comparison, cookie parsing and atomic file persistence.
 *
 * Invariant: ONLY SHA-256 hashes of secrets are ever stored on disk. Plaintext
 * tokens exist only in memory / in the HTTP response that issued them.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

const BASE32_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time string comparison (handles unequal lengths without short-circuit). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Compare against itself so timing does not depend on prefix similarity.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** URL-safe opaque token of `bytes` bytes of randomness (hex). */
export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}${randomBytes(bytes).toString("hex")}`;
}

/** Crockford base32 code of `length` chars (used for one-time pairing codes). */
export function randomBase32(length: number): string {
  const raw = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += BASE32_CROCKFORD[raw[i]! % BASE32_CROCKFORD.length];
  }
  return out;
}

/** Normalize a user-supplied pairing code (case-insensitive, strip dashes/spaces). */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/I/g, "1")
    .replace(/L/g, "1");
}

export function formatPairingCode(code: string): string {
  // 10 chars -> XXXXX-XXXXX (display convenience; the stored/given form is normalized)
  const norm = normalizePairingCode(code);
  if (norm.length === 10) return `${norm.slice(0, 5)}-${norm.slice(5)}`;
  return norm;
}

/** Parse a `Cookie` request header into a name -> value map. */
export function parseCookies(header: string | string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const raw = Array.isArray(header) ? header.join("; ") : header;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/** Atomically write a secret state file with `0600` perms (temp + fsync + rename). */
export function writeSecretFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirname(path), 0o700);
  } catch {
    /* best effort */
  }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}

export const AUTH_FILE_PERMS = 0o600;
export const AUTH_DIR_PERMS = 0o700;
