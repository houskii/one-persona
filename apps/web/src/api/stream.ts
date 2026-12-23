/**
 * Live multiplexed stream client for `GET /api/v1/stream`.
 *
 * - Uses `EventSource` with `withCredentials: true` so the `HttpOnly` session
 *   cookie authenticates the stream. NEVER passes a token in the URL.
 * - Tracks `lastSeq` from incoming `StreamFrame.seq` and reconnects with
 *   `after_seq=<lastSeq>` after a drop (lossless replay on the server side).
 * - Handles `resync_required` by invoking the caller's `onResync` hook.
 */
import type { StreamFrame } from "./types";

export type StreamStatus = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface StreamHandlers {
  onFrame?: (frame: StreamFrame) => void;
  /** Called when the stream is connected (first open or reopen). */
  onConnected?: () => void;
  /** Called when the connection drops and will retry. */
  onDisconnected?: () => void;
  /** Called when the server asks for a full resync (history evicted). */
  onResync?: () => void;
  /** Called on status transitions. */
  onStatus?: (status: StreamStatus) => void;
  /** Called on a fatal auth failure (e.g. EventSource error before ever opening). */
  onUnauthorized?: () => void;
}

export interface StreamClientOptions extends StreamHandlers {
  topics?: string[];
  /** Injectable EventSource for tests. Defaults to globalThis.EventSource. */
  createEventSource?: (url: string) => EventSourceLike;
  /** Reconnect delay (ms) after a drop. Defaults to 1500. */
  reconnectDelayMs?: number;
}

/** Minimal structural EventSource surface used by the client. */
export interface EventSourceLike {
  close(): void;
  onopen: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void;
}

export const STREAM_TOPICS = ["context", "analysis", "agent", "approval", "health"] as const;

export class StreamClient {
  private es: EventSourceLike | null = null;
  private readonly topics: string[];
  private readonly createES: (url: string) => EventSourceLike;
  private readonly reconnectDelayMs: number;
  private handlers: StreamHandlers;
  private lastSeq: number | undefined;
  private status: StreamStatus = "idle";
  private everOpened = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;

  constructor(opts: StreamClientOptions = {}) {
    this.topics = opts.topics ?? [...STREAM_TOPICS];
    this.createES =
      opts.createEventSource ??
      ((url) => {
        const Ctor = (globalThis as { EventSource?: new (u: string, init?: EventSourceInit) => EventSourceLike }).EventSource;
        if (!Ctor) throw new Error("EventSource is not available in this environment");
        return new Ctor(url, { withCredentials: true }) as unknown as EventSourceLike;
      });
    this.reconnectDelayMs = opts.reconnectDelayMs ?? 1500;
    this.handlers = opts;
  }

  getStatus(): StreamStatus {
    return this.status;
  }

  getLastSeq(): number | undefined {
    return this.lastSeq;
  }

  /** Build the stream URL (topics + optional after_seq). Never includes credentials. */
  buildUrl(): string {
    const sp = new URLSearchParams();
    sp.set("topics", this.topics.join(","));
    if (this.lastSeq !== undefined) sp.set("after_seq", String(this.lastSeq));
    return `/api/v1/stream?${sp.toString()}`;
  }

  start(): void {
    this.closedByUser = false;
    this.connect();
  }

  setHandlers(handlers: StreamHandlers): void {
    this.handlers = handlers;
  }

  stop(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.es) {
      try {
        this.es.close();
      } catch {
        /* ignore */
      }
      this.es = null;
    }
    this.setStatus("closed");
  }

  private setStatus(next: StreamStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.handlers.onStatus?.(next);
  }

  private connect(): void {
    if (this.closedByUser) return;
    if (this.es) {
      try {
        this.es.close();
      } catch {
        /* ignore */
      }
      this.es = null;
    }
    this.setStatus(this.everOpened ? "reconnecting" : "connecting");
    let es: EventSourceLike;
    try {
      es = this.createES(this.buildUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.es = es;
    es.onopen = () => {
      if (this.es !== es) return;
      this.everOpened = true;
      this.setStatus("connected");
      this.handlers.onConnected?.();
    };
    es.onerror = () => {
      if (this.es !== es) return;
      this.handlers.onDisconnected?.();
      // If the server refused auth before the stream ever opened (401), the
      // EventSource will not recover; surface it once and let a fresh login retry.
      if (!this.everOpened) this.handlers.onUnauthorized?.();
      this.setStatus("reconnecting");
      this.scheduleReconnect();
    };
    const onFrameEvent = (ev: MessageEvent): void => {
      if (this.es !== es) return;
      const data = typeof ev.data === "string" ? ev.data : "";
      if (!data) return;
      let frame: StreamFrame;
      try {
        frame = JSON.parse(data) as StreamFrame;
      } catch {
        return;
      }
      this.handleFrame(frame);
    };
    for (const type of ["event", "heartbeat", "error", "resync_required"]) {
      es.addEventListener(type, onFrameEvent);
    }
    es.onmessage = onFrameEvent;
  }

  private handleFrame(frame: StreamFrame): void {
    if (typeof frame.seq === "number" && Number.isFinite(frame.seq)) {
      this.lastSeq = frame.seq;
    }
    if (frame.type === "resync_required") {
      this.handlers.onResync?.();
      this.handlers.onFrame?.(frame);
      return;
    }
    if (frame.type === "heartbeat") {
      // Heartbeats prove liveness; nothing else to do.
      return;
    }
    this.handlers.onFrame?.(frame);
  }

  private scheduleReconnect(): void {
    if (this.closedByUser) return;
    if (this.reconnectTimer) return;
    if (this.es) {
      try {
        this.es.close();
      } catch {
        /* ignore */
      }
      this.es = null;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.reconnectDelayMs);
  }
}
