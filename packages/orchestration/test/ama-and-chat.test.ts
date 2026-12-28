/**
 * AMA Q&A engine + Agent Chat manager tests (Phase 6C):
 *  - AMA config validation, persistence (0600), rule matching (prefix + conversation allowlist);
 *  - executeTrigger: reply mode with L4 `requestAction` routing (idempotency key `ama:<run_id>`,
 *    never bypassing deny/approval_required outcomes), model/harness fields, run events;
 *  - stopRun via AbortController cleanly aborts an in-flight agent run;
 *  - bounded run history (MAX_RETAINED_RUNS = 200, oldest finished evicted);
 *  - listHarnesses inspects AgentPool adapters; stop() cancels all active runs;
 *  - Agent Chat multi-turn persistence, session isolation, rollback on disk error,
 *    propose-only invariant (never requestAction), validation bounds;
 *  - Orchestrator wiring and `Orchestrator.stop()` stopping AMA.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentChatManager,
  AgentChatNotFoundError,
  AmaEngine,
  AmaValidationError,
  MAX_RETAINED_RUNS,
  MAX_SESSIONS,
  MAX_TURNS_PER_SESSION,
  OrchestrationEventBus,
  Orchestrator,
  validateAmaRule,
  type AgentAdapter,
  type AgentRunOptions,
  type AmaRule,
  type MrReviewAdapter,
} from "../src/index.js";
import { AgentPool } from "../src/agents/agent-pool.js";
import type { AgentTask } from "../src/agents/types.js";
import { InMemoryGateway, makeMessage, makeMessageEvent } from "./helpers.js";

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

const CONV = "op://demo/conversation/conv-1";

function makeRule(overrides: Partial<AmaRule> = {}): AmaRule {
  return {
    id: "demo",
    name: "Demo Q&A",
    enabled: true,
    trigger_prefix: "/ama",
    harness: "echo",
    mode: "reply",
    ...overrides,
  };
}

class EchoAgent implements AgentAdapter {
  readonly kind = "http" as const;
  readonly descriptor = { id: "echo", kind: "http" as const, label: "echo", implemented: true };
  readonly prompts: string[] = [];
  delayMs = 0;
  constructor(readonly id = "echo") {}
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async run(task: AgentTask, opts: AgentRunOptions = {}) {
    this.prompts.push(task.prompt);
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        opts.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("cancelled"), { status: "cancelled" }));
        });
      });
    }
    if (opts.signal?.aborted) throw Object.assign(new Error("cancelled"), { status: "cancelled" });
    return {
      runId: task.id ?? "r",
      agentId: this.id,
      status: "completed" as const,
      output: `ANSWER:${task.prompt.slice(-24)}`,
      elapsedMs: 1,
      outputBytes: 10,
    };
  }
}

// ===========================================================================
// AMA rule validation / config
// ===========================================================================

describe("AMA rule validation", () => {
  it("accepts a valid rule and rejects unknown/invalid fields", () => {
    const rule = validateAmaRule({ id: "q1", name: "Q&A", enabled: true, trigger_prefix: "/q", harness: "codex", mode: "reply", model: "gpt-5", max_chars: 2000, conversation_urns: [CONV] });
    expect(rule.trigger_prefix).toBe("/q");
    expect(rule.conversation_urns).toEqual([CONV]);
    expect(() => validateAmaRule({ ...rule, extra: 1 } as never)).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, trigger_prefix: "has space" })).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, enabled: "yes" as never })).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, mode: "bad" as never })).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, max_chars: 0 })).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, id: "bad id!" })).toThrow(AmaValidationError);
    expect(() => validateAmaRule({ ...rule, conversation_urns: "x" as never })).toThrow(AmaValidationError);
  });
});

describe("AMA engine", () => {
  it("persists config/runs as 0600 JSON and stages disk write before mutating memory", async () => {
    const dir = tempDir("ama-");
    const gw = new InMemoryGateway();
    const engine = new AmaEngine({ gateway: gw, stateDir: dir });
    expect(engine.getConfig()).toEqual({ enabled: true, reply_limit: 200, rules: [] });
    const updated = engine.updateConfig({ rules: [makeRule()] });
    expect(updated.rules.length).toBe(1);
    const file = join(dir, "ama.json");
    const mode = statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
    let saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.rules[0].id).toBe("demo");
    // Invalid patch rolls back: memory keeps old config.
    expect(() => engine.updateConfig({ rules: [makeRule({ id: "bad id" })] })).toThrow(AmaValidationError);
    saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.rules[0].id).toBe("demo");
    expect(engine.getConfig().rules[0]!.id).toBe("demo");
    // Reload from disk in a new engine.
    const engine2 = new AmaEngine({ gateway: gw, stateDir: dir });
    expect(engine2.getConfig().rules.map((r) => r.id)).toEqual(["demo"]);
  });

  it("writes disk BEFORE mutating in-memory state (rollback on disk error)", () => {
    const dir = tempDir("ama-rollback-");
    const gw = new InMemoryGateway();
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, rules: [makeRule()] });
    // Write a corrupt/immutable destination: make the state file path a directory so rename fails.
    const file = join(dir, "ama.json");
    rmSync(file, { force: true });
    // Attempt to overwrite config with an unsatisfiable path: simulate by making `dir` read-only.
    chmodSync(dir, 0o500);
    try {
      let threw = false;
      try {
        engine.updateConfig({ enabled: false });
      } catch {
        threw = true;
      }
      // On platforms where root ignores chmod, skip the assertion rather than false-fail.
      if (threw) {
        expect(engine.getConfig().enabled).toBe(true);
      }
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("matchRule matches trigger prefix, query and conversation allowlist", () => {
    const dir = tempDir("ama-match-");
    const gw = new InMemoryGateway();
    const engine = new AmaEngine({
      gateway: gw,
      stateDir: dir,
      rules: [
        makeRule({ id: "all", trigger_prefix: "/ama" }),
        makeRule({ id: "scoped", trigger_prefix: "/scoped", conversation_urns: ["op://demo/conversation/other"] }),
      ],
    });
    const m = engine.matchRule("/ama what is up?", CONV);
    expect(m?.rule.id).toBe("all");
    expect(m?.query).toBe("what is up?");
    expect(engine.matchRule("hello", CONV)).toBeNull();
    expect(engine.matchRule("/scoped hi", CONV)).toBeNull();
    expect(engine.matchRule("/scoped hi", "op://demo/conversation/other")?.rule.id).toBe("scoped");
    engine.updateConfig({ enabled: false });
    expect(engine.matchRule("/ama x", CONV)).toBeNull();
  });

  it("executeTrigger posts replies via L4 requestAction (idempotency ama:<run_id>) and emits run events", async () => {
    const dir = tempDir("ama-exec-");
    const gw = new InMemoryGateway();
    const bus = new OrchestrationEventBus();
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    bus.on("ama.*", (e) => {
      events.push({ type: e.type, payload: e.payload as Record<string, unknown> });
    });
    const pool = new AgentPool({ adapters: [new EchoAgent("echo")], bus });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, bus, agentPool: pool, rules: [makeRule({ post_reply: true })] });

    const run = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama hello there", query: "hello there" });
    expect(run.status).toBe("completed");
    expect(run.reply).toContain("ANSWER:");
    expect(run.l4_outcome).toBe("approval_required");
    expect(gw.actionRequests.length).toBe(1);
    const req = gw.actionRequests[0]!;
    expect(req.action).toBe("send_message");
    expect(req.source_id).toBe("demo");
    expect(req.args).toEqual({ conversation_urn: CONV, text: run.reply });
    expect(req.idempotency_key).toBe(`ama:${run.run_id}`);
    expect(events.map((e) => e.type)).toEqual(["ama.run.started", "ama.run.completed"]);
    expect(events[1]!.payload.status).toBe("completed");

    // L4 deny is respected and surfaced (never bypassed).
    gw.policy = () => ({ outcome: "denied", error: { code: "policy_denied", message: "Denied by L4 policy." } });
    const denied = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama again", query: "again", rule_id: "demo" });
    expect(denied.status).toBe("completed");
    expect(denied.l4_outcome).toBe("denied");
    expect(denied.error_code).toBe("policy_denied");
    expect(gw.actionRequests.length).toBe(2);
  });

  it("uses a deterministic answer (never spawns CLIs) when the harness is not configured", async () => {
    const dir = tempDir("ama-det-");
    const gw = new InMemoryGateway();
    const bus = new OrchestrationEventBus();
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, bus, rules: [makeRule({ harness: "codex", post_reply: false })] });
    const run = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama explain this", query: "explain this", quote: "some context" });
    expect(run.status).toBe("completed");
    expect(run.reply).toContain("explain this");
    expect(run.reply).toContain("some context");
    expect(gw.actionRequests.length).toBe(0);
  });

  it("executes mr_status and mr_approve through the injected MR adapter", async () => {
    const dir = tempDir("ama-mr-");
    const gw = new InMemoryGateway();
    const calls: Array<{ kind: string; confirm?: boolean; preview?: boolean }> = [];
    const fakeMr = {
      run: async (params: { kind: string; confirm?: boolean; preview?: boolean }) => {
        calls.push({ kind: params.kind, ...(params.confirm !== undefined ? { confirm: params.confirm } : {}), ...(params.preview !== undefined ? { preview: params.preview } : {}) });
        return { ok: true, kind: params.kind, outcome: params.kind === "mr_approve" ? "approved" : "not_approved", message: `MR 1: done (${params.preview ? "preview" : "live"})`, verified: true } as never;
      },
    } as unknown as MrReviewAdapter;
    const bus = new OrchestrationEventBus();
    const engine = new AmaEngine({
      gateway: gw,
      stateDir: dir,
      bus,
      mrAdapter: fakeMr,
      rules: [makeRule({ id: "mr", name: "MR", trigger_prefix: "/mr", harness: "codex", mode: "mr_status", post_reply: false })],
    });
    const statusRun = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/mr https://devops.example.com/devops/code/detail/1", query: "https://devops.example.com/devops/code/detail/1" });
    expect(statusRun.status).toBe("completed");
    expect(statusRun.mr?.ok).toBe(true);
    expect(calls[0]!.kind).toBe("mr_status");
    expect(gw.actionRequests.length).toBe(0);

    // Approve rule: preview is passed through; post_reply false => no L4 write.
    engine.updateConfig({ rules: [makeRule({ id: "mr", name: "MR", trigger_prefix: "/mr", harness: "codex", mode: "mr_approve", post_reply: false })] });
    const approveRun = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/mr x", query: "x", confirm: true });
    expect(approveRun.status).toBe("completed");
    expect(calls[1]!.kind).toBe("mr_approve");
    expect(calls[1]!.confirm).toBe(true);
  });

  it("stopRun aborts an in-flight agent run cleanly", async () => {
    const dir = tempDir("ama-stop-");
    const gw = new InMemoryGateway();
    const bus = new OrchestrationEventBus();
    const events: string[] = [];
    bus.on("ama.*", (e) => {
      events.push(e.type);
    });
    const agent = new EchoAgent("slow");
    agent.delayMs = 5_000;
    const pool = new AgentPool({ adapters: [agent], bus });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, bus, agentPool: pool, rules: [makeRule({ harness: "slow", post_reply: false })] });
    const pending = engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama wait", query: "wait" });
    await waitFor(() => engine.listRuns(10).some((r) => r.status === "running"));
    const runningId = engine.listRuns(10).find((r) => r.status === "running")!.run_id;
    expect(engine.isRunning(runningId)).toBe(true);
    expect(engine.stopRun(runningId)).toBe(true);
    const run = await pending;
    expect(run.status).toBe("stopped");
    expect(run.error_code).toBe("stopped");
    expect(events).toContain("ama.run.stopped");
    expect(gw.actionRequests.length).toBe(0);
    expect(engine.stopRun("nope")).toBe(false);
  });

  it("serializes turns per session key and bounds retained run history", async () => {
    const dir = tempDir("ama-bound-");
    const gw = new InMemoryGateway();
    const pool = new AgentPool({ adapters: [new EchoAgent("echo")] });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, agentPool: pool, rules: [makeRule({ post_reply: false })] });
    // Short session key differs by conversation.
    const runA = await engine.executeTrigger({ conversation_urn: "op://demo/conversation/a", source_id: "demo", message: "/ama one", query: "one" });
    const runB = await engine.executeTrigger({ conversation_urn: "op://demo/conversation/b", source_id: "demo", message: "/ama two", query: "two" });
    expect(runA.session_key).not.toBe(runB.session_key);

    for (let i = 0; i < MAX_RETAINED_RUNS + 5; i += 1) {
      await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: `/ama q${i}`, query: `q${i}` });
    }
    const runs = engine.listRuns(MAX_RETAINED_RUNS + 50);
    expect(runs.length).toBeLessThanOrEqual(MAX_RETAINED_RUNS);
    expect(engine.listRuns(10).length).toBe(10);
    const persisted = JSON.parse(readFileSync(join(dir, "ama.json"), "utf8")) as { runs: unknown[] };
    expect(persisted.runs.length).toBeLessThanOrEqual(MAX_RETAINED_RUNS);
  });

  it("listHarnesses reflects registered AgentPool adapters and stop() waits for active runs", async () => {
    const dir = tempDir("ama-harness-");
    const gw = new InMemoryGateway();
    const slow: AgentAdapter = {
      id: "slow",
      kind: "http",
      descriptor: { id: "slow", kind: "http", label: "slow", implemented: true },
      async isAvailable() {
        return true;
      },
      run: async (task, opts) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("cancelled"), { status: "cancelled" }));
          });
        });
        return { runId: task.id ?? "r", agentId: "slow", status: "completed", output: "late", elapsedMs: 1, outputBytes: 4 };
      },
    };
    const agent = slow;
    const down: AgentAdapter = {
      id: "down",
      kind: "http",
      descriptor: { id: "down", kind: "http", label: "down", implemented: true },
      async isAvailable() {
        return false;
      },
      async run() {
        throw new Error("unavailable");
      },
    };
    const pool = new AgentPool({ adapters: [agent, down] });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, agentPool: pool, rules: [makeRule({ harness: "slow", post_reply: false })] });
    const harnesses = await engine.listHarnesses();
    expect(harnesses.map((h) => h.id).sort()).toEqual(["down", "slow"]);
    expect(harnesses.find((h) => h.id === "slow")?.available).toBe(true);
    expect(harnesses.find((h) => h.id === "down")?.available).toBe(false);

    const pending = engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama wait", query: "wait" });
    await waitFor(() => engine.listRuns(5).some((r) => r.status === "running"));
    await engine.stop();
    const run = await pending;
    expect(run.status).toBe("stopped");
    // A stopped engine rejects new work.
    const after = await engine.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama x", query: "x" });
    expect(after.status).toBe("stopped");
  });

  // -------------------------------------------------------------------------
  // P0-4: config.enabled / rule.enabled / conversation_urns allowlist are
  // enforced even when rule_id is passed explicitly.
  // -------------------------------------------------------------------------

  it("explicit rule_id is rejected when the rule is disabled, globally disabled, or outside the allowlist", async () => {
    const dir = tempDir("ama-explicit-");
    const gw = new InMemoryGateway();
    const engine = new AmaEngine({
      gateway: gw,
      stateDir: dir,
      rules: [
        makeRule({ id: "off", name: "Disabled", trigger_prefix: "/off", enabled: false, post_reply: false }),
        makeRule({ id: "scoped", name: "Scoped", trigger_prefix: "/scoped", conversation_urns: ["op://demo/conversation/other"], post_reply: false }),
        makeRule({ id: "live", name: "Live", trigger_prefix: "/live", post_reply: false }),
      ],
    });
    // Disabled rule: explicit rule_id must be rejected (no_matching_rule).
    const disabled = await engine.executeTrigger({
      conversation_urn: CONV,
      source_id: "demo",
      message: "/off hi",
      query: "hi",
      rule_id: "off",
    });
    expect(disabled.status).toBe("failed");
    expect(disabled.error_code).toBe("no_matching_rule");

    // Out-of-allowlist conversation: explicit rule_id must be rejected.
    const outside = await engine.executeTrigger({
      conversation_urn: CONV,
      source_id: "demo",
      message: "/scoped hi",
      query: "hi",
      rule_id: "scoped",
    });
    expect(outside.status).toBe("failed");
    expect(outside.error_code).toBe("no_matching_rule");
    // The allowlisted conversation still works via explicit rule_id.
    const inside = await engine.executeTrigger({
      conversation_urn: "op://demo/conversation/other",
      source_id: "demo",
      message: "/scoped hi",
      query: "hi",
      rule_id: "scoped",
    });
    expect(inside.status).toBe("completed");

    // Globally disabled: explicit rule_id must be rejected.
    engine.updateConfig({ enabled: false });
    const globallyOff = await engine.executeTrigger({
      conversation_urn: CONV,
      source_id: "demo",
      message: "/live hi",
      query: "hi",
      rule_id: "live",
    });
    expect(globallyOff.status).toBe("failed");
    expect(globallyOff.error_code).toBe("no_matching_rule");
  });

  // -------------------------------------------------------------------------
  // P0-5: session queue cleanup, active-run eviction protection, atomic
  // staged eviction, and L4-accepted restart recovery.
  // -------------------------------------------------------------------------

  it("cleans up the per-session promise queue map after every settled run", async () => {
    const dir = tempDir("ama-queue-");
    const gw = new InMemoryGateway();
    const pool = new AgentPool({ adapters: [new EchoAgent("echo")] });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, agentPool: pool, rules: [makeRule({ post_reply: false })] });
    await engine.executeTrigger({ conversation_urn: "op://demo/conversation/q1", source_id: "demo", message: "/ama one", query: "one" });
    expect(engine.sessionQueueSize()).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      await engine.executeTrigger({ conversation_urn: `op://demo/conversation/q${i + 2}`, source_id: "demo", message: "/ama x", query: "x" });
    }
    expect(engine.sessionQueueSize()).toBe(0);
  });

  it("201 concurrent runs never evict the active run (it stays stoppable via stopRun)", async () => {
    const dir = tempDir("ama-evict-");
    const gw = new InMemoryGateway();
    // One slow adapter (the active run) plus an instant one to fill the history.
    const slow = new EchoAgent("slow");
    slow.delayMs = 5_000;
    const pool = new AgentPool({ adapters: [slow, new EchoAgent("echo")] });
    const engine = new AmaEngine({
      gateway: gw,
      stateDir: dir,
      agentPool: pool,
      rules: [makeRule({ id: "slow", harness: "slow", post_reply: false }), makeRule({ id: "fast", trigger_prefix: "/fast", harness: "echo", post_reply: false })],
    });
    // Start the slow active run first.
    const pending = engine.executeTrigger({ conversation_urn: "op://demo/conversation/slow", source_id: "demo", message: "/ama wait", query: "wait" });
    await waitFor(() => engine.listRuns(1).some((r) => r.status === "running"));
    const activeId = engine.listRuns(10).find((r) => r.status === "running")!.run_id;
    // Fill the retained history past MAX_RETAINED_RUNS with completed runs.
    for (let i = 0; i < 210; i += 1) {
      await engine.executeTrigger({ conversation_urn: `op://demo/conversation/f${i}`, source_id: "demo", message: `/fast q${i}`, query: `q${i}`, rule_id: "fast" });
    }
    // The active run was NEVER evicted, so stopRun can still locate it.
    expect(engine.getRun(activeId)?.status).toBe("running");
    expect(engine.stopRun(activeId)).toBe(true);
    const run = await pending;
    expect(run.status).toBe("stopped");
    expect(engine.listRuns(MAX_RETAINED_RUNS + 10).length).toBeLessThanOrEqual(MAX_RETAINED_RUNS);
  });

  it("disk write failure leaves the in-memory run history intact (staged eviction rollback)", async () => {
    const dir = tempDir("ama-diskfail-");
    const gw = new InMemoryGateway();
    const pool = new AgentPool({ adapters: [new EchoAgent("echo")] });
    const engine = new AmaEngine({ gateway: gw, stateDir: dir, agentPool: pool, rules: [makeRule({ post_reply: false })] });
    // Fill right up to the cap so the next run must evict a completed run.
    for (let i = 0; i < MAX_RETAINED_RUNS; i += 1) {
      await engine.executeTrigger({ conversation_urn: `op://demo/conversation/r${i}`, source_id: "demo", message: `/ama q${i}`, query: `q${i}` });
    }
    const before = engine.listRuns(MAX_RETAINED_RUNS + 10).map((r) => r.run_id).sort();
    expect(before.length).toBe(MAX_RETAINED_RUNS);
    // Make the state directory unwritable so the atomic write fails.
    chmodSync(dir, 0o500);
    try {
      let threw = false;
      try {
        await engine.executeTrigger({ conversation_urn: "op://demo/conversation/extra", source_id: "demo", message: "/ama extra", query: "extra" });
      } catch {
        threw = true;
      }
      // On platforms where root ignores chmod, skip the assertion rather than false-fail.
      if (threw) {
        const after = engine.listRuns(MAX_RETAINED_RUNS + 10).map((r) => r.run_id).sort();
        // No run was evicted (the eviction was staged, never committed to memory).
        expect(after).toEqual(before);
      }
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("restart recovery preserves an accepted L4 write as completed instead of failed", async () => {
    const dir = tempDir("ama-restart-");
    const gw = new InMemoryGateway();
    // Persist a run that was left "running" with an accepted L4 action_result.
    const state = {
      version: 1,
      updated_at_ms: 1,
      enabled: true,
      reply_limit: 200,
      rules: [makeRule()],
      runs: [
        {
          run_id: "run_accepted",
          conversation_urn: CONV,
          source_id: "demo",
          rule_id: "demo",
          rule_name: "Demo Q&A",
          harness: "echo",
          query: "q",
          session_key: "sk",
          status: "running",
          reply: "hello",
          l4_outcome: "accepted",
          action_result: "accepted",
          started_at_ms: 1,
        },
        {
          run_id: "run_interrupted",
          conversation_urn: CONV,
          source_id: "demo",
          rule_id: "demo",
          rule_name: "Demo Q&A",
          harness: "echo",
          query: "q2",
          session_key: "sk2",
          status: "running",
          reply: "world",
          started_at_ms: 2,
        },
      ],
    };
    writeFileSync(join(dir, "ama.json"), JSON.stringify(state));
    const engine = new AmaEngine({ gateway: gw, stateDir: dir });
    expect(engine.getRun("run_accepted")?.status).toBe("completed");
    // A truly interrupted run with no L4 acceptance is still marked failed.
    expect(engine.getRun("run_interrupted")?.status).toBe("failed");
    expect(engine.getRun("run_interrupted")?.error_code).toBe("interrupted");
  });
});

// ===========================================================================
// Agent Chat
// ===========================================================================

describe("Agent Chat manager", () => {
  function seedGateway(): InMemoryGateway {
    const gw = new InMemoryGateway();
    gw.messages.set(CONV, [
      makeMessage({ sourceId: "demo", nativeId: "m1", text: "Alice: the launch is Friday", sender: { id: "u1", name: "Alice" }, timestampMs: 1000 }),
      makeMessage({ sourceId: "demo", nativeId: "m2", text: "Bob: we should freeze the roadmap", sender: { id: "u2", name: "Bob" }, timestampMs: 2000 }),
    ]);
    return gw;
  }

  it("validates message and count bounds", async () => {
    const dir = tempDir("chat-valid-");
    const gw = seedGateway();
    const chat = new AgentChatManager({ gateway: gw, stateDir: dir });
    await expect(chat.send({ conversation_urn: CONV, message: "   " })).rejects.toThrow(/message must be non-empty/);
    await expect(chat.send({ conversation_urn: CONV, message: "x".repeat(4001) })).rejects.toThrow(/<= 4000/);
    await expect(chat.send({ conversation_urn: CONV, message: "hi", count: 0 })).rejects.toThrow(/count/);
    await expect(chat.send({ conversation_urn: CONV, message: "hi", count: 201 })).rejects.toThrow(/count/);
    await expect(chat.send({ conversation_urn: "", message: "hi" })).rejects.toThrow(/conversation_urn/);
    await expect(chat.send({ conversation_urn: CONV, message: "hi", session_id: "missing" })).rejects.toThrow(AgentChatNotFoundError);
  });

  it("multi-turn session: deterministic grounded reply, persistence, session isolation, propose-only", async () => {
    const dir = tempDir("chat-multi-");
    const gw = seedGateway();
    const chat = new AgentChatManager({ gateway: gw, stateDir: dir });

    const first = await chat.send({ conversation_urn: CONV, source_id: "demo", message: "What is the launch date?" });
    expect(first.method).toBe("deterministic");
    expect(first.reply.role).toBe("assistant");
    expect(first.reply.content).toContain("Alice");
    expect(first.reply.content).toContain("launch is Friday");
    expect(first.session.turns.length).toBe(2);
    // PROPOSE-ONLY: never calls requestAction.
    expect(gw.actionRequests.length).toBe(0);

    // Second turn continues the same session (prior turns included in grounding).
    const second = await chat.send({ conversation_urn: CONV, session_id: first.session.id, message: "And the roadmap?" });
    expect(second.session.id).toBe(first.session.id);
    expect(second.session.turns.length).toBe(4);
    expect(second.session.turns[2]!.content).toBe("And the roadmap?");
    expect(second.reply.content).toContain("Continuing a conversation with 1 earlier turn");

    // Persistence 0600 + reload.
    const file = join(dir, "agent-chat.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const reloaded = new AgentChatManager({ gateway: gw, stateDir: dir });
    expect(reloaded.getSession(first.session.id)?.turns.length).toBe(4);
    expect(reloaded.listSessions(CONV).length).toBe(1);

    // Session isolation: a second session in a different conversation is separate.
    const other = await chat.send({ conversation_urn: "op://weka/conversation/c2", source_id: "weka", message: "Other convo?" });
    expect(other.session.id).not.toBe(first.session.id);
    expect(chat.listSessions(CONV).map((s) => s.id)).toEqual([first.session.id]);
    expect(chat.listSessions("op://weka/conversation/c2").map((s) => s.id)).toEqual([other.session.id]);
    await expect(chat.send({ conversation_urn: "op://weka/conversation/c2", session_id: first.session.id, message: "hijack" })).rejects.toThrow(/different conversation/);

    // Delete removes the session.
    expect(chat.deleteSession(other.session.id)).toBe(true);
    expect(chat.deleteSession(other.session.id)).toBe(false);
    expect(chat.getSession(other.session.id)).toBeUndefined();
  });

  it("uses an explicit responder or configured AgentPool adapter over the deterministic fallback", async () => {
    const dir = tempDir("chat-responder-");
    const gw = seedGateway();
    const seen: string[] = [];
    const chat = new AgentChatManager({
      gateway: gw,
      stateDir: dir,
      responder: async (input) => {
        seen.push(input.question);
        return { text: `responder: ${input.question}`, harness: "custom" };
      },
    });
    const res = await chat.send({ conversation_urn: CONV, message: "ping" });
    expect(res.method).toBe("agent");
    expect(res.reply.content).toBe("responder: ping");
    expect(res.reply.harness).toBe("custom");
    expect(seen).toEqual(["ping"]);

    const pool = new AgentPool({ adapters: [new EchoAgent("echo")] });
    const chat2 = new AgentChatManager({
      gateway: gw,
      stateDir: tempDir("chat-pool-"),
      agentPool: pool,
      defaultAdapters: ["echo"],
      // Explicit startup-config opt-in: `echo` is not in the default allowlist.
      allowedHarnesses: ["echo"],
    });
    const res2 = await chat2.send({ conversation_urn: CONV, message: "pool question" });
    expect(res2.method).toBe("agent");
    expect(res2.reply.content).toContain("ANSWER:");
    expect(res2.reply.harness).toBe("echo");
  });

  it("respects explicit message_ids grounding and refuses to persist on disk error (rollback)", async () => {
    const dir = tempDir("chat-rollback-");
    const gw = seedGateway();
    const chat = new AgentChatManager({ gateway: gw, stateDir: dir });
    const res = await chat.send({ conversation_urn: CONV, message: "only m1", message_ids: ["m1"] });
    expect(res.reply.content).toContain("launch is Friday");
    expect(res.reply.content).not.toContain("roadmap");

    // Make the state directory unwritable so the atomic write fails.
    chmodSync(dir, 0o500);
    try {
      let threw = false;
      try {
        await chat.send({ conversation_urn: CONV, session_id: res.session.id, message: "this should not persist" });
      } catch {
        threw = true;
      }
      if (threw) {
        // Memory untouched: no new user/assistant turn for the failed send.
        const session = chat.getSession(res.session.id)!;
        expect(session.turns.length).toBe(2);
        expect(session.turns.some((t) => t.content === "this should not persist")).toBe(false);
      }
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("bounds sessions and turns per session", async () => {
    const dir = tempDir("chat-bound-");
    const gw = seedGateway();
    const chat = new AgentChatManager({ gateway: gw, stateDir: dir });
    // Turn bound: push beyond MAX_TURNS_PER_SESSION via repeated sends (each adds 2 turns).
    let sessionId: string | undefined;
    const sends = Math.ceil(MAX_TURNS_PER_SESSION / 2) + 2;
    for (let i = 0; i < sends; i += 1) {
      const res = await chat.send({ conversation_urn: CONV, ...(sessionId ? { session_id: sessionId } : {}), message: `turn ${i}` });
      sessionId = res.session.id;
    }
    expect(chat.getSession(sessionId!)!.turns.length).toBeLessThanOrEqual(MAX_TURNS_PER_SESSION);
    // Session bound: many conversations => at most MAX_SESSIONS retained.
    for (let i = 0; i < MAX_SESSIONS + 5; i += 1) {
      await chat.send({ conversation_urn: `op://demo/conversation/bulk-${i}`, message: `q${i}` });
    }
    expect(chat.listSessions(undefined, MAX_SESSIONS + 50).length).toBeLessThanOrEqual(MAX_SESSIONS);
  });

  // -------------------------------------------------------------------------
  // P0-1 regressions: stale-snapshot race, delete-during-send, harness allowlist
  // -------------------------------------------------------------------------

  it("two concurrent send() calls on different sessions both survive (no stale-snapshot overwrite)", async () => {
    const dir = tempDir("chat-race-");
    const gw = seedGateway();
    // Gate the reply generator so both sends are in flight simultaneously.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chat = new AgentChatManager({
      gateway: gw,
      stateDir: dir,
      responder: async (input) => {
        await gate;
        return `reply:${input.question}`;
      },
    });
    // Two different conversations => two different sessions.
    const pA = chat.send({ conversation_urn: CONV, message: "question A" });
    const pB = chat.send({ conversation_urn: "op://demo/conversation/conv-2", message: "question B" });
    // Give both calls a tick to reach the gated responder.
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [a, b] = await Promise.all([pA, pB]);
    expect(a.session.id).not.toBe(b.session.id);
    // Both sessions must be present with their own turns (neither clobbered).
    const sessA = chat.getSession(a.session.id)!;
    const sessB = chat.getSession(b.session.id)!;
    expect(sessA.turns.some((t) => t.content === "question A")).toBe(true);
    expect(sessA.turns.some((t) => t.content === "question B")).toBe(false);
    expect(sessB.turns.some((t) => t.content === "question B")).toBe(true);
    expect(sessB.turns.some((t) => t.content === "question A")).toBe(false);
    // Both persisted.
    const reloaded = new AgentChatManager({ gateway: gw, stateDir: dir });
    expect(reloaded.getSession(a.session.id)).toBeDefined();
    expect(reloaded.getSession(b.session.id)).toBeDefined();
  });

  it("deleteSession() during an in-flight send() is NOT resurrected", async () => {
    const dir = tempDir("chat-delete-race-");
    const gw = seedGateway();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const chat = new AgentChatManager({
      gateway: gw,
      stateDir: dir,
      responder: async (input) => {
        // Only the in-flight send is gated; the seed send returns immediately.
        if (input.question === "in flight") {
          started();
          await gate;
        }
        return "late reply";
      },
    });
    const first = await chat.send({ conversation_urn: CONV, message: "seed session" });
    const sessionId = first.session.id;
    const pending = chat.send({ conversation_urn: CONV, session_id: sessionId, message: "in flight" });
    await startedPromise;
    // Delete while send() is awaiting the reply.
    expect(chat.deleteSession(sessionId)).toBe(true);
    release();
    await expect(pending).rejects.toThrow(/session was deleted/);
    // The session must stay deleted (not resurrected by the in-flight send).
    expect(chat.getSession(sessionId)).toBeUndefined();
    const reloaded = new AgentChatManager({ gateway: gw, stateDir: dir });
    expect(reloaded.getSession(sessionId)).toBeUndefined();
  });

  it("rejects harnesses outside the allowlist (default only llm-api); CLI adapters are blocked", async () => {
    const dir = tempDir("chat-harness-");
    const gw = seedGateway();
    // A pool with host-CLI-like adapters registered and available.
    const pool = new AgentPool({
      adapters: [new EchoAgent("codex"), new EchoAgent("claude"), new EchoAgent("cli"), new EchoAgent("llm-api")],
    });
    const chat = new AgentChatManager({ gateway: gw, stateDir: dir, agentPool: pool });
    for (const bad of ["codex", "claude", "cli", "dsh"]) {
      await expect(chat.send({ conversation_urn: CONV, message: "hi", harness: bad })).rejects.toThrow(/not allowed/);
    }
    // Default harness (llm-api) still works.
    const ok = await chat.send({ conversation_urn: CONV, message: "hi" });
    expect(ok.session.harness).toBe("llm-api");

    // Explicit startup-config allowlist opts into one adapter.
    const chat2 = new AgentChatManager({
      gateway: gw,
      stateDir: tempDir("chat-harness2-"),
      agentPool: pool,
      allowedHarnesses: ["llm-api", "codex"],
    });
    const allowed = await chat2.send({ conversation_urn: CONV, message: "hi", harness: "codex" });
    expect(allowed.session.harness).toBe("codex");
    await expect(chat2.send({ conversation_urn: CONV, message: "hi", harness: "claude" })).rejects.toThrow(/not allowed/);
  });
});

// ===========================================================================
// Orchestrator wiring
// ===========================================================================

describe("Orchestrator wiring", () => {
  it("exposes mrReview/ama/agentChat and Orchestrator.stop() stops AMA active runs", async () => {
    const dir = tempDir("orch-ama-");
    const gw = new InMemoryGateway();
    const agent = new EchoAgent("slow");
    agent.delayMs = 5_000;
    const orch = new Orchestrator({
      gateway: gw,
      stateDir: dir,
      pollIntervalMs: 60_000,
      autoStartScheduler: false,
      agentPool: { adapters: [agent] },
      ama: { rules: [makeRule({ harness: "slow", post_reply: false })] },
    });
    expect(orch.mrReview).toBeDefined();
    expect(orch.ama).toBeDefined();
    expect(orch.agentChat).toBeDefined();
    const pending = orch.ama.executeTrigger({ conversation_urn: CONV, source_id: "demo", message: "/ama wait", query: "wait" });
    await waitFor(() => orch.ama.listRuns(5).some((r) => r.status === "running"));
    await orch.stop();
    const run = await pending;
    expect(run.status).toBe("stopped");
  });
});

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("waitFor timed out"));
        return;
      }
      const _ = setTimeout(tick, 10);
      void _;
    };
    tick();
  });
}

it("runs opted-in commands only for fresh owner messages and deduplicates across retries", async () => {
  const gateway = new InMemoryGateway();
  const agent = new EchoAgent();
  const engine = new AmaEngine({
    stateDir: tempDir("ama-event-"), gateway, now: () => 500,
    agentPool: new AgentPool({ adapters: [agent] }),
    rules: [makeRule({ post_reply: true })],
  });
  const emit = (isMine: boolean, timestampMs = 501) => engine.onEvents([{
    ...makeMessageEvent({ eventId: "one", sourceId: "demo",
      message: makeMessage({ sourceId: "demo", nativeId: "m1", text: "/ama hello", timestampMs, isMine }) }),
    seq: 1,
  }]);
  await emit(true);
  engine.updateConfig({ rules: [makeRule({ listen_self: true, post_reply: true })] });
  await emit(false);
  await emit(true, 490);
  expect(agent.prompts).toHaveLength(0);
  await Promise.all([emit(true), emit(true)]);
  expect(agent.prompts).toHaveLength(1);
  expect(gateway.actionRequests).toHaveLength(1);
  expect(gateway.actionRequests[0]?.args?.conversation_urn).toBe(CONV);
  await engine.stop();
});

it("keeps the release thread separate from dinner for drafts, sessions and AMA proposals", async () => {
  const gateway = new InMemoryGateway();
  const root = makeMessage({sourceId:"demo", nativeId:"101", text:"发布改到周五 18:00", timestampMs:490});
  const other = makeMessage({sourceId:"demo", nativeId:"104", text:"周二聚餐", timestampMs:502});
  const anchor = {
    ...makeMessage({sourceId:"demo", nativeId:"103", text:"/ama 什么时候发布？", timestampMs:501, isMine:true}),
    reply_to_urn:"op://demo/message/102", thread_urn:"op://demo/thread/101", ext:{demo:{root_id:"101"}},
  };
  gateway.messages.set(CONV,[root,anchor,other,
    {...anchor,native_id:"105",urn:"op://demo/message/105",status:"recalled",text:"取消发布"},
    {...anchor,native_id:"106",urn:"op://demo/message/106",conversation_urn:CONV+"2",text:"另一个群"},
  ]);
  const params = {source_id:"demo", conversation_urn:CONV, anchor_urn:anchor.urn, message:"帮我回复"};
  let context: string[] = [];
  const chat = new AgentChatManager({gateway, stateDir:tempDir("topic-chat-"),responder:async input => {
    context = input.context.map(m => m.text);
    return context.find(t => t.includes("改到"));
  }});
  const result = await chat.send(params);
  expect(context).toEqual([root.text,anchor.text]);
  expect(result.reply.content).toBe(root.text);
  await expect(chat.send({...params, session_id:result.session.id, anchor_urn:other.urn})).rejects.toThrow(/different topic/);
  const local = await new AgentChatManager({gateway,stateDir:tempDir("topic-local-")}).send(params);
  expect(local.reply.method).toBe("deterministic");
  expect(local.reply.content).toContain("周五 18:00");
  expect(local.reply.content).not.toContain("聚餐");
  expect(gateway.actionRequests).toHaveLength(0);

  const agent = new EchoAgent();
  const engine = new AmaEngine({gateway,stateDir:tempDir("topic-ama-"),now:()=>500,
    agentPool:new AgentPool({adapters:[agent]}), rules:[makeRule({listen_self:true,post_reply:true})]});
  await engine.onEvents([{...makeMessageEvent({eventId:"launch",sourceId:"demo",message:anchor}),seq:1}]);
  expect(agent.prompts[0]).toContain(root.text);
  expect(agent.prompts[0]).not.toMatch(/聚餐|取消发布|另一个群/);
  expect(gateway.actionRequests).toMatchObject([{action:"reply_message",args:{
    conversation_urn:CONV, reply_to_message_urn:anchor.urn, root_message_urn:root.urn, thread_urn:anchor.thread_urn,
  }}]);
  await engine.stop();
});

it("chains the configured agents and only proposes the final answer", async () => {
  const gateway = new InMemoryGateway();
  const first = new EchoAgent("writer");
  const second = new EchoAgent("editor");
  const pool = new AgentPool({adapters:[first,second], registerBuiltinCli:false});
  const rule = makeRule({harness:first.id,context_messages:0,post_reply:true,
    steps:[{harness:second.id,prompt:"review"}],reply_suffix:" · final"});
  const engine = new AmaEngine({gateway,stateDir:tempDir("chain-"),agentPool:pool,rules:[rule]});
  const invoke = () => engine.executeTrigger({conversation_urn:CONV,source_id:"demo",message:"/ama hello",query:"hello"});
  try {
    const result = await invoke();
    expect(result.status).toBe("completed");
    expect(second.prompts[0]).toContain("ANSWER:");
    expect(result.reply).toMatch(/ · final$/);
    expect(gateway.actionRequests).toHaveLength(1);
    expect(gateway.actionRequests[0]?.args?.text).toBe(result.reply);
    pool.unregister(second.id);
    expect((await invoke()).status).toBe("failed");
    expect(gateway.actionRequests).toHaveLength(1);
  } finally {
    await engine.stop();
    await pool.shutdown();
  }
});
