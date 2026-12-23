/**
 * Auto-Reply & Quick Commands — STRICT propose-only write isolation.
 *
 * Evaluates incoming `message.created` events against configured rules
 * (keyword / regex / command prefix like `/agent <prompt>` or `/summarize`,
 * optional `sourceIds` / `conversationUrns` filters, `ignoreMine` default
 * true), drafts a reply via `AgentPool` (or a rule template), and then:
 *
 *   ONLY calls `gateway.requestAction({ source_id, action: "send_message" |
 *   "reply_message", args, idempotency_key: deterministicKey(ruleId,
 *   event.event_id), requested_by: "auto-reply:<ruleId>" })`.
 *
 * It NEVER sends directly and NEVER calls `actions.approve` — every write
 * intent passes through L4's Policy Gate (deny -> denied, confirm -> pending
 * approval, allow_whitelist -> executed only when L4 explicitly allows).
 * The deterministic `idempotency_key` guarantees replayed events never create
 * duplicate proposals.
 */
import { createHash } from "node:crypto";
import type { ContextEvent, Message } from "@one-persona/protocol";

import { OrchestrationEventBus } from "../util/bus.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import { actorLabel, extractMessageFromEvent } from "../consumer/normalize.js";
import type { ContextGatewayClient, RequestActionParams } from "../gateway.js";
import type { AgentPool } from "../agents/agent-pool.js";

export interface AutoReplyRule {
  id: string;
  /** When `false` the rule is skipped. Default true. */
  enabled?: boolean;
  /** Command prefixes that trigger the rule (e.g. `["/agent"]`). */
  commandPrefixes?: string[];
  /** Keyword triggers: substring match (case-insensitive by default). */
  keywords?: string[];
  /** Regex triggers (source string + flags). */
  regex?: string[];
  /** Case sensitivity for keywords/commands (default false). */
  caseSensitive?: boolean;
  /** Only apply to these logical sources (omit = all sources). */
  sourceIds?: string[];
  /** Only apply to these conversation URNs (omit = all conversations). */
  conversationUrns?: string[];
  /** Skip my own messages (default true). */
  ignoreMine?: boolean;
  /** Reply draft mode. */
  reply:
    | { mode: "template"; template: string }
    | { mode: "agent"; prompt: string; agentId?: string };
  /** Action name used for the proposal (`send_message` | `reply_message`). */
  action?: "send_message" | "reply_message";
  /** Agent run timeout (ms, default 30_000). */
  agentTimeoutMs?: number;
}

export type AutoReplyMode = "command" | "keyword" | "regex";

export interface AutoReplyProposalRecord {
  proposalId: string;
  ruleId: string;
  eventId: string;
  eventSeq: number;
  sourceId: string;
  conversationUrn: string;
  action: "send_message" | "reply_message";
  text: string;
  idempotencyKey: string;
  requestedBy: string;
  outcome: "executed" | "approval_required" | "denied" | "failed";
  approvalId?: string;
  state?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAtMs: number;
}

export interface AutoReplySummary {
  ruleId: string;
  eventId: string;
  sourceId: string;
  conversationUrn: string;
  mode: AutoReplyMode;
  command?: string;
  prompt?: string;
  action: "send_message" | "reply_message";
  idempotencyKey: string;
  requestedBy: string;
  replyText: string;
  outcome: "executed" | "approval_required" | "denied" | "failed";
  approvalId?: string;
  state?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface AutoReplyOptions {
  gateway: ContextGatewayClient;
  stateDir: string;
  bus?: OrchestrationEventBus;
  agentPool?: AgentPool;
  /** Default agent id for `agent`-mode rules (default `llm-api`). */
  defaultAgentId?: string;
  rules?: AutoReplyRule[];
  /** Global cap on proposals (dedupe handled by deterministic idempotency key). */
  now?: () => number;
  /** Allow rules to be added at runtime via `addRule`. */
  debugLog?: boolean;
}

/** Deterministic idempotency key for one (rule, event) pair. */
export function deterministicIdempotencyKey(ruleId: string, eventId: string): string {
  const digest = createHash("sha256").update(`${ruleId}\u0000${eventId}`).digest("hex").slice(0, 32);
  return `auto-reply:${ruleId}:${digest}`;
}

const STATE_FILE = "auto-reply.json";

export class AutoReplyEngine {
  private readonly gateway: ContextGatewayClient;
  private readonly bus: OrchestrationEventBus;
  private readonly agentPool: AgentPool | undefined;
  private readonly defaultAgentId: string;
  private readonly stateFilePath: string;
  private readonly now: () => number;
  private readonly rules = new Map<string, AutoReplyRule>();
  /** Dedupe across restarts: `${idempotencyKey}` -> proposal record. */
  private readonly processed = new Map<string, AutoReplyProposalRecord>();
  private readonly eventQueue: Promise<void>[] = [];

  constructor(options: AutoReplyOptions) {
    this.gateway = options.gateway;
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.agentPool = options.agentPool;
    this.defaultAgentId = options.defaultAgentId ?? "llm-api";
    this.stateFilePath = statePath(options.stateDir, STATE_FILE);
    this.now = options.now ?? (() => Date.now());
    for (const rule of options.rules ?? []) this.rules.set(rule.id, normalizeRule(rule));
    this.loadState();
  }

  addRule(rule: AutoReplyRule): void {
    const normalized = normalizeRule(rule);
    this.rules.set(normalized.id, normalized);
  }

  updateRule(id: string, patch: Partial<AutoReplyRule>): void {
    const existing = this.rules.get(id);
    if (!existing) throw new Error(`unknown auto-reply rule: ${id}`);
    this.rules.set(id, normalizeRule({ ...existing, ...patch, id }));
  }

  removeRule(id: string): boolean {
    return this.rules.delete(id);
  }

  listRules(): AutoReplyRule[] {
    return [...this.rules.values()].map((r) => ({ ...r }));
  }

  listProposals(): AutoReplyProposalRecord[] {
    return [...this.processed.values()].map((p) => ({ ...p }));
  }

  /** EventPump subscriber adapter. Processes sequentially to preserve order. */
  onEvents = async (events: ContextEvent[]): Promise<void> => {
    for (const event of events) {
      await this.handleEvent(event);
    }
  };

  /**
   * Handle a single context event: evaluate all rules; for each matching
   * (rule, event) pair, draft a reply and submit a write PROPOSAL only.
   */
  async handleEvent(event: ContextEvent): Promise<AutoReplySummary[]> {
    if (event.type !== "message.created") return [];
    const message = extractMessageFromEvent(event);
    if (!message) return [];
    const summaries: AutoReplySummary[] = [];
    for (const rule of this.rules.values()) {
      if (rule.enabled === false) continue;
      if (rule.ignoreMine !== false && message.is_mine) continue;
      if (rule.sourceIds && rule.sourceIds.length > 0 && !rule.sourceIds.includes(message.source_id)) continue;
      if (rule.conversationUrns && rule.conversationUrns.length > 0 && !rule.conversationUrns.includes(message.conversation_urn)) continue;
      const match = matchRule(rule, message);
      if (!match) continue;
      const summary = await this.proposeReply(rule, event, message, match);
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  private async proposeReply(
    rule: AutoReplyRule,
    event: ContextEvent,
    message: Message,
    match: { mode: AutoReplyMode; command?: string; prompt?: string },
  ): Promise<AutoReplySummary | null> {
    const idempotencyKey = deterministicIdempotencyKey(rule.id, event.event_id);
    const existing = this.processed.get(idempotencyKey);
    if (existing) {
      // Replay: deterministic key already proposed. Do NOT call L4 again.
      return {
        ruleId: rule.id,
        eventId: event.event_id,
        sourceId: message.source_id,
        conversationUrn: message.conversation_urn,
        mode: match.mode,
        command: match.command,
        prompt: match.prompt,
        action: existing.action,
        idempotencyKey,
        requestedBy: existing.requestedBy,
        replyText: existing.text,
        outcome: existing.outcome,
        approvalId: existing.approvalId,
        state: existing.state,
        errorCode: existing.errorCode,
        errorMessage: existing.errorMessage,
      };
    }

    let replyText: string;
    try {
      replyText = await this.draftReply(rule, message, match);
    } catch (err) {
      // A failed draft MUST NEVER become a chat message. Record the failure
      // and return early without ever calling `gateway.requestAction`.
      const createdAtMs = this.now();
      const action = rule.action ?? "reply_message";
      const requestedBy = `auto-reply:${rule.id}`;
      const errorMessage = sanitizeDraftError(err);
      const record: AutoReplyProposalRecord = {
        proposalId: `prop_${idempotencyKey.slice(-12)}`,
        ruleId: rule.id,
        eventId: event.event_id,
        eventSeq: event.seq,
        sourceId: message.source_id,
        conversationUrn: message.conversation_urn,
        action,
        text: "",
        idempotencyKey,
        requestedBy,
        outcome: "failed",
        errorCode: "draft_failed",
        errorMessage,
        createdAtMs,
      };
      this.processed.set(idempotencyKey, record);
      this.persist();
      const summary: AutoReplySummary = {
        ruleId: rule.id,
        eventId: event.event_id,
        sourceId: message.source_id,
        conversationUrn: message.conversation_urn,
        mode: match.mode,
        command: match.command,
        prompt: match.prompt,
        action,
        idempotencyKey,
        requestedBy,
        replyText: "",
        outcome: "failed",
        errorCode: "draft_failed",
        errorMessage,
      };
      this.bus.emit("approval.action.proposed", "approval", {
        proposalId: record.proposalId,
        ruleId: rule.id,
        sourceId: message.source_id,
        conversationUrn: message.conversation_urn,
        action,
        idempotencyKey,
        requestedBy,
        outcome: "failed",
        errorCode: "draft_failed",
        errorMessage,
        replyPreview: "",
      });
      return summary;
    }
    const action = rule.action ?? "reply_message";
    const args: Record<string, unknown> = {
      conversation_urn: message.conversation_urn,
      conversation_id: nativeConversationId(message.conversation_urn),
      text: replyText,
      reply_to_urn: message.urn,
      source_id: message.source_id,
      rule_id: rule.id,
    };
    const requestedBy = `auto-reply:${rule.id}`;
    const request: RequestActionParams = {
      source_id: message.source_id,
      action,
      args,
      idempotency_key: idempotencyKey,
      requested_by: requestedBy,
    };

    let outcome: AutoReplySummary["outcome"];
    let approvalId: string | undefined;
    let state: string | undefined;
    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      // THE ONLY write path: a proposal through L4's policy gate.
      const result = await this.gateway.requestAction(request);
      switch (result.outcome) {
        case "accepted":
          outcome = "executed";
          break;
        case "approval_required":
          outcome = "approval_required";
          break;
        case "denied":
          outcome = "denied";
          break;
        default:
          outcome = "failed";
      }
      approvalId = result.approval_id;
      state = result.state;
      errorCode = result.error?.code;
      errorMessage = result.error?.message;
    } catch (err) {
      outcome = "failed";
      errorMessage = (err as Error)?.message ?? String(err);
      // A thrown RPC error must not break the pump; record + emit.
    }

    const record: AutoReplyProposalRecord = {
      proposalId: `prop_${idempotencyKey.slice(-12)}`,
      ruleId: rule.id,
      eventId: event.event_id,
      eventSeq: event.seq,
      sourceId: message.source_id,
      conversationUrn: message.conversation_urn,
      action,
      text: replyText,
      idempotencyKey,
      requestedBy,
      outcome,
      approvalId,
      state,
      errorCode,
      errorMessage,
      createdAtMs: this.now(),
    };
    this.processed.set(idempotencyKey, record);
    this.persist();

    const summary: AutoReplySummary = {
      ruleId: rule.id,
      eventId: event.event_id,
      sourceId: message.source_id,
      conversationUrn: message.conversation_urn,
      mode: match.mode,
      command: match.command,
      prompt: match.prompt,
      action,
      idempotencyKey,
      requestedBy,
      replyText,
      outcome,
      approvalId,
      state,
      errorCode,
      errorMessage,
    };
    this.bus.emit("approval.action.proposed", "approval", {
      proposalId: record.proposalId,
      ruleId: rule.id,
      sourceId: message.source_id,
      conversationUrn: message.conversation_urn,
      action,
      idempotencyKey,
      requestedBy,
      outcome,
      approvalId,
      state,
      errorCode,
      errorMessage,
      replyPreview: replyText.slice(0, 200),
    });
    return summary;
  }

  private async draftReply(
    rule: AutoReplyRule,
    message: Message,
    match: { mode: AutoReplyMode; command?: string; prompt?: string },
  ): Promise<string> {
    const reply = rule.reply;
    if (reply.mode === "template") {
      return renderTemplate(reply.template, {
        text: message.text,
        sender: actorLabel(message.sender),
        senderId: message.sender.id,
        conversation: message.conversation_urn,
        sourceId: message.source_id,
        command: match.command ?? "",
        prompt: match.prompt ?? "",
        args: match.prompt ?? "",
      });
    }
    // Agent draft: prefer the rule's agentId, then the pool default.
    const promptTemplate = reply.prompt;
    const prompt = renderTemplate(promptTemplate, {
      text: message.text,
      sender: actorLabel(message.sender),
      senderId: message.sender.id,
      conversation: message.conversation_urn,
      sourceId: message.source_id,
      command: match.command ?? "",
      prompt: match.prompt ?? "",
      args: match.prompt ?? "",
    });
    if (!this.agentPool) {
      throw new Error("agentPool is not configured for agent-mode auto-reply");
    }
    const preferred = reply.agentId ?? this.defaultAgentId;
    const result = await this.agentPool.runPreferred(preferred, {
      prompt,
      system: "You draft a concise reply to an incoming chat message. Output only the reply text.",
      metadata: { scenario: "auto-reply", ruleId: rule.id, eventId: message.urn },
    }, { timeoutMs: rule.agentTimeoutMs ?? 30_000 });
    const text = result.output.trim();
    if (text === "") throw new Error("agent returned an empty reply");
    return text;
  }

  private loadState(): void {
    const loaded = readJsonFile<{ version: 1; proposals: AutoReplyProposalRecord[] }>(this.stateFilePath);
    if (!loaded || loaded.version !== 1 || !Array.isArray(loaded.proposals)) return;
    for (const p of loaded.proposals) {
      if (p && typeof p.idempotencyKey === "string") this.processed.set(p.idempotencyKey, p);
    }
  }

  private persist(): void {
    writeJsonAtomic(this.stateFilePath, {
      version: 1,
      updatedAtMs: this.now(),
      proposals: [...this.processed.values()],
    });
  }

  async stop(): Promise<void> {
    await Promise.allSettled(this.eventQueue);
  }
}

function nativeConversationId(conversationUrn: string): string {
  const parts = conversationUrn.split("/");
  return parts[parts.length - 1] ?? conversationUrn;
}

/**
 * Sanitize a draft failure message before persisting/emitting it: strip
 * credential-looking query params and bearer tokens, collapse whitespace and
 * bound the length.
 */
function sanitizeDraftError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "unknown error");
  let out = raw;
  out = out.replace(/([?&](?:key|token|secret|sig|signature)=)[^&\s]+/gi, "$1***");
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***");
  out = out.replace(/\s+/g, " ").trim();
  return out.slice(0, 300);
}

function normalizeRule(rule: AutoReplyRule): AutoReplyRule {
  if (!rule.id || rule.id.trim() === "") throw new Error("auto-reply rule id is required");
  if (!rule.commandPrefixes && !rule.keywords && !rule.regex) {
    throw new Error(`auto-reply rule ${rule.id} requires at least one trigger (commandPrefixes/keywords/regex)`);
  }
  return {
    ...rule,
    enabled: rule.enabled ?? true,
    ignoreMine: rule.ignoreMine ?? true,
    action: rule.action ?? "reply_message",
  };
}

function matchRule(
  rule: AutoReplyRule,
  message: Message,
): { mode: AutoReplyMode; command?: string; prompt?: string } | null {
  const text = message.text ?? "";
  const caseSensitive = rule.caseSensitive === true;
  const haystack = caseSensitive ? text : text.toLowerCase();
  const lowered = (s: string): string => (caseSensitive ? s : s.toLowerCase());

  // 1. Command prefixes win: strip the prefix and capture the remainder.
  for (const prefix of rule.commandPrefixes ?? []) {
    if (prefix === "") continue;
    const p = lowered(prefix);
    if (haystack.startsWith(p)) {
      const rest = text.slice(prefix.length).trim();
      return { mode: "command", command: prefix, prompt: rest };
    }
  }
  // 2. Regex triggers.
  for (const pattern of rule.regex ?? []) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, caseSensitive ? "" : "i");
    } catch {
      continue;
    }
    const m = re.exec(text);
    if (m) {
      return { mode: "regex", command: pattern, prompt: m[1] ?? text };
    }
  }
  // 3. Keywords.
  for (const keyword of rule.keywords ?? []) {
    if (keyword === "") continue;
    if (haystack.includes(lowered(keyword))) {
      return { mode: "keyword", command: keyword, prompt: text };
    }
  }
  return null;
}

function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, name1: string | undefined, name2: string | undefined) => {
    const key = name1 ?? name2 ?? "";
    if (key in vars) return vars[key]!;
    return match;
  });
}
