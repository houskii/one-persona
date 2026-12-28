/**
 * Authenticated application shell — 1:1 faithful restoration of the legacy
 * `web/index.html` + `web/styles/dashboard.css` Liquid Glass shell:
 *
 *  - `.topbar` 3-column grid:
 *    - `.top-left`: `.brand-switcher` + `.channel-popover` (飞/微/全 badges) +
 *      3-space segmented `.tabs` (`消息空间` / `情报中心` / `分身引擎`) with
 *      animated `.space-indicator` pill and corner `.space-unread-badge`.
 *    - Center `.island-anchor`: `.dynamic-island` black pill that opens the
 *      centered `.runtime` System Health Hub glass sheet on click.
 *    - `.top-right`: `指令 ⌘K`, `☀ 浅色` / `☾ 深色`, `偏好` (`.chrome-btn`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { api } from "../api/client";
import { StreamClient, type StreamStatus } from "../api/stream";
import { channelGlyph, channelIconTone, copy, sourceLabel, sourceSubLabel } from "../lib/copy";
import type { ApprovalRecord, HealthResponse, SessionInfo, SourceInfo } from "../api/types";
import { ApprovalsView } from "./ApprovalsView";
import { CommandPalette, type CommandItem } from "./CommandPalette";
import { ControlCenterView } from "./ControlCenterView";
import { GraphView, type GraphSubView } from "./GraphView";
import type { BackfillFrameEvent } from "./AnalysisPanel";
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

export function AppShell({ onSignedOut, createStreamClient }: AppShellProps) {
  const [tab, setTab] = useState<SpaceTab>("messages");
  const [channel, setChannel] = useState("all");
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [selectedUrn, setSelectedUrn] = useState<string | null>(null);
  const [channelMenuOpen, setChannelMenuOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => readStoredTheme() ?? preferredTheme());

  const [readMs, setReadMs] = useState<number[]>([]);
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
  const [graphInitialSubView, setGraphInitialSubView] = useState<GraphSubView | null>(null);
  const [backfillFrames, setBackfillFrames] = useState<BackfillFrameEvent[]>([]);

  const streamRef = useRef<StreamClient | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabsNavRef = useRef<HTMLElement | null>(null);
  const tabBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [indicatorStyle, setIndicatorStyle] = useState<{ left: number; width: number; opacity: number }>({
    left: 4,
    width: 84,
    opacity: 0,
  });

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3200);
  }, []);

  // ---- Theme & channel aura on <html> + <body> ---------------------------
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.mode = theme;
    root.dataset.channel = channelKeyFor(channel);
    document.body.dataset.mode = theme;
    document.body.dataset.channel = channelKeyFor(channel);
    document.body.classList.toggle("runtime-open", healthOpen);
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
  }, [theme, channel, healthOpen]);

  // ---- Animated .space-indicator pill for the 3 primary space tabs -------
  const updateIndicator = useCallback(() => {
    const nav = tabsNavRef.current;
    const btn = tabBtnRefs.current[tab];
    if (!nav || !btn) {
      setIndicatorStyle((prev) => (prev.opacity === 0 ? prev : { ...prev, opacity: 0 }));
      return;
    }
    const left = btn.offsetLeft;
    const width = btn.offsetWidth;
    if (width > 0) {
      setIndicatorStyle({ left, width, opacity: 1 });
    }
  }, [tab]);

  useLayoutEffect(() => {
    updateIndicator();
    window.addEventListener("resize", updateIndicator);
    return () => window.removeEventListener("resize", updateIndicator);
  }, [updateIndicator, unreadTotal, approvals.length]);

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
      const start = performance.now();
      setHealth(await api.health());
      setReadMs(old => [...old.slice(-59), Math.round(performance.now() - start)]);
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
    const client = createStreamClient
      ? createStreamClient()
      : new StreamClient({ topics: ["context", "analysis", "agent", "approval", "health"] });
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
        bumpRefresh();
        void loadHealth();
        void loadSources();
        void loadApprovals();
        void loadUnread();
      },
      onUnauthorized: () => {
        showToast(copy.sessionExpiredToast);
      },
      onFrame: (frame) => {
        const topic = frame.topic;
        const payload = frame.payload ?? {};
        if (
          topic === "approval" ||
          payload.event_type === "approval.requested" ||
          payload.event_type === "approval.approved" ||
          payload.event_type === "approval.rejected"
        ) {
          void loadApprovals();
          bumpRefresh();
          if (payload.event_type === "approval.requested") showToast(copy.newApprovalToast);
        } else if (topic === "context") {
          bumpRefresh();
          void loadUnread();
        } else if (topic === "health") {
          void loadHealth();
        } else if (topic === "analysis") {
          const eventType = typeof payload.event_type === "string" ? payload.event_type : "";
          if (eventType.startsWith("backfill.")) {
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

  // ---- Keyboard: ⌘K / Ctrl+K palette, ⌘[ / ⌘] islands, Esc closes --------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "[") {
        e.preventDefault();
        setLeftCollapsed((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "]") {
        e.preventDefault();
        setRightCollapsed((v) => !v);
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
  const statusLabel = isConnected
    ? copy.connected
    : streamStatus === "reconnecting"
      ? copy.reconnecting
      : streamStatus === "connecting"
        ? copy.connecting
        : copy.closed;

  const signOut = async () => {
    streamRef.current?.stop();
    onSignedOut();
  };

  // The macOS permission prompt can outlive the plugin handshake. Refresh
  // the inbox once the read driver reports that its mirror has opened.
  const waitingForRead = sources.some(s => pluginDots.some(p => p.id === s.read_driver && p.status === "auth_required"));
  const wasWaiting = useRef(false);
  useEffect(() => {
    const recovered = wasWaiting.current && !waitingForRead;
    wasWaiting.current = waitingForRead;
    if (recovered) {
      bumpRefresh();
      void loadUnread();
    }
    if (!waitingForRead) return;
    const timer = window.setInterval(() => void loadHealth(), 10000);
    return () => window.clearInterval(timer);
  }, [waitingForRead, bumpRefresh, loadHealth, loadUnread]);

  const channelOptions = useMemo(() => {
    const ids = new Set<string>(sources.map((s) => s.source_id));
    const tone = (id: string, index: number) => channelIconTone(id, index);
    const glyph = (id: string, label: string) => channelGlyph(id) || Array.from(label.trim())[0] || "•";
    const sorted = [...ids].sort((a, b) => (a === "wechat" ? 1 : 0) - (b === "wechat" ? 1 : 0) || a.localeCompare(b));
    const opts: Array<{ id: string; label: string; sub: string; glyph: string; tone: string; tag: string; tagClass: string }> = [];
    for (const [index, id] of sorted.entries()) {
      const label = sourceLabel(id);
      const reader = sources.find(s => s.source_id === id)?.read_driver;
      const pending = pluginDots.some(p => p.id === reader && p.status === "auth_required");
      opts.push({
        id,
        label,
        sub: pending ? "数据源未就绪，请检查访问权限" : sourceSubLabel(id),
        glyph: glyph(id, label),
        tone: tone(id, index),
        tag: pending ? "等待授权" : copy.channelTagConnected,
        tagClass: pending ? "muted" : "pinned num",
      });
    }
    opts.push({
      id: "all",
      label: copy.allChannels,
      sub: `跨 IM 统一收件与智能洞察 · 已聚合 ${ids.size} 个数据源`,
      glyph: glyph("all", "全"),
      tone: tone("all", 0),
      tag: copy.channelTagAggregate,
      tagClass: "",
    });
    return opts;
  }, [sources, pluginDots]);

  const activeChannel = channelOptions.find((c) => c.id === channel) ?? channelOptions[channelOptions.length - 1]!;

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

  // Exact 3 legacy topbar space tabs: 消息空间 / 情报中心 / 分身引擎
  const primaryTabs: Array<{ id: SpaceTab; label: string; badge?: number }> = [
    { id: "messages", label: copy.tabMessages, ...(unreadTotal > 0 ? { badge: unreadTotal } : {}) },
    { id: "graph", label: copy.tabGraph },
    {
      id: "approvals",
      label: copy.tabApprovals,
      ...(pendingApprovals.length > 0 ? { badge: pendingApprovals.length } : {}),
    },
  ];

  return (
    <>
      <div className="aurora-bg" aria-hidden="true">
        <div className="aurora-orb o1" />
        <div className="aurora-orb o2" />
        <div className="aurora-orb o3" />
      </div>

      <div className="shell-root">
        <header className="topbar" role="banner">
          {/* ---- Left: brand switcher + 3-space segmented pill ---- */}
          <div className="top-left">
            <div className="channel-anchor">
              <button
                type="button"
                className="brand-switcher"
                aria-haspopup="menu"
                aria-expanded={channelMenuOpen}
                onClick={() => setChannelMenuOpen((v) => !v)}
                data-testid="channel-switcher"
                title={copy.channelSwitchTitle}
              >
                <span className="brand-mark" aria-hidden="true">
                  P
                </span>
                <span className="brand-stack">
                  <span className="brand-name">Persona</span>
                  <span className="brand-channel-tag">
                    <span className="ch-dot" />
                    {activeChannel.label} ▾
                  </span>
                </span>
              </button>
              <div
                className={`channel-popover${channelMenuOpen ? " open" : ""}`}
                role="menu"
                aria-label={copy.channelMenuTitle}
                data-testid={channelMenuOpen ? "channel-menu" : undefined}
              >
                <div className="channel-popover-title">{copy.channelMenuTitle}</div>
                {channelOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={channel === opt.id}
                    className={`ch-option${channel === opt.id ? " active" : ""}`}
                    onClick={() => {
                      setChannel(opt.id);
                      setSelectedUrn(null);
                      setChannelMenuOpen(false);
                    }}
                    data-testid={`channel-option-${opt.id}`}
                  >
                    <span className="ch-icon" style={{ background: opt.tone }} aria-hidden="true">
                      {opt.glyph}
                    </span>
                    <div style={{ minWidth: 0 }}>
                      <div className="ch-title">{opt.label}</div>
                      <div className="ch-sub">{opt.sub}</div>
                    </div>
                    <span className={`tag ${opt.tagClass}`}>{opt.tag}</span>
                  </button>
                ))}
              </div>
            </div>

            <nav className="tabs" ref={tabsNavRef} role="tablist" aria-label={copy.spacesAria}>
              <div
                className="space-indicator"
                aria-hidden="true"
                style={{
                  transform: `translateX(${Math.max(0, indicatorStyle.left - 4)}px)`,
                  width: `${indicatorStyle.width}px`,
                  opacity: indicatorStyle.opacity,
                }}
              />
              {primaryTabs.map((t) => (
                <button
                  key={t.id}
                  ref={(el) => {
                    tabBtnRefs.current[t.id] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  onClick={() => {
                    if (t.id === "graph") setGraphInitialSubView(null);
                    setTab(t.id);
                    setHealthOpen(false);
                  }}
                  data-testid={`tab-${t.id}`}
                >
                  <span>{t.label}</span>
                  {t.badge ? (
                    <span className="space-unread-badge">{t.badge > 299 ? "299+" : t.badge}</span>
                  ) : null}
                </button>
              ))}
            </nav>
          </div>

          {/* ---- Center: Dynamic Island ---- */}
          <div className="island-anchor">
            <div
              className="dynamic-island"
              role="button"
              tabIndex={0}
              onClick={() => setHealthOpen((v) => !v)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setHealthOpen((v) => !v);
                }
              }}
              aria-haspopup="dialog"
              aria-expanded={healthOpen}
              title={copy.systemHealthTitle}
              data-testid="dynamic-island"
            >
              <div className={`demo${isConnected ? " connected" : ""}`} data-testid="stream-status">
                <span>{statusLabel}</span>
              </div>
              <span className="island-sep" aria-hidden="true" />
              <div className="stats" aria-label="运行概览">
                {readMs.length > 0 && <span className="stat status-latency" title="最近 60 次健康检查的响应时间，95% 的请求在此时间内完成">
                  <span>响应 P95</span><b>{[...readMs].sort((a,b) => a-b)[Math.ceil(readMs.length*0.95)-1]} ms</b>
                </span>}
                <span className="stat" title={copy.islandSources}>
                  <span>{copy.islandSources}</span>
                  <b>{sourceCount}</b>
                </span>
                <span className="stat" title={copy.islandPlugins}>
                  <span>{copy.islandPlugins}</span>
                  <b>
                    {okPluginCount}/{pluginDots.length}
                  </b>
                  <span className="island-dots" aria-hidden="true">
                    {pluginDots.slice(0, 6).map((d) => (
                      <span key={d.id} className={`island-dot ${healthDotClass(d.status)}`} title={`${d.id}: ${d.status}`} />
                    ))}
                  </span>
                </span>
              </div>
              {pendingApprovals.length > 0 ? (
                <span className="tab-flag num" data-testid="pending-approval-badge" title={copy.islandPendingApprovals}>
                  {pendingApprovals.length}
                </span>
              ) : null}
              <span className="island-chevron" aria-hidden="true">
                ▾
              </span>
            </div>
          </div>

          {/* ---- Right: 指令 ⌘K · 浅色/深色 · 偏好 (exact legacy 3 buttons) ---- */}
          <div className="top-right">
            <button
              type="button"
              className="chrome-btn"
              onClick={() => setPaletteOpen(true)}
              title={copy.quickCommandsTitle}
              data-testid="palette-trigger"
            >
              <span>指令</span>
              <span className="kbd">⌘K</span>
            </button>
            <button
              type="button"
              className="chrome-btn"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              title={copy.themeToggle}
              aria-label={copy.themeToggle}
              data-testid="theme-toggle"
            >
              <span aria-hidden="true">{theme === "light" ? "☀" : "☾"}</span>
              <span>{theme === "light" ? "浅色" : "深色"}</span>
            </button>
            <button
              type="button"
              className={`chrome-btn${tab === "control" ? " active" : ""}`}
              aria-current={tab === "control" ? "page" : undefined}
              onClick={() => {
                setHealthOpen(false);
                setTab((cur) => (cur === "control" ? "messages" : "control"));
              }}
              title={copy.ccTitle}
              data-testid="tab-control"
            >
              {copy.tabControl}
            </button>
            <button
              type="button"
              className="chrome-btn"
              style={{ width: 38, padding: 0, justifyContent: "center" }}
              onClick={() => void signOut()}
              title={copy.signOut}
              aria-label={copy.signOut}
              data-testid="signout-button"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 2.5H3.5A1.5 1.5 0 0 0 2 4v8a1.5 1.5 0 0 0 1.5 1.5H6" />
                <path d="M10.5 11.5 14 8l-3.5-3.5" />
                <path d="M14 8H6" />
              </svg>
            </button>
          </div>
        </header>

        <main className="app">
          {tab === "messages" ? (
            <Workbench
              key={channel}
              connected={isConnected}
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
              onOpenControl={() => setHealthOpen(true)}
              onOpenIntel={() => {
                setGraphInitialSubView("memories");
                setTab("graph");
              }}
              onOpenIntelBackfill={() => {
                setGraphInitialSubView("analysis");
                setTab("graph");
              }}
              onToggleZen={() => {
                const zen = leftCollapsed && rightCollapsed;
                setLeftCollapsed(!zen);
                setRightCollapsed(!zen);
              }}
            />
          ) : null}

          {tab === "graph" ? (
            <GraphView
              key={channel}
              onToast={showToast}
              refreshTick={refreshTick}
              focusTopic={focusTopic}
              initialSubView={graphInitialSubView ?? "memories"}
              initialChatUrn={graphInitialSubView ? selectedUrn : null}
              channel={channel}
              onSelectNode={() => setFocusTopic(null)}
              onOpenConversation={(urn) => {
                setSelectedUrn(urn);
                setTab("messages");
              }}
              backfillFrames={backfillFrames}
            />
          ) : null}

          {tab === "approvals" ? (
            <ApprovalsView
              channelLabel={activeChannel.label}
              onToast={showToast}
              refreshTick={refreshTick}
              externalApproval={externalApproval}
              onClearExternalApproval={() => setExternalApproval(null)}
            />
          ) : null}

          {tab === "control" ? (
            <ControlCenterView onToast={showToast} refreshTick={refreshTick} onSignOut={() => void signOut()} />
          ) : null}
        </main>
      </div>

      {/* ---- Legacy Dynamic Island System Health Hub overlay (.runtime) ---- */}
      {healthOpen ? (
        <>
          <div className="overlay-scrim open" onClick={() => setHealthOpen(false)} />
          <section className="runtime" role="dialog" aria-label={copy.systemHealthAria} data-testid="health-popover">
            <div className="runtime-inner">
              <div className="runtime-head">
                <div>
                  <h1>系统健康中枢</h1>
                  <p>上下文网关与插件运行遥测</p>
                </div>
                <div className="runtime-head-right">
                  <button
                    type="button"
                    className="workbench-action"
                    onClick={() => {
                      setHealthOpen(false);
                      setTab("approvals");
                    }}
                  >
                    {copy.islandOpenApprovals}
                  </button>
                  <button
                    type="button"
                    className="workbench-action primary"
                    onClick={() => {
                      setHealthOpen(false);
                      setTab("control");
                    }}
                  >
                    插件与计划
                  </button>
                  <button
                    type="button"
                    className="workbench-action"
                    onClick={() => void signOut()}
                    data-testid="signout-button"
                  >
                    {copy.signOut}
                  </button>
                  <button type="button" className="close" onClick={() => setHealthOpen(false)} aria-label="关闭">
                    ×
                  </button>
                </div>
              </div>

              <div className="overview">
                <div className="metric">
                  <div className="metric-label">
                    <h3>{copy.islandStream}</h3>
                  </div>
                  <div className="figure">
                    <b data-testid="health-stream">{statusLabel}</b>
                  </div>
                </div>
                <div className="metric">
                  <div className="metric-label">
                    <h3>{copy.islandSources}</h3>
                  </div>
                  <div className="figure">
                    <b>{sourceCount}</b>
                    <span className="unit">个数据源</span>
                  </div>
                </div>
                <div className="metric">
                  <div className="metric-label">
                    <h3>{copy.islandPlugins}</h3>
                  </div>
                  <div className="figure">
                    <b>
                      {okPluginCount}/{pluginDots.length}
                    </b>
                    <span className="unit">健康</span>
                  </div>
                </div>
                <div className="metric">
                  <div className="metric-label">
                    <h3>{copy.islandPendingApprovals}</h3>
                  </div>
                  <div className="figure">
                    <b>{pendingApprovals.length}</b>
                    <span className="unit">待处理</span>
                  </div>
                </div>
              </div>

              <div className="block-title">
                插件运行状态
                {health?.last_seq !== undefined ? (
                  <span className="tag num" style={{ marginLeft: "auto" }}>
                    {copy.islandContextSeq}: {health.last_seq}
                  </span>
                ) : null}
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>插件 ID</th>
                      <th>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pluginDots.map((d) => (
                      <tr key={d.id}>
                        <td className="who-cell">
                          <span className={`island-dot ${healthDotClass(d.status)}`} />
                          {d.id}
                        </td>
                        <td className={healthDotClass(d.status) === "ok" ? "ok-cell" : ""}>{d.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </>
      ) : null}

      {paletteOpen ? <CommandPalette items={commands} onClose={() => setPaletteOpen(false)} /> : null}
      {toast ? (
        <div className="toast" role="status" data-testid="toast">
          {toast}
        </div>
      ) : null}
    </>
  );
}
