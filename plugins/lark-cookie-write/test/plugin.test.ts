/**
 * Unit tests for the lark-cookie-write plugin: action specs, preview summaries,
 * cookie loading / auth_required, execute against a local mock HTTP server.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { JSON_RPC_ERROR_CODES } from "@one-persona/protocol";

import {
  ACTIONS,
  createCookieWriteRuntime,
  isUsableCookie,
  normalizeCookiePayload,
  readCookieFromFile,
  type CookieWriteConfig,
} from "../src/plugin.js";

interface Recorded {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

function startMockServer(
  handler: (req: Recorded, res: ServerResponse) => void,
): Promise<{ server: Server; port: number; recorded: Recorded[] }> {
  const recorded: Recorded[] = [];
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw || "{}") as Record<string, unknown>;
        } catch {
          body = {};
        }
        const rec: Recorded = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
        recorded.push(rec);
        handler(rec, res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, port, recorded });
    });
  });
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

describe("lark-cookie-write plugin", () => {
  let root: string;
  let cookiePath: string;
  let mock: Awaited<ReturnType<typeof startMockServer>>;
  let server: Server;
  let port: number;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "lark-cookie-write-"));
    cookiePath = join(root, "web-cookies.json");
    writeFileSync(cookiePath, JSON.stringify({ cookie: "sid=abc123; csrf=xyz" }), "utf8");
    mock = await startMockServer((rec, res) => {
      if (rec.url.startsWith("/api/messages")) {
        json(res, 200, { ok: true, message_id: "srv-9001", echo: rec.body });
      } else if (rec.url.startsWith("/api/reactions")) {
        json(res, 200, { ok: true, reaction_id: "r-1" });
      } else if (rec.url.startsWith("/api/unauthorized")) {
        json(res, 401, { ok: false, error: "cookie expired" });
      } else {
        json(res, 404, { ok: false });
      }
    });
    server = mock.server;
    port = mock.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const config = (): CookieWriteConfig => ({
    cookie_path: cookiePath,
    gateway_base_url: `http://127.0.0.1:${port}`,
  });

  it("advertises the three lark write actions over http", () => {
    const runtime = createCookieWriteRuntime({ config: config() });
    const actions = runtime.listActions();
    expect(actions.map((a) => a.name).sort()).toEqual(["react", "reply_message", "send_message"]);
    for (const a of actions) {
      expect(a.transport).toBe("http");
      expect(["low", "medium", "high"]).toContain(a.risk_level);
    }
    expect(actions).toEqual(ACTIONS);
  });

  it("previewAction gives readable target/content/quote summaries", () => {
    const runtime = createCookieWriteRuntime({ config: config() });
    const send = runtime.previewAction("send_message", {
      conversation_urn: "op://lark/conversation/ch-1",
      text: "hello there",
    });
    expect(send.summary).toContain("op://lark/conversation/ch-1");
    expect(send.summary).toContain("hello there");
    expect(send.target?.conversation_urn).toBe("op://lark/conversation/ch-1");

    const reply = runtime.previewAction("reply_message", {
      conversation_urn: "op://lark/conversation/ch-1",
      reply_to_message_urn: "op://lark/message/m-1",
      text: "replying to you",
    });
    expect(reply.summary).toContain("quoting op://lark/message/m-1");
    expect(reply.summary).toContain("replying to you");

    const react = runtime.previewAction("react", {
      conversation_urn: "op://lark/conversation/ch-1",
      message_urn: "op://lark/message/m-1",
      emoji: "👍",
    });
    expect(react.summary).toContain("👍");
    expect(react.summary).toContain("op://lark/message/m-1");
  });

  it("normalizes cookie file shapes", () => {
    expect(normalizeCookiePayload("sid=1; csrf=2")).toBe("sid=1; csrf=2");
    expect(normalizeCookiePayload(JSON.stringify({ cookie: "a=b" }))).toBe("a=b");
    expect(normalizeCookiePayload(JSON.stringify({ sid: "1", csrf: "2" }))).toBe("sid=1; csrf=2");
    expect(
      normalizeCookiePayload(JSON.stringify([{ name: "sid", value: "1" }, { name: "csrf", value: "2" }])),
    ).toBe("sid=1; csrf=2");
    expect(normalizeCookiePayload("")).toBeNull();
  });

  it("returns -32001 auth_required when the cookie file is missing", async () => {
    const runtime = createCookieWriteRuntime({
      config: { cookie_path: join(root, "missing-cookies.json"), gateway_base_url: `http://127.0.0.1:${port}` },
    });
    await expect(
      runtime.executeAction({
        name: "send_message",
        args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi" },
        idempotency_key: "auth-missing-1",
      }),
    ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.authRequired });
  });

  it("execute sends cookie + idempotency_key to the local mock HTTP server", async () => {
    const runtime = createCookieWriteRuntime({ config: config() });
    const before = mock.recorded.length;
    const result = (await runtime.executeAction({
      name: "send_message",
      args: { conversation_urn: "op://lark/conversation/ch-1", text: "hello from cookie-write" },
      idempotency_key: "unit-idem-1",
      approval_id: "apr-1",
    })) as Record<string, unknown>;
    expect(result.outcome).toBe("accepted");
    expect(result.driver_ref).toBe("lark-cookie:srv-9001");
    expect(mock.recorded.length).toBe(before + 1);
    const req = mock.recorded[mock.recorded.length - 1]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/api/messages");
    expect(req.headers.cookie).toBe("sid=abc123; csrf=xyz");
    expect(req.headers["idempotency-key"]).toBe("unit-idem-1");
    expect(req.body).toMatchObject({
      conversation_id: "ch-1",
      text: "hello from cookie-write",
      idempotency_key: "unit-idem-1",
      approval_id: "apr-1",
    });
  });

  it("reply_message carries the quoted message id; react hits /api/reactions", async () => {
    const runtime = createCookieWriteRuntime({ config: config() });
    await runtime.executeAction({
      name: "reply_message",
      args: {
        conversation_urn: "op://lark/conversation/ch-1",
        reply_to_message_urn: "op://lark/message/m-42",
        text: "quoting this",
      },
      idempotency_key: "unit-idem-reply",
    });
    const replyReq = mock.recorded[mock.recorded.length - 1]!;
    expect(replyReq.body).toMatchObject({ conversation_id: "ch-1", reply_to_message_id: "m-42" });

    const reactResult = (await runtime.executeAction({
      name: "react",
      args: {
        conversation_urn: "op://lark/conversation/ch-1",
        message_urn: "op://lark/message/m-42",
        emoji: "🔥",
      },
      idempotency_key: "unit-idem-react",
    })) as Record<string, unknown>;
    expect(reactResult.outcome).toBe("accepted");
    const reactReq = mock.recorded[mock.recorded.length - 1]!;
    expect(reactReq.url).toBe("/api/reactions");
    expect(reactReq.body).toMatchObject({ message_id: "m-42", emoji: "🔥", idempotency_key: "unit-idem-react" });
  });

  it("maps a 401 from the endpoint to -32001 auth_required", async () => {
    const runtime = createCookieWriteRuntime({ config: config() });
    const custom = createCookieWriteRuntime({
      config: config(),
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false }), { status: 401 }),
    });
    await expect(
      custom.executeAction({
        name: "send_message",
        args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi" },
        idempotency_key: "unit-idem-401",
      }),
    ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.authRequired });
    // The default runtime (real fetch against the mock server) succeeds.
    const ok = (await runtime.executeAction({
      name: "send_message",
      args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi again" },
      idempotency_key: "unit-idem-ok",
    })) as Record<string, unknown>;
    expect(ok.outcome).toBe("accepted");
  });

  it("onInitialize picks up cookie_path/gateway_base_url from the gateway config", async () => {
    const runtime = createCookieWriteRuntime({ config: {} });
    runtime.onInitialize({
      protocol_version: "1.0",
      config: { cookie_path: cookiePath, gateway_base_url: `http://127.0.0.1:${port}` },
    });
    expect(runtime.config.cookie_path).toBe(cookiePath);
    const res = (await runtime.executeAction({
      name: "send_message",
      args: { conversation_urn: "op://lark/conversation/ch-1", text: "via initialize config" },
      idempotency_key: "unit-idem-init",
    })) as Record<string, unknown>;
    expect(res.outcome).toBe("accepted");
  });

  it("health() reports auth_required when cookie is missing and ok when present", async () => {
    // Cookie present -> ok.
    const okRuntime = createCookieWriteRuntime({ config: config() });
    const okHealth = await okRuntime.health();
    expect(okHealth.status).toBe("ok");
    expect(okHealth.details).toMatchObject({
      cookie_path: cookiePath,
      gateway_configured: true,
    });
    expect(typeof okHealth.checked_at_ms).toBe("number");

    // Cookie file missing -> auth_required.
    const missingPath = join(root, "health-missing-cookies.json");
    const missingRuntime = createCookieWriteRuntime({
      config: { cookie_path: missingPath, gateway_base_url: `http://127.0.0.1:${port}` },
    });
    const missingHealth = await missingRuntime.health();
    expect(missingHealth.status).toBe("auth_required");
    expect(missingHealth.details).toMatchObject({
      cookie_path: missingPath,
      gateway_configured: true,
    });
    expect(missingHealth.message).toContain("web-cookies.json");

    // Empty / invalid cookie file -> auth_required.
    const emptyPath = join(root, "health-empty-cookies.json");
    writeFileSync(emptyPath, "   ", "utf8");
    const emptyRuntime = createCookieWriteRuntime({
      config: { cookie_path: emptyPath, gateway_base_url: `http://127.0.0.1:${port}` },
    });
    expect((await emptyRuntime.health()).status).toBe("auth_required");

    // Injectable reader: stub returns null -> auth_required, stub returns cookie -> ok.
    const stubMissing = createCookieWriteRuntime({
      config: config(),
      readCookieFile: async () => null,
    });
    expect((await stubMissing.health()).status).toBe("auth_required");
    const stubPresent = createCookieWriteRuntime({
      config: config(),
      readCookieFile: async () => "sid=abc; csrf=xyz",
    });
    expect((await stubPresent.health()).status).toBe("ok");
  });

  it("non-2xx upstream error body is never leaked into the JSON-RPC error", async () => {
    const secret = "SECRET_UPSTREAM_TOKEN_9f3a7c";
    const runtime = createCookieWriteRuntime({
      config: config(),
      fetchImpl: async () =>
        new Response(`<html>upstream error token=${secret}</html>`, { status: 500 }),
    });
    let caught: unknown;
    try {
      await runtime.executeAction({
        name: "send_message",
        args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi" },
        idempotency_key: "unit-idem-500",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const err = caught as { code: number; message: string; data?: Record<string, unknown> };
    expect(err.code).toBe(JSON_RPC_ERROR_CODES.plugin.transientMirrorError);
    expect(err.message).toContain("HTTP 500");
    expect(err.message).toContain("send_message");
    expect(err.message).not.toContain(secret);
    expect(JSON.stringify(err)).not.toContain(secret);
    expect(JSON.stringify(err.data ?? {})).not.toContain(secret);
  });

  it("readCookieFromFile handles flat map and raw string files", async () => {
    const p1 = join(root, "raw-cookies.txt");
    writeFileSync(p1, "a=1; b=2", "utf8");
    expect(await readCookieFromFile(p1)).toBe("a=1; b=2");
    const p2 = join(root, "map-cookies.json");
    writeFileSync(p2, JSON.stringify({ a: "1", b: "2" }), "utf8");
    expect(await readCookieFromFile(p2)).toBe("a=1; b=2");
    expect(await readCookieFromFile(join(root, "nope.txt"))).toBeNull();
  });

  // ---- P0-3: header-injection / multiline cookie defense + no cookie echo ----

  it("P0-3: cookie payloads containing CR/LF or NUL/control chars are rejected", async () => {
    // Raw string forms.
    expect(normalizeCookiePayload("sid=abc\nX-Injected: evil")).toBeNull();
    expect(normalizeCookiePayload("sid=abc\r\nX-Injected: evil")).toBeNull();
    expect(normalizeCookiePayload("sid=abc\rX: y")).toBeNull();
    expect(normalizeCookiePayload("sid=abc\u0000def")).toBeNull();
    expect(normalizeCookiePayload("sid=abc\u0001def")).toBeNull();
    // JSON string form.
    expect(normalizeCookiePayload(JSON.stringify({ cookie: "sid=abc\nX: y" }))).toBeNull();
    expect(normalizeCookiePayload(JSON.stringify({ cookies: "sid=abc\r\n" }))).toBeNull();
    // Array form with a control char in one value.
    expect(
      normalizeCookiePayload(JSON.stringify([{ name: "sid", value: "abc\nX: y" }, { name: "csrf", value: "ok" }])),
    ).toBeNull();
    // Flat map form.
    expect(normalizeCookiePayload(JSON.stringify({ sid: "abc\nX: y", csrf: "ok" }))).toBeNull();
    expect(normalizeCookiePayload(JSON.stringify({ sid: "ok", csrf: "a\rb" }))).toBeNull();
    // Safe payloads still normalize.
    expect(normalizeCookiePayload("sid=abc; csrf=xyz")).toBe("sid=abc; csrf=xyz");
    expect(normalizeCookiePayload(JSON.stringify({ sid: "1", csrf: "2" }))).toBe("sid=1; csrf=2");
  });

  it("P0-3: isUsableCookie rejects any cookie with CR/LF/NUL/control chars", () => {
    // Even a cookie with a valid `sid=abc` pair is rejected when it also
    // carries a newline (header injection / multiline leak).
    expect(isUsableCookie("sid=abc; csrf=xyz")).toBe(true);
    expect(isUsableCookie("sid=abc\nX-Injected: evil")).toBe(false);
    expect(isUsableCookie("sid=abc\r\nX-Injected: evil; csrf=xyz")).toBe(false);
    expect(isUsableCookie("sid=abc\u0000")).toBe(false);
    expect(isUsableCookie("sid=abc\u0007")).toBe(false);
    expect(isUsableCookie(null)).toBe(false);
  });

  it("P0-3: multiline cookie file is rejected and its bytes never echoed in health()/execute errors", async () => {
    const secret = "COOKIE_SECRET_MULTILINE_9f3a7c";
    const evilPath = join(root, "evil-multiline-cookies.json");
    writeFileSync(evilPath, JSON.stringify({ cookie: `sid=${secret}\nX-Injected: evil` }), "utf8");
    const runtime = createCookieWriteRuntime({
      config: { cookie_path: evilPath, gateway_base_url: `http://127.0.0.1:${port}` },
    });
    // health() reports auth_required and never echoes the cookie bytes.
    const health = await runtime.health();
    expect(health.status).toBe("auth_required");
    const healthJson = JSON.stringify(health);
    expect(healthJson).not.toContain(secret);
    expect(healthJson).not.toContain("X-Injected");
    expect(health.message).toContain("web-cookies.json");

    // executeAction rejects with -32001 auth_required and never echoes the cookie.
    let caught: unknown;
    try {
      await runtime.executeAction({
        name: "send_message",
        args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi" },
        idempotency_key: "unit-idem-multiline",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const err = caught as { code: number; message: string; data?: unknown };
    expect(err.code).toBe(JSON_RPC_ERROR_CODES.plugin.authRequired);
    const errJson = JSON.stringify({ message: err.message, data: err.data ?? {} });
    expect(errJson).not.toContain(secret);
    expect(errJson).not.toContain("X-Injected");
    expect(err.message).not.toContain(secret);
  });

  it("P0-3: a network-layer fetch error never echoes cookie values or headers", async () => {
    const secret = "COOKIE_SECRET_NET_42ab";
    const runtime = createCookieWriteRuntime({
      config: { cookie_path: cookiePath, gateway_base_url: `http://127.0.0.1:${port}` },
      readCookieFile: async () => `sid=${secret}; csrf=other`,
      fetchImpl: async () => {
        // Simulate a fetch error whose message echoes request headers,
        // including the Cookie header (the classic leak vector).
        throw new Error(`connect failed headers={cookie: sid=${secret}}`);
      },
    });
    let caught: unknown;
    try {
      await runtime.executeAction({
        name: "send_message",
        args: { conversation_urn: "op://lark/conversation/ch-1", text: "hi" },
        idempotency_key: "unit-idem-net-leak",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const err = caught as { code: number; message: string; data?: unknown };
    expect(err.code).toBe(JSON_RPC_ERROR_CODES.plugin.ambiguousWrite);
    expect(err.message).not.toContain(secret);
    expect(JSON.stringify(err)).not.toContain(secret);
  });
});
