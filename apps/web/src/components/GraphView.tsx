/**
 * Intelligence & Graph view: unified cross-source Topic/People cluster graph
 * (`GET /api/v1/graph`) + searchable memory digests (`GET /api/v1/memories`)
 * with summary / decision / todo filters, plus a "Flush Curator Now" action
 * (`POST /api/v1/curator/flush`).
 *
 * Both `wechat` and every other IM source flow into the SAME graph — no
 * platform-specific island.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, relativeTime } from "../lib/copy";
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

function memoryKind(item: ContextItem): MemoryKind {
  const k = (item.kind ?? "").toLowerCase();
  if (k.includes("decision")) return "decision";
  if (k.includes("todo")) return "todo";
  if (k.includes("summary")) return "summary";
  return "all";
}

export function GraphView({ onToast, refreshTick, onSelectNode, focusTopic, backfillFrames }: GraphViewProps) {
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

  useEffect(() => {
    if (focusTopic) setSearch(focusTopic);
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

  const crossSourceCount = useMemo(
    () => graph.nodes.filter((n) => n.kind === "topic" && (n.sourceIds?.length ?? 0) > 1).length,
    [graph.nodes],
  );
  const sourceCount = useMemo(() => {
    const s = new Set<string>();
    for (const n of graph.nodes) for (const id of n.sourceIds ?? []) s.add(id);
    return s.size;
  }, [graph.nodes]);

  const filteredMemories = useMemo(() => {
    const q = search.trim().toLowerCase();
    return memories.filter((m) => {
      if (kind !== "all" && memoryKind(m) !== kind) return false;
      if (!q) return true;
      return `${m.title ?? ""} ${m.text} ${(m.tags ?? []).join(" ")}`.toLowerCase().includes(q);
    });
  }, [memories, kind, search]);

  return (
    <div className="wb-graph-layout" data-testid="graph-view">
      <div className="wb-graph-top">
        <div>
          <h1>{copy.graphTitle}</h1>
          <div className="wb-graph-sub">
            {graphLoading
              ? copy.graphRefreshing
              : `${graph.nodes.length} ${copy.graphSubtitleNodes} · ${graph.edges.length} ${copy.graphSubtitleEdges} · ${sourceCount} ${copy.graphSubtitleSources} · ${crossSourceCount} ${copy.graphSubtitleCrossSource}`}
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

      {graphError ? <div className="wb-login-error" role="alert">{graphError}</div> : null}
      <div className="wb-graph-grid">
        <div className="wb-graph-panel">
          <TopicGraphView
            graph={graph}
            selectedNodeId={selectedNodeId}
            onSelectNode={(n) => {
              setSelectedNodeId(n?.id ?? null);
              onSelectNode?.(n);
            }}
            onFocusTopic={(t: string) => setSearch(t)}
          />
          <div className="wb-graph-legend">
            <span className="wb-legend-item">
              <span className="wb-legend-swatch" style={{ background: "#0ea5e9" }} /> {copy.graphLegendPerson}
            </span>
            <span className="wb-legend-item">
              <span className="wb-legend-swatch" style={{ background: "#8b5cf6" }} /> {copy.graphLegendTopic}
            </span>
            <span className="wb-legend-item">
              <span className="wb-legend-swatch" style={{ background: "#10b981" }} /> {copy.graphLegendConversation}
            </span>
            <span className="wb-legend-item">
              <span
                className="wb-legend-swatch"
                style={{ border: "2px dashed #8b5cf6", background: "transparent", width: 12, height: 12 }}
              />{" "}
              {copy.graphLegendCrossSource}
            </span>
          </div>
        </div>

        <div className="wb-graph-panel" style={{ minHeight: 480 }}>
          <div className="wb-side-head">
            <h2>{copy.graphMemoryDigests}</h2>
            <button type="button" className="wb-btn sm ghost" onClick={() => void loadMemories()} disabled={memLoading}>
              {copy.graphRefresh}
            </button>
          </div>
          <div className="wb-side-tools">
            <input
              className="wb-input"
              type="search"
              placeholder={copy.graphMemorySearchPlaceholder}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={copy.graphMemorySearchAria}
              data-testid="memory-search"
            />
            <select
              className="wb-select"
              style={{ width: 108 }}
              value={kind}
              onChange={(e) => setKind(e.target.value as MemoryKind)}
              aria-label={copy.graphMemoryKindAria}
              data-testid="memory-kind"
            >
              <option value="all">{copy.graphMemoryKindAll}</option>
              <option value="summary">{copy.graphMemoryKindSummary}</option>
              <option value="decision">{copy.graphMemoryKindDecision}</option>
              <option value="todo">{copy.graphMemoryKindTodo}</option>
            </select>
          </div>
          {memError ? <div className="wb-login-error" role="alert">{memError}</div> : null}
          <div className="wb-memory-list" data-testid="memory-list">
            {!memLoading && filteredMemories.length === 0 ? (
              <div className="wb-empty">{copy.graphMemoryEmpty}</div>
            ) : null}
            {filteredMemories.map((m) => (
              <article className="wb-memory-card" key={m.urn} data-testid="memory-card">
                <div className="wb-memory-head">
                  <span className={`wb-tag ${memoryKind(m) === "todo" ? "warn" : memoryKind(m) === "decision" ? "signal" : "ok"}`}>
                    {memoryKind(m)}
                  </span>
                  <strong>{m.title ?? m.urn}</strong>
                </div>
                <div className="wb-memory-text">
                  <SafeLinkifiedText text={m.text} linkify={false} />
                </div>
                <div className="wb-memory-meta">
                  <span>{m.source_id}</span>
                  <span>{relativeTime(m.timestamp_ms)}</span>
                  {(m.tags ?? []).slice(0, 4).map((t) => (
                    <span key={t}>#{t}</span>
                  ))}
                </div>
              </article>
            ))}
          </div>
        </div>
      </div>

      <AnalysisPanel
        conversations={conversations}
        onToast={onToast}
        {...(backfillFrames ? { backfillFrames } : {})}
        refreshTick={refreshTick}
      />
    </div>
  );
}
