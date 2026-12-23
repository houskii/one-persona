/**
 * `AgentPool` — unified coordinator over CLI and HTTP agents.
 *
 * - Concurrency limit (`maxConcurrency`, default 4) with a bounded FIFO queue
 *   (`maxQueueSize`, default 100).
 * - Per-run status tracking (`queued | running | completed | failed |
 *   cancelled | timed_out`), elapsed ms, token/output metadata.
 * - Emits `agent.run.*` events on the `OrchestrationEventBus` (topic `agent`),
 *   matching the protocol's `agent` stream topic.
 * - Read-only context helper tools (`fetchConversationContext`,
 *   `searchMemories`) backed by `ContextGatewayClient`, which only ever call
 *   `read.*` / `memory.*` methods.
 * - `shutdown()` aborts every active/queued run and awaits child exit.
 */
import type { ActorRef, ContextItem, Message } from "@one-persona/protocol";

import { OrchestrationEventBus } from "../util/bus.js";
import { isExecutableAvailable } from "./cli-runner.js";
import { createBuiltinCliAdapter, createCustomCliAdapter } from "./cli-agents.js";
import { LlmApiAdapter, type LlmApiConfig } from "./llm-api.js";
import {
  AgentRunError,
  type AgentAdapter,
  type AgentContextBundle,
  type AgentDescriptor,
  type AgentRunOptions,
  type AgentRunRecord,
  type AgentRunResult,
  type AgentTask,
} from "./types.js";
import type { ContextGatewayClient } from "../gateway.js";

export interface AgentPoolOptions {
  /** Max concurrent runs (default 4). */
  maxConcurrency?: number;
  /** Max queued runs (default 100). */
  maxQueueSize?: number;
  /** Default timeout for runs without an explicit timeout (default 60_000). */
  defaultTimeoutMs?: number;
  /** Default output cap (bytes). */
  defaultMaxOutputBytes?: number;
  /** Event bus to emit `agent.run.updated` on. */
  bus?: OrchestrationEventBus;
  /** Gateway client for read-only helper tools. */
  gateway?: ContextGatewayClient;
  /** Explicit adapter list (overrides built-in auto-registration). */
  adapters?: AgentAdapter[];
  /** Auto-register the built-in CLI adapters (default true). */
  registerBuiltinCli?: boolean;
  /** LLM API adapter configuration to auto-register as `llm-api`. */
  llmApi?: LlmApiConfig;
  /** Injectable availability probe for built-in CLI adapters (tests). */
  availableProbe?: (command: string) => boolean | Promise<boolean>;
  /**
   * Extra env for built-in CLI adapters; e.g. tests need `node` to be the
   * command of a custom `cli` adapter (see `registerCliAdapter`).
   */
  runIdFactory?: () => string;
}

interface QueueEntry {
  runId: string;
  agentId: string;
  task: AgentTask;
  opts: AgentRunOptions;
  resolve: (result: AgentRunResult) => void;
  reject: (err: unknown) => void;
  cancelled: boolean;
  controller: AbortController;
}

export const BUILTIN_AGENT_IDS = ["codex", "claude", "orca", "agy", "dsh", "cli", "llm-api"] as const;

export class AgentPool {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number | undefined;
  private readonly bus: OrchestrationEventBus;
  private readonly gateway: ContextGatewayClient | undefined;
  private readonly runIdFactory: () => string;
  private readonly availableProbe: ((command: string) => boolean | Promise<boolean>) | undefined;

  private readonly queue: QueueEntry[] = [];
  private readonly active = new Map<string, QueueEntry>();
  private readonly runs = new Map<string, AgentRunRecord>();
  private readonly abortControllers = new Map<string, AbortController>();
  private activeCount = 0;
  private shuttingDown = false;
  private runCounter = 0;

  constructor(options: AgentPoolOptions = {}) {
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 4);
    this.maxQueueSize = Math.max(0, options.maxQueueSize ?? 100);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
    this.defaultMaxOutputBytes = options.defaultMaxOutputBytes;
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.gateway = options.gateway;
    this.availableProbe = options.availableProbe;

    this.runIdFactory =
      options.runIdFactory ?? (() => `run_${Date.now().toString(36)}_${++this.runCounter}`);

    if (options.adapters) {
      for (const adapter of options.adapters) this.register(adapter);
      return;
    }
    if (options.registerBuiltinCli !== false) {
      for (const id of ["codex", "claude", "orca", "agy", "dsh"] as const) {
        this.register(
          createBuiltinCliAdapter(
            id,
            {},
            options.availableProbe ? { availableProbe: options.availableProbe } : undefined,
          ),
        );
      }
    }
    if (options.llmApi) {
      this.register(new LlmApiAdapter(options.llmApi));
    }
  }

  // -------------------------------------------------------------------------
  // Adapter registry
  // -------------------------------------------------------------------------

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  unregister(id: string): boolean {
    return this.adapters.delete(id);
  }

  getAdapter(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  listAdapters(): AgentDescriptor[] {
    return [...this.adapters.values()].map((a) => a.descriptor);
  }

  /** Register a custom generic `cli` adapter (default id `cli`, or custom). */
  registerCliAdapter(
    config: Parameters<typeof createCustomCliAdapter>[0],
    options?: { label?: string },
  ): AgentAdapter {
    const adapter = createCustomCliAdapter(config, {
      label: options?.label,
      ...(this.availableProbe ? { availableProbe: this.availableProbe } : {}),
    });
    this.register(adapter);
    return adapter;
  }

  // -------------------------------------------------------------------------
  // Running
  // -------------------------------------------------------------------------

  /** Run a task on a specific agent (queued FIFO if at capacity). */
  async run(agentId: string, task: AgentTask, opts: AgentRunOptions = {}): Promise<AgentRunResult> {
    const adapter = this.adapters.get(agentId);
    if (!adapter) {
      const runId = task.id ?? this.runIdFactory();
      this.recordStart(runId, agentId, task, "failed", "unknown agent");
      this.emitRunUpdated({
        runId,
        agentId,
        status: "failed",
        error: `unknown agent: ${agentId}`,
        elapsedMs: 0,
        metadata: opts.metadata,
      });
      throw new AgentRunError(`unknown agent: ${agentId}`, "failed");
    }
    if (this.shuttingDown) {
      throw new AgentRunError("agent pool is shutting down", "cancelled");
    }
    const runId = task.id ?? this.runIdFactory();
    const taskWithId: AgentTask = { ...task, id: runId };
    const controller = new AbortController();
    let detachOuterAbort: (() => void) | undefined;
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else {
        const outer = opts.signal;
        const onAbort = (): void => {
          controller.abort();
          // Also cancel queued admissions if still waiting.
          this.cancelQueued(runId);
        };
        outer.addEventListener("abort", onAbort, { once: true });
        detachOuterAbort = () => outer.removeEventListener("abort", onAbort);
      }
    }
    this.abortControllers.set(runId, controller);

    const record: AgentRunRecord = {
      runId,
      agentId,
      status: "queued",
      taskPromptPreview: task.prompt.slice(0, 200),
      createdAtMs: Date.now(),
      metadata: opts.metadata,
    };
    this.runs.set(runId, record);
    this.emitRunUpdated({ runId, agentId, status: "queued", elapsedMs: 0, metadata: opts.metadata });

    if (this.activeCount >= this.maxConcurrency) {
      if (this.queue.length >= this.maxQueueSize) {
        // Bounded queue: reject overflow immediately.
        const err = new AgentRunError(`agent queue is full (maxQueueSize=${this.maxQueueSize})`, "failed");
        this.finishRecord(runId, "failed", err.message);
        this.emitRunUpdated({ runId, agentId, status: "failed", error: err.message, elapsedMs: 0, metadata: opts.metadata });
        this.abortControllers.delete(runId);
        throw err;
      }
      return new Promise<AgentRunResult>((resolve, reject) => {
        const entry: QueueEntry = {
          runId,
          agentId,
          task: taskWithId,
          opts,
          resolve,
          reject,
          cancelled: false,
          controller,
        };
        this.queue.push(entry);
        controller.signal.addEventListener("abort", () => {
          if (entry.cancelled) return;
          if (this.queue.includes(entry)) {
            entry.cancelled = true;
            const idx = this.queue.indexOf(entry);
            if (idx !== -1) this.queue.splice(idx, 1);
            detachOuterAbort?.();
            const err = new AgentRunError("agent run cancelled while queued", "cancelled");
            this.finishRecord(runId, "cancelled", err.message);
            this.emitRunUpdated({ runId, agentId, status: "cancelled", error: err.message, elapsedMs: 0, metadata: opts.metadata });
            this.abortControllers.delete(runId);
            reject(err);
          }
        });
      });
    }

    try {
      return await this.dispatch(adapter, taskWithId, opts, runId, controller);
    } finally {
      // Avoid leaving the queued-cancel listener kicking around after dispatch.
      detachOuterAbort?.();
    }
  }

  /** Cancel a queued or running run by id. Returns true if a run was cancelled. */
  cancel(runId: string): boolean {
    const controller = this.abortControllers.get(runId);
    if (!controller) return false;
    const record = this.runs.get(runId);
    if (record && (record.status === "completed" || record.status === "failed" || record.status === "cancelled" || record.status === "timed_out")) {
      return false;
    }
    controller.abort();
    return true;
  }

  /** Remove a still-queued entry (used when an outer AbortSignal fires). */
  private cancelQueued(runId: string): void {
    const idx = this.queue.findIndex((e) => e.runId === runId);
    if (idx === -1) return;
    const entry = this.queue[idx]!;
    if (entry.cancelled) return;
    entry.cancelled = true;
    this.queue.splice(idx, 1);
    const err = new AgentRunError("agent run cancelled while queued", "cancelled");
    this.finishRecord(runId, "cancelled", err.message);
    this.emitRunUpdated({ runId, agentId: entry.agentId, status: "cancelled", error: err.message, elapsedMs: 0, metadata: entry.opts.metadata });
    this.abortControllers.delete(runId);
    entry.reject(err);
  }

  getRun(runId: string): AgentRunRecord | undefined {
    const rec = this.runs.get(runId);
    return rec ? { ...rec } : undefined;
  }

  listRuns(): AgentRunRecord[] {
    return [...this.runs.values()].map((r) => ({ ...r }));
  }

  /** Current queue depth + active count (diagnostics). */
  stats(): { active: number; queued: number; maxConcurrency: number } {
    return { active: this.activeCount, queued: this.queue.length, maxConcurrency: this.maxConcurrency };
  }

  /**
   * Pick an available agent: prefer `preferred` if available, otherwise the
   * first available adapter in registration order. Returns undefined when none
   * are available.
   */
  async resolveAgent(preferred?: string): Promise<AgentAdapter | undefined> {
    const candidates: AgentAdapter[] = [];
    if (preferred) {
      const p = this.adapters.get(preferred);
      if (p) candidates.push(p);
    }
    for (const adapter of this.adapters.values()) {
      if (adapter.id !== preferred) candidates.push(adapter);
    }
    for (const adapter of candidates) {
      try {
        if (await adapter.isAvailable()) return adapter;
      } catch {
        /* probe failed -> try next */
      }
    }
    return undefined;
  }

  /** Run on the preferred/first-available agent; throws if none is available. */
  async runPreferred(
    preferred: string | undefined,
    task: AgentTask,
    opts: AgentRunOptions = {},
  ): Promise<AgentRunResult> {
    const adapter = await this.resolveAgent(preferred);
    if (!adapter) {
      throw new AgentRunError(
        `no available agent${preferred ? ` (preferred: ${preferred})` : ""}`,
        "failed",
      );
    }
    return this.run(adapter.id, task, opts);
  }

  private async dispatch(
    adapter: AgentAdapter,
    task: AgentTask,
    opts: AgentRunOptions,
    runId: string,
    controller: AbortController,
  ): Promise<AgentRunResult> {
    const entry: QueueEntry = {
      runId,
      agentId: adapter.id,
      task,
      opts,
      resolve: () => undefined,
      reject: () => undefined,
      cancelled: false,
      controller,
    };
    this.activeCount += 1;
    this.active.set(runId, entry);
    const startedAtMs = Date.now();
    const record = this.runs.get(runId);
    if (record) {
      record.status = "running";
      record.startedAtMs = startedAtMs;
    }
    this.emitRunUpdated({
      runId,
      agentId: adapter.id,
      status: "running",
      elapsedMs: 0,
      metadata: opts.metadata,
    });

    const mergedOpts: AgentRunOptions = {
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      maxOutputBytes: opts.maxOutputBytes ?? this.defaultMaxOutputBytes,
      signal: controller.signal,
      cwd: opts.cwd,
      onOutput: opts.onOutput,
      metadata: { ...(opts.metadata ?? {}), runId },
    };

    try {
      const result = await adapter.run(task, mergedOpts);
      // Adapter should already return runId, but normalize.
      const normalized: AgentRunResult = { ...result, runId, agentId: adapter.id };
      const elapsed = Date.now() - startedAtMs;
      const finalRecord = this.runs.get(runId);
      if (finalRecord) {
        finalRecord.status = normalized.status;
        finalRecord.finishedAtMs = Date.now();
        finalRecord.elapsedMs = normalized.elapsedMs ?? elapsed;
        finalRecord.output = normalized.output;
        finalRecord.stderr = normalized.stderr;
        finalRecord.exitCode = normalized.exitCode;
        finalRecord.inputTokens = normalized.inputTokens;
        finalRecord.outputTokens = normalized.outputTokens;
        finalRecord.model = normalized.model;
        finalRecord.outputBytes = normalized.outputBytes;
      }
      this.emitRunUpdated({
        runId,
        agentId: adapter.id,
        status: normalized.status,
        elapsedMs: normalized.elapsedMs ?? elapsed,
        outputBytes: normalized.outputBytes,
        exitCode: normalized.exitCode,
        inputTokens: normalized.inputTokens,
        outputTokens: normalized.outputTokens,
        model: normalized.model,
        metadata: opts.metadata,
      });
      return normalized;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const status: AgentRunResult["status"] =
        err instanceof AgentRunError
          ? err.status
          : controller.signal.aborted
            ? "cancelled"
            : "failed";
      const elapsed = Date.now() - startedAtMs;
      const finalRecord = this.runs.get(runId);
      if (finalRecord) {
        finalRecord.status = status;
        finalRecord.finishedAtMs = Date.now();
        finalRecord.elapsedMs = elapsed;
        finalRecord.error = error.message;
        if (err instanceof AgentRunError) {
          finalRecord.exitCode = err.exitCode;
          finalRecord.stderr = err.stderr;
        }
      }
      this.emitRunUpdated({
        runId,
        agentId: adapter.id,
        status,
        error: error.message,
        elapsedMs: elapsed,
        metadata: opts.metadata,
      });
      throw err instanceof AgentRunError
        ? err
        : new AgentRunError(error.message, status);
    } finally {
      this.active.delete(runId);
      this.activeCount -= 1;
      this.abortControllers.delete(runId);
      this.pumpQueue();
    }
  }

  private pumpQueue(): void {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      if (entry.cancelled) continue;
      const adapter = this.adapters.get(entry.agentId);
      if (!adapter) {
        entry.reject(new AgentRunError(`unknown agent: ${entry.agentId}`, "failed"));
        this.abortControllers.delete(entry.runId);
        continue;
      }
      this.dispatch(adapter, entry.task, entry.opts, entry.runId, entry.controller).then(
        entry.resolve,
        entry.reject,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Read-only context helper tools (read.* / memory.* only)
  // -------------------------------------------------------------------------

  private requireGateway(): ContextGatewayClient {
    if (!this.gateway) throw new Error("AgentPool has no gateway configured for context tools");
    return this.gateway;
  }

  /**
   * Fetch recent messages for a conversation via `read.messages.list` +
   * optional actor/memory enrichment. Read-only: never writes or proposes.
   */
  async fetchConversationContext(params: {
    sourceId: string;
    conversationId: string;
    limit?: number;
  }): Promise<AgentContextBundle> {
    const gw = this.requireGateway();
    const page = await gw.listMessages({
      source_id: params.sourceId,
      conversation_id: params.conversationId,
      limit: params.limit ?? 20,
    });
    const recentMessages: Message[] = page.items;
    const actors = new Map<string, ActorRef>();
    for (const msg of recentMessages) {
      if (msg.sender?.id) actors.set(msg.sender.id, msg.sender);
    }
    return {
      sourceId: params.sourceId,
      conversationUrn: recentMessages[0]?.conversation_urn,
      recentMessages,
      actors: [...actors.values()],
    };
  }

  /** Search stored memories via `memory.query` (read-only). */
  async searchMemories(params: { query: string; limit?: number; kinds?: string[] }): Promise<ContextItem[]> {
    const gw = this.requireGateway();
    const page = await gw.queryMemory({ query: params.query, limit: params.limit ?? 10, kinds: params.kinds });
    return page.items;
  }

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  /**
   * Abort every queued/active run, wait for adapters to finish killing their
   * children, and mark the pool as shutting down.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    // Cancel queued entries first.
    const queued = this.queue.splice(0, this.queue.length);
    for (const entry of queued) {
      entry.cancelled = true;
      const err = new AgentRunError("agent pool shutdown", "cancelled");
      this.finishRecord(entry.runId, "cancelled", err.message);
      this.emitRunUpdated({
        runId: entry.runId,
        agentId: entry.agentId,
        status: "cancelled",
        error: err.message,
        elapsedMs: 0,
        metadata: entry.opts.metadata,
      });
      entry.reject(err);
    }
    // Abort everything still active.
    for (const controller of this.abortControllers.values()) controller.abort();
    // Wait for active dispatches to settle (their finally blocks clear active).
    const deadline = Date.now() + 10_000;
    while (this.activeCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private recordStart(
    runId: string,
    agentId: string,
    task: AgentTask,
    status: AgentRunRecord["status"],
    error: string,
  ): void {
    const now = Date.now();
    this.runs.set(runId, {
      runId,
      agentId,
      status,
      taskPromptPreview: task.prompt.slice(0, 200),
      createdAtMs: now,
      finishedAtMs: now,
      elapsedMs: 0,
      error,
    });
  }

  private finishRecord(runId: string, status: AgentRunRecord["status"], error: string): void {
    const rec = this.runs.get(runId);
    if (rec) {
      rec.status = status;
      rec.error = error;
      rec.finishedAtMs = Date.now();
      const start = rec.startedAtMs ?? rec.createdAtMs;
      rec.elapsedMs = Date.now() - start;
    }
  }

  private emitRunUpdated(payload: {
    runId: string;
    agentId: string;
    status: AgentRunRecord["status"];
    elapsedMs: number;
    error?: string;
    outputBytes?: number;
    exitCode?: number | null;
    inputTokens?: number;
    outputTokens?: number;
    model?: string;
    metadata?: Record<string, unknown>;
  }): void {
    this.bus.emit("agent.run.updated", "agent", payload);
  }
}

export { isExecutableAvailable };
