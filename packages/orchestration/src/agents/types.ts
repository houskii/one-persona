/**
 * Shared types for the left side of L3: the unified `AgentPool`.
 *
 * `AgentAdapter` is the single abstraction over CLI subprocess agents
 * (`codex`, `claude`, `orca`, `agy`, `dsh`, custom `cli`) and HTTP LLM
 * providers (`llm-api`).
 */
import type { ActorRef, Message } from "@one-persona/protocol";

/** Static metadata about an agent (what it is, what it costs). */
export interface AgentDescriptor {
  id: string;
  kind: "cli" | "http";
  /** Human readable label, e.g. `Codex CLI`. */
  label: string;
  /** Whether the adapter is implemented and registered. */
  implemented: boolean;
}

export interface AgentTask {
  model?: string;
  /** Optional task id used for tracking; generated when omitted. */
  id?: string;
  /** Prompt delivered to the agent (stdin or arg template). */
  prompt: string;
  /** Optional system instruction (used by HTTP models; passed to CLI when supported). */
  system?: string;
  /** Working directory for CLI agents. */
  cwd?: string;
  /** Read-only context attached to the task (never persisted raw). */
  context?: AgentContextBundle;
  /** Free-form metadata (source id, conversation urn, rule id ...). */
  metadata?: Record<string, unknown>;
}

/** Read-only context snapshot attached to an agent run. */
export interface AgentContextBundle {
  sourceId?: string;
  conversationUrn?: string;
  recentMessages?: Message[];
  memories?: string[];
  actors?: ActorRef[];
}

export interface AgentRunOptions {
  /** Hard timeout in ms (default 60_000). */
  timeoutMs?: number;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Cap on captured stdout/stderr bytes (default 2 MiB). */
  maxOutputBytes?: number;
  /** Override working directory. */
  cwd?: string;
  /** Optional partial output streaming callback. */
  onOutput?: (chunk: string) => void;
  /** Free-form metadata propagated onto run events. */
  metadata?: Record<string, unknown>;
}

export type AgentRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export interface AgentRunResult {
  runId: string;
  agentId: string;
  status: "completed" | "failed" | "cancelled" | "timed_out";
  /** Captured assistant output (stdout for CLI; `content` for HTTP). */
  output: string;
  /** Captured stderr for CLI adapters (bounded). */
  stderr?: string;
  exitCode?: number | null;
  /** Token usage when the adapter reports it (HTTP). */
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  /** Monotonic elapsed wall time in ms. */
  elapsedMs: number;
  /** Heuristic output size in bytes. */
  outputBytes: number;
  error?: string;
}

/** Live run record exposed by `AgentPool.getRun()` / `listRuns()`. */
export interface AgentRunRecord {
  runId: string;
  agentId: string;
  status: AgentRunStatus;
  taskPromptPreview: string;
  createdAtMs: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  elapsedMs?: number;
  output?: string;
  stderr?: string;
  exitCode?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  error?: string;
  outputBytes?: number;
  metadata?: Record<string, unknown>;
}

export interface AgentAdapter {
  readonly id: string;
  readonly kind: "cli" | "http";
  readonly descriptor: AgentDescriptor;
  /** Probe whether the agent is usable right now (binary present / key configured). */
  isAvailable(): Promise<boolean>;
  /**
   * Run one task. Implementations MUST honor `opts.timeoutMs` and
   * `opts.signal` and MUST guarantee child-process teardown before resolving.
   * Adapters throw `AgentRunError` carrying a `status` to distinguish
   * cancellation and timeout from generic failures.
   */
  run(task: AgentTask, opts: AgentRunOptions): Promise<AgentRunResult>;
}

export class AgentRunError extends Error {
  readonly status: "failed" | "cancelled" | "timed_out";
  readonly exitCode?: number | null;
  readonly stderr?: string;
  constructor(
    message: string,
    status: "failed" | "cancelled" | "timed_out",
    extra: { exitCode?: number | null; stderr?: string } = {},
  ) {
    super(message);
    this.name = "AgentRunError";
    this.status = status;
    this.exitCode = extra.exitCode;
    this.stderr = extra.stderr;
  }
}

export function isAgentRunError(err: unknown): err is AgentRunError {
  return err instanceof AgentRunError;
}
