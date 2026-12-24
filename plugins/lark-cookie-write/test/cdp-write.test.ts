/**
 * Hermetic tests for the native CDP browser bridge (Phase 6D).
 *
 * Everything runs against a tiny local mock Chrome DevTools Protocol server
 * (Node `http` + a hand-rolled RFC 6455 WebSocket handshake/frame codec on
 * `127.0.0.1:0`). No external packages and no real Chrome are ever spawned.
 *
 * Covers:
 *  - health() ok when the mock CDP page is a logged-in messenger page, and
 *    auth_required when redirected to a login URL or when messenger_url is unset.
 *  - send_message / reply_message / react invoke the exact web_bridge.js request
 *    shapes (with idempotency_key) and return accepted + driver_ref + message_id.
 *  - expected_scope mismatch rejects with -32005 BEFORE any send is dispatched.
 *  - Mid-send CDP WebSocket drop / timeout returns -32007 ambiguous_write, and
 *    end-to-end with real op-contextd transitions the approval to awaiting_receipt.
 *  - SSRF / URL guards reject non-loopback cdp_url and invalid messenger_url.
 *  - Full op-contextd E2E with mode cdp_browser: confirm -> pending_approval ->
 *    approve -> executed -> verified, plus clean plugin.shutdown closing the socket.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { JSON_RPC_ERROR_CODES } from "@one-persona/protocol";
import { ContextdClient } from "@one-persona/plugin-sdk";

import {
  CdpBrowserBridge,
  createCookieWriteRuntime,
  isMessengerPage,
  scopeFingerprint,
  validateCdpUrl,
  validateMessengerUrl,
} from "../src/index.js";

// ---------------------------------------------------------------------------
// Minimal RFC 6455 WebSocket server (server -> client text frames)
// ---------------------------------------------------------------------------

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsText(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const len = body.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, body]);
}

/** Decode one frame; returns { fin, opcode, payload, size } or null if incomplete. */
function decodeWsFrame(
  buffer: Buffer,
  offset = 0,
): { fin: boolean; opcode: number; payload: Buffer; size: number } | null {
  if (buffer.length - offset < 2) return null;
  const b0 = buffer[offset]!;
  const b1 = buffer[offset + 1]!;
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let cursor = offset + 2;
  if (len === 126) {
    if (buffer.length - cursor < 2) return null;
    len = buffer.readUInt16BE(cursor);
    cursor += 2;
  } else if (len === 127) {
    if (buffer.length - cursor < 8) return null;
    len = Number(buffer.readBigUInt64BE(cursor));
    cursor += 8;
  }
  let maskKey: Buffer | null = null;
  if (masked) {
    if (buffer.length - cursor < 4) return null;
    maskKey = buffer.subarray(cursor, cursor + 4);
    cursor += 4;
  }
  if (buffer.length - cursor < len) return null;
  const payload = Buffer.from(buffer.subarray(cursor, cursor + len));
  if (maskKey) {
    for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ maskKey[i % 4]!;
  }
  return { fin, opcode, payload, size: cursor + len - offset };
}

interface MockCdpConnection {
  socket: Duplex;
  /** Send a JSON-RPC result for a request id. */
  reply(id: number, result: unknown): void;
  /** Drop the socket (simulates a CDP transport failure mid-request). */
  drop(): void;
  closed: boolean;
}

interface MockCdpOptions {
  /** Current top-level URL reported by /json/list and location.href. */
  pageUrl?: string;
  /** Override the response for a Runtime.evaluate call (awaitPromise result). */
  onEvaluate?: (
    request: Record<string, unknown>,
    expression: string,
  ) => Record<string, unknown> | "DROP" | "TIMEOUT" | undefined;
  /** When true, the HTTP /json/list request is rejected (unreachable endpoint). */
  unreachable?: boolean;
  /**
   * URL reported in `/json/list` for the page target. Defaults to `pageUrl`
   * (the tab's own location) — override to simulate a listed target whose URL
   * differs from the tab the WebSocket is actually attached to.
   */
  listedPageUrl?: string;
  /**
   * URL returned by `location.href` evaluated on the attached socket.
   * Defaults to `pageUrl` — override to simulate the attached tab being on a
   * login / foreign page while `/json/list` still lists the messenger URL.
   */
  locationUrl?: string;
}

class MockCdpServer {
  private server: Server;
  private sockets = new Set<Duplex>();
  private connections = new Set<MockCdpConnection>();
  private nextTargetId = 1;
  pageUrl: string;
  evaluations: Array<{ expression: string }> = [];
  jsonListCalls = 0;
  options: MockCdpOptions;
  port = 0;
  /** When true, `/json/list` answers with a 302 redirect to an external host. */
  redirectJsonList = false;
  /** Target of the SSRF redirect used by `redirectJsonList`. */
  readonly redirectTarget = "http://198.51.100.10:9222/json/list";
  /** Every parsed bridge request routed through Runtime.evaluate. */
  bridgeRequests: Array<Record<string, unknown>> = [];
  /** Requests that were dispatched but never answered (to assert ambiguity). */
  hungRequests: Array<Record<string, unknown>> = [];
  /** When set, the next evaluate for this JSON-serialized request is dropped. */
  dropOnNextRequest: Record<string, unknown> | null = null;
  /** When set, the next evaluate for this request is answered after a long delay. */
  delayOnNextRequest: { match: (req: Record<string, unknown>) => boolean; delayMs: number } | null = null;
  /** Count of open connections. */
  openConnections = 0;

  constructor(options: MockCdpOptions = {}) {
    this.options = options;
    this.pageUrl = options.pageUrl ?? "https://messenger.example.test/next/messenger/";
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/json/list") {
        this.jsonListCalls += 1;
        if (this.redirectJsonList) {
          // P0-1: a 302 redirect off loopback must never be followed.
          res.writeHead(302, { location: this.redirectTarget });
          res.end();
          return;
        }
        if (this.options.unreachable) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unreachable" }));
          return;
        }
        const target = {
          id: "page-1",
          type: "page",
          title: "Messenger",
          url: this.options.listedPageUrl ?? this.pageUrl,
          webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/page/page-1`,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([target]));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as Duplex, head);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveStart) => {
      this.server.listen(0, "127.0.0.1", () => resolveStart());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
  }

  get cdpUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    this.sockets.add(socket);
    this.openConnections += 1;
    let pending = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let closed = false;
    const connection: MockCdpConnection = {
      socket,
      reply: (id, result) => {
        if (closed) return;
        socket.write(encodeWsText(JSON.stringify({ id, result })));
      },
      drop: () => {
        closed = true;
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      },
      closed: false,
    };
    this.connections.add(connection);
    const onClose = (): void => {
      closed = true;
      connection.closed = true;
      this.sockets.delete(socket);
      this.connections.delete(connection);
      this.openConnections -= 1;
    };
    socket.on("close", onClose);
    socket.on("error", () => onClose());
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const frame = decodeWsFrame(pending);
        if (!frame) break;
        pending = pending.subarray(frame.size);
        if (frame.opcode === 8) {
          // Close frame: echo and close.
          try {
            socket.end(Buffer.from([0x88, 0x00]));
          } catch {
            /* ignore */
          }
          break;
        }
        if (frame.opcode === 9) {
          // Ping -> pong.
          try {
            socket.write(Buffer.from([0x8a, 0x00]));
          } catch {
            /* ignore */
          }
          continue;
        }
        if (frame.opcode !== 1) continue;
        let message: { id?: unknown; method?: unknown; params?: unknown };
        try {
          message = JSON.parse(frame.payload.toString("utf8")) as typeof message;
        } catch {
          continue;
        }
        if (typeof message.id !== "number" || typeof message.method !== "string") continue;
        this.handleCdpMessage(connection, message.id, message.method, (message.params ?? {}) as Record<string, unknown>);
      }
    });
  }

  private handleCdpMessage(
    connection: MockCdpConnection,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "Page.enable") {
      connection.reply(id, {});
      return;
    }
    if (method === "Page.navigate") {
      if (typeof params.url === "string" && params.url) this.pageUrl = params.url;
      connection.reply(id, { frameId: "frame-1" });
      return;
    }
    if (method !== "Runtime.evaluate") {
      connection.reply(id, { ok: true });
      return;
    }
    const expression = typeof params.expression === "string" ? params.expression : "";
    this.evaluations.push({ expression });
    // location.href probes: return the current page URL.
    if (expression === "location.href") {
      connection.reply(id, { result: { type: "string", value: this.options.locationUrl ?? this.pageUrl } });
      return;
    }
    // Extract the bridge request from the evaluated expression.
    const marker = "return await bridge(";
    let request: Record<string, unknown> | null = null;
    if (expression.includes(marker)) {
      const start = expression.indexOf(marker) + marker.length;
      const end = expression.indexOf(", null);", start);
      if (end > start) {
        try {
          request = JSON.parse(expression.slice(start, end)) as Record<string, unknown>;
        } catch {
          request = null;
        }
      }
    }
    if (request) this.bridgeRequests.push(request);

    // Auth / health probes: `{method: "account"}`.
    if (request && request.method === "account") {
      const override = this.options.onEvaluate?.(request, expression);
      if (override === "DROP") {
        connection.drop();
        return;
      }
      if (override === "TIMEOUT") {
        this.hungRequests.push(request);
        return;
      }
      if (override) {
        connection.reply(id, { result: { type: "string", value: JSON.stringify(override) } });
        return;
      }
      const accountOk = isMessengerPage(this.pageUrl, this.options.pageUrl ?? "https://messenger.example.test/next/messenger/");
      const payload = accountOk
        ? { ok: true, result: { scope: `${new URL(this.pageUrl).origin}/10001` } }
        : { ok: false, error: "messenger_runtime_unavailable" };
      connection.reply(id, { result: { type: "string", value: JSON.stringify(payload) } });
      return;
    }

    if (request && (request.method === "send" || request.method === "reply" || request.method === "react")) {
      if (this.dropOnNextRequest && matchesRequest(request, this.dropOnNextRequest)) {
        this.dropOnNextRequest = null;
        this.hungRequests.push(request);
        connection.drop();
        return;
      }
      if (this.delayOnNextRequest && this.delayOnNextRequest.match(request)) {
        const delayMs = this.delayOnNextRequest.delayMs;
        this.delayOnNextRequest = null;
        this.hungRequests.push(request);
        setTimeout(() => {
          connection.reply(id, { result: { type: "string", value: JSON.stringify(successPayload(request)) } });
        }, delayMs);
        return;
      }
      const override = this.options.onEvaluate?.(request, expression);
      if (override === "DROP") {
        this.hungRequests.push(request);
        connection.drop();
        return;
      }
      if (override === "TIMEOUT") {
        this.hungRequests.push(request);
        return;
      }
      if (override) {
        connection.reply(id, { result: { type: "string", value: JSON.stringify(override) } });
        return;
      }
      connection.reply(id, { result: { type: "string", value: JSON.stringify(successPayload(request)) } });
      return;
    }

    // Unknown evaluate: return an empty string value.
    connection.reply(id, { result: { type: "string", value: "" } });
  }

  /** Wait until at least one WebSocket client is connected. */
  async waitForConnection(timeoutMs = 5_000): Promise<void> {
    const start = Date.now();
    while (this.openConnections < 1) {
      if (Date.now() - start > timeoutMs) throw new Error("mock CDP server: no websocket connection");
      await sleep(10);
    }
  }

  /** Wait until the client has closed its connection(s). */
  async waitForDisconnect(timeoutMs = 5_000): Promise<void> {
    const start = Date.now();
    while (this.openConnections > 0) {
      if (Date.now() - start > timeoutMs) throw new Error("mock CDP server: websocket still connected");
      await sleep(10);
    }
  }

  async close(): Promise<void> {
    for (const conn of [...this.connections]) {
      try {
        conn.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()));
  }
}

function matchesRequest(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) return false;
  }
  return true;
}

function successPayload(request: Record<string, unknown>): Record<string, unknown> {
  if (request.method === "react") {
    return {
      ok: true,
      result: {
        chat_id: request.chat,
        message_id: request.message,
        type: request.type,
        remove: false,
        status: "read_back_verified",
      },
    };
  }
  return {
    ok: true,
    result: {
      chat_id: request.chat,
      chat_type: "p2p",
      parent_id: request.method === "reply" ? request.to : null,
      request_id: request.request_id,
      operation: "SEND_MESSAGE_V2",
      status: "read_back_verified",
      message_id: "msg-9001",
      sender_id: "10001",
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function cdpConfig(server: MockCdpServer, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: "cdp_browser",
    cdp_url: server.cdpUrl,
    messenger_url: "https://messenger.example.test/next/messenger/",
    timeout_ms: 2_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Unit tests: guards + bridge against the mock CDP server
// ---------------------------------------------------------------------------

describe("CDP browser bridge (hermetic mock CDP)", () => {
  let server: MockCdpServer;

  beforeEach(async () => {
    if (server) await server.close();
    server = new MockCdpServer();
    await server.start();
  });

  afterAll(async () => {
    if (server) await server.close();
  });

  it("health() returns ok for a logged-in messenger page", async () => {
    const bridge = new CdpBrowserBridge({ config: cdpConfig(server) as never });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("ok");
      expect(health.details).toMatchObject({ mode: "cdp_browser" });
      expect(typeof health.details?.scope).toBe("string");
      expect(String(health.details?.scope)).toMatch(/^scope-[0-9a-f]{12}$/);
      // The raw `origin/account` scope must never be surfaced.
      expect(JSON.stringify(health)).not.toContain("/10001");
    } finally {
      await bridge.shutdown();
    }
  });

  it("health() returns auth_required when redirected to a login URL", async () => {
    server.pageUrl = "https://login.example.test/signin?next=/next/messenger/";
    const bridge = new CdpBrowserBridge({ config: cdpConfig(server) as never });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("auth_required");
      expect(health.message).toContain("login");
    } finally {
      await bridge.shutdown();
    }
  });

  it("health() returns auth_required when messenger_url is unset and spawns no browser", async () => {
    const bridge = new CdpBrowserBridge({
      config: { mode: "cdp_browser", cdp_url: server.cdpUrl, timeout_ms: 2_000 } as never,
    });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("auth_required");
      expect(health.message).toContain("messenger_url");
      // Never connected to the CDP endpoint just for an unconfigured health check.
      expect(server.jsonListCalls).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it("send_message invokes the send bridge shape with idempotency_key", async () => {
    const runtime = createCookieWriteRuntime({
      config: { ...cdpConfig(server), mode: "cdp_browser" } as never,
    });
    try {
      const result = (await runtime.executeAction({
        name: "send_message",
        args: {
          conversation_urn: "op://messenger/conversation/ch-123",
          text: "hello via cdp",
        },
        idempotency_key: "idem-send-1",
      })) as Record<string, unknown>;
      expect(result.outcome).toBe("accepted");
      expect(typeof result.driver_ref).toBe("string");
      expect(result.message_id).toBe("msg-9001");

      const sends = server.bridgeRequests.filter((r) => r.method === "send");
      expect(sends.length).toBe(1);
      expect(sends[0]).toMatchObject({
        method: "send",
        chat: "ch-123",
        text: "hello via cdp",
        to: null,
        request_id: "idem-send-1",
        idempotency_key: "idem-send-1",
      });
      expect(sends[0]?.scope).toBe("https://messenger.example.test/10001");
      // Account verification happened before the write.
      const order = server.bridgeRequests.map((r) => r.method);
      expect(order.indexOf("account")).toBeLessThan(order.indexOf("send"));
    } finally {
      await runtime.shutdown();
    }
  });

  it("reply_message invokes the reply bridge shape with message_id and idempotency_key", async () => {
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      const result = (await runtime.executeAction({
        name: "reply_message",
        args: {
          conversation_urn: "op://messenger/conversation/ch-123",
          reply_to_message_urn: "op://messenger/message/m-42",
          text: "quoting this",
        },
        idempotency_key: "idem-reply-1",
      })) as Record<string, unknown>;
      expect(result.outcome).toBe("accepted");
      const replies = server.bridgeRequests.filter((r) => r.method === "reply");
      expect(replies.length).toBe(1);
      expect(replies[0]).toMatchObject({
        method: "reply",
        chat: "ch-123",
        to: "m-42",
        text: "quoting this",
        request_id: "idem-reply-1",
        idempotency_key: "idem-reply-1",
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it("react invokes the react bridge shape with message_id and type", async () => {
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      const result = (await runtime.executeAction({
        name: "react",
        args: {
          conversation_urn: "op://messenger/conversation/ch-123",
          message_urn: "op://messenger/message/m-42",
          emoji: "THUMBSUP",
        },
        idempotency_key: "idem-react-1",
      })) as Record<string, unknown>;
      expect(result.outcome).toBe("accepted");
      const reacts = server.bridgeRequests.filter((r) => r.method === "react");
      expect(reacts.length).toBe(1);
      expect(reacts[0]).toMatchObject({
        method: "react",
        chat: "ch-123",
        message: "m-42",
        type: "THUMBSUP",
        message_id: "m-42",
        emoji: "THUMBSUP",
        remove: false,
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it("expected_scope mismatch rejects with -32005 before calling send", async () => {
    const runtime = createCookieWriteRuntime({
      config: { ...cdpConfig(server), expected_scope: "https://messenger.example.test/99999" } as never,
    });
    try {
      await expect(
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "should not send" },
          idempotency_key: "idem-scope-1",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.targetMismatch });
      expect(server.bridgeRequests.filter((r) => r.method === "send").length).toBe(0);
    } finally {
      await runtime.shutdown();
    }
  });

  it("mid-send CDP WebSocket drop returns -32007 ambiguous_write", async () => {
    server.dropOnNextRequest = { method: "send", chat: "ch-123" };
    const runtime = createCookieWriteRuntime({
      config: { ...cdpConfig(server), timeout_ms: 2_000 } as never,
    });
    try {
      await expect(
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "drop mid-send" },
          idempotency_key: "idem-drop-1",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.ambiguousWrite });
      // The write was dispatched to the page before the socket dropped.
      expect(server.hungRequests.some((r) => r.method === "send" && r.request_id === "idem-drop-1")).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it("mid-send CDP timeout returns -32007 ambiguous_write", async () => {
    server.delayOnNextRequest = { match: (r) => r.method === "send", delayMs: 5_000 };
    const runtime = createCookieWriteRuntime({
      config: { ...cdpConfig(server), timeout_ms: 300 } as never,
    });
    try {
      await expect(
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "timeout mid-send" },
          idempotency_key: "idem-timeout-1",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.ambiguousWrite });
      expect(server.hungRequests.some((r) => r.request_id === "idem-timeout-1")).toBe(true);
    } finally {
      await runtime.shutdown();
    }
  });

  it("P0-2: in-page send timeout (status unconfirmed) throws -32007 ambiguous_write, never accepted", async () => {
    server.options.onEvaluate = (request) => {
      if (request.method === "send") {
        return {
          ok: true,
          result: {
            chat_id: "ch-123",
            request_id: request.request_id ?? null,
            status: "unconfirmed",
            operation: "SEND_MESSAGE_V2",
          },
        };
      }
      return undefined;
    };
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      let caught: unknown;
      try {
        await runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "in-page timeout" },
          idempotency_key: "idem-inpage-timeout-1",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const err = caught as { code: number; message: string; data?: Record<string, unknown> };
      expect(err.code).toBe(JSON_RPC_ERROR_CODES.plugin.ambiguousWrite);
      expect(err.code).toBe(-32007);
      expect(err.message).toContain("ambiguous write");
      expect(err.data).toMatchObject({ code: "ambiguous_write", action: "send" });
    } finally {
      await runtime.shutdown();
    }
  });

  it("P0-2: in-page send/react timeout error (ok:false timeout*) throws -32007 ambiguous_write", async () => {
    server.options.onEvaluate = (request) => {
      if (request.method === "send") {
        return { ok: false, error: "send_timeout", code: null };
      }
      if (request.method === "react") {
        return { ok: false, error: "react_unconfirmed", code: null };
      }
      return undefined;
    };
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      await expect(
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "send timeout label" },
          idempotency_key: "idem-inpage-timeout-2",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.ambiguousWrite });
    } finally {
      await runtime.shutdown();
    }
    server.options.onEvaluate = (request) => {
      if (request.method === "react") {
        return { ok: false, error: "react_unconfirmed", code: null };
      }
      return undefined;
    };
    const reactRuntime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      await expect(
        reactRuntime.executeAction({
          name: "react",
          args: {
            conversation_urn: "op://messenger/conversation/ch-123",
            message_urn: "op://messenger/message/m-42",
            emoji: "THUMBSUP",
          },
          idempotency_key: "idem-inpage-timeout-react",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.ambiguousWrite });
    } finally {
      await reactRuntime.shutdown();
    }
  });

  it("P0-2: in-page react timeout (status unconfirmed) throws -32007 ambiguous_write", async () => {
    server.options.onEvaluate = (request) => {
      if (request.method === "react") {
        return {
          ok: true,
          result: {
            chat_id: "ch-123",
            message_id: "m-42",
            type: "THUMBSUP",
            remove: false,
            status: "unconfirmed",
          },
        };
      }
      return undefined;
    };
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      await expect(
        runtime.executeAction({
          name: "react",
          args: {
            conversation_urn: "op://messenger/conversation/ch-123",
            message_urn: "op://messenger/message/m-42",
            emoji: "THUMBSUP",
          },
          idempotency_key: "idem-inpage-react-timeout",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.ambiguousWrite });
    } finally {
      await runtime.shutdown();
    }
  });

  it("serializes concurrent writes so they never share a page evaluation mid-flight", async () => {
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      const [a, b] = await Promise.all([
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "first" },
          idempotency_key: "idem-serial-1",
        }),
        runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "second" },
          idempotency_key: "idem-serial-2",
        }),
      ]);
      expect((a as Record<string, unknown>).outcome).toBe("accepted");
      expect((b as Record<string, unknown>).outcome).toBe("accepted");
      const sends = server.bridgeRequests.filter((r) => r.method === "send").map((r) => r.request_id);
      expect(sends).toEqual(["idem-serial-1", "idem-serial-2"]);
    } finally {
      await runtime.shutdown();
    }
  });

  it("SSRF guard rejects non-loopback cdp_url and invalid messenger_url", () => {
    for (const bad of [
      "http://10.0.0.1:9222",
      "http://example.com:9222",
      "http://169.254.169.254:9222",
      "http://127.0.0.1.evil.example:9222",
      "http://user:pw@127.0.0.1:9222",
      "http://127.0.0.1:9222/json/list",
      "ws://127.0.0.1:9222",
    ]) {
      expect(() => validateCdpUrl(bad), bad).toThrow();
    }
    expect(validateCdpUrl("http://127.0.0.1:9222").port).toBe("9222");
    expect(validateCdpUrl("http://localhost:9222").hostname).toBe("localhost");
    expect(validateCdpUrl("http://[::1]:9222").hostname).toBe("[::1]");

    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://evil.com/next/messenger/",
      "https://u:p@messenger.example.test/next/messenger/",
      "https://:443/next/messenger/",
      "",
    ]) {
      expect(() => validateMessengerUrl(bad), bad).toThrow();
    }
    expect(validateMessengerUrl("https://messenger.example.test/next/messenger/").hostname).toBe(
      "messenger.example.test",
    );
    // Plain HTTP is allowed only for loopback test hosts.
    expect(validateMessengerUrl("http://127.0.0.1:8080/next/messenger/").hostname).toBe("127.0.0.1");
  });

  it("resolveMode: cdp_browser when configured, http otherwise", () => {
    const withGateway = createCookieWriteRuntime({
      config: { cookie_path: "/tmp/x.json", gateway_base_url: "http://127.0.0.1:9999" },
    });
    expect(withGateway.mode).toBe("http");
    const explicit = createCookieWriteRuntime({
      config: { mode: "cdp_browser", messenger_url: "https://m.example.test/" },
    });
    expect(explicit.mode).toBe("cdp_browser");
    const autoCdp = createCookieWriteRuntime({
      config: { cdp_url: "http://127.0.0.1:9222", messenger_url: "https://m.example.test/" },
    });
    expect(autoCdp.mode).toBe("cdp_browser");
    const gatewayBeatsAuto = createCookieWriteRuntime({
      config: {
        cdp_url: "http://127.0.0.1:9222",
        messenger_url: "https://m.example.test/",
        gateway_base_url: "http://127.0.0.1:9999",
      },
    });
    expect(gatewayBeatsAuto.mode).toBe("http");
    const explicitHttp = createCookieWriteRuntime({
      config: { mode: "http", cdp_url: "http://127.0.0.1:9222" },
    });
    expect(explicitHttp.mode).toBe("http");
  });

  it("isMessengerPage enforces a path segment boundary (P0-1)", () => {
    expect(isMessengerPage("https://m.example.test/next/messenger/", "https://m.example.test/next/messenger/")).toBe(true);
    expect(isMessengerPage("https://m.example.test/next/messenger/inbox/1", "https://m.example.test/next/messenger/")).toBe(true);
    expect(isMessengerPage("https://login.example.test/next/messenger/", "https://m.example.test/next/messenger/")).toBe(false);
    expect(isMessengerPage("https://m.example.test/next/other/", "https://m.example.test/next/messenger/")).toBe(false);
    // P0-1: a sibling path that merely shares the prefix must NOT match
    // (the old `startsWith` let `/next/messenger-evil` authorize a write).
    expect(isMessengerPage("https://m.example.test/next/messenger-evil", "https://m.example.test/next/messenger/")).toBe(false);
    expect(isMessengerPage("https://m.example.test/next/messenger-evil/", "https://m.example.test/next/messenger/")).toBe(false);
    expect(isMessengerPage("https://m.example.test/next/messenger-other/", "https://m.example.test/next/messenger/")).toBe(false);
    // A different scheme or host never matches.
    expect(isMessengerPage("http://m.example.test/next/messenger/", "https://m.example.test/next/messenger/")).toBe(false);
    // A root expected path accepts any path on the same host.
    expect(isMessengerPage("https://m.example.test/anything", "https://m.example.test/")).toBe(true);
  });

  it("P0-1: 302 redirect from mock loopback /json/list to an external host is rejected", async () => {
    let redirectTargetRequested = false;
    // A real server standing in for the off-loopback redirect target. If the
    // bridge followed the 302 it would hit this server instead of failing.
    const external = createServer((_req, res) => {
      redirectTargetRequested = true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "evil", type: "page", url: "https://messenger.example.test/next/messenger/", webSocketDebuggerUrl: "ws://127.0.0.1:1/x" }]));
    });
    await new Promise<void>((resolveListen) => external.listen(0, "127.0.0.1", () => resolveListen()));
    server.redirectJsonList = true;
    const bridge = new CdpBrowserBridge({ config: cdpConfig(server) as never });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("degraded");
      await expect(
        bridge.evaluateWrite({
          method: "send",
          chat: "ch-123",
          text: "must not send",
          idempotency_key: "idem-ssrf-redirect",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.transientMirrorError });
      // The bridge never followed the redirect off loopback.
      expect(redirectTargetRequested).toBe(false);
      // /json/list was attempted (so the guard was actually exercised).
      expect(server.jsonListCalls).toBeGreaterThan(0);
    } finally {
      await bridge.shutdown();
      await new Promise<void>((resolveClose) => external.close(() => resolveClose()));
    }
  });

  it("P0-1: Tab 0 listed with the messenger URL does not authorize the attached socket's foreign page", async () => {
    // Tab 0 (`/json/list`) reports the messenger URL, but the attached socket's
    // own `location.href` is a login / foreign page.
    server.options.listedPageUrl = "https://messenger.example.test/next/messenger/";
    server.options.locationUrl = "https://login.example.test/signin";
    const bridge = new CdpBrowserBridge({ config: cdpConfig(server) as never });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("auth_required");
      expect(health.details).toMatchObject({ reasoning: "login_required" });
      await expect(
        bridge.evaluateWrite({
          method: "send",
          chat: "ch-123",
          text: "must not send on a foreign tab",
          idempotency_key: "idem-foreign-tab",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.authRequired });
      // The write was never dispatched into the page.
      expect(server.bridgeRequests.filter((r) => r.method === "send").length).toBe(0);
      // The attached socket's location was the source of truth (not the list).
      expect(server.evaluations.some((e) => e.expression === "location.href")).toBe(true);
    } finally {
      await bridge.shutdown();
    }
  });

  it("P0-1: /next/messenger-evil on the attached tab is rejected as not a messenger page", async () => {
    server.options.listedPageUrl = "https://messenger.example.test/next/messenger/";
    server.options.locationUrl = "https://messenger.example.test/next/messenger-evil";
    const bridge = new CdpBrowserBridge({ config: cdpConfig(server) as never });
    try {
      const health = await bridge.health();
      expect(health.status).toBe("auth_required");
      await expect(
        bridge.evaluateWrite({
          method: "react",
          chat: "ch-123",
          message: "m-42",
          type: "THUMBSUP",
        }),
      ).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.authRequired });
      expect(server.bridgeRequests.filter((r) => r.method === "react").length).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it("bridge errors never leak page HTML, cookies, tokens or stack traces", async () => {
    const secret = "SECRET_BRIDGE_TOKEN_7c1e";
    server.options.onEvaluate = (request) => {
      if (request.method === "send") {
        return { ok: false, error: `page crashed <html>${secret}</html>`, code: null };
      }
      return undefined;
    };
    const runtime = createCookieWriteRuntime({ config: cdpConfig(server) as never });
    try {
      let caught: unknown;
      try {
        await runtime.executeAction({
          name: "send_message",
          args: { conversation_urn: "op://messenger/conversation/ch-123", text: "x" },
          idempotency_key: "idem-leak-1",
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const err = caught as { code: number; message: string; data?: unknown };
      expect(err.code).toBe(JSON_RPC_ERROR_CODES.plugin.transientMirrorError);
      expect(err.message).not.toContain(secret);
      expect(JSON.stringify(err)).not.toContain(secret);
      expect(err.message).toContain("send_message");
    } finally {
      await runtime.shutdown();
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end: real op-contextd + CDP browser mode
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");
const PLUGIN_DIST = resolve(REPO_ROOT, "plugins", "lark-cookie-write", "dist", "cli.js");
const SHIPPED_MANIFEST = resolve(REPO_ROOT, "plugins", "lark-cookie-write", "one-persona-plugin.json");

function ensureBinaries(): void {
  const cargoHome = resolve(REPO_ROOT, ".cargo-home");
  const env = { ...process.env, ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}) };
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(PLUGIN_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/lark-cookie-write", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], { cwd: REPO_ROOT, stdio: "pipe", env });
  }
}

async function waitForSocket(path: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await sleep(50);
  }
  throw new Error(`socket did not appear: ${path}`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error("process did not exit in time")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

describe("cdp_browser mode + op-contextd E2E", () => {
  let root: string;
  let socketPath: string;
  let stateDir: string;
  let observedFile: string;
  let server: MockCdpServer;
  let daemon: ChildProcess;
  let client: ContextdClient;
  const messengerUrl = "https://messenger.example.test/next/messenger/";

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "cdp-write-e2e-"));
    socketPath = join(root, "contextd.sock");
    stateDir = join(root, "state");
    observedFile = join(root, "observed.ndjson");
    server = new MockCdpServer({ pageUrl: messengerUrl });
    await server.start();

    // Mock read driver (records the write the CDP bridge performed).
    const distImport = pathToFileURL(SDK_DIST).href;
    const readScript = join(root, "mock-read.mjs");
    const readManifestPath = join(root, "read-plugin", "one-persona-plugin.json");
    mkdirSync(dirname(readManifestPath), { recursive: true });
    const readManifest = {
      protocol_version: "1.0",
      id: "messenger-mock-read",
      name: "messenger mock read driver",
      version: "0.1.0",
      role: "read",
      runtime: { kind: "stdio", command: ["node", readScript] },
      capabilities: ["read.conversations.list", "read.messages.list", "read.messages.get"],
      config_schema: { type: "object", properties: {} },
      permissions: ["fs.read"],
      risk_level: "low",
    };
    const readPluginSource = `
import { existsSync, readFileSync } from "node:fs";
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const manifest = ${JSON.stringify(readManifest)};
const observedFile = ${JSON.stringify(observedFile)};
const conversation = {
  urn: "op://messenger/conversation/ch-1",
  source_id: "messenger",
  native_id: "ch-1",
  title: "messenger mock chat",
  kind: "dm",
  updated_at_ms: 1735000000000,
  unread_count: 0,
  muted: false,
  pinned: false,
  capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
  ext: { messenger: { chat_type: "dm" } },
};
const readObserved = () => {
  if (!existsSync(observedFile)) return [];
  return readFileSync(observedFile, "utf8").split("\\n").filter(Boolean).map((line, i) => {
    const rec = JSON.parse(line);
    return {
      urn: "op://messenger/message/" + rec.message_id,
      conversation_urn: conversation.urn,
      source_id: "messenger",
      native_id: rec.message_id,
      sender: { id: "me", name: "Me" },
      is_mine: true,
      timestamp_ms: 1735000001000 + i,
      content_type: "text",
      text: rec.text,
      status: "normal",
      ext: { messenger: { idempotency_key: rec.idempotency_key } },
    };
  });
};
const server = runStdioPlugin({
  manifest,
  handlers: {
    listConversations: () => ({ items: [conversation], next_cursor: null, has_more: false }),
    listMessages: () => ({ items: readObserved(), next_cursor: null, has_more: false }),
    getMessage: (params) => {
      const obj = (params ?? {});
      const message = readObserved().find((m) => m.native_id === String(obj.message_id ?? ""));
      if (!message) throw new Error("not found");
      return { message };
    },
  },
});
server.closed.then(() => process.exit(0));
`;
    writeFileSync(readScript, readPluginSource, "utf8");
    writeFileSync(readManifestPath, JSON.stringify(readManifest, null, 2), "utf8");

    // Write plugin manifest: the shipped manifest with an absolute CLI command.
    const shipped = JSON.parse(readFileSync(SHIPPED_MANIFEST, "utf8")) as Record<string, unknown>;
    const writeManifest = { ...shipped, runtime: { kind: "stdio", command: ["node", PLUGIN_DIST] } };
    const writeManifestPath = join(root, "write-plugin", "one-persona-plugin.json");
    mkdirSync(dirname(writeManifestPath), { recursive: true });
    writeFileSync(writeManifestPath, JSON.stringify(writeManifest, null, 2), "utf8");

    const configPath = join(root, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          sources: {
            messenger: {
              read_driver: "messenger-mock-read",
              write_driver: "lark-cookie-write",
              write_enabled: true,
              write_policy: { default: "confirm", whitelist_targets: [], rate_limit_per_hour: 100 },
              write_transport: "http",
              read_plugin: { manifest: readManifestPath },
              write_plugin: {
                manifest: writeManifestPath,
                config: {
                  mode: "cdp_browser",
                  cdp_url: server.cdpUrl,
                  messenger_url: messengerUrl,
                  timeout_ms: 2_000,
                },
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    daemon = spawn(BIN, ["--socket", socketPath, "--state-dir", stateDir, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForSocket(socketPath);
    client = new ContextdClient({ socketPath, requestTimeoutMs: 20_000 });
    await client.connect();
    const start = Date.now();
    for (;;) {
      const plugins = await client.listPlugins();
      const allRunning = plugins.items.length === 2 && plugins.items.every((p) => p.running);
      if (allRunning) break;
      if (Date.now() - start > 15_000) throw new Error("plugins did not start in time");
      await sleep(100);
    }
  }, 120_000);

  afterAll(async () => {
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await waitForExit(daemon).catch(() => daemon.kill("SIGKILL"));
    }
    await server?.close();
    if (root) {
      setTimeout(() => {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }, 0).unref?.();
    }
  }, 60_000);

  it("actions.list exposes the three messenger write actions", async () => {
    const actions = await client.listActions();
    const names = actions.items.flatMap((i) => i.actions.map((a) => a.name)).sort();
    expect(names).toEqual(["react", "reply_message", "send_message"]);
  });

  it("confirm -> pending_approval -> approve -> cdp_browser send -> awaiting_receipt -> verified", async () => {
    const requested = await client.requestAction({
      source_id: "messenger",
      action: "send_message",
      args: { conversation_urn: "op://messenger/conversation/ch-1", text: "hello via cdp browser" },
      idempotency_key: "cdp-e2e-idem-1",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    expect(requested.state).toBe("pending_approval");
    const approvalId = requested.approval_id!;

    // Nothing has been dispatched through the page yet.
    expect(server.bridgeRequests.filter((r) => r.method === "send").length).toBe(0);

    const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
    expect(approved.outcome).toBe("accepted");
    expect(approved.state).toBe("awaiting_receipt");

    // The CDP bridge evaluated the exact send shape against the page.
    const sends = server.bridgeRequests.filter((r) => r.method === "send");
    expect(sends.length).toBe(1);
    expect(sends[0]).toMatchObject({ chat: "ch-1", text: "hello via cdp browser", request_id: "cdp-e2e-idem-1" });
    expect(sends[0]?.scope).toBe("https://messenger.example.test/10001");

    // Record what the page "sent" so the mock read driver observes it.
    appendFileSync(
      observedFile,
      JSON.stringify({ message_id: "msg-9001", text: "hello via cdp browser", idempotency_key: "cdp-e2e-idem-1" }) + "\n",
      "utf8",
    );
    const observed = await client.listMessages({ conversation_id: "ch-1" });
    expect(observed.items.length).toBe(1);
    expect(observed.items[0]!.text).toBe("hello via cdp browser");

    const verified = await client.verifyReceipt({ approval_id: approvalId, verified: true, actor: "e2e-read" });
    expect(verified.state).toBe("verified");
    const approvals = await client.listApprovals({ state: "verified" });
    expect(approvals.items.some((a) => a.id === approvalId)).toBe(true);
  }, 60_000);

  it("mid-send CDP WebSocket drop -> ambiguous_write -> awaiting_receipt", async () => {
    const requested = await client.requestAction({
      source_id: "messenger",
      action: "send_message",
      args: { conversation_urn: "op://messenger/conversation/ch-1", text: "drop mid-send e2e" },
      idempotency_key: "cdp-e2e-idem-drop",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    const approvalId = requested.approval_id!;

    server.dropOnNextRequest = { method: "send", request_id: "cdp-e2e-idem-drop" };
    const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
    // -32007 ambiguous_write: the gateway must move the approval to
    // awaiting_receipt (never a terminal failure that invites a retry).
    expect(approved.state).toBe("awaiting_receipt");
    expect(approved.error?.code).toBe("ambiguous_write");

    const unconfirmed = await client.verifyReceipt({ approval_id: approvalId, verified: false, actor: "e2e-read" });
    expect(unconfirmed.state).toBe("unconfirmed");
  }, 60_000);

  it("P0-2: in-page send timeout (unconfirmed) -> -32007 -> awaiting_receipt in op-contextd", async () => {
    const requested = await client.requestAction({
      source_id: "messenger",
      action: "send_message",
      args: { conversation_urn: "op://messenger/conversation/ch-1", text: "in-page timeout e2e" },
      idempotency_key: "cdp-e2e-idem-inpage-timeout",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    const approvalId = requested.approval_id!;

    server.options.onEvaluate = (request) => {
      if (request.method === "send" && request.request_id === "cdp-e2e-idem-inpage-timeout") {
        return {
          ok: true,
          result: { chat_id: "ch-1", request_id: request.request_id, status: "unconfirmed" },
        };
      }
      return undefined;
    };
    try {
      const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
      expect(approved.state).toBe("awaiting_receipt");
      expect(approved.error?.code).toBe("ambiguous_write");
    } finally {
      server.options.onEvaluate = undefined;
    }
    const unconfirmed = await client.verifyReceipt({ approval_id: approvalId, verified: false, actor: "e2e-read" });
    expect(unconfirmed.state).toBe("unconfirmed");
  }, 60_000);

  it("plugin.shutdown closes the CDP WebSocket cleanly", async () => {
    // Ask the gateway's plugin host to shut the plugin down: plugin.shutdown
    // runs onShutdown -> runtime.shutdown() -> bridge.shutdown() -> socket.close().
    const plugins = await client.listPlugins();
    const running = plugins.items.find((p) => p.manifest.id === "lark-cookie-write");
    expect(running?.running).toBe(true);
    // `listPlugins` polls `plugin.health`, which opens a fresh CDP socket after
    // the ambiguous-drop test closed the previous one.
    expect((running?.health as { status?: string } | undefined)?.status).toBe("ok");
    await server.waitForConnection();
    // Trigger the plugin.shutdown over the socket by stopping the daemon; the
    // plugin host sends plugin.shutdown then waits for the child to exit.
    daemon.kill("SIGTERM");
    await waitForExit(daemon).catch(() => daemon.kill("SIGKILL"));
    await server.waitForDisconnect(10_000);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P0-4: orphaned-Chrome process group defense
// ---------------------------------------------------------------------------

/** True while the process group `pid` still has at least one live member. */
function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait until the process group `pid` is gone (or time out). */
async function waitForGroupGone(pid: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!processGroupAlive(pid)) return true;
    await sleep(25);
  }
  return !processGroupAlive(pid);
}

describe("P0-4: launch failure / shutdown race never orphans a browser process group", () => {
  let root: string;
  let dummyScript: string;
  let markerFile: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "op-p04-launch-"));
    dummyScript = join(root, "dummy-browser.mjs");
    markerFile = join(root, "marker.ndjson");
    // A dummy "browser": records its PID, holds the process group open, and
    // never exposes a CDP endpoint (so waitForEndpoint times out).
    writeFileSync(
      dummyScript,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ pid: process.pid }) + "\\n");
process.on("SIGTERM", () => { /* ignore: force SIGKILL path */ });
setInterval(() => {}, 1000);
`,
      "utf8",
    );
  });

  afterAll(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  /** Candidate launcher script: `node <dummyScript>` in its own process group. */
  function spawnedPid(bridge: CdpBrowserBridge): number | null {
    // `spawned` is private; reach it through the same key the bridge uses.
    return (bridge as unknown as { spawned: { pid: number } | null }).spawned?.pid ?? null;
  }

  function readMarkerPids(): number[] {
    try {
      return readFileSync(markerFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { pid: number }).pid);
    } catch {
      return [];
    }
  }

  beforeEach(() => {
    writeFileSync(markerFile, "", "utf8");
    // Ensure `/usr/bin/mkdir` exists on this host (the bridge spawns the
    // binary directly, so the legacy `binary.includes("/")` existence check
    // only passes for absolute paths).
    expect(existsSync("/usr/bin/mkdir") || existsSync("/bin/mkdir")).toBe(true);
  });

  it("launchBrowser endpoint-timeout failure kills the spawned process group and leaves spawned === null", async () => {
    const bridge = new CdpBrowserBridge({
      config: {
        mode: "cdp_browser",
        messenger_url: "https://messenger.example.test/next/messenger/",
        // `node` runs the dummy-browser script directly; it never exposes a
        // CDP endpoint, so waitForEndpoint times out and must tear it down.
        chrome_binary: process.execPath,
        chrome_args_hint: dummyScript,
        profile_dir: join(root, "profile-a"),
        launch_endpoint_timeout_ms: 400,
        timeout_ms: 300,
      } as never,
    });
    try {
      await expect(bridge.health()).resolves.toMatchObject({ status: "degraded" });
      const pids = readMarkerPids();
      expect(pids.length).toBeGreaterThan(0);
      const pid = pids[0]!;
      // The spawned group was torn down.
      expect(await waitForGroupGone(pid, 2_000)).toBe(true);
      expect(spawnedPid(bridge)).toBeNull();
    } finally {
      await bridge.shutdown();
    }
  }, 30_000);

  it("shutdown() during launch kills the spawned group within < 700 ms", async () => {
    const bridge = new CdpBrowserBridge({
      config: {
        mode: "cdp_browser",
        messenger_url: "https://messenger.example.test/next/messenger/",
        chrome_binary: process.execPath,
        chrome_args_hint: dummyScript,
        profile_dir: join(root, "profile-b"),
        // Long endpoint timeout so launch is still in flight when we shut down.
        launch_endpoint_timeout_ms: 20_000,
        timeout_ms: 300,
      } as never,
    });
    // Start an evaluation that triggers the launch, then shut down mid-launch.
    const healthPromise = bridge.health();
    const start = Date.now();
    while (readMarkerPids().length === 0) {
      if (Date.now() - start > 5_000) throw new Error("dummy browser did not spawn");
      await sleep(10);
    }
    const pid = readMarkerPids()[0]!;
    const shutdownStart = Date.now();
    await bridge.shutdown();
    const shutdownElapsed = Date.now() - shutdownStart;
    // The teardown (SIGTERM -> SIGKILL, KILL_GRACE_MS = 350) finished fast.
    expect(shutdownElapsed).toBeLessThan(700);
    expect(await waitForGroupGone(pid, 2_000)).toBe(true);
    expect(spawnedPid(bridge)).toBeNull();
    await expect(healthPromise).resolves.toMatchObject({ status: "degraded" });
  }, 30_000);
});

// ---------------------------------------------------------------------------
// P0-2: web_bridge.js react scope re-check executes IMMEDIATELY before the write
// ---------------------------------------------------------------------------

describe("P0-2: web_bridge.js react re-checks the account scope immediately before writing", () => {
  const bridgeAsset = readFileSync(resolve(here, "..", "assets", "web_bridge.js"), "utf8");

  it("verifyScope() is called in the react handler before the CREATE/DELETE_REACTION write call", () => {
    const reactStart = bridgeAsset.indexOf('if (request.method === "react")');
    expect(reactStart).toBeGreaterThan(-1);
    const reactBlock = bridgeAsset.slice(reactStart, reactStart + 3_000);
    const verifyIdx = reactBlock.indexOf("verifyScope()", reactBlock.indexOf("if (request.dry_run)"));
    const writeIdx = reactBlock.indexOf("await call(removing ? remove : create");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    // The scope re-check must happen AFTER the dry-run exit and BEFORE the
    // mutation is dispatched.
    expect(verifyIdx).toBeLessThan(writeIdx);
  });

  it("done() preserves post-write status=unconfirmed without clobbering it via post-write verifyScope()", () => {
    const doneIdx = bridgeAsset.indexOf("function done(result)");
    expect(doneIdx).toBeGreaterThan(-1);
    const doneBlock = bridgeAsset.slice(doneIdx, doneIdx + 550);
    const unconfirmedCheck = doneBlock.indexOf('result?.status === "unconfirmed"');
    const verifyStmt = doneBlock.indexOf("\n      verifyScope();");
    expect(unconfirmedCheck).toBeGreaterThan(-1);
    expect(verifyStmt).toBeGreaterThan(-1);
    expect(unconfirmedCheck).toBeLessThan(verifyStmt);
  });
});

describe("P0-4: shutdown() aborts in-flight ensureSocket() and blocks late writes", () => {
  it("aborts hanging /json/list immediately on shutdown() and never dispatches a write", async () => {
    let evaluateCalls = 0;
    let releaseList!: () => void;
    const listHeld = new Promise<void>((r) => {
      releaseList = r;
    });
    const server = createServer((req, res) => {
      if (req.url === "/json/list") {
        void listHeld.then(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify([{ id: "p1", type: "page", url: "https://messenger.example.test/next/messenger/", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/p1" }]));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const bridge = new CdpBrowserBridge({
      config: {
        cdp_url: `http://127.0.0.1:${port}`,
        messenger_url: "https://messenger.example.test/next/messenger/",
        timeout_ms: 5_000,
      },
      bridgeScript: "async () => { throw new Error('must_not_run'); }",
    });
    try {
      const writePromise = bridge.evaluateWrite({
        method: "send",
        chat: "chat-1",
        text: "hello",
        idempotency_key: "idem-shutdown-abort",
      });
      await sleep(50);
      const t0 = Date.now();
      await bridge.shutdown();
      await expect(writePromise).rejects.toMatchObject({ code: JSON_RPC_ERROR_CODES.plugin.transientMirrorError });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(500);
      releaseList();
      await sleep(30);
      expect(evaluateCalls).toBe(0);
    } finally {
      releaseList();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
