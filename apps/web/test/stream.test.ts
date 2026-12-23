/**
 * Live multiplexed stream client tests:
 *  - builds `/api/v1/stream?topics=...&after_seq=<lastSeq>` URLs with NO token
 *    in the query string (auth is the HttpOnly cookie via credentials).
 *  - tracks lastSeq, reconnects with after_seq, and calls onResync on
 *    resync_required / onUnauthorized on a pre-open error.
 */
import { describe, expect, it, vi } from "vitest";

import { StreamClient, type EventSourceLike } from "../src/api/stream";

class FakeES implements EventSourceLike {
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  closed = false;
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: string): void {
    const ev = { data } as MessageEvent;
    for (const l of this.listeners.get(type) ?? []) l(ev);
    if (type === "message" && this.onmessage) this.onmessage(ev);
  }
  open(): void {
    this.onopen?.({} as Event);
  }
  error(): void {
    this.onerror?.({} as Event);
  }
}

function harness(opts: { reconnectDelayMs?: number } = {}) {
  const created: FakeES[] = [];
  const frames: unknown[] = [];
  const client = new StreamClient({
    createEventSource: (url) => {
      const es = new FakeES(url);
      created.push(es);
      return es;
    },
    onFrame: (f) => frames.push(f),
    reconnectDelayMs: opts.reconnectDelayMs ?? 5,
  });
  return { client, created, frames };
}

describe("StreamClient URL + credential hygiene", () => {
  it("subscribes to all five topics and resumes with after_seq=<lastSeq>", () => {
    const { client, created } = harness();
    client.start();
    expect(created.length).toBe(1);
    expect(created[0]!.url).toBe("/api/v1/stream?topics=context%2Canalysis%2Cagent%2Capproval%2Chealth");
    // Credentials never appear in the URL.
    expect(created[0]!.url).not.toMatch(/token|csrf|key=|auth=/i);

    created[0]!.open();
    expect(client.getStatus()).toBe("connected");

    created[0]!.emit("event", JSON.stringify({ type: "event", topic: "context", seq: 7, frame_id: "f1", timestamp_ms: 1 }));
    expect(client.getLastSeq()).toBe(7);
    expect(created[0]!.url).toBe("/api/v1/stream?topics=context%2Canalysis%2Cagent%2Capproval%2Chealth");
  });

  it("reconnects after a drop with after_seq=<lastSeq>", async () => {
    const { client, created } = harness({ reconnectDelayMs: 1 });
    client.start();
    created[0]!.open();
    created[0]!.emit("event", JSON.stringify({ type: "event", topic: "context", seq: 42, frame_id: "f1", timestamp_ms: 1 }));
    expect(client.getLastSeq()).toBe(42);

    // Simulate a network drop → client closes and schedules reconnect.
    created[0]!.error();
    expect(client.getStatus()).toBe("reconnecting");
    await new Promise((r) => setTimeout(r, 25));
    expect(created.length).toBe(2);
    expect(created[1]!.url).toBe("/api/v1/stream?topics=context%2Canalysis%2Cagent%2Capproval%2Chealth&after_seq=42");
    created[1]!.open();
    expect(client.getStatus()).toBe("connected");
  });

  it("calls onResync on resync_required and keeps advancing lastSeq", () => {
    const onResync = vi.fn();
    const created: FakeES[] = [];
    const client = new StreamClient({
      createEventSource: (url) => {
        const es = new FakeES(url);
        created.push(es);
        return es;
      },
      onResync,
    });
    client.start();
    created[0]!.open();
    created[0]!.emit("event", JSON.stringify({ type: "event", topic: "context", seq: 3, frame_id: "f1", timestamp_ms: 1 }));
    created[0]!.emit(
      "resync_required",
      JSON.stringify({ type: "resync_required", seq: 9, frame_id: "f2", timestamp_ms: 2, payload: { reason: "history_evicted" } }),
    );
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(client.getLastSeq()).toBe(9);
    // resync_required frames are not forwarded as normal events.
  });

  it("heartbeat frames do not call onFrame but keep the client alive", () => {
    const frames: unknown[] = [];
    const created: FakeES[] = [];
    const client = new StreamClient({
      createEventSource: (url) => {
        const es = new FakeES(url);
        created.push(es);
        return es;
      },
      onFrame: (f) => frames.push(f),
    });
    client.start();
    created[0]!.open();
    created[0]!.emit("heartbeat", JSON.stringify({ type: "heartbeat", frame_id: "hb1", timestamp_ms: 5 }));
    expect(frames.length).toBe(0);
    expect(client.getStatus()).toBe("connected");
  });

  it("calls onUnauthorized when the stream errors before ever opening", () => {
    const onUnauthorized = vi.fn();
    const created: FakeES[] = [];
    const client = new StreamClient({
      createEventSource: (url) => {
        const es = new FakeES(url);
        created.push(es);
        return es;
      },
      onUnauthorized,
      reconnectDelayMs: 1000,
    });
    client.start();
    created[0]!.error();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    client.stop();
    expect(client.getStatus()).toBe("closed");
  });

  it("stop() closes the EventSource and cancels reconnects", async () => {
    const { client, created } = harness({ reconnectDelayMs: 1 });
    client.start();
    created[0]!.open();
    client.stop();
    expect(created[0]!.closed).toBe(true);
    expect(client.getStatus()).toBe("closed");
    await new Promise((r) => setTimeout(r, 20));
    expect(created.length).toBe(1); // no reconnect after stop
  });
});
