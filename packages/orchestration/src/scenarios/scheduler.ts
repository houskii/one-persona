/**
 * Scheduler — persistent interval/cron jobs backed by `stateDir/scheduler.json`.
 *
 * - Jobs support `interval` ms OR a standard 5-field `cron` expression.
 * - Persistent fields: job definitions, `enabled`, `lastRunAtMs`,
 *   `nextRunAtMs`, `lastStatus`, and bounded run history (last 50 runs/job)
 *   written atomically (temp + rename, 0600).
 * - Restart-safe: recreating the scheduler from the same `stateDir` restores
 *   definitions, `lastRunAtMs`, `nextRunAtMs` and history without re-running
 *   missed runs concurrently; a per-job `inFlight` lock guarantees no
 *   double-fire.
 * - CRUD: `addJob`, `updateJob`, `removeJob`, `listJobs`, `triggerNow`.
 */
import { OrchestrationEventBus } from "../util/bus.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import { isValidCron, nextCronRun, parseCron, type CronFields } from "./cron.js";

export interface JobSchedule {
  /** Interval in ms (mutually exclusive with `cron`). */
  intervalMs?: number;
  /** Standard 5-field cron expression (`min hour dom mon dow`). */
  cron?: string;
}

export type SchedulerJobAction = "curator_flush" | "agent_prompt" | "webhook_ping";

export interface SchedulerJob {
  id: string;
  name?: string;
  schedule: JobSchedule;
  action: SchedulerJobAction | "custom";
  /** Parameters for the action (prompt, webhook id, ...). */
  params?: Record<string, unknown>;
  enabled: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  lastRunAtMs?: number;
  nextRunAtMs?: number;
  lastStatus?: "ok" | "error" | "skipped" | "running";
  lastError?: string;
  runCount: number;
}

export interface SchedulerRunRecord {
  runId: string;
  jobId: string;
  startedAtMs: number;
  finishedAtMs: number;
  status: "ok" | "error" | "skipped";
  durationMs: number;
  trigger: "schedule" | "manual";
  error?: string;
  summary?: string;
}

export interface SchedulerStateFile {
  version: 1;
  updatedAtMs: number;
  jobs: SchedulerJob[];
  history: SchedulerRunRecord[];
}

/** Job execution context passed to handlers. */
export interface SchedulerJobContext {
  job: SchedulerJob;
  runId: string;
  trigger: "schedule" | "manual";
  nowMs: number;
  /** Abort signal fired on scheduler stop. */
  signal: AbortSignal;
}

export type SchedulerCustomHandler = (ctx: SchedulerJobContext) => Promise<string | void> | string | void;

export interface SchedulerOptions {
  stateDir: string;
  bus?: OrchestrationEventBus;
  /** Tick interval in ms (default 500). */
  tickIntervalMs?: number;
  /** Max history records per job (default 50). */
  maxHistoryPerJob?: number;
  /** Built-in action handlers. */
  onCuratorFlush?: (ctx: SchedulerJobContext) => Promise<string | void> | string | void;
  onAgentPrompt?: (ctx: SchedulerJobContext) => Promise<string | void> | string | void;
  onWebhookPing?: (ctx: SchedulerJobContext) => Promise<string | void> | string | void;
  /** Registry of custom handlers keyed by `params.handler` (or job id). */
  customHandlers?: Record<string, SchedulerCustomHandler>;
  /** Injectable clock (tests). */
  now?: () => number;
}

const SCHEDULER_FILE = "scheduler.json";
const DEFAULT_TICK_MS = 500;
const DEFAULT_MAX_HISTORY = 50;

export class SchedulerScenario {
  private readonly stateDir: string;
  private readonly bus: OrchestrationEventBus;
  private readonly tickIntervalMs: number;
  private readonly maxHistoryPerJob: number;
  private readonly stateFilePath: string;
  private readonly handlers: {
    onCuratorFlush?: SchedulerOptions["onCuratorFlush"];
    onAgentPrompt?: SchedulerOptions["onAgentPrompt"];
    onWebhookPing?: SchedulerOptions["onWebhookPing"];
    customHandlers: Record<string, SchedulerCustomHandler>;
  };
  private readonly now: () => number;

  private readonly jobs = new Map<string, SchedulerJob>();
  private readonly history: SchedulerRunRecord[] = [];
  private readonly inFlight = new Set<string>();
  private readonly abortControllers = new Map<string, AbortController>();

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  /** Prevent a same-millisecond double tick from the interval + a manual tick. */
  private ticking: Promise<SchedulerRunRecord[]> | null = null;
  private generation = 0;
  private tickChain: Promise<void> = Promise.resolve();
  private runCounter = 0;

  constructor(options: SchedulerOptions) {
    this.stateDir = options.stateDir;
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.tickIntervalMs = Math.max(1, options.tickIntervalMs ?? DEFAULT_TICK_MS);
    this.maxHistoryPerJob = Math.max(1, options.maxHistoryPerJob ?? DEFAULT_MAX_HISTORY);
    this.stateFilePath = statePath(options.stateDir, SCHEDULER_FILE);
    this.handlers = {
      onCuratorFlush: options.onCuratorFlush,
      onAgentPrompt: options.onAgentPrompt,
      onWebhookPing: options.onWebhookPing,
      customHandlers: options.customHandlers ?? {},
    };
    this.now = options.now ?? (() => Date.now());
    this.loadState();
  }

  // -------------------------------------------------------------------------
  // CRUD
  // -------------------------------------------------------------------------

  /** Add a job. Throws on duplicate id or invalid schedule. */
  addJob(input: {
    id: string;
    name?: string;
    schedule: JobSchedule;
    action: SchedulerJobAction | "custom";
    params?: Record<string, unknown>;
    enabled?: boolean;
  }): SchedulerJob {
    if (!input.id || input.id.trim() === "") throw new Error("job id is required");
    if (this.jobs.has(input.id)) throw new Error(`job already exists: ${input.id}`);
    const schedule = normalizeSchedule(input.schedule);
    const nowMs = this.now();
    const job: SchedulerJob = {
      id: input.id,
      name: input.name,
      schedule,
      action: input.action,
      params: input.params,
      enabled: input.enabled ?? true,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      runCount: 0,
    };
    job.nextRunAtMs = job.enabled ? this.computeNextRun(schedule, nowMs) : undefined;
    this.jobs.set(job.id, job);
    this.persist();
    this.bus.emit("scheduler.job.added", "scheduler", { job: cloneJob(job) });
    return cloneJob(job);
  }

  /** Update a job (id is immutable). Recomputes nextRunAtMs if schedule/enabled changed. */
  updateJob(
    id: string,
    patch: Partial<Pick<SchedulerJob, "name" | "schedule" | "action" | "params" | "enabled">>,
  ): SchedulerJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`unknown job: ${id}`);
    if (patch.schedule) job.schedule = normalizeSchedule(patch.schedule);
    if (patch.name !== undefined) job.name = patch.name;
    if (patch.action !== undefined) job.action = patch.action;
    if (patch.params !== undefined) job.params = patch.params;
    if (patch.enabled !== undefined) job.enabled = patch.enabled;
    job.updatedAtMs = this.now();
    if (job.enabled) {
      // Recompute next fire relative to now unless one already exists in the future.
      if (job.nextRunAtMs === undefined || job.nextRunAtMs <= this.now()) {
        job.nextRunAtMs = this.computeNextRun(job.schedule, this.now());
      }
    } else {
      job.nextRunAtMs = undefined;
    }
    this.persist();
    this.bus.emit("scheduler.job.updated", "scheduler", { job: cloneJob(job) });
    return cloneJob(job);
  }

  removeJob(id: string): boolean {
    const existed = this.jobs.delete(id);
    if (existed) {
      // Drop this job's history too.
      for (let i = this.history.length - 1; i >= 0; i -= 1) {
        if (this.history[i]!.jobId === id) this.history.splice(i, 1);
      }
      this.persist();
      this.bus.emit("scheduler.job.removed", "scheduler", { jobId: id });
    }
    return existed;
  }

  listJobs(): SchedulerJob[] {
    return [...this.jobs.values()].map(cloneJob);
  }

  getJob(id: string): SchedulerJob | undefined {
    const job = this.jobs.get(id);
    return job ? cloneJob(job) : undefined;
  }

  /** Run history (newest first), optionally filtered by job id. */
  getHistory(jobId?: string): SchedulerRunRecord[] {
    const list = jobId ? this.history.filter((r) => r.jobId === jobId) : this.history;
    return [...list].reverse().map((r) => ({ ...r }));
  }

  /**
   * Trigger a job immediately (ignores `enabled` and `nextRunAtMs`). Respects
   * the per-job `inFlight` guard: a concurrent trigger returns a `skipped`
   * record instead of double-firing.
   */
  async triggerNow(id: string): Promise<SchedulerRunRecord> {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`unknown job: ${id}`);
    return this.executeJob(job, "manual");
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation += 1;
    const gen = this.generation;
    this.timer = setInterval(() => {
      if (!this.running || gen !== this.generation) return;
      this.tickChain = this.tickChain.then(async () => {
        await this.tick();
      }).catch(() => undefined);
    }, this.tickIntervalMs);
    this.timer.unref?.();
    this.bus.emit("scheduler.started", "scheduler", { jobCount: this.jobs.size });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.generation += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const controller of this.abortControllers.values()) controller.abort();
    try {
      await this.tickChain;
    } catch {
      /* ignore */
    }
  }

  /**
   * One scheduler tick: fire every enabled job whose `nextRunAtMs <= now` and
   * not currently in flight. Jobs are fired in next-run order. Returns records
   * for jobs started this tick.
   */
  async tick(): Promise<SchedulerRunRecord[]> {
    // Serialize concurrent ticks: the interval timer and a manual tick must
    // never race past the per-job inFlight guard or fire a job twice.
    if (this.ticking) return this.ticking;
    const run = this.tickInner().finally(() => {
      if (this.ticking === run) this.ticking = null;
    });
    this.ticking = run;
    return run;
  }

  private async tickInner(): Promise<SchedulerRunRecord[]> {
    const nowMs = this.now();
    const due = [...this.jobs.values()]
      .filter((j) => j.enabled && j.nextRunAtMs !== undefined && j.nextRunAtMs <= nowMs)
      .sort((a, b) => (a.nextRunAtMs ?? 0) - (b.nextRunAtMs ?? 0));
    const started: SchedulerRunRecord[] = [];
    for (const job of due) {
      if (this.inFlight.has(job.id)) continue;
      // Advance nextRunAtMs BEFORE running so a slow run cannot double-fire
      // and a restart during the run does not replay it.
      job.nextRunAtMs = this.computeNextRun(job.schedule, Math.max(nowMs, job.nextRunAtMs ?? nowMs));
      this.persist();
      // Await completion so `tick()` callers (tests) see deterministic history
      // ordering; handlers are expected to be short. `inFlight` is set
      // synchronously inside executeJob before its first await, so concurrent
      // ticks/triggers cannot double-fire.
      started.push(await this.executeJob(job, "schedule"));
    }
    return started;
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  private async executeJob(job: SchedulerJob, trigger: "schedule" | "manual"): Promise<SchedulerRunRecord> {
    if (this.inFlight.has(job.id)) {
      return {
        runId: `run_${++this.runCounter}`,
        jobId: job.id,
        startedAtMs: this.now(),
        finishedAtMs: this.now(),
        status: "skipped",
        durationMs: 0,
        trigger,
        error: "job is already running",
      };
    }
    this.inFlight.add(job.id);
    const runId = `run_${++this.runCounter}_${job.id}`;
    const startedAtMs = this.now();
    const controller = new AbortController();
    this.abortControllers.set(runId, controller);
    job.lastStatus = "running";
    this.bus.emit("scheduler.job.started", "scheduler", { jobId: job.id, runId, trigger });

    const ctx: SchedulerJobContext = { job: cloneJob(job), runId, trigger, nowMs: startedAtMs, signal: controller.signal };
    let status: SchedulerRunRecord["status"] = "ok";
    let error: string | undefined;
    let summary: string | undefined;
    try {
      const result = await this.invokeHandler(ctx);
      if (typeof result === "string") summary = result;
    } catch (err) {
      status = "error";
      error = (err as Error)?.message ?? String(err);
    } finally {
      this.abortControllers.delete(runId);
      this.inFlight.delete(job.id);
    }
    const finishedAtMs = this.now();
    const record: SchedulerRunRecord = {
      runId,
      jobId: job.id,
      startedAtMs,
      finishedAtMs,
      status,
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      trigger,
      error,
      summary,
    };
    job.lastRunAtMs = startedAtMs;
    job.lastStatus = status;
    job.lastError = error;
    job.runCount += 1;
    job.updatedAtMs = finishedAtMs;
    this.history.push(record);
    this.pruneHistory(job.id);
    this.persist();
    this.bus.emit("scheduler.job.finished", "scheduler", { jobId: job.id, runId, status, error, durationMs: record.durationMs });
    if (status === "error") {
      this.bus.emit("scheduler.job.failed", "scheduler", { jobId: job.id, runId, error });
    }
    return { ...record };
  }

  private async invokeHandler(ctx: SchedulerJobContext): Promise<string | void> {
    const job = ctx.job;
    if (job.action === "custom") {
      const handlerName = typeof job.params?.handler === "string" ? (job.params.handler as string) : job.id;
      const handler = this.handlers.customHandlers[handlerName] ?? this.handlers.customHandlers[job.id];
      if (!handler) throw new Error(`no custom handler registered for job ${job.id} (handler=${handlerName})`);
      return await handler(ctx);
    }
    if (job.action === "curator_flush") {
      if (!this.handlers.onCuratorFlush) throw new Error("curator_flush handler is not configured");
      return await this.handlers.onCuratorFlush(ctx);
    }
    if (job.action === "agent_prompt") {
      if (!this.handlers.onAgentPrompt) throw new Error("agent_prompt handler is not configured");
      return await this.handlers.onAgentPrompt(ctx);
    }
    if (job.action === "webhook_ping") {
      if (!this.handlers.onWebhookPing) throw new Error("webhook_ping handler is not configured");
      return await this.handlers.onWebhookPing(ctx);
    }
    throw new Error(`unknown job action: ${String(job.action)}`);
  }

  // -------------------------------------------------------------------------
  // Schedule math + persistence
  // -------------------------------------------------------------------------

  private computeNextRun(schedule: JobSchedule, afterMs: number): number | undefined {
    if (schedule.cron) {
      const next = nextCronRun(schedule.cron, afterMs);
      return next ?? undefined;
    }
    if (schedule.intervalMs !== undefined) {
      return afterMs + schedule.intervalMs;
    }
    return undefined;
  }

  private pruneHistory(jobId: string): void {
    // Keep only the newest `maxHistoryPerJob` records for this job.
    let count = 0;
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      if (this.history[i]!.jobId !== jobId) continue;
      count += 1;
      if (count > this.maxHistoryPerJob) this.history.splice(i, 1);
    }
  }

  private loadState(): void {
    const loaded = readJsonFile<SchedulerStateFile>(this.stateFilePath);
    if (!loaded || loaded.version !== 1 || !Array.isArray(loaded.jobs)) return;
    for (const job of loaded.jobs) {
      if (!job || typeof job.id !== "string") continue;
      const normalized: SchedulerJob = {
        ...job,
        runCount: typeof job.runCount === "number" ? job.runCount : 0,
        enabled: Boolean(job.enabled),
      };
      this.jobs.set(normalized.id, normalized);
    }
    if (Array.isArray(loaded.history)) {
      for (const rec of loaded.history) {
        if (rec && typeof rec.jobId === "string") this.history.push(rec);
      }
    }
  }

  private persist(): void {
    // Recompute overdue nextRunAtMs only when missing; never double-fire on
    // restart: a job whose nextRunAtMs is in the past fires exactly once on
    // the first tick (guarded by inFlight), then advances.
    const state: SchedulerStateFile = {
      version: 1,
      updatedAtMs: this.now(),
      jobs: [...this.jobs.values()],
      history: this.history,
    };
    writeJsonAtomic(this.stateFilePath, state);
  }
}

/**
 * Wire built-in `agent_prompt` / `webhook_ping` job handlers against an
 * `AgentPool` and a `WebhookDispatcher` (optional, for Phase 4 mounting).
 */
export function createSchedulerHandlers(deps: {
  agentPool?: import("../agents/agent-pool.js").AgentPool;
  webhooks?: import("./webhooks.js").WebhookDispatcher;
  curatorFlush?: (ctx: SchedulerJobContext) => Promise<string | void> | string | void;
}): Pick<SchedulerOptions, "onCuratorFlush" | "onAgentPrompt" | "onWebhookPing"> {
  return {
    ...(deps.curatorFlush ? { onCuratorFlush: deps.curatorFlush } : {}),
    onAgentPrompt: async (ctx) => {
      if (!deps.agentPool) throw new Error("agent_prompt job requires an AgentPool");
      const prompt = typeof ctx.job.params?.prompt === "string" ? ctx.job.params.prompt : "";
      if (prompt.trim() === "") throw new Error(`agent_prompt job ${ctx.job.id} requires params.prompt`);
      const preferred = typeof ctx.job.params?.agentId === "string" ? (ctx.job.params.agentId as string) : undefined;
      const result = await deps.agentPool.runPreferred(preferred, {
        prompt,
        system: "You are a scheduled agent task. Reply concisely.",
        metadata: { scenario: "scheduler", jobId: ctx.job.id, runId: ctx.runId },
      }, { signal: ctx.signal, timeoutMs: 60_000 });
      return result.output.slice(0, 200);
    },
    onWebhookPing: async (ctx) => {
      if (!deps.webhooks) throw new Error("webhook_ping job requires a WebhookDispatcher");
      const subId = typeof ctx.job.params?.webhookId === "string" ? (ctx.job.params.webhookId as string) : ctx.job.id;
      const deliveries = deps.webhooks.dispatch({
        eventId: `scheduler.webhook_ping:${ctx.job.id}:${ctx.runId}`,
        eventType: "scheduler.webhook_ping",
        timestampMs: ctx.nowMs,
        payload: { jobId: ctx.job.id, runId: ctx.runId, trigger: ctx.trigger },
        sourceId: typeof ctx.job.params?.sourceId === "string" ? (ctx.job.params.sourceId as string) : undefined,
      }, subId);
      if (deliveries.length === 0) {
        throw new Error(`webhook_ping: no matching enabled subscription for ${subId}`);
      }
      return `dispatched ${deliveries.length} ping(s)`;
    },
  };
}

function normalizeSchedule(schedule: JobSchedule): JobSchedule {
  if (!schedule || typeof schedule !== "object") throw new Error("schedule is required");
  const hasInterval = schedule.intervalMs !== undefined;
  const hasCron = schedule.cron !== undefined;
  if (hasInterval && hasCron) throw new Error("schedule must specify either intervalMs or cron, not both");
  if (!hasInterval && !hasCron) throw new Error("schedule requires intervalMs or cron");
  if (hasCron) {
    const expr = String(schedule.cron).trim();
    if (!isValidCron(expr)) throw new Error(`invalid cron expression: ${JSON.stringify(expr)}`);
    parseCron(expr); // validate
    return { cron: expr };
  }
  const intervalMs = Number(schedule.intervalMs);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`intervalMs must be a positive number, got ${JSON.stringify(schedule.intervalMs)}`);
  }
  return { intervalMs: Math.floor(intervalMs) };
}

function cloneJob(job: SchedulerJob): SchedulerJob {
  return {
    ...job,
    schedule: { ...job.schedule },
    params: job.params ? { ...job.params } : undefined,
  };
}

export type { CronFields };
