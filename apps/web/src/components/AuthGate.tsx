/**
 * Login gate: probes `GET /api/v1/auth/session` on mount (credentials: include)
 * and, when 401, shows the Liquid Glass login card supporting BOTH a passcode
 * (`POST /api/v1/auth/web/login { passcode }`) and a one-time pairing code
 * (`{ pairing_code }`).
 *
 * The returned `csrf_token` is stored strictly in React/module memory
 * (`api/session.ts`) — never `localStorage`, never in a URL, never in `<meta>`.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { api, ApiError } from "../api/client";
import { getCsrfToken, setCsrfToken } from "../api/session";
import { copy } from "../lib/copy";
import type { SessionInfo } from "../api/types";

export interface AuthGateProps {
  /** Called whenever the session becomes authenticated (or refreshed). */
  onSession?: (session: SessionInfo) => void;
  /** Render prop for the authenticated app. */
  children: (helpers: { onSignedOut: () => void }) => React.ReactNode;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
}

type LoginMode = "passcode" | "pairing";

export function AuthGate({ onSession, children, fetchImpl }: AuthGateProps) {
  const [status, setStatus] = useState<"loading" | "authenticated" | "anonymous">("loading");
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [mode, setMode] = useState<LoginMode>("passcode");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  const doFetch = useCallback<typeof fetch>(
    (input, init) => (fetchImpl ? fetchImpl(input, init) : fetch(input, init)),
    [fetchImpl],
  );

  const applySession = useCallback(
    (s: SessionInfo) => {
      // Keep the CSRF token strictly in memory.
      setCsrfToken(s.csrf_token ?? getCsrfToken());
      setSession(s);
      setStatus("authenticated");
      setError(null);
      onSession?.(s);
    },
    [onSession],
  );

  const probe = useCallback(async () => {
    try {
      const s = await apiRequestWith(doFetch, "/api/v1/auth/session");
      if (!mounted.current) return;
      applySession(s);
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setStatus("anonymous");
      } else {
        // Network error — still show the login card so the user can retry.
        setStatus("anonymous");
        setError("Unable to reach the gateway. Check that op-server is running.");
      }
    }
  }, [applySession, doFetch]);

  useEffect(() => {
    mounted.current = true;
    void probe();
    return () => {
      mounted.current = false;
    };
  }, [probe]);

  const signIn = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    if (!trimmed) {
      setError(mode === "passcode" ? "Enter your passcode." : "Enter your pairing code.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = mode === "passcode" ? { passcode: trimmed } : { pairing_code: trimmed };
      const res = await apiRequestWith<
        typeof fetch,
        { csrf_token: string; expires_at_ms: number; scopes: SessionInfo["scopes"] }
      >(doFetch, "/api/v1/auth/web/login", {
        method: "POST",
        body,
      });
      const s: SessionInfo = {
        client_type: "web",
        scopes: res.scopes,
        expires_at_ms: res.expires_at_ms,
        csrf_token: res.csrf_token,
      };
      if (!mounted.current) return;
      applySession(s);
      setValue("");
    } catch (err) {
      if (!mounted.current) return;
      if (err instanceof ApiError && err.status === 401) setError(copy.loginInvalid);
      else setError(err instanceof Error ? err.message : copy.loginFailure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const handleSignedOut = useCallback(async () => {
    try {
      await apiRequestWith(doFetch, "/api/v1/auth/web/logout", { method: "POST", body: {} });
    } catch {
      /* best-effort logout; clear local state regardless */
    }
    setCsrfToken(null);
    setSession(null);
    setStatus("anonymous");
  }, [doFetch]);

  if (status === "loading") {
    return (
      <div className="wb-login-wrap" data-testid="auth-loading">
        <div className="wb-login-card">
          <div className="wb-login-mark" aria-hidden="true">P</div>
          <p className="sub">Checking session…</p>
        </div>
      </div>
    );
  }

  if (status === "anonymous" || !session) {
    return (
      <div className="wb-login-wrap" data-testid="login-gate">
        <form className="wb-login-card" onSubmit={signIn} aria-label="Sign in">
          <div className="wb-login-mark" aria-hidden="true">P</div>
          <h1>{copy.loginTitle}</h1>
          <p className="sub">{copy.loginSubtitle}</p>
          <div className="wb-login-seg" role="tablist" aria-label="Sign-in method">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "passcode"}
              onClick={() => {
                setMode("passcode");
                setError(null);
                setValue("");
              }}
            >
              {copy.loginPasscode}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "pairing"}
              onClick={() => {
                setMode("pairing");
                setError(null);
                setValue("");
              }}
            >
              {copy.loginPairing}
            </button>
          </div>
          {error ? (
            <div className="wb-login-error" role="alert">
              {error}
            </div>
          ) : null}
          <label className="wb-field">
            <span>{mode === "passcode" ? copy.loginPasscode : copy.loginPairing}</span>
            <input
              className="wb-input"
              type={mode === "passcode" ? "password" : "text"}
              name={mode === "passcode" ? "passcode" : "pairing_code"}
              autoComplete={mode === "passcode" ? "current-password" : "one-time-code"}
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={mode === "passcode" ? copy.loginPasscodePlaceholder : copy.loginPairingPlaceholder}
              aria-label={mode === "passcode" ? "Passcode" : "One-time pairing code"}
            />
          </label>
          <button className="wb-btn primary" type="submit" disabled={busy} style={{ height: 38 }}>
            {busy ? "Signing in…" : copy.loginSignIn}
          </button>
          <p className="wb-login-foot">
            The session cookie is HttpOnly. Your CSRF token stays in memory only — it is never written to storage or
            the URL.
          </p>
        </form>
      </div>
    );
  }

  return <>{children({ onSignedOut: () => void handleSignedOut() })}</>;
}

// ---- fetch helpers that include the CSRF header on mutating requests ----

async function apiRequestWith<F extends typeof fetch = typeof fetch, T = SessionInfo>(
  doFetch: F,
  path: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = (opts.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method, credentials: "include", headers };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  if (method !== "GET" && method !== "HEAD") {
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  const res = await doFetch(path, init);
  const text = await res.text();
  let env: { ok?: boolean; data?: T; error?: { code?: string; message?: string } } | null = null;
  try {
    env = text ? JSON.parse(text) : null;
  } catch {
    env = null;
  }
  if (!res.ok || !env || env.ok !== true) {
    throw new ApiError(
      res.status,
      env?.error?.code ?? (res.ok ? "invalid_response" : "http_error"),
      env?.error?.message ?? `HTTP ${res.status}`,
    );
  }
  return env.data as T;
}

// re-export for tests that want to ensure credentials inclusion
export { api };
