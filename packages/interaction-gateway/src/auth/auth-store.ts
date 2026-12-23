/**
 * Auth state store: persists `stateDir/auth.json` (atomic temp+rename, 0600 in
 * a 0700 dir) and exposes all credential verification / rotation / revocation
 * operations.
 *
 * Security invariants:
 *  - Only SHA-256 hashes of API keys, access/refresh tokens, web session secrets,
 *    CSRF tokens and one-time pairing codes are persisted. Plaintext is returned
 *    once from the issuing call and never stored.
 *  - Every secret comparison uses `crypto.timingSafeEqual` via `safeEqual`.
 *  - Pairing code exchange is single-use and atomic (in-process synchronous
 *    check-and-delete).
 *  - Refresh token rotation revokes the previous refresh token; reuse of a
 *    rotated refresh token returns null (401).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TOKEN_SCOPES,
  type TokenScope,
} from "@one-persona/protocol";

import {
  formatPairingCode,
  normalizePairingCode,
  randomBase32,
  randomToken,
  safeEqual,
  sha256Hex,
  writeSecretFileAtomic,
} from "./crypto.js";

export interface ApiKeyRecord {
  id: string;
  name: string;
  /** Display prefix (`opk_xxxx...`) — never the full key. */
  prefix: string;
  key_hash: string;
  scopes: TokenScope[];
  created_at_ms: number;
  revoked_at_ms: number | null;
}

export interface WebSessionRecord {
  id: string;
  /** SHA-256 of the opaque cookie value. */
  session_hash: string;
  csrf_hash: string;
  scopes: TokenScope[];
  created_at_ms: number;
  expires_at_ms: number;
  revoked_at_ms: number | null;
}

export interface PairingCodeRecord {
  id: string;
  code_hash: string;
  scopes: TokenScope[];
  label?: string;
  created_at_ms: number;
  expires_at_ms: number;
  used_at_ms: number | null;
  revoked_at_ms: number | null;
}

export interface MobileSessionRecord {
  id: string;
  device_id: string;
  access_hash: string;
  refresh_hash: string;
  scopes: TokenScope[];
  created_at_ms: number;
  access_expires_at_ms: number;
  refresh_expires_at_ms: number;
  refresh_revoked_at_ms: number | null;
  revoked_at_ms: number | null;
}

export interface AuthStateFile {
  version: 1;
  updated_at_ms: number;
  api_keys: ApiKeyRecord[];
  web_sessions: WebSessionRecord[];
  pairing_codes: PairingCodeRecord[];
  mobile_sessions: MobileSessionRecord[];
}

export interface AuthStoreOptions {
  stateDir: string;
  /** Web session TTL (default 12h). */
  webSessionTtlMs?: number;
  /** Access token TTL (default 1h). */
  accessTokenTtlMs?: number;
  /** Refresh token TTL (default 30d). */
  refreshTokenTtlMs?: number;
  /** One-time pairing code TTL (default 5 min). */
  pairingCodeTtlMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

export interface CreatedApiKey {
  record: ApiKeyRecord;
  key: string;
}

export interface CreatedWebSession {
  record: WebSessionRecord;
  sessionToken: string;
  csrfToken: string;
}

export interface IssuedPairingCode {
  record: PairingCodeRecord;
  code: string;
  expires_at_ms: number;
}

export interface ExchangedMobileTokens {
  session: MobileSessionRecord;
  access_token: string;
  refresh_token: string;
  access_expires_at_ms: number;
  refresh_expires_at_ms: number;
  scopes: TokenScope[];
  device_id: string;
}

export interface RotatedMobileTokens {
  access_token: string;
  refresh_token: string;
  access_expires_at_ms: number;
  refresh_expires_at_ms: number;
  scopes: TokenScope[];
  device_id: string;
}

const AUTH_FILE = "auth.json";
const MAX_RECORDS = 10_000;
const DEFAULT_WEB_TTL = 12 * 3_600_000;
const DEFAULT_ACCESS_TTL = 3_600_000;
const DEFAULT_REFRESH_TTL = 30 * 24 * 3_600_000;
const DEFAULT_PAIRING_TTL = 5 * 60_000;

export function dedupeScopes(scopes: readonly TokenScope[]): TokenScope[] {
  const set = new Set<TokenScope>();
  for (const s of scopes) {
    if ((TOKEN_SCOPES as readonly string[]).includes(s)) set.add(s);
  }
  return [...set];
}

export class AuthStore {
  private readonly stateDir: string;
  private readonly filePath: string;
  private readonly webSessionTtlMs: number;
  private readonly accessTokenTtlMs: number;
  private readonly refreshTokenTtlMs: number;
  private readonly pairingCodeTtlMs: number;
  private readonly now: () => number;
  private state: AuthStateFile;
  /**
   * Plaintext CSRF tokens kept IN MEMORY ONLY (never persisted), mirrored to
   * `GET /auth/session` for the already-authenticated web session. A CSRF
   * token is not an authentication secret (useless without the HttpOnly
   * cookie); after a server restart the session keeps working but a fresh
   * token is not recoverable, so the client re-logs in.
   */
  private readonly csrfMirror = new Map<string, string>();

  constructor(options: AuthStoreOptions) {
    this.stateDir = options.stateDir;
    this.filePath = join(options.stateDir, AUTH_FILE);
    this.webSessionTtlMs = options.webSessionTtlMs ?? DEFAULT_WEB_TTL;
    this.accessTokenTtlMs = options.accessTokenTtlMs ?? DEFAULT_ACCESS_TTL;
    this.refreshTokenTtlMs = options.refreshTokenTtlMs ?? DEFAULT_REFRESH_TTL;
    this.pairingCodeTtlMs = options.pairingCodeTtlMs ?? DEFAULT_PAIRING_TTL;
    this.now = options.now ?? (() => Date.now());
    this.state = this.load();
  }

  get file(): string {
    return this.filePath;
  }

  private load(): AuthStateFile {
    const empty: AuthStateFile = {
      version: 1,
      updated_at_ms: this.now(),
      api_keys: [],
      web_sessions: [],
      pairing_codes: [],
      mobile_sessions: [],
    };
    if (!existsSync(this.filePath)) return empty;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<AuthStateFile>;
      if (!raw || typeof raw !== "object") return empty;
      return {
        version: 1,
        updated_at_ms: typeof raw.updated_at_ms === "number" ? raw.updated_at_ms : this.now(),
        api_keys: Array.isArray(raw.api_keys) ? raw.api_keys : [],
        web_sessions: Array.isArray(raw.web_sessions) ? raw.web_sessions : [],
        pairing_codes: Array.isArray(raw.pairing_codes) ? raw.pairing_codes : [],
        mobile_sessions: Array.isArray(raw.mobile_sessions) ? raw.mobile_sessions : [],
      };
    } catch {
      return empty;
    }
  }

  private persist(): void {
    this.state.updated_at_ms = this.now();
    // Bound growth: prune expired/revoked records once over the cap.
    if (this.state.web_sessions.length > MAX_RECORDS) this.pruneWebSessions();
    if (this.state.mobile_sessions.length > MAX_RECORDS) this.pruneMobileSessions();
    if (this.state.pairing_codes.length > MAX_RECORDS) this.prunePairingCodes();
    writeSecretFileAtomic(this.filePath, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private pruneWebSessions(): void {
    const t = this.now();
    this.state.web_sessions = this.state.web_sessions.filter(
      (s) => s.revoked_at_ms === null && s.expires_at_ms > t,
    );
  }

  private pruneMobileSessions(): void {
    const t = this.now();
    this.state.mobile_sessions = this.state.mobile_sessions.filter(
      (s) => s.revoked_at_ms === null && s.refresh_expires_at_ms > t,
    );
  }

  private prunePairingCodes(): void {
    const t = this.now();
    this.state.pairing_codes = this.state.pairing_codes.filter(
      (c) => c.used_at_ms === null && c.revoked_at_ms === null && c.expires_at_ms > t,
    );
  }

  // -------------------------------------------------------------------------
  // Scoped API keys
  // -------------------------------------------------------------------------

  createApiKey(name: string, scopes: readonly TokenScope[]): CreatedApiKey {
    const cleanScopes = dedupeScopes(scopes);
    if (cleanScopes.length === 0) throw new Error("at least one valid scope is required");
    const key = randomToken("opk_", 32);
    const record: ApiKeyRecord = {
      id: `key_${randomBytes(8).toString("hex")}`,
      name,
      prefix: key.slice(0, 12),
      key_hash: sha256Hex(key),
      scopes: cleanScopes,
      created_at_ms: this.now(),
      revoked_at_ms: null,
    };
    this.state.api_keys.push(record);
    this.persist();
    return { record, key };
  }

  listApiKeys(): ApiKeyRecord[] {
    return this.state.api_keys.map((k) => ({ ...k, scopes: [...k.scopes] }));
  }

  revokeApiKey(id: string): boolean {
    const rec = this.state.api_keys.find((k) => k.id === id);
    if (!rec) return false;
    if (rec.revoked_at_ms === null) {
      rec.revoked_at_ms = this.now();
      this.persist();
    }
    return true;
  }

  /** Verify a plaintext `opk_...` key. Returns the record or null. */
  verifyApiKey(plaintext: string): ApiKeyRecord | null {
    if (!plaintext.startsWith("opk_")) return null;
    const hash = sha256Hex(plaintext);
    let matched: ApiKeyRecord | null = null;
    for (const rec of this.state.api_keys) {
      if (safeEqual(rec.key_hash, hash)) matched = rec;
    }
    if (!matched) return null;
    if (matched.revoked_at_ms !== null) return null;
    return { ...matched, scopes: [...matched.scopes] };
  }

  // -------------------------------------------------------------------------
  // Web sessions (HttpOnly cookie + CSRF)
  // -------------------------------------------------------------------------

  createWebSession(scopes: readonly TokenScope[]): CreatedWebSession {
    const cleanScopes = dedupeScopes(scopes);
    const sessionToken = randomToken("ops_", 32);
    const csrfToken = randomToken("opc_", 24);
    const createdAt = this.now();
    const record: WebSessionRecord = {
      id: `ws_${randomBytes(8).toString("hex")}`,
      session_hash: sha256Hex(sessionToken),
      csrf_hash: sha256Hex(csrfToken),
      scopes: cleanScopes,
      created_at_ms: createdAt,
      expires_at_ms: createdAt + this.webSessionTtlMs,
      revoked_at_ms: null,
    };
    this.state.web_sessions.push(record);
    this.csrfMirror.set(record.id, csrfToken);
    this.persist();
    return { record, sessionToken, csrfToken };
  }

  verifyWebSession(sessionToken: string): WebSessionRecord | null {
    if (!sessionToken) return null;
    const hash = sha256Hex(sessionToken);
    let matched: WebSessionRecord | null = null;
    for (const rec of this.state.web_sessions) {
      if (safeEqual(rec.session_hash, hash)) matched = rec;
    }
    if (!matched) return null;
    if (matched.revoked_at_ms !== null) return null;
    if (matched.expires_at_ms <= this.now()) return null;
    return { ...matched, scopes: [...matched.scopes] };
  }

  /** Return the in-memory plaintext CSRF token for a valid web session. */
  csrfTokenForSession(sessionId: string): string | null {
    const rec = this.state.web_sessions.find((s) => s.id === sessionId);
    if (!rec || rec.revoked_at_ms !== null || rec.expires_at_ms <= this.now()) return null;
    return this.csrfMirror.get(sessionId) ?? null;
  }

  verifyCsrf(session: WebSessionRecord, candidate: string | undefined): boolean {
    if (!candidate) return false;
    return safeEqual(session.csrf_hash, sha256Hex(candidate));
  }

  revokeWebSession(sessionToken: string): boolean {
    const hash = sha256Hex(sessionToken);
    let found = false;
    for (const rec of this.state.web_sessions) {
      if (safeEqual(rec.session_hash, hash)) {
        if (rec.revoked_at_ms === null) rec.revoked_at_ms = this.now();
        this.csrfMirror.delete(rec.id);
        found = true;
      }
    }
    if (found) this.persist();
    return found;
  }

  // -------------------------------------------------------------------------
  // One-time pairing codes -> mobile bearer tokens
  // -------------------------------------------------------------------------

  createPairingCode(scopes: readonly TokenScope[], label?: string): IssuedPairingCode {
    const cleanScopes = dedupeScopes(scopes);
    if (cleanScopes.length === 0) throw new Error("at least one valid scope is required");
    const normalized = randomBase32(10);
    const createdAt = this.now();
    const record: PairingCodeRecord = {
      id: `pair_${randomBytes(6).toString("hex")}`,
      code_hash: sha256Hex(normalized),
      scopes: cleanScopes,
      ...(label ? { label } : {}),
      created_at_ms: createdAt,
      expires_at_ms: createdAt + this.pairingCodeTtlMs,
      used_at_ms: null,
      revoked_at_ms: null,
    };
    this.state.pairing_codes.push(record);
    this.persist();
    return { record, code: formatPairingCode(normalized), expires_at_ms: record.expires_at_ms };
  }

  /**
   * Exchange a one-time pairing code for a mobile bearer session. Atomic
   * single-use: the code is marked used + persisted BEFORE tokens are returned,
   * so a second exchange always fails.
   */
  exchangePairingCode(code: string, deviceId?: string): ExchangedMobileTokens | null {
    const normalized = normalizePairingCode(code);
    if (normalized.length < 6) return null;
    const hash = sha256Hex(normalized);
    const t = this.now();
    let matched: PairingCodeRecord | null = null;
    for (const rec of this.state.pairing_codes) {
      if (safeEqual(rec.code_hash, hash)) matched = rec;
    }
    if (!matched) return null;
    if (matched.used_at_ms !== null || matched.revoked_at_ms !== null) return null;
    if (matched.expires_at_ms <= t) return null;
    // Single-use: consume immediately.
    matched.used_at_ms = t;
    const access = randomToken("opa_", 32);
    const refresh = randomToken("opr_", 32);
    const device = deviceId || `dev_${randomBytes(6).toString("hex")}`;
    const session: MobileSessionRecord = {
      id: `ms_${randomBytes(8).toString("hex")}`,
      device_id: device,
      access_hash: sha256Hex(access),
      refresh_hash: sha256Hex(refresh),
      scopes: [...matched.scopes],
      created_at_ms: t,
      access_expires_at_ms: t + this.accessTokenTtlMs,
      refresh_expires_at_ms: t + this.refreshTokenTtlMs,
      refresh_revoked_at_ms: null,
      revoked_at_ms: null,
    };
    this.state.mobile_sessions.push(session);
    this.persist();
    return {
      session: { ...session, scopes: [...session.scopes] },
      access_token: access,
      refresh_token: refresh,
      access_expires_at_ms: session.access_expires_at_ms,
      refresh_expires_at_ms: session.refresh_expires_at_ms,
      scopes: [...session.scopes],
      device_id: device,
    };
  }

  /** Verify a mobile access token (Bearer). Returns the session or null. */
  verifyAccessToken(token: string): MobileSessionRecord | null {
    if (!token) return null;
    const hash = sha256Hex(token);
    let matched: MobileSessionRecord | null = null;
    for (const rec of this.state.mobile_sessions) {
      if (safeEqual(rec.access_hash, hash)) matched = rec;
    }
    if (!matched) return null;
    if (matched.revoked_at_ms !== null) return null;
    if (matched.access_expires_at_ms <= this.now()) return null;
    return { ...matched, scopes: [...matched.scopes] };
  }

  /**
   * Rotate a refresh token: revokes the presented token and issues a fresh
   * access + refresh pair bound to the same session. Reuse of a rotated
   * refresh token returns null.
   */
  rotateRefreshToken(refreshToken: string): RotatedMobileTokens | null {
    if (!refreshToken) return null;
    const hash = sha256Hex(refreshToken);
    const t = this.now();
    let matched: MobileSessionRecord | null = null;
    for (const rec of this.state.mobile_sessions) {
      if (safeEqual(rec.refresh_hash, hash)) matched = rec;
    }
    if (!matched) return null;
    if (matched.revoked_at_ms !== null || matched.refresh_revoked_at_ms !== null) return null;
    if (matched.refresh_expires_at_ms <= t) return null;
    const access = randomToken("opa_", 32);
    const refresh = randomToken("opr_", 32);
    matched.access_hash = sha256Hex(access);
    matched.refresh_hash = sha256Hex(refresh);
    matched.access_expires_at_ms = t + this.accessTokenTtlMs;
    matched.refresh_expires_at_ms = t + this.refreshTokenTtlMs;
    this.persist();
    return {
      access_token: access,
      refresh_token: refresh,
      access_expires_at_ms: matched.access_expires_at_ms,
      refresh_expires_at_ms: matched.refresh_expires_at_ms,
      scopes: [...matched.scopes],
      device_id: matched.device_id,
    };
  }

  /** Revoke a mobile session by refresh token or access token (or session id). */
  revokeMobileSession(token: string): boolean {
    if (!token) return false;
    const hash = sha256Hex(token);
    let found = false;
    for (const rec of this.state.mobile_sessions) {
      if (
        safeEqual(rec.refresh_hash, hash) ||
        safeEqual(rec.access_hash, hash) ||
        rec.id === token
      ) {
        if (rec.revoked_at_ms === null) rec.revoked_at_ms = this.now();
        found = true;
      }
    }
    if (found) this.persist();
    return found;
  }

  listMobileSessions(): Array<Omit<MobileSessionRecord, "access_hash" | "refresh_hash">> {
    return this.state.mobile_sessions.map(({ access_hash: _a, refresh_hash: _r, ...rest }) => ({
      ...rest,
      scopes: [...rest.scopes],
    }));
  }
}

/** Ensure a directory exists with 0700 (best effort chmod). */
export function ensureAuthDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
}
