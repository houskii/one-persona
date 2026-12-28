/**
 * Top-level `Orchestrator` facade for L3.
 *
 * Wires together:
 *   ContextGatewayClient + OrchestrationEventBus + AgentPool + EventPump +
 *   CuratorScenario + SchedulerScenario + WebhookDispatcher + AutoReplyEngine +
 *   BackfillScenario + CustomAnalysisScenario
 *
 * Phase 4 (`op-server`) mounts this facade directly: `start()`, `stop()`, and
 * typed accessors for each scenario + the event bus (for `/api/v1/stream`).
 */
import type { ContextEvent } from "@one-persona/protocol";

import { assertGatewayClientShape, type ContextGatewayClient } from "./gateway.js";
import { OrchestrationEventBus } from "./util/bus.js";
import { ensureStateDir } from "./util/state-file.js";
import { AgentPool, type AgentPoolOptions } from "./agents/agent-pool.js";
import { EventPump, type EventPumpSubscriber } from "./consumer/event-pump.js";
import { CuratorScenario, type CuratorOptions } from "./scenarios/curator.js";
import { SchedulerScenario, type SchedulerOptions } from "./scenarios/scheduler.js";
import { WebhookDispatcher, type WebhookDispatcherOptions } from "./scenarios/webhooks.js";
import { AutoReplyEngine, type AutoReplyRule } from "./scenarios/auto-reply.js";
import { BackfillScenario, type BackfillSummarizer } from "./scenarios/backfill.js";
import { CustomAnalysisScenario, type CustomAnalyzer } from "./scenarios/custom-analysis.js";
import type { LlmApiConfig } from "./agents/llm-api.js";
import { MrReviewAdapter, type MrReviewAdapterOptions } from "./agents/mr-review.js";
import { AmaEngine } from "./agents/ama.js";
import { AgentChatManager, type AgentChatResponder } from "./agents/agent-chat.js";

export interface OrchestratorOptions {
  /** The ONLY gateway surface L3 may touch. `ContextdClient` implements it. */
  gateway: ContextGatewayClient;
  /** Local state directory (cursor.json, graph.json, scheduler.json, webhooks.json, auto-reply.json). */
  stateDir: string;
  /** Event pump poll interval (ms). */
  pollIntervalMs?: number;
  /** Agent pool options (concurrency, llm-api config, ...). */
  agentPool?: Omit<AgentPoolOptions, "gateway" | "bus">;
  /** Shorthand for `agentPool.llmApi`. */
  llmApi?: LlmApiConfig;
  /** Curator options (batch window, max batch size, summarizer agent id). */
  curator?: Partial<Omit<CuratorOptions, "gateway" | "stateDir" | "bus" | "agentPool">>;
  /** Scheduler options (tick interval, custom handlers). */
  scheduler?: Partial<Omit<SchedulerOptions, "stateDir" | "bus">>;
  /** Webhook dispatcher options (SSRF guard, fetch, retry backoff). */
  webhooks?: Partial<Omit<WebhookDispatcherOptions, "stateDir" | "bus">>;
  /** Auto-reply options + rules. */
  autoReply?: { rules?: AutoReplyRule[]; defaultAgentId?: string };
  /** Historical backfill options (explicit summarizer, analyzer agent id, page caps). */
  backfill?: {
    summarizer?: BackfillSummarizer;
    analyzerAgentId?: string;
    maxPages?: number;
    pageSize?: number;
  };
  /** Custom analysis options (explicit analyzer, analyzer agent id, page cap). */
  customAnalysis?: {
    analyzer?: CustomAnalyzer;
    analyzerAgentId?: string;
    pageSize?: number;
  };
  /** MR review adapter options (generic defaults; injectable executor for tests). */
  mrReview?: MrReviewAdapterOptions;
  /** AMA engine options (optional injectable MR adapter, initial rules, timeouts). */
  ama?: {
    mrAdapter?: MrReviewAdapter;
    mrReview?: MrReviewAdapterOptions;
    rules?: import("./agents/ama.js").AmaRule[];
    runTimeoutMs?: number;
    harnessCacheTtlMs?: number;
  };
  /** Agent chat options (explicit responder, default adapters, harness allowlist, timeout). */
  agentChat?: {
    responder?: AgentChatResponder;
    defaultAdapters?: string[];
    /** Explicit harness allowlist (server-startup config only; default `["llm-api"]`). */
    allowedHarnesses?: string[];
    timeoutMs?: number;
  };
  /** Optional additional EventPump subscribers. */
  subscribers?: EventPumpSubscriber[];
  /** Start the scheduler automatically on `start()` (default true). */
  autoStartScheduler?: boolean;
  /** Inject a bus (tests). */
  bus?: OrchestrationEventBus;
  /** Injectable clock (tests). */
  now?: () => number;
}

export class Orchestrator {
  readonly gateway: ContextGatewayClient;
  readonly stateDir: string;
  readonly bus: OrchestrationEventBus;
  readonly agentPool: AgentPool;
  readonly eventPump: EventPump;
  readonly curator: CuratorScenario;
  readonly scheduler: SchedulerScenario;
  readonly webhooks: WebhookDispatcher;
  readonly autoReply: AutoReplyEngine;
  readonly backfill: BackfillScenario;
  readonly customAnalysis: CustomAnalysisScenario;
  readonly mrReview: MrReviewAdapter;
  readonly ama: AmaEngine;
  readonly agentChat: AgentChatManager;

  private readonly autoStartScheduler: boolean;
  private readonly extraSubscribers: EventPumpSubscriber[];
  private started = false;
  private stopped = false;

  constructor(options: OrchestratorOptions) {
    assertGatewayClientShape(options.gateway);
    this.gateway = options.gateway;
    this.stateDir = options.stateDir;
    ensureStateDir(options.stateDir);
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.autoStartScheduler = options.autoStartScheduler !== false;
    this.extraSubscribers = options.subscribers ? [...options.subscribers] : [];

    const agentPoolOptions: AgentPoolOptions = {
      ...(options.agentPool ?? {}),
      gateway: options.gateway,
      bus: this.bus,
      ...(options.llmApi ? { llmApi: options.llmApi } : {}),
    };
    this.agentPool = new AgentPool(agentPoolOptions);

    this.curator = new CuratorScenario({
      ...(options.curator ?? {}),
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.curator?.summarizerAgentId ? { summarizerAgentId: options.curator.summarizerAgentId } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.scheduler = new SchedulerScenario({
      ...(options.scheduler ?? {}),
      stateDir: options.stateDir,
      bus: this.bus,
      ...(options.now ? { now: options.now } : {}),
      onCuratorFlush:
        options.scheduler?.onCuratorFlush ??
        (async () => {
          const summary = await this.curator.flush();
          return summary ? `flushed ${summary.messageCount} messages` : "nothing to flush";
        }),
    });

    this.webhooks = new WebhookDispatcher({
      ...(options.webhooks ?? {}),
      stateDir: options.stateDir,
      bus: this.bus,
      ...(options.now ? { now: options.now } : {}),
    });
    // Forward orchestration domain events (analysis.*, agent.*, approval.*,
    // scheduler.*) to matching webhook subscriptions. A restart (same
    // stateDir -> new Orchestrator) resubscribes cleanly.
    this.webhooks.attachBus(this.bus);

    this.autoReply = new AutoReplyEngine({
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.autoReply?.rules ? { rules: options.autoReply.rules } : {}),
      ...(options.autoReply?.defaultAgentId ? { defaultAgentId: options.autoReply.defaultAgentId } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.backfill = new BackfillScenario({
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.backfill?.summarizer ? { summarizer: options.backfill.summarizer } : {}),
      ...(options.backfill?.analyzerAgentId ? { analyzerAgentId: options.backfill.analyzerAgentId } : {}),
      ...(options.backfill?.maxPages !== undefined ? { maxPages: options.backfill.maxPages } : {}),
      ...(options.backfill?.pageSize !== undefined ? { pageSize: options.backfill.pageSize } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.customAnalysis = new CustomAnalysisScenario({
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.customAnalysis?.analyzer ? { analyzer: options.customAnalysis.analyzer } : {}),
      ...(options.customAnalysis?.analyzerAgentId ? { analyzerAgentId: options.customAnalysis.analyzerAgentId } : {}),
      ...(options.customAnalysis?.pageSize !== undefined ? { pageSize: options.customAnalysis.pageSize } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.mrReview = new MrReviewAdapter(options.mrReview ?? {});

    this.ama = new AmaEngine({
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.ama?.mrAdapter ? { mrAdapter: options.ama.mrAdapter } : options.ama?.mrReview ? { mrReview: options.ama.mrReview } : options.mrReview ? { mrReview: options.mrReview } : {}),
      ...(options.ama?.rules ? { rules: options.ama.rules } : {}),
      ...(options.ama?.runTimeoutMs !== undefined ? { runTimeoutMs: options.ama.runTimeoutMs } : {}),
      ...(options.ama?.harnessCacheTtlMs !== undefined ? { harnessCacheTtlMs: options.ama.harnessCacheTtlMs } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.agentChat = new AgentChatManager({
      gateway: options.gateway,
      stateDir: options.stateDir,
      bus: this.bus,
      agentPool: this.agentPool,
      ...(options.agentChat?.responder ? { responder: options.agentChat.responder } : {}),
      ...(options.agentChat?.defaultAdapters ? { defaultAdapters: options.agentChat.defaultAdapters } : {}),
      ...(options.agentChat?.allowedHarnesses !== undefined ? { allowedHarnesses: options.agentChat.allowedHarnesses } : {}),
      ...(options.agentChat?.timeoutMs !== undefined ? { timeoutMs: options.agentChat.timeoutMs } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    this.eventPump = new EventPump({
      gateway: options.gateway,
      stateDir: options.stateDir,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    // Fan-out order: curator -> auto-reply -> AMA -> webhooks -> extras.
    this.eventPump.subscribe({ name: "curator", onEvents: (events) => this.curator.onEvents(events) });
    this.eventPump.subscribe({ name: "auto-reply", onEvents: (events) => this.autoReply.onEvents(events) });
    this.eventPump.subscribe({ name: "ama", onEvents: (events) => this.ama.onEvents(events), critical: false });
    this.eventPump.subscribe({ name: "webhooks", onEvents: (events) => this.webhooks.onContextEvents(events), critical: false });
    for (const sub of this.extraSubscribers) this.eventPump.subscribe(sub);
  }

  /** Start the event pump and scheduler. Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.webhooks.resume();
    if (this.autoStartScheduler) this.scheduler.start();
    this.eventPump.start();
  }

  /** Stop everything cleanly: pump, scheduler, curator, auto-reply, webhooks, backfill, agent pool. Idempotent. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.started = false;
    await this.eventPump.stop();
    await this.scheduler.stop();
    // Tear down the curator's debounce timer + in-flight flush chain.
    await this.curator.stop();
    await this.autoReply.stop();
    await this.webhooks.stop();
    // Cancel & await active historical backfill jobs before the agent pool goes away.
    await this.backfill.stop();
    // Cancel every active AMA run cleanly before the agent pool goes away.
    await this.ama.stop();
    await this.agentPool.shutdown();
  }

  /** Run one event-pump cycle immediately (tests / manual sync). */
  async pollOnce(): Promise<ContextEvent[]> {
    return this.eventPump.pollOnce();
  }

  /** Flush buffered curator messages and return the digest summary. */
  async flushCurator() {
    return this.curator.flush();
  }
}
