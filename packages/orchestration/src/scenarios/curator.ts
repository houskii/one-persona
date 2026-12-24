/**
 * Curator & Topic/People Graph — unified across ALL logical sources.
 *
 * Buffers `message.created` events from the shared event stream (regardless of
 * source/driver) into quiet/debounce batches, then:
 *  - summarizes each batch (via `AgentPool` when available, deterministic
 *    extractive fallback otherwise) into digest items persisted to L4 via
 *    `memory.upsert` (`kind: "summary" | "decision" | "todo"`, with
 *    `source_id`, `conversation_urn`, `related_urns`, `parent_urn`, tags);
 *  - incrementally builds a People & Topic Graph (`person | topic |
 *    conversation` nodes; `participates_in | discusses | mentions` edges),
 *    including cross-source edges when the same topic appears in multiple
 *    sources; persisted to `stateDir/graph.json`;
 *  - emits `analysis.digest.created` and `analysis.graph.updated`.
 *
 * ZERO platform hardcoding: type text comes only from the core `ContextItem`
 * schema; no source id or `ext.*` key is ever inspected.
 */
import type { ContextEvent, ContextItem, Message } from "@one-persona/protocol";
import { makeUrn, parseUrn } from "@one-persona/protocol";

import { OrchestrationEventBus } from "../util/bus.js";
import { extractImagesText, normalizeOcrText, type VisionOcrOptions } from "../media/vision-ocr.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import { actorLabel, extractMessageFromEvent } from "../consumer/normalize.js";
import type { ContextGatewayClient } from "../gateway.js";
import type { AgentPool } from "../agents/agent-pool.js";

export type GraphNodeKind = "person" | "topic" | "conversation";
export type GraphEdgeKind = "participates_in" | "discusses" | "mentions";

export interface GraphNode {
  id: string;
  kind: GraphNodeKind;
  label: string;
  sourceId?: string;
  sourceIds: string[];
  conversationUrn?: string;
  actorId?: string;
  weight: number;
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: GraphEdgeKind;
  weight: number;
  sourceIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface TopicGraph {
  version: 1;
  updatedAtMs: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface CuratorDigestItem {
  urn: string;
  kind: "summary" | "decision" | "todo";
  title: string;
  text: string;
  sourceId: string;
  conversationUrn: string;
  relatedUrns: string[];
  tags: string[];
  timestampMs: number;
}

export interface CuratorBatchSummary {
  batchId: string;
  startedAtMs: number;
  finishedAtMs: number;
  messageCount: number;
  sourceIds: string[];
  conversationUrns: string[];
  topics: string[];
  digestItems: CuratorDigestItem[];
  method: "agent" | "extractive";
}

export interface CuratorOptions {
  gateway: ContextGatewayClient;
  stateDir: string;
  bus?: OrchestrationEventBus;
  /** Optional agent pool used to summarize batches when an LLM/agent is available. */
  agentPool?: AgentPool;
  /** Preferred agent id for summarization (default `llm-api`). */
  summarizerAgentId?: string;
  /** Debounce quiet window in ms (default 5000). */
  batchWindowMs?: number;
  /** Max messages per batch before forcing a flush (default 50). */
  maxBatchSize?: number;
  /** Max messages retained per conversation in the summarization prompt. */
  maxMessagesPerConversation?: number;
  /** Injectable clock. */
  now?: () => number;
  /**
   * Optional OCR enrichment hook. DISABLED by default (no OCR runs, so
   * existing tests and the deterministic extractive digest stay byte-stable).
   * When configured, image attachments on buffered messages are fetched,
   * run through macOS Vision OCR, and appended to the message text as
   * `[OCR: ...]` before summarization.
   */
  ocr?: CuratorOcrHook;
}

/**
 * OCR enrichment configuration. Everything is injectable so production can
 * wire the real Vision helper (`extractImagesText`) + `read.media.fetch`
 * while tests stay hermetic.
 */
export interface CuratorOcrHook {
  /** Fetch image bytes for an attachment URN (e.g. via `contextd.fetchMedia`). */
  fetchImage: (mediaUrn: string, sourceId: string) => Promise<Uint8Array | null>;
  /** Run OCR over a batch; defaults to the local macOS Vision `extractImagesText`. */
  ocr?: (
    items: ReadonlyArray<readonly [string, Uint8Array | Buffer]>,
    options?: VisionOcrOptions & { limit?: number },
  ) => Promise<Record<string, string>>;
  /** Vision OCR options (cacheDir / runner / compiler overrides for tests). */
  ocrOptions?: VisionOcrOptions & { limit?: number };
  /** Max images OCR'd per batch (default 8). */
  maxImagesPerBatch?: number;
  /** Max text chars per image (default 300). */
  limit?: number;
}

interface PendingBatch {
  startedAtMs: number;
  messages: Array<{ event: ContextEvent; message: Message }>;
  sources: Set<string>;
  conversations: Set<string>;
}

const GRAPH_FILE = "graph.json";
const DEFAULT_BATCH_WINDOW_MS = 5_000;
const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_MAX_MSGS_PER_CONV = 30;

/** Stopwords for the deterministic extractive topic fallback. */
const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "had", "her", "was", "one", "our",
  "out", "has", "have", "this", "that", "with", "from", "they", "will", "would", "there", "their",
  "what", "about", "which", "when", "your", "been", "were", "them", "then", "than", "into", "more",
  "some", "such", "only", "also", "just", "very", "like", "does", "here", "each", "most", "much",
  "many", "any", "how", "who", "him", "his", "she", "its", "our", "had", "did", "doing", "done",
  "i", "a", "an", "to", "of", "in", "on", "at", "is", "it", "be", "as", "we", "he", "me", "my",
  "up", "so", "no", "if", "or", "by", "am", "do", "go", "ok", "yes", "yeah", "hey", "hi", "hello",
  "thanks", "thank", "please", "im", "ive", "youre", "thats", "whats", "lets", "let", "get", "got",
  "this", "that", "these", "those", "will", "shall", "should", "could", "would", "might", "may",
  "have", "has", "had", "having", "been", "being", "was", "were", "are", "is", "am", "be",
]);

const CJK_STOP = new Set(["的", "了", "我", "你", "他", "她", "它", "是", "在", "有", "和", "就", "不", "也", "都", "这", "那", "吗", "吧", "啊", "呀", "呢", "个", "很", "会", "可以", "我们", "你们", "他们"]);

/** Extract deterministic candidate topics (frequency-ranked core tokens). */
export function extractTopicsFromTexts(texts: string[], limit = 8): string[] {
  const counts = new Map<string, number>();
  const bump = (token: string, weight = 1): void => {
    const normalized = token.trim().toLowerCase();
    if (normalized.length < 2) return;
    counts.set(normalized, (counts.get(normalized) ?? 0) + weight);
  };
  for (const text of texts) {
    if (!text) continue;
    // Latin / alphanumeric words.
    const latin = text.match(/[A-Za-z][A-Za-z0-9_'-]{1,}/g) ?? [];
    for (const word of latin) {
      const w = word.toLowerCase();
      if (STOPWORDS.has(w)) continue;
      if (w.length < 3) continue;
      bump(w, 1);
    }
    // CJK bigrams / meaningful chunks (simple, deterministic).
    const cjk = text.match(/[\u4e00-\u9fff]{2,8}/g) ?? [];
    for (const chunk of cjk) {
      if (CJK_STOP.has(chunk)) continue;
      if (chunk.length <= 4) bump(chunk, 1);
      else {
        for (let i = 0; i + 2 <= chunk.length; i += 2) {
          const gram = chunk.slice(i, i + 2);
          if (!CJK_STOP.has(gram)) bump(gram, 1);
        }
      }
    }
  }
  return [...counts.entries()]
    .filter(([, c]) => c >= 1)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([token]) => token);
}

/** All non-stopword tokens of a single text (used for fine-grained graph edges). */
export function tokenizeTopics(text: string, limit = 24): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    const normalized = token.trim().toLowerCase();
    if (normalized.length < 2 || seen.has(normalized) || STOPWORDS.has(normalized)) return;
    if (normalized.length < 3 && !/[\u4e00-\u9fff]/.test(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  for (const word of text.match(/[A-Za-z][A-Za-z0-9_'-]{1,}/g) ?? []) push(word);
  for (const chunk of text.match(/[\u4e00-\u9fff]{2,8}/g) ?? []) {
    if (CJK_STOP.has(chunk)) continue;
    push(chunk);
    if (chunk.length > 4) {
      for (let i = 0; i + 2 <= chunk.length; i += 2) push(chunk.slice(i, i + 2));
    }
  }
  return out.slice(0, limit);
}

/** Deterministic extractive digest when no agent/LLM is available. */
export function buildExtractiveDigest(
  messages: Array<{ event: ContextEvent; message: Message }>,
  batchId: string,
  nowMs: number,
): { title: string; text: string; topics: string[]; decisions: string[]; todos: string[] } {
  const texts = messages.map((m) => m.message.text).filter((t) => t.trim() !== "");
  const topics = extractTopicsFromTexts(texts);
  const decisions = texts.filter((t) => /\b(decided|decision|agreed|approved|confirmed|go ahead|will do|决定|确认|同意)\b/i.test(t));
  const todos = texts.filter((t) => /\b(todo|to-do|action item|follow up|need to|please|remind|待办|记得)\b/i.test(t));
  const perConversation = new Map<string, string[]>();
  for (const { message } of messages) {
    const key = message.conversation_urn;
    const arr = perConversation.get(key) ?? [];
    arr.push(`${actorLabel(message.sender)}: ${message.text}`);
    perConversation.set(key, arr);
  }
  const lines: string[] = [];
  for (const [conv, arr] of perConversation) {
    lines.push(`[${conv}]`);
    for (const line of arr.slice(0, 10)) lines.push(`- ${line}`);
  }
  const titleBase = topics.slice(0, 3).join(", ") || "conversation update";
  return {
    title: `Digest ${batchId}: ${titleBase}`,
    text: lines.join("\n") || "No textual content in this batch.",
    topics,
    decisions,
    todos,
  };
}

export class CuratorScenario {
  private readonly gateway: ContextGatewayClient;
  private readonly bus: OrchestrationEventBus;
  private readonly agentPool: AgentPool | undefined;
  private readonly summarizerAgentId: string;
  private readonly batchWindowMs: number;
  private readonly maxBatchSize: number;
  private readonly maxMessagesPerConversation: number;
  private readonly graphPath: string;
  private readonly now: () => number;
  private readonly ocr: CuratorOcrHook | undefined;

  private graph: TopicGraph;
  private pending: PendingBatch | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushChain: Promise<CuratorBatchSummary | null> = Promise.resolve(null);
  private batchCounter = 0;

  constructor(options: CuratorOptions) {
    this.gateway = options.gateway;
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.agentPool = options.agentPool;
    this.summarizerAgentId = options.summarizerAgentId ?? "llm-api";
    this.batchWindowMs = Math.max(0, options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
    this.maxMessagesPerConversation = options.maxMessagesPerConversation ?? DEFAULT_MAX_MSGS_PER_CONV;
    this.graphPath = statePath(options.stateDir, GRAPH_FILE);
    this.now = options.now ?? (() => Date.now());
    this.ocr = options.ocr;
    this.graph = this.loadGraph();
  }

  // -------------------------------------------------------------------------
  // Event intake
  // -------------------------------------------------------------------------

  /** Consume a batch of context events from the EventPump. */
  onEvents(events: ContextEvent[]): void {
    for (const event of events) {
      if (event.type !== "message.created") continue;
      const message = extractMessageFromEvent(event);
      if (!message) continue;
      this.enqueue(event, message);
    }
  }

  private enqueue(event: ContextEvent, message: Message): void {
    if (!this.pending) {
      this.pending = {
        startedAtMs: this.now(),
        messages: [],
        sources: new Set(),
        conversations: new Set(),
      };
    }
    this.pending.messages.push({ event, message });
    this.pending.sources.add(message.source_id);
    this.pending.conversations.add(message.conversation_urn);
    if (this.pending.messages.length >= this.maxBatchSize) {
      // Force a flush without waiting for the quiet window.
      this.scheduleFlush(0);
    } else {
      this.scheduleFlush(this.batchWindowMs);
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {
        /* flush errors are surfaced via the returned promise in tests; background errors are logged */
      });
    }, delayMs);
    this.timer.unref?.();
  }

  /** Number of buffered messages awaiting a flush. */
  pendingCount(): number {
    return this.pending?.messages.length ?? 0;
  }

  /**
   * Flush the currently buffered batch: summarize, upsert digests, update the
   * graph, persist, emit events. Returns null when there is nothing buffered.
   * Concurrent calls are serialized; the first call drains the buffer that
   * existed when it started and the second observes an empty buffer.
   */
  flush(): Promise<CuratorBatchSummary | null> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const run = this.flushChain.then(() => this.doFlush());
    this.flushChain = run.catch(() => null);
    return run;
  }

  private async doFlush(): Promise<CuratorBatchSummary | null> {
    const batch = this.pending;
    if (!batch || batch.messages.length === 0) return null;
    this.pending = null;
    const batchId = `batch_${++this.batchCounter}_${batch.startedAtMs.toString(36)}`;
    const startedAtMs = batch.startedAtMs;
    const finishedAtMs = this.now();

    // Optional OCR enrichment (disabled unless an `ocr` hook is configured):
    // append `[OCR: ...]` to the text of messages carrying image attachments.
    if (this.ocr) {
      await this.enrichBatchWithOcr(batch);
    }

    const summary = await this.summarizeBatch(batch, batchId, finishedAtMs);

    // Persist digest items back into L4 memory (kind summary/decision/todo).
    // On a transient L4 error, restore the un-persisted batch to the FRONT of
    // `this.pending` (merging any messages that arrived meanwhile) so buffered
    // messages are never silently dropped, then rethrow for the caller.
    const persisted: CuratorDigestItem[] = summary.digestItems;
    try {
      for (const item of persisted) {
        await this.gateway.upsertMemory(this.toContextItem(item));
      }
    } catch (err) {
      this.restorePending(batch);
      throw err;
    }

    // Update incrementally the people/topic graph.
    this.updateGraph(batch);
    this.persistGraph();

    const result: CuratorBatchSummary = {
      batchId,
      startedAtMs,
      finishedAtMs,
      messageCount: batch.messages.length,
      sourceIds: [...batch.sources].sort(),
      conversationUrns: [...batch.conversations].sort(),
      topics: summary.topics,
      digestItems: persisted,
      method: summary.method,
    };

    this.bus.emit("analysis.digest.created", "analysis", {
      batchId: result.batchId,
      sourceIds: result.sourceIds,
      conversationUrns: result.conversationUrns,
      messageCount: result.messageCount,
      digestItems: persisted,
      method: summary.method,
    });
    this.bus.emit("analysis.graph.updated", "analysis", {
      batchId: result.batchId,
      nodeCount: this.graph.nodes.length,
      edgeCount: this.graph.edges.length,
      topics: result.topics,
    });
    return result;
  }

  /**
   * Put a failed batch back at the FRONT of `this.pending`, preserving any
   * messages that arrived while the flush was in flight (they go after the
   * restored batch, in arrival order).
   */
  private restorePending(batch: PendingBatch): void {
    const current = this.pending;
    if (current) {
      // Merge: restored batch first, then newly arrived messages.
      batch.messages = [...batch.messages, ...current.messages];
      for (const source of current.sources) batch.sources.add(source);
      for (const conv of current.conversations) batch.conversations.add(conv);
    }
    this.pending = batch;
  }

  // -------------------------------------------------------------------------
  // Summarization
  // -------------------------------------------------------------------------

  /**
   * OCR enrichment: for every buffered message with image/sticker
   * attachments, fetch the bytes and run OCR, appending `[OCR: <text>]` to
   * `message.text`. Best-effort: any fetch/OCR failure is swallowed and leaves
   * the message unchanged. Never runs unless an `ocr` hook is configured.
   */
  private async enrichBatchWithOcr(batch: PendingBatch): Promise<void> {
    const hook = this.ocr;
    if (!hook) return;
    const limit = hook.limit ?? 300;
    const maxImages = Math.max(1, hook.maxImagesPerBatch ?? 8);
    const ocrFn = hook.ocr ?? extractImagesText;
    // Collect (messageIndex, attachmentUrn, sourceId, key) jobs.
    const jobs: Array<{ messageIndex: number; key: string; sourceId: string; urn: string }> = [];
    for (let i = 0; i < batch.messages.length && jobs.length < maxImages; i += 1) {
      const message = batch.messages[i]!.message;
      for (const attachment of message.attachments ?? []) {
        if (jobs.length >= maxImages) break;
        if (attachment.kind !== "image" && attachment.kind !== "sticker") continue;
        if (!attachment.fetchable) continue;
        const urn = attachment.urn ?? attachment.id;
        if (!urn) continue;
        jobs.push({
          messageIndex: i,
          key: `${i}:${attachment.id}`,
          sourceId: message.source_id,
          urn,
        });
      }
    }
    if (jobs.length === 0) return;
    const items: Array<readonly [string, Uint8Array]> = [];
    const keyToJob = new Map<string, (typeof jobs)[number]>();
    for (const job of jobs) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = await hook.fetchImage(job.urn, job.sourceId);
      } catch {
        bytes = null;
      }
      if (!bytes || bytes.length === 0) continue;
      items.push([job.key, bytes] as const);
      keyToJob.set(job.key, job);
    }
    if (items.length === 0) return;
    let results: Record<string, string>;
    try {
      results = await ocrFn(items, { ...(hook.ocrOptions ?? {}), limit });
    } catch {
      return;
    }
    for (const [key, rawText] of Object.entries(results)) {
      const job = keyToJob.get(key);
      if (!job) continue;
      const text = normalizeOcrText(rawText, limit);
      if (!text) continue;
      const entry = batch.messages[job.messageIndex]!;
      const existing = entry.message.text ?? "";
      const enriched = existing.includes(`[OCR: ${text}]`)
        ? existing
        : `${existing}${existing.trim() === "" ? "" : " "}[OCR: ${text}]`;
      entry.message = { ...entry.message, text: enriched };
    }
  }

  private async summarizeBatch(
    batch: PendingBatch,
    batchId: string,
    nowMs: number,
  ): Promise<{
    digestItems: CuratorDigestItem[];
    topics: string[];
    method: "agent" | "extractive";
  }> {
    const texts = batch.messages.map((m) => m.message.text).filter((t) => t.trim() !== "");
    const extractive = buildExtractiveDigest(batch.messages, batchId, nowMs);

    // Try the optional agent/LLM summarizer ONLY when the explicitly configured
    // summarizer adapter is registered AND available. Never silently fall back
    // to an unrelated built-in CLI binary (e.g. a real host `codex`/`claude` on
    // $PATH) — that would spawn external LLM CLIs from hermetic tests.
    if (this.agentPool) {
      const adapter = this.agentPool.getAdapter(this.summarizerAgentId);
      const available = adapter ? await adapter.isAvailable().catch(() => false) : false;
      if (adapter && available) {
        try {
          const prompt = this.buildSummarizerPrompt(batch);
          const res = await this.agentPool.run(
            this.summarizerAgentId,
            { prompt, system: "You are a context curator. Reply with JSON only." },
            { timeoutMs: 20_000, metadata: { scenario: "curator", batchId } },
          );
          const parsed = this.parseAgentSummary(res.output, batch, batchId, nowMs, extractive);
          if (parsed) {
            return { digestItems: parsed, topics: extractTopicsFromTexts(texts, 8), method: "agent" };
          }
        } catch {
          /* fall through to extractive */
        }
      }
    }

    const digestItems: CuratorDigestItem[] = [];
    const main = this.makeDigest(batch, batchId, "summary", extractive.title, extractive.text, extractive.topics, nowMs, 0);
    digestItems.push(main);
    extractive.decisions.slice(0, 5).forEach((text, i) => {
      digestItems.push(
        this.makeDigest(batch, batchId, "decision", `Decision: ${text.slice(0, 60)}`, text, extractive.topics, nowMs, i + 1),
      );
    });
    extractive.todos.slice(0, 5).forEach((text, i) => {
      digestItems.push(
        this.makeDigest(batch, batchId, "todo", `Todo: ${text.slice(0, 60)}`, text, extractive.topics, nowMs, i + 10),
      );
    });
    return { digestItems, topics: extractive.topics, method: "extractive" };
  }

  private buildSummarizerPrompt(batch: PendingBatch): string {
    const perConv = new Map<string, Message[]>();
    for (const { message } of batch.messages) {
      const arr = perConv.get(message.conversation_urn) ?? [];
      arr.push(message);
      perConv.set(message.conversation_urn, arr);
    }
    const lines: string[] = [];
    for (const [conv, msgs] of perConv) {
      lines.push(`## conversation ${conv}`);
      for (const m of msgs.slice(-this.maxMessagesPerConversation)) {
        lines.push(`[${actorLabel(m.sender)}] ${m.text}`);
      }
    }
    return [
      "Summarize the following conversation batch across all sources.",
      'Return strict JSON: {"summary": string, "topics": string[], "decisions": string[], "todos": string[]}.',
      "",
      ...lines,
    ].join("\n");
  }

  private parseAgentSummary(
    raw: string,
    batch: PendingBatch,
    batchId: string,
    nowMs: number,
    fallback: { title: string; text: string; topics: string[] },
  ): CuratorDigestItem[] | null {
    let jsonText = raw.trim();
    const fence = jsonText.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) jsonText = fence[1]!.trim();
    const start = jsonText.indexOf("{");
    const end = jsonText.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    let parsed: { summary?: unknown; topics?: unknown; decisions?: unknown; todos?: unknown };
    try {
      parsed = JSON.parse(jsonText.slice(start, end + 1)) as typeof parsed;
    } catch {
      return null;
    }
    const summaryText = typeof parsed.summary === "string" && parsed.summary.trim() !== "" ? parsed.summary : fallback.text;
    const topics = Array.isArray(parsed.topics)
      ? parsed.topics.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().toLowerCase())
      : extractTopicsFromTexts(batch.messages.map((m) => m.message.text));
    const out: CuratorDigestItem[] = [];
    out.push(this.makeDigest(batch, batchId, "summary", `Digest ${batchId}: ${topics.slice(0, 3).join(", ") || "update"}`, summaryText, topics, nowMs, 0));
    const decisions = Array.isArray(parsed.decisions) ? parsed.decisions.filter((d): d is string => typeof d === "string" && d.trim() !== "") : [];
    const todos = Array.isArray(parsed.todos) ? parsed.todos.filter((d): d is string => typeof d === "string" && d.trim() !== "") : [];
    decisions.slice(0, 10).forEach((d, i) => out.push(this.makeDigest(batch, batchId, "decision", `Decision: ${d.slice(0, 60)}`, d, topics, nowMs, i + 1)));
    todos.slice(0, 10).forEach((d, i) => out.push(this.makeDigest(batch, batchId, "todo", `Todo: ${d.slice(0, 60)}`, d, topics, nowMs, i + 10)));
    return out;
  }

  private makeDigest(
    batch: PendingBatch,
    batchId: string,
    kind: CuratorDigestItem["kind"],
    title: string,
    text: string,
    topics: string[],
    nowMs: number,
    seq: number,
  ): CuratorDigestItem {
    const sourceIds = [...batch.sources].sort();
    // Primary source is the first in deterministic order; all contributing
    // sources are carried in tags (`origin:<source>`) so multi-source batches
    // remain fully traceable.
    const sourceId = sourceIds[0] ?? "memory-local";
    const conversationUrns = [...batch.conversations].sort();
    // Filtered to valid `op://` URNs so related_urns always parse in L2 consumers.
    const relatedUrns = batch.messages
      .map((m) => m.message.urn)
      .filter((u) => {
        try {
          parseUrn(u);
          return true;
        } catch {
          return false;
        }
      })
      .slice(-100);
    const safeNative = `${batchId}_${kind}_${seq}`;
    let urn: string;
    try {
      urn = makeUrn({ source_id: "memory-local", entity: "item", native_id: safeNative });
    } catch {
      urn = `op://memory-local/item/${safeNative}`;
    }
    return {
      urn,
      kind,
      title,
      text,
      sourceId,
      conversationUrn: conversationUrns[0] ?? `op://${sourceId}/conversation/unknown`,
      relatedUrns,
      tags: ["curator", kind, ...topics, ...sourceIds.map((s) => `origin:${s}`)].slice(0, 16),
      timestampMs: nowMs,
    };
  }

  /** Convert a digest item into the L4 `ContextItem` stored via `memory.upsert`. */
  toContextItem(item: CuratorDigestItem): ContextItem {
    const convUrns = new Set<string>();
    const related = new Set<string>(item.relatedUrns);
    let roles: Record<string, string> | undefined;
    try {
      const parsed = parseUrn(item.conversationUrn);
      convUrns.add(item.conversationUrn);
      roles = { [parsed.source_id]: "source" };
    } catch {
      /* ignore malformed conversation urn */
    }
    // Core schema only: kind is the digest kind via tags (memory/other kinds
    // from the protocol enum); parent_urn points at the originating conversation.
    const contextKind: ContextItem["kind"] = item.kind === "summary" ? "memory" : item.kind === "decision" ? "event" : "issue";
    return {
      urn: item.urn,
      source_id: "memory-local",
      kind: contextKind,
      title: item.title,
      text: item.text,
      timestamp_ms: item.timestampMs,
      actors: [],
      parent_urn: convUrns.size > 0 ? item.conversationUrn : null,
      tags: [...new Set([...item.tags, `kind:${item.kind}`])],
      ext: {
        curator: {
          digest_kind: item.kind,
          source_id: item.sourceId,
          conversation_urn: item.conversationUrn,
          related_urns: [...related],
          ...(roles ? { roles } : {}),
        },
      },
    };
  }

  // -------------------------------------------------------------------------
  // People & Topic graph
  // -------------------------------------------------------------------------

  private updateGraph(batch: PendingBatch): void {
    const nowMs = this.now();
    for (const { message } of batch.messages) {
      const sourceId = message.source_id;
      const convId = `conversation:${message.conversation_urn}`;
      this.upsertNode({
        id: convId,
        kind: "conversation",
        label: message.conversation_urn,
        sourceId,
        conversationUrn: message.conversation_urn,
        seenAtMs: message.timestamp_ms || nowMs,
      });

      // Participant node keyed by source + actor id (stable across conversations).
      const personId = `person:${sourceId}:${message.sender.id}`;
      const personLabel = actorLabel(message.sender);
      this.upsertNode({
        id: personId,
        kind: "person",
        label: personLabel,
        sourceId,
        actorId: message.sender.id,
        seenAtMs: message.timestamp_ms || nowMs,
      });
      this.upsertEdge(personId, convId, "participates_in", sourceId, message.timestamp_ms || nowMs);

      // Topic nodes keyed ONLY by normalized topic (NO source in the key) so
      // the same topic appearing across sources produces cross-source edges.
      // Every non-stopword token of a single message becomes a topic node; the
      // batched digest topics (frequency-ranked) are the higher-level view.
      const topics = tokenizeTopics(message.text);
      for (const topic of topics) {
        const topicId = `topic:${topic}`;
        this.upsertNode({
          id: topicId,
          kind: "topic",
          label: topic,
          sourceId,
          seenAtMs: message.timestamp_ms || nowMs,
        });
        this.upsertEdge(convId, topicId, "discusses", sourceId, message.timestamp_ms || nowMs);
        this.upsertEdge(personId, topicId, "mentions", sourceId, message.timestamp_ms || nowMs);
      }
    }
    this.graph.updatedAtMs = nowMs;
  }

  private upsertNode(input: {
    id: string;
    kind: GraphNodeKind;
    label: string;
    sourceId: string;
    conversationUrn?: string;
    actorId?: string;
    seenAtMs: number;
  }): GraphNode {
    let node = this.graph.nodes.find((n) => n.id === input.id);
    if (!node) {
      node = {
        id: input.id,
        kind: input.kind,
        label: input.label,
        sourceId: input.sourceId,
        sourceIds: [input.sourceId],
        conversationUrn: input.conversationUrn,
        actorId: input.actorId,
        weight: 0,
        firstSeenMs: input.seenAtMs,
        lastSeenMs: input.seenAtMs,
      };
      this.graph.nodes.push(node);
    }
    if (!node.sourceIds.includes(input.sourceId)) node.sourceIds.push(input.sourceId);
    node.weight += 1;
    node.lastSeenMs = Math.max(node.lastSeenMs, input.seenAtMs);
    node.firstSeenMs = Math.min(node.firstSeenMs, input.seenAtMs);
    return node;
  }

  private upsertEdge(from: string, to: string, kind: GraphEdgeKind, sourceId: string, seenAtMs: number): void {
    const id = `${kind}:${from}->${to}`;
    let edge = this.graph.edges.find((e) => e.id === id);
    if (!edge) {
      edge = { id, from, to, kind, weight: 0, sourceIds: [sourceId], firstSeenMs: seenAtMs, lastSeenMs: seenAtMs };
      this.graph.edges.push(edge);
    }
    if (!edge.sourceIds.includes(sourceId)) edge.sourceIds.push(sourceId);
    edge.weight += 1;
    edge.lastSeenMs = Math.max(edge.lastSeenMs, seenAtMs);
    edge.firstSeenMs = Math.min(edge.firstSeenMs, seenAtMs);
  }

  /**
   * Query the topic/people graph. When `topic` is given, returns the matching
   * topic node plus all directly connected nodes/edges (so cross-source links
   * are visible). `sourceId` filters to nodes/edges that include that source.
   */
  getGraph(query: { sourceId?: string; topic?: string; limit?: number } = {}): TopicGraph {
    const limit = query.limit ?? 200;
    let nodes = this.graph.nodes;
    let edges = this.graph.edges;
    if (query.sourceId) {
      nodes = nodes.filter((n) => n.sourceIds.includes(query.sourceId!));
      edges = edges.filter((e) => e.sourceIds.includes(query.sourceId!));
    }
    if (query.topic) {
      const needle = query.topic.trim().toLowerCase();
      const topicNodes = nodes.filter(
        (n) => n.kind === "topic" && (n.label === needle || n.label.includes(needle) || n.id === `topic:${needle}`),
      );
      const ids = new Set(topicNodes.map((n) => n.id));
      const connectedEdges = edges.filter((e) => ids.has(e.from) || ids.has(e.to));
      for (const e of connectedEdges) {
        ids.add(e.from);
        ids.add(e.to);
      }
      nodes = nodes.filter((n) => ids.has(n.id));
      edges = connectedEdges;
    }
    return {
      version: 1,
      updatedAtMs: this.graph.updatedAtMs,
      nodes: nodes.slice(0, limit).map((n) => ({ ...n, sourceIds: [...n.sourceIds] })),
      edges: edges.slice(0, limit).map((e) => ({ ...e, sourceIds: [...e.sourceIds] })),
    };
  }

  /** All topics that appear in more than one source (cross-source view). */
  getCrossSourceTopics(): Array<{ topic: string; sourceIds: string[]; weight: number }> {
    return this.graph.nodes
      .filter((n) => n.kind === "topic" && n.sourceIds.length > 1)
      .map((n) => ({ topic: n.label, sourceIds: [...n.sourceIds], weight: n.weight }))
      .sort((a, b) => b.weight - a.weight || a.topic.localeCompare(b.topic));
  }

  private loadGraph(): TopicGraph {
    const loaded = readJsonFile<TopicGraph>(this.graphPath);
    if (loaded && loaded.version === 1 && Array.isArray(loaded.nodes) && Array.isArray(loaded.edges)) {
      return loaded;
    }
    return { version: 1, updatedAtMs: this.now(), nodes: [], edges: [] };
  }

  private persistGraph(): void {
    writeJsonAtomic(this.graphPath, this.graph);
  }

  /** Stop timers; flush is NOT automatic (callers decide). */
  async stop(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.flushChain.catch(() => null);
  }
}
