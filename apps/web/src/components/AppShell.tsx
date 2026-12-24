/**
 * Authenticated application shell:
 *  - Topbar: brand + channel selector (All Channels + every live source from
 *    `/api/v1/sources`), 4 core space tabs, Dynamic Island (stream state,
 *    sources, plugin health dots, pending approvals), ⌘K palette, theme
 *    toggle (localStorage + prefers-color-scheme default), sign-out.
 *  - Live multiplexed stream client (`/api/v1/stream`) drives the Dynamic
 *    Island, unread counts, approval badges and refresh ticks.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api/client";
import { StreamClient, type StreamStatus } from "../api/stream";
import { channelGlyph, channelIconTone, copy, sourceLabel, sourceSubLabel } from "../lib/copy";
import type { ApprovalRecord, HealthResponse, SessionInfo, SourceInfo } from "../api/types";
import { ApprovalsView } from "./ApprovalsView";
import { CommandPalette, type CommandItem } from "./CommandPalette";
import { ControlCenterView } from "./ControlCenterView";
import { GraphView } from "./GraphView";
import type { BackfillFrameEvent } from "./AnalysisPanel";
import {
  ApproveIcon,
  BrainIcon,
  ChatIcon,
  CommandIcon,
  MoonIcon,
  PlugIcon,
  ShieldIcon,
  SunIcon,
} from "./Icons";
import { Workbench } from "./Workbench";

export type SpaceTab = "messages" | "graph" | "approvals" | "control";

export interface AppShellProps {
  session: SessionInfo | null;
  onSignedOut: () => void;
  /** Injected for tests. */
  createStreamClient?: () => StreamClient | null;
}

const THEME_KEY = "onepersona.theme";

function readStoredTheme(): "light" | "dark" | null {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    /* storage unavailable */
  }
  return null;
}

function preferredTheme(): "light" | "dark" {
  try {
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
  } catch {
    /* ignore */
  }
  return "light";
}

function healthDotClass(status: string | undefined): string {
  if (status === "ok" || status === "running" || status === "healthy") return "ok";
  if (status === "error") return "error";
  if (status) return "warn";
  return "";
}

function channelKeyFor(sourceId: string): string {
  return sourceId === "all" ? "all" : sourceId === "wechat" ? "wechat" : sourceId;
}

export function AppShell({ session, onSignedOut, createStreamClient }: AppShellProps) {
  const [tab, setTab] = useState<SpaceTab>("messages");
  const [channel, setChannel] = useState("all");
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [selectedUrn, setSelectedUrn] = useState<string | null>(null);
  const [channelMenuOpen, setChannelMenuOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => readStoredTheme() ?? preferredTheme());

  const [streamStatus, setStreamStatus] = useState<StreamStatus>("connecting");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [externalApproval, setExternalApproval] = useState<ApprovalRecord | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [unreadTotal, setUnreadTotal] = useState(0);
  const [focusTopic, setFocusTopic] = useState<string | null>(null);
  const [backfillFrames, setBackfillFrames] = useState<BackfillFrameEvent[]>([]);

  const streamRef = useRef<StreamClient | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // ---- Theme: apply to <html> + <body>, persist to localStorage ----------
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.mode = theme;
    root.dataset.channel = channelKeyFor(channel);
    document.body.dataset.mode = theme;
    document.body.dataset.channel = channelKeyFor(channel);
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme, channel]);

  // ---- Initial data: sources, health, approvals, unread total ------------
  const loadSources = useCallback(async () => {
    try {
      const res = await api.sources();
      setSources(res.items ?? []);
    } catch {
      /* non-fatal */
    }
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      setHealth(await api.health());
    } catch {
      /* non-fatal */
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    try {
      const res = await api.approvals();
      setApprovals(res.items ?? []);
    } catch {
      /* non-fatal */
    }
  }, []);

  const loadUnread = useCallback(async () => {
    try {
      const page = await api.conversations({ limit: 200 });
      const total = page.items.reduce((sum, c) => sum + (c.unread_count || 0), 0);
      setUnreadTotal(total);
    } catch {
      /* non-fatal */
    }
  }, []);

  useEffect(() => {
    void loadSources();
    void loadHealth();
    void loadApprovals();
    void loadUnread();
  }, [loadSources, loadHealth, loadApprovals, loadUnread]);

  const bumpRefresh = useCallback(() => setRefreshTick((t) => t + 1), []);

  // ---- Live stream client -------------------------------------------------
  useEffect(() => {
    const client = createStreamClient ? createStreamClient() : new StreamClient({ topics: [...["context", "analysis", "agent", "approval", "health"]] });
    if (!client) return;
    streamRef.current = client;
    client.setHandlers({
      onStatus: (s) => setStreamStatus(s),
      onConnected: () => {
        void loadHealth();
        void loadSources();
        void loadApprovals();
        void loadUnread();
      },
      onDisconnected: () => {
        /* status already reflects reconnecting */
      },
      onResync: () => {
        // History was evicted — do a full refresh of everything on screen.
        bumpRefresh();
        void loadHealth();
        void loadSources();
        void loadApprovals();
        void loadUnread();
      },
      onUnauthorized: () => {
        // Session expired mid-stream: the next API call will 401; surface a toast.
        showToast(copy.sessionExpiredToast);
      },
      onFrame: (frame) => {
        const topic = frame.topic;
        const payload = frame.payload ?? {};
        if (topic === "approval" || payload.event_type === "approval.requested" || payload.event_type === "approval.approved" || payload.event_type === "approval.rejected") {
          void loadApprovals();
          bumpRefresh();
          if (payload.event_type === "approval.requested") showToast(copy.newApprovalToast);
        } else if (topic === "context") {
          // A new message/conversation event: refresh conversations + messages.
          bumpRefresh();
          void loadUnread();
        } else if (topic === "health") {
          void loadHealth();
        } else if (topic === "analysis") {
          const eventType = typeof payload.event_type === "string" ? payload.event_type : "";
          if (eventType.startsWith("backfill.")) {
            // Keep the last 50 backfill frames for the Historical Backfill panel.
            const data = (payload.data ?? {}) as Record<string, unknown>;
            setBackfillFrames((prev) => [...prev.slice(-49), { event_type: eventType, data } as BackfillFrameEvent]);
          }
          bumpRefresh();
        } else if (topic === "agent") {
          bumpRefresh();
        }
      },
    });
    client.start();
    return () => {
      client.stop();
      streamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Keyboard: ⌘K / Ctrl+K palette, Esc closes menus -------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
        setChannelMenuOpen(false);
        setHealthOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.state === "pending_approval" || a.state === "proposed"),
    [approvals],
  );

  const pluginDots = useMemo(() => {
    if (health?.plugin_items && health.plugin_items.length > 0) {
      return health.plugin_items.map((p) => ({ id: p.id, status: p.health?.status ?? (p.running ? "ok" : "starting") }));
    }
    return sources.map((s) => ({ id: s.source_id, status: s.write_enabled === false ? "unimplemented" : "ok" }));
  }, [health, sources]);

  const okPluginCount = pluginDots.filter((d) => healthDotClass(d.status) === "ok").length;
  const sourceCount = health?.sources ?? sources.length;

  const isConnected = streamStatus === "connected";
  const statusLabel = isConnected ? copy.connected : streamStatus === "reconnecting" ? copy.reconnecting : streamStatus === "connecting" ? copy.connecting : copy.closed;

  const signOut = async () => {
    streamRef.current?.stop();
    // Do NOT clear the in-memory CSRF token before AuthGate posts
    // `/api/v1/auth/web/logout`, otherwise the logout request loses
    // `X-CSRF-Token` and fails with 403 without revoking the server session.
    onSignedOut();
  };

  const channelOptions = useMemo(() => {
    const ids = new Set<string>(sources.map((s) => s.source_id));
    const tone = (id: string, index: number) => channelIconTone(id, index);
    const glyph = (id: string, label: string) => channelGlyph(id) || Array.from(label.trim())[0] || "•";
    const all: Array<{ id: string; label: string; sub: string; glyph: string; tone: string; tag: string; tagTone: string }> = [
      {
        id: "all",
        label: copy.allChannels,
        sub: `跨 IM 统一收件与智能洞察 · 已聚合 ${ids.size} 个数据源`,
        glyph: glyph("all", "全"),
        tone: tone("all", 0),
        tag: copy.channelTagAggregate,
        tagTone: "",
      },
    ];
    const sorted = [...ids].sort((a, b) => (a === "wechat" ? 1 : 0) - (b === "wechat" ? 1 : 0) || a.localeCompare(b));
    for (const [index, id] of sorted.entries()) {
      const label = sourceLabel(id);
      all.push({
        id,
        label,
        sub: sourceSubLabel(id),
        glyph: glyph(id, label),
        tone: tone(id, index),
        tag: copy.channelTagConnected,
        tagTone: "signal",
      });
    }
    return all;
  }, [sources]);

  const activeChannel = channelOptions.find((c) => c.id === channel) ?? channelOptions[0]!;
  // Keep the channel key in sync when the live source list no longer has the selected source.
  useEffect(() => {
    if (channel !== "all" && sources.length > 0 && !sources.some((s) => s.source_id === channel)) {
      setChannel("all");
      setSelectedUrn(null);
    }
  }, [channel, sources]);

  const commands: CommandItem[] = useMemo(() => {
    const base: CommandItem[] = [
      { id: "space-messages", label: copy.cmdGoMessages, hint: copy.cmdHintSpace, run: () => setTab("messages") },
      { id: "space-graph", label: copy.cmdGoGraph, hint: copy.cmdHintSpace, run: () => setTab("graph") },
      { id: "space-approvals", label: copy.cmdGoApprovals, hint: copy.cmdHintSpace, run: () => setTab("approvals") },
      { id: "space-control", label: copy.cmdGoControl, hint: copy.cmdHintSpace, run: () => setTab("control") },
      {
        id: "theme-toggle",
        label: theme === "light" ? copy.cmdThemeDark : copy.cmdThemeLight,
        hint: copy.cmdHintTheme,
        run: () => setTheme((t) => (t === "light" ? "dark" : "light")),
      },
      {
        id: "curator-flush",
        label: copy.cmdCuratorFlush,
        hint: copy.cmdHintAction,
        run: () => {
          void api
            .curatorFlush()
            .then(() => {
              showToast(copy.cmdCuratorFlushToast);
              bumpRefresh();
            })
            .catch((e) => showToast(e instanceof Error ? e.message : copy.cmdCuratorFlushFailed));
        },
      },
    ];
    for (const opt of channelOptions) {
      base.push({
        id: `channel-${opt.id}`,
        label: `${copy.cmdChannelPrefix}：${opt.label}`,
        hint: copy.cmdHintFilter,
        run: () => {
          setChannel(opt.id);
          setSelectedUrn(null);
        },
      });
    }
    return base;
  }, [theme, channelOptions, showToast, bumpRefresh]);

  const tabs: Array<{ id: SpaceTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: "messages", label: copy.tabMessages, icon: <ChatIcon size={14} />, ...(unreadTotal > 0 ? { badge: unreadTotal } : {}) },
    { id: "graph", label: copy.tabGraph, icon: <BrainIcon size={14} /> },
    {
      id: "approvals",
      label: copy.tabApprovals,
      icon: <ApproveIcon size={14} />,
      ...(pendingApprovals.length > 0 ? { badge: pendingApprovals.length } : {}),
    },
    { id: "control", label: copy.tabControl, icon: <PlugIcon size={14} /> },
  ];

  return (
    <>
      <div className="aurora-bg" aria-hidden="true">
        <div className="aurora-orb o1" />
        <div className="aurora-orb o2" />
        <div className="aurora-orb o3" />
      </div>

      <div className="shell-root">
        <header className="wb-topbar" role="banner">
          {/* ---- Left: brand + channel switcher + segmented space tabs ---- */}
          <div className="wb-top-left">
            <div className="wb-channel-anchor">
              <button
                type="button"
                className="wb-brand-switcher"
                aria-haspopup="menu"
                aria-expanded={channelMenuOpen}
                onClick={() => setChannelMenuOpen((v) => !v)}
                data-testid="channel-switcher"
                title={copy.channelSwitchTitle}
              >
                <span className="wb-brand-mark" aria-hidden="true">
                  P
                </span>
                <span className="wb-brand-stack">
                  <span className="wb-brand-name">Persona</span>
                  <span className="wb-brand-channel-tag">
                    <span className="wb-ch-dot" />
                    {activeChannel.label} ▾
                  </span>
                </span>
              </button>
              {channelMenuOpen ? (
                <div className="wb-channel-popover" role="menu" aria-label={copy.channelMenuTitle} data-testid="channel-menu">
                  <div className="wb-popover-title">{copy.channelMenuTitle}</div>
                  {channelOptions.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={channel === opt.id}
                      className={`wb-ch-option${channel === opt.id ? " active" : ""}`}
                      onClick={() => {
                        setChannel(opt.id);
                        setSelectedUrn(null);
                        setChannelMenuOpen(false);
                      }}
                      data-testid={`channel-option-${opt.id}`}
                    >
                      <span className="wb-ch-icon" style={{ background: opt.tone }} aria-hidden="true">
                        {opt.glyph}
                      </span>
                      <span className="wb-ch-copy">
                        <span className="wb-ch-title">{opt.label}</span>
                        <span className="wb-ch-sub">{opt.sub}</span>
                      </span>
                      <span className={`wb-tag wb-ch-tag ${opt.tagTone}`}>{opt.tag}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="wb-tabs" role="tablist" aria-label={copy.spacesAria}>
              <span
                className="wb-tabs-indicator"
                aria-hidden="true"
                style={{
                  transform: `translateX(${Math.max(0, tabs.findIndex((t) => t.id === tab)) * 100}%)`,
                  width: `${100 / tabs.length}%`,
                }}
              />
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  className="wb-tab"
                  onClick={() => setTab(t.id)}
                  data-testid={`tab-${t.id}`}
                >
                  {t.label}
                  {t.badge ? <span className={`wb-tab-badge${t.id === "approvals" ? " alert" : ""}`}>{t.badge > 99 ? "99+" : t.badge}</span> : null}
                </button>
              ))}
            </div>
          </div>

          {/* ---- Center: Dynamic Island ---- */}
          <div className="wb-island-anchor">
            <button
              type="button"
              className="wb-dynamic-island"
              onClick={() => setHealthOpen((v) => !v)}
              aria-haspopup="dialog"
              aria-expanded={healthOpen}
              title={copy.systemHealthTitle}
              data-testid="dynamic-island"
            >
              <span className={`wb-demo ${isConnected ? "connected" : streamStatus === "reconnecting" ? "reconnecting" : ""}`} data-testid="stream-status">
                {statusLabel}
              </span>
              <span className="wb-island-sep" />
              <span className="wb-island-stat" title={copy.islandSources}>
                {copy.islandSources} <b>{sourceCount}</b>
              </span>
              <span className="wb-island-sep" />
              <span className="wb-island-stat" title={copy.islandPlugins}>
                {copy.islandPlugins} <b>{okPluginCount}/{pluginDots.length}</b>
                <span className="wb-island-dots" aria-hidden="true">
                  {pluginDots.slice(0, 6).map((d) => (
                    <span key={d.id} className={`wb-island-dot ${healthDotClass(d.status)}`} title={`${d.id}: ${d.status}`} />
                  ))}
                </span>
              </span>
              {pendingApprovals.length > 0 ? (
                <>
                  <span className="wb-island-sep" />
                  <span className="wb-island-pending" data-testid="pending-approval-badge">
                    {pendingApprovals.length} {copy.islandPendingApprovals}
                  </span>
                </>
              ) : null}
              <span className="wb-island-chevron" aria-hidden="true">
                ▾
              </span>
            </button>

            {healthOpen ? (
              <div className="wb-health-popover" role="dialog" aria-label={copy.systemHealthAria} data-testid="health-popover">
                <h3>{copy.systemHealthTitle}</h3>
                <div className="wb-health-row">
                  <span>{copy.islandStream}</span>
                  <b data-testid="health-stream">{statusLabel}</b>
                </div>
                <div className="wb-health-row">
                  <span>{copy.islandSources}</span>
                  <b>{sourceCount}</b>
                </div>
                <div className="wb-health-row">
                  <span>{copy.islandPlugins}</span>
                  <b>
                    {okPluginCount}/{pluginDots.length}
                  </b>
                </div>
                <div className="wb-health-row">
                  <span>{copy.islandPendingApprovals}</span>
                  <b>{pendingApprovals.length}</b>
                </div>
                {health?.last_seq !== undefined ? (
                  <div className="wb-health-row">
                    <span>{copy.islandContextSeq}</span>
                    <b className="num">{health.last_seq}</b>
                  </div>
                ) : null}
                <div className="wb-health-plugins">
                  {pluginDots.map((d) => (
                    <div key={d.id} className="wb-health-plugin">
                      <span className={`wb-island-dot ${healthDotClass(d.status)}`} />
                      <span>{d.id}</span>
                      <span className="wb-tag" style={{ marginLeft: "auto" }}>
                        {d.status}
                      </span>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="wb-btn sm"
                  onClick={() => {
                    setHealthOpen(false);
                    setTab("approvals");
                  }}
                >
                  {copy.islandOpenApprovals}
                </button>
              </div>
            ) : null}
          </div>

          {/* ---- Right: ⌘K palette, theme toggle, compact sign-out ---- */}
          <div className="wb-top-right">
            <button
              type="button"
              className="wb-chrome-btn"
              onClick={() => setPaletteOpen(true)}
              title={copy.quickCommandsTitle}
              data-testid="palette-trigger"
            >
              <CommandIcon size={13} /> <span className="wb-kbd">⌘K</span>
            </button>
            <button
              type="button"
              className="wb-chrome-btn icon"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              title={copy.themeToggle}
              aria-label={copy.themeToggle}
              data-testid="theme-toggle"
            >
              {theme === "light" ? <MoonIcon size={14} /> : <SunIcon size={14} />}
            </button>
            <button
              type="button"
              className="wb-chrome-btn compact"
              onClick={() => void signOut()}
              title={copy.signOut}
              aria-label={copy.signOut}
              data-testid="signout-button"
            >
              <ShieldIcon size={13} />
              <span>{copy.signOut}</span>
            </button>
          </div>
        </header>

        <main className="wb-main">
          {tab === "messages" ? (
            <div className="wb-space-enter" style={{ height: "100%" }}>
              <Workbench
                channel={channel}
                sources={sources.map((s) => s.source_id)}
                selectedUrn={selectedUrn}
                onSelectConversation={setSelectedUrn}
                onApprovalRequired={(approval) => {
                  setExternalApproval(approval);
                  setTab("approvals");
                }}
                onToast={showToast}
                refreshTick={refreshTick}
                leftCollapsed={leftCollapsed}
                rightCollapsed={rightCollapsed}
                onToggleLeft={() => setLeftCollapsed((v) => !v)}
                onToggleRight={() => setRightCollapsed((v) => !v)}
                onOpenControl={() => setTab("control")}
                onOpenIntel={() => setTab("graph")}
                onToggleZen={() => {
                  const zen = leftCollapsed && rightCollapsed;
                  setLeftCollapsed(!zen);
                  setRightCollapsed(!zen);
                }}
              />
            </div>
          ) : null}
          {tab === "graph" ? (
            <div className="wb-space-enter" style={{ height: "100%" }}>
              <GraphView
                onToast={showToast}
                refreshTick={refreshTick}
                focusTopic={focusTopic}
                onSelectNode={() => setFocusTopic(null)}
                backfillFrames={backfillFrames}
              />
            </div>
          ) : null}
          {tab === "approvals" ? (
            <div className="wb-space-enter" style={{ height: "100%" }}>
              <ApprovalsView
                onToast={showToast}
                refreshTick={refreshTick}
                externalApproval={externalApproval}
                onClearExternalApproval={() => setExternalApproval(null)}
              />
            </div>
          ) : null}
          {tab === "control" ? (
            <div className="wb-space-enter" style={{ height: "100%" }}>
              <ControlCenterView onToast={showToast} refreshTick={refreshTick} />
            </div>
          ) : null}
        </main>
      </div>

      {paletteOpen ? <CommandPalette items={commands} onClose={() => setPaletteOpen(false)} /> : null}
      {toast ? (
        <div className="wb-toast" role="status" data-testid="toast">
          {toast}
        </div>
      ) : null}
    </>
  );
}
