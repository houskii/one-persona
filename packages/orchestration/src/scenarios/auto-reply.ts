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
import { topicPrompt } from "../agents/reply-context.js";
import { replyTarget, type ContextEvent, type Message } from "@one-persona/protocol";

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

export interface DashboardRule {
  name?: string;
  scope?: "include" | "exclude" | "all";
  senders?: string[];
  chats?: string[];
  agent?: "codex" | "llm-api";
  context?: number;
  cooldown?: number;
  delay?: number;
  suffix?: string;
  brief?: boolean;
  id: string;
  conversation: string;
  keyword: string;
  mentionOnly?: boolean;
  mode: "template" | "agent";
  text: string;
  enabled: boolean;
}

export function dashboardRule(input: unknown): DashboardRule {
  const r = input as DashboardRule;
  if (r?.scope !== undefined) {
    if (!["all","include","exclude"].includes(r.scope) || r.conversation !== "" || r.mentionOnly ||
        ![r.senders,r.chats].every(ids => Array.isArray(ids) && ids.length <= 500 && ids.every(id => typeof id === "string" && /^[0-9]{1,32}$/.test(id))) ||
        (r.scope !== "all" && !r.senders?.length && !r.chats?.length)) throw Error("invalid private scope");
  }
  for (const [key,max] of [["context",60],["cooldown",86400],["delay",86400]] as const) {
    const n = r?.[key];
    if (n !== undefined && (!Number.isInteger(n) || n < 0 || n > max)) throw Error("invalid bounds");
  }
  if (!r || typeof r.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.id)
    || typeof r.conversation !== "string" || !r.scope && !/^op:\/\/[a-zA-Z0-9_-]+\/conversation\/[a-zA-Z0-9_-]{1,128}$/.test(r.conversation)
    || typeof r.keyword !== "string" || (!r.scope && r.mentionOnly !== true && !r.keyword.trim()) || r.keyword.length > 120
    || typeof r.text !== "string" || !r.text.trim() || r.text.length > 4000
    || (r.mentionOnly !== undefined && typeof r.mentionOnly !== "boolean")
    || (r.name !== undefined && (typeof r.name !== "string" || r.name.length > 100))
    || (r.suffix !== undefined && (typeof r.suffix !== "string" || r.suffix.length > 500))
    || (r.brief !== undefined && typeof r.brief !== "boolean")
    || (r.agent !== undefined && !["codex","llm-api"].includes(r.agent))
    || !["template", "agent"].includes(r.mode) || typeof r.enabled !== "boolean") {
    throw new Error("invalid scoped auto-reply rule");
  }
  return {
    ...(r.scope ? {scope:r.scope, senders:[...r.senders!], chats:[...r.chats!]} : {}),
    name:r.name, context:r.context, cooldown:r.cooldown, delay:r.delay, agent:r.agent, suffix:r.suffix, brief:r.brief,
    ...(r.mentionOnly ? { mentionOnly: true } : {}), id: r.id, conversation: r.conversation, keyword: r.keyword.trim(), mode: r.mode, text: r.text.trim(), enabled: r.enabled };
}

export class AutoReplyEngine {
  private readonly dashboardPath: string;
  private dashboard: DashboardRule[] = [];
  private revision = 0;
  private enabled = false;
  private limit = 10;
  private effectiveAt = 0;
  private readonly drafting = new Set<string>();
  private readonly dashboardRules = new Map<string, AutoReplyRule>();
  private readonly gateway: ContextGatewayClient;
  private readonly bus: OrchestrationEventBus;
  private readonly agentPool: AgentPool | undefined;
  private readonly defaultAgentId: string;
  private readonly stateFilePath: string;
  private readonly now: () => number;
  private readonly rules = new Map<string, AutoReplyRule>();
  /** Dedupe across restarts: `${idempotencyKey}` -> proposal record. */
  private readonly processed = new Map<string, AutoReplyProposalRecord>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Set<Promise<void>>();
  private cancelPending(chat: string) {
    clearTimeout(this.pending.get(chat));
    this.pending.delete(chat);
  }
  private async allowsPrivate(setting: DashboardRule, m: Message) {
    if (!setting.scope || m.source_id !== "lark" || !m.text.trim() || m.text.trimStart().startsWith("/") ||
        m.content_type !== "text" || !/^\d+$/.test(m.sender.id) || m.sender.id === "1") return false;
    const selected = setting.senders!.includes(m.sender.id) || setting.chats!.includes(nativeConversationId(m.conversation_urn));
    if (setting.scope !== "all" && (setting.scope === "include") !== selected) return false;
    const page = await this.gateway.listConversations({ source_id:m.source_id, limit:200 }).catch(() => null);
    return page?.items.some(c => c.urn === m.conversation_urn && c.kind === "dm" && c.source_id === m.source_id) === true;
  }
  private async alreadyAnswered(m: Message) {
    const page = await this.gateway.listMessages({source_id:m.source_id,conversation_id:m.conversation_urn,limit:80}).catch(() => null);
    return !page || !page.items.some(x => x.urn === m.urn) ||
      page.items.some(x => x.conversation_urn === m.conversation_urn && x.is_mine && x.timestamp_ms >= m.timestamp_ms);
  }

  constructor(options: AutoReplyOptions) {
    this.gateway = options.gateway;
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.agentPool = options.agentPool;
    this.defaultAgentId = options.defaultAgentId ?? "llm-api";
    this.stateFilePath = statePath(options.stateDir, STATE_FILE);
    this.now = options.now ?? (() => Date.now());
    for (const rule of options.rules ?? []) this.rules.set(rule.id, normalizeRule(rule));
    this.loadState();
    this.dashboardPath = statePath(options.stateDir, "auto-reply-dashboard.json");
    const saved = readJsonFile<{ items: unknown[]; revision: number; enabled: boolean; limit: number; effectiveAt: number }>(this.dashboardPath);
    if (Array.isArray(saved?.items) && Number.isSafeInteger(saved.revision)
      && typeof saved.enabled === "boolean" && Number.isInteger(saved.limit) && saved.limit >= 1 && saved.limit <= 3600
      && Number.isSafeInteger(saved.effectiveAt)) {
      try { this.installDashboard(saved.items.map(dashboardRule), saved); }
      catch { /* A malformed settings file never activates a partial rule set. */ }
    }
  }

  private installDashboard(items: DashboardRule[], config: { revision: number; enabled: boolean; limit: number; effectiveAt: number }): void {
    this.dashboard = items;
    this.revision = config.revision;
    this.enabled = config.enabled;
    this.limit = config.limit;
    this.effectiveAt = config.effectiveAt;
    for (const chat of this.pending.keys()) this.cancelPending(chat);
    this.dashboardRules.clear();
    for (const r of items) {
      const id = "dashboard-" + r.id;
      this.dashboardRules.set(id, {
        id, enabled: r.enabled, keywords: [r.keyword], sourceIds: [r.scope ? "lark" : new URL(r.conversation).hostname], conversationUrns: r.scope ? [] : [r.conversation],
        ignoreMine: true, action: "reply_message",
        reply: r.mode === "template" ? {mode: "template", template: r.text} : {mode: "agent", agentId: r.agent ?? "llm-api", prompt: r.text + (r.brief ? "\n用简短的一句话回复。" : "") + "\n{{text}}"},
      });
    }
  }

  dashboardConfig() {
    return { items: this.dashboard.map(r => ({ ...r })), revision: this.revision, enabled: this.enabled, limit: this.limit };
  }

  saveDashboard(input: Record<string, unknown>) {
    if (typeof input.enabled !== "boolean" || typeof input.limit !== "number" || !Number.isInteger(input.limit)
      || input.limit < 1 || input.limit > 3600 || !Array.isArray(input.items) || input.items.length > 100 || input.revision !== this.revision) {
      throw new Error("invalid or stale configuration");
    }
    const items = input.items.map(dashboardRule);
    if (new Set(items.map(r => r.id)).size !== items.length ||
      new Set(items.map(r => (r.scope ? r.id : r.conversation) + "/" + r.keyword.toLowerCase())).size !== items.length) {
      throw new Error("duplicate auto-reply rule");
    }
    const next = { items, revision: this.revision + 1, enabled: input.enabled, limit: input.limit, effectiveAt: this.now() };
    writeJsonAtomic(this.dashboardPath, next);
    this.installDashboard(items, next);
    return this.dashboardConfig();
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
    if (message.is_mine) this.cancelPending(message.conversation_urn);
    const summaries: AutoReplySummary[] = [];
    const managedRules = new Set(this.dashboardRules.values());
    for (const rule of [...this.rules.values(), ...managedRules]) {
      if (rule.enabled === false) continue;
      if (rule.ignoreMine !== false && message.is_mine) continue;
      if (rule.sourceIds && rule.sourceIds.length > 0 && !rule.sourceIds.includes(message.source_id)) continue;
      if (rule.conversationUrns && rule.conversationUrns.length > 0 && !rule.conversationUrns.includes(message.conversation_urn)) continue;
      const setting = managedRules.has(rule) ? this.dashboard.find(r => "dashboard-" + r.id === rule.id) : undefined;
      if (setting?.mentionOnly && message.ext?.[message.source_id]?.mentioned_me !== true) continue;
      if (setting && !this.enabled) continue;
      if (setting?.scope && !await this.allowsPrivate(setting, message)) continue;
      const match = (setting?.mentionOnly || setting?.scope) && !setting.keyword ? { mode: "keyword" as const, prompt: message.text } : matchRule(rule, message);
      if (!match) continue;
      const managed = managedRules.has(rule);
      if (managed) {
        if (!this.enabled || this.dashboardRules.get(rule.id) !== rule || message.timestamp_ms < this.effectiveAt
          || message.source_id !== event.source_id || !message.sender.id || message.sender.id === "unknown"
          || message.sender.is_bot || message.content_type === "system" || message.status !== "normal") continue;
        // Reserve capacity before awaiting a draft, including concurrent events.
        let used = this.drafting.size;
        const cutoff = this.now() - 3_600_000;
        for (const record of this.processed.values()) {
          if (!record.ruleId.startsWith("dashboard-")) continue;
          if (setting?.cooldown && record.ruleId === rule.id && record.conversationUrn === message.conversation_urn &&
            this.now() - record.createdAtMs < setting.cooldown * 1000) return summaries;
          if (record.eventId === event.event_id) return summaries;
          if (record.createdAtMs > cutoff) used++;
        }
        if (used >= this.limit || this.drafting.has(event.event_id)) break;
        if (setting?.delay) {
          const chat = message.conversation_urn;
          this.cancelPending(chat);
          const timer = setTimeout(() => {
            if (this.pending.get(chat) !== timer) return;
            this.pending.delete(chat);
            const used = [...this.processed.values()].filter(r => r.ruleId.startsWith("dashboard-") && r.createdAtMs > this.now() - 3600000).length;
            if (used + this.drafting.size >= this.limit) return;
            this.drafting.add(event.event_id);
            const task = (async () => {
              if (!await this.alreadyAnswered(message) && this.dashboardRules.get(rule.id) === rule) {
                await this.proposeReply(rule, event, message, match, true);
              }
            })().catch(() => {}).finally(() => {
              this.drafting.delete(event.event_id);
              this.running.delete(task);
            });
            this.running.add(task);
          }, setting.delay * 1000);
          timer.unref();
          this.pending.set(chat,timer);
          break;
        }
        this.drafting.add(event.event_id);
      }
      try {
        const summary = await this.proposeReply(rule, event, message, match, managed);
        if (summary) summaries.push(summary);
      } finally {
        if (managed) this.drafting.delete(event.event_id);
      }
      if (managed) break;
    }
    return summaries;
  }

  private async proposeReply(
    rule: AutoReplyRule,
    event: ContextEvent,
    message: Message,
    match: { mode: AutoReplyMode; command?: string; prompt?: string },
    managed: boolean,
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

    const setting = managed ? this.dashboard.find(r => "dashboard-" + r.id === rule.id) : undefined;
    let replyText: string;
    try {
      replyText = await this.draftReply(rule, message, match, setting) + (setting?.suffix ?? "");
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
    // Do not submit a draft after the user disabled or changed its rule.
    if (setting && (setting.delay || setting.scope || rule.reply.mode === "agent") && await this.alreadyAnswered(message)) return null;
    if (managed && this.dashboardRules.get(rule.id) !== rule) return null;
    const args: Record<string, unknown> = {
      conversation_urn: message.conversation_urn,
      conversation_id: nativeConversationId(message.conversation_urn),
      text: replyText,
      reply_to_urn: message.urn,
      ...(action === "reply_message" ? replyTarget(message) : {}),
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
    setting?: DashboardRule,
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
    const prompt = (setting?.context === 0 ? "" : await topicPrompt(this.gateway, message, setting?.context)) + renderTemplate(promptTemplate, {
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
    // Use only the explicitly configured adapter for dashboard rules.
    const run = rule.reply.mode === "agent" && rule.reply.agentId
      ? this.agentPool.run.bind(this.agentPool) : this.agentPool.runPreferred.bind(this.agentPool);
    const result = await run(preferred, {
      prompt,
      system: "You draft a concise reply to an incoming chat message. Output only the reply text.",
      metadata: { scenario: "auto-reply", ruleId: rule.id, eventId: message.urn },
    }, { timeoutMs: rule.agentTimeoutMs ?? 30_000 });
    if (result.status !== "completed") throw new Error("agent draft not completed");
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
    for (const chat of this.pending.keys()) this.cancelPending(chat);
    this.dashboardRules.clear();
    await Promise.allSettled(this.running);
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
