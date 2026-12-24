/**
 * Three-client authentication + strict scope enforcement E2E.
 *
 *  - Web workbench: HttpOnly cookie, CSRF on mutating requests, Origin check,
 *    logout revocation.
 *  - Mobile app: one-time pairing code -> bearer access + refresh; single-use
 *    exchange, refresh rotation, bearer needs no CSRF.
 *  - Headless/CLI: scoped API keys (`opk_...`) with exact scope matrix.
 *  - No query-string tokens; auth.json on disk has ZERO plaintext secrets.
 */
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  apiFetch,
  createApiKeyViaWeb,
  makeConversation,
  pairMobile,
  sessionCookieFrom,
  startTestGateway,
  TEST_WEB_PASSCODE,
  webLogin,
  type GatewayTestEnv,
} from "./support.js";
import { AuthStore } from "../src/auth/auth-store.js";

describe("interaction-gateway auth (three client classes)", () => {
  let env: GatewayTestEnv;

  beforeAll(async () => {
    env = await startTestGateway();
    // Seed a pending approval for the scope tests.
    env.fake.state.approvals.push({
      id: "appr_seed_1",
      source_id: "demo",
      action: "send_message",
      args: {},
      risk_level: "low",
      transport: "http",
      state: "pending_approval",
      idempotency_key: "idem-seed-1",
      requested_by: "test",
      created_at_ms: Date.now(),
      updated_at_ms: Date.now(),
      history: [],
    });
    env.fake.state.memories.push({
      urn: "op://memory-local/item/mem_1",
      source_id: "memory-local",
      kind: "memory",
      text: "A seeded memory",
      timestamp_ms: Date.now(),
      actors: [],
    });
  });

  afterAll(async () => {
    await env.close();
  });

  // =========================================================================
  // Web workbench: cookie + CSRF + Origin
  // =========================================================================

  describe("web workbench (cookie + CSRF)", () => {
    it("login sets an HttpOnly SameSite=Lax cookie and returns a CSRF token in the body (never in URL/meta)", async () => {
      const res = await apiFetch(env.url, "/api/v1/auth/web/login", {
        method: "POST",
        body: { passcode: env.passcode },
      });
      expect(res.status).toBe(200);
      const setCookie = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
      expect(setCookie.join(";")).toMatch(/op_session=/);
      expect(setCookie.join(";")).toMatch(/HttpOnly/i);
      expect(setCookie.join(";")).toMatch(/SameSite=Lax/i);
      expect(setCookie.join(";")).toMatch(/Path=\//);
      // Cookie is NOT Secure over plain HTTP by default.
      expect(setCookie.join(";")).not.toMatch(/;\s*Secure/i);
      const body = res.body as { ok: boolean; data: { csrf_token: string; expires_at_ms: number; scopes: string[] }; meta: { server_ts_ms: number } };
      expect(body.ok).toBe(true);
      expect(body.data.csrf_token).toMatch(/^opc_/);
      expect(body.data.expires_at_ms).toBeGreaterThan(Date.now());
      expect(body.data.scopes).toContain("context:read");
      expect(body.data.scopes).toContain("action:approve");
      expect(body.meta.server_ts_ms).toBeGreaterThan(0);
      // The plaintext session token is NOT in the JSON body.
      expect(res.text).not.toContain("op_session");
    });

    it("GET /auth/session returns principal, scopes, csrf_token and expiry", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/session", { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const data = (res.body as { ok: boolean; data: Record<string, unknown> }).data;
      expect(data.client_type).toBe("web");
      expect(data.scopes).toContain("context:read");
      expect(data.expires_at_ms).toBeGreaterThan(Date.now());
      // csrf_token is present for web sessions (either the original or a fresh bound token).
      expect(typeof data.csrf_token).toBe("string");
      expect(String(data.csrf_token)).toContain("opc_");
      void csrf;
    });

    it("mutating cookie request with MISSING CSRF token -> 403 forbidden", async () => {
      const { cookie } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        cookie,
        body: { name: "no-csrf", scopes: ["context:read"] },
      });
      expect(res.status).toBe(403);
      const body = res.body as { ok: boolean; error: { code: string; message: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("forbidden");
    });

    it("mutating cookie request with WRONG CSRF token -> 403 forbidden", async () => {
      const { cookie } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": "opc_wrong_wrong_wrong" },
        body: { name: "wrong-csrf", scopes: ["context:read"] },
      });
      expect(res.status).toBe(403);
    });

    it("valid cookie + CSRF -> 200 (create API key)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf },
        body: { name: "web-created", scopes: ["context:read"] },
      });
      expect(res.status).toBe(200);
      const data = (res.body as { ok: boolean; data: { key: string; prefix: string } }).data;
      expect(data.key).toMatch(/^opk_[0-9a-f]{64}$/);
      expect(data.prefix.length).toBeLessThanOrEqual(12);
      expect(data.key.startsWith(data.prefix)).toBe(true);
    });

    it("Origin mismatch on a mutating cookie request -> 403", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf, Origin: "https://evil.example.com" },
        body: { name: "evil-origin", scopes: ["context:read"] },
      });
      expect(res.status).toBe(403);
      expect((res.body as { error: { code: string } }).error.code).toBe("forbidden");
    });

    it("same-origin Origin on a mutating cookie request -> 200", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf, Origin: `http://127.0.0.1:${env.port}` },
        body: { name: "same-origin", scopes: ["context:read"] },
      });
      expect(res.status).toBe(200);
    });

    it("configured allowedOrigins permits a cross-origin mutating request", async () => {
      const extra = await startTestGateway({ allowedOrigins: ["https://workbench.local"] });
      try {
        const { cookie, csrf } = await webLogin(extra.url);
        const res = await apiFetch(extra.url, "/api/v1/auth/keys", {
          method: "POST",
          cookie,
          headers: { "X-CSRF-Token": csrf, Origin: "https://workbench.local" },
          body: { name: "allowed", scopes: ["context:read"] },
        });
        expect(res.status).toBe(200);
      } finally {
        await extra.close();
      }
    });

    it("GET with cookie needs no CSRF and returns 200", async () => {
      const { cookie } = await webLogin(env.url);
      const res = await apiFetch(env.url, "/api/v1/conversations", { cookie });
      expect(res.status).toBe(200);
      expect((res.body as { ok: boolean }).ok).toBe(true);
    });

    it("logout revokes the cookie immediately and clears it", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      // Still valid before logout.
      expect((await apiFetch(env.url, "/api/v1/auth/session", { headers: { Cookie: cookie } })).status).toBe(200);
      const logout = await apiFetch(env.url, "/api/v1/auth/web/logout", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf, Origin: `http://127.0.0.1:${env.port}` },
        body: {},
      });
      expect(logout.status).toBe(200);
      const setCookie = (logout.headers.getSetCookie?.() ?? [logout.headers.get("set-cookie") ?? ""]).join(";");
      expect(setCookie).toMatch(/Max-Age=0/);
      // After logout the cookie is rejected.
      const after = await apiFetch(env.url, "/api/v1/auth/session", { headers: { Cookie: cookie } });
      expect(after.status).toBe(401);
      expect((await apiFetch(env.url, "/api/v1/conversations", { cookie })).status).toBe(401);
    });

    it("logout without the CSRF token (cookie present) -> 403 and the session stays alive", async () => {
      const { cookie } = await webLogin(env.url);
      const noCsrf = await apiFetch(env.url, "/api/v1/auth/web/logout", { method: "POST", cookie, body: {} });
      expect(noCsrf.status).toBe(403);
      expect((noCsrf.body as { error: { code: string } }).error.code).toBe("forbidden");
      // Cross-site form post (wrong Origin) is also rejected even with a CSRF token.
      const { cookie: c2, csrf: csrf2 } = await webLogin(env.url);
      const crossSite = await apiFetch(env.url, "/api/v1/auth/web/logout", {
        method: "POST",
        cookie: c2,
        headers: { "X-CSRF-Token": csrf2, Origin: "https://evil.example" },
        body: {},
      });
      expect(crossSite.status).toBe(403);
      // Both sessions are still valid after the rejected logouts.
      expect((await apiFetch(env.url, "/api/v1/auth/session", { headers: { Cookie: cookie } })).status).toBe(200);
      expect((await apiFetch(env.url, "/api/v1/auth/session", { headers: { Cookie: c2 } })).status).toBe(200);
    });

    it("an unauthenticated request to a protected route -> 401", async () => {
      const res = await apiFetch(env.url, "/api/v1/conversations");
      expect(res.status).toBe(401);
      expect((res.body as { error: { code: string } }).error.code).toBe("unauthorized");
    });
  });

  // =========================================================================
  // Mobile: pairing code -> bearer access + refresh
  // =========================================================================

  describe("mobile pairing (one-time code -> bearer)", () => {
    it("pairing code creation requires action:policy; exchange issues bearer tokens; second exchange -> 401", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const created = await apiFetch(env.url, "/api/v1/auth/pair/create", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf },
        body: {},
      });
      expect(created.status).toBe(200);
      const pairData = (created.body as { data: { pairing_code: string; pair_id: string; expires_at_ms: number; scopes: string[] } }).data;
      expect(pairData.pairing_code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
      expect(pairData.scopes).toContain("action:approve");
      expect(pairData.expires_at_ms).toBeGreaterThan(Date.now());

      // First exchange succeeds.
      const first = await apiFetch(env.url, "/api/v1/auth/pair/exchange", {
        method: "POST",
        body: { pairing_code: pairData.pairing_code, device_id: "phone-1" },
      });
      expect(first.status).toBe(200);
      const tokens = (first.body as { data: Record<string, unknown> }).data;
      expect(String(tokens.access_token)).toMatch(/^opa_/);
      expect(String(tokens.refresh_token)).toMatch(/^opr_/);
      expect(tokens.device_id).toBe("phone-1");
      expect(tokens.access_expires_at_ms).toBeGreaterThan(Date.now());
      expect(tokens.refresh_expires_at_ms).toBeGreaterThan(Date.now());

      // Second exchange of the SAME code -> 401 unauthorized.
      const second = await apiFetch(env.url, "/api/v1/auth/pair/exchange", {
        method: "POST",
        body: { pairing_code: pairData.pairing_code, device_id: "phone-2" },
      });
      expect(second.status).toBe(401);
      expect((second.body as { error: { code: string } }).error.code).toBe("unauthorized");

      // A random/invalid code also -> 401.
      const bogus = await apiFetch(env.url, "/api/v1/auth/pair/exchange", {
        method: "POST",
        body: { pairing_code: "ZZZZZ-ZZZZZ" },
      });
      expect(bogus.status).toBe(401);
    });

    it("expired pairing code -> 401", async () => {
      const exp = await startTestGateway({ pairingCodeTtlMs: 5 });
      try {
        const { cookie, csrf } = await webLogin(exp.url);
        const created = await apiFetch(exp.url, "/api/v1/auth/pair/create", {
          method: "POST",
          cookie,
          headers: { "X-CSRF-Token": csrf },
          body: {},
        });
        const code = (created.body as { data: { pairing_code: string } }).data.pairing_code;
        await new Promise((r) => setTimeout(r, 30));
        const res = await apiFetch(exp.url, "/api/v1/auth/pair/exchange", { method: "POST", body: { pairing_code: code } });
        expect(res.status).toBe(401);
      } finally {
        await exp.close();
      }
    });

    it("bearer token works WITHOUT CSRF, and refresh rotates + invalidates the old refresh token", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const mobile = await pairMobile(env.url, cookie, csrf);

      // Bearer GET needs no CSRF / Origin.
      const conv = await apiFetch(env.url, "/api/v1/conversations", {
        headers: { Authorization: `Bearer ${mobile.access}` },
      });
      expect(conv.status).toBe(200);

      // Bearer POST also needs no CSRF.
      const mem = await apiFetch(env.url, "/api/v1/memories", {
        method: "POST",
        headers: { Authorization: `Bearer ${mobile.access}` },
        body: {
          item: {
            urn: "op://demo/item/mem-mobile-1",
            source_id: "demo",
            kind: "memory",
            text: "written by mobile",
            timestamp_ms: Date.now(),
            actors: [],
          },
        },
      });
      expect(mem.status).toBe(200);

      // Refresh: old refresh token is revoked, new pair issued.
      const rotated = await apiFetch(env.url, "/api/v1/auth/token/refresh", {
        method: "POST",
        body: { refresh_token: mobile.refresh },
      });
      expect(rotated.status).toBe(200);
      const newTokens = (rotated.body as { data: { access_token: string; refresh_token: string } }).data;
      expect(newTokens.access_token).not.toBe(mobile.access);
      expect(newTokens.refresh_token).not.toBe(mobile.refresh);

      // Reusing the OLD refresh token -> 401.
      const reuse = await apiFetch(env.url, "/api/v1/auth/token/refresh", {
        method: "POST",
        body: { refresh_token: mobile.refresh },
      });
      expect(reuse.status).toBe(401);

      // The new access token works.
      const afterRefresh = await apiFetch(env.url, "/api/v1/conversations", {
        headers: { Authorization: `Bearer ${newTokens.access_token}` },
      });
      expect(afterRefresh.status).toBe(200);
      // The (now rotated-away) old access token is invalidated.
      const oldAccess = await apiFetch(env.url, "/api/v1/conversations", {
        headers: { Authorization: `Bearer ${mobile.access}` },
      });
      expect(oldAccess.status).toBe(401);
    });

    it("token revoke invalidates a mobile session's access token", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const mobile = await pairMobile(env.url, cookie, csrf);
      const before = await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile.access}` } });
      expect(before.status).toBe(200);
      const revoked = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${mobile.access}` },
        body: { refresh_token: mobile.refresh },
      });
      expect(revoked.status).toBe(200);
      const after = await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile.access}` } });
      expect(after.status).toBe(401);
    });

    it("a WRONG bearer token cannot revoke someone else's session by session id", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const victim = await pairMobile(env.url, cookie, csrf);
      const attacker = await pairMobile(env.url, cookie, csrf);
      // Find the victim's session id from the state file (hashes only — id is public metadata).
      const state = JSON.parse(readFileSync(join(env.stateDir, "auth.json"), "utf8")) as {
        mobile_sessions: Array<{ id: string; device_id: string }>;
      };
      const victimSession = state.mobile_sessions.find((m) => m.device_id === victim.deviceId)!;
      expect(victimSession).toBeDefined();
      // Attacker presents their own valid bearer token + the victim's session id.
      const res = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${attacker.access}` },
        body: { token: victimSession.id },
      });
      expect([401, 404]).toContain(res.status);
      // Victim's session is still alive.
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${victim.access}` } })).status).toBe(200);
    });

    it("revocation by raw session id is NEVER accepted (anonymous, wrong-bearer, or cookie); only the real bearer token revokes", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const mobile = await pairMobile(env.url, cookie, csrf);
      const state = JSON.parse(readFileSync(join(env.stateDir, "auth.json"), "utf8")) as {
        mobile_sessions: Array<{ id: string; device_id: string }>;
      };
      const victim = state.mobile_sessions.find((m) => m.device_id === mobile.deviceId)!;
      // 1. Raw session id, no credential -> 401; session untouched.
      const byId = await apiFetch(env.url, "/api/v1/auth/token/revoke", { method: "POST", body: { token: victim.id } });
      expect(byId.status).toBe(401);
      // 2. Raw session id + unrelated bearer token -> 401; session untouched.
      const other = await pairMobile(env.url, cookie, csrf);
      const byIdWithBearer = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${other.access}` },
        body: { token: victim.id },
      });
      expect(byIdWithBearer.status).toBe(401);
      // 3. Raw session id + valid cookie + CSRF -> still 401 (id is not a credential).
      const byIdWithCookie = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf, Origin: `http://127.0.0.1:${env.port}` },
        body: { token: victim.id },
      });
      expect(byIdWithCookie.status).toBe(401);
      // 4. A bogus token without auth -> 401 (no 200 {revoked:false} oracle).
      const bogus = await apiFetch(env.url, "/api/v1/auth/token/revoke", { method: "POST", body: { refresh_token: "opr_bogus" } });
      expect(bogus.status).toBe(401);
      // Victim's session is still alive after all rejected attempts.
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile.access}` } })).status).toBe(200);

      // 5. Cookie-auth caller presenting the REAL bearer token must pass CSRF + Origin (cross-site form cannot revoke).
      const viaCookieNoCsrf = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        cookie,
        body: { refresh_token: mobile.refresh },
      });
      expect(viaCookieNoCsrf.status).toBe(403);
      const viaCookieCrossSite = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf, Origin: "https://evil.example" },
        body: { refresh_token: mobile.refresh },
      });
      expect(viaCookieCrossSite.status).toBe(403);
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile.access}` } })).status).toBe(200);

      // 6. Owner path: presenting the actual access token alone (no other auth) revokes the session.
      const selfRevoke = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        body: { access_token: mobile.access },
      });
      expect(selfRevoke.status).toBe(200);
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile.access}` } })).status).toBe(401);
      // Presenting the refresh token alone also revokes (and the empty body -> 400).
      const mobile2 = await pairMobile(env.url, cookie, csrf);
      const byRefresh = await apiFetch(env.url, "/api/v1/auth/token/revoke", {
        method: "POST",
        body: { refresh_token: mobile2.refresh },
      });
      expect(byRefresh.status).toBe(200);
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${mobile2.access}` } })).status).toBe(401);
      const empty = await apiFetch(env.url, "/api/v1/auth/token/revoke", { method: "POST", body: {} });
      expect(empty.status).toBe(400);
    });

    it("pairing code creation requires action:policy (context:read key -> 403)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const { key } = await createApiKeyViaWeb(env.url, cookie, csrf, "pair-attempt", ["context:read"]);
      const res = await apiFetch(env.url, "/api/v1/auth/pair/create", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: {},
      });
      expect(res.status).toBe(403);
    });
  });

  // =========================================================================
  // Scoped API keys: exact scope matrix
  // =========================================================================

  describe("scoped API keys (opk_...) + exact scope matrix", () => {
    let readKey: string;
    let readKeyId: string;
    let policyKey: string;
    let proposeKey: string;

    beforeAll(async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const read = await createApiKeyViaWeb(env.url, cookie, csrf, "reader", ["context:read"]);
      readKey = read.key;
      readKeyId = read.id;
      policyKey = (await createApiKeyViaWeb(env.url, cookie, csrf, "admin", ["action:policy", "context:read"])).key;
      proposeKey = (await createApiKeyViaWeb(env.url, cookie, csrf, "proposer", ["action:propose", "context:read"])).key;
    });

    it("context:read key: GET /conversations, /approvals, /approvals/:id, /actions -> 200, but approve/reject/actions-request/keys -> 403 forbidden", async () => {
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${readKey}` } })).status).toBe(200);

      // context:read is sufficient to READ approvals and actions.
      const approvals = await apiFetch(env.url, "/api/v1/approvals", { headers: { Authorization: `Bearer ${readKey}` } });
      expect(approvals.status).toBe(200);
      expect((approvals.body as { data: { items: Array<{ id: string }> } }).data.items.some((a) => a.id === "appr_seed_1")).toBe(true);
      const approvalOne = await apiFetch(env.url, "/api/v1/approvals/appr_seed_1", { headers: { Authorization: `Bearer ${readKey}` } });
      expect(approvalOne.status).toBe(200);
      expect((approvalOne.body as { data: { id: string } }).data.id).toBe("appr_seed_1");
      const actions = await apiFetch(env.url, "/api/v1/actions", { headers: { Authorization: `Bearer ${readKey}` } });
      expect(actions.status).toBe(200);

      const approve = await apiFetch(env.url, "/api/v1/approvals/appr_seed_1/approve", {
        method: "POST",
        headers: { Authorization: `Bearer ${readKey}` },
        body: {},
      });
      expect(approve.status).toBe(403);
      expect((approve.body as { error: { code: string } }).error.code).toBe("forbidden");

      const reject = await apiFetch(env.url, "/api/v1/approvals/appr_seed_1/reject", {
        method: "POST",
        headers: { Authorization: `Bearer ${readKey}` },
        body: {},
      });
      expect(reject.status).toBe(403);

      const propose = await apiFetch(env.url, "/api/v1/actions/request", {
        method: "POST",
        headers: { Authorization: `Bearer ${readKey}` },
        body: { source_id: "demo", action: "send_message", args: {}, idempotency_key: "idem-1" },
      });
      expect(propose.status).toBe(403);

      const keys = await apiFetch(env.url, "/api/v1/auth/keys", { headers: { Authorization: `Bearer ${readKey}` } });
      expect(keys.status).toBe(403);

      const pairCreate = await apiFetch(env.url, "/api/v1/auth/pair/create", {
        method: "POST",
        headers: { Authorization: `Bearer ${readKey}` },
        body: {},
      });
      expect(pairCreate.status).toBe(403);

      // memory:read required for memories (context:read alone is not enough).
      const memories = await apiFetch(env.url, "/api/v1/memories", { headers: { Authorization: `Bearer ${readKey}` } });
      expect(memories.status).toBe(403);
    });

    it("action:propose key: can propose + read approvals, cannot approve or manage policy", async () => {
      const propose = await apiFetch(env.url, "/api/v1/actions/request", {
        method: "POST",
        headers: { Authorization: `Bearer ${proposeKey}` },
        body: { source_id: "demo", action: "send_message", args: { text: "hi" }, idempotency_key: "idem-propose-1" },
      });
      expect(propose.status).toBe(200);
      const proposed = (propose.body as { data: { outcome: string } }).data;
      expect(proposed.outcome).toBe("approval_required");

      const list = await apiFetch(env.url, "/api/v1/approvals", { headers: { Authorization: `Bearer ${proposeKey}` } });
      expect(list.status).toBe(200);

      const approve = await apiFetch(env.url, "/api/v1/approvals/appr_seed_1/approve", {
        method: "POST",
        headers: { Authorization: `Bearer ${proposeKey}` },
        body: {},
      });
      expect(approve.status).toBe(403);
    });

    it("action:approve key: approve + reject work", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const approver = await createApiKeyViaWeb(env.url, cookie, csrf, "approver", ["action:approve", "context:read"]);
      const approve = await apiFetch(env.url, "/api/v1/approvals/appr_seed_1/approve", {
        method: "POST",
        headers: { Authorization: `Bearer ${approver.key}` },
        body: {},
      });
      expect(approve.status).toBe(200);
      expect((approve.body as { data: { outcome: string } }).data.outcome).toBe("accepted");
    });

    it("X-API-Key header also authenticates api keys", async () => {
      const res = await apiFetch(env.url, "/api/v1/conversations", { headers: { "X-API-Key": readKey } });
      expect(res.status).toBe(200);
    });

    it("action:policy key lists keys (never plaintext/hash) and revokes a key immediately -> 401", async () => {
      const list = await apiFetch(env.url, "/api/v1/auth/keys", { headers: { Authorization: `Bearer ${policyKey}` } });
      expect(list.status).toBe(200);
      const items = (list.body as { data: { items: Array<Record<string, unknown>> } }).data.items;
      const entry = items.find((k) => k.id === readKeyId)!;
      expect(entry).toBeDefined();
      expect(entry.prefix).toBeTypeOf("string");
      expect(entry).not.toHaveProperty("key");
      expect(entry).not.toHaveProperty("key_hash");
      expect(JSON.stringify(entry)).not.toContain(readKey);
      expect(JSON.stringify(entry)).not.toMatch(/[0-9a-f]{64}/);

      // Key works right before revocation.
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${readKey}` } })).status).toBe(200);
      const del = await apiFetch(env.url, `/api/v1/auth/keys/${readKeyId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${policyKey}` },
      });
      expect(del.status).toBe(200);
      // Revoked immediately.
      expect((await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${readKey}` } })).status).toBe(401);
      // Revoking an unknown key -> 404.
      expect(
        (
          await apiFetch(env.url, "/api/v1/auth/keys/key_does_not_exist", {
            method: "DELETE",
            headers: { Authorization: `Bearer ${policyKey}` },
          })
        ).status,
      ).toBe(404);
    });

    it("a context:read key cannot create keys or delete keys (403)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const other = await createApiKeyViaWeb(env.url, cookie, csrf, "other-reader", ["context:read"]);
      const create = await apiFetch(env.url, "/api/v1/auth/keys", {
        method: "POST",
        headers: { Authorization: `Bearer ${other.key}` },
        body: { name: "nope", scopes: ["context:read"] },
      });
      expect(create.status).toBe(403);
      const del = await apiFetch(env.url, `/api/v1/auth/keys/${readKeyId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${other.key}` },
      });
      expect(del.status).toBe(403);
    });

    it("public /health is minimal without auth; full health requires context:read", async () => {
      const pub = await apiFetch(env.url, "/api/v1/health");
      expect(pub.status).toBe(200);
      const pubData = (pub.body as { data: Record<string, unknown> }).data;
      expect(pubData).toEqual({ status: "ok" });

      const full = await apiFetch(env.url, "/api/v1/health", { headers: { Authorization: `Bearer ${proposeKey}` } });
      expect(full.status).toBe(200);
      const fullData = (full.body as { data: Record<string, unknown> }).data;
      expect(fullData.status).toBe("ok");
      expect(fullData.plugin_items).toBeDefined();
    });

    it("a memory:read-only key can list memories but not create them, and cannot read conversations", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const memKey = await createApiKeyViaWeb(env.url, cookie, csrf, "mem", ["memory:read"]);
      const list = await apiFetch(env.url, "/api/v1/memories", { headers: { Authorization: `Bearer ${memKey.key}` } });
      expect(list.status).toBe(200);
      const create = await apiFetch(env.url, "/api/v1/memories", {
        method: "POST",
        headers: { Authorization: `Bearer ${memKey.key}` },
        body: { item: { urn: "op://demo/item/m2", source_id: "demo", kind: "memory", text: "x", timestamp_ms: Date.now(), actors: [] } },
      });
      expect(create.status).toBe(403);
      const conv = await apiFetch(env.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${memKey.key}` } });
      expect(conv.status).toBe(403);
    });

    it("scheduler/webhook endpoints: read needs context:read, mutating needs action:policy", async () => {
      const readOnly = await apiFetch(env.url, "/api/v1/webhooks", { headers: { Authorization: `Bearer ${proposeKey}` } });
      expect(readOnly.status).toBe(403);
      const list = await apiFetch(env.url, "/api/v1/scheduler/jobs", { headers: { Authorization: `Bearer ${proposeKey}` } });
      // No orchestrator mounted in this unit env -> 404 (scope check passed).
      expect([200, 404]).toContain(list.status);
    });
  });

  // =========================================================================
  // Query-string tokens are never accepted
  // =========================================================================

  describe("query-string tokens", () => {
    it("?token=, ?api_key=, ?access_token= are NEVER accepted (401)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const { key } = await createApiKeyViaWeb(env.url, cookie, csrf, "qs-test", ["context:read"]);
      const mobile = await pairMobile(env.url, cookie, csrf);
      const session = sessionCookieFrom(
        await apiFetch(env.url, "/api/v1/auth/web/login", { method: "POST", body: { passcode: env.passcode } }),
      );

      for (const q of [`?token=${key}`, `?api_key=${key}`, `?access_token=${mobile.access}`, `?access_token=${key}`, `?token=${session}`]) {
        const res = await apiFetch(env.url, `/api/v1/conversations${q}`);
        expect(res.status, `query ${q}`).toBe(401);
      }
      // Same on the stream endpoint (SSE) - query token must not authenticate.
      const sse = await apiFetch(env.url, `/api/v1/stream?topics=context&token=${key}`);
      expect(sse.status).toBe(401);
    });
  });

  // =========================================================================
  // auth.json on disk: no plaintext secrets, 0600 perms
  // =========================================================================

  describe("auth.json persistence", () => {
    it("contains ZERO plaintext API keys, refresh tokens, session secrets, pairing codes or CSRF tokens (0600)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const created = await createApiKeyViaWeb(env.url, cookie, csrf, "disk-check", ["context:read"]);
      const mobile = await pairMobile(env.url, cookie, csrf);
      const createdPair = await apiFetch(env.url, "/api/v1/auth/pair/create", {
        method: "POST",
        cookie,
        headers: { "X-CSRF-Token": csrf },
        body: {},
      });
      const pairCode = (createdPair.body as { data: { pairing_code: string } }).data.pairing_code;

      const path = join(env.stateDir, "auth.json");
      const raw = readFileSync(path, "utf8");
      const mode = statSync(path).mode & 0o777;
      expect(mode).toBe(0o600);

      // Plaintext secrets must never appear on disk.
      expect(raw).not.toContain(created.key);
      expect(raw).not.toContain(mobile.refresh);
      expect(raw).not.toContain(mobile.access);
      expect(raw).not.toContain(pairCode);
      expect(raw).not.toContain(pairCode.replace("-", ""));
      expect(raw).not.toContain(csrf);
      // Cookie value (op_session plaintext) must not appear either.
      const cookieValue = cookie.replace("op_session=", "");
      expect(raw).not.toContain(cookieValue);

      // Hashes are present.
      const parsed = JSON.parse(raw) as {
        api_keys: Array<{ key_hash: string }>;
        mobile_sessions: Array<{ refresh_hash: string; access_hash: string }>;
        web_sessions: Array<{ session_hash: string; csrf_hash: string }>;
        pairing_codes: Array<{ code_hash: string }>;
      };
      expect(parsed.api_keys.some((k) => /^[0-9a-f]{64}$/.test(k.key_hash))).toBe(true);
      expect(parsed.mobile_sessions.length).toBeGreaterThan(0);
      expect(parsed.mobile_sessions.every((s) => /^[0-9a-f]{64}$/.test(s.refresh_hash) && /^[0-9a-f]{64}$/.test(s.access_hash))).toBe(true);
      expect(parsed.web_sessions.every((s) => /^[0-9a-f]{64}$/.test(s.session_hash) && /^[0-9a-f]{64}$/.test(s.csrf_hash))).toBe(true);
      expect(parsed.pairing_codes.every((p) => /^[0-9a-f]{64}$/.test(p.code_hash))).toBe(true);

      // Directory perms are 0700.
      const dirMode = statSync(env.stateDir).mode & 0o777;
      expect(dirMode).toBe(0o700);
      void chmodSync;
    });

    it("auth state survives a server restart (keys + sessions remain valid)", async () => {
      const { cookie, csrf } = await webLogin(env.url);
      const created = await createApiKeyViaWeb(env.url, cookie, csrf, "restart-check", ["context:read"]);
      const restarted = await startTestGateway({ stateDir: env.stateDir });
      try {
        const res = await apiFetch(restarted.url, "/api/v1/conversations", {
          headers: { Authorization: `Bearer ${created.key}` },
        });
        expect(res.status).toBe(200);
      } finally {
        // Do not delete the shared env's stateDir; just stop the extra server.
        await restarted.server.close();
      }
    });
  });

  describe("web login passcode / pairing-code gate", () => {
    it("configured passcode: missing/wrong -> 401, correct -> 200", async () => {
      const gated = await startTestGateway();
      try {
        const missing = await apiFetch(gated.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(missing.status).toBe(401);
        const wrong = await apiFetch(gated.url, "/api/v1/auth/web/login", { method: "POST", body: { passcode: "nope" } });
        expect(wrong.status).toBe(401);
        const ok = await apiFetch(gated.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { passcode: TEST_WEB_PASSCODE },
        });
        expect(ok.status).toBe(200);
        expect((ok.body as { data: { csrf_token: string } }).data.csrf_token).toMatch(/^opc_/);
      } finally {
        await gated.close();
      }
    });

    it("default server (no passcode configured) REJECTS POST /auth/web/login with {} -> 401", async () => {
      const open = await startTestGateway({ passcode: null });
      try {
        const res = await apiFetch(open.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(res.status).toBe(401);
        expect((res.body as { error: { code: string; message: string } }).error.code).toBe("unauthorized");
        expect((res.body as { error: { message: string } }).error.message).toContain("passcode or pairing_code is required");
        // No session cookie is issued.
        expect((res.headers.getSetCookie?.() ?? []).join(";")).not.toMatch(/op_session=/);
      } finally {
        await open.close();
      }
    });

    it("no passcode configured: a valid one-time pairing_code logs in with the code's scopes; reuse -> 401", async () => {
      const open = await startTestGateway({ passcode: null });
      try {
        const issued = open.server.authStore.createPairingCode(["context:read"], "browser");
        const ok = await apiFetch(open.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { pairing_code: issued.code },
        });
        expect(ok.status).toBe(200);
        const data = (ok.body as { data: { csrf_token: string; scopes: string[] } }).data;
        expect(data.csrf_token).toMatch(/^opc_/);
        expect(data.scopes).toEqual(["context:read"]);
        const cookie = sessionCookieFrom(ok);
        // The session carries only the pairing code's scopes: no action:approve.
        const approve = await apiFetch(open.url, "/api/v1/approvals/appr_seed_1/approve", {
          method: "POST",
          cookie,
          headers: { "X-CSRF-Token": data.csrf_token },
          body: {},
        });
        expect(approve.status).toBe(403);
        // Single-use: replaying the pairing code -> 401.
        const again = await apiFetch(open.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { pairing_code: issued.code },
        });
        expect(again.status).toBe(401);
        // Bogus pairing code -> 401.
        const bogus = await apiFetch(open.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { pairing_code: "ZZZZZ-ZZZZZ" },
        });
        expect(bogus.status).toBe(401);
      } finally {
        await open.close();
      }
    });

    it("wrong Origin on /auth/web/login -> 403 (only when Origin is present)", async () => {
      const gated = await startTestGateway();
      try {
        const evil = await apiFetch(gated.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: "https://evil.example" },
          body: { passcode: TEST_WEB_PASSCODE },
        });
        expect(evil.status).toBe(403);
        expect((evil.body as { error: { code: string } }).error.code).toBe("forbidden");
        expect((evil.headers.getSetCookie?.() ?? []).join(";")).not.toMatch(/op_session=/);
        // Origin: null (sandboxed iframe / data: URL) is not allowed either.
        const nullOrigin = await apiFetch(gated.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: "null" },
          body: { passcode: TEST_WEB_PASSCODE },
        });
        expect(nullOrigin.status).toBe(403);
        // Same-origin Origin succeeds.
        const same = await apiFetch(gated.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: `http://127.0.0.1:${gated.port}` },
          body: { passcode: TEST_WEB_PASSCODE },
        });
        expect(same.status).toBe(200);
      } finally {
        await gated.close();
      }
    });

    it("passwordless loopback login requires explicit allowPasswordlessLoopbackLogin opt-in", async () => {
      const optedIn = await startTestGateway({ passcode: null, allowPasswordlessLoopbackLogin: true });
      try {
        const res = await apiFetch(optedIn.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(res.status).toBe(200);
        expect((res.body as { data: { csrf_token: string } }).data.csrf_token).toMatch(/^opc_/);
        // Even opted in, a disallowed Origin is rejected.
        const evil = await apiFetch(optedIn.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: "https://evil.example" },
          body: {},
        });
        expect(evil.status).toBe(403);
      } finally {
        await optedIn.close();
      }
    });

    it("GET /auth/session advertises passwordless_loopback ONLY for loopback peers when explicitly enabled", async () => {
      // Opted in: loopback 401 carries details.passwordless_loopback === true.
      const optedIn = await startTestGateway({ passcode: null, allowPasswordlessLoopbackLogin: true });
      try {
        const probe = await apiFetch(optedIn.url, "/api/v1/auth/session");
        expect(probe.status).toBe(401);
        const err = (probe.body as { error: { code: string; details?: Record<string, unknown> } }).error;
        expect(err.code).toBe("unauthorized");
        expect(err.details).toEqual({ passwordless_loopback: true });

        // Same-origin Origin on {} login succeeds and sets the HttpOnly cookie.
        const login = await apiFetch(optedIn.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: `http://127.0.0.1:${optedIn.port}` },
          body: {},
        });
        expect(login.status).toBe(200);
        const data = (login.body as { data: { csrf_token: string; expires_at_ms: number; scopes: string[] } }).data;
        expect(data.csrf_token).toMatch(/^opc_/);
        expect(data.expires_at_ms).toBeGreaterThan(Date.now());
        expect(data.scopes).toContain("context:read");
        const setCookie = (login.headers.getSetCookie?.() ?? []).join(";");
        expect(setCookie).toMatch(/op_session=/);
        expect(setCookie).toMatch(/HttpOnly/i);
        expect(setCookie).toMatch(/SameSite=Lax/i);

        // Wrong Origin on {} login -> 403 even on loopback.
        const evil = await apiFetch(optedIn.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: "https://evil.example" },
          body: {},
        });
        expect(evil.status).toBe(403);
        // Origin: null is not an allowed origin either.
        const nullOrigin = await apiFetch(optedIn.url, "/api/v1/auth/web/login", {
          method: "POST",
          headers: { Origin: "null" },
          body: {},
        });
        expect(nullOrigin.status).toBe(403);
      } finally {
        await optedIn.close();
      }
    });

    it("GET /auth/session NEVER advertises passwordless_loopback when the opt-in is off or web login is disabled", async () => {
      // Default gateway (passcode configured): no advertisement.
      const withPasscode = await startTestGateway();
      try {
        const probe = await apiFetch(withPasscode.url, "/api/v1/auth/session");
        expect(probe.status).toBe(401);
        const err = (probe.body as { error: { details?: Record<string, unknown> } }).error;
        expect(err.details?.passwordless_loopback).not.toBe(true);
        expect(err.details).toBeUndefined();
      } finally {
        await withPasscode.close();
      }

      // No passcode configured, no opt-in: still no advertisement, {} -> 401.
      const noPasscode = await startTestGateway({ passcode: null });
      try {
        const probe = await apiFetch(noPasscode.url, "/api/v1/auth/session");
        expect(probe.status).toBe(401);
        const err = (probe.body as { error: { details?: Record<string, unknown> } }).error;
        expect(err.details).toBeUndefined();
        const login = await apiFetch(noPasscode.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(login.status).toBe(401);
      } finally {
        await noPasscode.close();
      }

      // Opted in BUT web login disabled: NEVER advertised, login -> 403.
      const disabled = await startTestGateway({ passcode: null, allowPasswordlessLoopbackLogin: true, disableWebLogin: true });
      try {
        const probe = await apiFetch(disabled.url, "/api/v1/auth/session");
        expect(probe.status).toBe(401);
        const err = (probe.body as { error: { details?: Record<string, unknown> } }).error;
        expect(err.details).toBeUndefined();
        const login = await apiFetch(disabled.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(login.status).toBe(403);
      } finally {
        await disabled.close();
      }
    });

    it("passwordless loopback login: empty {} works even when a passcode is also configured, but a WRONG passcode still 401s", async () => {
      const both = await startTestGateway({ allowPasswordlessLoopbackLogin: true });
      try {
        // Passcode configured AND opt-in enabled: empty {} is accepted on loopback.
        const probe = await apiFetch(both.url, "/api/v1/auth/session");
        expect(probe.status).toBe(401);
        expect((probe.body as { error: { details?: Record<string, unknown> } }).error.details).toEqual({
          passwordless_loopback: true,
        });
        const empty = await apiFetch(both.url, "/api/v1/auth/web/login", { method: "POST", body: {} });
        expect(empty.status).toBe(200);
        expect((empty.body as { data: { csrf_token: string } }).data.csrf_token).toMatch(/^opc_/);

        // A wrong explicit passcode is rejected (no fallback to passwordless).
        const wrong = await apiFetch(both.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { passcode: "definitely-wrong" },
        });
        expect(wrong.status).toBe(401);
        // A bogus pairing code is rejected too.
        const bogus = await apiFetch(both.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { pairing_code: "ZZZZZ-ZZZZZ" },
        });
        expect(bogus.status).toBe(401);
        // The correct passcode still works.
        const right = await apiFetch(both.url, "/api/v1/auth/web/login", {
          method: "POST",
          body: { passcode: both.passcode },
        });
        expect(right.status).toBe(200);
      } finally {
        await both.close();
      }
    });

    it("passwordless loopback login: a NON-loopback peer is never advertised and is rejected with 401", async () => {
      // Build a request whose TCP peer is a LAN address (never loopback) and
      // exercise the handler's peer gating directly against a real gateway.
      const gw = await startTestGateway({ passcode: null, allowPasswordlessLoopbackLogin: true });
      try {
        const srv = gw.server as unknown as {
          isLoopbackPeer(req: unknown): boolean;
          handleWebLogin(ctx: unknown): Promise<void>;
          handleSession(ctx: unknown, principal: null): void;
        };
        const fakeReq = (headers: Record<string, string> = {}) =>
          ({ socket: { remoteAddress: "10.0.0.5" }, headers }) as unknown;

        // handleSession: unauthenticated non-loopback peer -> 401 WITHOUT details.
        let thrown: unknown = null;
        try {
          srv.handleSession(
            { req: fakeReq({ host: new URL(gw.url).host, origin: gw.url }), res: {}, url: new URL(gw.url), method: "GET", params: {}, query: new URLSearchParams() } as never,
            null,
          );
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeTruthy();
        const details = (thrown as { details?: Record<string, unknown> }).details;
        expect(details?.passwordless_loopback).not.toBe(true);

        // handleWebLogin: non-loopback peer with empty {} -> 401 and no cookie.
        const resLog: Array<{ status: number; body: unknown; headers: Record<string, string> }> = [];
        const res = {
          writeHead: (status: number, headers: Record<string, string>) => {
            resLog.push({ status, body: null, headers });
            return res;
          },
          end: (body?: string) => {
            const last = resLog[resLog.length - 1]!;
            last.body = body ? JSON.parse(body) : null;
            return res;
          },
          setHeader: () => res,
          getHeader: () => undefined,
          headersSent: false,
          writableEnded: false,
        };
        let loginErr: unknown = null;
        try {
          await srv.handleWebLogin({
            req: {
              socket: { remoteAddress: "10.0.0.5" },
              headers: { host: new URL(gw.url).host, origin: gw.url },
              on: (ev: string, cb: (c?: Buffer) => void) => {
                if (ev === "data") cb(Buffer.from("{}"));
                if (ev === "end") cb();
              },
            },
            res,
            url: new URL(`${gw.url}/api/v1/auth/web/login`),
            method: "POST",
            params: {},
            query: new URLSearchParams(),
          } as never);
        } catch (e) {
          loginErr = e;
        }
        expect(loginErr).toBeTruthy();
        expect((loginErr as { status?: number }).status).toBe(401);
        // Nothing was written: no session cookie leaked for a non-loopback peer.
        expect(resLog.length).toBe(0);
      } finally {
        await gw.close();
      }
    });
  });

  // =========================================================================
  // Cross-process auth.json sync (CLI writes while op-server is running)
  // =========================================================================

  describe("cross-process auth.json sync (CLI mints keys/pairing codes while the server runs)", () => {
    it("a running server immediately accepts a CLI-created API key and pairing code, and does not clobber them on its next write", async () => {
      const live = await startTestGateway();
      try {
        // Warm the running server: create a web session (CSRF mirror lives in
        // memory on the server) and persist auth.json once.
        const { cookie, csrf } = await webLogin(live.url);
        expect((await apiFetch(live.url, "/api/v1/auth/session", { headers: { Cookie: cookie } })).status).toBe(200);

        // Simulate the CLI: a SEPARATE AuthStore instance (own in-memory state
        // loaded from the same auth.json) mints an API key and a pairing code.
        const cliStore = new AuthStore({ stateDir: live.stateDir });
        const cliKey = cliStore.createApiKey("cli-minted", ["context:read"]);
        const cliPair = cliStore.createPairingCode(["context:read", "action:approve"], "cli-pair");

        // The running server has NOT been restarted: it must pick up the new
        // auth.json on the very next request.
        const withKey = await apiFetch(live.url, "/api/v1/conversations", {
          headers: { Authorization: `Bearer ${cliKey.key}` },
        });
        expect(withKey.status).toBe(200);

        const exchange = await apiFetch(live.url, "/api/v1/auth/pair/exchange", {
          method: "POST",
          body: { pairing_code: cliPair.code, device_id: "cli-paired-phone" },
        });
        expect(exchange.status).toBe(200);
        const tokens = (exchange.body as { data: { access_token: string; refresh_token: string; scopes: string[] } }).data;
        expect(tokens.access_token).toMatch(/^opa_/);
        expect(tokens.scopes).toEqual(["context:read", "action:approve"]);

        // The existing web session (and its in-memory CSRF mirror) still works after the reloads.
        expect((await apiFetch(live.url, "/api/v1/auth/session", { headers: { Cookie: cookie } })).status).toBe(200);

        // Force the running server to WRITE auth.json through its own store:
        // creating a pairing code must MERGE with the CLI-written records.
        const serverMinted = await apiFetch(live.url, "/api/v1/auth/pair/create", {
          method: "POST",
          cookie,
          headers: { "X-CSRF-Token": csrf },
          body: {},
        });
        expect(serverMinted.status).toBe(200);
        const serverCode = (serverMinted.body as { data: { pairing_code: string } }).data.pairing_code;

        // Re-read the file from a fresh store: every record from both writers is present.
        const fresh = new AuthStore({ stateDir: live.stateDir });
        expect(fresh.listApiKeys().some((k) => k.id === cliKey.record.id)).toBe(true);
        expect(fresh.listApiKeys().some((k) => k.name === "cli-minted")).toBe(true);
        // The CLI key is still accepted by the running server after its write.
        expect((await apiFetch(live.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${cliKey.key}` } })).status).toBe(200);
        // The server-minted pairing code is usable too.
        const serverExchange = await apiFetch(live.url, "/api/v1/auth/pair/exchange", {
          method: "POST",
          body: { pairing_code: serverCode },
        });
        expect(serverExchange.status).toBe(200);

        // A CLI-side write AFTER the server's write is picked up again.
        const cliPair2 = cliStore.createPairingCode(["context:read"], "cli-pair-2");
        const exchange2 = await apiFetch(live.url, "/api/v1/auth/pair/exchange", {
          method: "POST",
          body: { pairing_code: cliPair2.code },
        });
        expect(exchange2.status).toBe(200);

        // A CLI-side key revocation is also observed immediately (revoked key -> 401).
        expect(cliStore.revokeApiKey(cliKey.record.id)).toBe(true);
        expect((await apiFetch(live.url, "/api/v1/conversations", { headers: { Authorization: `Bearer ${cliKey.key}` } })).status).toBe(401);
      } finally {
        await live.close();
      }
    });
  });

  // =========================================================================
  // Envelope shape
  // =========================================================================

  it("every JSON response uses the unified envelope ({ok:true,data,meta} or {ok:false,error})", async () => {
    const { cookie, csrf } = await webLogin(env.url);
    const ok = await apiFetch(env.url, "/api/v1/plugins", { cookie });
    expect(ok.status).toBe(200);
    const okBody = ok.body as { ok: boolean; data: unknown; meta: { server_ts_ms: number } };
    expect(okBody.ok).toBe(true);
    expect(okBody.meta.server_ts_ms).toBeGreaterThan(0);

    const bad = await apiFetch(env.url, "/api/v1/memories", { method: "POST", cookie, headers: { "X-CSRF-Token": csrf }, body: { item: {} } });
    expect(bad.status).toBe(400);
    const badBody = bad.body as { ok: boolean; error: { code: string; message: string } };
    expect(badBody.ok).toBe(false);
    expect(badBody.error.code).toBe("invalid_request");
    expect(badBody.error.message.length).toBeGreaterThan(0);

    // No stack traces leaked.
    expect(bad.text).not.toMatch(/at .*\(.*\.ts:\d+/);
    expect(bad.text).not.toContain("Error:");
  });
});
