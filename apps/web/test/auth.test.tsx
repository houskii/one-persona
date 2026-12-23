/**
 * AuthGate tests:
 *  - probes GET /api/v1/auth/session with credentials include on mount.
 *  - 401 → Liquid Glass login card; passcode and pairing-code flows both POST
 *    to /api/v1/auth/web/login with the right body.
 *  - returned csrf_token is kept strictly in memory: never localStorage.
 *  - authenticated state mounts the app; logout calls /auth/web/logout with
 *    the CSRF header.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AuthGate } from "../src/components/AuthGate";
import { getCsrfToken, setCsrfToken } from "../src/api/session";

interface Recorded {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
  credentials?: RequestCredentials;
}

function fakeFetch(routes: Record<string, (req: Recorded) => { status: number; body: unknown }>): {
  fetchImpl: typeof fetch;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const rec: Recorded = {
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      headers,
      credentials: init?.credentials,
    };
    calls.push(rec);
    const handler = routes[`${method} ${url}`] ?? routes[url];
    if (!handler) {
      return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "no route" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    const { status, body } = handler(rec);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

afterEach(() => {
  cleanup();
  setCsrfToken(null);
  try {
    window.localStorage.clear();
  } catch {
    /* ignore */
  }
});

describe("AuthGate", () => {
  it("renders the login card on 401 and signs in with a passcode, keeping the CSRF token in memory only", async () => {
    const { fetchImpl, calls } = fakeFetch({
      "GET /api/v1/auth/session": () => ({ status: 401, body: { ok: false, error: { code: "unauthorized", message: "no session" } } }),
      "POST /api/v1/auth/web/login": () => ({
        status: 200,
        body: { ok: true, data: { csrf_token: "csrf-from-login", expires_at_ms: Date.now() + 3600_000, scopes: ["context:read"] } },
      }),
    });
    render(
      <AuthGate fetchImpl={fetchImpl}>
        {() => <div data-testid="authed-app">AUTHED</div>}
      </AuthGate>,
    );
    const gate = await waitFor(() => screen.getByTestId("login-gate"));
    expect(gate).toBeTruthy();
    // Probe used credentials: include.
    expect(calls[0]!.url).toBe("/api/v1/auth/session");
    expect(calls[0]!.credentials).toBe("include");

    fireEvent.change(screen.getByLabelText("Passcode"), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(screen.getByTestId("authed-app")).toBeTruthy());
    const login = calls.find((c) => c.url === "/api/v1/auth/web/login")!;
    expect(login.method).toBe("POST");
    expect(login.body).toEqual({ passcode: "hunter2" });
    expect(login.credentials).toBe("include");

    // CSRF token is in memory...
    expect(getCsrfToken()).toBe("csrf-from-login");
    // ...and nowhere in persistent storage.
    expect(window.localStorage.length).toBe(0);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain("csrf");
    expect(window.location.search).not.toContain("csrf");
    expect(document.querySelector('meta[name="csrf"]')).toBeNull();
  });

  it("supports the one-time pairing code flow", async () => {
    const { fetchImpl, calls } = fakeFetch({
      "GET /api/v1/auth/session": () => ({ status: 401, body: { ok: false, error: { code: "unauthorized", message: "no session" } } }),
      "POST /api/v1/auth/web/login": () => ({
        status: 200,
        body: { ok: true, data: { csrf_token: "csrf-pair", expires_at_ms: Date.now() + 3600_000, scopes: ["context:read", "action:propose"] } },
      }),
    });
    render(
      <AuthGate fetchImpl={fetchImpl}>
        {() => <div data-testid="authed-app">AUTHED</div>}
      </AuthGate>,
    );
    await waitFor(() => screen.getByTestId("login-gate"));
    fireEvent.click(screen.getByRole("tab", { name: "One-time pairing code" }));
    fireEvent.change(screen.getByLabelText("One-time pairing code"), { target: { value: "PAIR-123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(screen.getByTestId("authed-app")).toBeTruthy());
    const login = calls.find((c) => c.url === "/api/v1/auth/web/login")!;
    expect(login.body).toEqual({ pairing_code: "PAIR-123456" });
  });

  it("skips the login card when a session already exists and returns the session", async () => {
    const { fetchImpl } = fakeFetch({
      "GET /api/v1/auth/session": () => ({
        status: 200,
        body: { ok: true, data: { client_type: "web", scopes: ["context:read"], csrf_token: "csrf-session", session_id: "s1" } },
      }),
    });
    let seen: unknown = null;
    render(
      <AuthGate fetchImpl={fetchImpl} onSession={(s) => (seen = s)}>
        {({ onSignedOut }) => (
          <button type="button" onClick={onSignedOut} data-testid="do-signout">
            AUTHED
          </button>
        )}
      </AuthGate>,
    );
    await waitFor(() => screen.getByTestId("do-signout"));
    expect(screen.queryByTestId("login-gate")).toBeNull();
    expect(getCsrfToken()).toBe("csrf-session");
    expect((seen as { csrf_token?: string })?.csrf_token).toBe("csrf-session");
  });

  it("shows an error when credentials are wrong", async () => {
    const { fetchImpl } = fakeFetch({
      "GET /api/v1/auth/session": () => ({ status: 401, body: { ok: false, error: { code: "unauthorized", message: "no session" } } }),
      "POST /api/v1/auth/web/login": () => ({
        status: 401,
        body: { ok: false, error: { code: "unauthorized", message: "invalid passcode" } },
      }),
    });
    render(
      <AuthGate fetchImpl={fetchImpl}>
        {() => <div data-testid="authed-app">AUTHED</div>}
      </AuthGate>,
    );
    await waitFor(() => screen.getByTestId("login-gate"));
    fireEvent.change(screen.getByLabelText("Passcode"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const alert = await waitFor(() => screen.getByRole("alert"));
    expect(alert.textContent).toContain("Incorrect passcode or pairing code");
    expect(screen.queryByTestId("authed-app")).toBeNull();
  });

  it("logout POSTs with the CSRF header and clears the token", async () => {
    const { fetchImpl, calls } = fakeFetch({
      "GET /api/v1/auth/session": () => ({
        status: 200,
        body: { ok: true, data: { client_type: "web", scopes: ["context:read"], csrf_token: "csrf-logout" } },
      }),
      "POST /api/v1/auth/web/logout": () => ({ status: 200, body: { ok: true, data: { logged_out: true } } }),
    });
    render(
      <AuthGate fetchImpl={fetchImpl}>
        {({ onSignedOut }) => (
          <button type="button" onClick={onSignedOut} data-testid="do-signout">
            AUTHED
          </button>
        )}
      </AuthGate>,
    );
    await waitFor(() => screen.getByTestId("do-signout"));
    fireEvent.click(screen.getByTestId("do-signout"));
    await waitFor(() => screen.getByTestId("login-gate"));
    const logout = calls.find((c) => c.url === "/api/v1/auth/web/logout")!;
    expect(logout.method).toBe("POST");
    expect(logout.headers["X-CSRF-Token"]).toBe("csrf-logout");
    expect(getCsrfToken()).toBeNull();
  });
});
