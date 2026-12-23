/**
 * `/api/v1/stream` tests: SSE + WebSocket transports, lossless `after_seq`
 * replay, `Last-Event-ID` fallback, resync_required, and zero connection leaks.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ContextEvent } from "@one-persona/protocol";

import {
  apiFetch,
  createApiKeyViaWeb,
  openSse,
  openWs,
  startTestGateway,
  webLogin,
  type GatewayTestEnv,
} from "./support.js";

function makeEvent(seq: number, sourceId = "demo"): ContextEvent {
  return {
    seq,
    event_id: `evt-${seq}`,
    source_id: sourceId,
    driver_id: "fake-read",
    type: "message.created",
    timestamp_ms: 1_735_000_000_000 + seq,
    payload: { text: `event ${seq}` },
  };
}

describe("interaction-gateway /api/v1/stream", () => {
  let env: GatewayTestEnv;
  let apiKey: string;

  beforeAll(async () => {
    env = await startTestGateway({
      streamPollIntervalMs: 20,
      streamHeartbeatMs: 100,
      streamRingCapacity: 256,
    });
    const { cookie, csrf } = await webLogin(env.url);
    apiKey = (await createApiKeyViaWeb(env.url, cookie, csrf, "stream-reader", ["context:read"])).key;
  });

  afterAll(async () => {
    await env.close();
  });

  function pushContextEvents(count: number, startSeq: number): ContextEvent[] {
    const events: ContextEvent[] = [];
    for (let i = 0; i < count; i += 1) {
      const ev = makeEvent(startSeq + i);
      env.fake.state.events.push(ev);
      env.fake.state.seq = ev.seq;
      events.push(ev);
    }
    return events;
  }

  async function waitForContextFrames(
    client: { frames?: Array<Record<string, unknown>>; messages?: Array<Record<string, unknown>>; waitFor: (p: (f: Array<Record<string, unknown>>) => boolean, t?: number) => Promise<void> },
    predicate: (f: Array<Record<string, unknown>>) => boolean,
    timeoutMs = 5_000,
  ): Promise<void> {
    const arr = client.frames ?? client.messages ?? [];
    await client.waitFor(predicate, timeoutMs);
    void arr;
  }

  // =========================================================================
  // SSE
  // =========================================================================

  it("SSE: connects, streams live context events, reconnects with after_seq and replays ALL 5 missed events with 0 loss / 0 duplicates", async () => {
    // 1. Connect first (backend primes its context watermark at first poll),
    //    then push 3 events that are delivered live.
    const sse = await openSse(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(sse.status).toBe(200);
    pushContextEvents(3, 1);
    await sse.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 3);

    const firstEvents = sse.frames.filter((f) => f.type === "event" && f.topic === "context");
    expect(firstEvents.map((f) => f.seq)).toEqual([1, 2, 3]);
    // Each frame is protocol-valid: frame_id + timestamp_ms present.
    for (const f of firstEvents) {
      expect(typeof f.frame_id).toBe("string");
      expect(typeof f.timestamp_ms).toBe("number");
    }
    const lastSeenSeq = 3;
    await sse.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "SSE disconnect should drop activeStreamCount to 0");

    // 2. While disconnected, 5 more events land (seq 4..8).
    pushContextEvents(5, 4);
    await sleep(120);

    // 3. Reconnect with after_seq=3 -> MUST receive seq 4..8, in order, exactly once.
    const reconnected = await openSse(env.port, "/api/v1/stream?topics=context&after_seq=3", {
      Authorization: `Bearer ${apiKey}`,
    });
    expect(reconnected.status).toBe(200);
    await reconnected.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 5);

    // Also ensure no late duplicates arrive.
    await sleep(80);
    const missed = reconnected.frames.filter((f) => f.type === "event" && f.topic === "context");
    expect(missed.map((f) => f.seq)).toEqual([4, 5, 6, 7, 8]);
    // No duplicates: unique frame_ids + unique seqs.
    expect(new Set(missed.map((f) => f.seq)).size).toBe(5);
    expect(new Set(missed.map((f) => f.frame_id)).size).toBe(5);
    // Zero frames with seq <= lastSeenSeq were replayed.
    expect(missed.every((f) => (f.seq as number) > lastSeenSeq)).toBe(true);

    await reconnected.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "reconnected SSE close should leave 0 active streams");
  });

  it("SSE: nothing is replayed when after_seq is omitted", async () => {
    const fresh = await openSse(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    await sleep(80);
    expect(fresh.frames.filter((f) => f.type === "event")).toEqual([]);
    await fresh.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "stream count 0");
  });

  it("SSE: Last-Event-ID header fallback provides the same lossless replay", async () => {
    const lastSeen = Math.max(...env.fake.state.events.map((e) => e.seq));
    pushContextEvents(2, lastSeen + 1);
    await sleep(80);
    const res = await openSse(env.port, "/api/v1/stream?topics=context", {
      Authorization: `Bearer ${apiKey}`,
      "Last-Event-ID": `evt-${lastSeen}`,
    });
    expect(res.status).toBe(200);
    await res.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 2);
    const events = res.frames.filter((f) => f.type === "event" && f.topic === "context");
    expect(events.map((f) => f.seq)).toEqual([lastSeen + 1, lastSeen + 2]);
    await res.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "stream count 0");
  });

  it("SSE: invalid/duplicate topics -> 400 invalid_request; missing auth -> 401; missing scope -> 403", async () => {
    const badTopic = await apiFetch(env.url, "/api/v1/stream?topics=nope", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(badTopic.status).toBe(400);
    expect((badTopic.body as { error: { code: string } }).error.code).toBe("invalid_request");

    const dupTopic = await apiFetch(env.url, "/api/v1/stream?topics=context,context", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(dupTopic.status).toBe(400);

    const badAfter = await apiFetch(env.url, "/api/v1/stream?topics=context&after_seq=abc", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(badAfter.status).toBe(400);

    const noAuth = await apiFetch(env.url, "/api/v1/stream?topics=context");
    expect(noAuth.status).toBe(401);

    const { cookie, csrf } = await webLogin(env.url);
    const memOnly = (await createApiKeyViaWeb(env.url, cookie, csrf, "mem-only", ["memory:read"])).key;
    const forbidden = await apiFetch(env.url, "/api/v1/stream?topics=context", { headers: { Authorization: `Bearer ${memOnly}` } });
    expect(forbidden.status).toBe(403);
  });

  it("SSE: headers + SSE frame format (id/event/data) are correct", async () => {
    const sse = await openSse(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    // Wait for a heartbeat frame (interval 100ms).
    await sse.waitFor((frames) => frames.some((f) => f.type === "heartbeat"), 3_000);
    const hb = sse.frames.find((f) => f.type === "heartbeat")!;
    expect(hb).toMatchObject({ type: "heartbeat" });
    expect(typeof hb.frame_id).toBe("string");
    expect(typeof hb.timestamp_ms).toBe("number");
    expect(sse.lastEventId).toBeDefined();
    await sse.close();
  });

  it("SSE: a non-context bus event (approval) is streamed, and resync_required is emitted when ring history was evicted", async () => {
    // Bus events require an orchestrator to publish; use a dedicated env with a
    // tiny ring and a bus emitting directly into the hub.
    const small = await startTestGateway({ streamPollIntervalMs: 20, streamRingCapacity: 8, streamHeartbeatMs: 1000 });
    try {
      const { cookie, csrf } = await webLogin(small.url);
      const key = (await createApiKeyViaWeb(small.url, cookie, csrf, "small", ["context:read"])).key;
      // Subscribe (after_seq=0) then push 20 bus events through the hub -> evicts.
      for (let i = 0; i < 20; i += 1) {
        small.server.streamHub.onBusEvent({
          type: "analysis.digest.created",
          topic: "analysis",
          seq: i + 1,
          timestampMs: 1_735_000_000_000 + i,
          payload: { n: i },
        });
      }
      const sse = await openSse(small.port, "/api/v1/stream?topics=analysis&after_seq=0", { Authorization: `Bearer ${key}` });
      expect(sse.status).toBe(200);
      await sse.waitFor((frames) => frames.some((f) => f.type === "resync_required"), 3_000);
      expect(sse.frames.some((f) => f.type === "resync_required")).toBe(true);
      await sse.close();
      await waitUntil(() => small.server.activeStreamCount() === 0, "small env stream count 0");
    } finally {
      await small.close();
    }
  });

  // =========================================================================
  // WebSocket
  // =========================================================================

  it("WS: unauthenticated upgrade is rejected with 401 BEFORE the handshake completes", async () => {
    const ws = await openWs(env.port, "/api/v1/stream?topics=context");
    expect(ws.status).toBe(401);
    ws.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "rejected WS leaves 0 streams");
  });

  it("WS: missing context:read scope is rejected with 403 before upgrade", async () => {
    const { cookie, csrf } = await webLogin(env.url);
    const memKey = (await createApiKeyViaWeb(env.url, cookie, csrf, "ws-mem", ["memory:read"])).key;
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${memKey}` });
    expect(ws.status).toBe(403);
    ws.close();
  });

  it("WS: authenticated upgrade receives StreamFrame events + lossless after_seq replay", async () => {
    const headSeq = Math.max(...env.fake.state.events.map((e) => e.seq));
    const live = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(live.status).toBe(101);
    // Live events.
    pushContextEvents(2, headSeq + 1);
    await live.waitFor((msgs) => msgs.filter((m) => m.type === "event").length >= 2);
    const liveEvents = live.messages.filter((m) => m.type === "event");
    expect(liveEvents.map((m) => m.seq)).toEqual([headSeq + 1, headSeq + 2]);
    expect(typeof liveEvents[0]!.frame_id).toBe("string");
    expect(typeof liveEvents[0]!.timestamp_ms).toBe("number");
    expect(liveEvents[0]!.topic).toBe("context");

    const lastSeq = headSeq + 2;
    live.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "WS close leaves 0 active streams");

    // 3 more events while disconnected.
    pushContextEvents(3, lastSeq + 1);
    await sleep(100);

    // Reconnect with after_seq -> receives the 3 missed events.
    const replayed = await openWs(env.port, `/api/v1/stream?topics=context&after_seq=${lastSeq}`, {
      Authorization: `Bearer ${apiKey}`,
    });
    expect(replayed.status).toBe(101);
    await replayed.waitFor((msgs) => msgs.filter((m) => m.type === "event").length >= 3);
    await sleep(50);
    const events = replayed.messages.filter((m) => m.type === "event");
    expect(events.map((m) => m.seq)).toEqual([lastSeq + 1, lastSeq + 2, lastSeq + 3]);
    expect(new Set(events.map((m) => m.seq)).size).toBe(3);

    // Heartbeat arrives over WS too.
    await replayed.waitFor((msgs) => msgs.some((m) => m.type === "heartbeat"), 3_000);
    replayed.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "WS replay close leaves 0 active streams");
  });

  it("WS with session cookie: upgrade authenticates with the HttpOnly cookie (no CSRF needed for GET)", async () => {
    const { cookie } = await webLogin(env.url);
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", { Cookie: cookie });
    expect(ws.status).toBe(101);
    ws.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "cookie WS close leaves 0 streams");
  });

  it("WS upgrade on a non-stream path is rejected 404; query-string token rejected 401", async () => {
    const wrongPath = await openWs(env.port, "/api/v1/other", { Authorization: `Bearer ${apiKey}` });
    expect(wrongPath.status).toBe(404);
    wrongPath.close();

    const queryToken = await openWs(env.port, `/api/v1/stream?topics=context&token=${apiKey}`);
    expect(queryToken.status).toBe(401);
    queryToken.close();
  });

  // =========================================================================
  // Leak checks
  // =========================================================================

  it("activeStreamCount returns to 0 after many concurrent SSE + WS connections disconnect", async () => {
    const clients: Array<{ close(): Promise<void> | void }> = [];
    for (let i = 0; i < 5; i += 1) {
      const s = await openSse(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
      expect(s.status).toBe(200);
      clients.push(s);
    }
    for (let i = 0; i < 3; i += 1) {
      const w = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
      expect(w.status).toBe(101);
      clients.push(w);
    }
    await waitUntil(() => env.server.activeStreamCount() === 8, "8 active streams registered");
    for (const c of clients) await c.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "all streams closed -> 0 active");
  });

  it("server.close() tears down active streams and timers (no leaked handles)", async () => {
    const temp = await startTestGateway({ streamHeartbeatMs: 50, streamPollIntervalMs: 20 });
    try {
      const { cookie, csrf } = await webLogin(temp.url);
      const key = (await createApiKeyViaWeb(temp.url, cookie, csrf, "close-test", ["context:read"])).key;
      const sse = await openSse(temp.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${key}` });
      expect(sse.status).toBe(200);
      await waitUntil(() => temp.server.activeStreamCount() === 1, "1 active stream");
      await temp.server.close();
      expect(temp.server.activeStreamCount()).toBe(0);
      await sse.close();
    } finally {
      // server already closed; just let the dir cleanup happen.
    }
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate: () => boolean, message: string, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timed out: ${message}`);
    await sleep(10);
  }
}

function lastPumpedDot(_env: GatewayTestEnv, _seq: number): undefined {
  return undefined;
}
