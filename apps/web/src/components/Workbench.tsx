/**
 * Unified 3-column Messages Workbench.
 *
 * ONE layout serves every source (`all` and every specific `source_id`) — there
 * is no per-platform "island panel". Read-only enforcement is driven purely by
 * the selected conversation's `capabilities.can_write` / `write_mode`:
 *
 *   canWrite = conv.capabilities.can_write === true && conv.capabilities.write_mode !== "none"
 *
 * When read-only, the composer is PHYSICALLY disabled: the textarea is
 * disabled, the send button is disabled, and no `actions/request` can be
 * issued (the handler refuses before any network call).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, ApiError } from "../api/client";
import { copy, dayLabel, hhmm, relativeTime, sourceLabel, sourceShortLabel } from "../lib/copy";
import { initialOf } from "../lib/security";
import { sourceTone } from "../lib/sourceTone";
import type { ApprovalRecord, ContextItem, Conversation, Message } from "../api/types";
import { LockIcon, PinIcon, SendIcon, SparkIcon } from "./Icons";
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
  if (mode === "confirm") return copy.workbenchContextWritable;
  if (mode === "whitelist") return copy.workbenchContextWritable;
  return copy.workbenchContextWritable;
}

/** One-line legacy status strip: `群聊 · 可写需审批` / `私聊 · 只读频道`. */
export function conversationStatusLine(conv: Conversation): string {
  const kind = conv.kind === "dm" ? copy.workbenchContextDm : copy.workbenchContextGroup;
  return `${kind} · ${writeModeLabel(conv)}`;
}

/** Only show a localized type badge for genuinely non-text message content; never raw English. */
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

/** True for `content_type === "system"` timeline notices (centered subtle pill, no bubble). */
export function isSystemMessage(m: Pick<Message, "content_type">): boolean {
  return (m.content_type ?? "").toLowerCase() === "system";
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
  // The conversation URN the composer draft currently belongs to. A draft is
  // only ever applied while the workbench is still on that conversation.
  const draftUrnRef = useRef<string | null>(null);

  const [memories, setMemories] = useState<ContextItem[]>([]);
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

  // Keep the selected conversation valid when the channel filter changes.
  const selectedConversation = useMemo(
    () => conversations.find((c) => c.urn === selectedUrn) ?? null,
    [conversations, selectedUrn],
  );
  useEffect(() => {
    if (convLoading) return;
    if (selectedUrn && !selectedConversation) {
      // The selection is not in the current filtered roster — pick the first
      // visible conversation (or clear it) so the layout never points at a
      // conversation from another channel.
      onSelectConversation(conversations[0]?.urn ?? null);
    } else if (!selectedUrn && conversations.length > 0) {
      // Nothing selected: auto-select the first visible conversation so the
      // unified 3-column layout is always populated.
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
        // Only update pagination pointers on initial load or explicit "Load older"
        // fetches; live refreshTick merges of the newest page must not clobber older cursors.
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
    // Cross-conversation isolation: a draft (e.g. one copied from Agent Chat)
    // must never leak from the previous conversation into the next one.
    draftUrnRef.current = null;
    setDraft("");
    if (selectedUrn) void loadMessages(selectedUrn, selectedSourceId, false);
  }, [selectedUrn, selectedSourceId, loadMessages]);

  useEffect(() => {
    if (selectedUrn && refreshTick > 0) {
      // A live event arrived — refresh the visible thread without losing the
      // loaded "older" pages: fetch the latest page and merge chronologically.
      void loadMessages(selectedUrn, selectedSourceId, true);
    }
  }, [refreshTick, selectedUrn, selectedSourceId, loadMessages]);

  // Scroll to bottom when the conversation changes or new messages arrive.
  useEffect(() => {
    const el = transcriptRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selectedUrn, messages.length]);

  // ---- Load memories for the right island ---------------------------------
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const page = await api.memories({ limit: 30 });
        if (!cancelled) setMemories(page.items);
      } catch {
        if (!cancelled) setMemories([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshTick]);

  const canWrite = isConversationWritable(selectedConversation);

  const topicChips = useMemo(() => {
    const set = new Set<string>();
    for (const m of memories) {
      for (const t of m.tags ?? []) if (t.trim()) set.add(t.trim());
    }
    for (const c of conversations) {
      const native = c.ext?.native as Record<string, unknown> | undefined;
      const rawTags = Array.isArray(native?.tags) ? native?.tags : [];
      for (const tag of rawTags) {
        if (typeof tag === "string" && tag.trim()) set.add(tag.trim());
      }
    }
    return [...set].slice(0, 12);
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
    return (relevant.length > 0 ? relevant : memories).slice(0, 6);
  }, [memories, selectedConversation]);

  // ---- Send proposal (capability-aware) -----------------------------------
  const submit = async () => {
    if (!selectedConversation) return;
    // Hard client-side lock: never issue actions/request for a read-only source.
    if (!canWrite) {
      setSendError(copy.workbenchReadOnlyError);
      return;
    }
    const text = draft.trim();
    if (!text || sending) return;
    // Refuse a draft that was produced for a different conversation.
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
            // Fail closed: NEVER synthesize a downgraded medium/http approval
            // record, which could bypass high-risk or GUI confirmation guards.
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

  // Group messages by compact divider (first message per day).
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

  return (
    <div className={`wb-workspace${zen ? " zen-mode" : ""}`} data-testid="workbench">
      {/* ---------------- Left island: conversation roster ---------------- */}
      <aside
        className={`wb-side-shell left${leftCollapsed ? " collapsed" : ""}`}
        aria-label={copy.channelRosterAria}
        data-testid="roster-island"
      >
        <div className="wb-side-inner">
          <div className="wb-island wb-roster">
            <div className="wb-roster-head">
              <div className="wb-roster-title-row">
                <h1>{copy.workbenchMessagesTitle}</h1>
                {onToggleLeft ? (
                  <button
                    type="button"
                    className="wb-icon-btn wb-collapse-btn"
                    onClick={onToggleLeft}
                    title={copy.channelCollapseRoster}
                    aria-label={copy.channelCollapseRoster}
                    data-testid="roster-collapse"
                  >
                    ⇤
                  </button>
                ) : null}
              </div>
              <div className="wb-filter-line" role="group" aria-label={copy.channelKindFilterAria}>
                {(
                  [
                    { key: "all" as KindFilter, label: copy.channelAll, count: conversations.length },
                    { key: "dm" as KindFilter, label: copy.channelDm },
                    { key: "group" as KindFilter, label: copy.channelGroup },
                    { key: "unread" as KindFilter, label: copy.channelUnread },
                  ]
                ).map((k) => (
                  <button
                    key={k.key}
                    type="button"
                    className="wb-chip"
                    aria-pressed={kindFilter === k.key}
                    onClick={() => setKindFilter(k.key)}
                    data-testid={`kind-filter-${k.key}`}
                  >
                    {k.label}
                    {"count" in k && k.count !== undefined ? <span className="wb-chip-count num">{k.count}</span> : null}
                  </button>
                ))}
              </div>
              <div className="wb-searchbox">
                <input
                  type="search"
                  placeholder={channel !== "all" ? `${copy.workbenchSearchPlaceholder.replace("…", "")}（${sourceLabel(channel)}）…` : copy.workbenchSearchPlaceholder}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label={copy.workbenchSearchAria}
                  data-testid="conversation-search"
                />
              </div>
            </div>

            <div className="wb-chat-list" role="listbox" aria-label={copy.channelRosterAria}>
              {convError ? <div className="wb-empty">{convError}</div> : null}
              {!convError && !convLoading && conversations.length === 0 ? (
                <div className="wb-empty">
                  {channel !== "all" ? `${sourceLabel(channel)} ${copy.workbenchNoConversations}` : copy.workbenchNoConversations}
                </div>
              ) : null}
              {conversations.map((conv) => {
                const writable = isConversationWritable(conv);
                const active = conv.urn === selectedUrn;
                const tone = sourceTone(conv.source_id);
                return (
                  <button
                    key={conv.urn}
                    type="button"
                    role="option"
                    aria-selected={active}
                    aria-current={active}
                    className={`wb-chat-item${conv.unread_count > 0 ? " unread" : ""}`}
                    onClick={() => onSelectConversation(conv.urn)}
                    data-testid={`conversation-${conv.urn}`}
                    data-source={conv.source_id}
                  >
                    <span className={`wb-avatar ${avatarTone(conv.urn)}`} aria-hidden="true">
                      {initialOf(conv.title)}
                    </span>
                    <span className="wb-chat-row-body">
                      <span className="wb-chat-top">
                        <span className="wb-chat-title">{conv.title}</span>
                        {conv.pinned ? (
                          <span className="wb-tag pinned" title={copy.workbenchPinned}>
                            <PinIcon size={10} />
                          </span>
                        ) : null}
                        <span className="wb-chat-time">{hhmm(conv.updated_at_ms)}</span>
                      </span>
                      <span className="wb-chat-sub">
                        <span className="wb-chat-preview">{conv.last_message_preview ?? conv.native_id}</span>
                        {conv.unread_count > 0 ? (
                          <span className="wb-count-badge" data-testid="unread-badge">
                            {conv.unread_count > 99 ? "99+" : conv.unread_count}
                          </span>
                        ) : null}
                      </span>
                      {channel === "all" || !writable ? (
                        <span className="wb-chat-meta">
                          {channel === "all" ? (
                            <span className="wb-source-inline" title={sourceLabel(conv.source_id)}>
                              <span className="wb-source-dot" style={{ background: tone.dot }} aria-hidden="true" />
                              <span className="wb-source-inline-label">{sourceShortLabel(conv.source_id)}</span>
                            </span>
                          ) : null}
                          {!writable ? (
                            <span className="wb-tag warn wb-inline-tag" title={copy.readOnlyBanner} data-testid="readonly-badge">
                              <LockIcon size={10} /> {copy.workbenchReadOnlyTag}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="wb-roster-foot">
              <span className="wb-roster-guard">
                <span className="wb-roster-guard-dot" aria-hidden="true" />
                {convLoading ? copy.rosterGuardSync : copy.rosterGuard}
              </span>
              <button
                type="button"
                className="wb-roster-runtime"
                onClick={() => onOpenControl?.()}
                title={copy.ccTitle}
                data-testid="roster-runtime"
              >
                {copy.rosterRuntime}
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* ---------------- Center island: thread + composer ---------------- */}
      <section className="wb-island wb-thread" aria-label={copy.workbenchMessagesTitle} data-testid="thread-island">
        {selectedConversation ? (
          <>
            <header className="wb-thread-head">
              {leftCollapsed && onToggleLeft ? (
                <button
                  type="button"
                  className="wb-reveal-btn left"
                  onClick={onToggleLeft}
                  title={copy.channelExpandRoster}
                  data-testid="roster-reveal"
                >
                  {copy.workbenchRevealLeft}
                </button>
              ) : null}
              <span className={`wb-avatar ${avatarTone(selectedConversation.urn)}`} aria-hidden="true">
                {initialOf(selectedConversation.title)}
              </span>
              <div className="wb-thread-title">
                <h2 data-testid="thread-title">{selectedConversation.title}</h2>
                <p className="wb-thread-meta">
                  <span className={`wb-status ${canWrite ? "writable" : "readonly"}`}>
                    {canWrite ? copy.workbenchContextWritable : copy.workbenchContextReadOnly}
                  </span>
                  <span>{subtitle}</span>
                </p>
              </div>
              <div className="wb-thread-actions">
                <button
                  type="button"
                  className={`wb-btn sm${chatOpen ? " primary" : ""}`}
                  onClick={() => setChatOpen((v) => !v)}
                  aria-expanded={chatOpen}
                  title={copy.workbenchAgentChatOpenTitle}
                  data-testid="agent-chat-toggle"
                >
                  {copy.workbenchAgentChat}
                </button>
                <button
                  type="button"
                  className="wb-btn sm"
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
                    className={`wb-btn sm wb-rail-toggle${rightCollapsed ? "" : " active"}`}
                    onClick={onToggleRight}
                    title={rightCollapsed ? copy.workbenchToggleSidebar : copy.workbenchCollapseSidebar}
                    aria-label={rightCollapsed ? copy.workbenchToggleSidebar : copy.workbenchCollapseSidebar}
                    aria-pressed={!rightCollapsed}
                    data-testid="rail-toggle"
                  >
                    ✦ AI 脉络
                  </button>
                ) : null}
              </div>
            </header>

            <div className="wb-transcript" ref={transcriptRef} data-testid="message-timeline">
              <div className="wb-transcript-inner">
                {hasMore ? (
                  <div className="wb-load-more">
                    <button
                      type="button"
                      className="wb-btn sm"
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
                {msgError ? <div className="wb-empty">{msgError}</div> : null}
                {!msgError && !msgLoading && messages.length === 0 ? (
                  <div className="wb-empty">{copy.workbenchNoMessages}</div>
                ) : null}
                {renderedMessages.map((item, idx) => {
                  if (item.type === "divider") {
                    return (
                      <div className="wb-divider" key={`d-${idx}`}>
                        {item.label}
                      </div>
                    );
                  }
                  const m = item.m;
                  if (isSystemMessage(m)) {
                    return (
                      <div className="wb-msg system" key={m.urn} data-testid="system-message" data-message-urn={m.urn}>
                        <span className="wb-system-pill">
                          <SafeLinkifiedText text={m.text} linkify={false} />
                        </span>
                      </div>
                    );
                  }
                  const replied = m.reply_to_urn
                    ? messages.find((x) => x.urn === m.reply_to_urn)
                    : undefined;
                  const card = cardFromExt(m.ext);
                  const badge = contentBadgeLabel(m.content_type);
                  return (
                    <div
                      key={m.urn}
                      className={`wb-msg${m.is_mine ? " mine" : ""}${item.showAvatar ? "" : " follow"}`}
                      data-testid="message"
                      data-message-urn={m.urn}
                    >
                      {!m.is_mine && item.showAvatar ? (
                        <span className={`wb-avatar sm ${avatarTone(m.sender.id)}`} aria-hidden="true">
                          {initialOf(m.sender.name)}
                        </span>
                      ) : null}
                      <div className="wb-msg-body">
                        <div className="wb-msg-meta">
                          {!m.is_mine ? <span className="who">{m.sender.name || copy.workbenchUnknownSender}</span> : null}
                          <span className="num">{hhmm(m.timestamp_ms)}</span>
                          {badge ? (
                            <span className="wb-tag" data-testid="content-type-badge">
                              {badge}
                            </span>
                          ) : null}
                        </div>
                        {m.reply_to_urn ? (
                          <div className="wb-quote-ref" data-testid="reply-quote">
                            ↪ {replied ? replied.text : m.reply_to_urn}
                          </div>
                        ) : null}
                        {card ? (
                          <div className="wb-bubble wb-bubble-card" data-testid="message-card">
                            <InteractiveCard card={card} />
                          </div>
                        ) : null}
                        {m.text.trim() !== "" || !card ? (
                          <div className="wb-bubble" data-testid="message-text">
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
                  // Cross-conversation guard: only accept a draft for the
                  // conversation that is currently selected and writable.
                  const currentUrn = selectedConversation.urn;
                  if (currentUrn !== selectedUrn || !canWrite) return;
                  // Copy into the composer draft only (never auto-submit).
                  draftUrnRef.current = currentUrn;
                  setDraft(text);
                  setSendError(null);
                }}
                onClose={() => setChatOpen(false)}
                onToast={onToast}
              />
            ) : null}

            <div className="wb-composer">
              {!canWrite ? (
                <div className="wb-readonly-banner" role="status" data-testid="readonly-banner">
                  {copy.readOnlyBanner}
                </div>
              ) : null}
              {sendError ? (
                <div className="wb-login-error" role="alert" data-testid="composer-error">
                  {sendError}
                </div>
              ) : null}
              <div className={`wb-composer-box${!canWrite ? " locked" : ""}`}>
                <textarea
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
                <div className="wb-composer-foot">
                  <span data-testid="composer-hint">
                    {canWrite
                      ? copy.workbenchComposerHintWritable
                      : copy.workbenchComposerHintReadOnly}
                  </span>
                  <button
                    type="button"
                    className="wb-send"
                    disabled={!canWrite || sending || draft.trim().length === 0}
                    onClick={() => void submit()}
                    data-testid="send-button"
                  >
                    <SendIcon size={13} /> {sending ? copy.workbenchProposing : copy.workbenchSubmit}
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="wb-empty" style={{ margin: "auto", padding: 40 }}>
            {copy.workbenchSelectConversation}
            {convLoading ? <div style={{ marginTop: 8 }}>{copy.workbenchLoading}</div> : null}
          </div>
        )}
      </section>

      {/* ---------------- Right island: AI context & intelligence ---------------- */}
      <aside
        className={`wb-side-shell right${rightCollapsed ? " collapsed" : ""}`}
        aria-label={copy.workbenchContextTitle}
        data-testid="context-island"
      >
        <div className="wb-side-inner">
          <div className="wb-island wb-context">
            <div className="wb-context-head">
              <h3>{copy.workbenchContextTitle}</h3>
              <div className="wb-context-head-actions">
                {onOpenIntel ? (
                  <button
                    type="button"
                    className="wb-link-btn"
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
                    className="wb-icon-btn wb-collapse-btn"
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

            {selectedConversation ? (
              <>
                <div className="wb-ctx-status-line" data-testid="context-status-line">
                  <span className="wb-source-dot" style={{ background: sourceTone(selectedConversation.source_id).dot }} aria-hidden="true" />
                  <span>{statusLine}</span>
                </div>
                {topicChips.length > 0 ? (
                  <div className="wb-topic-chips" data-testid="context-topics">
                    {topicChips.map((t) => (
                      <button
                        key={t}
                        type="button"
                        className="wb-topic-chip"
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
              </>
            ) : null}

            <div className="wb-card">
              <div className="wb-card-title">{copy.workbenchContextRelatedMemories}</div>
              {relatedMemories.length === 0 ? (
                <div className="wb-empty" style={{ padding: "8px 0" }}>
                  {copy.workbenchContextNoMemories}
                </div>
              ) : (
                relatedMemories.map((m) => (
                  <div className="wb-memory-item" key={m.urn}>
                    <strong>{m.title ?? m.kind}</strong>
                    <span className="wb-memory-preview">{m.text}</span>
                    <span className="wb-memory-time">{relativeTime(m.timestamp_ms)}</span>
                  </div>
                ))
              )}
            </div>

            <div className="wb-card">
              <div className="wb-card-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <SparkIcon /> {copy.workbenchContextAskAgent}
                <button
                  type="button"
                  className="wb-btn sm ghost"
                  style={{ marginLeft: "auto" }}
                  onClick={() => setAskOpen((v) => !v)}
                  aria-expanded={askOpen}
                  data-testid="ask-agent-toggle"
                >
                  {askOpen ? copy.workbenchContextAskHide : copy.workbenchContextAskOpen}
                </button>
              </div>
              {askOpen ? (
                <>
                  <div className="wb-form-row">
                    <label className="wb-field" style={{ flex: "1 1 100px" }}>
                      <span>{copy.workbenchContextAgent}</span>
                      <select className="wb-select" value={agent} onChange={(e) => setAgent(e.target.value)}>
                        <option value="llm-api">llm-api</option>
                        <option value="codex">codex</option>
                        <option value="claude">claude</option>
                        <option value="orca">orca</option>
                        <option value="dsh">dsh</option>
                      </select>
                    </label>
                  </div>
                  <textarea
                    className="wb-textarea"
                    value={askPrompt}
                    onChange={(e) => setAskPrompt(e.target.value)}
                    placeholder={copy.workbenchContextAskPlaceholder}
                    aria-label={copy.workbenchContextAskPlaceholder}
                    data-testid="ask-agent-input"
                  />
                  <button
                    type="button"
                    className="wb-btn primary"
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
          </div>
        </div>
      </aside>
    </div>
  );
}
