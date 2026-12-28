/**
 * Agent Chat drawer (Phase 6C) — a PROPOSE-ONLY multi-turn chat grounded in the
 * active conversation.
 *
 *  - Lists the conversation's sessions, lets the user switch / start a new one
 *    or delete a session.
 *  - Sends multi-turn questions via `POST /api/v1/agent-chat/send`.
 *  - Renders the session's turns.
 *  - Every assistant reply offers a "Use as draft" button that copies the
 *    reply text into the composer textarea (never auto-submitting). When the
 *    conversation is read-only, the button is disabled and the draft is NOT
 *    applied (the composer stays physically locked).
 *
 * ZERO raw-HTML injection: all text is rendered as React text.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api/client";
import { copy } from "../lib/copy";
import type { AgentChatSession, AgentChatTurn } from "../api/types";

export interface AgentChatDrawerProps {
  anchor?: { urn: string; text: string; source_id: string };
  conversationUrn: string;
  conversationTitle: string;
  /** Whether the active conversation is writable; when false, "Use as draft" is disabled. */
  canWrite: boolean;
  /** Copy a reply into the composer draft (never submits). */
  onUseAsDraft: (text: string) => void;
  onClose: () => void;
  onToast?: (message: string) => void;
}

function hhmm(ms: number): string {
  const d = new Date(ms);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

export function AgentChatDrawer(props: AgentChatDrawerProps) {
  const { anchor, conversationUrn, conversationTitle, canWrite, onUseAsDraft, onClose, onToast } = props;
  const [sessions, setSessions] = useState<AgentChatSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [active, setActive] = useState<AgentChatSession | null>(null);
  const newSessionRef = useRef(false);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // ---- Cross-conversation isolation ----------------------------------------
  // A monotonic generation counter identifies the current `conversationUrn`.
  // Every async response (list / get / send / delete) captures the generation it
  // started under and is DISCARDED if the conversation changed while in flight.
  // A per-generation AbortController also aborts the previous conversation's
  // in-flight requests. On a conversation switch the active session and the
  // sessions list are cleared synchronously so stale turns can never bleed.
  const generationRef = useRef(0);
  const generationAbortRef = useRef<AbortController | null>(null);
  const loadedIdRef = useRef<string | null>(null);
  const conversationUrnRef = useRef(conversationUrn);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationAbortRef.current?.abort();
    };
  }, []);

  const isCurrent = useCallback(
    (gen: number) => mountedRef.current && gen === generationRef.current && conversationUrnRef.current === conversationUrn,
    [conversationUrn],
  );

  useEffect(() => {
    // Conversation changed (or first mount): invalidate everything from the
    // previous conversation, abort its in-flight requests, and clear the UI.
    generationRef.current += 1;
    conversationUrnRef.current = conversationUrn;
    generationAbortRef.current?.abort();
    generationAbortRef.current = new AbortController();
    loadedIdRef.current = null;
    newSessionRef.current = false;
    setSessions([]);
    setActiveId(null);
    setActive(null);
    setError(null);
    setLoading(false);
    setSending(false);
  }, [conversationUrn]);

  const loadSessions = useCallback(async (): Promise<void> => {
    const gen = generationRef.current;
    const signal = generationAbortRef.current?.signal;
    setLoading(true);
    try {
      const res = await api.agentChatSessions({ conversation_urn: conversationUrn, limit: 20 }, signal);
      if (!isCurrent(gen)) return;
      const items = (res.items ?? []).filter(s => s.conversation_urn === conversationUrn && s.anchor_urn === anchor?.urn);
      setSessions(items);
      // Only auto-select a session on the current conversation's initial load.
      setActiveId((prev) => {
        if (prev && items.some((s) => s.id === prev)) return prev;
        return prev === null && !newSessionRef.current ? (items[0]?.id ?? null) : prev;
      });
    } catch (err) {
      if (!isCurrent(gen)) return;
      if ((err as Error)?.name === "AbortError") return;
      setError(err instanceof Error ? err.message : copy.agentChatLoadFailed);
    } finally {
      if (isCurrent(gen)) setLoading(false);
    }
  }, [conversationUrn, anchor?.urn, isCurrent]);

  useEffect(() => {
    void loadSessions();
  }, [conversationUrn, loadSessions]);

  // Load the selected session's turns. While a send just completed we already
  // hold the freshest session in state, so only fetch when the id changes.
  useEffect(() => {
    if (!activeId) {
      setActive(null);
      loadedIdRef.current = null;
      return;
    }
    const gen = generationRef.current;
    const signal = generationAbortRef.current?.signal;
    let cancelled = false;
    void (async () => {
      try {
        const s = await api.agentChatSession(activeId, signal);
        if (cancelled || !isCurrent(gen)) return;
        if (loadedIdRef.current !== activeId && s.conversation_urn === conversationUrn && s.anchor_urn === anchor?.urn) {
          loadedIdRef.current = activeId;
          setActive(s);
        }
      } catch {
        if (cancelled || !isCurrent(gen)) return;
        if (loadedIdRef.current !== activeId) setActive(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, conversationUrn, isCurrent]);

  const startNew = () => {
    newSessionRef.current = true;
    loadedIdRef.current = null;
    setActiveId(null);
    setActive(null);
    setError(null);
  };

  const send = async () => {
    const text = message.trim();
    if (!text || sending) return;
    const gen = generationRef.current;
    const urn = conversationUrn;
    const sessionId = activeId;
    setSending(true);
    setError(null);
    try {
      const res = await api.agentChatSend({
        conversation_urn: urn,
        ...(anchor ? { anchor_urn: anchor.urn, source_id: anchor.source_id } : {}),
        message: text,
        ...(sessionId ? { session_id: sessionId } : {}),
      });
      // Stale response (conversation switched while in flight): discard it.
      if (!isCurrent(gen)) return;
      // Never adopt a session that belongs to another conversation.
      if (res.session.conversation_urn !== urn || res.session.anchor_urn !== anchor?.urn) {
        setSending(false);
        setError("回复话题不匹配，请重新选择消息。");
        return;
      }
      setActive(res.session);
      setActiveId(res.session.id);
      newSessionRef.current = false;
      loadedIdRef.current = res.session.id;
      setMessage("");
      setSending(false);
      // Refresh the session list so the new/updated session appears.
      await loadSessions();
      return;
    } catch (err) {
      if (!isCurrent(gen)) return;
      if ((err as Error)?.name === "AbortError") return;
      setError(err instanceof Error ? err.message : copy.agentChatSendFailed);
    }
    if (isCurrent(gen)) setSending(false);
  };

  const removeSession = async (id: string) => {
    const gen = generationRef.current;
    try {
      await api.deleteAgentChatSession(id, generationAbortRef.current?.signal);
      if (!isCurrent(gen)) return;
      if (activeId === id) {
        loadedIdRef.current = null;
        setActiveId(null);
        setActive(null);
      }
      await loadSessions();
    } catch (err) {
      if (!isCurrent(gen)) return;
      if ((err as Error)?.name === "AbortError") return;
      setError(err instanceof Error ? err.message : copy.agentChatDeleteFailed);
    }
  };

  // The active session MUST belong to the currently selected conversation;
  // otherwise its turns are stale/foreign and must never be rendered or used
  // as a draft for the wrong conversation.
  const sessionMatchesConversation = active !== null && active.conversation_urn === conversationUrn && active.anchor_urn === anchor?.urn;
  const canUseDraft = canWrite && sessionMatchesConversation;

  const useDraft = (turn: AgentChatTurn) => {
    if (!canWrite) {
      onToast?.(copy.agentChatDraftReadOnly);
      return;
    }
    if (!sessionMatchesConversation) {
      onToast?.(copy.agentChatDraftForeign);
      return;
    }
    onUseAsDraft(turn.content);
    onToast?.(copy.agentChatDraftApplied);
  };

  const turns: AgentChatTurn[] = sessionMatchesConversation ? active.turns : [];

  return (
    <div className="wb-agentchat-drawer" data-testid="agent-chat-drawer" role="dialog" aria-label={copy.agentChatAria}>
      <div className="wb-agentchat-head">
        <div>
          <h3>{copy.agentChatTitle}</h3>
          <div className="wb-agentchat-sub" data-testid="agent-chat-conversation">
            {conversationTitle}{anchor && " · 当前话题 · " + anchor.text.slice(0, 48)}
          </div>
        </div>
        <button type="button" className="wb-icon-btn" onClick={onClose} aria-label={copy.agentChatCloseAria} data-testid="agent-chat-close">
          ×
        </button>
      </div>

      <div className="wb-agentchat-sessions" data-testid="agent-chat-sessions">
        <div className="wb-agentchat-sessions-head">
          <span>{copy.agentChatSessions}</span>
          <button type="button" className="wb-btn sm ghost" onClick={startNew} data-testid="agent-chat-new">
            {copy.agentChatNew}
          </button>
        </div>
        {loading && sessions.length === 0 ? <div className="wb-empty">{copy.workbenchLoading}</div> : null}
        {!loading && sessions.length === 0 ? <div className="wb-empty">{copy.agentChatNoSessions}</div> : null}
        {sessions.map((s) => (
          <div key={s.id} className={`wb-agentchat-session${s.id === activeId ? " active" : ""}`}>
            <button
              type="button"
              className="wb-agentchat-session-btn"
              onClick={() => {
                loadedIdRef.current = null;
                newSessionRef.current = false;
                setActiveId(s.id);
              }}
              data-testid={`agent-chat-session-${s.id}`}
            >
              <span className="wb-agentchat-session-title">{s.title || copy.agentChatUntitled}</span>
              <span className="wb-agentchat-session-meta">
                {hhmm(s.updated_at_ms)} · {s.turns.length} {copy.agentChatTurns}
              </span>
            </button>
            <button
              type="button"
              className="wb-icon-btn"
              onClick={() => void removeSession(s.id)}
              aria-label={copy.agentChatDeleteAria}
              title={copy.agentChatDeleteTitle}
              data-testid={`agent-chat-delete-${s.id}`}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {error ? (
        <div className="wb-login-error" role="alert" data-testid="agent-chat-error">
          {error}
        </div>
      ) : null}

      <div className="wb-agentchat-turns" data-testid="agent-chat-turns">
        {turns.length === 0 ? (
          <div className="wb-empty">{copy.agentChatNoTurns}</div>
        ) : (
          turns.map((t, idx) => (
            <div key={`${t.created_at_ms}-${idx}`} className={`wb-agentchat-turn ${t.role}`} data-testid={`agent-chat-turn-${t.role}`}>
              <div className="wb-agentchat-turn-meta">
                <span>{t.role === "user" ? copy.agentChatUser : copy.agentChatAssistant}</span>
                {t.method === "deterministic" ? <span className="wb-tag muted">本地提取 · 未调用模型</span> : t.role === "assistant" && t.harness ? <span className="wb-tag muted">{t.harness}</span> : null}
              </div>
              <div className="wb-agentchat-turn-text">{t.content}</div>
              {t.role === "assistant" ? (
                <button
                  type="button"
                  className="wb-btn sm"
                  onClick={() => useDraft(t)}
                  disabled={!canUseDraft}
                  title={
                    !canWrite
                      ? copy.agentChatUseDraftReadOnlyTitle
                      : !sessionMatchesConversation
                        ? copy.agentChatUseDraftForeignTitle
                        : copy.agentChatUseDraftTitle
                  }
                  data-testid={`agent-chat-use-draft-${idx}`}
                >
                  {copy.agentChatUseDraft}
                </button>
              ) : null}
            </div>
          ))
        )}
      </div>

      <div className="wb-agentchat-composer">
        <textarea
          className="wb-textarea"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={copy.agentChatInputPlaceholder}
          aria-label={copy.agentChatInputAria}
          data-testid="agent-chat-input"
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button
          type="button"
          className="wb-btn primary"
          onClick={() => void send()}
          disabled={sending || message.trim().length === 0}
          data-testid="agent-chat-send"
        >
          {sending ? copy.agentChatSending : copy.agentChatSend}
        </button>
      </div>
    </div>
  );
}
