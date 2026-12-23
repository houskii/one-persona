/**
 * Request authentication + authorization for the three client classes:
 *
 *  1. Web workbench  -> `op_session` HttpOnly cookie (+ `X-CSRF-Token` on
 *                       mutating requests + Origin check).
 *  2. Mobile app     -> `Authorization: Bearer opr_/opa_...` (no CSRF).
 *  3. Headless/CLI   -> `Authorization: Bearer opk_...` or `X-API-Key`.
 *
 * Tokens are NEVER accepted from URL query strings (`?token=` / `?api_key=`
 * are ignored entirely; credentials are only read from headers/cookies).
 */
import type { IncomingMessage } from "node:http";

import type { TokenScope } from "@one-persona/protocol";

import { ApiError } from "../errors.js";
import { AuthStore } from "./auth-store.js";
import { parseCookies, safeEqual, sha256Hex } from "./crypto.js";

export type ClientType = "web" | "mobile" | "api_key" | "anonymous";

export interface Principal {
  client_type: ClientType;
  /** Stable id for the credential (session id / key id / device id). */
  id: string;
  scopes: TokenScope[];
  session_id?: string;
  key_id?: string;
  device_id?: string;
  expires_at_ms?: number;
  /** Only populated for web sessions (never for Bearer). */
  csrf_token?: string;
}

export const SESSION_COOKIE = "op_session";
export const CSRF_HEADER = "x-csrf-token";

export interface AuthenticatorOptions {
  store: AuthStore;
  /** Extra allowed origins for mutating cookie-auth requests. */
  allowedOrigins?: string[];
  /** Trust `X-Forwarded-Proto: https` (behind a TLS-terminating proxy). */
  trustProxy?: boolean;
  /** Force `; Secure` on cookies. */
  secureCookies?: boolean;
}

export type MutatingMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export function isMutatingMethod(method: string): method is MutatingMethod {
  const m = method.toUpperCase();
  return m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE";
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0];
  return v;
}

/** Extract the `Authorization: Bearer <token>` value (or X-API-Key). */
export function extractBearerToken(req: IncomingMessage): { token: string; source: "bearer" | "x-api-key" } | null {
  const auth = headerValue(req, "authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) return { token: match[1].trim(), source: "bearer" };
  }
  const apiKey = headerValue(req, "x-api-key");
  if (apiKey && apiKey.trim()) return { token: apiKey.trim(), source: "x-api-key" };
  return null;
}

export function extractSessionCookie(req: IncomingMessage): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const value = cookies[SESSION_COOKIE];
  return value && value.length > 0 ? value : null;
}

export class Authenticator {
  readonly store: AuthStore;
  private readonly allowedOrigins: Set<string>;
  private readonly trustProxy: boolean;
  private readonly secureCookies: boolean;

  constructor(options: AuthenticatorOptions) {
    this.store = options.store;
    this.allowedOrigins = new Set((options.allowedOrigins ?? []).map((o) => normalizeOrigin(o)));
    this.trustProxy = options.trustProxy ?? false;
    this.secureCookies = options.secureCookies ?? false;
  }

  /**
   * Resolve the principal for a request, or `null` when unauthenticated.
   * Applies CSRF + Origin defense for cookie-authenticated mutating requests.
   * Throws `ApiError(403)` on CSRF/Origin failure.
   */
  authenticate(req: IncomingMessage): Principal | null {
    const bearer = extractBearerToken(req);
    if (bearer) {
      return this.verifyBearer(bearer.token);
    }
    const sessionToken = extractSessionCookie(req);
    if (sessionToken) {
      const session = this.store.verifyWebSession(sessionToken);
      if (!session) return null;
      if (isMutatingMethod(req.method ?? "GET")) {
        this.assertCsrfAndOrigin(req, session.csrf_hash);
      }
      return {
        client_type: "web",
        id: session.id,
        session_id: session.id,
        scopes: [...session.scopes],
        expires_at_ms: session.expires_at_ms,
        csrf_token: session.csrf_hash, // caller re-issues via /auth/session; never the plaintext
      };
    }
    return null;
  }

  private verifyBearer(token: string): Principal | null {
    if (token.startsWith("opk_")) {
      const rec = this.store.verifyApiKey(token);
      if (!rec) return null;
      return {
        client_type: "api_key",
        id: rec.id,
        key_id: rec.id,
        scopes: [...rec.scopes],
      };
    }
    if (token.startsWith("opa_")) {
      const session = this.store.verifyAccessToken(token);
      if (!session) return null;
      return {
        client_type: "mobile",
        id: session.id,
        session_id: session.id,
        device_id: session.device_id,
        scopes: [...session.scopes],
        expires_at_ms: session.access_expires_at_ms,
      };
    }
    return null;
  }

  /** CSRF + Origin check for cookie-authenticated mutating requests. */
  private assertCsrfAndOrigin(req: IncomingMessage, csrfHash: string): void {
    const origin = headerValue(req, "origin");
    if (origin !== undefined && !this.isAllowedOrigin(req, origin)) {
      throw ApiError.forbidden("origin not allowed");
    }
    const csrfHeader = headerValue(req, CSRF_HEADER);
    if (!csrfHeader || !safeEqual(csrfHash, sha256Hex(csrfHeader))) {
      throw ApiError.forbidden("missing or invalid csrf token");
    }
  }

  isAllowedOrigin(req: IncomingMessage, origin: string): boolean {
    if (origin === "null" || origin === "") return false;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    const normalized = normalizeOrigin(origin);
    if (this.allowedOrigins.has(normalized)) return true;
    // Same host/port as the request's Host header.
    const host = headerValue(req, "host");
    if (!host) return false;
    const proto = this.isHttps(req) ? "https:" : "http:";
    const expectedHost = normalizeHost(host);
    const originHost = normalizeHost(parsed.host);
    if (originHost === expectedHost && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
      // Same host/port (also allow the https variant when behind a TLS proxy).
      if (parsed.protocol === proto || this.trustProxy) return true;
      return parsed.protocol === "https:" && parsed.port === "";
    }
    return false;
  }

  isHttps(req: IncomingMessage): boolean {
    if ((req.socket as { encrypted?: boolean }).encrypted) return true;
    if (this.trustProxy) {
      const xfp = headerValue(req, "x-forwarded-proto");
      if (xfp && xfp.split(",")[0]!.trim().toLowerCase() === "https") return true;
    }
    return false;
  }

  /** Whether cookies should carry `; Secure`. */
  cookieSecure(req: IncomingMessage): boolean {
    return this.secureCookies || this.isHttps(req);
  }

  /** Build the `Set-Cookie` header value for a web session. */
  sessionCookie(req: IncomingMessage, token: string, maxAgeSeconds: number): string {
    const parts = [
      `${SESSION_COOKIE}=${token}`,
      "HttpOnly",
      "SameSite=Lax",
      "Path=/",
      `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ];
    if (this.cookieSecure(req)) parts.push("Secure");
    return parts.join("; ");
  }

  clearSessionCookie(req: IncomingMessage): string {
    const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
    if (this.cookieSecure(req)) parts.push("Secure");
    return parts.join("; ");
  }
}

function normalizeOrigin(origin: string): string {
  try {
    const u = new URL(origin);
    return `${u.protocol}//${normalizeHost(u.host)}`;
  } catch {
    return origin;
  }
}

function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  // Strip default ports.
  return lower.replace(/:80$/, "").replace(/:443$/, "");
}

/** True when the principal holds every required scope. */
export function hasScopes(principal: Principal, required: readonly TokenScope[]): boolean {
  if (required.length === 0) return true;
  const set = new Set(principal.scopes);
  return required.every((s) => set.has(s));
}

/** True when the principal holds ANY of the alternative scope sets. */
export function hasAnyScopeGroup(principal: Principal, groups: readonly (readonly TokenScope[])[]): boolean {
  return groups.some((group) => hasScopes(principal, group));
}

/**
 * Require an authenticated principal with at least one of the acceptable
 * scope groups: 401 when anonymous, 403 `forbidden` when scoped insufficiently.
 */
export function requireScopes(
  principal: Principal | null,
  groups: readonly (readonly TokenScope[])[],
): Principal {
  if (!principal || principal.client_type === "anonymous") {
    throw ApiError.unauthorized();
  }
  if (!hasAnyScopeGroup(principal, groups)) {
    throw ApiError.forbidden("insufficient scope");
  }
  return principal;
}
