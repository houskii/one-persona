/**
 * Unified 3-column Messages Workbench — 1:1 faithful restoration of legacy
 * `web/index.html#chat-view` + `web/styles/dashboard.css`:
 *
 *  - Left island (`.side-island-shell.left` > `aside.roster`):
 *    - `<h1>消息空间</h1>` + `⇤` collapse button
 *    - `.scope` blue segmented pill (`全部 N` / `私聊` / `群聊`)
 *    - `.find` (`.searchbox` + `未读` `.chip.unread-chip`)
 *    - `ul.chat-list` with `.chat-ava-wrap` + solid red `.count-badge.ava-badge`
 *    - `.roster-unified-foot` > `.roster-footer-bar` (`● 本地镜像实时守护中` + `运行态 ›`)
 *  - Center island (`section.thread`):
 *    - `.thread-head` (`.dock-reveal-btn.left-reveal` ONLY when left collapsed,
 *      avatar, title + `群聊 · 最近 N 条`, `.status`, `AI 对话`, `专注模式`,
 *      `.dock-reveal-btn.right-reveal` ONLY when right collapsed)
 *    - `.transcript` > `.transcript-inner` (`.divider`, `.msg`, `.msg.mine`,
 *      `.msg.follow`, `.msg.system`, `.quote-ref`, `.bubble`)
 *    - `form.composer` > `.composer-box` (physically locked when read-only)
 *  - Right island (`.side-island-shell.right` > `aside.context-island`):
 *    - `<h3>本会话 AI 脉络</h3>` + `查看更多 ›` + `⇥`
 *    - Card 1 (`.ctx-card`): `本会话最新话题`, collapsible `<details className="ctx-topic-fold">`
 *      items, and primary blue CTA `立即分析本会话`
 *    - Card 2 (`.ctx-card`, `marginTop: "auto"`): `快捷协同` with
 *      `✦ 分享上下文到 Agent` and `按时间范围历史补分析` + quick inline ask.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, ApiError } from "../api/client";
import { copy, dayLabel, hhmm, relativeTime, sourceLabel, sourceShortLabel } from "../lib/copy";
import { initialOf } from "../lib/security";
import { sourceTone } from "../lib/sourceTone";
import type { ApprovalRecord, ContextItem, Conversation, Message } from "../api/types";
import { SafeLinkifiedText } from "./SafeText";
import { InteractiveCard, cardFromExt } from "./InteractiveCard";
import { MediaAttachments } from "./MediaAttachments";
import { AgentChatDrawer } from "./AgentChatDrawer";

export interface WorkbenchProps {
  /** `"all"` or a specific `source_id`. */
  channel: string;
  sources: string[];
  selectedUrn: string | null;
  onSelectConversation: (urn: string | null) => void;
  /** Called when the gateway asks for approval after a send proposal. */
  onApprovalRequired: (approval: ApprovalRecord) => void;
  onToast: (message: string) => void;
  /** Incremented by the parent when a live stream event signals refresh. */
  refreshTick: number;
  leftCollapsed?: boolean;
  rightCollapsed?: boolean;
  onToggleLeft?: () => void;
  onToggleRight?: () => void;
  /** Jump to the Plugins/Control space (roster footer `运行态 ›`). */
  onOpenControl?: () => void;
  /** Jump to the Intelligence space (context island `查看更多 ›`). */
  onOpenIntel?: () => void;
  /** Jump to Intelligence -> Backfill for this conversation. */
  onOpenIntelBackfill?: (urn: string | null) => void;
  /** Explicit zen mode toggle (collapses both side islands). */
  onToggleZen?: () => void;
}

const AVATAR_TONES = ["ocean", "violet", "sand", "rose", ""];

function avatarTone(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length] ?? "";
}

export function isConversationWritable(conv: Conversation | null | undefined): boolean {
  if (!conv) return false;
  return conv.capabilities?.can_write === true && conv.capabilities?.write_mode !== "none";
}

export function writeModeLabel(conv: Conversation | null | undefined): string {
  if (!conv) return "—";
  const mode = conv.capabilities?.write_mode ?? "none";
  if (mode === "none" || !conv.capabilities?.can_write) return copy.workbenchContextReadOnly;
  return copy.workbenchContextWritable;
}

/** One-line status summary: `群聊 · 可写需审批` / `私聊 · 只读频道`. */
export function conversationStatusLine(conv: Conversation): string {
  const kind = conv.kind === "dm" ? copy.workbenchContextDm : copy.workbenchContextGroup;
  return `${kind} · ${writeModeLabel(conv)}`;
}

/** Localized badge for genuinely non-text message types; never raw English. */
export function contentBadgeLabel(contentType: string | undefined): string | null {
  switch ((contentType ?? "").toLowerCase()) {
    case "image":
      return copy.workbenchContentImage;
    case "file":
      return copy.workbenchContentFile;
    case "audio":
      return copy.workbenchContentAudio;
    case "video":
      return copy.workbenchContentVideo;
    case "card":
      return copy.workbenchContentCard;
    case "sticker":
      return copy.workbenchContentSticker;
    default:
      return null;
  }
}

export function isSystemMessage(m: Pick<Message, "content_type">): boolean {
  return (m.content_type ?? "").toLowerCase() === "system";
}

/** Strip raw `[op://...]` URN prefixes and internal Digest batch prefixes for human-readable topic titles. */
export function cleanMemoryTitle(raw: string | undefined, fallback: string): string {
  const src = (raw ?? "").trim();
  if (!src) return fallback;
  const withoutDigest = src.replace(/^Digest\s+batch_[\w-]+:\s*/i, "").trim();
  const cleaned = withoutDigest.replace(/\[?op:\/\/[^\s\]]+\]?/gi, "").trim();
  return cleaned || fallback;
}

/** Strip `[op://...]` lines and raw JSON noise from memory body text for clean in-place reading. */
export function cleanMemoryText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[op:\/\/[^\]]+\]\s*/i, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith('{"body":'))
    .join("\n");
}

function isInternalOrNoiseTag(raw: string): boolean {
  const lower = raw.toLowerCase();
  if (lower.startsWith("origin:") || lower.startsWith("kind:") || lower.startsWith("source:")) return true;
  if (lower === "curator" || lower === "summary" || lower === "digest" || lower === "all") return true;
  if (/^(?:img_v|act_v|enterprise_|eu_nc)/i.test(raw)) return true;
  if (raw.length > 24) return true;
  return false;
}

type KindFilter = "all" | "dm" | "group" | "unread";

export function Workbench(props: WorkbenchProps) {
  const {
    channel,
    sources,
    selectedUrn,
    onSelectConversation,
    onApprovalRequired,
    onToast,
    refreshTick,
    leftCollapsed,
    rightCollapsed,
    onToggleLeft,
    onToggleRight,
    onOpenControl,
    onOpenIntel,
    onOpenIntelBackfill,
    onToggleZen,
  } = props;

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [convLoading, setConvLoading] = useState(false);
  const [convError, setConvError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");

  const [messages, setMessages] = useState<Message[]>([]);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const draftUrnRef = useRef<string | null>(null);

  const [memories, setMemories] = useState<ContextItem[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [askPrompt, setAskPrompt] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askReply, setAskReply] = useState<string | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [agent, setAgent] = useState("llm-api");
  const [chatOpen, setChatOpen] = useState(false);

  const transcriptRef = useRef<HTMLDivElement | null>(null);

  // ---- Load conversations (server-side filter by channel) ----------------
  const loadConversations = useCallback(async () => {
    setConvLoading(true);
    setConvError(null);
    try {
      const params: { source_id?: string; query?: string; kind?: string; limit?: number } = { limit: 200 };
      if (channel !== "all") params.source_id = channel;
      if (search.trim()) params.query = search.trim();
      if (kindFilter !== "all") params.kind = kindFilter;
      const page = await api.conversations(params);
      setConversations(page.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setConvError(err instanceof Error ? err.message : copy.workbenchLoadConversationsFailed);
    } finally {
      setConvLoading(false);
    }
  }, [channel, search, kindFilter]);

  useEffect(() => {
    void loadConversations();
  }, [loadConversations, refreshTick]);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.urn === selectedUrn) ?? null,
    [conversations, selectedUrn],
  );
  useEffect(() => {
    if (convLoading) return;
    if (selectedUrn && !selectedConversation) {
      onSelectConversation(conversations[0]?.urn ?? null);
    } else if (!selectedUrn && conversations.length > 0) {
      onSelectConversation(conversations[0]!.urn);
    }
  }, [conversations, convLoading, selectedUrn, selectedConversation, onSelectConversation]);

  // ---- Load messages when the conversation changes -----------------------
  const loadMessages = useCallback(
    async (urn: string, sourceId: string | undefined, merge: boolean, beforeCursor?: string | null) => {
      setMsgLoading(true);
      setMsgError(null);
      try {
        const page = await api.messages(urn, {
          ...(sourceId ? { source_id: sourceId } : {}),
          ...(beforeCursor ? { before_cursor: beforeCursor } : {}),
          limit: 60,
        });
        const sortAsc = (items: Message[]) =>
          [...items].sort((a, b) => a.timestamp_ms - b.timestamp_ms || a.urn.localeCompare(b.urn));
        setMessages((prev) => {
          if (!merge) return sortAsc(page.items);
          const byUrn = new Map<string, Message>();
          for (const m of prev) byUrn.set(m.urn, m);
          for (const m of page.items) byUrn.set(m.urn, m);
          return sortAsc([...byUrn.values()]);
        });
        if (!merge || beforeCursor) {
          setHasMore(page.has_more === true);
          setNextCursor(page.next_cursor ?? null);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        setMsgError(err instanceof Error ? err.message : copy.workbenchLoadMessagesFailed);
      } finally {
        setMsgLoading(false);
      }
    },
    [],
  );

  const selectedSourceId = selectedConversation?.source_id;

  useEffect(() => {
    setMessages([]);
    setNextCursor(null);
    setHasMore(false);
    setSendError(null);
    draftUrnRef.current = null;
    setDraft("");
    if (selectedUrn) void loadMessages(selectedUrn, selectedSourceId, false);
  }, [selectedUrn, selectedSourceId, loadMessages]);

  useEffect(() => {
    if (selectedUrn && refreshTick > 0) {
      void loadMessages(selectedUrn, selectedSourceId, true);
    }
  }, [refreshTick, selectedUrn, selectedSourceId, loadMessages]);

  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selectedUrn, messages.length]);

  // ---- Load memories for the right island ---------------------------------
  const loadMemories = useCallback(async () => {
    try {
      const page = await api.memories({ limit: 30 });
      setMemories(page.items);
    } catch {
      setMemories([]);
    }
  }, []);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, refreshTick]);

  const canWrite = isConversationWritable(selectedConversation);

  const topicChips = useMemo(() => {
    const set = new Set<string>();
    for (const m of memories) {
      for (const t of m.tags ?? []) {
        const trimmed = t.trim();
        if (trimmed && !isInternalOrNoiseTag(trimmed)) set.add(trimmed);
      }
    }
    for (const c of conversations) {
      const native = c.ext?.native as Record<string, unknown> | undefined;
      const rawTags = Array.isArray(native?.tags) ? native?.tags : [];
      for (const tag of rawTags) {
        if (typeof tag === "string") {
          const trimmed = tag.trim();
          if (trimmed && !isInternalOrNoiseTag(trimmed)) set.add(trimmed);
        }
      }
    }
    return [...set].slice(0, 8);
  }, [memories, conversations]);

  const relatedMemories = useMemo(() => {
    if (!selectedConversation) return memories.slice(0, 5);
    const urn = selectedConversation.urn;
    const titleWords = selectedConversation.title.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    const relevant = memories.filter((m) => {
      if (m.parent_urn === urn) return true;
      const hay = `${m.title ?? ""} ${m.text}`.toLowerCase();
      return titleWords.some((w) => hay.includes(w));
    });
    return (relevant.length > 0 ? relevant : memories).slice(0, 5);
  }, [memories, selectedConversation]);

  // ---- Send proposal (capability-aware) -----------------------------------
  const submit = async () => {
    if (!selectedConversation) return;
    if (!canWrite) {
      setSendError(copy.workbenchReadOnlyError);
      return;
    }
    const text = draft.trim();
    if (!text || sending) return;
    if (draftUrnRef.current !== null && draftUrnRef.current !== selectedConversation.urn) return;
    setSending(true);
    setSendError(null);
    try {
      const idempotencyKey = crypto.randomUUID();
      const result = await api.requestAction({
        source_id: selectedConversation.source_id,
        action: "send_message",
        args: { conversation_urn: selectedConversation.urn, text, reply_to: null },
        idempotency_key: idempotencyKey,
      });
      if (result.outcome === "approval_required") {
        setDraft("");
        if (result.approval_id) {
          try {
            const approval = await api.approval(result.approval_id);
            onApprovalRequired(approval);
            onToast(copy.workbenchApprovalRequested);
          } catch {
            // Fail closed: never synthesize a downgraded approval record.
            setSendError(`${copy.workbenchApprovalCreatedMissing}（${result.approval_id}）`);
            onToast(copy.workbenchApprovalCreated);
          }
        } else {
          onToast(copy.workbenchApprovalCreated);
        }
      } else if (result.outcome === "accepted") {
        setDraft("");
        onToast(copy.workbenchMessageAccepted);
        void loadMessages(selectedConversation.urn, selectedConversation.source_id, true);
      } else if (result.outcome === "denied") {
        setSendError(result.error?.message ?? copy.workbenchDeniedByPolicy);
      } else {
        setSendError(result.error?.message ?? copy.workbenchGatewayRejected);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : copy.workbenchActionFailed);
    } finally {
      setSending(false);
    }
  };

  const analyzeCurrentConversation = async () => {
    if (!selectedConversation || analyzing) return;
    setAnalyzing(true);
    try {
      await api.runCustomAnalysis({
        conversation_urn: selectedConversation.urn,
        source_id: selectedConversation.source_id,
        instruction: "提炼本会话最近讨论的核心话题、关键结论和待办事项。",
        count: 50,
      });
      onToast("本会话分析已完成。");
      await loadMemories();
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisCustomFailed);
    } finally {
      setAnalyzing(false);
    }
  };

  const askAgent = async () => {
    const prompt = askPrompt.trim();
    if (!prompt || askBusy) return;
    setAskBusy(true);
    setAskError(null);
    setAskReply(null);
    try {
      const ctx = selectedConversation
        ? `${copy.workbenchAskContextPrefix}：${selectedConversation.title}（${selectedConversation.urn}）`
        : copy.askContextGeneral;
      const res = await api.runAgent({
        agent,
        prompt: `${ctx}\n\n${prompt}`,
      });
      const out = res.output ?? res.text;
      setAskReply(typeof out === "string" ? out : JSON.stringify(out ?? res));
    } catch (err) {
      setAskError(err instanceof Error ? err.message : copy.workbenchAgentFailed);
    } finally {
      setAskBusy(false);
    }
  };

  const renderedMessages = useMemo(() => {
    const out: Array<{ type: "divider"; label: string } | { type: "msg"; m: Message; showAvatar: boolean }> = [];
    let lastDay = "";
    let lastSender: string | null = null;
    for (const m of messages) {
      const day = dayLabel(m.timestamp_ms);
      if (day && day !== lastDay) {
        out.push({ type: "divider", label: day });
        lastDay = day;
        lastSender = null;
      }
      if (isSystemMessage(m)) {
        out.push({ type: "msg", m, showAvatar: false });
        lastSender = null;
        continue;
      }
      const sameAuthor = lastSender === m.sender.id;
      out.push({ type: "msg", m, showAvatar: !sameAuthor });
      lastSender = m.sender.id;
    }
    return out;
  }, [messages]);

  const zen = Boolean(leftCollapsed && rightCollapsed);
  const statusLine = selectedConversation ? conversationStatusLine(selectedConversation) : "";
  const isGroup = selectedConversation && selectedConversation.kind !== "dm";
  const subtitle = selectedConversation
    ? isGroup
      ? copy.workbenchContextGroup
      : copy.workbenchContextDm
    : "";
  const showCrossSourceTag = channel === "all" && sources.length > 1;

  return (
    <section
      className={`workspace space-anim-enter${zen ? " zen-mode" : ""}`}
      id="chat-view"
      data-testid="workbench"
    >
      {/* ---------------- Left island: conversation roster ---------------- */}
      <div
        className={`side-island-shell left${leftCollapsed ? " collapsed" : ""}`}
        data-testid="roster-island"
      >
        <aside className="roster side-island-inner" aria-label={copy.channelRosterAria}>
          <div className="roster-head">
            <div className="roster-title-row">
              <h1>{copy.workbenchMessagesTitle}</h1>
              {onToggleLeft ? (
                <button
                  type="button"
                  className="collapse-icon-btn"
                  onClick={onToggleLeft}
                  title={copy.channelCollapseRoster}
                  aria-label={copy.channelCollapseRoster}
                  data-testid="roster-collapse"
                >
                  ⇤
                </button>
              ) : null}
            </div>

            <div className="scope scope-3" role="group" aria-label={copy.channelKindFilterAria}>
              <button
                type="button"
                aria-pressed={kindFilter === "all"}
                onClick={() => setKindFilter("all")}
                data-testid="kind-filter-all"
              >
                {copy.channelAll}
                <span className="count num">{conversations.length}</span>
              </button>
              <button
                type="button"
                aria-pressed={kindFilter === "dm"}
                onClick={() => setKindFilter("dm")}
                data-testid="kind-filter-dm"
              >
                {copy.channelDm}
              </button>
              <button
                type="button"
                aria-pressed={kindFilter === "group"}
                onClick={() => setKindFilter("group")}
                data-testid="kind-filter-group"
              >
                {copy.channelGroup}
              </button>
            </div>

            <div className="find">
              <label className="searchbox">
                <input
                  type="search"
                  autoComplete="off"
                  placeholder={
                    channel !== "all"
                      ? `搜索会话（${sourceLabel(channel)}）`
                      : "搜索会话"
                  }
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label={copy.workbenchSearchAria}
                  data-testid="conversation-search"
                />
              </label>
              <button
                type="button"
                className="chip unread-chip"
                aria-pressed={kindFilter === "unread"}
                onClick={() => setKindFilter((cur) => (cur === "unread" ? "all" : "unread"))}
                title="只看未读会话"
                data-testid="kind-filter-unread"
              >
                {copy.channelUnread}
              </button>
            </div>
          </div>

          <ul className="chat-list" role="listbox" aria-label={copy.channelRosterAria}>
            {convError ? <li className="empty">{convError}</li> : null}
            {!convError && !convLoading && conversations.length === 0 ? (
              <li className="empty">
                {channel !== "all"
                  ? `${sourceLabel(channel)} ${copy.workbenchNoConversations}`
                  : copy.workbenchNoConversations}
              </li>
            ) : null}
            {conversations.map((conv) => {
              const writable = isConversationWritable(conv);
              const active = conv.urn === selectedUrn;
              const tone = sourceTone(conv.source_id);
              const showTagsRow = !writable || conv.pinned || showCrossSourceTag;
              return (
                <li className="chat-row" key={conv.urn}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    aria-current={active ? "true" : undefined}
                    className={`chat-item${conv.unread_count > 0 ? " unread" : ""}`}
                    onClick={() => onSelectConversation(conv.urn)}
                    data-testid={`conversation-${conv.urn}`}
                    data-source={conv.source_id}
                  >
                    <span className="chat-ava-wrap" aria-hidden="true">
                      <span className={`avatar ${avatarTone(conv.urn)}`}>
                        {initialOf(conv.title)}
                      </span>
                      {conv.unread_count > 0 ? (
                        <span
                          className={`count-badge ava-badge${conv.muted ? " muted" : ""}`}
                          data-testid="unread-badge"
                        >
                          {conv.unread_count > 99 ? "99+" : conv.unread_count}
                        </span>
                      ) : null}
                    </span>
                    <span style={{ minWidth: 0, display: "block" }}>
                      <span className="chat-line-top">
                        <span className="chat-title">{conv.title}</span>
                        <span className="chat-time">{hhmm(conv.updated_at_ms)}</span>
                      </span>
                      <span className="chat-line-sub">
                        <span className="chat-preview">{conv.last_message_preview ?? conv.native_id}</span>
                      </span>
                      {showTagsRow ? (
                        <span className="chat-tags-row">
                          {conv.pinned ? <span className="tag pinned">{copy.tagPinned}</span> : null}
                          {showCrossSourceTag ? (
                            <span className="source-inline-pill" title={sourceLabel(conv.source_id)}>
                              <span
                                className="source-inline-dot"
                                style={{ background: tone.dot }}
                                aria-hidden="true"
                              />
                              <span>{sourceShortLabel(conv.source_id)}</span>
                            </span>
                          ) : null}
                          {!writable ? (
                            <span className="tag warn" title={copy.readOnlyBanner} data-testid="readonly-badge">
                              {copy.workbenchReadOnlyTag}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="roster-unified-foot">
            <div className="roster-footer-bar">
              <span className="roster-sync-dot" aria-hidden="true" />
              <span id="roster-footer-state">{convLoading ? copy.rosterGuardSync : copy.rosterGuard}</span>
              <button
                type="button"
                onClick={() => onOpenControl?.()}
                title={copy.ccTitle}
                data-testid="roster-runtime"
              >
                {copy.rosterRuntime}
              </button>
            </div>
          </div>
        </aside>
      </div>

      {/* ---------------- Center island: thread + composer ---------------- */}
      <section className="thread" aria-label={copy.workbenchMessagesTitle} data-testid="thread-island">
        {selectedConversation ? (
          <>
            <header className="thread-head">
              {onToggleLeft ? (
                <button
                  type="button"
                  className={`dock-reveal-btn left-reveal${leftCollapsed ? " visible" : ""}`}
                  onClick={onToggleLeft}
                  title={copy.channelExpandRoster}
                  data-testid="roster-reveal"
                >
                  {copy.workbenchRevealLeft}
                </button>
              ) : null}
              <span className={`avatar ${avatarTone(selectedConversation.urn)}`} aria-hidden="true">
                {initialOf(selectedConversation.title)}
              </span>
              <div className="thread-title">
                <h2 data-testid="thread-title">{selectedConversation.title}</h2>
                <p className="thread-meta">
                  {subtitle} · 最近 {messages.length} 条
                </p>
              </div>
              <div className="thread-actions">
                <span className={`status${canWrite ? "" : " warn"}`}>
                  {canWrite ? copy.workbenchStatusListening : copy.workbenchStatusReadOnly}
                </span>
                <button
                  type="button"
                  className={`workbench-action${chatOpen ? " primary" : ""}`}
                  onClick={() => setChatOpen((v) => !v)}
                  aria-expanded={chatOpen}
                  title={copy.workbenchAgentChatOpenTitle}
                  data-testid="agent-chat-toggle"
                >
                  {copy.workbenchAgentChat}
                </button>
                <button
                  type="button"
                  className="workbench-action"
                  onClick={() => {
                    if (onToggleZen) onToggleZen();
                    else if (zen) {
                      onToggleLeft?.();
                      onToggleRight?.();
                    } else {
                      if (!leftCollapsed) onToggleLeft?.();
                      if (!rightCollapsed) onToggleRight?.();
                    }
                  }}
                  aria-pressed={zen}
                  title={zen ? copy.workbenchZenExitTitle : copy.workbenchZenTitle}
                  data-testid="zen-toggle"
                >
                  {copy.workbenchZen}
                </button>
                {onToggleRight ? (
                  <button
                    type="button"
                    className={`dock-reveal-btn right-reveal${rightCollapsed ? " visible" : ""}`}
                    onClick={onToggleRight}
                    title={copy.workbenchToggleSidebar}
                    aria-label={copy.workbenchToggleSidebar}
                    data-testid="rail-toggle"
                  >
                    {copy.workbenchRevealRight}
                  </button>
                ) : null}
              </div>
            </header>

            <div className="transcript" ref={transcriptRef} data-testid="message-timeline">
              <div className="transcript-inner">
                {hasMore ? (
                  <div className="history-more">
                    <button
                      type="button"
                      disabled={msgLoading}
                      onClick={() =>
                        void loadMessages(
                          selectedConversation.urn,
                          selectedConversation.source_id,
                          true,
                          nextCursor,
                        )
                      }
                      data-testid="load-older"
                    >
                      {msgLoading ? copy.workbenchLoading : copy.workbenchLoadOlder}
                    </button>
                  </div>
                ) : null}
                {msgError ? <p className="empty">{msgError}</p> : null}
                {!msgError && !msgLoading && messages.length === 0 ? (
                  <p className="empty">{copy.workbenchNoMessages}</p>
                ) : null}
                {renderedMessages.map((item, idx) => {
                  if (item.type === "divider") {
                    return (
                      <div className="divider" key={`d-${idx}`}>
                        {item.label}
                      </div>
                    );
                  }
                  const m = item.m;
                  if (isSystemMessage(m)) {
                    return (
                      <div className="msg system" key={m.urn} data-testid="system-message" data-message-urn={m.urn}>
                        <span className="system-pill">
                          <SafeLinkifiedText text={m.text} linkify={false} />
                        </span>
                      </div>
                    );
                  }
                  const replied = m.reply_to_urn ? messages.find((x) => x.urn === m.reply_to_urn) : undefined;
                  const card = cardFromExt(m.ext);
                  const badge = contentBadgeLabel(m.content_type);
                  return (
                    <div
                      key={m.urn}
                      className={`msg${m.is_mine ? " mine" : ""}${item.showAvatar ? "" : " follow"}`}
                      data-testid="message"
                      data-message-urn={m.urn}
                    >
                      {!m.is_mine && item.showAvatar ? (
                        <span className={`avatar sm ${avatarTone(m.sender.id)}`} aria-hidden="true">
                          {initialOf(m.sender.name)}
                        </span>
                      ) : null}
                      <div className="msg-body">
                        {item.showAvatar || m.is_mine ? (
                          <div className="msg-meta">
                            {!m.is_mine ? (
                              <span className="who">{m.sender.name || copy.workbenchUnknownSender}</span>
                            ) : (
                              <span className="who">我</span>
                            )}
                            <span className="num">{hhmm(m.timestamp_ms)}</span>
                            {badge ? (
                              <span className="tag" data-testid="content-type-badge">
                                {badge}
                              </span>
                            ) : null}
                          </div>
                        ) : badge ? (
                          <div className="msg-meta">
                            <span className="tag" data-testid="content-type-badge">
                              {badge}
                            </span>
                          </div>
                        ) : null}
                        {m.reply_to_urn ? (
                          <div className="quote-ref" data-testid="reply-quote">
                            <span className="quote-ref-text">{replied ? replied.text : m.reply_to_urn}</span>
                          </div>
                        ) : null}
                        {card ? (
                          <div className="bubble rich" data-testid="message-card">
                            <InteractiveCard card={card} />
                          </div>
                        ) : null}
                        {m.text.trim() !== "" || !card ? (
                          <div className="bubble" data-testid="message-text">
                            <SafeLinkifiedText text={m.text} />
                          </div>
                        ) : null}
                        {(m.attachments ?? []).length > 0 ? (
                          <MediaAttachments attachments={m.attachments ?? []} sourceId={m.source_id} />
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {chatOpen ? (
              <AgentChatDrawer
                conversationUrn={selectedConversation.urn}
                conversationTitle={selectedConversation.title}
                canWrite={canWrite}
                onUseAsDraft={(text) => {
                  const currentUrn = selectedConversation.urn;
                  if (currentUrn !== selectedUrn || !canWrite) return;
                  draftUrnRef.current = currentUrn;
                  setDraft(text);
                  setSendError(null);
                }}
                onClose={() => setChatOpen(false)}
                onToast={onToast}
              />
            ) : null}

            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              {!canWrite ? (
                <div className="readonly-banner" role="status" data-testid="readonly-banner">
                  {copy.readOnlyBanner}
                </div>
              ) : null}
              {sendError ? (
                <div className="wb-login-error" role="alert" data-testid="composer-error" style={{ maxWidth: 880, margin: "0 auto 8px" }}>
                  {sendError}
                </div>
              ) : null}
              <div className={`composer-box${!canWrite ? " locked" : ""}`}>
                <textarea
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={
                    canWrite
                      ? copy.workbenchComposerPlaceholderWritable
                      : copy.workbenchComposerPlaceholderReadOnly
                  }
                  disabled={!canWrite || sending}
                  aria-label={copy.workbenchComposerAria}
                  data-testid="composer-input"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                />
                <div className="composer-foot">
                  <span data-testid="composer-hint">
                    {canWrite
                      ? copy.workbenchComposerHintWritable
                      : copy.workbenchComposerHintReadOnly}
                  </span>
                  <button
                    type="submit"
                    className="send"
                    disabled={!canWrite || sending || draft.trim().length === 0}
                    data-testid="send-button"
                  >
                    {sending ? copy.workbenchProposing : copy.workbenchSubmit}
                  </button>
                </div>
              </div>
            </form>
          </>
        ) : (
          <div className="empty" style={{ margin: "auto", padding: 40 }}>
            {copy.workbenchSelectConversation}
            {convLoading ? <div style={{ marginTop: 8 }}>{copy.workbenchLoading}</div> : null}
          </div>
        )}
      </section>

      {/* ---------------- Right island: AI context companion ---------------- */}
      <div
        className={`side-island-shell right${rightCollapsed ? " collapsed" : ""}`}
        data-testid="context-island"
      >
        <aside className="context-island side-island-inner" aria-label={copy.workbenchContextTitle}>
          <div className="context-head">
            <h3>{copy.workbenchContextTitle}</h3>
            <div className="context-head-actions">
              {onOpenIntel ? (
                <button
                  type="button"
                  className="ctx-more-link"
                  onClick={() => onOpenIntel()}
                  title={copy.workbenchContextMoreTitle}
                  data-testid="context-open-intel"
                >
                  {copy.workbenchContextMore}
                </button>
              ) : null}
              {onToggleRight ? (
                <button
                  type="button"
                  className="collapse-icon-btn"
                  onClick={onToggleRight}
                  title={copy.workbenchCollapseSidebar}
                  aria-label={copy.workbenchCollapseSidebar}
                  data-testid="context-collapse"
                >
                  ⇥
                </button>
              ) : null}
            </div>
          </div>

          <div className="ctx-card">
            <div className="ctx-card-head">
              <div>
                <span className="ctx-card-title">{copy.workbenchContextLatestTopics}</span>
                <div className="ctx-period-sub num" data-testid="context-status-line">
                  {relatedMemories.length > 0 ? copy.workbenchContextTopicsHint : statusLine}
                </div>
              </div>
              <span className={`tag${relatedMemories.length > 0 ? " pinned" : ""}`}>
                {relatedMemories.length > 0 ? copy.workbenchContextAnalyzed : copy.workbenchContextWaiting}
              </span>
            </div>

            {relatedMemories.length === 0 ? (
              <p className="ctx-summary" style={{ color: "var(--ink-3)" }}>
                {copy.workbenchContextNoMemories}
              </p>
            ) : (
              <div className="ctx-topic-list">
                {relatedMemories.map((m) => {
                  const title = cleanMemoryTitle(m.title, m.kind || "话题摘要");
                  const body = cleanMemoryText(m.text);
                  return (
                    <details className="ctx-topic-fold" key={m.urn}>
                      <summary className="ctx-topic-fold-head">
                        <span className="ctx-topic-fold-left">
                          <span className="analysis-topic-chevron" aria-hidden="true">
                            ›
                          </span>
                          <span className="ctx-topic-name">{title}</span>
                        </span>
                        <span className="ctx-topic-meta">{relativeTime(m.timestamp_ms)}</span>
                      </summary>
                      <div className="ctx-topic-fold-body">
                        <p className="analysis-topic-summary">{body || m.text}</p>
                      </div>
                    </details>
                  );
                })}
              </div>
            )}

            {topicChips.length > 0 ? (
              <div className="ctx-tags-wrap" data-testid="context-topics">
                {topicChips.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className="ctx-tag-chip"
                    onClick={() => {
                      setAskPrompt(`请介绍本会话中的话题「${t}」。`);
                      setAskOpen(true);
                    }}
                  >
                    #{t}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="ctx-actions">
              <button
                type="button"
                className="workbench-action primary"
                disabled={!selectedConversation || analyzing}
                onClick={() => void analyzeCurrentConversation()}
                data-testid="ctx-run-analyze"
              >
                {analyzing ? copy.workbenchContextAnalyzing : copy.workbenchContextAnalyzeNow}
              </button>
            </div>
          </div>

          <div className="ctx-card" style={{ marginTop: "auto" }}>
            <span className="ctx-card-title">{copy.workbenchContextQuickCollab}</span>
            <div className="ctx-actions">
              <button
                type="button"
                className="workbench-action share-agent-btn"
                disabled={!selectedConversation}
                onClick={() => setChatOpen(true)}
                data-testid="ctx-share-agent"
              >
                {copy.workbenchContextShareAgent}
              </button>
              <button
                type="button"
                className="workbench-action"
                onClick={() => onOpenIntelBackfill?.(selectedConversation?.urn ?? null)}
                data-testid="ctx-backfill-btn"
              >
                {copy.workbenchContextBackfill}
              </button>
              <button
                type="button"
                className="workbench-action"
                onClick={() => setAskOpen((v) => !v)}
                aria-expanded={askOpen}
                data-testid="ask-agent-toggle"
              >
                {askOpen ? `${copy.workbenchContextAskAgent}（${copy.workbenchContextAskHide}）` : copy.workbenchContextAskAgent}
              </button>
            </div>

            {askOpen ? (
              <>
                <label className="settings-field">
                  {copy.workbenchContextAgent}
                  <select className="workbench-input" value={agent} onChange={(e) => setAgent(e.target.value)}>
                    <option value="llm-api">llm-api</option>
                    <option value="codex">codex</option>
                    <option value="claude">claude</option>
                    <option value="orca">orca</option>
                    <option value="dsh">dsh</option>
                  </select>
                </label>
                <textarea
                  className="workbench-input"
                  rows={2}
                  value={askPrompt}
                  onChange={(e) => setAskPrompt(e.target.value)}
                  placeholder={copy.workbenchContextAskPlaceholder}
                  aria-label={copy.workbenchContextAskPlaceholder}
                  data-testid="ask-agent-input"
                />
                <button
                  type="button"
                  className="workbench-action primary"
                  onClick={() => void askAgent()}
                  disabled={askBusy || askPrompt.trim().length === 0}
                  data-testid="ask-agent-submit"
                >
                  {askBusy ? copy.workbenchContextAskRunning : copy.workbenchContextAskRun}
                </button>
                {askError ? (
                  <div className="wb-agent-error" role="alert">
                    {askError}
                  </div>
                ) : null}
                {askReply ? (
                  <div className="wb-agent-reply" data-testid="ask-agent-reply">
                    {askReply}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </aside>
      </div>
    </section>
  );
}
