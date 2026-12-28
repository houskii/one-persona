/**
 * Historical Backfill Pipeline — unified across ALL logical sources.
 *
 * Paginates backward through a conversation's persisted history via
 * `contextd.listMessages({ before_cursor })`, keeps messages whose
 * `timestamp_ms` falls inside `[start_ms, end_ms]`, drops messages already
 * covered by a persisted analysis (`<stateDir>/analyses.json`), groups the
 * remaining messages by local calendar day and splits large days into balanced
 * chunks (`splitBackfillBatches`), then summarizes each batch:
 *
 *  - via the explicitly configured `summarizer` hook, or the configured
 *    analyzer adapter on the injected `AgentPool` when it is REGISTERED AND
 *    AVAILABLE (never a silent fallback to an unrelated host CLI binary);
 *  - deterministic structured digesting otherwise.
 *
 * Each batch persists an `AnalysisRecord` (`id`, `kind`, `conversation_urn`,
 * `source_id`, `day`, `message_ids`, `message_count`, `summary`, `topics`,
 * `created_at_ms`) to `stateDir/analyses.json` (0600 atomic temp+rename write)
 * and upserts a `summary` memory item via `contextd.upsertMemory`.
 *
 * Lifecycle: `startBackfill()` validates bounds, rejects with a typed
 * `BackfillConflictError` when a job for the same conversation is already
 * `queued`/`running`, and runs the work asynchronously; `cancelJob(jobId)` and
 * `stop()` cancel in-flight work. Events `backfill.started`,
 * `backfill.progress`, `backfill.completed`, `backfill.failed` and
 * `backfill.cancelled` are emitted on the orchestration bus (topic `analysis`,
 * which streams over `/api/v1/stream`).
 *
 * ZERO platform hardcoding: only the core `Message` schema is inspected.
 */
import type { ContextItem, Message } from "@one-persona/protocol";
import { parseUrn } from "@one-persona/protocol";

import type { AgentPool } from "../agents/agent-pool.js";
import type { AgentAdapter } from "../agents/types.js";
import { actorLabel } from "../consumer/normalize.js";
import type { ContextGatewayClient } from "../gateway.js";
import type { OrchestrationEventBus } from "../util/bus.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import { extractTopicsFromTexts } from "./curator.js";

export type AnalysisKind = "backfill" | "merged";

export interface AnalysisRecord {
  agent?: string;
  id: string;
  kind: AnalysisKind;
  conversation_urn: string;
  source_id: string;
  /** Local calendar day `YYYY-MM-DD` this record covers ("" for cross-day merges). */
  day: string;
  message_ids: string[];
  message_count: number;
  summary: string;
  topics: string[];
  created_at_ms: number;
}

export type BackfillJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface BackfillJob {
  agent?: string;
  id: string;
  conversation_urn: string;
  source_id: string;
  start_ms: number;
  end_ms: number;
  skip_analyzed: boolean;
  batch_size: number;
  max_messages: number;
  status: BackfillJobStatus;
  fetched: number;
  skipped: number;
  total_messages: number;
  total_batches: number;
  completed_batches: number;
  created_ids: string[];
  truncated: boolean;
  error?: string;
  started_at_ms: number;
  updated_at_ms: number;
  finished_at_ms?: number;
}

export interface BackfillStartParams {
  agent?: string;
  conversation_urn: string;
  source_id?: string;
  start_ms: number;
  end_ms?: number;
  skip_analyzed?: boolean;
  batch_size?: number;
  max_messages?: number;
}

export interface BackfillMergeParams {
  conversation_urn: string;
  analysis_ids?: string[];
  day?: string;
}

export interface BackfillSummaryInput {
  kind: AnalysisKind;
  conversationUrn: string;
  day: string;
  messages: BackfillMessageLike[];
  /** For merges: the member summaries joined in chronological order. */
  mergedSummary?: string;
}

export interface BackfillSummary {
  summary: string;
  topics: string[];
  method?: "agent" | "summarizer" | "extractive";
}

/** Explicit summarizer hook injected by callers (e.g. an LLM wrapper in production or tests). */
export type BackfillSummarizer = (input: BackfillSummaryInput) => Promise<BackfillSummary> | BackfillSummary;

export interface BackfillOptions {
  gateway: ContextGatewayClient;
  stateDir: string;
  bus: OrchestrationEventBus;
  now?: () => number;
  /** Explicit summarizer. Overrides the AgentPool adapter and the deterministic fallback. */
  summarizer?: BackfillSummarizer;
  /** AgentPool used to resolve the configured `analyzerAgentId` adapter. */
  agentPool?: AgentPool;
  /** Preferred analyzer agent id (default `llm-api`). Only used when registered AND available. */
  analyzerAgentId?: string;
  /** Max pages fetched from `listMessages` (default 50). */
  maxPages?: number;
  /** `listMessages` page size (default 200, bounded to [1, 500]). */
  pageSize?: number;
}

/** Minimal message view consumed by batching/summarizing helpers. */
export interface BackfillMessageLike {
  messageId: string;
  urn?: string;
  timestampMs: number;
  senderLabel: string;
  text: string;
}

/** Validation error for malformed backfill bounds. */
export class BackfillValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackfillValidationError";
  }
}

/** Conflict error: another backfill job is already queued/running for the conversation. */
export class BackfillConflictError extends Error {
  readonly code = "backfill_already_running";
  readonly conversationUrn: string;
  readonly jobId: string;
  constructor(conversationUrn: string, jobId: string) {
    super(`a backfill job is already queued or running for ${conversationUrn} (${jobId})`);
    this.name = "BackfillConflictError";
    this.conversationUrn = conversationUrn;
    this.jobId = jobId;
  }
}

const ANALYSES_FILE = "analyses.json";
export const BACKFILL_BATCH_SIZE = 100;
export const BACKFILL_MAX_MESSAGES = 2000;
/** Hard cap for a persisted analysis summary (characters). */
export const MAX_SUMMARY_CHARS = 16_000;
/** Maximum number of finished (`completed`/`failed`/`cancelled`) jobs retained in memory. */
export const MAX_RETAINED_JOBS = 100;
/** Default and hard cap for the `limit` parameter of `getStatus(conversationUrn, limit)`. */
export const BACKFILL_STATUS_DEFAULT_LIMIT = 50;
export const BACKFILL_STATUS_MAX_LIMIT = 100;
const MAX_BATCH_SIZE = 500;
const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_MAX_PAGES = 50;
/** Guard against a misbehaving gateway returning the same cursor forever. */
const MAX_PAGES_HARD = 1000;

/**
 * Safe, bounded error categories surfaced on `job.error` and in the
 * `backfill.failed` event payload. Raw upstream exception text is NEVER stored
 * or emitted because it may contain file paths, credentials or stack details.
 */
export type BackfillErrorCode =
  | "backfill_failed"
  | "gateway_error"
  | "summarizer_error"
  | "persist_error"
  | "validation_error"
  | "conflict";

const ERROR_MESSAGE_BY_CODE: Record<BackfillErrorCode, string> = {
  backfill_failed: "backfill failed",
  gateway_error: "gateway request failed",
  summarizer_error: "summarization failed",
  persist_error: "failed to persist analysis state",
  validation_error: "invalid backfill parameters",
  conflict: "backfill conflict",
};

/** Build a safe error string for `job.error` from a bounded category code. */
export function sanitizeBackfillError(code: BackfillErrorCode): string {
  return ERROR_MESSAGE_BY_CODE[code] ?? ERROR_MESSAGE_BY_CODE.backfill_failed;
}

/** Map an arbitrary thrown value to a bounded, non-leaking error category. */
export function classifyBackfillError(err: unknown): BackfillErrorCode {
  if (err instanceof BackfillValidationError) return "validation_error";
  if (err instanceof BackfillConflictError) return "conflict";
  if (err instanceof BackfillCancelledError) return "backfill_failed";
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "string") {
    if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT" || code === "ENOTFOUND" || code === "EHOSTUNREACH" || code === "EPIPE") {
      return "gateway_error";
    }
    if (code === "ENOSPC" || code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EMFILE" || code === "ENFILE") {
      return "persist_error";
    }
  }
  return "backfill_failed";
}

/** Truncate a summary to a hard character limit (never mutates the input). */
function capSummary(text: string, max: number = MAX_SUMMARY_CHARS): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}

/** Format local calendar day `YYYY-MM-DD` for a ms timestamp. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dayKey(input: { timestampMs?: number; timestamp_ms?: number; day?: string }): string {
  if (typeof input.day === "string" && input.day !== "") return input.day;
  const ts = typeof input.timestampMs === "number" ? input.timestampMs : input.timestamp_ms;
  return localDay(ts ?? 0);
}

/**
 * Group messages by local calendar day (`YYYY-MM-DD`) and split days whose
 * count exceeds `batchSize` into `Math.ceil(len / batchSize)` balanced chunks.
 *
 * Day boundaries follow the chronologically sorted order of the input so that
 * out-of-order arrivals never split a day into two batches.
 */
export function splitBackfillBatches<T extends { timestampMs?: number; timestamp_ms?: number; day?: string }>(
  messages: readonly T[],
  batchSize: number = BACKFILL_BATCH_SIZE,
): T[][] {
  if (messages.length === 0) return [];
  const limit = Math.max(1, Math.floor(Number.isFinite(batchSize) ? batchSize : BACKFILL_BATCH_SIZE));
  // Stable sort by day then timestamp (preserves input order within equal keys).
  const indexed = messages.map((m, i) => ({ m, i, dk: dayKey(m), ts: m.timestampMs ?? m.timestamp_ms ?? 0 }));
  indexed.sort((a, b) => (a.dk < b.dk ? -1 : a.dk > b.dk ? 1 : a.ts - b.ts || a.i - b.i));
  const days: T[][] = [];
  let current: T[] = [];
  let currentDay: string | null = null;
  for (const { m, dk } of indexed) {
    if (current.length > 0 && dk !== currentDay) {
      days.push(current);
      current = [];
    }
    currentDay = dk;
    current.push(m);
  }
  if (current.length > 0) days.push(current);

  const batches: T[][] = [];
  for (const rows of days) {
    if (rows.length <= limit) {
      batches.push(rows);
      continue;
    }
    const chunks = Math.ceil(rows.length / limit);
    const base = Math.floor(rows.length / chunks);
    const extra = rows.length % chunks;
    let offset = 0;
    for (let index = 0; index < chunks; index += 1) {
      const size = base + (index < extra ? 1 : 0);
      batches.push(rows.slice(offset, offset + size));
      offset += size;
    }
  }
  return batches;
}

function normalizeMessage(message: Message): BackfillMessageLike {
  return {
    messageId: message.native_id,
    urn: message.urn,
    timestampMs: message.timestamp_ms,
    senderLabel: actorLabel(message.sender),
    text: message.text ?? "",
  };
}

function isSystemMessage(message: Message): boolean {
  return message.content_type === "system" || message.status === "recalled" || message.status === "deleted";
}

/** Deterministic structured digest used when no explicit analyzer is configured/available. */
export function buildDeterministicSummary(input: BackfillSummaryInput): BackfillSummary {
  if (input.kind === "merged") {
    const text = capSummary((input.mergedSummary ?? "").trim() || "No content to merge.");
    return {
      summary: text,
      topics: extractTopicsFromTexts([text], 8),
      method: "extractive",
    };
  }
  const texts = input.messages.map((m) => m.text).filter((t) => t.trim() !== "");
  const topics = extractTopicsFromTexts(texts, 8);
  const lines: string[] = [];
  if (input.messages.length > 0) {
    lines.push(`Day ${input.day} (${input.messages.length} message${input.messages.length === 1 ? "" : "s"}):`);
    const shown = input.messages.slice(0, 20);
    for (const m of shown) {
      const excerpt = m.text.replace(/\s+/g, " ").trim();
      lines.push(`- ${m.senderLabel}: ${excerpt.length > 160 ? `${excerpt.slice(0, 157)}...` : excerpt}`);
    }
    if (input.messages.length > shown.length) {
      lines.push(`- ... and ${input.messages.length - shown.length} more`);
    }
  } else {
    lines.push(`Day ${input.day} (no textual content).`);
  }
  return { summary: capSummary(lines.join("\n")), topics, method: "extractive" };
}

/**
 * Parse an analyzer adapter's JSON output. Returns null when the output is not
 * usable JSON so the caller falls back to the deterministic digest.
 */
function parseAnalyzerSummary(raw: string): BackfillSummary | null {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1]!.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: { summary?: unknown; topics?: unknown };
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as typeof parsed;
  } catch {
    return null;
  }
  const summary = typeof parsed.summary === "string" ? parsed.summary : "";
  const topics = Array.isArray(parsed.topics)
    ? parsed.topics.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().toLowerCase())
    : [];
  if (summary.trim() === "") return null;
  return { summary, topics, method: "agent" };
}

function buildAnalyzerPrompt(input: BackfillSummaryInput): string {
  const lines: string[] = [];
  if (input.kind === "merged") {
    lines.push("Merge the following conversation analyses into one coherent summary.");
    lines.push(input.mergedSummary ?? "");
  } else {
    lines.push(`Summarize the following conversation messages from ${input.day}.`);
    for (const m of input.messages.slice(0, 200)) {
      lines.push(`[${m.senderLabel}] ${m.text}`);
    }
  }
  lines.push("");
  lines.push('Return strict JSON: {"summary": string, "topics": string[]}.');
  return lines.join("\n");
}

/** Format an `id` fragment for URNs (only lowercase letters, digits, `_`, `-`). */
function makeMemoryUrn(id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  try {
    return `op://memory-local/item/analysis_${safe}`;
  } catch {
    return `op://memory-local/item/analysis_${safe}`;
  }
}

function makeId(prefix: string, nowMs: number, counter: number): string {
  return `${prefix}_${nowMs.toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

interface PersistedAnalysesFile {
  version: 1;
  analyses: AnalysisRecord[];
}

export class BackfillScenario {
  private readonly gateway: ContextGatewayClient;
  private readonly bus: OrchestrationEventBus;
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly summarizer: BackfillSummarizer | undefined;
  private readonly agentPool: AgentPool | undefined;
  private readonly analyzerAgentId: string;
  private readonly maxPages: number;
  private readonly pageSize: number;

  private analysesPath: string;
  private analyses: AnalysisRecord[] = [];
  private jobs = new Map<string, BackfillJob>();
  private controllers = new Map<string, AbortController>();
  private running = new Map<string, Promise<void>>();
  /** Message ids/URNs covered by any persisted analysis (backfill or merged). */
  private analyzedMessageIds = new Set<string>();
  /** Backfill job ids whose `backfill.completed` event has already been emitted. */
  private completedEmitted = new Set<string>();
  private counter = 0;

  constructor(options: BackfillOptions) {
    this.gateway = options.gateway;
    this.stateDir = options.stateDir;
    this.bus = options.bus;
    this.now = options.now ?? (() => Date.now());
    this.summarizer = options.summarizer;
    this.agentPool = options.agentPool;
    this.analyzerAgentId = options.analyzerAgentId ?? "llm-api";
    this.maxPages = Math.max(1, Math.min(MAX_PAGES_HARD, options.maxPages ?? DEFAULT_MAX_PAGES));
    this.pageSize = Math.max(1, Math.min(500, options.pageSize ?? DEFAULT_PAGE_SIZE));
    this.analysesPath = statePath(options.stateDir, ANALYSES_FILE);
    this.loadAnalyses();
  }

  // -------------------------------------------------------------------------
  // Persistence
  // -------------------------------------------------------------------------

  private loadAnalyses(): void {
    const loaded = readJsonFile<PersistedAnalysesFile>(this.analysesPath);
    const records = loaded && loaded.version === 1 && Array.isArray(loaded.analyses) ? loaded.analyses : [];
    this.analyses = records.filter((r) => r && typeof r.id === "string" && Array.isArray(r.message_ids));
    this.rebuildAnalyzedIndex();
  }

  private rebuildAnalyzedIndex(): void {
    this.analyzedMessageIds = new Set<string>();
    for (const record of this.analyses) {
      for (const id of record.message_ids) this.analyzedMessageIds.add(id);
    }
  }

  /**
   * Atomically write a candidate analyses array to disk. Callers MUST stage
   * the disk write BEFORE mutating in-memory state so a write failure leaves
   * memory untouched (rollback safety).
   */
  private writeAnalyses(next: AnalysisRecord[]): void {
    writeJsonAtomic(this.analysesPath, { version: 1, analyses: next } satisfies PersistedAnalysesFile);
  }

  /** Apply a committed candidate array to in-memory state (after disk write). */
  private commitAnalyses(next: AnalysisRecord[]): void {
    this.analyses = next;
    this.rebuildAnalyzedIndex();
  }

  // -------------------------------------------------------------------------
  // Job lifecycle
  // -------------------------------------------------------------------------

  /**
   * Start a historical backfill job. Validates bounds, rejects a concurrent
   * job for the same conversation with `BackfillConflictError`, then runs the
   * job asynchronously. The returned snapshot is the initial `queued` job.
   */
  startBackfill(params: BackfillStartParams): BackfillJob {
    const conversationUrn = typeof params.conversation_urn === "string" ? params.conversation_urn.trim() : "";
    if (conversationUrn === "") throw new BackfillValidationError("conversation_urn must be non-empty");
    const startMs = params.start_ms;
    const nowMs = this.now();
    const endMs = params.end_ms === undefined ? nowMs : params.end_ms;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
      throw new BackfillValidationError("start_ms must be a finite number less than end_ms");
    }
    const batchSize = params.batch_size ?? BACKFILL_BATCH_SIZE;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
      throw new BackfillValidationError(`batch_size must be an integer in [1, ${MAX_BATCH_SIZE}]`);
    }
    const maxMessages = params.max_messages ?? BACKFILL_MAX_MESSAGES;
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > BACKFILL_MAX_MESSAGES) {
      throw new BackfillValidationError(`max_messages must be an integer in [1, ${BACKFILL_MAX_MESSAGES}]`);
    }
    const skipAnalyzed = params.skip_analyzed !== false;

    // Reject concurrent jobs on the same conversation.
    for (const job of this.jobs.values()) {
      if (job.conversation_urn === conversationUrn && (job.status === "queued" || job.status === "running")) {
        throw new BackfillConflictError(conversationUrn, job.id);
      }
    }

    const jobId = makeId("bf", nowMs, ++this.counter);
    const job: BackfillJob = {
      id: jobId,
      conversation_urn: conversationUrn,
      source_id: params.source_id ?? "",
      start_ms: startMs,
      end_ms: endMs,
      ...(params.agent ? {agent:params.agent} : {}),
      skip_analyzed: skipAnalyzed,
      batch_size: batchSize,
      max_messages: maxMessages,
      status: "queued",
      fetched: 0,
      skipped: 0,
      total_messages: 0,
      total_batches: 0,
      completed_batches: 0,
      created_ids: [],
      truncated: false,
      started_at_ms: nowMs,
      updated_at_ms: nowMs,
    };
    this.jobs.set(jobId, job);
    this.pruneRetainedJobs();
    const controller = new AbortController();
    this.controllers.set(jobId, controller);

    this.bus.emit("backfill.started", "analysis", {
      ...this.snapshot(job),
      job_id: job.id,
    });
    const run = this.runJob(job, controller.signal).catch((err) => {
      // Defensive: runJob handles its own errors; never throw unhandled.
      this.finishFailed(job, err);
    });
    this.running.set(jobId, run);
    void run.finally(() => {
      this.running.delete(jobId);
      this.controllers.delete(jobId);
    });
    return this.snapshot(job);
  }

  private snapshot(job: BackfillJob): BackfillJob {
    return { ...job, created_ids: [...job.created_ids] };
  }

  private update(job: BackfillJob, changes: Partial<BackfillJob>, eventType: string, eventPayload?: Record<string, unknown>): void {
    Object.assign(job, changes);
    job.updated_at_ms = this.now();
    const payload = eventPayload ?? {};
    const { id, conversation_urn, source_id, ...rest } = job;
    this.bus.emit(eventType, "analysis", {
      job_id: id,
      conversation_urn,
      source_id,
      ...rest,
      ...payload,
    });
  }

  private async runJob(job: BackfillJob, signal: AbortSignal): Promise<void> {
    job.status = "running";
    job.updated_at_ms = this.now();
    try {
      const { messages, fetched, truncated } = await this.fetchMessages(job, signal);
      job.fetched = fetched;
      job.truncated = truncated;
      if (signal.aborted) {
        this.finishCancelled(job);
        return;
      }
      let candidates = messages.filter((m) => !isSystemMessage(m));
      if (job.skip_analyzed && candidates.length > 0) {
        const before = candidates.length;
        candidates = candidates.filter((m) => !this.isAnalyzed(m));
        job.skipped = before - candidates.length;
      }
      const batches = splitBackfillBatches(
        candidates.map((message) => ({
          message,
          timestampMs: message.timestamp_ms,
        })),
        job.batch_size,
      ).map((chunk) => chunk.map((c) => c.message));

      job.total_messages = candidates.length;
      job.total_batches = batches.length;
      job.updated_at_ms = this.now();
      this.emitProgress(job, "fetched");

      for (let index = 0; index < batches.length; index += 1) {
        if (signal.aborted) {
          this.finishCancelled(job);
          return;
        }
        const batch = batches[index]!;
        let record: AnalysisRecord;
        try {
          record = await this.analyzeBatch(job, batch, index, signal, (committed) => {
            // Commit the batch to job accounting the instant `persistRecord`
            // commits it. From then on the record IS counted and persisted, so
            // a later abort (e.g. between two batches) must still report it.
            job.created_ids.push(committed.id);
            job.completed_batches = job.created_ids.length;
            job.updated_at_ms = this.now();
          });
        } catch (err) {
          if (err instanceof BackfillCancelledError || signal.aborted) {
            this.finishCancelled(job);
            return;
          }
          throw err;
        }
        this.emitProgress(job, "analyzed", { analysis_id: record.id, batch_index: index });
      }

      job.status = "completed";
      job.finished_at_ms = this.now();
      job.updated_at_ms = job.finished_at_ms;
      this.completedEmitted.add(job.id);
      this.pruneRetainedJobs();
      const { id, conversation_urn, source_id, ...rest } = job;
      this.bus.emit("backfill.completed", "analysis", {
        job_id: id,
        conversation_urn,
        source_id,
        ...rest,
      });
    } catch (err) {
      if (signal.aborted) {
        this.finishCancelled(job);
        return;
      }
      this.finishFailed(job, err);
    }
  }

  private emitProgress(job: BackfillJob, phase: "fetched" | "analyzed", extra: Record<string, unknown> = {}): void {
    const { id, conversation_urn, source_id, ...rest } = job;
    this.bus.emit("backfill.progress", "analysis", {
      job_id: id,
      conversation_urn,
      source_id,
      phase,
      ...rest,
      ...extra,
    });
  }

  private finishFailed(job: BackfillJob, error: unknown): void {
    if (job.status === "failed" || job.status === "cancelled" || job.status === "completed") return;
    job.status = "failed";
    // NEVER store or emit raw upstream exception text (paths/tokens/stacks).
    // Map to a safe, bounded category captured BEFORE any state mutation.
    const code = error instanceof BackfillJobError ? error.code : classifyBackfillError(error);
    job.error = sanitizeBackfillError(code);
    job.finished_at_ms = this.now();
    job.updated_at_ms = job.finished_at_ms;
    this.pruneRetainedJobs();
    const { id, conversation_urn, source_id, ...rest } = job;
    this.bus.emit("backfill.failed", "analysis", {
      job_id: id,
      conversation_urn,
      source_id,
      ...rest,
      error_code: code,
    });
  }

  private finishCancelled(job: BackfillJob): void {
    if (job.status === "cancelled" || job.status === "completed" || job.status === "failed") return;
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.updated_at_ms = job.finished_at_ms;
    this.pruneRetainedJobs();
    const { id, conversation_urn, source_id, ...rest } = job;
    this.bus.emit("backfill.cancelled", "analysis", {
      job_id: id,
      conversation_urn,
      source_id,
      ...rest,
    });
  }

  /**
   * Bound in-memory job retention: keep at most `MAX_RETAINED_JOBS` terminal
   * jobs, evicting the oldest finished ones (and pruning their ids from
   * `completedEmitted`). Active (`queued`/`running`) jobs are never evicted.
   */
  private pruneRetainedJobs(): void {
    const terminal = new Set<BackfillJobStatus>(["completed", "failed", "cancelled"]);
    const finished = [...this.jobs.values()].filter((j) => terminal.has(j.status));
    if (finished.length <= MAX_RETAINED_JOBS) return;
    finished.sort((a, b) => (a.finished_at_ms ?? a.updated_at_ms ?? 0) - (b.finished_at_ms ?? b.updated_at_ms ?? 0) || a.started_at_ms - b.started_at_ms);
    const excess = finished.length - MAX_RETAINED_JOBS;
    for (const job of finished.slice(0, excess)) {
      this.jobs.delete(job.id);
      this.completedEmitted.delete(job.id);
    }
  }

  private isAnalyzed(message: Message): boolean {
    return this.analyzedMessageIds.has(message.native_id) || this.analyzedMessageIds.has(message.urn);
  }

  // -------------------------------------------------------------------------
  // Fetching
  // -------------------------------------------------------------------------

  /**
   * Paginate backward via `listMessages({ before_cursor })`, collecting up to
   * `job.max_messages` non-system messages whose timestamp is in
   * `[job.start_ms, job.end_ms]`. Messages are returned in chronological order.
   */
  private async fetchMessages(
    job: BackfillJob,
    signal: AbortSignal,
  ): Promise<{ messages: Message[]; fetched: number; truncated: boolean }> {
    const collected: Message[] = [];
    const seen = new Set<string>();
    let beforeCursor: string | null | undefined;
    let fetched = 0;
    let truncated = false;
    const conversationId = job.conversation_urn;
    const listParamsBase = {
      conversation_id: conversationId,
      ...(job.source_id ? { source_id: job.source_id } : {}),
    };

    for (let page = 0; page < this.maxPages; page += 1) {
      if (signal.aborted) break;
      let res;
      try {
        res = await this.gateway.listMessages({
          ...listParamsBase,
          ...(beforeCursor ? { before_cursor: beforeCursor } : {}),
          limit: this.pageSize,
        });
      } catch (err) {
        // A cursor the gateway no longer recognizes ends the walk cleanly.
        if (beforeCursor && /\bcursor\b/i.test(err instanceof Error ? err.message : String(err))) break;
        throw err;
      }
      const items = res?.items ?? [];
      if (items.length === 0) break;
      for (const message of items) {
        const dedupeKey = message.urn || message.native_id;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        fetched += 1;
        if (message.timestamp_ms < job.start_ms) continue;
        if (message.timestamp_ms > job.end_ms) continue;
        if (isSystemMessage(message)) continue;
        if (collected.length >= job.max_messages) {
          truncated = true;
          continue;
        }
        collected.push(message);
      }
      const nextCursor = res?.next_cursor ?? null;
      if (!res?.has_more) break;
      if (!nextCursor || nextCursor === beforeCursor) {
        // The gateway signaled more pages without a usable cursor; if it
        // returned fewer items than requested we have reached the end.
        if (items.length < this.pageSize) break;
        // Otherwise fall back to the oldest item's URN as the cursor.
        const oldest = items.reduce((a, b) => (a.timestamp_ms <= b.timestamp_ms ? a : b));
        const fallback = oldest.urn || oldest.native_id;
        if (!fallback || fallback === beforeCursor) break;
        beforeCursor = fallback;
        continue;
      }
      beforeCursor = nextCursor;
    }

    collected.sort((a, b) => a.timestamp_ms - b.timestamp_ms || (a.urn < b.urn ? -1 : a.urn > b.urn ? 1 : 0));
    return { messages: collected, fetched, truncated };
  }

  // -------------------------------------------------------------------------
  // Summarization
  // -------------------------------------------------------------------------

  private async configuredAnalyzer(id = this.analyzerAgentId): Promise<AgentAdapter | undefined> {
    if (!this.agentPool) return undefined;
    const adapter = this.agentPool.getAdapter(id);
    if (!adapter) return undefined;
    try {
      if (!(await adapter.isAvailable())) return undefined;
    } catch {
      return undefined;
    }
    return adapter;
  }

  private async summarize(input: BackfillSummaryInput, job: BackfillJob): Promise<BackfillSummary> {
    const agent = job.agent;
    if (!agent && this.summarizer) {
      const out = await this.summarizer(input);
      if (out && typeof out.summary === "string" && out.summary.trim() !== "") {
        return { summary: out.summary, topics: out.topics ?? [], method: out.method ?? "summarizer" };
      }
    }
    const adapter = await this.configuredAnalyzer(agent);
    if (adapter && this.agentPool) {
      try {
        const res = await this.agentPool.run(
          agent || this.analyzerAgentId,
          {
            prompt: buildAnalyzerPrompt(input),
            system: "You are a context analyst. Reply with JSON only.",
            metadata: { scenario: "backfill", jobId: job.id },
          },
          { timeoutMs: agent ? 120_000 : 20_000, metadata: { scenario: "backfill", jobId: job.id } },
        );
        if (res.status !== "completed") throw Error("agent_failed");
        const parsed = parseAnalyzerSummary(res.output ?? "");
        if (parsed) return parsed;
      } catch {
        /* fall through to deterministic digest */
      }
    }
    if (agent) throw Error("Agent 未返回有效的分析结果");
    return buildDeterministicSummary(input);
  }

  private async analyzeBatch(
    job: BackfillJob,
    batch: Message[],
    index: number,
    signal: AbortSignal,
    onCommitted?: (record: AnalysisRecord) => void,
  ): Promise<AnalysisRecord> {
    const formatted: BackfillMessageLike[] = batch.map(normalizeMessage);
    const day = localDay(batch[0]?.timestamp_ms ?? this.now());
    let summary: BackfillSummary;
    try {
      summary = await this.summarize(
        { kind: "backfill", conversationUrn: job.conversation_urn, day, messages: formatted },
        job,
      );
    } catch (err) {
      throw new BackfillJobError("summarizer_error", err);
    }
    if (signal.aborted) {
      // The batch finished after cancellation; do not persist or emit.
      throw new BackfillCancelledError();
    }
    const nowMs = this.now();
    const record: AnalysisRecord = {
      id: makeId("an", nowMs, ++this.counter),
      kind: "backfill",
      ...(job.agent ? {agent:job.agent} : {}),
      conversation_urn: job.conversation_urn,
      source_id: job.source_id || batch[0]?.source_id || "memory-local",
      day,
      message_ids: batch.map((m) => m.native_id),
      message_count: batch.length,
      summary: capSummary(summary.summary),
      topics: summary.topics,
      created_at_ms: nowMs,
    };
    await this.persistRecord(record, batch, index, signal, onCommitted);
    return record;
  }

  /**
   * Persist one batch analysis atomically with respect to cancellation and
   * rollback safety:
   *  1. abort check immediately BEFORE the memory upsert;
   *  2. memory upsert (no in-memory state touched yet);
   *  3. abort check immediately AFTER the upsert -> throw `BackfillCancelledError`
   *     WITHOUT pushing `this.analyses`, WITHOUT touching `analyzedMessageIds`
   *     and WITHOUT writing `analyses.json`, so a cancelled job reporting
   *     `completed_batches = 0` never leaves an uncounted persisted record or
   *     skips those messages on retry;
   *  4. stage the disk write of the candidate array FIRST;
   *  5. only then commit `this.analyses` + `analyzedMessageIds` in memory and
   *     invoke `onCommitted` (job accounting).
   */
  private async persistRecord(
    record: AnalysisRecord,
    batch: Message[],
    batchIndex: number,
    signal?: AbortSignal,
    onCommitted?: (record: AnalysisRecord) => void,
  ): Promise<void> {
    if (signal?.aborted) throw new BackfillCancelledError();
    try {
      await this.upsertSummaryMemory(record, batch, batchIndex);
    } catch (err) {
      throw new BackfillJobError("gateway_error", err);
    }
    if (signal?.aborted) throw new BackfillCancelledError();
    const next = [...this.analyses, record];
    try {
      this.writeAnalyses(next);
    } catch (err) {
      throw new BackfillJobError("persist_error", err);
    }
    this.analyses = next;
    for (const id of record.message_ids) this.analyzedMessageIds.add(id);
    for (const m of batch) {
      this.analyzedMessageIds.add(m.native_id);
      this.analyzedMessageIds.add(m.urn);
    }
    onCommitted?.(record);
  }

  private async upsertSummaryMemory(record: AnalysisRecord, batch: Message[], batchIndex: number): Promise<void> {
    const relatedUrns = batch
      .map((m) => m.urn)
      .filter((u) => {
        try {
          parseUrn(u);
          return true;
        } catch {
          return false;
        }
      })
      .slice(0, 100);
    let roles: Record<string, string> | undefined;
    try {
      const parsed = parseUrn(record.conversation_urn);
      roles = { [parsed.source_id]: "source" };
    } catch {
      roles = undefined;
    }
    const item: ContextItem = {
      urn: makeMemoryUrn(record.id),
      source_id: "memory-local",
      kind: "memory",
      title: record.kind === "merged" ? `Merged analysis ${record.day || ""}`.trim() : `Backfill ${record.day}`,
      text: record.summary,
      timestamp_ms: record.created_at_ms,
      actors: [],
      parent_urn: relatedConversationOrNull(record.conversation_urn),
      tags: [...new Set(["backfill", `kind:summary`, record.kind, record.day, ...record.topics].filter((t) => t !== ""))].slice(0, 16),
      ext: {
        backfill: {
          analysis_id: record.id,
          kind: record.kind,
          source_id: record.source_id,
          conversation_urn: record.conversation_urn,
          day: record.day,
          message_ids: record.message_ids,
          message_count: record.message_count,
          batch_index: batchIndex,
          related_urns: relatedUrns,
          ...(roles ? { roles } : {}),
        },
      },
    };
    await this.gateway.upsertMemory(item);
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /**
   * Current (or most recent) job for the given conversation, or all jobs.
   * The returned map is bounded by `MAX_RETAINED_JOBS`; `limit` (clamped to
   * `[1, 100]`, default 50) additionally bounds how many jobs are inspected,
   * newest first.
   */
  getStatus(conversationUrn?: string, limit: number = BACKFILL_STATUS_DEFAULT_LIMIT): BackfillJob | undefined {
    const capped = Math.max(1, Math.min(BACKFILL_STATUS_MAX_LIMIT, Math.floor(Number.isFinite(limit) ? limit : BACKFILL_STATUS_DEFAULT_LIMIT)));
    const ordered = [...this.jobs.values()].sort((a, b) => b.started_at_ms - a.started_at_ms);
    let latest: BackfillJob | undefined;
    let inspected = 0;
    for (const job of ordered) {
      if (conversationUrn !== undefined && job.conversation_urn !== conversationUrn) continue;
      if (inspected >= capped) break;
      inspected += 1;
      if (!latest || job.started_at_ms >= latest.started_at_ms) latest = job;
    }
    return latest ? this.snapshot(latest) : undefined;
  }

  getJob(jobId: string): BackfillJob | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.snapshot(job) : undefined;
  }

  listJobs(limit?: number): BackfillJob[] {
    const ordered = [...this.jobs.values()].map((j) => this.snapshot(j)).sort((a, b) => b.started_at_ms - a.started_at_ms);
    if (limit === undefined) return ordered;
    const capped = Math.max(1, Math.min(BACKFILL_STATUS_MAX_LIMIT, Math.floor(Number.isFinite(limit) ? limit : BACKFILL_STATUS_DEFAULT_LIMIT)));
    return ordered.slice(0, capped);
  }

  /** Cancel a queued/running job. Returns true when the job was cancelled. */
  cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    if (job.status !== "queued" && job.status !== "running") return false;
    const controller = this.controllers.get(jobId);
    controller?.abort();
    if (!controller) this.finishCancelled(job);
    return true;
  }

  listAnalyses(params: { conversation_urn?: string; limit?: number } = {}): AnalysisRecord[] {
    const limit = params.limit === undefined ? 100 : Math.max(1, Math.min(500, params.limit));
    return this.analyses
      .filter((a) => (params.conversation_urn ? a.conversation_urn === params.conversation_urn : true))
      .slice(-limit)
      .reverse()
      .map(cloneAnalysis);
  }

  getAnalysis(id: string): AnalysisRecord | undefined {
    const found = this.analyses.find((a) => a.id === id);
    return found ? cloneAnalysis(found) : undefined;
  }

  /**
   * Merge multiple persisted analyses (or all analyses of a day) for a
   * conversation into one `merged` record. The member analyses remain on disk.
   *
   * Bounds:
   *  - `analysis_ids` are deduplicated; every requested id must exist and belong
   *    to `conversation_urn` (otherwise a `BackfillValidationError` is thrown);
   *  - at least 2 distinct member records are required;
   *  - already-merged records (`kind === "merged"`) are rejected to prevent
   *    recursive merge inflation;
   *  - the joined input and the resulting summary are capped at
   *    `MAX_SUMMARY_CHARS`.
   */
  async mergeAnalyses(params: BackfillMergeParams): Promise<AnalysisRecord> {
    const conversationUrn = typeof params.conversation_urn === "string" ? params.conversation_urn.trim() : "";
    if (conversationUrn === "") throw new BackfillValidationError("conversation_urn must be non-empty");
    const conversationAnalyses = this.analyses.filter((a) => a.conversation_urn === conversationUrn);
    const byId = new Map(conversationAnalyses.map((a) => [a.id, a]));
    let members: AnalysisRecord[];
    if (params.analysis_ids && params.analysis_ids.length > 0) {
      const requested = [...new Set(params.analysis_ids)];
      const missing = requested.filter((id) => !byId.has(id));
      if (missing.length > 0) {
        throw new BackfillValidationError("one or more analysis_ids were not found for this conversation");
      }
      members = requested.map((id) => byId.get(id)!);
    } else if (params.day) {
      members = conversationAnalyses.filter((a) => a.day === params.day);
    } else {
      members = conversationAnalyses;
    }
    if (members.length < 2) {
      throw new BackfillValidationError("merge requires at least two analyses");
    }
    if (members.some((m) => m.kind === "merged")) {
      throw new BackfillValidationError("cannot merge already-merged analyses");
    }
    members.sort((a, b) => a.created_at_ms - b.created_at_ms);

    const messageIds: string[] = [];
    const seenIds = new Set<string>();
    for (const m of members) {
      for (const id of m.message_ids) {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        messageIds.push(id);
      }
    }
    const days = [...new Set(members.map((m) => m.day).filter(Boolean))].sort();
    const day = days.length === 1 ? days[0]! : "";
    const mergedSummary = capSummary(
      members
        .map((m) => `[${m.day || "analysis"}] ${m.summary}`)
        .join("\n"),
    );
    const summary = await this.summarize(
      {
        kind: "merged",
        conversationUrn,
        day,
        messages: messageIds.map((id) => ({ messageId: id, timestampMs: 0, senderLabel: "", text: "" })),
        mergedSummary,
      },
      { id: "merge" } as BackfillJob,
    );
    const nowMs = this.now();
    const record: AnalysisRecord = {
      id: makeId("mg", nowMs, ++this.counter),
      kind: "merged",
      conversation_urn: conversationUrn,
      source_id: members[0]!.source_id,
      day,
      message_ids: messageIds,
      message_count: messageIds.length,
      summary: capSummary(summary.summary),
      topics: summary.topics,
      created_at_ms: nowMs,
    };
    await this.upsertSummaryMemory(record, [], 0);
    const next = [...this.analyses, record];
    this.writeAnalyses(next);
    this.commitAnalyses(next);
    this.bus.emit("analysis.merged", "analysis", {
      analysis_id: record.id,
      conversation_urn: conversationUrn,
      member_ids: members.map((m) => m.id),
      day: record.day,
    });
    return cloneAnalysis(record);
  }

  deleteAnalysis(id: string): boolean {
    const idx = this.analyses.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    const next = this.analyses.filter((_, i) => i !== idx);
    // Stage the disk write BEFORE mutating in-memory state (rollback safety).
    this.writeAnalyses(next);
    this.commitAnalyses(next);
    this.bus.emit("analysis.deleted", "analysis", { analysis_id: id });
    return true;
  }

  /**
   * Cancel every active backfill job and await their termination. Idempotent.
   */
  async stop(): Promise<void> {
    for (const job of this.jobs.values()) {
      if (job.status === "queued" || job.status === "running") {
        this.controllers.get(job.id)?.abort();
      }
    }
    const pending = [...this.running.values()];
    await Promise.allSettled(pending);
  }
}

/** Internal cancellation sentinel used to abort a batch after a cancel signal. */
class BackfillCancelledError extends Error {
  constructor() {
    super("backfill cancelled");
    this.name = "BackfillCancelledError";
  }
}

/**
 * Internal wrapper that carries a safe, bounded error category. The raw
 * underlying error is kept only for the cause chain and is NEVER copied into
 * `job.error` or event payloads.
 */
class BackfillJobError extends Error {
  readonly code: BackfillErrorCode;
  constructor(code: BackfillErrorCode, cause: unknown) {
    super(sanitizeBackfillError(code));
    this.name = "BackfillJobError";
    this.code = code;
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", { value: cause, enumerable: false, configurable: true, writable: true });
    }
  }
}

function cloneAnalysis(record: AnalysisRecord): AnalysisRecord {
  return { ...record, message_ids: [...record.message_ids], topics: [...record.topics] };
}

function relatedConversationOrNull(urn: string): string | null {
  try {
    parseUrn(urn);
    return urn;
  } catch {
    return null;
  }
}
