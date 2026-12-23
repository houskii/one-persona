/**
 * In-memory auth state for the web workbench.
 *
 * Security invariants:
 * - The `csrf_token` lives ONLY in React memory (this module's variable).
 *   It is NEVER written to `localStorage`/`sessionStorage`, NEVER placed in a
 *   URL query string, and NEVER rendered into a `<meta>` tag.
 * - The session itself is carried by an `HttpOnly` cookie set by the gateway;
 *   JavaScript never sees or stores the bearer credential.
 */
import type { SessionInfo, TokenScope } from "./types";

export interface AuthState {
  status: "loading" | "authenticated" | "anonymous";
  session: SessionInfo | null;
}

let csrfToken: string | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function onSessionChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

/** Set (or clear) the in-memory CSRF token. Exported for the auth flow + tests. */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
  emit();
}

export function hasScope(session: SessionInfo | null, scope: TokenScope): boolean {
  return !!session?.scopes?.includes(scope);
}
