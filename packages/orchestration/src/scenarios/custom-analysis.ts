/**
 * Custom Analyses — user-requested, ad-hoc analyses over a conversation's
 * recent (or explicitly selected) messages.
 *
 * `analyze({ conversation_urn, instruction, count, message_ids, want_reply })`:
 *  - validates the instruction (trimmed non-empty, <= 4000 chars) and `count`
 *    in `[1, 500]`;
 *  - fetches messages via `contextd.listMessages` (or filters to the explicit
 *    `message_ids`);
 *  - invokes the explicitly configured `analyzer` (or the configured
 *    `AgentPool` adapter when registered AND available — never a silent
 *    fallback to an unrelated host CLI), falling back to deterministic
 *    structured analysis;
 *  - persists a `CustomAnalysisRecord` to `<stateDir>/custom-analyses.json`
 *    (0600 atomic temp+rename write).
 *
 * PROPOSE-ONLY invariant: when `want_reply` is true the analyzer produces a
 * `suggested_reply` string that is returned purely as draft text. This module
 * NEVER calls `contextd.requestAction` — turning a draft into a real outbound
 * message is exclusively the user's approval-gated path via L2/L4.
 */
import type { Message } from "@one-persona/protocol";

import type { AgentPool } from "../agents/agent-pool.js";
import type { AgentAdapter } from "../agents/types.js";
import { actorLabel } from "../consumer/normalize.js";
import type { ContextGatewayClient } from "../gateway.js";
import type { OrchestrationEventBus } from "../util/bus.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import { extractTopicsFromTexts } from "./curator.js";

export interface CustomAnalysisRecord {
  agent?: string;
  id: string;
  conversation_urn: string;
  source_id: string;
  instruction: string;
  message_ids: string[];
  message_count: number;
  summary: string;
  suggested_reply?: string;
  created_at_ms: number;
}

export interface CustomAnalysisParams {
  agent?: string;
  conversation_urn: string;
  source_id?: string;
  instruction: string;
  count?: number;
  message_ids?: string[];
  want_reply?: boolean;
}

export interface CustomAnalysisInput {
  conversationUrn: string;
  instruction: string;
  messages: Array<{ messageId: string; senderLabel: string; text: string; timestampMs: number }>;
  wantReply: boolean;
}

export interface CustomAnalysisOutput {
  summary: string;
  suggested_reply?: string;
  topics?: string[];
}

export type CustomAnalyzer = (input: CustomAnalysisInput) => Promise<CustomAnalysisOutput> | CustomAnalysisOutput;

export interface CustomAnalysisOptions {
  gateway: ContextGatewayClient;
  stateDir: string;
  bus: OrchestrationEventBus;
  now?: () => number;
  /** Explicit analyzer hook. Overrides AgentPool adapter + deterministic fallback. */
  analyzer?: CustomAnalyzer;
  /** AgentPool used to resolve the configured `analyzerAgentId` adapter. */
  agentPool?: AgentPool;
  /** Preferred analyzer agent id (default `llm-api`); used only when registered AND available. */
  analyzerAgentId?: string;
  /** `listMessages` page size (default 500, bounded [1, 500]). */
  pageSize?: number;
}

export class CustomAnalysisValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomAnalysisValidationError";
  }
}

const CUSTOM_FILE = "custom-analyses.json";
const MAX_INSTRUCTION_CHARS = 4000;
const MAX_COUNT = 500;
const MIN_COUNT = 1;
const DEFAULT_COUNT = 50;

interface PersistedCustomFile {
  version: 1;
  analyses: CustomAnalysisRecord[];
}

function makeId(nowMs: number, counter: number): string {
  return `ca_${nowMs.toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Deterministic structured analysis used when no analyzer is configured/available. */
export function buildDeterministicCustomAnalysis(input: CustomAnalysisInput): CustomAnalysisOutput {
  const texts = input.messages.map((m) => m.text).filter((t) => t.trim() !== "");
  const topics = extractTopicsFromTexts(texts, 8);
  const lines: string[] = [];
  lines.push(`Instruction: ${input.instruction}`);
  lines.push(`Messages analyzed: ${input.messages.length}`);
  if (input.messages.length > 0) {
    const senders = [...new Set(input.messages.map((m) => m.senderLabel))];
    lines.push(`Participants: ${senders.join(", ")}`);
    if (topics.length > 0) lines.push(`Key topics: ${topics.join(", ")}`);
    lines.push("");
    const shown = input.messages.slice(-20);
    for (const m of shown) {
      const excerpt = m.text.replace(/\s+/g, " ").trim();
      lines.push(`- ${m.senderLabel}: ${excerpt.length > 180 ? `${excerpt.slice(0, 177)}...` : excerpt}`);
    }
    if (input.messages.length > shown.length) lines.push(`- ... and ${input.messages.length - shown.length} earlier`);
  } else {
    lines.push("No textual messages were found in the requested context.");
  }
  const output: CustomAnalysisOutput = { summary: lines.join("\n"), topics };
  if (input.wantReply) {
    const lastNonEmpty = [...input.messages].reverse().find((m) => m.text.trim() !== "");
    const focus = lastNonEmpty ? lastNonEmpty.text.replace(/\s+/g, " ").trim().slice(0, 120) : "the conversation";
    output.suggested_reply = `Thanks — noted regarding "${focus}". I'll follow up shortly.`;
  }
  return output;
}

function parseAnalyzerOutput(raw: string): CustomAnalysisOutput | null {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1]!.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: { summary?: unknown; suggested_reply?: unknown; topics?: unknown };
  try {
    parsed = JSON.parse(text.slice(start, end + 1)) as typeof parsed;
  } catch {
    return null;
  }
  const summary = typeof parsed.summary === "string" ? parsed.summary : "";
  if (summary.trim() === "") return null;
  const suggested = typeof parsed.suggested_reply === "string" && parsed.suggested_reply.trim() !== "" ? parsed.suggested_reply : undefined;
  const topics = Array.isArray(parsed.topics)
    ? parsed.topics.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().toLowerCase())
    : undefined;
  return { summary, ...(suggested !== undefined ? { suggested_reply: suggested } : {}), ...(topics ? { topics } : {}) };
}

function buildAnalyzerPrompt(input: CustomAnalysisInput): string {
  const lines: string[] = [];
  lines.push(`Task: ${input.instruction}`);
  lines.push("");
  lines.push("Conversation messages:");
  for (const m of input.messages) {
    lines.push(`[${m.senderLabel}] ${m.text}`);
  }
  lines.push("");
  if (input.wantReply) {
    lines.push('Return strict JSON: {"summary": string, "topics": string[], "suggested_reply": string}.');
    lines.push("The suggested_reply is a DRAFT only; do not claim it was sent.");
  } else {
    lines.push('Return strict JSON: {"summary": string, "topics": string[]}.');
  }
  return lines.join("\n");
}

function cloneRecord(record: CustomAnalysisRecord): CustomAnalysisRecord {
  return { ...record, message_ids: [...record.message_ids] };
}

export class CustomAnalysisScenario {
  private readonly gateway: ContextGatewayClient;
  private readonly bus: OrchestrationEventBus;
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly analyzer: CustomAnalyzer | undefined;
  private readonly agentPool: AgentPool | undefined;
  private readonly analyzerAgentId: string;
  private readonly pageSize: number;
  private readonly path: string;
  private records: CustomAnalysisRecord[] = [];
  private counter = 0;

  constructor(options: CustomAnalysisOptions) {
    this.gateway = options.gateway;
    this.bus = options.bus;
    this.stateDir = options.stateDir;
    this.now = options.now ?? (() => Date.now());
    this.analyzer = options.analyzer;
    this.agentPool = options.agentPool;
    this.analyzerAgentId = options.analyzerAgentId ?? "llm-api";
    this.pageSize = Math.max(1, Math.min(500, options.pageSize ?? 500));
    this.path = statePath(options.stateDir, CUSTOM_FILE);
    this.load();
  }

  private load(): void {
    const loaded = readJsonFile<PersistedCustomFile>(this.path);
    this.records =
      loaded && loaded.version === 1 && Array.isArray(loaded.analyses)
        ? loaded.analyses.filter((r) => r && typeof r.id === "string" && Array.isArray(r.message_ids))
        : [];
  }

  /**
   * Atomically write a candidate records array to disk. Callers MUST stage the
   * disk write BEFORE mutating `this.records` so a write failure leaves
   * in-memory state untouched.
   */
  private writeRecords(next: CustomAnalysisRecord[]): void {
    writeJsonAtomic(this.path, { version: 1, analyses: next } satisfies PersistedCustomFile);
  }

  /**
   * Run a custom analysis. PROPOSE-ONLY: returns an optional `suggested_reply`
   * draft and NEVER calls `requestAction`.
   */
  async analyze(params: CustomAnalysisParams): Promise<CustomAnalysisRecord> {
    const conversationUrn = typeof params.conversation_urn === "string" ? params.conversation_urn.trim() : "";
    if (conversationUrn === "") throw new CustomAnalysisValidationError("conversation_urn must be non-empty");
    const instruction = typeof params.instruction === "string" ? params.instruction.trim() : "";
    if (instruction === "") throw new CustomAnalysisValidationError("instruction must be non-empty");
    if (instruction.length > MAX_INSTRUCTION_CHARS) {
      throw new CustomAnalysisValidationError(`instruction must be at most ${MAX_INSTRUCTION_CHARS} characters`);
    }
    const count = params.count === undefined ? DEFAULT_COUNT : params.count;
    if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
      throw new CustomAnalysisValidationError(`count must be an integer in [${MIN_COUNT}, ${MAX_COUNT}]`);
    }

    const messages = await this.collectMessages(params, count);
    const input: CustomAnalysisInput = {
      conversationUrn,
      instruction,
      messages: messages.map((m) => ({
        messageId: m.native_id,
        senderLabel: actorLabel(m.sender),
        text: m.text ?? "",
        timestampMs: m.timestamp_ms,
      })),
      wantReply: params.want_reply === true,
    };
    const output = await this.runAnalyzer(input, params.agent);
    const nowMs = this.now();
    const record: CustomAnalysisRecord = {
      id: makeId(nowMs, ++this.counter),
      conversation_urn: conversationUrn,
      source_id: params.source_id || messages[0]?.source_id || "",
      instruction,
      message_ids: messages.map((m) => m.native_id),
      message_count: messages.length,
      ...(params.agent ? {agent:params.agent} : {}),
      summary: output.summary,
      ...(input.wantReply && output.suggested_reply !== undefined ? { suggested_reply: output.suggested_reply } : {}),
      created_at_ms: nowMs,
    };
    // Stage the disk write BEFORE mutating in-memory state (rollback safety):
    // if the write fails, the record is NOT added to `this.records`.
    const next = [...this.records, record];
    this.writeRecords(next);
    this.records = next;
    this.bus.emit("analysis.custom.completed", "analysis", {
      analysis_id: record.id,
      conversation_urn: record.conversation_urn,
      instruction: record.instruction,
      message_count: record.message_count,
      has_suggested_reply: record.suggested_reply !== undefined,
      propose_only: true,
    });
    return cloneRecord(record);
  }

  private async collectMessages(params: CustomAnalysisParams, count: number): Promise<Message[]> {
    const sourceFilter = params.source_id ? { source_id: params.source_id } : {};
    if (params.message_ids && params.message_ids.length > 0) {
      const wanted = new Set(params.message_ids);
      const out: Message[] = [];
      let beforeCursor: string | null | undefined;
      let pages = 0;
      while (out.length < wanted.size && pages < 50) {
        pages += 1;
        const page = await this.gateway.listMessages({
          conversation_id: params.conversation_urn,
          ...sourceFilter,
          ...(beforeCursor ? { before_cursor: beforeCursor } : {}),
          limit: this.pageSize,
        });
        for (const m of page.items ?? []) {
          if (wanted.has(m.native_id) || wanted.has(m.urn)) {
            if (!out.some((x) => x.native_id === m.native_id)) out.push(m);
          }
        }
        const next = page.next_cursor ?? null;
        if (!page.has_more || !next || next === beforeCursor) break;
        beforeCursor = next;
      }
      out.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
      return out;
    }
    // Plain `count` most recent messages: the gateway returns newest-first.
    const page = await this.gateway.listMessages({
      conversation_id: params.conversation_urn,
      ...sourceFilter,
      limit: count,
    });
    return [...(page.items ?? [])].sort((a, b) => a.timestamp_ms - b.timestamp_ms).slice(-count);
  }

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

  private async runAnalyzer(input: CustomAnalysisInput, agent?: string): Promise<CustomAnalysisOutput> {
    if (!agent && this.analyzer) {
      const out = await this.analyzer(input);
      if (out && typeof out.summary === "string" && out.summary.trim() !== "") return out;
    }
    const adapter = await this.configuredAnalyzer(agent);
    if (adapter && this.agentPool) {
      try {
        const res = await this.agentPool.run(
          agent || this.analyzerAgentId,
          {
            prompt: buildAnalyzerPrompt(input),
            system: "You are a context analyst. Reply with JSON only.",
            metadata: { scenario: "custom-analysis" },
          },
          { timeoutMs: agent ? 120_000 : 20_000, metadata: { scenario: "custom-analysis" } },
        );
        if (res.status !== "completed") throw Error("agent_failed");
        const parsed = parseAnalyzerOutput(res.output ?? "");
        if (parsed) {
          if (input.wantReply && parsed.suggested_reply === undefined) {
            // The model omitted the draft; fall back to the deterministic draft.
            const fallback = buildDeterministicCustomAnalysis(input);
            return { ...parsed, ...(fallback.suggested_reply !== undefined ? { suggested_reply: fallback.suggested_reply } : {}) };
          }
          return parsed;
        }
      } catch {
        /* fall through to deterministic analysis */
      }
    }
    if (agent) throw new CustomAnalysisValidationError("Agent 未返回有效的分析结果");
    return buildDeterministicCustomAnalysis(input);
  }

  /** List saved custom analyses, newest first. */
  list(conversationUrn?: string, limit = 20): CustomAnalysisRecord[] {
    const capped = Math.max(1, Math.min(50, limit));
    return this.records
      .filter((r) => (conversationUrn ? r.conversation_urn === conversationUrn : true))
      .slice(-capped)
      .reverse()
      .map(cloneRecord);
  }

  get(id: string): CustomAnalysisRecord | undefined {
    const found = this.records.find((r) => r.id === id);
    return found ? cloneRecord(found) : undefined;
  }

  delete(id: string): boolean {
    const idx = this.records.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    const removed = this.records[idx];
    const next = this.records.filter((_, i) => i !== idx);
    // Stage the disk write BEFORE mutating in-memory state (rollback safety).
    this.writeRecords(next);
    this.records = next;
    if (removed) this.bus.emit("analysis.custom.deleted", "analysis", { analysis_id: id, conversation_urn: removed.conversation_urn });
    return true;
  }
}
