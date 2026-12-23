/**
 * Multiplexed `/api/v1/stream` hub: lossless `after_seq` replay + fan-out over
 * both SSE and WebSocket transports with zero connection leaks.
 *
 * Sequence model
 * --------------
 * Two disjoint sequence spaces are merged into ONE strictly increasing stream
 * seq (`streamSeq`):
 *
 *   - `context` events come from `op-contextd`'s persisted, globally monotonic
 *     `seq` (1..N). They keep their native `seq` in the stream so a client can
 *     resume with `?after_seq=<last context seq>` (or `Last-Event-ID`) and get
 *     every missed context event from the durable log.
 *   - Orchestration bus events (`analysis`, `agent`, `approval`, `health`) are
 *     ephemeral; each is allocated `streamSeq = ++streamSeq` which is always
 *     strictly greater than every seq already handed out (context or bus).
 *
 * Every frame is recorded in a bounded in-memory ring buffer (`ringCapacity`).
 * When a client reconnects with `after_seq`, all ring entries with
 * `seq > after_seq` are replayed in order. Context entries are re-derivable
 * from `op-contextd` while bus entries are only in the ring: if any requested
 * bus event has already been evicted from the ring we emit `resync_required`
 * before replaying so the client knows to do a full state resync.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { Socket } from "node:net";
import { randomBytes } from "node:crypto";

import {
  StreamFrameSchema,
  type StreamFrame,
  type StreamSubscription,
  type StreamTopic,
} from "@one-persona/protocol";

import type { OrchestrationEvent, OrchestrationEventBus } from "@one-persona/orchestration";

export interface BufferedFrame {
  seq: number;
  topic: StreamTopic;
  frame: StreamFrame;
}

export interface StreamHubOptions {
  /** Max frames retained for after_seq replay (default 1024). */
  ringCapacity?: number;
  /** Heartbeat interval ms (default 15_000). */
  heartbeatIntervalMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

export interface StreamClient {
  id: string;
  transport: "sse" | "ws";
  topics: Set<StreamTopic>;
  afterSeq?: number;
  closed: boolean;
  closedAtMs: number;
  send(frame: StreamFrame): void;
  close(reason: string): void;
  timer: NodeJS.Timeout | null;
  res: ServerResponse | null;
  socket: Socket | null;
  /** WS send function set by the WS transport. */
  wsSend: ((data: string) => void) | null;
  wsClose: ((code: number, reason: string) => void) | null;
}

interface QueuedBusFrame {
  frame: StreamFrame;
  seq: number;
  topic: StreamTopic;
}

const DEFAULT_RING = 1024;
const DEFAULT_HEARTBEAT_MS = 15_000;

export function makeFrame(input: {
  type: StreamFrame["type"];
  topic?: StreamTopic;
  seq?: number;
  payload?: Record<string, unknown>;
  error?: StreamFrame["error"];
  now?: () => number;
}): StreamFrame {
  const frame: StreamFrame = {
    type: input.type,
    frame_id: `frm_${randomBytes(8).toString("hex")}`,
    timestamp_ms: (input.now ?? Date.now)(),
    ...(input.topic ? { topic: input.topic } : {}),
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    ...(input.payload !== undefined ? { payload: input.payload } : {}),
    ...(input.error ? { error: input.error } : {}),
  };
  return StreamFrameSchema.parse(frame);
}

export class StreamHub {
  private readonly ring: BufferedFrame[] = [];
  private readonly ringCapacity: number;
  private readonly heartbeatIntervalMs: number;
  private readonly now: () => number;
  private readonly clients = new Map<string, StreamClient>();
  private streamSeq = 0;
  /** Context watermark; -1 so a first event at seq 1 is not treated as a duplicate. */
  private lastContextSeq = -1;
  private evictedBusMaxSeq = 0;
  private closed = false;
  private unsubscribeBus: (() => void) | null = null;

  constructor(options: StreamHubOptions = {}) {
    this.ringCapacity = Math.max(8, options.ringCapacity ?? DEFAULT_RING);
    this.heartbeatIntervalMs = Math.max(50, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS);
    this.now = options.now ?? (() => Date.now());
  }

  /** Subscribe to the orchestration bus and map its events onto stream topics. */
  attachBus(bus: OrchestrationEventBus): void {
    if (this.unsubscribeBus) this.unsubscribeBus();
    this.unsubscribeBus = bus.onAny((event) => this.onBusEvent(event));
  }

  detachBus(): void {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
  }

  onBusEvent(event: OrchestrationEvent): void {
    const topic = mapBusTopic(event.topic);
    if (!topic) return;
    // Allocate a new stream-level seq strictly above everything issued so far.
    const seq = ++this.streamSeq;
    const frame = makeFrame({
      type: "event",
      topic,
      seq,
      payload: { event_type: event.type, data: event.payload, bus_seq: event.seq, timestamp_ms: event.timestampMs },
      now: () => event.timestampMs,
    });
    this.publish({ seq, topic, frame });
  }

  /**
   * Publish a context event pulled from `op-contextd` (`seq` is the durable
   * gateway seq). The context event's native seq is used directly; streamSeq
   * advances past it so later bus events cannot collide.
   */
  publishContextEvent(event: {
    seq: number;
    event_id: string;
    source_id: string;
    driver_id: string;
    type: string;
    timestamp_ms: number;
    payload: Record<string, unknown>;
  }): void {
    if (event.seq <= this.lastContextSeq) return; // duplicate
    this.lastContextSeq = event.seq;
    if (event.seq > this.streamSeq) this.streamSeq = event.seq;
    const frame = makeFrame({
      type: "event",
      topic: "context",
      seq: event.seq,
      payload: {
        event_id: event.event_id,
        source_id: event.source_id,
        driver_id: event.driver_id,
        event_type: event.type,
        timestamp_ms: event.timestamp_ms,
        payload: event.payload,
      },
      now: () => event.timestamp_ms,
    });
    this.publish({ seq: event.seq, topic: "context", frame });
  }

  private publish(entry: BufferedFrame): void {
    this.ring.push(entry);
    while (this.ring.length > this.ringCapacity) {
      const evicted = this.ring.shift()!;
      if (evicted.topic !== "context" && evicted.seq > this.evictedBusMaxSeq) {
        this.evictedBusMaxSeq = evicted.seq;
      }
    }
    for (const client of this.clients.values()) {
      if (client.closed) continue;
      if (!client.topics.has(entry.topic)) continue;
      client.send(entry.frame);
    }
  }

  /** Register an SSE client. `after_seq` triggers ring replay. */
  addSseClient(
    req: IncomingMessage,
    res: ServerResponse,
    subscription: StreamSubscription,
    afterSeq: number | undefined,
  ): StreamClient {
    if (this.closed) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "internal_error", message: "server closing" } }));
      throw new Error("stream hub closed");
    }
    const client = this.makeClient("sse", subscription, afterSeq);
    client.res = res;
    client.send = (frame) => {
      if (client.closed || res.writableEnded) return;
      try {
        res.write(`id: ${frame.frame_id}\nevent: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
      } catch {
        client.close("write failed");
      }
    };
    client.close = (reason) => this.closeClient(client, reason);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    });
    res.flushHeaders?.();
    // Retry hint for EventSource reconnects.
    res.write(": connected\n\n");
    this.registerClient(client);
    this.replay(client, subscription, afterSeq);
    // Attach cleanup listeners.
    const cleanup = (): void => {
      client.close("client disconnected");
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
    return client;
  }

  /** Register an already-upgraded WebSocket client. */
  addWsClient(
    socket: Socket,
    subscription: StreamSubscription,
    afterSeq: number | undefined,
    ws: { send(data: string): void; close(code?: number, reason?: string): void },
  ): StreamClient {
    const client = this.makeClient("ws", subscription, afterSeq);
    client.socket = socket;
    client.wsSend = (data) => ws.send(data);
    client.wsClose = (code, reason) => ws.close(code, reason);
    client.send = (frame) => {
      if (client.closed) return;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        client.close("ws send failed");
      }
    };
    client.close = (reason) => this.closeClient(client, reason);
    this.registerClient(client);
    this.replay(client, subscription, afterSeq);
    socket.on("close", () => client.close("socket closed"));
    socket.on("end", () => client.close("socket ended"));
    socket.on("error", () => client.close("socket error"));
    return client;
  }

  private makeClient(transport: "sse" | "ws", subscription: StreamSubscription, afterSeq: number | undefined): StreamClient {
    const client: StreamClient = {
      id: `stc_${randomBytes(6).toString("hex")}`,
      transport,
      topics: new Set(subscription.topics),
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      closed: false,
      closedAtMs: 0,
      send: () => undefined,
      close: () => undefined,
      timer: null,
      res: null,
      socket: null,
      wsSend: null,
      wsClose: null,
    };
    return client;
  }

  private registerClient(client: StreamClient): void {
    this.clients.set(client.id, client);
    client.timer = setInterval(() => {
      if (client.closed) return;
      const hb = makeFrame({ type: "heartbeat", now: this.now });
      client.send(hb);
    }, this.heartbeatIntervalMs);
    client.timer.unref?.();
  }

  /** Replay ring entries with `seq > afterSeq` (lossless, ordered, no dups). */
  private replay(client: StreamClient, subscription: StreamSubscription, afterSeq: number | undefined): void {
    if (afterSeq === undefined) return;
    const requested = new Set(subscription.topics);
    // Detect whether a requested non-context bus event was evicted from the ring.
    if (requested.size > 0) {
      let needsResync = false;
      for (const topic of requested) {
        if (topic === "context") continue;
        if (afterSeq < this.evictedBusMaxSeq) {
          needsResync = true;
          break;
        }
      }
      if (needsResync) {
        client.send(
          makeFrame({
            type: "resync_required",
            payload: { after_seq: afterSeq, reason: "history_evicted" },
            now: this.now,
          }),
        );
      }
    }
    for (const entry of this.ring) {
      if (entry.seq <= afterSeq) continue;
      if (!requested.has(entry.topic)) continue;
      client.send(entry.frame);
    }
    client.afterSeq = afterSeq;
  }

  private closeClient(client: StreamClient, _reason: string): void {
    if (client.closed) return;
    client.closed = true;
    client.closedAtMs = Date.now();
    if (client.timer) {
      clearInterval(client.timer);
      client.timer = null;
    }
    this.clients.delete(client.id);
    if (client.res && !client.res.writableEnded) {
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    if (client.wsClose) {
      try {
        client.wsClose(1000, "closed");
      } catch {
        /* ignore */
      }
    }
    if (client.socket && !client.socket.destroyed && client.transport === "ws") {
      try {
        client.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    client.res = null;
    client.wsSend = null;
  }

  /** Number of currently active stream connections (leak verification). */
  activeStreamCount(): number {
    let n = 0;
    for (const c of this.clients.values()) {
      if (!c.closed) n += 1;
    }
    return n;
  }

  /** Tear down all connections + timers (server.close()). */
  closeAll(reason = "server closing"): void {
    this.closed = true;
    this.detachBus();
    for (const client of [...this.clients.values()]) {
      if (client.transport === "sse") {
        // Send a final error frame before closing so clients know to reconnect.
        client.send(
          makeFrame({
            type: "error",
            error: { code: "internal_error", message: reason },
            now: this.now,
          }),
        );
      }
      this.closeClient(client, reason);
    }
    this.clients.clear();
    this.ring.length = 0;
  }

  /** Whether the hub is closed (used by tests to assert teardown). */
  isClosed(): boolean {
    return this.closed;
  }
}

function mapBusTopic(topic: OrchestrationEvent["topic"]): StreamTopic | null {
  switch (topic) {
    case "analysis":
    case "agent":
    case "approval":
    case "context":
    case "health":
      return topic;
    default:
      // scheduler / webhook are mapped to their nearest stream channel.
      if (topic === "scheduler" || topic === "webhook") return "analysis";
      return null;
  }
}

/**
 * Parse `after_seq` from the query string or the `Last-Event-ID` header.
 * Returns undefined when neither is present; throws on invalid input.
 */
export function resolveAfterSeq(query: URLSearchParams, req: IncomingMessage): number | undefined {
  const raw = query.get("after_seq");
  if (raw !== null && raw.trim() !== "") {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      throw new TypeError("after_seq must be a non-negative integer");
    }
    return n;
  }
  const header = req.headers["last-event-id"];
  const value = Array.isArray(header) ? header[0] : header;
  if (value && value.trim() !== "") {
    const m = /(\d+)\s*$/.exec(value.trim());
    if (m) return Number.parseInt(m[1]!, 10);
  }
  return undefined;
}
