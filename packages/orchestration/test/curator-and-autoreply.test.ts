/**
 * Curator + Auto-Reply scenario tests:
 *  - Multi-source events (two completely distinct sources `source-a` and
 *    `wechat`) flow through the EXACT same Curator producing unified digests
 *    + cross-source topic graph + `memory.upsert`.
 *  - Auto-Reply `/agent` trigger proposes ONLY via `requestAction`
 *    (`actions.request`); it never calls `actions.approve`; deterministic
 *    `idempotency_key` deduplicates replays; read-only source returns
 *    `denied` cleanly; `ignoreMine` default true; source/conversation filters.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ContextEvent } from "@one-persona/protocol";

import { AutoReplyEngine, CuratorScenario, deterministicIdempotencyKey } from "../src/index.js";
import { extractTopicsFromTexts, stripJsonNoise, tokenizeTopics, cleanDigestText } from "../src/scenarios/curator.js";
import type { AgentAdapter, AgentRunResult } from "../src/agents/types.js";
import { AgentPool } from "../src/agents/agent-pool.js";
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

/** Scripted agent adapter: returns a fixed draft built from the prompt. */
class EchoAgent implements AgentAdapter {
  readonly kind = "http" as const;
  readonly descriptor = { id: "echo", kind: "http" as const, label: "echo", implemented: true };
  readonly prompts: string[] = [];
  constructor(readonly id = "echo") {}
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async run(task: { prompt: string }): Promise<AgentRunResult> {
    this.prompts.push(task.prompt);
    return {
      runId: "r",
      agentId: this.id,
      status: "completed",
      output: `DRAFT:${task.prompt.slice(0, 40)}`,
      elapsedMs: 1,
      outputBytes: 10,
    };
  }
}

describe("Curator multi-source unified pipeline", () => {
  it("source-a and wechat flow through the same Curator -> unified digests + cross-source topic graph + memory.upsert", async () => {
    const dir = tempDir("orch-cur-");
    const gw = new InMemoryGateway();
    const busEvents: Array<{ type: string; payload: unknown }> = [];
    const { OrchestrationEventBus } = await import("../src/util/bus.js");
    const bus = new OrchestrationEventBus();
    bus.onAny((e) => {
      busEvents.push({ type: e.type, payload: e.payload });
    });
    const curator2 = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000, bus });

    const mA1 = makeMessage({ sourceId: "source-a", nativeId: "a1", conversationNativeId: "ca", text: "We should discuss the Alpha roadmap launch plan", sender: { id: "alice", name: "Alice" } });
    const mA2 = makeMessage({ sourceId: "source-a", nativeId: "a2", conversationNativeId: "ca", text: "Agreed, roadmap launch is decided for Friday", sender: { id: "bob", name: "Bob" } });
    const mW1 = makeMessage({ sourceId: "wechat", nativeId: "w1", conversationNativeId: "cw", text: "Yeah the Alpha roadmap looks good to me too", sender: { id: "carol", name: "Carol" } });
    const mW2 = makeMessage({ sourceId: "wechat", nativeId: "w2", conversationNativeId: "cw", text: "Please follow up on the roadmap doc", sender: { id: "carol", name: "Carol" } });

    // Feed BOTH sources through the same subscription (fed via EventPump-like batching).
    const events: ContextEvent[] = [
      makeMessageEvent({ eventId: "e1", sourceId: "source-a", message: mA1 }),
      makeMessageEvent({ eventId: "e2", sourceId: "source-a", message: mA2 }),
      makeMessageEvent({ eventId: "e3", sourceId: "wechat", message: mW1 }),
      makeMessageEvent({ eventId: "e4", sourceId: "wechat", message: mW2 }),
    ].map((e, i) => ({ ...e, seq: i + 1 }));
    curator2.onEvents(events);

    const summary = await curator2.flush();
    expect(summary).not.toBeNull();
    expect(summary!.method).toBe("extractive");
    expect(summary!.messageCount).toBe(4);
    expect(summary!.sourceIds).toEqual(["source-a", "wechat"]); // BOTH sources unified
    expect(summary!.topics).toContain("roadmap");

    // Digest items persisted to L4 via memory.upsert (summary + decision + todo).
    expect(gw.memories.length).toBeGreaterThanOrEqual(1);
    const summaryItem = gw.memories.find((m) => m.tags?.includes("kind:summary"));
    expect(summaryItem).toBeDefined();
    expect(summaryItem!.text).toContain("Alice");
    expect(summaryItem!.text).toContain("Carol");
    expect(summaryItem!.ext?.curator).toMatchObject({
      digest_kind: "summary",
      related_urns: expect.arrayContaining([
        "op://source-a/message/a1",
        "op://wechat/message/w1",
      ]),
    });
    expect(summaryItem!.tags).toEqual(expect.arrayContaining(["origin:source-a", "origin:wechat"]));
    expect(summaryItem!.parent_urn).toMatch(/^op:\/\/(source-a|wechat)\/conversation\//);
    expect(gw.queryMemoriesSync({ query: "roadmap" }).length).toBeGreaterThanOrEqual(1);

    const kinds = new Set(gw.memories.flatMap((m) => (m.tags ?? []).filter((t) => t.startsWith("kind:"))));
    expect(kinds.has("kind:summary")).toBe(true);
    expect(kinds.has("kind:decision")).toBe(true);
    expect(kinds.has("kind:todo")).toBe(true);

    // Unified people & topic graph with cross-source topic edges.
    const graph = curator2.getGraph();
    expect(graph.nodes.some((n) => n.kind === "topic" && n.label === "roadmap")).toBe(true);
    const roadmap = graph.nodes.find((n) => n.kind === "topic" && n.label === "roadmap")!;
    expect(roadmap.sourceIds.sort()).toEqual(["source-a", "wechat"]); // cross-source!
    expect(graph.nodes.filter((n) => n.kind === "conversation")).toHaveLength(2);
    expect(graph.nodes.filter((n) => n.kind === "person").map((n) => n.label).sort()).toEqual(["Alice", "Bob", "Carol"]);
    expect(graph.edges.some((e) => e.kind === "discusses" && e.to === roadmap.id && e.sourceIds.includes("source-a"))).toBe(true);
    expect(graph.edges.some((e) => e.kind === "discusses" && e.to === roadmap.id && e.sourceIds.includes("wechat"))).toBe(true);
    const cross = curator2.getCrossSourceTopics();
    expect(cross.some((c) => c.topic === "roadmap" && c.sourceIds.sort().join(",") === "source-a,wechat")).toBe(true);

    // Query by topic returns the topic + connected nodes/edges; sourceId filter works.
    const byTopic = curator2.getGraph({ topic: "roadmap" });
    expect(byTopic.nodes.some((n) => n.id === roadmap.id)).toBe(true);
    expect(byTopic.edges.length).toBeGreaterThan(0);
    const onlyWechat = curator2.getGraph({ sourceId: "wechat" });
    expect(onlyWechat.nodes.every((n) => n.sourceIds.includes("wechat"))).toBe(true);

    // Graph persisted to stateDir/graph.json (and reloads on recreation).
    const persisted = JSON.parse(readFileSync(join(dir, "graph.json"), "utf8"));
    expect(persisted.nodes.length).toBe(graph.nodes.length);
    const reloaded = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000 });
    expect(reloaded.getGraph().nodes.length).toBe(graph.nodes.length);

    // Domain events emitted on the bus.
    const types = busEvents.map((e) => e.type);
    expect(types).toContain("analysis.digest.created");
    expect(types).toContain("analysis.graph.updated");
    await curator2.stop();
  });

  it("uses the optional AgentPool summarizer when available (JSON parsed) and falls back on failure", async () => {
    const dir = tempDir("orch-cur-");
    const gw = new InMemoryGateway();
    const agent = new EchoAgent();
    const pool = new AgentPool({ adapters: [agent] });
    // Monkey-patch the agent to return valid JSON.
    agent.run = async (task: { prompt: string }): Promise<AgentRunResult> => {
      agent.prompts.push(task.prompt);
      return {
        runId: "r",
        agentId: "echo",
        status: "completed",
        output: JSON.stringify({
          summary: "Alice and Carol aligned on the roadmap.",
          topics: ["roadmap"],
          decisions: ["ship Friday"],
          todos: ["update docs"],
        }),
        elapsedMs: 1,
        outputBytes: 20,
      };
    };
    const curator = new CuratorScenario({
      gateway: gw,
      stateDir: dir,
      batchWindowMs: 60_000,
      agentPool: pool,
      summarizerAgentId: "echo",
    });
    curator.onEvents([
      { ...makeMessageEvent({ eventId: "e1", sourceId: "source-a", message: makeMessage({ sourceId: "source-a", nativeId: "a1", text: "roadmap sync" }) }), seq: 1 },
    ]);
    const summary = await curator.flush();
    expect(summary!.method).toBe("agent");
    expect(agent.prompts[0]).toContain("roadmap sync");
    expect(gw.memories.some((m) => m.text === "Alice and Carol aligned on the roadmap.")).toBe(true);
    expect(gw.memories.some((m) => m.text === "ship Friday")).toBe(true);
    expect(gw.memories.some((m) => m.text === "update docs")).toBe(true);
    await pool.shutdown();
    await curator.stop();
  });

  it("never silently falls back to an unrelated agent when the configured summarizer is unavailable", async () => {
    const dir = tempDir("orch-cur-no-fallback-");
    const gw = new InMemoryGateway();
    const echo = new EchoAgent("echo");
    const pool = new AgentPool({ adapters: [echo] });
    // summarizerAgentId is "llm-api" (default): registered adapters only contain
    // "echo", so the curator MUST use the extractive fallback and MUST NOT run
    // any unrelated agent.
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000, agentPool: pool });
    curator.onEvents([
      { ...makeMessageEvent({ eventId: "nf1", sourceId: "source-a", message: makeMessage({ sourceId: "source-a", nativeId: "nf1", text: "roadmap planning note" }) }), seq: 1 },
    ]);
    const summary = await curator.flush();
    expect(summary).not.toBeNull();
    expect(summary!.method).toBe("extractive");
    expect(echo.prompts).toEqual([]); // no unrelated agent was ever invoked
    await pool.shutdown();
    await curator.stop();
  });

  it("doFlush restores the batch on a transient upsertMemory error and succeeds on the next flush()", async () => {
    const dir = tempDir("orch-cur-retry-");
    const gw = new InMemoryGateway();
    // Fail the first upsertMemory call, then succeed.
    let calls = 0;
    const originalUpsert = gw.upsertMemory.bind(gw);
    gw.upsertMemory = async (item) => {
      calls += 1;
      if (calls === 1) throw new Error("transient L4 error");
      return originalUpsert(item);
    };
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000 });
    const msgA = makeMessage({ sourceId: "source-a", nativeId: "ra1", conversationNativeId: "ca", text: "Alpha roadmap planning" });
    const msgB = makeMessage({ sourceId: "source-a", nativeId: "ra2", conversationNativeId: "ca", text: "Agreed roadmap is on track" });
    curator.onEvents([
      { ...makeMessageEvent({ eventId: "re1", sourceId: "source-a", message: msgA }), seq: 1 },
      { ...makeMessageEvent({ eventId: "re2", sourceId: "source-a", message: msgB }), seq: 2 },
    ]);
    expect(curator.pendingCount()).toBe(2);
    // First flush fails on the transient L4 error and REPORTS the failure.
    await expect(curator.flush()).rejects.toThrow(/transient L4 error/);
    // The batch was not dropped: it is restored back to pending.
    expect(curator.pendingCount()).toBe(2);
    expect(gw.memories.length).toBe(0);

    // A message arriving while the batch is restored must be merged AFTER it.
    const msgC = makeMessage({ sourceId: "wechat", nativeId: "rw1", conversationNativeId: "cw", text: "Follow up on roadmap doc" });
    curator.onEvents([{ ...makeMessageEvent({ eventId: "re3", sourceId: "wechat", message: msgC }), seq: 3 }]);
    expect(curator.pendingCount()).toBe(3);

    // Next flush succeeds and persists the restored + newly arrived messages.
    const summary = await curator.flush();
    expect(summary).not.toBeNull();
    expect(summary!.messageCount).toBe(3);
    expect(summary!.sourceIds.sort()).toEqual(["source-a", "wechat"]);
    expect(gw.memories.length).toBeGreaterThan(0);
    expect(curator.pendingCount()).toBe(0);
    expect(gw.queryMemoriesSync({ query: "roadmap" }).length).toBeGreaterThanOrEqual(1);
    await curator.stop();
  });

  it("maxBatchSize forces an early flush without waiting for the quiet window", async () => {
    const dir = tempDir("orch-cur-");
    const gw = new InMemoryGateway();
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000, maxBatchSize: 2 });
    const ev = (i: number) => ({
      ...makeMessageEvent({ eventId: `e${i}`, sourceId: "source-b", message: makeMessage({ sourceId: "source-b", nativeId: `m${i}`, text: `message number ${i} about budget` }) }),
      seq: i,
    });
    curator.onEvents([ev(1), ev(2)]);
    // Wait a tick: the forced flush fires asynchronously.
    await new Promise((r) => setTimeout(r, 20));
    expect(gw.memories.length).toBeGreaterThan(0);
    expect(curator.pendingCount()).toBe(0);
    await curator.stop();
  });
});

describe("Auto-Reply safety invariants", () => {
  function setup(opts: { agent?: EchoAgent } = {}) {
    const dir = tempDir("orch-ar-");
    const gw = new InMemoryGateway();
    const pool = opts.agent ? new AgentPool({ adapters: [opts.agent] }) : undefined;
    const engine = new AutoReplyEngine({
      gateway: gw,
      stateDir: dir,
      agentPool: pool,
      defaultAgentId: "echo",
      rules: [
        {
          id: "agent-cmd",
          commandPrefixes: ["/agent"],
          reply: { mode: "agent", prompt: "Reply to: {{prompt}}" },
        },
        {
          id: "summarize-cmd",
          commandPrefixes: ["/summarize"],
          reply: { mode: "template", template: "Summary requested by {{sender}}" },
        },
        {
          id: "keyword-rule",
          keywords: ["help"],
          sourceIds: ["source-a"],
          reply: { mode: "template", template: "help desk" },
        },
      ],
    });
    return { dir, gw, engine, pool };
  }

  it("proposes ONLY via requestAction (actions.request), never approve; writable source -> approval_required", async () => {
    const agent = new EchoAgent();
    const { gw, engine, pool } = setup({ agent });
    gw.policy = () => ({
      outcome: "approval_required",
      approval_id: "appr_1",
      state: "pending_approval",
    });
    const message = makeMessage({ sourceId: "source-a", nativeId: "m1", text: "/agent summarize my week", sender: { id: "alice", name: "Alice" } });
    const event = { ...makeMessageEvent({ eventId: "evt-1", sourceId: "source-a", message }), seq: 1 };
    const summaries = await engine.handleEvent(event);
    expect(summaries.length).toBe(1);
    const s = summaries[0]!;
    expect(s.outcome).toBe("approval_required");
    expect(s.approvalId).toBe("appr_1");
    expect(s.state).toBe("pending_approval");
    expect(s.requestedBy).toBe("auto-reply:agent-cmd");
    expect(s.idempotencyKey).toBe(deterministicIdempotencyKey("agent-cmd", "evt-1"));
    expect(s.replyText).toBe("DRAFT:Reply to: summarize my week");
    expect(s.action).toBe("reply_message");

    // Exactly one gateway write call, and it is requestAction.
    expect(gw.actionRequests.length).toBe(1);
    const req = gw.actionRequests[0]!;
    expect(req.source_id).toBe("source-a");
    expect(req.action).toBe("reply_message");
    expect(req.idempotency_key).toBe(s.idempotencyKey);
    expect(req.requested_by).toBe("auto-reply:agent-cmd");
    expect(req.args?.conversation_urn).toBe("op://source-a/conversation/conv-1");
    expect(req.args?.text).toBe(s.replyText);
    expect(req.args?.reply_to_urn).toBe(message.urn);

    // The gateway client exposes NO approve/reject/call bypass.
    expect(gw.forbiddenMethods).toEqual([]);
    await pool!.shutdown();
    await engine.stop();
  });

  it("read-only source returns denied cleanly (no throw, no retry, proposal recorded)", async () => {
    const agent = new EchoAgent();
    const { gw, engine, pool } = setup({ agent });
    gw.policy = (params) => {
      if (params.source_id === "wechat") {
        return {
          outcome: "denied",
          error: { code: "write_unavailable", message: "source has no write driver or write is disabled" },
        };
      }
      return { outcome: "approval_required", approval_id: "a", state: "pending_approval" };
    };
    const message = makeMessage({ sourceId: "wechat", nativeId: "w1", text: "/agent what is up", sender: { id: "carol", name: "Carol" } });
    const event = { ...makeMessageEvent({ eventId: "evt-w", sourceId: "wechat", message }), seq: 1 };
    const summaries = await engine.handleEvent(event);
    expect(summaries.length).toBe(1);
    expect(summaries[0]!.outcome).toBe("denied");
    expect(summaries[0]!.errorCode).toBe("write_unavailable");
    expect(gw.actionRequests.length).toBe(1);
    const proposals = engine.listProposals();
    expect(proposals.length).toBe(1);
    expect(proposals[0]!.outcome).toBe("denied");
    await pool!.shutdown();
    await engine.stop();
  });

  it("deterministic idempotency_key deduplicates replayed events (in-process and after restart)", async () => {
    const agent = new EchoAgent();
    const { dir, gw, engine, pool } = setup({ agent });
    const message = makeMessage({ sourceId: "source-a", nativeId: "m2", text: "/agent draft a reply" });
    const event = { ...makeMessageEvent({ eventId: "evt-dup", sourceId: "source-a", message }), seq: 1 };
    const first = await engine.handleEvent(event);
    const second = await engine.handleEvent(event);
    expect(first.length).toBe(1);
    expect(second.length).toBe(1);
    expect(second[0]!.idempotencyKey).toBe(first[0]!.idempotencyKey);
    // Gateway was called exactly once across both deliveries.
    expect(gw.actionRequests.length).toBe(1);

    // Restart from same stateDir: replaying the event still does not re-propose.
    const restarted = new AutoReplyEngine({
      gateway: gw,
      stateDir: dir,
      agentPool: pool,
      defaultAgentId: "echo",
      rules: [{ id: "agent-cmd", commandPrefixes: ["/agent"], reply: { mode: "agent", prompt: "Reply to: {{prompt}}" } }],
    });
    await restarted.handleEvent({ ...event, seq: 2 });
    expect(gw.actionRequests.length).toBe(1);
    expect(restarted.listProposals().length).toBe(1);
    await pool!.shutdown();
    await engine.stop();
    await restarted.stop();
  });

  it("respects ignoreMine (default true), sourceIds filter, and template rules", async () => {
    const { gw, engine } = setup();
    gw.policy = () => ({ outcome: "accepted", state: "awaiting_receipt" });
    // My own message: ignored by default.
    const mine = makeMessage({ sourceId: "source-a", nativeId: "m3", text: "/agent hello", isMine: true });
    expect(await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-mine", sourceId: "source-a", message: mine }), seq: 1 })).toEqual([]);
    // keyword "help" is scoped to source-a: ignored on wechat.
    const helpWechat = makeMessage({ sourceId: "wechat", nativeId: "w3", text: "please help me" });
    expect(await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-help-w", sourceId: "wechat", message: helpWechat }), seq: 2 })).toEqual([]);
    // keyword "help" on source-a triggers template mode.
    const helpA = makeMessage({ sourceId: "source-a", nativeId: "a4", text: "please help me", sender: { id: "bob", name: "Bob" } });
    const out = await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-help-a", sourceId: "source-a", message: helpA }), seq: 3 });
    expect(out.length).toBe(1);
    expect(out[0]!.ruleId).toBe("keyword-rule");
    expect(out[0]!.outcome).toBe("executed");
    expect(out[0]!.replyText).toBe("help desk");
    // /summarize template renders {{sender}}.
    const sum = makeMessage({ sourceId: "source-a", nativeId: "a5", text: "/summarize this", sender: { id: "bob", name: "Bob" } });
    const out2 = await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-sum", sourceId: "source-a", message: sum }), seq: 4 });
    expect(out2[0]!.replyText).toBe("Summary requested by Bob");
    // Non-matching message -> no rule.
    const plain = makeMessage({ sourceId: "source-a", nativeId: "a6", text: "just chatting" });
    expect(await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-plain", sourceId: "source-a", message: plain }), seq: 5 })).toEqual([]);
    expect(gw.actionRequests.length).toBe(2);
    await engine.stop();
  });

  it("gateway RPC error is recorded as failed outcome without crashing the engine", async () => {
    const { gw, engine } = setup();
    gw.policy = () => {
      throw new Error("gateway unreachable");
    };
    const message = makeMessage({ sourceId: "source-a", nativeId: "a7", text: "/summarize x" });
    const out = await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-err", sourceId: "source-a", message }), seq: 1 });
    expect(out.length).toBe(1);
    expect(out[0]!.outcome).toBe("failed");
    expect(out[0]!.errorMessage).toContain("gateway unreachable");
    await engine.stop();
  });

  it("a failed agent draft NEVER proposes error text via requestAction (0 calls, outcome failed/draft_failed)", async () => {
    const dir = tempDir("orch-ar-fail-");
    const gw = new InMemoryGateway();
    // Agent adapter that throws while drafting.
    const throwingAgent: AgentAdapter = {
      id: "boom",
      kind: "http",
      descriptor: { id: "boom", kind: "http", label: "boom", implemented: true },
      async isAvailable(): Promise<boolean> {
        return true;
      },
      async run(): Promise<AgentRunResult> {
        throw new Error("upstream model exploded with Bearer sk-secret-token and ?token=abc123");
      },
    };
    const pool = new AgentPool({ adapters: [throwingAgent] });
    const engine = new AutoReplyEngine({
      gateway: gw,
      stateDir: dir,
      agentPool: pool,
      defaultAgentId: "boom",
      rules: [
        {
          id: "agent-cmd",
          commandPrefixes: ["/agent"],
          reply: { mode: "agent", prompt: "Reply to: {{prompt}}" },
        },
      ],
    });
    const message = makeMessage({ sourceId: "source-a", nativeId: "a8", text: "/agent draft something" });
    const out = await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-draft-fail", sourceId: "source-a", message }), seq: 1 });
    expect(out.length).toBe(1);
    const s = out[0]!;
    expect(s.outcome).toBe("failed");
    expect(s.errorCode).toBe("draft_failed");
    expect(s.replyText).toBe("");
    // The write path was NEVER called: no error text is ever proposed as a chat message.
    expect(gw.actionRequests.length).toBe(0);
    expect(gw.actionRequests).toEqual([]);
    // The failure is recorded and its error text is sanitized (no tokens/query secrets).
    const proposals = engine.listProposals();
    expect(proposals.length).toBe(1);
    expect(proposals[0]!.outcome).toBe("failed");
    expect(proposals[0]!.errorCode).toBe("draft_failed");
    expect(proposals[0]!.text).toBe("");
    expect(proposals[0]!.errorMessage).not.toContain("sk-secret-token");
    expect(proposals[0]!.errorMessage).not.toContain("abc123");
    await pool.shutdown();
    await engine.stop();
  });

  it("an agent-mode rule with no agentPool configured fails the proposal without calling requestAction", async () => {
    const dir = tempDir("orch-ar-fail-");
    const gw = new InMemoryGateway();
    const engine = new AutoReplyEngine({
      gateway: gw,
      stateDir: dir,
      rules: [{ id: "agent-cmd", commandPrefixes: ["/agent"], reply: { mode: "agent", prompt: "Reply: {{prompt}}" } }],
    });
    const message = makeMessage({ sourceId: "source-a", nativeId: "a9", text: "/agent hello" });
    const out = await engine.handleEvent({ ...makeMessageEvent({ eventId: "e-no-pool", sourceId: "source-a", message }), seq: 1 });
    expect(out.length).toBe(1);
    expect(out[0]!.outcome).toBe("failed");
    expect(out[0]!.errorCode).toBe("draft_failed");
    expect(gw.actionRequests.length).toBe(0);
    await engine.stop();
  });
});

describe("Curator clean topic extraction (Phase 7A)", () => {
  it("rejects JSON/markup noise tokens, internal ids and hashes from topics", () => {
    const texts = [
      '{"body":{"elements":[{"tag":"div","property":{"textStyle":{"attributes":["bold"]},"content":"hello"},"textAlign":"left"}]}}',
      "property tag elements body textStyle textAlign attributes markdown plain_text content left right center bold color background border width height style http https www com cn json true false null undefined",
      "enterprise_12345 img_v3_abc act_v1_xyz op://lark/media/images/abc deadbeefcafebabe",
      "roadmap launch plan",
    ];
    const topics = extractTopicsFromTexts(texts, 8);
    expect(topics).toContain("roadmap");
    expect(topics).toContain("launch");
    const banned = /\b(property|tag|elements|body|textStyle|textAlign|attributes|markdown|plain_text|content|left|right|center|bold|color|background|border|width|height|style|http|https|www|com|cn|json|true|false|null|undefined)\b/i;
    for (const t of topics) {
      expect(banned.test(t), `noise topic leaked: ${t}`).toBe(false);
      expect(t.startsWith("enterprise_") || t.startsWith("img_v") || t.startsWith("act_v") || t.startsWith("op://")).toBe(false);
      expect(/^[0-9a-f]{8,}$/i.test(t), `hex hash leaked: ${t}`).toBe(false);
      expect(/_/.test(t) && /\d/.test(t), `id token leaked: ${t}`).toBe(false);
    }
  });

  it("strips raw JSON blocks before tokenizing and caps topics per batch at 4", () => {
    expect(stripJsonNoise('{"body":{"elements":[{"tag":"div"}]}}')).toBe("");
    expect(stripJsonNoise('hello {"tag":"div"} world')).toBe("hello world");
    expect(cleanDigestText('[图片]')).toBe("");
    expect(tokenizeTopics('{"body":{"elements":[{"tag":"div","property":{"content":"x"}}]}}')).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) => `unique topicword${String.fromCharCode(97 + i)} alpha`).join(" ");
    const topics = extractTopicsFromTexts([many]);
    expect(topics.length).toBeLessThanOrEqual(4);
  });

  it("skips system messages and never dumps raw card JSON into digests or graph topics", async () => {
    const dir = tempDir("orch-cur-clean-");
    const gw = new InMemoryGateway();
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000 });
    const rawCard = JSON.stringify({
      body: {
        elements: [
          { tag: "div", property: { textStyle: { attributes: ["bold"] }, content: "Sprint review" }, textAlign: "left" },
          { tag: "markdown", property: { elements: [{ tag: "plain_text", property: { content: "Ship the alpha release" } }] } },
        ],
      },
    });
    const card = makeMessage({ sourceId: "lark", nativeId: "c1", conversationNativeId: "cc", text: rawCard });
    const sys = makeMessage({ sourceId: "lark", nativeId: "s1", conversationNativeId: "cc", text: "张三 invited 李四 to the group." });
    sys.content_type = "system";
    const human = makeMessage({ sourceId: "lark", nativeId: "h1", conversationNativeId: "cc", text: "现在怎么维护部署流程" });
    const events = [
      makeMessageEvent({ eventId: "ce1", sourceId: "lark", message: card }),
      makeMessageEvent({ eventId: "ce2", sourceId: "lark", message: sys }),
      makeMessageEvent({ eventId: "ce3", sourceId: "lark", message: human }),
    ].map((e, i) => ({ ...e, seq: i + 1 }));
    curator.onEvents(events);
    const summary = await curator.flush();
    expect(summary).not.toBeNull();
    // The system message is skipped: it never contributes text or topics.
    const digestText = summary!.digestItems.map((d) => d.text).join("\n");
    expect(digestText).not.toContain("张三 invited");
    for (const item of summary!.digestItems) {
      expect(item.text).not.toContain('"elements"');
      expect(item.text).not.toContain('"tag"');
    }
    // No garbage topic nodes from raw card JSON keys or system text.
    const graph = curator.getGraph();
    const topicLabels = graph.nodes.filter((n) => n.kind === "topic").map((n) => n.label);
    for (const bad of ["property", "tag", "elements", "body", "textstyle", "textalign", "markdown", "plain_text", "content", "left"]) {
      expect(topicLabels).not.toContain(bad);
    }
    expect(graph.nodes.some((n) => n.kind === "person" && n.label.includes("张三 invited"))).toBe(false);
    // Clean human text still produces meaningful topics.
    expect(summary!.topics.length).toBeGreaterThan(0);
    expect(summary!.topics.length).toBeLessThanOrEqual(4);
    await curator.stop();
  });

  it("only system messages in a batch produce no digest content and no graph topic nodes", async () => {
    const dir = tempDir("orch-cur-sysonly-");
    const gw = new InMemoryGateway();
    const curator = new CuratorScenario({ gateway: gw, stateDir: dir, batchWindowMs: 60_000 });
    const sys = makeMessage({ sourceId: "lark", nativeId: "s2", conversationNativeId: "cs", text: "系统消息" });
    sys.content_type = "system";
    curator.onEvents([{ ...makeMessageEvent({ eventId: "so1", sourceId: "lark", message: sys }), seq: 1 }]);
    const summary = await curator.flush();
    expect(summary!.digestItems[0]!.text).toBe("No textual content in this batch.");
    expect(summary!.topics).toEqual([]);
    expect(curator.getGraph().nodes.filter((n) => n.kind === "topic")).toEqual([]);
    await curator.stop();
  });

  it("filters long underscore/digit id tokens in linear time without ReDoS backtracking", () => {
    // P0-2 regression: the former `/_<alnum>*\\d+<alnum>*_/` pattern was
    // cubic O(n^3) on `a_0000...0`; the linear `_`+digit check covers it
    // (strict superset) fast.
    const nasty = "a_" + "0".repeat(2000);
    const started = performance.now();
    const topics = extractTopicsFromTexts([nasty], 8);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs, `extractTopicsFromTexts took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(50);
    expect(topics).toEqual([]);
    // The id token is still rejected everywhere a token is classified.
    expect(tokenizeTopics(nasty)).toEqual([]);
  });
});

it("persists scoped dashboard rules, matches at most once and ignores own messages", async () => {
  const stateDir = tempDir("dashboard-rule-");
  const gateway = new InMemoryGateway();
  const engine = new AutoReplyEngine({gateway,stateDir});
  const message = makeMessage({sourceId:"lark", nativeId:"m4",text:"help me"});
  const rule = { id:"test", conversation:message.conversation_urn, keyword:"help", text:"ok", enabled:true, mode:"template" };
  engine.saveDashboard({revision:0,enabled:true,limit:1,items:[rule,{...rule,id:"also",keyword:"me"}]});
  await engine.stop();
  const restored = new AutoReplyEngine({gateway,stateDir});
  const emit = (id:string, m:typeof message) => restored.handleEvent({...makeMessageEvent({eventId:id,sourceId:"lark",message:m}),seq:1});
  await emit("past",message);
  message.timestamp_ms = Date.now();
  await emit("self",{...message,is_mine:true});
  await emit("other",{...message,conversation_urn:"op://lark/conversation/other"});
  expect(gateway.actionRequests).toHaveLength(0);
  await Promise.all([emit("match",message), emit("capped",message)]);
  await emit("over-limit",message);
  expect(gateway.actionRequests).toHaveLength(1);
  expect(gateway.actionRequests[0]?.args?.reply_to_message_urn).toBe(message.urn);
  await restored.stop();
});

it("only matches a real direct mention and replies to its parent in the original topic", async () => {
  const gateway = new InMemoryGateway();
  const engine = new AutoReplyEngine({gateway,stateDir:tempDir("mention-")});
  const message = makeMessage({sourceId:"lark", nativeId:"103", text:"@我 @所有人 什么时候发布？"});
  engine.saveDashboard({revision:0,enabled:true,limit:1,items:[{id:"mention",conversation:message.conversation_urn,
    keyword:"",mentionOnly:true,text:"周五",enabled:true,mode:"template"}]});
  const emit = (id:string,is_mine:boolean,mentioned_me:boolean) => engine.handleEvent({
    ...makeMessageEvent({eventId:id,sourceId:"lark",message:{...message,timestamp_ms:Date.now(),is_mine,
      ext:{ lark:{mentioned_me,root_id:"101"} },reply_to_urn:"op://lark/message/102"}}),seq:1});
  await emit("text",false,false);
  await emit("mine",true,true);
  expect(gateway.actionRequests).toHaveLength(0);
  await emit("direct",false,true);
  expect(gateway.actionRequests).toMatchObject([{action:"reply_message",args:{
    reply_to_message_urn:message.urn,root_message_urn:"op://lark/message/101",text:"周五",
  }}]);
  await engine.stop();
});

it("restores private exclusions, checks chat kind and suppresses an already answered draft",async()=>{
  const gateway = new InMemoryGateway();
  const engine = new AutoReplyEngine({gateway,stateDir:tempDir("private-policy-"),now:()=>100});
  const m = makeMessage({sourceId:"lark",nativeId:"42",conversationNativeId:"55",sender:{id:"7",name:"A"},text:"help",timestampMs:110});
  const emit = (id:string,sender="7")=>engine.handleEvent(gateway.appendEvent(makeMessageEvent({eventId:id,
    sourceId:"lark",message:{...m,sender:{id:sender,name:"A"}}})));
  gateway.conversations.push({urn:m.conversation_urn,native_id:"55",source_id:"lark",kind:"group",title:"demo",updated_at_ms:1,
    muted:false,pinned:false,unread_count:0,capabilities:{can_read:true,can_write:true,write_mode:"confirm"}});
  gateway.messages.set(m.conversation_urn,[m]);
  const item = {id:"demo",scope:"exclude",senders:["8"],chats:[],conversation:"",keyword:"",mode:"template",text:"OK",enabled:true};
  engine.saveDashboard({revision:0,enabled:true,limit:3,items:[item]});
  await emit("group");
  gateway.conversations[0]!.kind="dm";
  await emit("excluded","8");
  gateway.messages.set(m.conversation_urn,[m,{...m,urn:"op://lark/message/43",is_mine:true,timestamp_ms:115}]);
  await emit("answered");
  expect(gateway.actionRequests).toHaveLength(0);
  gateway.messages.set(m.conversation_urn,[m]);
  await emit("allowed");
  expect(gateway.actionRequests).toHaveLength(1);
  await engine.stop();
});
