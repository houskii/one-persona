/**
 * Shared test support for interaction-gateway unit tests: an in-memory
 * `ContextdClient`-shaped fake covering every RPC the gateway calls, plus
 * small HTTP/SSE/WS client helpers.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";

import type {
  ActionResult,
  ApprovalRecord,
  ContextEvent,
  ContextItem,
  Conversation,
  Message,
} from "@one-persona/protocol";

import { InteractionGatewayServer } from "../src/index.js";

export interface FakeContextdState {
  conversations: Conversation[];
  messages: Map<string, Message[]>;
  memories: ContextItem[];
  approvals: ApprovalRecord[];
  events: ContextEvent[];
  actions: Array<{ name: string; description: string; transport: string; risk_level: string; args_schema: Record<string, unknown> }>;
  seq: number;
  calls: string[];
  /** `read.media.fetch` responses keyed by media_urn (tests). */
  media: Map<string, { mime_type: string; data_base64?: string; local_path?: string }>;
}

/** In-memory ContextdClient fake — satisfies the gateway's structural usage. */
export class FakeContextd {
  readonly state: FakeContextdState;

  constructor(state?: Partial<FakeContextdState>) {
    this.state = {
      conversations: state?.conversations ?? [makeConversation("demo", "conv-1")],
      messages: state?.messages ?? new Map(),
      memories: state?.memories ?? [],
      approvals: state?.approvals ?? [],
      events: state?.events ?? [],
      actions: state?.actions ?? [],
      seq: state?.seq ?? 0,
      calls: state?.calls ?? [],
      media: state?.media ?? new Map(),
    };
    if (!this.state.messages.has("conv-1")) {
      this.state.messages.set("conv-1", [makeMessage("demo", "conv-1", "m-1")]);
    }
  }

  async connect(): Promise<void> {
    /* no-op */
  }

  close(): void {
    /* no-op */
  }

  async call(method: string, params: unknown = {}): Promise<unknown> {
    this.state.calls.push(method);
    return this.callImpl(method, params as Record<string, unknown>);
  }

  private async callImpl(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "gateway.health":
        return {
          status: "ok",
          server_ts_ms: Date.now(),
          last_seq: this.state.seq,
          sources: 1,
          plugins: 1,
        };
      case "gateway.sources.list":
        return { items: [{ source_id: "demo", read_driver: "fake-read", write_enabled: true }] };
      case "gateway.plugins.list":
        return {
          items: [
            {
              manifest: { id: "fake-read", name: "Fake Read", role: "read" },
              running: true,
              health: { status: "ok" },
            },
          ],
        };
      case "read.conversations.list":
        return { items: this.state.conversations, next_cursor: null, has_more: false };
      case "read.messages.list": {
        const conv = String(params.conversation_id ?? "");
        const native = conv.split("/").pop() ?? "conv-1";
        return { items: this.state.messages.get(native) ?? [], next_cursor: null, has_more: false };
      }
      case "read.actors.search":
        return { items: [] };
      case "read.media.fetch": {
        const urn = String(params.media_urn ?? params.media_ref ?? "");
        const found = this.state.media.get(urn);
        if (!found) throw Object.assign(new Error("media not found"), { code: -32602 });
        return found;
      }
      case "read.items.query":
        return { items: [], next_cursor: null, has_more: false };
      case "read.events.pull": {
        const after = Number.parseInt(String(params.after_cursor ?? "0"), 10) || 0;
        const limit = typeof params.limit === "number" ? params.limit : 200;
        return this.state.events.filter((e) => e.seq > after).slice(0, limit);
      }
      case "memory.query": {
        const q = String(params.query ?? "").toLowerCase();
        const limit = typeof params.limit === "number" ? params.limit : 100;
        return {
          items: this.state.memories.filter((m) => q === "" || m.text.toLowerCase().includes(q)).slice(0, limit),
          next_cursor: null,
          has_more: false,
        };
      }
      case "memory.upsert": {
        const item = params.item as ContextItem;
        const idx = this.state.memories.findIndex((m) => m.urn === item.urn);
        if (idx === -1) this.state.memories.push(item);
        else this.state.memories[idx] = item;
        return { urn: item.urn, stored: true };
      }
      case "actions.list":
        return { items: [{ source_id: "demo", actions: this.state.actions }] };
      case "actions.request": {
        const approval: ApprovalRecord = {
          id: `appr_${randomUUID().slice(0, 8)}`,
          source_id: String(params.source_id),
          action: String(params.action),
          args: (params.args as Record<string, unknown>) ?? {},
          risk_level: "low",
          transport: "http",
          state: "pending_approval",
          idempotency_key: String(params.idempotency_key),
          requested_by: String(params.requested_by ?? "test"),
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
          history: [{ at_ms: Date.now(), from: null, to: "pending_approval" }],
        };
        this.state.approvals.push(approval);
        const result: ActionResult = {
          outcome: "approval_required",
          approval_id: approval.id,
          state: "pending_approval",
        };
        return result;
      }
      case "actions.approve": {
        const id = String(params.approval_id);
        const rec = this.state.approvals.find((a) => a.id === id);
        if (!rec) throw Object.assign(new Error("not found"), { code: -32602 });
        rec.state = "verified";
        rec.history.push({ at_ms: Date.now(), from: "pending_approval", to: "verified", actor: String(params.actor ?? "user") });
        return { outcome: "accepted", approval_id: id, state: "verified", driver_ref: "ref-1" };
      }
      case "actions.reject": {
        const id = String(params.approval_id);
        const rec = this.state.approvals.find((a) => a.id === id);
        if (!rec) throw Object.assign(new Error("not found"), { code: -32602 });
        rec.state = "rejected";
        rec.history.push({ at_ms: Date.now(), from: "pending_approval", to: "rejected", actor: String(params.actor ?? "user") });
        return { outcome: "denied", approval_id: id, state: "rejected" };
      }
      case "actions.approvals.list": {
        const filter = params.state as string | undefined;
        return { items: filter ? this.state.approvals.filter((a) => a.state === filter) : this.state.approvals };
      }
      default:
        throw Object.assign(new Error(`unknown method: ${method}`), { code: -32601 });
    }
  }

  // Typed surface used by the gateway/server code.
  async gatewayHealth() {
    return (await this.callImpl("gateway.health", {})) as {
      status: string;
      server_ts_ms: number;
      last_seq: number;
      sources: number;
      plugins: number;
    };
  }
  async listSources() {
    return (await this.callImpl("gateway.sources.list", {})) as { items: Array<Record<string, unknown>> };
  }
  async listPlugins() {
    return (await this.callImpl("gateway.plugins.list", {})) as {
      items: Array<{ manifest: Record<string, unknown>; running: boolean; health: unknown }>;
    };
  }
  async listConversations(_params: Record<string, unknown> = {}) {
    return (await this.callImpl("read.conversations.list", {})) as { items: Conversation[]; next_cursor: string | null; has_more: boolean };
  }
  async listMessages(params: Record<string, unknown>) {
    return (await this.callImpl("read.messages.list", params)) as { items: Message[]; next_cursor: string | null; has_more: boolean };
  }
  async getMessage(params: { conversation_id: string; message_id: string }) {
    const all = this.state.messages.get(params.conversation_id.split("/").pop()!) ?? [];
    const message = all.find(m => m.urn === params.message_id);
    if (!message) throw new Error("not found");
    return {message};
  }
  async searchActors(_params: Record<string, unknown>) {
    return { items: [] as Array<Record<string, unknown>> };
  }
  async fetchMedia(params: Record<string, unknown>) {
    return (await this.callImpl("read.media.fetch", params)) as {
      mime_type: string;
      data_base64?: string;
      local_path?: string;
    };
  }
  async queryMemory(params: Record<string, unknown> = {}) {
    return (await this.callImpl("memory.query", params)) as { items: ContextItem[]; next_cursor: string | null; has_more: boolean };
  }
  async upsertMemory(item: ContextItem) {
    return (await this.callImpl("memory.upsert", { item })) as { urn: string; stored: boolean };
  }
  async listActions(params: Record<string, unknown> = {}) {
    return (await this.callImpl("actions.list", params)) as {
      items: Array<{ source_id: string; actions: FakeContextdState["actions"] }>;
    };
  }
  async requestAction(params: Record<string, unknown>) {
    return (await this.callImpl("actions.request", params)) as ActionResult;
  }
  async approveAction(params: Record<string, unknown>) {
    return (await this.callImpl("actions.approve", params)) as ActionResult;
  }
  async rejectAction(params: Record<string, unknown>) {
    return (await this.callImpl("actions.reject", params)) as ActionResult;
  }
  async listApprovals(params: Record<string, unknown> = {}) {
    return (await this.callImpl("actions.approvals.list", params)) as { items: ApprovalRecord[] };
  }
  async pullEvents(params: { after_cursor?: string | null; limit?: number } = {}) {
    return (await this.callImpl("read.events.pull", params)) as ContextEvent[];
  }
}

export function makeConversation(sourceId: string, nativeId: string): Conversation {
  return {
    urn: `op://${sourceId}/conversation/${nativeId}`,
    source_id: sourceId,
    native_id: nativeId,
    title: `Conversation ${nativeId}`,
    kind: "group",
    updated_at_ms: 1_735_000_000_000,
    unread_count: 1,
    muted: false,
    pinned: false,
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
  };
}

export function makeMessage(sourceId: string, conversationNativeId: string, nativeId: string): Message {
  return {
    urn: `op://${sourceId}/message/${nativeId}`,
    conversation_urn: `op://${sourceId}/conversation/${conversationNativeId}`,
    source_id: sourceId,
    native_id: nativeId,
    sender: { id: `u-${sourceId}`, name: `Sender ${sourceId}` },
    is_mine: false,
    timestamp_ms: 1_735_000_000_000,
    content_type: "text",
    text: `Hello from ${nativeId}`,
    status: "normal",
  };
}

/** Shared passcode used by `startTestGateway` unless overridden. */
export const TEST_WEB_PASSCODE = "test-workbench-passcode";

export interface GatewayTestEnv {
  server: InteractionGatewayServer;
  fake: FakeContextd;
  url: string;
  host: string;
  port: number;
  stateDir: string;
  /** Web-login passcode configured on this gateway (undefined when unset). */
  passcode?: string;
  close(): Promise<void>;
}

export async function startTestGateway(opts: {
  stateDir?: string;
  staticDir?: string;
  allowedOrigins?: string[];
  webSessionTtlMs?: number;
  pairingCodeTtlMs?: number;
  streamRingCapacity?: number;
  streamPollIntervalMs?: number;
  streamHeartbeatMs?: number;
  fake?: FakeContextd;
  orchestrator?: InteractionGatewayServer["orchestrator"];
  /**
   * Web login passcode. Defaults to `TEST_WEB_PASSCODE` so tests authenticate
   * explicitly; pass `null` to start a gateway with NO passcode configured
   * (login then requires a pairing code or explicit loopback opt-in).
   */
  passcode?: string | null;
  allowPasswordlessLoopbackLogin?: boolean;
  /** Reject POST /auth/web/login entirely (pairing-only deployments). */
  disableWebLogin?: boolean;
} = {}): Promise<GatewayTestEnv> {
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "gw-test-"));
  const ownsDir = opts.stateDir === undefined;
  const fake = opts.fake ?? new FakeContextd();
  const passcode = opts.passcode === null ? undefined : (opts.passcode ?? TEST_WEB_PASSCODE);
  const server = new InteractionGatewayServer({
    contextd: fake as never,
    orchestrator: opts.orchestrator,
    stateDir,
    host: "127.0.0.1",
    port: 0,
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
    ...(opts.webSessionTtlMs !== undefined ? { webSessionTtlMs: opts.webSessionTtlMs } : {}),
    ...(opts.pairingCodeTtlMs !== undefined ? { pairingCodeTtlMs: opts.pairingCodeTtlMs } : {}),
    ...(opts.streamRingCapacity !== undefined ? { streamRingCapacity: opts.streamRingCapacity } : {}),
    ...(opts.streamPollIntervalMs !== undefined ? { streamPollIntervalMs: opts.streamPollIntervalMs } : {}),
    ...(opts.streamHeartbeatMs !== undefined ? { streamHeartbeatMs: opts.streamHeartbeatMs } : {}),
    ...(passcode !== undefined ? { webLoginPasscode: passcode } : {}),
    ...(opts.allowPasswordlessLoopbackLogin ? { allowPasswordlessLoopbackLogin: true } : {}),
    ...(opts.disableWebLogin ? { disableWebLogin: true } : {}),
    contextdTimeoutMs: 5_000,
  });
  const addr = await server.start();
  return {
    server,
    fake,
    url: addr.url,
    host: addr.host,
    port: addr.port,
    stateDir,
    ...(passcode !== undefined ? { passcode } : {}),
    async close() {
      await server.close();
      if (ownsDir) {
        setTimeout(() => {
          try {
            rmSync(stateDir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }, 0).unref?.();
      }
    },
  };
}

export interface FetchLikeResult {
  status: number;
  body: unknown;
  text: string;
  headers: Headers;
}

export async function apiFetch(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    cookie?: string;
  } = {},
): Promise<FetchLikeResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

/** Extract the `op_session` cookie value from a Set-Cookie header. */
export function sessionCookieFrom(res: FetchLikeResult): string {
  const setCookie = res.headers.getSetCookie?.() ?? [];
  for (const sc of setCookie) {
    const m = /^op_session=([^;]+)/.exec(sc);
    if (m) return `op_session=${m[1]}`;
  }
  const single = res.headers.get("set-cookie") ?? "";
  const m = /op_session=([^;]+)/.exec(single);
  if (m) return `op_session=${m[1]}`;
  throw new Error("no op_session cookie in response");
}

/**
 * Web login helper: returns cookie + csrf token. Sends the shared test
 * passcode unless a `pairing_code` is supplied.
 */
export async function webLogin(
  baseUrl: string,
  opts: { passcode?: string; pairingCode?: string } = {},
): Promise<{ cookie: string; csrf: string; expiresAtMs: number; scopes: string[] }> {
  const body = opts.pairingCode !== undefined ? { pairing_code: opts.pairingCode } : { passcode: opts.passcode ?? TEST_WEB_PASSCODE };
  const res = await apiFetch(baseUrl, "/api/v1/auth/web/login", { method: "POST", body });
  if (res.status !== 200) throw new Error(`web login failed: ${res.status} ${res.text}`);
  const parsed = res.body as { data: { csrf_token: string; expires_at_ms: number; scopes: string[] } };
  return { cookie: sessionCookieFrom(res), csrf: parsed.data.csrf_token, expiresAtMs: parsed.data.expires_at_ms, scopes: parsed.data.scopes };
}

/** Create an API key via a web session (action:policy) and return the plaintext. */
export async function createApiKeyViaWeb(
  baseUrl: string,
  cookie: string,
  csrf: string,
  name: string,
  scopes: string[],
): Promise<{ id: string; key: string }> {
  const res = await apiFetch(baseUrl, "/api/v1/auth/keys", {
    method: "POST",
    cookie,
    headers: { "X-CSRF-Token": csrf },
    body: { name, scopes },
  });
  if (res.status !== 200) throw new Error(`key create failed: ${res.status} ${res.text}`);
  const body = res.body as { data: { id: string; key: string } };
  return { id: body.data.id, key: body.data.key };
}

/** Create + exchange a pairing code -> mobile tokens. */
export async function pairMobile(
  baseUrl: string,
  cookie: string,
  csrf: string,
  scopes?: string[],
  deviceId?: string,
): Promise<{ access: string; refresh: string; deviceId: string; scopes: string[] }> {
  const created = await apiFetch(baseUrl, "/api/v1/auth/pair/create", {
    method: "POST",
    cookie,
    headers: { "X-CSRF-Token": csrf },
    body: scopes ? { scopes } : {},
  });
  if (created.status !== 200) throw new Error(`pair create failed: ${created.status} ${created.text}`);
  const code = (created.body as { data: { pairing_code: string } }).data.pairing_code;
  const exchanged = await apiFetch(baseUrl, "/api/v1/auth/pair/exchange", {
    method: "POST",
    body: { pairing_code: code, ...(deviceId ? { device_id: deviceId } : {}) },
  });
  if (exchanged.status !== 200) throw new Error(`pair exchange failed: ${exchanged.status} ${exchanged.text}`);
  const d = (exchanged.body as { data: { access_token: string; refresh_token: string; device_id: string; scopes: string[] } }).data;
  return { access: d.access_token, refresh: d.refresh_token, deviceId: d.device_id, scopes: d.scopes };
}

export interface SseClient {
  frames: Array<Record<string, unknown>>;
  lastEventId?: string;
  waitFor(predicate: (frames: Array<Record<string, unknown>>) => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/** Raw SSE client over node:http so tests control headers/cookies exactly. */
export async function openSse(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<SseClient & { status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const frames: Array<Record<string, unknown>> = [];
    let buf = "";
    let lastEventId: string | undefined;
    let status = 0;
    let errorText = "";
    let resolved = false;
    let rejectedSettled = false;
    const makeRejectedClient = (): SseClient & { status: number; text: string } => ({
      status,
      get text() {
        return errorText;
      },
      get lastEventId() {
        return lastEventId;
      },
      set lastEventId(v: string | undefined) {
        lastEventId = v;
      },
      frames,
      waitFor: async () => undefined,
      close: async () => undefined,
    });
    void createServer;
    import("node:http").then(({ request }) => {
      const r = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res: IncomingMessage) => {
        status = res.statusCode ?? 0;
        if (status !== 200) {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString()));
          res.on("end", () => {
            errorText = body;
            if (!rejectedSettled) {
              rejectedSettled = true;
              resolve(makeRejectedClient());
            }
          });
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let idx = buf.indexOf("\n\n");
          while (idx !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            idx = buf.indexOf("\n\n");
            let data = "";
            let id: string | undefined;
            for (const line of block.split("\n")) {
              if (line.startsWith("id:")) id = line.slice(3).trim();
              else if (line.startsWith("data:")) data += line.slice(5).trim();
            }
            if (id) lastEventId = id;
            if (data) {
              try {
                frames.push(JSON.parse(data) as Record<string, unknown>);
              } catch {
                /* ignore */
              }
            }
          }
        });
        const client: SseClient & { status: number; text: string } = {
          status,
          text: "",
          get lastEventId() {
            return lastEventId;
          },
          set lastEventId(v: string | undefined) {
            lastEventId = v;
          },
          frames,
          waitFor: async (predicate, timeoutMs = 5_000) => {
            const start = Date.now();
            while (!predicate(frames)) {
              if (Date.now() - start > timeoutMs) {
                throw new Error(`waitFor timed out; frames=${JSON.stringify(frames)}`);
              }
              await new Promise((r) => setTimeout(r, 5));
            }
          },
          close: async () => {
            r.destroy();
          },
        };
        if (!resolved) {
          resolved = true;
          resolve(client);
        }
      });
      r.on("error", (err) => {
        if (!resolved) {
          resolved = true;
          reject(err);
        }
      });
      r.end();
    });
  });
}

/**
 * Minimal raw WebSocket client over a TCP socket: performs the HTTP upgrade
 * handshake and exposes status + frame reader.
 */
export interface WsTestClient {
  status: number;
  messages: Array<Record<string, unknown>>;
  /** Underlying TCP socket (tests send raw/hostile frames through it). */
  rawSocket: import("node:net").Socket;
  /** Close code sent by the server in a Close frame (set once received). */
  lastCloseCode?: number;
  onCloseFrame(cb: (code: number) => void): void;
  onPong(cb: (payload: string) => void): void;
  waitFor(predicate: (messages: Array<Record<string, unknown>>) => boolean, timeoutMs?: number): Promise<void>;
  close(): void;
}

export async function openWs(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<WsTestClient> {
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  const key = Buffer.from("test-key-0123456789==").toString("base64");
  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
    "",
    "",
  ];
  socket.write(lines.join("\r\n"));
  let raw = Buffer.alloc(0);
  let handshakeDone = false;
  let status = 0;
  const messages: Array<Record<string, unknown>> = [];
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const w of [...waiters]) w();
  };
  const closeFrameCbs: Array<(code: number) => void> = [];
  const pongCbs: Array<(payload: string) => void> = [];
  let lastCloseCode: number | undefined;
  const client = {
    status: 0,
    messages,
    rawSocket: socket,
    get lastCloseCode() {
      return lastCloseCode;
    },
    onCloseFrame(cb: (code: number) => void) {
      if (lastCloseCode !== undefined) cb(lastCloseCode);
      else closeFrameCbs.push(cb);
    },
    onPong(cb: (payload: string) => void) {
      pongCbs.push(cb);
    },
    waitFor: async (predicate: (m: Array<Record<string, unknown>>) => boolean, timeoutMs = 5_000) => {
      const start = Date.now();
      while (!predicate(messages)) {
        if (Date.now() - start > timeoutMs) {
          throw new Error(`ws waitFor timed out; messages=${JSON.stringify(messages)}`);
        }
        await new Promise<void>((res) => {
          waiters.add(res);
          setTimeout(() => {
            waiters.delete(res);
            res();
          }, 20);
        });
      }
    },
    close: () => {
      try {
        // Send a masked close frame (1000) then tear the socket down.
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(1000, 0);
        const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
        const masked = Buffer.alloc(2);
        for (let i = 0; i < 2; i += 1) masked[i] = payload[i]! ^ mask[i]!;
        const frame = Buffer.concat([Buffer.from([0x88, 0x80 | 2]), mask, masked]);
        socket.write(frame);
      } catch {
        /* ignore */
      }
      socket.end();
      socket.destroy();
    },
  };
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws handshake timeout")), 5_000);
    socket.on("data", (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      if (!handshakeDone) {
        const idx = raw.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const head = raw.subarray(0, idx).toString("utf8");
        raw = raw.subarray(idx + 4);
        const m = /^HTTP\/1\.1 (\d+)/.exec(head);
        status = m ? Number(m[1]) : 0;
        handshakeDone = true;
        clearTimeout(timer);
        resolve();
        return;
      }
      // Parse server frames (unmasked).
      for (;;) {
        if (raw.length < 2) break;
        const b0 = raw[0]!;
        const b1 = raw[1]!;
        const opcode = b0 & 0x0f;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (raw.length < 4) break;
          len = raw.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (raw.length < 10) break;
          len = Number(raw.readBigUInt64BE(2));
          off = 10;
        }
        if (raw.length < off + len) break;
        const payload = raw.subarray(off, off + len);
        raw = raw.subarray(off + len);
        if (opcode === 0x1) {
          try {
            messages.push(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
            wake();
          } catch {
            /* ignore */
          }
        } else if (opcode === 0x8) {
          // Close frame: capture the 2-byte status code for framing tests.
          if (payload.length >= 2) {
            lastCloseCode = payload.readUInt16BE(0);
            for (const cb of closeFrameCbs.splice(0)) cb(lastCloseCode);
          }
          socket.end();
        } else if (opcode === 0xa) {
          for (const cb of pongCbs.splice(0)) cb(payload.toString("utf8"));
        }
      }
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  client.status = status;
  return client;
}
