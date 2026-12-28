/**
 * Unix Domain Socket client for `op-contextd`.
 *
 * Speaks NDJSON JSON-RPC 2.0 over a Unix socket with request-id multiplexing,
 * per-request timeouts, and Zod validation of every response using the
 * `@one-persona/protocol` schemas (the TS SSOT).
 */
import { connect, type Socket } from "node:net";

import {
  ActionResultSchema,
  ActionSpecSchema,
  ApprovalRecordSchema,
  ContextItemSchema,
  ContextEventSchema,
  JsonRpcResponseSchema,
  PluginHealthSchema,
  ReadActorsSearchResponseSchema,
  ReadConversationsListResponseSchema,
  ReadItemsQueryResponseSchema,
  ReadMediaFetchResponseSchema,
  ReadMessagesGetResponseSchema,
  ReadMessagesListResponseSchema,
  type ActionResult,
  type ActionSpec,
  type ActorRef,
  type ApprovalRecord,
  type ApprovalState,
  type ContextEvent,
  type ContextItem,
  type Conversation,
  type JsonRpcId,
  type Message,
  type Page,
  type ReadMediaFetchResponse,
} from "./protocol-types.js";

export interface ContextdClientOptions {
  /** Unix domain socket path of `op-contextd`. */
  socketPath: string;
  /** Per-request timeout in milliseconds (default 10s). */
  requestTimeoutMs?: number;
  /** Connection timeout in milliseconds (default 5s). */
  connectTimeoutMs?: number;
}

/** Error thrown when the gateway returns a JSON-RPC error response. */
export class ContextdRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ContextdRpcError";
    this.code = code;
    this.data = data;
  }
}

/** P0-4: max NDJSON frame size accepted from the gateway socket (bytes). */
export const MAX_CLIENT_FRAME_BYTES = 4 * 1024 * 1024;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

// Re-exported aliases to keep the public client surface readable.
// Conversation is re-exported from @one-persona/protocol via protocol-types.

export class ContextdClient {
  private readonly socketPath: string;
  private readonly requestTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private socket: Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private connecting: Socket | null = null;
  private connectPromise: Promise<void> | null = null;

  constructor(options: ContextdClientOptions) {
    this.socketPath = options.socketPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  }

  /** Connect (idempotent). */
  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connectPromise) return this.connectPromise;
    const socket = connect(this.socketPath);
    this.connecting = socket;
    const attempt = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy(new Error(`connect timeout after ${this.connectTimeoutMs}ms to ${this.socketPath}`));
      }, this.connectTimeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        if (this.connecting !== socket) return socket.destroy();
        this.socket = socket;
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          if (this.socket === socket) this.onData(chunk);
        });
        resolve();
      });
      const disconnected = (err: Error) => {
        clearTimeout(timer);
        reject(err);
        if (this.socket === socket) this.onClose(err);
      };
      socket.on("error", disconnected);
      socket.once("close", () => disconnected(new Error("connection closed")));
    });
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      // A failed attempt must not poison every later request during a daemon restart.
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
        this.connecting = null;
      }
    }
  }

  close(): void {
    this.connecting?.destroy();
    this.connecting = null;
    this.connectPromise = null;
    this.onClose(new Error("client closed"));
  }

  private onClose(err: Error): void {
    this.socket?.destroy();
    this.socket = null;
    this.buffer = "";
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      idx = this.buffer.indexOf("\n");
      if (Buffer.byteLength(line, "utf8") > MAX_CLIENT_FRAME_BYTES) {
        // P0-4: oversized frame -> reject cleanly instead of growing memory.
        this.onOversizedFrame();
        return;
      }
      if (!line) continue;
      this.onLine(line);
    }
    // A partial frame without a newline that already exceeds the limit is a
    // protocol violation; drop it and fail the connection.
    if (Buffer.byteLength(this.buffer, "utf8") > MAX_CLIENT_FRAME_BYTES) {
      this.onOversizedFrame();
    }
  }

  private onOversizedFrame(): void {
    this.buffer = "";
    const err = new Error(`NDJSON frame exceeds max size of ${MAX_CLIENT_FRAME_BYTES} bytes`);
    this.onClose(err);
    this.socket?.destroy();
    this.socket = null;
    this.connectPromise = null;
  }

  private onLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = JsonRpcResponseSchema.safeParse(raw);
    if (!parsed.success) return;
    const response = parsed.data;
    const numericId = typeof response.id === "number" ? response.id : Number(response.id);
    const pending = this.pending.get(numericId);
    if (!pending) return;
    this.pending.delete(numericId);
    clearTimeout(pending.timer);
    if ("error" in response && response.error) {
      pending.reject(
        new ContextdRpcError(response.error.code, response.error.message, response.error.data),
      );
    } else {
      pending.resolve((response as { result?: unknown }).result);
    }
  }

  /** Low-level JSON-RPC call. */
  async call(method: string, params: unknown = {}): Promise<unknown> {
    await this.connect();
    if (!this.socket) throw new Error("not connected");
    const id = this.nextId++;
    const frame = { jsonrpc: "2.0", id: id as JsonRpcId, method, params };
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${method} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(`${JSON.stringify(frame)}\n`);
    });
  }

  // -------------------------------------------------------------------------
  // Typed gateway methods
  // -------------------------------------------------------------------------

  async gatewayHealth(): Promise<{
    status: string;
    server_ts_ms: number;
    last_seq: number;
    sources: number;
    plugins: number;
  }> {
    const result = await this.call("gateway.health");
    return result as { status: string; server_ts_ms: number; last_seq: number; sources: number; plugins: number };
  }

  async listSources(): Promise<{ items: Array<Record<string, unknown>> }> {
    return (await this.call("gateway.sources.list")) as { items: Array<Record<string, unknown>> };
  }

  async listPlugins(): Promise<{ items: Array<{ manifest: Record<string, unknown>; running: boolean; health: unknown }> }> {
    return (await this.call("gateway.plugins.list")) as {
      items: Array<{ manifest: Record<string, unknown>; running: boolean; health: unknown }>;
    };
  }

  async listConversations(params: {
    source_id?: string;
    query?: string;
    kind?: string;
    cursor?: string | null;
    limit?: number;
  } = {}): Promise<Page<Conversation>> {
    const result = await this.call("read.conversations.list", params);
    return ReadConversationsListResponseSchema.parse(result) as Page<Conversation>;
  }

  async listMessages(params: {
    source_id?: string;
    conversation_id: string;
    before_cursor?: string | null;
    after_cursor?: string | null;
    limit?: number;
  }): Promise<Page<Message>> {
    const result = await this.call("read.messages.list", params);
    return ReadMessagesListResponseSchema.parse(result) as Page<Message>;
  }

  async getMessage(params: {
    source_id?: string;
    conversation_id: string;
    message_id: string;
  }): Promise<{ message: Message }> {
    return ReadMessagesGetResponseSchema.parse(await this.call("read.messages.get", params)) as {
      message: Message;
    };
  }

  async searchActors(params: { source_id?: string; query: string; limit?: number }): Promise<{ items: ActorRef[] }> {
    return ReadActorsSearchResponseSchema.parse(await this.call("read.actors.search", params)) as {
      items: ActorRef[];
    };
  }

  /**
   * `read.media.fetch` — fetch cached image/sticker bytes or an emoji sprite
   * crop for a media URN. Accepts `media_urn` (the canonical `op://<source>/media/...`
   * reference returned in `Message.attachments[]`) or the legacy `media_ref` alias.
   */
  async fetchMedia(params: {
    source_id?: string;
    media_urn?: string;
    media_ref?: string;
    max_bytes?: number;
  }): Promise<ReadMediaFetchResponse> {
    const ref = params.media_urn ?? params.media_ref;
    if (!ref) throw new Error("fetchMedia requires media_urn or media_ref");
    const wire: Record<string, unknown> = { media_ref: ref };
    if (params.source_id) wire.source_id = params.source_id;
    if (params.max_bytes !== undefined) wire.max_bytes = params.max_bytes;
    const parsed = ReadMediaFetchResponseSchema.parse(await this.call("read.media.fetch", wire));
    return parsed as ReadMediaFetchResponse;
  }

  async queryItems(params: {
    source_id?: string;
    query?: string;
    kinds?: string[];
    since_ms?: number;
    cursor?: string | null;
    limit?: number;
  } = {}): Promise<Page<ContextItem>> {
    const result = await this.call("read.items.query", params);
    return ReadItemsQueryResponseSchema.parse(result) as Page<ContextItem>;
  }

  /** `read.events.pull` — returns events with `seq > after_seq`. */
  async pullEvents(params: { since_ms?: number; until_ms?: number; after_cursor?: string | null; limit?: number } = {}): Promise<ContextEvent[]> {
    const result = await this.call("read.events.pull", params);
    const parsed = ContextEventSchema.array().parse(result);
    return parsed;
  }

  async upsertMemory(item: ContextItem): Promise<{ urn: string; stored: boolean }> {
    const result = await this.call("memory.upsert", { item: ContextItemSchema.parse(item) });
    return result as { urn: string; stored: boolean };
  }

  async queryMemory(params: {
    newest?: boolean; until_ms?: number; parent_urn?: string;
    query?: string;
    kinds?: string[];
    since_ms?: number;
    cursor?: string | null;
    limit?: number;
  } = {}): Promise<Page<ContextItem>> {
    const result = await this.call("memory.query", params);
    return ReadItemsQueryResponseSchema.parse(result) as Page<ContextItem>;
  }

  async listActions(params: { source_id?: string } = {}): Promise<{ items: Array<{ source_id: string; actions: ActionSpec[] }> }> {
    const result = await this.call("actions.list", params);
    const obj = result as { items?: unknown[] };
    if (!obj || !Array.isArray(obj.items)) {
      throw new Error("actions.list returned a malformed payload");
    }
    return {
      items: obj.items.map((entry) => {
        const record = entry as { source_id?: unknown; actions?: unknown };
        if (typeof record.source_id !== "string" || !Array.isArray(record.actions)) {
          throw new Error("actions.list item must have source_id and actions[]");
        }
        return {
          source_id: record.source_id,
          actions: record.actions.map((spec) => ActionSpecSchema.parse(spec)),
        };
      }),
    };
  }

  async requestAction(params: {
    source_id: string;
    action: string;
    args?: Record<string, unknown>;
    idempotency_key: string;
    requested_by?: string;
    approval_id?: string;
  }): Promise<ActionResult> {
    const result = await this.call("actions.request", params);
    return ActionResultSchema.parse(result);
  }

  async approveAction(params: { approval_id: string; actor?: string }): Promise<ActionResult> {
    const result = await this.call("actions.approve", params);
    return ActionResultSchema.parse(result);
  }

  async rejectAction(params: { approval_id: string; actor?: string }): Promise<ActionResult> {
    const result = await this.call("actions.reject", params);
    return ActionResultSchema.parse(result);
  }

  async listApprovals(params: { state?: ApprovalState } = {}): Promise<{ items: ApprovalRecord[] }> {
    const result = await this.call("actions.approvals.list", params);
    const obj = result as { items: unknown[] };
    return { items: obj.items.map((item) => ApprovalRecordSchema.parse(item)) };
  }

  async verifyReceipt(params: { approval_id: string; verified: boolean; actor?: string }): Promise<ActionResult> {
    const result = await this.call("actions.receipt.verify", params);
    return ActionResultSchema.parse(result);
  }

  /** Parse helper exposed for tests (validates a PluginHealth payload). */
  static parseHealth(value: unknown): ReturnType<typeof PluginHealthSchema.parse> {
    return PluginHealthSchema.parse(value);
  }
}
