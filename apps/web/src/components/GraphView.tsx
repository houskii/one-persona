/**
 * Intelligence Center (`情报中心`) — 1:1 faithful restoration of legacy
 * `web/index.html#analysis-view` + `web/styles/dashboard.css`:
 *
 *  - `.analysis-top-island`: single sleek horizontal bar with title + stats +
 *    `.analysis-segments` (`话题纪要` / `聚类关系图` / `历史补分析`) +
 *    `刷新` / `立即整理` actions.
 *  - `.analysis-layout` (`300px minmax(0, 1fr)`):
 *    - Left `aside.analysis-sidebar`: `按会话聚合`, search input, 2×2
 *      `#analysis-filters` chips (`全部` / `摘要` / `决策` / `待办`), and
 *      scrollable `ul.analysis-chat-list` with circular avatars + `群`/`私`
 *      corner badges.
 *    - Right `section.analysis-workspace`: `.analysis-workspace-head` +
 *      mutually exclusive sub-view (`话题纪要` / `聚类关系图` / `历史补分析`).
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, hhmm, relativeTime, sourceShortLabel } from "../lib/copy";
import { initialOf } from "../lib/security";
import type { ContextItem, Conversation, GraphNode, TopicGraph } from "../api/types";
import { AnalysisPanel, type BackfillFrameEvent } from "./AnalysisPanel";
import { SafeLinkifiedText } from "./SafeText";
import { TopicGraphView } from "./TopicGraph";
import { belongsToChat, cleanMemoryText, cleanMemoryTitle } from "./Workbench";

export interface GraphViewProps {
  onToast: (message: string) => void;
  refreshTick: number;
  onSelectNode?: (node: GraphNode | null) => void;
  focusTopic?: string | null;
  /** Optional sub-view requested by a jump link (e.g. from right context island). */
  initialSubView?: GraphSubView;
  initialChatUrn?: string | null;
  channel?: string;
  /** Jump back to Messages space with the given conversation selected. */
  onOpenConversation?: (urn: string) => void;
  /** Live `backfill.*` frames forwarded from the stream client (Phase 6B). */
  backfillFrames?: BackfillFrameEvent[];
}

type MemoryKind = "all" | "summary" | "decision" | "todo";
export type GraphSubView = "graph" | "memories" | "analysis";

const AVATAR_TONES = ["ocean", "violet", "sand", "rose", ""];
const TOPIC_COLORS = ["#2563eb", "#ea580c", "#16a34a", "#db2777", "#7c3aed", "#0891b2"];

function avatarTone(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_TONES[h % AVATAR_TONES.length] ?? "";
}

function memoryKind(item: ContextItem): MemoryKind {
  const k = String(item.ext?.curator?.digest_kind ?? item.tags?.find(t => t.startsWith("kind:"))?.slice(5) ?? item.kind).toLowerCase();
  if (k.includes("decision")) return "decision";
  if (k.includes("todo")) return "todo";
  if (k.includes("summary")) return "summary";
  return "all";
}

function memoryKindLabel(item: ContextItem): string {
  const k = memoryKind(item);
  if (k === "decision") return copy.graphMemoryTypeDecision;
  if (k === "todo") return copy.graphMemoryTypeTodo;
  if (k === "summary") return copy.graphMemoryTypeSummary;
  return copy.graphMemoryKindAll;
}

function memoryDate(item: ContextItem & { day?: string }) {
  return item.day || isoDay(new Date(item.timestamp_ms));
}

function isoDay(date: Date, offset = 0) {
  date.setDate(date.getDate() + offset);
  return date.toLocaleDateString("sv-SE");
}

export function GraphView({
  onToast,
  refreshTick,
  onSelectNode,
  focusTopic,
  initialSubView,
  initialChatUrn,
  channel = "all",
  onOpenConversation,
  backfillFrames,
}: GraphViewProps) {
  const [subView, setSubView] = useState<GraphSubView>(initialSubView ?? "graph");
  const [fullGraph, setGraph] = useState<TopicGraph>({ nodes: [], edges: [], updatedAtMs: 0 });
  const graph = useMemo(() => {
    if (channel === "all") return fullGraph;
    const nodes = fullGraph.nodes.filter(n => n.sourceId === channel || n.sourceIds?.includes(channel));
    const ids = new Set(nodes.map(n => n.id));
    const edges = fullGraph.edges.filter(e => ids.has(e.from) && ids.has(e.to) && e.sourceIds?.includes(channel));
    return { ...fullGraph, nodes, edges };
  }, [channel, fullGraph]);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedChatUrn, setSelectedChatUrn] = useState<string>(initialChatUrn ?? "__all__");

  const [memories, setMemories] = useState<Array<ContextItem & { day?: string }>>([]);
  const [memLoading, setMemLoading] = useState(false);
  const [memError, setMemError] = useState<string | null>(null);
  const [day, setDay] = useState(initialSubView === "memories" && !initialChatUrn ? isoDay(new Date()) : "");
  const today = isoDay(new Date());
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<MemoryKind>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [topicLimit, setTopicLimit] = useState<number>(20);
  const [flushing, setFlushing] = useState(false);

  useEffect(() => {
    if (initialSubView) setSubView(initialSubView);
  }, [initialSubView]);

  const loadGraph = useCallback(async () => {
    setGraphLoading(true);
    setGraphError(null);
    try {
      const g = await api.graph();
      setGraph({ nodes: g.nodes ?? [], edges: g.edges ?? [], updatedAtMs: g.updatedAtMs, version: g.version });
    } catch (err) {
      setGraphError(err instanceof Error ? err.message : copy.graphLoadFailed);
    } finally {
      setGraphLoading(false);
    }
  }, []);

  const loadMemories = useCallback(async () => {
    setMemLoading(true);
    setMemError(null);
    try {
      const [page, custom, history] = await Promise.all([
        api.memories({ limit: 100 }),
        api.customAnalyses({ limit: 100 }).catch(() => ({ items: [] })),
        api.analyses({ limit: 100 }).catch(() => ({ items: [] })),
      ]);
      const records = [...(custom.items ?? []), ...(history.items ?? [])].map(a => ({
        urn: a.id, source_id: a.source_id, kind: "summary", parent_urn: a.conversation_urn,
        timestamp_ms: a.created_at_ms, day: "day" in a ? a.day : undefined, title: "instruction" in a ? a.instruction : a.day,
        tags: "topics" in a ? a.topics : [], text: a.summary,
      }));
      setMemories([...page.items, ...records].sort((a,b) => b.timestamp_ms - a.timestamp_ms));
    } catch (err) {
      setMemError(err instanceof Error ? err.message : copy.graphMemoriesLoadFailed);
      setMemories([]);
    } finally {
      setMemLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph, refreshTick]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, refreshTick]);

  useEffect(() => {
    if (focusTopic) {
      setSearch(focusTopic);
      setSubView("memories");
    }
  }, [focusTopic]);

  useEffect(() => {
    let cancelled = false;
    void api
      .conversations({ limit: 200, ...(channel === "all" ? {} : {source_id: channel}) })
      .then((page) => {
        if (!cancelled) setConversations(page.items ?? []);
      })
      .catch(() => {
        /* non-fatal */
      });
    return () => {
      cancelled = true;
    };
  }, [refreshTick, channel]);

  const flushCurator = async () => {
    setFlushing(true);
    try {
      await api.curatorFlush();
      onToast(copy.graphCuratorDone);
      await Promise.all([loadGraph(), loadMemories()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.graphCuratorFailed);
    } finally {
      setFlushing(false);
    }
  };

  const topicNodes = useMemo(() => graph.nodes.filter((n) => n.kind === "topic"), [graph.nodes]);
  const personNodes = useMemo(() => graph.nodes.filter((n) => n.kind === "person"), [graph.nodes]);
  const crossSourceCount = useMemo(
    () => topicNodes.filter((n) => (n.sourceIds?.length ?? 0) > 1).length,
    [topicNodes],
  );
  const sourceCount = useMemo(() => {
    const s = new Set<string>();
    for (const n of graph.nodes) for (const id of n.sourceIds ?? []) s.add(id);
    return s.size;
  }, [graph.nodes]);
  const statsLine = graphLoading
    ? copy.graphRefreshing
    : `${topicNodes.length} ${copy.graphSubtitleNodes} · ${personNodes.length} 位人物 · ${sourceCount} ${copy.graphSubtitleSources} · ${crossSourceCount} ${copy.graphSubtitleCrossSource}`;

  const selectedChat = useMemo(
    () => (selectedChatUrn === "__all__" ? null : conversations.find((c) => c.urn === selectedChatUrn) ?? null),
    [conversations, selectedChatUrn],
  );

  const inChannel = useMemo(() => memories.filter(m => channel === "all" ||
    (m.parent_urn?.startsWith("op://") ? m.parent_urn.startsWith("op://" + channel + "/") : m.source_id === channel)),
    [memories, channel]);
  const dates = [...new Set(inChannel.map(memoryDate))].filter(d => d < today).sort().reverse().slice(0,2);
  const scoped = useMemo(() => inChannel.filter(m => {
    if (day && memoryDate(m) !== day) return false;
    return selectedChatUrn === "__all__" || belongsToChat(m, selectedChatUrn);
  }), [inChannel, day, selectedChatUrn]);

  const query = search.trim().toLowerCase();
  const matchesText = (m: ContextItem) => [m.title, m.text, ...m.tags ?? [], ...(m.actors ?? []).map(a => a.name)]
    .join(" ").toLowerCase().includes(query);
  const matchesKind = (m: ContextItem) => kind === "all" || memoryKind(m) === kind;
  const filteredConversations = conversations.filter(c =>
    subView !== "memories" ? c.title.toLowerCase().includes(query) : inChannel.some(m => belongsToChat(m, c.urn) && matchesKind(m)
      && (!day || memoryDate(m) === day) && (matchesText(m) || c.title.toLowerCase().includes(query)))
      );
  const filteredMemories = scoped.filter(m => matchesKind(m) && (matchesText(m) || selectedChat?.title.toLowerCase().includes(query)));
  const kindCounts: Record<MemoryKind, number> = { all: scoped.length, summary: 0, decision: 0, todo: 0 };
  for (const m of scoped) {
    const k = memoryKind(m);
    if (k !== "all") kindCounts[k]++;
  }

  const emptyDate = subView === "memories" && !memLoading && !memError && selectedChatUrn === "__all__"
    && !filteredConversations.length && !filteredMemories.length;
  const subTabs: Array<{ id: GraphSubView; label: string }> = [
    { id: "memories", label: "话题纪要" },
    { id: "graph", label: copy.graphSubGraph },
    { id: "analysis", label: "历史补分析" },
  ];

  return (
    <section className="analysis-view space-anim-enter" id="analysis-view" data-testid="graph-view">
      <div className="analysis-inner">
        {/* ---- Top island: title + stats + segmented sub-tabs + actions ---- */}
        <div className="analysis-top-island">
          <div className="intel-bar-left">
            <div className="intel-title-block">
              <h1>{copy.graphTitle}</h1>
              <p className="analysis-meta num" data-testid="graph-stats">
                {subView === "graph" ? statsLine : (day || "全部日期") + " · " + filteredMemories.length + " 条纪要"}
              </p>
            </div>
            <div className="analysis-segments" role="tablist" aria-label={copy.graphSubTabsAria} data-testid="graph-subtabs">
              {subTabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={subView === t.id}
                  onClick={() => setSubView(t.id)}
                  data-testid={`graph-subtab-${t.id}`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>
          {subView === "memories" && <div className="analysis-date-bar">
            <div className="analysis-date-pills">
              {[today, ...dates, ""].map(d =>
                <button type="button" key={d} aria-pressed={day === d} onClick={() => setDay(d)}>
                  {d === today ? "今天" : d ? d.slice(5).replace("-", "/") : "全部"}
                </button>)}
            </div>
            <div className="analysis-date-nav">
              <button className="workbench-action icon-sq" aria-label="更早一天" onClick={() => setDay(isoDay(new Date((day || today) + "T12:00"), -1))}>‹</button>
              <input type="date" aria-label="选择分析日期" value={day} max={today} onChange={e => setDay(e.target.value)} />
              <button className="workbench-action icon-sq" aria-label="更新一天" disabled={!day || day >= today} onClick={() => setDay(isoDay(new Date(day + "T12:00"), 1))}>›</button>
            </div>
          </div>}
          <div className="workbench-actions">
            <button
              type="button"
              className="workbench-action"
              onClick={() => {
                void loadGraph();
                void loadMemories();
              }}
              disabled={graphLoading}
              data-testid="graph-refresh"
            >
              {copy.graphRefresh}
            </button>
            <button
              type="button"
              className="workbench-action primary"
              onClick={() => void flushCurator()}
              disabled={flushing}
              data-testid="curator-flush"
            >
              {flushing ? copy.graphFlushing : copy.graphFlushCurator}
            </button>
          </div>
        </div>

        {graphError ? (
          <div className="wb-login-error" role="alert">
            {graphError}
          </div>
        ) : null}

        {/* ---- Legacy 2-column layout: left sidebar (按会话聚合) + right workspace ---- */}
        <div className="analysis-layout">
          <aside className="analysis-sidebar" aria-label="按会话聚合">
            <div className="analysis-sidebar-head">
              <div className="analysis-sidebar-title">
                <h2>按会话聚合</h2>
                <span className="card-tag num">{filteredConversations.length} 个会话</span>
              </div>
              <input
                type="search"
                className="workbench-input"
                autoComplete="off"
                placeholder="搜索会话、摘要、话题或发言人"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label={copy.graphMemorySearchAria}
                data-testid="memory-search"
              />
              <div className="workbench-actions" id="analysis-filters" role="group" aria-label={copy.graphMemoryKindAria}>
                {(
                  [
                    ["all", copy.graphMemoryKindAll],
                    ["summary", copy.graphMemoryKindSummary],
                    ["decision", copy.graphMemoryKindDecision],
                    ["todo", copy.graphMemoryKindTodo],
                  ] as Array<[MemoryKind, string]>
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className="chip"
                    aria-pressed={kind === k}
                    onClick={() => setKind(k)}
                    data-testid={`memory-kind-${k}`}
                  >
                    <span>{label}</span>
                    <span className="num">{kindCounts[k]}</span>
                  </button>
                ))}
              </div>
            </div>

            {emptyDate ? <>
              <p className="empty" role="status">{query || kind !== "all" ? "没有匹配的会话" : day ? (day === today ? "今天" : day) + "没有分析记录" : "还没有分析记录"}</p>
              <div className="analysis-roster-empty-actions">
                {dates[0] && day !== dates[0] && <button className="workbench-action" onClick={() => setDay(dates[0]!)}>查看 {dates[0].slice(5).replace("-", "/")}</button>}
                <button className="workbench-action" onClick={() => { setDay(""); setKind("all"); setSearch(""); }}>查看全部会话</button>
              </div>
            </> : <ul className="analysis-chat-list">
              <li>
                <button
                  type="button"
                  className="analysis-chat-button"
                  aria-current={selectedChatUrn === "__all__" ? "true" : undefined}
                  onClick={() => setSelectedChatUrn("__all__")}
                >
                  <span className="analysis-chat-avatar">
                    <span className="avatar ocean">全</span>
                  </span>
                  <span style={{ minWidth: 0 }}>
                    <span className="analysis-chat-top">
                      <span className="analysis-chat-name">全部会话聚合</span>
                      <span className="chat-time num">{inChannel.filter(m => !day || memoryDate(m) === day).length}</span>
                    </span>
                    <span className="analysis-chat-preview">跨会话统一视角查看图谱与纪要</span>
                  </span>
                </button>
              </li>
              {filteredConversations.map((c) => (
                <li key={c.urn}>
                  <button
                    type="button"
                    className="analysis-chat-button"
                    aria-current={selectedChatUrn === c.urn ? "true" : undefined}
                    onClick={() => setSelectedChatUrn(c.urn)}
                  >
                    <span className="analysis-chat-avatar">
                      <span className={`avatar ${avatarTone(c.urn)}`}>{initialOf(c.title)}</span>
                      <span className="analysis-kind-badge">{c.kind === "dm" ? "私" : "群"}</span>
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <span className="analysis-chat-top">
                        <span className="analysis-chat-name">{c.title}</span>
                        <span className="chat-time num">{hhmm(c.updated_at_ms)}</span>
                      </span>
                      <span className="analysis-chat-preview">{c.last_message_preview ?? "暂无预览"}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>}
          </aside>

          <section className="analysis-workspace" aria-label="会话分析">
            {emptyDate ? <p className="empty" data-testid="graph-subview-memories">选择会话查看分析。</p> : <>
            <header className="analysis-workspace-head">
              <div className="analysis-workspace-chat">
                <span className="analysis-chat-avatar">
                  <span className={`avatar ${selectedChat ? avatarTone(selectedChat.urn) : "ocean"}`}>
                    {selectedChat ? initialOf(selectedChat.title) : "全"}
                  </span>
                  {selectedChat ? (
                    <span className="analysis-kind-badge">{selectedChat.kind === "dm" ? "私" : "群"}</span>
                  ) : null}
                </span>
                <div className="analysis-workspace-title">
                  <div>
                    <h2>{selectedChat ? selectedChat.title : "全渠道智能情报"}</h2>
                    <p className="analysis-meta num">
                      {topicNodes.length} 个话题 · {filteredMemories.length} 条纪要
                    </p>
                  </div>
                </div>
              </div>
              <div className="workbench-actions">
                <button
                  type="button"
                  className="workbench-action"
                  onClick={() => setSubView("analysis")}
                >
                  自定义分析
                </button>
                {selectedChat && onOpenConversation ? (
                  <button
                    type="button"
                    className="workbench-action"
                    onClick={() => onOpenConversation(selectedChat.urn)}
                  >
                    打开会话
                  </button>
                ) : null}

              </div>
            </header>

            {subView === "graph" ? (
              <div className="analysis-subview" role="tabpanel" aria-label={copy.graphSubGraph} data-testid="graph-subview-graph">
                <div className="analysis-graph-toolbar">
                  <div className="workbench-actions">
                    <select
                      className="workbench-action"
                      value={String(topicLimit)}
                      onChange={(e) => setTopicLimit(Number(e.target.value))}
                      aria-label="显示话题数量"
                    >
                      <option value="20">Top 20 话题</option>
                      <option value="10">Top 10 话题</option>
                      <option value="8">Top 8 话题</option>
                    </select>
                    <span className="card-tag">脚本直出 · 0 Token</span>
                  </div>
                </div>
                <TopicGraphView
                  graph={graph}
                  selectedNodeId={selectedNodeId}
                  maxTopics={topicLimit}
                  onSelectNode={(n) => {
                    setSelectedNodeId(n?.id ?? null);
                    onSelectNode?.(n);
                  }}
                  onFocusTopic={(t: string) => {
                    setSearch(t);
                    setSubView("memories");
                  }}
                />
              </div>
            ) : null}

            {subView === "memories" ? (
              <div className="analysis-subview" role="tabpanel" aria-label={copy.graphSubMemories} data-testid="graph-subview-memories">
                {memError ? (
                  <div className="wb-login-error" role="alert" style={{ marginBottom: 12 }}>
                    {memError}
                  </div>
                ) : null}
                <div className="analysis-list" data-testid="memory-list">
                  {!memLoading && filteredMemories.length === 0 ? (
                    <p className="empty">{copy.graphMemoryEmpty}</p>
                  ) : null}
                  {filteredMemories.map((m, idx) => {
                    const color = TOPIC_COLORS[idx % TOPIC_COLORS.length]!;
                    const title = cleanMemoryTitle(m.title, m.kind || "话题纪要");
                    const text = cleanMemoryText(m.text);
                    const tags = (m.tags ?? []).filter((t) => {
                      const lower = t.toLowerCase();
                      return (
                        !lower.startsWith("origin:") &&
                        !lower.startsWith("kind:") &&
                        !lower.startsWith("source:") &&
                        lower !== "curator" &&
                        lower !== "summary" &&
                        lower !== "digest" &&
                        !/^(?:img_v|act_v|enterprise_)/i.test(t) &&
                        t.length <= 24
                      );
                    });
                    return (
                      <article className="analysis-card" key={m.urn} data-testid="memory-card">
                        <div className="analysis-head">
                          <div className="record-head-left">
                            <span className="analysis-period num">{m.day || relativeTime(m.timestamp_ms)}</span>
                            <span className="tag pinned">{memoryKindLabel(m)}</span>
                            <span className="tag">{sourceShortLabel(m.source_id)}</span>
                          </div>
                        </div>
                        <div className="analysis-topics">
                          <details className="analysis-topic" open={idx < 3} style={{ ["--topic-color" as string]: color }}>
                            <summary className="analysis-topic-top">
                              <span className="topic-head-left">
                                <span className="analysis-topic-chevron" aria-hidden="true">›</span>
                                <span className="topic-color-dot" aria-hidden="true" />
                                <h3>{title}</h3>
                              </span>
                              <span className="topic-head-right">
                                {tags.slice(0, 3).map((t) => (
                                  <span key={t} className="analysis-topic-tag">
                                    {t}
                                  </span>
                                ))}
                              </span>
                            </summary>
                            <div className="analysis-topic-body">
                              <div className="analysis-topic-summary">
                                <SafeLinkifiedText text={text || m.text} linkify={false} />
                              </div>
                            </div>
                          </details>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {subView === "analysis" ? (
              <div className="analysis-subview" role="tabpanel" aria-label={copy.graphSubAnalysis} data-testid="graph-subview-analysis">
                <AnalysisPanel
                  conversations={conversations}
                  selectedUrn={selectedChatUrn === "__all__" ? undefined : selectedChatUrn}
                  onSelection={setSelectedChatUrn}
                  onToast={onToast}
                  {...(backfillFrames ? { backfillFrames } : {})}
                  refreshTick={refreshTick}
                />
              </div>
            ) : null}
            </>}
          </section>
        </div>
      </div>
    </section>
  );
}
