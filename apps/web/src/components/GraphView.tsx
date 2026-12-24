/**
 * Intelligence & Graph view (`情报中心`) — legacy `.analysis-view` structure:
 *
 *   .analysis-top-island  → title + concise stats + MUTUALLY EXCLUSIVE
 *                           segmented sub-tabs (聚类关系图 / 记忆与话题纪要 /
 *                           历史回填与自定义分析) + refresh / curator actions
 *   .analysis-body        → exactly ONE sub-view at a time, in normal flow
 *                           (never overlapping, no negative margins):
 *     1. `graph`    — `.cluster-stage` (canvas + inspector) with a slim
 *                     memory strip below
 *     2. `memories` — searchable memory digest grid with 全部 / 摘要 / 决策 / 待办
 *                     filter chips
 *     3. `analysis` — the full-width historical backfill & custom analysis
 *                     panel
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, relativeTime, sourceShortLabel } from "../lib/copy";
import { sourceTone } from "../lib/sourceTone";
import type { ContextItem, Conversation, GraphNode, TopicGraph } from "../api/types";
import { AnalysisPanel, type BackfillFrameEvent } from "./AnalysisPanel";
import { BoltIcon, RefreshIcon } from "./Icons";
import { SafeLinkifiedText } from "./SafeText";
import { TopicGraphView } from "./TopicGraph";

export interface GraphViewProps {
  onToast: (message: string) => void;
  refreshTick: number;
  onSelectNode?: (node: GraphNode | null) => void;
  focusTopic?: string | null;
  /** Live `backfill.*` frames forwarded from the stream client (Phase 6B). */
  backfillFrames?: BackfillFrameEvent[];
}

type MemoryKind = "all" | "summary" | "decision" | "todo";
export type GraphSubView = "graph" | "memories" | "analysis";

function memoryKind(item: ContextItem): MemoryKind {
  const k = (item.kind ?? "").toLowerCase();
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

const MEMORY_KIND_TONE: Record<string, string> = {
  decision: "signal",
  todo: "warn",
  summary: "ok",
  all: "muted",
};

export function GraphView({ onToast, refreshTick, onSelectNode, focusTopic, backfillFrames }: GraphViewProps) {
  const [subView, setSubView] = useState<GraphSubView>("graph");
  const [graph, setGraph] = useState<TopicGraph>({ nodes: [], edges: [], updatedAtMs: 0 });
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);

  const [memories, setMemories] = useState<ContextItem[]>([]);
  const [memLoading, setMemLoading] = useState(false);
  const [memError, setMemError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<MemoryKind>("all");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);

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
      const page = await api.memories({
        ...(search.trim() ? { query: search.trim() } : {}),
        ...(kind !== "all" ? { kinds: kind } : {}),
        limit: 100,
      });
      setMemories(page.items);
    } catch (err) {
      setMemError(err instanceof Error ? err.message : copy.graphMemoriesLoadFailed);
      setMemories([]);
    } finally {
      setMemLoading(false);
    }
  }, [search, kind]);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph, refreshTick]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories, refreshTick]);

  // A topic focus request jumps to the memories sub-tab with that search.
  useEffect(() => {
    if (focusTopic) {
      setSearch(focusTopic);
      setSubView("memories");
    }
  }, [focusTopic]);

  // Conversations for the Historical Backfill & Custom Analysis conversation selector.
  useEffect(() => {
    let cancelled = false;
    void api
      .conversations({ limit: 200 })
      .then((page) => {
        if (!cancelled) setConversations(page.items ?? []);
      })
      .catch(() => {
        /* non-fatal */
      });
    return () => {
      cancelled = true;
    };
  }, [refreshTick]);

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

  const filteredMemories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return memories.filter((m) => {
      if (kind !== "all" && memoryKind(m) !== kind) return false;
      if (!q) return true;
      return `${m.title ?? ""} ${m.text} ${(m.tags ?? []).join(" ")}`.toLowerCase().includes(q);
    });
  }, [memories, kind, search]);

  const kindCounts = useMemo(() => {
    const counts: Record<MemoryKind, number> = { all: memories.length, summary: 0, decision: 0, todo: 0 };
    for (const m of memories) {
      const k = memoryKind(m);
      if (k !== "all") counts[k] += 1;
    }
    return counts;
  }, [memories]);

  const subTabs: Array<{ id: GraphSubView; label: string }> = [
    { id: "graph", label: copy.graphSubGraph },
    { id: "memories", label: copy.graphSubMemories },
    { id: "analysis", label: copy.graphSubAnalysis },
  ];

  return (
    <div className="wb-graph-layout" data-testid="graph-view">
      <div className="wb-graph-top analysis-top-island">
        <div className="intel-bar-left">
          <div className="intel-title-block">
            <h1>{copy.graphTitle}</h1>
            <div className="wb-graph-sub" data-testid="graph-stats">
              {statsLine}
            </div>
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
        <div className="wb-graph-toolbar">
          <button type="button" className="wb-btn sm" onClick={() => void loadGraph()} disabled={graphLoading} data-testid="graph-refresh">
            <RefreshIcon size={13} /> {copy.graphRefresh}
          </button>
          <button type="button" className="wb-btn sm primary" onClick={() => void flushCurator()} disabled={flushing} data-testid="curator-flush">
            <BoltIcon size={13} /> {flushing ? copy.graphFlushing : copy.graphFlushCurator}
          </button>
        </div>
      </div>

      {graphError ? (
        <div className="wb-login-error" role="alert">
          {graphError}
        </div>
      ) : null}

      {subView === "graph" ? (
        <section className="analysis-subview-panel" role="tabpanel" aria-label={copy.graphSubGraph} data-testid="graph-subview-graph">
          <div className="wb-graph-panel">
            <TopicGraphView
              graph={graph}
              selectedNodeId={selectedNodeId}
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
        </section>
      ) : null}

      {subView === "memories" ? (
        <section className="analysis-subview-panel" role="tabpanel" aria-label={copy.graphSubMemories} data-testid="graph-subview-memories">
          <div className="wb-graph-panel wb-memory-panel">
            <div className="wb-side-head">
              <h2>
                {copy.graphMemoryDigests}
                <span className="wb-side-count num">
                  {filteredMemories.length} {copy.graphMemoryCount}
                </span>
              </h2>
              <button type="button" className="wb-btn sm ghost" onClick={() => void loadMemories()} disabled={memLoading}>
                {copy.graphRefresh}
              </button>
            </div>
            <div className="wb-memory-tools">
              <input
                className="wb-input"
                type="search"
                placeholder={copy.graphMemorySearchPlaceholder}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label={copy.graphMemorySearchAria}
                data-testid="memory-search"
              />
              <div className="wb-kind-chips" role="group" aria-label={copy.graphMemoryKindAria}>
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
                    className="wb-chip"
                    aria-pressed={kind === k}
                    onClick={() => setKind(k)}
                    data-testid={`memory-kind-${k}`}
                  >
                    {label}
                    <span className="wb-chip-count num">{kindCounts[k]}</span>
                  </button>
                ))}
              </div>
            </div>
            {memError ? (
              <div className="wb-login-error" role="alert">
                {memError}
              </div>
            ) : null}
            <div className="wb-memory-list wb-memory-grid" data-testid="memory-list">
              {!memLoading && filteredMemories.length === 0 ? <div className="wb-empty">{copy.graphMemoryEmpty}</div> : null}
              {filteredMemories.map((m) => {
                const tone = sourceTone(m.source_id);
                return (
                  <article className="wb-memory-card" key={m.urn} data-testid="memory-card">
                    <div className="wb-memory-head">
                      <span className={`wb-tag ${MEMORY_KIND_TONE[memoryKind(m)] ?? "muted"}`}>{memoryKindLabel(m)}</span>
                      <strong title={m.title ?? m.urn}>{m.title ?? m.urn}</strong>
                    </div>
                    <div className="wb-memory-text wb-memory-clamp">
                      <SafeLinkifiedText text={m.text} linkify={false} />
                    </div>
                    <div className="wb-memory-meta">
                      <span className="wb-source-inline">
                        <span className="wb-source-dot" style={{ background: tone.dot }} aria-hidden="true" />
                        {sourceShortLabel(m.source_id)}
                      </span>
                      <span>{relativeTime(m.timestamp_ms)}</span>
                      {(m.tags ?? []).slice(0, 4).map((t) => (
                        <span key={t} className="wb-memory-tag">
                          #{t}
                        </span>
                      ))}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

      {subView === "analysis" ? (
        <section className="analysis-subview-panel" role="tabpanel" aria-label={copy.graphSubAnalysis} data-testid="graph-subview-analysis">
          <AnalysisPanel
            conversations={conversations}
            onToast={onToast}
            {...(backfillFrames ? { backfillFrames } : {})}
            refreshTick={refreshTick}
          />
        </section>
      ) : null}
    </div>
  );
}
