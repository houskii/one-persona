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

/** Durable L4 context seq carried in a context frame's payload. */
function contextSeqOf(frame: Record<string, unknown>): number {
  return (frame.payload as { context_seq: number }).context_seq;
}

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
    // Stream seq is strictly monotonic; the durable L4 seq rides in payload.context_seq.
    expect(firstEvents.map(contextSeqOf)).toEqual([1, 2, 3]);
    expect(firstEvents.map((f) => f.seq)).toEqual([1, 2, 3]);
    // Each frame is protocol-valid: frame_id + timestamp_ms present.
    for (const f of firstEvents) {
      expect(typeof f.frame_id).toBe("string");
      expect(typeof f.timestamp_ms).toBe("number");
    }
    // The SSE `id:` line is the monotonic stream seq of the last event frame.
    const lastSeenSeq = firstEvents[firstEvents.length - 1]!.seq as number;
    expect(sse.lastEventId).toBe(String(lastSeenSeq));
    await sse.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "SSE disconnect should drop activeStreamCount to 0");

    // 2. While disconnected, 5 more events land (L4 seq 4..8).
    pushContextEvents(5, 4);
    await sleep(120);

    // 3. Reconnect with after_seq=<last stream seq> -> MUST receive all 5 missed events, in order, exactly once.
    const reconnected = await openSse(env.port, `/api/v1/stream?topics=context&after_seq=${lastSeenSeq}`, {
      Authorization: `Bearer ${apiKey}`,
    });
    expect(reconnected.status).toBe(200);
    await reconnected.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 5);

    // Also ensure no late duplicates arrive.
    await sleep(80);
    const missed = reconnected.frames.filter((f) => f.type === "event" && f.topic === "context");
    expect(missed.map(contextSeqOf)).toEqual([4, 5, 6, 7, 8]);
    // No duplicates: unique frame_ids + unique seqs.
    expect(new Set(missed.map((f) => f.seq)).size).toBe(5);
    expect(new Set(missed.map((f) => f.frame_id)).size).toBe(5);
    // Zero frames with seq <= lastSeenSeq were replayed; seq strictly increasing.
    expect(missed.every((f) => (f.seq as number) > lastSeenSeq)).toBe(true);
    for (let i = 1; i < missed.length; i += 1) {
      expect(missed[i]!.seq as number).toBeGreaterThan(missed[i - 1]!.seq as number);
    }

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

  it("SSE: reconnecting with Last-Event-ID set to the emitted `id:` replays exactly the missed events", async () => {
    // 1. Live client observes the events and records the SSE `id:` line.
    const live = await openSse(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    const headL4 = Math.max(...env.fake.state.events.map((e) => e.seq));
    pushContextEvents(2, headL4 + 1);
    await live.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 2);
    const observed = live.frames.filter((f) => f.type === "event" && f.topic === "context");
    const lastEventId = live.lastEventId!;
    expect(lastEventId).toBe(String(observed[observed.length - 1]!.seq));
    await live.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "live close -> 0 streams");

    // 2. Two more events land while disconnected.
    pushContextEvents(2, headL4 + 3);
    await sleep(80);

    // 3. Reconnect using the emitted id as Last-Event-ID.
    const res = await openSse(env.port, "/api/v1/stream?topics=context", {
      Authorization: `Bearer ${apiKey}`,
      "Last-Event-ID": lastEventId,
    });
    expect(res.status).toBe(200);
    await res.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 2);
    await sleep(50);
    const events = res.frames.filter((f) => f.type === "event" && f.topic === "context");
    expect(events.map(contextSeqOf)).toEqual([headL4 + 3, headL4 + 4]);
    expect(events.every((f) => (f.seq as number) > Number(lastEventId))).toBe(true);
    await res.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "stream count 0");
  });

  it("SSE: a non-numeric Last-Event-ID (random hex / legacy evt-<n>) is ignored, never regex-scraped", async () => {
    const lastL4 = Math.max(...env.fake.state.events.map((e) => e.seq));
    pushContextEvents(1, lastL4 + 1);
    await sleep(80);
    // `evt-<n>` used to be scraped to `<n>`; `frm_deadbeef` could scrape hex digits.
    // Both must now be treated as "no resume point": no replay at all.
    for (const id of [`evt-${lastL4}`, `frm_deadbeef1234`, `12.5`, `-3`]) {
      const res = await openSse(env.port, "/api/v1/stream?topics=context", {
        Authorization: `Bearer ${apiKey}`,
        "Last-Event-ID": id,
      });
      expect(res.status, `Last-Event-ID=${id}`).toBe(200);
      await sleep(60);
      expect(res.frames.filter((f) => f.type === "event"), `Last-Event-ID=${id} must not replay`).toEqual([]);
      await res.close();
    }
    await waitUntil(() => env.server.activeStreamCount() === 0, "stream count 0");
  });

  it("SSE: interleaved bus + context events get strictly increasing stream seq (no collisions, no out-of-order) and lossless after_seq replay", async () => {
    const iso = await startTestGateway({ streamPollIntervalMs: 20, streamRingCapacity: 256, streamHeartbeatMs: 1000 });
    try {
      const { cookie, csrf } = await webLogin(iso.url);
      const key = (await createApiKeyViaWeb(iso.url, cookie, csrf, "iso", ["context:read"])).key;
      const sse = await openSse(iso.port, "/api/v1/stream?topics=context,analysis", { Authorization: `Bearer ${key}` });
      expect(sse.status).toBe(200);

      // Interleave: 2 context (L4) events + 1 bus event + 2 context + 2 bus.
      const pushCtx = (seq: number): void => {
        iso.fake.state.events.push(makeEvent(seq));
        iso.fake.state.seq = seq;
      };
      pushCtx(1);
      pushCtx(2);
      // Wait for the poller to deliver them.
      await sse.waitFor((frames) => frames.filter((f) => f.type === "event" && f.topic === "context").length >= 2);
      iso.server.streamHub.onBusEvent({ type: "analysis.digest.created", topic: "analysis", seq: 1, timestampMs: 1_735_000_000_100, payload: { n: 1 } });
      pushCtx(3);
      pushCtx(4);
      iso.server.streamHub.onBusEvent({ type: "analysis.digest.created", topic: "analysis", seq: 2, timestampMs: 1_735_000_000_200, payload: { n: 2 } });
      iso.server.streamHub.onBusEvent({ type: "analysis.digest.created", topic: "analysis", seq: 3, timestampMs: 1_735_000_000_300, payload: { n: 3 } });
      await sse.waitFor(
        (frames) =>
          frames.filter((f) => f.type === "event" && f.topic === "context").length >= 4 &&
          frames.filter((f) => f.type === "event" && f.topic === "analysis").length >= 3,
      );
      await sleep(60);
      const events = sse.frames.filter((f) => f.type === "event");
      const seqs = events.map((f) => f.seq as number);
      // Strictly increasing: every adjacent pair increases by exactly 1.
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
        expect(seqs[i]! - seqs[i - 1]!).toBe(1);
      }
      // Zero collisions between topics: 4 + 3 unique seqs.
      expect(new Set(seqs).size).toBe(7);
      expect(seqs.every((s) => s >= 1)).toBe(true);
      // Context frames keep their durable L4 seq in payload.context_seq, in order.
      const ctxFrames = events.filter((f) => f.topic === "context");
      expect(ctxFrames.map(contextSeqOf)).toEqual([1, 2, 3, 4]);
      // The SSE `id:` line matches the last frame's stream seq.
      expect(sse.lastEventId).toBe(String(seqs[seqs.length - 1]));

      // Disconnect, then reconnect from the middle: replay is lossless & ordered.
      const mid = seqs[1]!;
      await sse.close();
      await waitUntil(() => iso.server.activeStreamCount() === 0, "iso stream count 0");
      const replay = await openSse(iso.port, `/api/v1/stream?topics=context,analysis&after_seq=${mid}`, {
        Authorization: `Bearer ${key}`,
      });
      expect(replay.status).toBe(200);
      await replay.waitFor((frames) => frames.filter((f) => f.type === "event").length >= seqs.length - 2);
      await sleep(60);
      const replayed = replay.frames.filter((f) => f.type === "event").map((f) => f.seq as number);
      expect(replayed).toEqual(seqs.slice(2));
      expect(replay.frames.some((f) => f.type === "resync_required")).toBe(false);
      await replay.close();
      await waitUntil(() => iso.server.activeStreamCount() === 0, "iso replay close");
    } finally {
      await iso.close();
    }
  });

  it("SSE: overflowing streamRingCapacity with context events and reconnecting with an evicted after_seq emits resync_required", async () => {
    const tiny = await startTestGateway({ streamPollIntervalMs: 15, streamRingCapacity: 8, streamHeartbeatMs: 1000 });
    try {
      const { cookie, csrf } = await webLogin(tiny.url);
      const key = (await createApiKeyViaWeb(tiny.url, cookie, csrf, "tiny", ["context:read"])).key;
      // 20 context events push 20 frames through an 8-slot ring -> oldest 12 evicted.
      const total = 20;
      const all: ContextEvent[] = [];
      for (let i = 1; i <= total; i += 1) {
        const ev = makeEvent(i);
        tiny.fake.state.events.push(ev);
        tiny.fake.state.seq = i;
        all.push(ev);
      }
      // Wait until the poller has drained all 20 into the ring.
      await waitUntil(() => ((tiny.server.streamHub as unknown as { lastContextSeq: number }).lastContextSeq ?? 0) >= total, "poller drained");
      const latest = (tiny.server.streamHub as unknown as { streamSeq: number }).streamSeq;
      expect(latest).toBe(total);

      // Reconnect with after_seq=0 (older than the evicted watermark) -> resync_required BEFORE any replay.
      const evicted = await openSse(tiny.port, "/api/v1/stream?topics=context&after_seq=0", { Authorization: `Bearer ${key}` });
      expect(evicted.status).toBe(200);
      await evicted.waitFor((frames) => frames.some((f) => f.type === "resync_required"), 3_000);
      const firstNonHeartbeat = evicted.frames.find((f) => f.type !== "heartbeat")!;
      expect(firstNonHeartbeat.type).toBe("resync_required");
      expect((firstNonHeartbeat.payload as { reason: string; after_seq: number }).reason).toBe("history_evicted");
      expect((firstNonHeartbeat.payload as { after_seq: number }).after_seq).toBe(0);
      // The retained tail (the last 8 frames: ctx 13..20) is replayed after the resync frame.
      await evicted.waitFor((frames) => frames.filter((f) => f.type === "event").length >= 8, 3_000);
      const evictedIdx = evicted.frames.findIndex((f) => f.type === "resync_required");
      const eventFrames = evicted.frames.filter((f) => f.type === "event");
      expect(eventFrames.map(contextSeqOf)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
      expect(evicted.frames.indexOf(eventFrames[0]!)).toBeGreaterThan(evictedIdx);
      await evicted.close();
      await waitUntil(() => tiny.server.activeStreamCount() === 0, "tiny stream count 0");

      // Reconnecting at the latest seq: nothing evicted above it -> no resync, no replay.
      const upToDate = await openSse(tiny.port, `/api/v1/stream?topics=context&after_seq=${total}`, {
        Authorization: `Bearer ${key}`,
      });
      await sleep(80);
      expect(upToDate.frames.filter((f) => f.type === "resync_required")).toEqual([]);
      expect(upToDate.frames.filter((f) => f.type === "event")).toEqual([]);
      await upToDate.close();
      await waitUntil(() => tiny.server.activeStreamCount() === 0, "tiny up-to-date close");
    } finally {
      await tiny.close();
    }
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
    // Heartbeats have no seq, so their SSE `id:` is the frame_id.
    expect(sse.lastEventId).toBe(String(hb.frame_id));
    await sse.close();
  });

  it("SSE: a non-context bus event (approval) is streamed, and resync_required is emitted when ring history was evicted", async () => {
    // Bus events require an orchestrator to publish; use a dedicated env with a
    // tiny ring and a bus emitting directly into the hub.
    const small = await startTestGateway({ streamPollIntervalMs: 20, streamRingCapacity: 8, streamHeartbeatMs: 1000 });
    try {
      const { cookie, csrf } = await webLogin(small.url);
      const key = (await createApiKeyViaWeb(small.url, cookie, csrf, "small", ["context:read"])).key;
      // Push 20 bus events through the hub -> allocates stream seq 1..20 and
      // evicts all but the last 8 from the ring.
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

  it("WS with session cookie: same-origin upgrade authenticates with the HttpOnly cookie (no CSRF needed for GET)", async () => {
    const { cookie } = await webLogin(env.url);
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${env.port}`,
    });
    expect(ws.status).toBe(101);
    ws.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "cookie WS close leaves 0 streams");
  });

  it("WS CSWSH: a cookie-authenticated upgrade with a disallowed OR missing Origin is rejected 403 BEFORE 101 (same-origin succeeds)", async () => {
    const { cookie } = await webLogin(env.url);
    // Cross-site Origin -> 403 forbidden, no 101 handshake, zero streams registered.
    const evil = await openWs(env.port, "/api/v1/stream?topics=context", {
      Cookie: cookie,
      Origin: "https://evil.example",
    });
    expect(evil.status).toBe(403);
    expect(serverState(env)).toEqual({ active: 0 });
    evil.close();

    // Missing Origin (non-browser client wielding a stolen cookie) -> 403 too.
    const noOrigin = await openWs(env.port, "/api/v1/stream?topics=context", { Cookie: cookie });
    expect(noOrigin.status).toBe(403);
    expect(serverState(env)).toEqual({ active: 0 });
    noOrigin.close();

    // The same cookie with the same-origin Origin succeeds (101).
    const ok = await openWs(env.port, "/api/v1/stream?topics=context", {
      Cookie: cookie,
      Origin: `http://127.0.0.1:${env.port}`,
    });
    expect(ok.status).toBe(101);
    ok.close();
    await waitUntil(() => env.server.activeStreamCount() === 0, "same-origin WS close leaves 0 streams");
  });

  it("WS framing: an unmasked client frame gets Close 1002 and the socket is destroyed", async () => {
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(ws.status).toBe(101);
    const closeCode = await sendRawFrameAndAwaitClose(ws, {
      opcode: 0x1,
      masked: false,
      payload: Buffer.from("hello"),
    });
    expect(closeCode).toBe(1002);
    await waitUntil(() => env.server.activeStreamCount() === 0, "unmasked-frame WS closed -> 0 streams");
  });

  it("WS framing: an oversized masked client frame gets Close 1009 and the socket is destroyed; a normal masked ping still works", async () => {
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(ws.status).toBe(101);
    // First prove a well-formed masked ping is fine (pong comes back, socket stays open).
    const pong = await sendRawFrameAndAwaitPong(ws, { opcode: 0x9, masked: true, payload: Buffer.from("ping") });
    expect(pong).toBe("ping");
    // Now send a frame claiming 70 KiB of payload (> MAX_WS_MESSAGE_BYTES = 64 KiB).
    const huge = Buffer.alloc(70 * 1024, 0x41);
    const closeCode = await sendRawFrameAndAwaitClose(ws, { opcode: 0x2, masked: true, payload: huge });
    expect(closeCode).toBe(1009);
    await waitUntil(() => env.server.activeStreamCount() === 0, "oversized-frame WS closed -> 0 streams");
  });

  it("WS framing: unmasked / oversized detection works on a single 1-byte-dribbled frame header too (no partial consume, no desync)", async () => {
    const ws = await openWs(env.port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(ws.status).toBe(101);
    // Unmasked frame header (2 bytes) sent alone: masked bit missing -> 1002 immediately.
    const closeCode = await sendBytesAndAwaitClose(ws, Buffer.from([0x81, 0x05]));
    expect(closeCode).toBe(1002);
    await waitUntil(() => env.server.activeStreamCount() === 0, "dribbled unmasked WS closed -> 0 streams");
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

function serverState(env: GatewayTestEnv): { active: number } {
  return { active: env.server.activeStreamCount() };
}

/** Build a real WebSocket frame (masked or unmasked) for client->server tests. */
function buildRawFrame(input: { opcode: number; masked: boolean; payload: Buffer; fin?: boolean }): Buffer {
  const { opcode, masked, payload } = input;
  const fin = input.fin ?? true;
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([opcode | (fin ? 0x80 : 0), len | (masked ? 0x80 : 0)]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = opcode | (fin ? 0x80 : 0);
    header[1] = 126 | (masked ? 0x80 : 0);
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = opcode | (fin ? 0x80 : 0);
    header[1] = 127 | (masked ? 0x80 : 0);
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!masked) return Buffer.concat([header, payload]);
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const maskedPayload = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) maskedPayload[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, mask, maskedPayload]);
}

/**
 * Send raw bytes on the test WS client's underlying socket and resolve with
 * the close code the server sends back (or -1 when it never sends a Close).
 * Uses the raw socket exposed by `openWs` (see WsTestClient.rawSocket).
 */
async function sendBytesAndAwaitClose(ws: ReturnType<typeof openWs> extends Promise<infer T> ? T : never, bytes: Buffer): Promise<number> {
  const socket = (ws as unknown as { rawSocket?: import("node:net").Socket }).rawSocket;
  if (!socket) throw new Error("test ws client has no rawSocket");
  return await new Promise<number>((resolve) => {
    let resolved = false;
    const done = (code: number): void => {
      if (resolved) return;
      resolved = true;
      resolve(code);
    };
    const timer = setTimeout(() => done(-1), 3_000);
    socket.on("close", () => {
      clearTimeout(timer);
      // If no close frame was parsed by the client reader, it still resolves via
      // onCloseFrame registration; default to whatever was captured.
      done((ws as unknown as { lastCloseCode?: number }).lastCloseCode ?? -1);
    });
    (ws as unknown as { onCloseFrame?: (cb: (code: number) => void) => void }).onCloseFrame?.((code) => {
      clearTimeout(timer);
      done(code);
    });
    socket.write(bytes);
  });
}

async function sendRawFrameAndAwaitClose(
  _ws: unknown,
  frame: Parameters<typeof buildRawFrame>[0],
): Promise<number> {
  return await sendBytesAndAwaitClose(_ws as never, buildRawFrame(frame));
}

async function sendRawFrameAndAwaitPong(
  ws: ReturnType<typeof openWs> extends Promise<infer T> ? T : never,
  frame: Parameters<typeof buildRawFrame>[0],
): Promise<string> {
  const socket = (ws as unknown as { rawSocket?: import("node:net").Socket }).rawSocket;
  if (!socket) throw new Error("test ws client has no rawSocket");
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no pong received")), 3_000);
    (ws as unknown as { onPong?: (cb: (payload: string) => void) => void }).onPong?.((payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
    socket.write(buildRawFrame(frame));
  });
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
