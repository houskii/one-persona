/**
 * EventPump unit tests:
 *  - Pulls `read.events.pull` with `after_seq` cursor, persists `last_seq` to
 *    `stateDir/cursor.json` atomically AFTER handlers succeed.
 *  - Deduplicates by `event_id` and `seq <= lastSeq` (including after restart).
 *  - A critical subscriber throwing blocks cursor advancement (batch retried);
 *    a best-effort subscriber failing does not.
 *  - Graceful start/stop polling.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { ContextEvent } from "@one-persona/protocol";

import { EventPump } from "../src/index.js";
import { InMemoryGateway, makeMessage, makeMessageEvent, waitFor } from "./helpers.js";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function seedEvents(gw: InMemoryGateway, count: number): ContextEvent[] {
  const out: ContextEvent[] = [];
  for (let i = 1; i <= count; i += 1) {
    out.push(
      gw.appendEvent(
        makeMessageEvent({
          eventId: `evt-${i}`,
          sourceId: i % 2 === 0 ? "wechat" : "source-a",
          message: makeMessage({ sourceId: i % 2 === 0 ? "wechat" : "source-a", nativeId: `m${i}`, text: `hello ${i}` }),
        }),
      ),
    );
  }
  return out;
}

describe("EventPump", () => {
  it("delivers events in seq order, persists cursor atomically (0600) and dedupes", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 3);
    const pump = new EventPump({ gateway: gw, stateDir: dir, batchSize: 2 });
    const delivered: string[] = [];
    pump.subscribe({ name: "sink", onEvents: (evts) => evts.forEach((e) => delivered.push(e.event_id)) });
    const out = await pump.pollOnce();
    expect(out.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(delivered).toEqual(["evt-1", "evt-2", "evt-3"]);
    expect(pump.getLastSeq()).toBe(3);

    const cursorPath = join(dir, "cursor.json");
    expect(statSync(cursorPath).mode & 0o777).toBe(0o600);
    const cursor = JSON.parse(readFileSync(cursorPath, "utf8"));
    expect(cursor.lastSeq).toBe(3);
    expect(cursor.seenEventIds).toEqual(["evt-1", "evt-2", "evt-3"]);

    // Polling again delivers nothing (seq <= lastSeq).
    expect(await pump.pollOnce()).toEqual([]);
    expect(delivered.length).toBe(3);
    await pump.stop();
  });

  it("replays nothing after restart from the same stateDir and resumes for new events", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 2);
    const pump1 = new EventPump({ gateway: gw, stateDir: dir });
    const seen1: string[] = [];
    pump1.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen1.push(e.event_id)) });
    await pump1.pollOnce();
    expect(seen1).toEqual(["evt-1", "evt-2"]);
    await pump1.stop();

    // New event arrives while the pump is down.
    gw.appendEvent(
      makeMessageEvent({ eventId: "evt-3", sourceId: "wechat", message: makeMessage({ sourceId: "wechat", nativeId: "m3", text: "new" }) }),
    );
    const pump2 = new EventPump({ gateway: gw, stateDir: dir });
    const seen2: string[] = [];
    pump2.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen2.push(e.event_id)) });
    expect(pump2.getLastSeq()).toBe(2);
    await pump2.pollOnce();
    expect(seen2).toEqual(["evt-3"]);
    expect(pump2.getLastSeq()).toBe(3);
    await pump2.stop();
  });

  it("deduplicates a repeated event_id even when seq is newer", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 1);
    // Same event_id re-stored with a new seq (gateway would normally reject;
    // the pump must still dedupe on event_id).
    gw.appendEvent(
      makeMessageEvent({ eventId: "evt-1", sourceId: "source-a", message: makeMessage({ sourceId: "source-a", nativeId: "m1", text: "dup" }) }),
    );
    const pump = new EventPump({ gateway: gw, stateDir: dir });
    const seen: string[] = [];
    pump.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen.push(e.event_id)) });
    await pump.pollOnce();
    expect(seen).toEqual(["evt-1"]);
    await pump.stop();
  });

  it("critical subscriber failure blocks cursor advancement so the batch is retried", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 2);
    let fail = true;
    const received: number[] = [];
    const pump = new EventPump({ gateway: gw, stateDir: dir });
    pump.subscribe({
      name: "critical",
      onEvents: (evts) => {
        if (fail) throw new Error("handler down");
        evts.forEach((e) => received.push(e.seq));
      },
    });
    await expect(pump.pollOnce()).rejects.toThrow("handler down");
    expect(pump.getLastSeq()).toBe(0); // cursor NOT advanced
    expect(pump.getLastError()).toContain("handler down");
    fail = false;
    const out = await pump.pollOnce();
    expect(out.map((e) => e.seq)).toEqual([1, 2]);
    expect(received).toEqual([1, 2]);
    expect(pump.getLastSeq()).toBe(2);
    expect(pump.getLastError()).toBeNull();
    await pump.stop();
  });

  it("best-effort subscriber failure does not block the cursor", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 2);
    const ok: string[] = [];
    const pump = new EventPump({ gateway: gw, stateDir: dir });
    pump.subscribe({
      name: "best-effort",
      critical: false,
      onEvents: () => {
        throw new Error("ignore me");
      },
    });
    pump.subscribe({ name: "sink", onEvents: (evts) => evts.forEach((e) => ok.push(e.event_id)) });
    const out = await pump.pollOnce();
    expect(out.length).toBe(2);
    expect(ok).toEqual(["evt-1", "evt-2"]);
    expect(pump.getLastSeq()).toBe(2);
    await pump.stop();
  });

  it("start() polls on the interval and stop() halts it gracefully", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 2);
    const pump = new EventPump({ gateway: gw, stateDir: dir, pollIntervalMs: 15 });
    const seen: number[] = [];
    pump.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen.push(e.seq)) });
    pump.start();
    await waitFor(() => seen.length === 2, 3000);
    await pump.stop();
    expect(pump.isRunning()).toBe(false);
    // New events after stop are not consumed.
    gw.appendEvent(
      makeMessageEvent({ eventId: "evt-late", sourceId: "source-a", message: makeMessage({ sourceId: "source-a", nativeId: "m9", text: "late" }) }),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(seen).toEqual([1, 2]);
    const pump2 = new EventPump({ gateway: gw, stateDir: dir });
    const seen2: string[] = [];
    pump2.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen2.push(e.event_id)) });
    await pump2.pollOnce();
    expect(seen2).toEqual(["evt-late"]);
    await pump2.stop();
  });

  it("honors a pre-existing cursor file with a higher lastSeq (no replay below it)", async () => {
    const dir = tempDir("orch-pump-");
    const gw = new InMemoryGateway();
    seedEvents(gw, 3);
    writeFileSync(join(dir, "cursor.json"), JSON.stringify({ version: 1, lastSeq: 2, seenEventIds: ["evt-1", "evt-2"], updatedAtMs: 1 }));
    const pump = new EventPump({ gateway: gw, stateDir: dir });
    const seen: number[] = [];
    pump.subscribe({ name: "s", onEvents: (evts) => evts.forEach((e) => seen.push(e.seq)) });
    await pump.pollOnce();
    expect(seen).toEqual([3]);
    await pump.stop();
  });
});
