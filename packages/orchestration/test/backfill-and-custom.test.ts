/**
 * Historical Backfill Pipeline + Custom Analysis tests.
 *
 * Covers:
 *  - day-grouped balanced batching (`splitBackfillBatches`),
 *  - backward pagination within `[start_ms, end_ms]` + `max_messages` cap,
 *  - `skip_analyzed` dedup persisted across restarts (`analyses.json`),
 *  - concurrent-job conflict rejection (`BackfillConflictError`),
 *  - live cancellation (`cancelJob`, `stop`),
 *  - `mergeAnalyses` + `deleteAnalysis`,
 *  - `custom_analysis` with `want_reply` propose-only guarantee (0 requestAction),
 *  - `Orchestrator.stop()` teardown awaits active backfill jobs.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "@one-persona/protocol";

import {
  BackfillConflictError,
  BackfillScenario,
  BackfillValidationError,
  CustomAnalysisScenario,
  CustomAnalysisValidationError,
  MAX_RETAINED_JOBS,
  MAX_SUMMARY_CHARS,
  OrchestrationEventBus,
  Orchestrator,
  splitBackfillBatches,
} from "../src/index.js";
import type { AgentAdapter, AgentRunResult } from "../src/agents/types.js";
import { AgentPool } from "../src/agents/agent-pool.js";
import { InMemoryGateway, makeMessage, sleep, waitFor } from "./helpers.js";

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


/** Replace a file path with a directory so the next atomic rename onto it fails. */
function replaceFileWithDirectory(path: string): void {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
}

const CONV = "op://source-a/conversation/c1";
const DAY = 86_400_000;

function msg(n: number, timestampMs: number, text = `message ${n} about roadmap`): Message {
  return makeMessage({
    sourceId: "source-a",
    nativeId: `m${n}`,
    conversationNativeId: "c1",
    text,
    timestampMs,
    sender: { id: `u${n % 2}`, name: `User ${n % 2}` },
  });
}

class EchoAnalyzer implements AgentAdapter {
  readonly id = "echo";
  readonly kind = "http" as const;
  readonly descriptor = { id: "echo", kind: "http" as const, label: "echo", implemented: true };
  readonly prompts: string[] = [];
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async run(task: { prompt: string }): Promise<AgentRunResult> {
    this.prompts.push(task.prompt);
    return {
      runId: "r",
      agentId: "echo",
      status: "completed",
      output: JSON.stringify({ summary: "custom-summary", topics: ["roadmap"] }),
      elapsedMs: 1,
      outputBytes: 20,
    };
  }
}

describe("splitBackfillBatches", () => {
  it("groups messages by local calendar day and splits large days into balanced chunks", () => {
    // Day 1: 250 messages (chunked by 100 -> 3 balanced chunks: 84/83/83).
    // Day 2: 5 messages (single chunk).
    const dayA = new Date(2024, 0, 15, 12, 0, 0).getTime();
    const dayB = new Date(2024, 0, 16, 12, 0, 0).getTime();
    const messages = [
      ...Array.from({ length: 250 }, (_, i) => ({ timestampMs: dayA + i * 1000, id: `a${i}` })),
      ...Array.from({ length: 5 }, (_, i) => ({ timestampMs: dayB + i * 1000, id: `b${i}` })),
    ];
    const batches = splitBackfillBatches(messages, 100);
    expect(batches).toHaveLength(4);
    expect(batches[0]!.length).toBe(84);
    expect(batches[1]!.length).toBe(83);
    expect(batches[2]!.length).toBe(83);
    expect(batches[3]!.length).toBe(5);
    // Every batch contains messages from exactly ONE local day.
    for (const batch of batches) {
      const days = new Set(batch.map((m) => new Date(m.timestampMs).getDate()));
      expect(days.size).toBe(1);
    }
    // All messages preserved exactly once.
    expect(batches.flat()).toHaveLength(255);
  });

  it("handles empty input, exact-size days and small days", () => {
    expect(splitBackfillBatches([], 100)).toEqual([]);
    const ts = Date.now();
    expect(splitBackfillBatches([{ timestampMs: ts }], 100)).toHaveLength(1);
    const exact = Array.from({ length: 100 }, (_, i) => ({ timestampMs: ts + i, day: "2024-01-01" }));
    expect(splitBackfillBatches(exact, 100)).toHaveLength(1);
    expect(splitBackfillBatches(exact, 1)).toHaveLength(100);
  });
});

describe("BackfillScenario", () => {
  it("paginates backward within [start_ms, end_ms] and persists day-grouped analyses + memory items", async () => {
    const dir = tempDir("orch-bf-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 2, 10, 12, 0, 0).getTime();
    // 25 messages spread over 3 days, incl. one BEFORE the window and two AFTER.
    const all: Message[] = [];
    for (let i = 0; i < 25; i += 1) {
      all.push(msg(i, base - 2 * DAY + i * 4 * 3_600_000));
    }
    all.push(msg(900, base - 10 * DAY, "too old for window"));
    all.push(msg(901, base + 20 * DAY, "too new for window"));
    gw.messages.set(CONV, all);
    const bus = new OrchestrationEventBus();
    const events: string[] = [];
    bus.onAny((e) => { events.push(e.type); });

    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus, pageSize: 4 });
    const startMs = base - 2 * DAY - 1;
    const endMs = base + 2 * DAY;
    const job = scenario.startBackfill({ conversation_urn: CONV, source_id: "source-a", start_ms: startMs, end_ms: endMs, batch_size: 10 });
    expect(job.status === "queued" || job.status === "running").toBe(true);

    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const done = scenario.getJob(job.id)!;
    expect(done.error).toBeUndefined();
    expect(done.fetched).toBeGreaterThanOrEqual(25);
    expect(done.total_messages).toBe(25); // out-of-window messages excluded
    expect(done.truncated).toBe(false);
    expect(done.completed_batches).toBe(done.total_batches);
    expect(done.total_batches).toBeGreaterThanOrEqual(1);
    expect(done.created_ids.length).toBe(done.total_batches);

    // Analyses persisted with day + message ids + topics.
    const analyses = scenario.listAnalyses({ conversation_urn: CONV, limit: 100 });
    expect(analyses.length).toBe(done.total_batches);
    const totalMsgs = analyses.reduce((sum, a) => sum + a.message_count, 0);
    expect(totalMsgs).toBe(25);
    for (const a of analyses) {
      expect(a.kind).toBe("backfill");
      expect(a.conversation_urn).toBe(CONV);
      expect(a.source_id).toBe("source-a");
      expect(a.day).toMatch(/^2024-03-\d{2}$/);
      expect(a.summary.length).toBeGreaterThan(0);
      expect(Array.isArray(a.topics)).toBe(true);
      expect(a.message_ids.length).toBe(a.message_count);
    }
    // No out-of-window message id appears in any analysis.
    const allIds = new Set(analyses.flatMap((a) => a.message_ids));
    expect(allIds.has("m900")).toBe(false);
    expect(allIds.has("m901")).toBe(false);

    // Memory items upserted with source_refs + tags.
    expect(gw.memories.length).toBe(analyses.length);
    for (const item of gw.memories) {
      expect(item.tags).toContain("backfill");
      expect(item.tags).toContain("kind:summary");
      expect(item.kind).toBe("memory");
      expect(item.parent_urn).toBe(CONV);
      expect(item.ext?.backfill).toBeTruthy();
      expect(Array.isArray((item.ext?.backfill as { related_urns?: string[] }).related_urns)).toBe(true);
    }

    // Bus events: started, progress, completed.
    expect(events).toContain("backfill.started");
    expect(events).toContain("backfill.progress");
    expect(events).toContain("backfill.completed");

    // Persisted analyses.json has 0600 permissions.
    const analysesPath = join(dir, "analyses.json");
    const persisted = JSON.parse(readFileSync(analysesPath, "utf8"));
    expect(persisted.version).toBe(1);
    expect(persisted.analyses.length).toBe(analyses.length);
    expect(statSync(analysesPath).mode & 0o777).toBe(0o600);
    await scenario.stop();
  });

  it("stops collecting at max_messages and marks the job truncated", async () => {
    const dir = tempDir("orch-bf-cap-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 3, 1, 12, 0, 0).getTime();
    gw.messages.set(CONV, Array.from({ length: 30 }, (_, i) => msg(i, base + i * 60_000)));
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus(), pageSize: 5 });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY, max_messages: 12, batch_size: 50 });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const done = scenario.getJob(job.id)!;
    expect(done.total_messages).toBe(12);
    expect(done.truncated).toBe(true);
    expect(scenario.listAnalyses({ conversation_urn: CONV })[0]!.message_count).toBe(12);
    await scenario.stop();
  });

  it("skip_analyzed dedup persists across restart and avoids re-analyzing covered messages", async () => {
    const dir = tempDir("orch-bf-dedup-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 4, 5, 12, 0, 0).getTime();
    gw.messages.set(CONV, Array.from({ length: 10 }, (_, i) => msg(i, base + i * 60_000)));

    const first = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job1 = first.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => first.getJob(job1.id)?.status === "completed");
    expect(first.getJob(job1.id)!.total_messages).toBe(10);
    const firstCount = first.listAnalyses({ conversation_urn: CONV }).length;
    expect(firstCount).toBe(1);
    await first.stop();

    // Restart with a fresh scenario reading the same stateDir: everything is already analyzed.
    const second = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job2 = second.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => second.getJob(job2.id)?.status === "completed");
    const done2 = second.getJob(job2.id)!;
    expect(done2.skipped).toBe(10);
    expect(done2.total_messages).toBe(0);
    expect(done2.total_batches).toBe(0);
    expect(second.listAnalyses({ conversation_urn: CONV }).length).toBe(firstCount);
    await second.stop();

    // A new message arrives: only that one is analyzed (skip_analyzed=true).
    gw.messages.set(CONV, [...gw.messages.get(CONV)!, msg(10, base + 20 * 60_000)]);
    const third = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job3 = third.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => third.getJob(job3.id)?.status === "completed");
    const done3 = third.getJob(job3.id)!;
    expect(done3.skipped).toBe(10);
    expect(done3.total_messages).toBe(1);
    await third.stop();

    // skip_analyzed=false re-analyzes everything.
    const fourth = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job4 = fourth.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY, skip_analyzed: false });
    await waitFor(() => fourth.getJob(job4.id)?.status === "completed");
    const done4 = fourth.getJob(job4.id)!;
    expect(done4.skipped).toBe(0);
    expect(done4.total_messages).toBe(11);
    await fourth.stop();
  });

  it("rejects invalid bounds with BackfillValidationError", async () => {
    const dir = tempDir("orch-bf-val-");
    const gw = new InMemoryGateway();
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const base = Date.now();
    expect(() => scenario.startBackfill({ conversation_urn: "", start_ms: base, end_ms: base + 1 })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: Number.NaN, end_ms: base + 1 })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base + 10, end_ms: base })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base, end_ms: base + 10, batch_size: 0 })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base, end_ms: base + 10, batch_size: 501 })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base, end_ms: base + 10, max_messages: 0 })).toThrow(BackfillValidationError);
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base, end_ms: base + 10, max_messages: 2001 })).toThrow(BackfillValidationError);
    await scenario.stop();
  });

  it("rejects a concurrent job for the same conversation with a typed conflict error", async () => {
    const dir = tempDir("orch-bf-conflict-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 5, 1, 12, 0, 0).getTime();
    // Make listMessages hang until released so the first job stays running.
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = gw.listMessages.bind(gw);
    let blocked = false;
    gw.listMessages = async (params) => {
      if (!blocked) {
        blocked = true;
        await gate;
      }
      return original(params);
    };
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000)]);
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    expect(() => scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY })).toThrow(BackfillConflictError);
    // A different conversation is allowed.
    gw.messages.set("op://source-b/conversation/c2", [msg(3, base)]);
    const other = scenario.startBackfill({ conversation_urn: "op://source-b/conversation/c2", start_ms: base - 1, end_ms: base + DAY });
    expect(other.conversation_urn).toBe("op://source-b/conversation/c2");
    release!();
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    await waitFor(() => scenario.getJob(other.id)?.status === "completed");
    await scenario.stop();
  });

  it("cancelJob stops a running job live and emits backfill.cancelled", async () => {
    const dir = tempDir("orch-bf-cancel-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 6, 1, 12, 0, 0).getTime();
    let calls = 0;
    let releaseGate: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const original = gw.listMessages.bind(gw);
    gw.listMessages = async (params) => {
      calls += 1;
      if (calls === 1) await gate;
      return original(params);
    };
    gw.messages.set(CONV, Array.from({ length: 5 }, (_, i) => msg(i, base + i * 1000)));
    const bus = new OrchestrationEventBus();
    const events: string[] = [];
    bus.onAny((e) => { events.push(e.type); });
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    // Cancel while the fetch is blocked.
    expect(scenario.cancelJob(job.id)).toBe(true);
    releaseGate!();
    await waitFor(() => scenario.getJob(job.id)?.status === "cancelled");
    expect(scenario.getJob(job.id)!.status).toBe("cancelled");
    expect(events).toContain("backfill.cancelled");
    expect(events).not.toContain("backfill.completed");
    // Nothing persisted for the cancelled job.
    expect(scenario.listAnalyses({ conversation_urn: CONV })).toHaveLength(0);
    // Cancelling an already-terminal job is a no-op.
    expect(scenario.cancelJob(job.id)).toBe(false);
    await scenario.stop();
  });

  it("cancels mid-batch between batches (cancellation after first batch completion)", async () => {
    const dir = tempDir("orch-bf-cancel-mid-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 7, 1, 12, 0, 0).getTime();
    // Two days -> two batches of 1 each; summarizer cancels after batch 1.
    gw.messages.set(CONV, [msg(1, base), msg(2, base + DAY)]);
    const bus = new OrchestrationEventBus();
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus,
      summarizer: async (_input) => ({ summary: "sum", topics: [] }),
    });
    interface AnalyzeBatchFn {
      (job: { id: string }, ...rest: unknown[]): Promise<unknown>;
    }
    const originalAnalyze = (scenario as unknown as { analyzeBatch: AnalyzeBatchFn }).analyzeBatch.bind(scenario);
    let count = 0;
    (scenario as unknown as { analyzeBatch: AnalyzeBatchFn }).analyzeBatch = async (job: { id: string }, ...rest: unknown[]) => {
      count += 1;
      if (count === 1) scenario.cancelJob(job.id);
      return originalAnalyze(job, ...rest);
    };
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + 2 * DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "cancelled");
    expect(count).toBe(1);
    await scenario.stop();
  });

  it("mergeAnalyses produces a merged record and deleteAnalysis removes a record cleanly", async () => {
    const dir = tempDir("orch-bf-merge-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 8, 1, 12, 0, 0).getTime();
    gw.messages.set(CONV, [
      msg(1, base, "first day roadmap decision"),
      msg(2, base + 1000, "first day follow up"),
      msg(3, base + DAY, "second day budget review"),
    ]);
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + 2 * DAY, batch_size: 2 });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const analyses = scenario.listAnalyses({ conversation_urn: CONV });
    expect(analyses.length).toBe(2);

    const merged = await scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: analyses.map((a) => a.id) });
    expect(merged.kind).toBe("merged");
    expect(merged.conversation_urn).toBe(CONV);
    expect(merged.message_count).toBe(3);
    expect(new Set(merged.message_ids)).toEqual(new Set(["m1", "m2", "m3"]));
    expect(merged.summary.length).toBeGreaterThan(0);
    expect(scenario.getAnalysis(merged.id)?.kind).toBe("merged");
    // Merging fewer than two analyses is rejected.
    await expect(scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: [analyses[0]!.id] })).rejects.toThrow(BackfillValidationError);

    // Merge by day groups the same-day analyses (day has 1 batch -> <2 -> error).
    await expect(scenario.mergeAnalyses({ conversation_urn: CONV, day: analyses[0]!.day })).rejects.toThrow(BackfillValidationError);

    // Delete the merged analysis.
    expect(scenario.deleteAnalysis(merged.id)).toBe(true);
    expect(scenario.getAnalysis(merged.id)).toBeUndefined();
    expect(scenario.deleteAnalysis(merged.id)).toBe(false);
    // Persisted state reflects the deletion.
    const persisted = JSON.parse(readFileSync(join(dir, "analyses.json"), "utf8"));
    expect(persisted.analyses.some((a: { id: string }) => a.id === merged.id)).toBe(false);
    await scenario.stop();
  });

  it("uses the explicit summarizer hook and never invokes unrelated agents", async () => {
    const dir = tempDir("orch-bf-summarizer-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 9, 1, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000)]);
    const seen: number[] = [];
    const echo = new EchoAnalyzer();
    const pool = new AgentPool({ adapters: [echo] });
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      agentPool: pool,
      analyzerAgentId: "llm-api", // not registered -> deterministic fallback, not echo
      summarizer: (input) => {
        seen.push(input.messages.length);
        return { summary: `explicit:${input.messages.length}`, topics: ["explicit"] };
      },
    });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    expect(seen).toEqual([2]);
    const analysis = scenario.listAnalyses({ conversation_urn: CONV })[0]!;
    expect(analysis.summary).toBe("explicit:2");
    expect(analysis.topics).toEqual(["explicit"]);
    expect(echo.prompts).toEqual([]);
    await pool.shutdown();
    await scenario.stop();
  });

  it("uses the configured AgentPool analyzer when registered and available (JSON parsed), falling back cleanly on garbage", async () => {
    const dir = tempDir("orch-bf-agent-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 10, 1, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base)]);
    const echo = new EchoAnalyzer();
    echo.run = async (task: { prompt: string }): Promise<AgentRunResult> => {
      echo.prompts.push(task.prompt);
      return { runId: "r", agentId: "echo", status: "completed", output: JSON.stringify({ summary: "agent summary", topics: ["agent-topic"] }), elapsedMs: 1, outputBytes: 20 };
    };
    const pool = new AgentPool({ adapters: [echo] });
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      agentPool: pool,
      analyzerAgentId: "echo",
    });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const a = scenario.listAnalyses({ conversation_urn: CONV })[0]!;
    expect(a.summary).toBe("agent summary");
    expect(a.topics).toEqual(["agent-topic"]);
    expect(echo.prompts.length).toBe(1);
    await pool.shutdown();
    await scenario.stop();
  });
});

describe("CustomAnalysisScenario", () => {
  it("analyzes recent messages, persists records (0600) and returns a propose-only suggested_reply without calling requestAction", async () => {
    const dir = tempDir("orch-custom-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 1, 12, 0, 0).getTime();
    gw.messages.set(CONV, [
      msg(1, base, "can you send me the roadmap deck?"),
      msg(2, base + 1000, "sure, I will share it today"),
      msg(3, base + 2000, "thanks"),
    ]);
    const scenario = new CustomAnalysisScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const record = await scenario.analyze({
      conversation_urn: CONV,
      source_id: "source-a",
      instruction: "draft a reply to Alice",
      count: 10,
      want_reply: true,
    });
    expect(record.conversation_urn).toBe(CONV);
    expect(record.source_id).toBe("source-a");
    expect(record.instruction).toBe("draft a reply to Alice");
    expect(record.message_ids).toEqual(["m1", "m2", "m3"]);
    expect(record.message_count).toBe(3);
    expect(record.summary.length).toBeGreaterThan(0);
    expect(typeof record.suggested_reply).toBe("string");
    expect(record.suggested_reply!.length).toBeGreaterThan(0);

    // PROPOSE-ONLY invariant: requestAction was NEVER called.
    expect(gw.actionRequests).toEqual([]);
    // Memory writes are not performed by custom analysis either.
    expect(gw.memories).toEqual([]);

    // Persisted at custom-analyses.json with 0600 permissions.
    const customPath = join(dir, "custom-analyses.json");
    const persisted = JSON.parse(readFileSync(customPath, "utf8"));
    expect(persisted.version).toBe(1);
    expect(persisted.analyses[0].id).toBe(record.id);
    expect(statSync(customPath).mode & 0o777).toBe(0o600);
    expect(gw.actionRequests).toEqual([]);

    // List + get + delete.
    expect(scenario.list(CONV).length).toBe(1);
    expect(scenario.get(record.id)?.id).toBe(record.id);
    expect(scenario.delete(record.id)).toBe(true);
    expect(scenario.get(record.id)).toBeUndefined();
    expect(scenario.delete(record.id)).toBe(false);
  });

  it("omits suggested_reply when want_reply is false", async () => {
    const dir = tempDir("orch-custom-noreply-");
    const gw = new InMemoryGateway();
    const base = Date.now();
    gw.messages.set(CONV, [msg(1, base)]);
    const scenario = new CustomAnalysisScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const record = await scenario.analyze({ conversation_urn: CONV, instruction: "summarize", count: 5, want_reply: false });
    expect(record.suggested_reply).toBeUndefined();
    expect(gw.actionRequests).toEqual([]);
  });

  it("filters to explicit message_ids when provided", async () => {
    const dir = tempDir("orch-custom-ids-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 2, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000), msg(3, base + 2000)]);
    const scenario = new CustomAnalysisScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const record = await scenario.analyze({ conversation_urn: CONV, instruction: "focus", message_ids: ["m1", "m3"] });
    expect(record.message_ids).toEqual(["m1", "m3"]);
    expect(record.message_count).toBe(2);
  });

  it("validates instruction and count bounds", async () => {
    const dir = tempDir("orch-custom-val-");
    const gw = new InMemoryGateway();
    const scenario = new CustomAnalysisScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    await expect(scenario.analyze({ conversation_urn: CONV, instruction: "   " })).rejects.toThrow(CustomAnalysisValidationError);
    await expect(scenario.analyze({ conversation_urn: CONV, instruction: "x".repeat(4001) })).rejects.toThrow(CustomAnalysisValidationError);
    await expect(scenario.analyze({ conversation_urn: CONV, instruction: "ok", count: 0 })).rejects.toThrow(CustomAnalysisValidationError);
    await expect(scenario.analyze({ conversation_urn: CONV, instruction: "ok", count: 501 })).rejects.toThrow(CustomAnalysisValidationError);
    await expect(scenario.analyze({ conversation_urn: "", instruction: "ok" })).rejects.toThrow(CustomAnalysisValidationError);
  });

  it("uses an explicit analyzer hook and produces a suggested_reply draft when want_reply is true", async () => {
    const dir = tempDir("orch-custom-analyzer-");
    const gw = new InMemoryGateway();
    const base = Date.now();
    gw.messages.set(CONV, [msg(1, base, "hello")]);
    const prompts: string[] = [];
    const scenario = new CustomAnalysisScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      analyzer: (input) => {
        prompts.push(input.instruction);
        return { summary: "custom-out", suggested_reply: "draft reply text" };
      },
    });
    const record = await scenario.analyze({ conversation_urn: CONV, instruction: "reply please", want_reply: true });
    expect(record.summary).toBe("custom-out");
    expect(record.suggested_reply).toBe("draft reply text");
    expect(prompts).toEqual(["reply please"]);
    expect(gw.actionRequests).toEqual([]);
  });
});

describe("Orchestrator wiring + stop teardown", () => {
  it("wires backfill + customAnalysis and Orchestrator.stop() cancels & awaits active backfill jobs", async () => {
    const dir = tempDir("orch-bf-stop-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 5, 12, 0, 0).getTime();
    // Block listMessages so the job is still running when stop() is called.
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = gw.listMessages.bind(gw);
    let blocked = false;
    gw.listMessages = async (params) => {
      if (!blocked) {
        blocked = true;
        await gate;
      }
      return original(params);
    };
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000)]);
    const orchestrator = new Orchestrator({
      gateway: gw,
      stateDir: dir,
      pollIntervalMs: 60_000,
      autoStartScheduler: false,
    });
    expect(orchestrator.backfill).toBeDefined();
    expect(orchestrator.customAnalysis).toBeDefined();
    const job = orchestrator.backfill.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    // Release the blocked fetch shortly after stop() begins; stop() must cancel + await.
    const stopPromise = orchestrator.stop();
    await sleep(10);
    release!();
    await stopPromise;
    const finalJob = orchestrator.backfill.getJob(job.id)!;
    expect(finalJob.status).toBe("cancelled");
    expect(orchestrator.backfill.listAnalyses({ conversation_urn: CONV })).toHaveLength(0);
    // Custom analysis is also usable via the orchestrator.
    const rec = await orchestrator.customAnalysis.analyze({ conversation_urn: CONV, instruction: "summarize", want_reply: true });
    expect(rec.id).toBeTruthy();
  });
});
describe("P0-1: job.error sanitization (never leak raw upstream exception text)", () => {
  it("maps a throwing summarizer to a bounded error code and never stores/emits raw text", async () => {
    const dir = tempDir("orch-bf-err-sanitize-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 20, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000)]);
    const SECRET =
      "ECONNREFUSED /Users/very-secret/path/token=sk-live-abcd1234 at Object.<anonymous> (/internal/stack.ts:42:7)";
    const bus = new OrchestrationEventBus();
    const failedPayloads: unknown[] = [];
    bus.onAny((e) => {
      if (e.type === "backfill.failed") failedPayloads.push(e);
    });
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus,
      summarizer: () => {
        throw new Error(SECRET);
      },
    });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "failed");
    const done = scenario.getJob(job.id)!;
    expect(done.error).toBe("summarization failed");
    expect(JSON.stringify(done)).not.toContain("sk-live");
    expect(JSON.stringify(done)).not.toContain("/Users/very-secret");
    expect(JSON.stringify(done)).not.toContain("stack.ts");
    // The SSE/bus `backfill.failed` payload must not carry raw exception text.
    expect(failedPayloads.length).toBe(1);
    const payloadJson = JSON.stringify(failedPayloads[0]);
    expect(payloadJson).not.toContain(SECRET);
    expect(payloadJson).not.toContain("sk-live");
    expect(payloadJson).not.toContain("stack.ts");
    expect(payloadJson).toContain("summarizer_error");
    // Nothing leaked into persisted analyses either.
    expect(scenario.listAnalyses({ conversation_urn: CONV })).toHaveLength(0);
    await scenario.stop();
  });

  it("maps a throwing gateway listMessages to a safe category (no raw token/path)", async () => {
    const dir = tempDir("orch-bf-err-gw-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 21, 12, 0, 0).getTime();
    const SECRET = "gateway exploded at /root/.one-persona/state with Authorization: Bearer tok_xyz";
    gw.listMessages = async () => {
      throw new Error(SECRET);
    };
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      summarizer: () => {
        // Simulates an upstream gateway/summarizer error carrying a token.
        throw new Error(SECRET);
      },
    });
    gw.messages.set(CONV, [msg(1, base)]);
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "failed");
    const done = scenario.getJob(job.id)!;
    expect(done.error).toBe("backfill failed");
    expect(JSON.stringify(done)).not.toContain("tok_xyz");
    expect(JSON.stringify(done)).not.toContain("/root/.one-persona");
    await scenario.stop();
  });
});

describe("P0-2: cancellation is atomic with respect to persistence & dedup", () => {
  it("cancellation while upsertSummaryMemory is in-flight leaves no uncounted record and retry processes messages", async () => {
    const dir = tempDir("orch-bf-cancel-inflight-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 22, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000), msg(3, base + 2000)]);
    // Hold the FIRST memory upsert until after the job is cancelled; it then
    // still resolves, which must NOT commit the record.
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const originalUpsert = gw.upsertMemory.bind(gw);
    const upsertCalls: string[] = [];
    gw.upsertMemory = async (item) => {
      upsertCalls.push(item.urn);
      if (!blocked) {
        blocked = true;
        await gate;
      }
      return originalUpsert(item);
    };
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY, batch_size: 10 });
    // Wait until the upsert is actually in-flight.
    await waitFor(() => blocked);
    // Release the in-flight upsert, then cancel before the resumed microtask
    // observes `signal.aborted` (the resume runs after this synchronous turn).
    release!();
    expect(scenario.cancelJob(job.id)).toBe(true);
    await waitFor(() => scenario.getJob(job.id)?.status === "cancelled");
    const done = scenario.getJob(job.id)!;
    expect(done.status).toBe("cancelled");
    expect(done.completed_batches).toBe(0);
    expect(done.created_ids).toHaveLength(0);
    // No uncounted persisted record: in-memory state is empty and analyses.json
    // either does not exist yet or holds an empty array (never the aborted record).
    expect(scenario.listAnalyses({ conversation_urn: CONV })).toHaveLength(0);
    const analysesPath = join(dir, "analyses.json");
    if (existsSync(analysesPath)) {
      expect(JSON.parse(readFileSync(analysesPath, "utf8")).analyses).toHaveLength(0);
    }
    expect(upsertCalls.length).toBe(1);

    // A subsequent skip_analyzed: true backfill processes all 3 messages cleanly.
    const retry = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY, batch_size: 10, skip_analyzed: true });
    await waitFor(() => scenario.getJob(retry.id)?.status === "completed");
    const retryDone = scenario.getJob(retry.id)!;
    expect(retryDone.skipped).toBe(0);
    expect(retryDone.total_messages).toBe(3);
    expect(retryDone.completed_batches).toBe(1);
    const analyses = scenario.listAnalyses({ conversation_urn: CONV });
    expect(analyses).toHaveLength(1);
    expect(new Set(analyses[0]!.message_ids)).toEqual(new Set(["m1", "m2", "m3"]));
    await scenario.stop();
  });

  it("cancellation between-batches accounts for the committed batch instead of reporting 0", async () => {
    const dir = tempDir("orch-bf-cancel-between-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 23, 12, 0, 0).getTime();
    // Two days -> two batches of 1 each.
    gw.messages.set(CONV, [msg(1, base), msg(2, base + DAY)]);
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      summarizer: async () => ({ summary: "sum", topics: [] }),
    });
    interface AnalyzeBatchFn {
      (job: { id: string }, ...rest: unknown[]): Promise<unknown>;
    }
    const originalAnalyze = (scenario as unknown as { analyzeBatch: AnalyzeBatchFn }).analyzeBatch.bind(scenario);
    let count = 0;
    (scenario as unknown as { analyzeBatch: AnalyzeBatchFn }).analyzeBatch = async (job: { id: string }, ...rest: unknown[]) => {
      count += 1;
      if (count === 2) {
        // Batch 1 is fully committed + accounted; cancel now so the second
        // batch is skipped and the job reports the accounted batch.
        scenario.cancelJob(job.id);
        throw new Error("cancelled before analyze");
      }
      return originalAnalyze(job, ...rest);
    };
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + 2 * DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "cancelled");
    const done = scenario.getJob(job.id)!;
    // Batch 1 committed before the cancel; the job accounting must NOT claim 0
    // completed batches while a record exists, nor count the aborted batch.
    expect(done.completed_batches).toBe(scenario.listAnalyses({ conversation_urn: CONV }).length);
    expect(done.completed_batches).toBe(1);
    expect(done.total_batches).toBe(2);
    await scenario.stop();
  });
});

describe("P0-3: staged disk writes before in-memory mutation (rollback safety)", () => {
  it("BackfillScenario.deleteAnalysis leaves in-memory state untouched on write failure", async () => {
    const dir = tempDir("orch-bf-rollback-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 24, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base), msg(2, base + 1000)]);
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const original = scenario.listAnalyses({ conversation_urn: CONV });
    expect(original).toHaveLength(1);
    const id = original[0]!.id;

    // Force the next disk write to fail.
    const analysesPath = join(dir, "analyses.json");
    // Make the destination path a directory so writeJsonAtomic's rename fails.
    replaceFileWithDirectory(analysesPath);
    expect(() => scenario.deleteAnalysis(id)).toThrow();
    // In-memory state is UNTOUCHED.
    expect(scenario.getAnalysis(id)).toBeDefined();
    expect(scenario.listAnalyses({ conversation_urn: CONV })).toHaveLength(1);

    // Restore a writable destination and delete again: the original record must
    // NOT be lost (i.e. the failed delete did not also remove it from disk).
    rmSync(analysesPath, { recursive: true, force: true });
    writeFileSync(analysesPath, JSON.stringify({ version: 1, analyses: original }), "utf8");
    expect(scenario.deleteAnalysis(id)).toBe(true);
    const persisted = JSON.parse(readFileSync(analysesPath, "utf8"));
    expect(persisted.analyses).toHaveLength(0);
    await scenario.stop();
  });

  it("CustomAnalysisScenario.analyze + delete leave in-memory state untouched on write failure", async () => {
    const dir = tempDir("orch-custom-rollback-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 25, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base, "hello there")]);
    const scenario = new CustomAnalysisScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const first = await scenario.analyze({ conversation_urn: CONV, instruction: "summarize", count: 5 });
    expect(scenario.get(first.id)?.id).toBe(first.id);

    // Force the next disk write to fail by replacing the file with a directory.
    const customPath = join(dir, "custom-analyses.json");
    const originalRaw = readFileSync(customPath, "utf8");
    rmSync(customPath, { force: true });
    replaceFileWithDirectory(customPath);

    // analyze() fails -> the new record is NOT added to memory.
    await expect(scenario.analyze({ conversation_urn: CONV, instruction: "another", count: 5 })).rejects.toThrow();
    expect(scenario.list(CONV)).toHaveLength(1);
    expect(scenario.get(first.id)?.id).toBe(first.id);

    // delete() fails -> in-memory state untouched.
    expect(() => scenario.delete(first.id)).toThrow();
    expect(scenario.get(first.id)?.id).toBe(first.id);
    expect(scenario.list(CONV)).toHaveLength(1);

    // Restore the destination and delete again: the original record is intact.
    rmSync(customPath, { recursive: true, force: true });
    writeFileSync(customPath, originalRaw, "utf8");
    expect(scenario.delete(first.id)).toBe(true);
    const persisted = JSON.parse(readFileSync(customPath, "utf8"));
    expect(persisted.analyses).toHaveLength(0);
  });
});

describe("P0-4: mergeAnalyses bounds", () => {
  it("rejects duplicate analysis_ids that yield fewer than 2 distinct members", async () => {
    const dir = tempDir("orch-bf-merge-dup-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 26, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base, "first"), msg(2, base + DAY, "second")]);
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + 2 * DAY, batch_size: 10 });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const analyses = scenario.listAnalyses({ conversation_urn: CONV });
    expect(analyses).toHaveLength(2);

    // Duplicated id dedups to a single member -> rejected.
    await expect(
      scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: [analyses[0]!.id, analyses[0]!.id] }),
    ).rejects.toThrow(BackfillValidationError);
    // Duplicates + the other id dedup to 2 distinct members -> accepted.
    const ok = await scenario.mergeAnalyses({
      conversation_urn: CONV,
      analysis_ids: [analyses[0]!.id, analyses[1]!.id, analyses[0]!.id],
    });
    expect(ok.kind).toBe("merged");
    const mergedIds = ok.message_ids;
    expect(new Set(mergedIds)).toEqual(new Set(["m1", "m2"]));

    // Merging an already-merged record is rejected (no recursive inflation).
    await expect(
      scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: [ok.id, analyses[0]!.id] }),
    ).rejects.toThrow(BackfillValidationError);
    await expect(scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: [ok.id, analyses[1]!.id] })).rejects.toThrow(
      /cannot merge already-merged analyses/,
    );

    // An analysis id belonging to another conversation is rejected.
    const OTHER = "op://source-a/conversation/other";
    gw.messages.set(OTHER, [msg(20, base, "other conv")]);
    const otherJob = scenario.startBackfill({ conversation_urn: OTHER, start_ms: base - 1, end_ms: base + DAY, batch_size: 10 });
    await waitFor(() => scenario.getJob(otherJob.id)?.status === "completed");
    const otherAnalyses = scenario.listAnalyses({ conversation_urn: OTHER });
    expect(otherAnalyses).toHaveLength(1);
    await expect(
      scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: [analyses[0]!.id, otherAnalyses[0]!.id] }),
    ).rejects.toThrow(BackfillValidationError);
    await scenario.stop();
  });

  it("caps the joined mergedSummary input and the resulting summary at MAX_SUMMARY_CHARS", async () => {
    const dir = tempDir("orch-bf-merge-cap-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 27, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base, "first"), msg(2, base + DAY, "second")]);
    const big = "x".repeat(MAX_SUMMARY_CHARS * 2);
    const capturedInputs: Array<{ mergedSummary?: string }> = [];
    const scenario = new BackfillScenario({
      gateway: gw,
      stateDir: dir,
      bus: new OrchestrationEventBus(),
      summarizer: (input) => {
        capturedInputs.push({ ...(input.mergedSummary !== undefined ? { mergedSummary: input.mergedSummary } : {}) });
        // Per-batch summaries are oversized too (the persist path caps them);
        // the merge path must cap both the joined input and its own result.
        return { summary: input.kind === "merged" ? big : big, topics: [] };
      },
    });
    const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + 2 * DAY, batch_size: 10 });
    await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    const analyses = scenario.listAnalyses({ conversation_urn: CONV });
    expect(analyses).toHaveLength(2);
    for (const a of analyses) expect(a.summary.length).toBe(MAX_SUMMARY_CHARS);
    const merged = await scenario.mergeAnalyses({ conversation_urn: CONV, analysis_ids: analyses.map((a) => a.id) });
    const mergeInput = capturedInputs.find((i) => i.mergedSummary !== undefined);
    expect(mergeInput).toBeDefined();
    expect(mergeInput!.mergedSummary!.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(merged.summary.length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    expect(merged.summary.length).toBe(MAX_SUMMARY_CHARS);
    await scenario.stop();
  });
});

describe("P0-5: bounded job retention", () => {
  it("retains at most MAX_RETAINED_JOBS terminal jobs and prunes completedEmitted", async () => {
    const dir = tempDir("orch-bf-retain-");
    const gw = new InMemoryGateway();
    const base = new Date(2024, 11, 28, 12, 0, 0).getTime();
    gw.messages.set(CONV, [msg(1, base)]);
    const scenario = new BackfillScenario({ gateway: gw, stateDir: dir, bus: new OrchestrationEventBus() });
    const total = MAX_RETAINED_JOBS + 25;
    const startedIds: string[] = [];
    for (let i = 0; i < total; i += 1) {
      const job = scenario.startBackfill({ conversation_urn: CONV, start_ms: base - 1, end_ms: base + DAY });
      startedIds.push(job.id);
      await waitFor(() => scenario.getJob(job.id)?.status === "completed");
    }
    expect(scenario.listJobs().length).toBeLessThanOrEqual(MAX_RETAINED_JOBS);
    expect(scenario.listJobs().length).toBe(MAX_RETAINED_JOBS);
    // Oldest finished jobs were evicted; the newest ones remain.
    expect(scenario.getJob(startedIds[0]!)).toBeUndefined();
    expect(scenario.getJob(startedIds[startedIds.length - 1]!)).toBeDefined();
    // completedEmitted does not leak ids for evicted jobs.
    const emitted = (scenario as unknown as { completedEmitted: Set<string> }).completedEmitted;
    expect(emitted.size).toBeLessThanOrEqual(MAX_RETAINED_JOBS);
    for (const id of emitted) expect(scenario.getJob(id)).toBeDefined();
    // getStatus limit is honoured and clamped.
    expect(scenario.getStatus(CONV, 1)?.id).toBe(startedIds[startedIds.length - 1]);
    expect(scenario.getStatus(CONV, 50)).toBeDefined();
    expect(scenario.getStatus(CONV, 10_000)).toBeDefined();
    await scenario.stop();
  });
});
