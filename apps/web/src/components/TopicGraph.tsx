/**
 * Pure-SVG radial Topic & People Cluster Graph (no D3 bloat).
 *
 * Deterministic concentric layout:
 *   - conversations on an inner ring
 *   - people on a middle ring
 *   - topics on an outer ring
 * Supports zoom (wheel / buttons), pan (drag), hover highlight and click
 * inspection. Cross-source topics (sourceIds.length > 1) carry a multi-source
 * ring to make the unified WeChat + other-IM graph obvious.
 */
import { useCallback, useMemo, useRef, useState } from "react";

import type { GraphEdge, GraphNode, TopicGraph } from "../api/types";
import { copy } from "../lib/copy";

export interface TopicGraphProps {
  graph: TopicGraph;
  selectedNodeId: string | null;
  onSelectNode: (node: GraphNode | null) => void;
  onFocusTopic?: (topic: string) => void;
}

const NODE_COLORS: Record<string, string> = {
  person: "#0ea5e9",
  topic: "#8b5cf6",
  conversation: "#10b981",
};

const KIND_LABEL: Record<string, string> = {
  person: copy.topicGraphKindPerson,
  topic: copy.topicGraphKindTopic,
  conversation: copy.topicGraphKindConversation,
};

const WIDTH = 920;
const HEIGHT = 620;
const CX = WIDTH / 2;
const CY = HEIGHT / 2;
const RING_R: Record<string, number> = { conversation: 105, person: 190, topic: 270 };

interface Placed {
  node: GraphNode;
  x: number;
  y: number;
  r: number;
  crossSource: boolean;
}

export function layoutGraph(graph: TopicGraph): { placed: Placed[]; byId: Map<string, Placed> } {
  const groups: Record<string, GraphNode[]> = { conversation: [], person: [], topic: [], other: [] };
  for (const n of graph.nodes) {
    const key = n.kind in groups ? n.kind : "other";
    groups[key]!.push(n);
  }
  const maxWeight = (arr: GraphNode[]) => Math.max(1, ...arr.map((n) => n.weight || 1));
  const placed: Placed[] = [];
  const placeRing = (arr: GraphNode[], baseR: number, phase: number) => {
    const mw = maxWeight(arr);
    const n = arr.length;
    arr
      .slice()
      .sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.id.localeCompare(b.id))
      .forEach((node, i) => {
        const angle = phase + (n > 1 ? (i / n) * Math.PI * 2 : 0);
        const ringBoost = (i % 2 === 0 ? 0 : 26) + ((node.weight || 0) / mw) * 14;
        const r = baseR + ringBoost;
        placed.push({
          node,
          x: CX + Math.cos(angle) * r,
          y: CY + Math.sin(angle) * r * 0.82,
          r: 7 + ((node.weight || 1) / mw) * 11,
          crossSource: node.kind === "topic" && (node.sourceIds?.length ?? 0) > 1,
        });
      });
  };
  placeRing(groups.conversation!, RING_R.conversation!, -Math.PI / 2);
  placeRing(groups.person!, RING_R.person!, -Math.PI / 2 + 0.4);
  placeRing(groups.topic!, RING_R.topic!, -Math.PI / 2 + 0.2);
  placeRing(groups.other!, 300, 0);
  return { placed, byId: new Map(placed.map((p) => [p.node.id, p])) };
}

export function TopicGraphView({ graph, selectedNodeId, onSelectNode, onFocusTopic }: TopicGraphProps) {
  const [scale, setScale] = useState(1);
  const [tx, setTx] = useState(0);
  const [ty, setTy] = useState(0);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const drag = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);

  const { placed, byId } = useMemo(() => layoutGraph(graph), [graph]);
  const activeId = hoverId ?? selectedNodeId;
  const activeNode = activeId ? byId.get(activeId) : null;

  const neighbors = useMemo(() => {
    const set = new Set<string>();
    if (!activeId) return set;
    for (const e of graph.edges) {
      if (e.from === activeId) set.add(e.to);
      if (e.to === activeId) set.add(e.from);
    }
    return set;
  }, [graph.edges, activeId]);

  const edgeBetween = useCallback(
    (e: GraphEdge) => {
      const a = byId.get(e.from);
      const b = byId.get(e.to);
      if (!a || !b) return null;
      return { a, b };
    },
    [byId],
  );

  const clampScale = (v: number) => Math.min(3, Math.max(0.45, v));

  const onWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    setScale((s) => clampScale(s * (e.deltaY < 0 ? 1.1 : 0.9)));
  };
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest("[data-graph-node]")) return;
    drag.current = { x: e.clientX, y: e.clientY, tx, ty, moved: false };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    setTx(d.tx + dx);
    setTy(d.ty + dy);
  };
  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    drag.current = null;
    setDragging(false);
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const reset = () => {
    setScale(1);
    setTx(0);
    setTy(0);
  };

  if (graph.nodes.length === 0) {
    return (
      <div className="wb-graph-stage">
        <div className="wb-graph-empty">
          {copy.topicGraphEmpty}
        </div>
      </div>
    );
  }

  const transform = `translate(${CX + tx} ${CY + ty}) scale(${scale}) translate(${-CX} ${-CY})`;

  return (
    <div className="wb-graph-stage">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={copy.topicGraphAria}
        className={dragging ? "dragging" : ""}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        data-testid="topic-graph-svg"
      >
        <g transform={transform}>
          {/* rings */}
          {Object.values(RING_R).map((r) => (
            <ellipse key={r} cx={CX} cy={CY} rx={r} ry={r * 0.82} fill="none" stroke="var(--hairline)" />
          ))}
          {/* edges */}
          {graph.edges.map((e) => {
            const line = edgeBetween(e);
            if (!line) return null;
            const isActive = !!activeId && (e.from === activeId || e.to === activeId);
            const dimmed = !!activeId && !isActive;
            return (
              <line
                key={e.id}
                x1={line.a.x}
                y1={line.a.y}
                x2={line.b.x}
                y2={line.b.y}
                className={`wb-graph-edge${isActive ? " active" : ""}`}
                strokeWidth={isActive ? 2.2 : 1}
                opacity={dimmed ? 0.18 : isActive ? 0.95 : 0.55}
                data-edge-kind={e.kind}
              />
            );
          })}
          {/* nodes */}
          {placed.map((p) => {
            const color = NODE_COLORS[p.node.kind] ?? "var(--signal)";
            const isActive = p.node.id === activeId;
            const isNeighbor = !!activeId && neighbors.has(p.node.id);
            const dimmed = !!activeId && !isActive && !isNeighbor;
            const showLabel = p.node.kind !== "conversation" || p.node.weight > 1 || isActive;
            return (
              <g
                key={p.node.id}
                data-graph-node={p.node.id}
                data-node-kind={p.node.kind}
                data-cross-source={p.crossSource ? "true" : "false"}
                transform={`translate(${p.x} ${p.y})`}
                opacity={dimmed ? 0.35 : 1}
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoverId(p.node.id)}
                onMouseLeave={() => setHoverId((cur) => (cur === p.node.id ? null : cur))}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectNode(p.node);
                }}
              >
                {p.crossSource ? (
                  <circle
                    r={p.r + 5}
                    fill="none"
                    stroke={color}
                    strokeWidth={2.2}
                    strokeDasharray="4 3"
                    data-testid="cross-source-ring"
                  />
                ) : null}
                <circle
                  r={p.r}
                  fill={color}
                  fillOpacity={isActive ? 1 : 0.82}
                  stroke={isActive ? "var(--ink)" : "var(--glass-border)"}
                  strokeWidth={isActive ? 2 : 1.2}
                />
                {p.node.kind === "person" ? (
                  <circle r={p.r * 0.32} cy={-p.r * 0.28} cx={-p.r * 0.26} fill="#fff" opacity={0.55} />
                ) : null}
                {showLabel ? (
                  <text
                    className={`wb-graph-node-label${dimmed ? " dim" : ""}`}
                    textAnchor="middle"
                    y={p.r + 13}
                  >
                    {p.node.label.length > 22 ? `${p.node.label.slice(0, 21)}…` : p.node.label}
                  </text>
                ) : null}
              </g>
            );
          })}
        </g>
      </svg>

      <div style={{ position: "absolute", left: 12, bottom: 12, display: "flex", gap: 5 }}>
        <button type="button" className="wb-btn sm" onClick={() => setScale((s) => clampScale(s * 1.15))} aria-label={copy.topicGraphZoomIn}>
          +
        </button>
        <button type="button" className="wb-btn sm" onClick={() => setScale((s) => clampScale(s * 0.87))} aria-label={copy.topicGraphZoomOut}>
          −
        </button>
        <button type="button" className="wb-btn sm" onClick={reset} aria-label={copy.topicGraphResetAria}>
          {copy.topicGraphReset}
        </button>
      </div>

      {activeNode ? (
        <div className="wb-graph-inspect" data-testid="graph-inspect">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="wb-legend-swatch" style={{ background: NODE_COLORS[activeNode.node.kind] ?? "var(--signal)" }} />
            <span className="wb-tag">{KIND_LABEL[activeNode.node.kind] ?? activeNode.node.kind}</span>
            {activeNode.crossSource ? <span className="wb-tag ok">{copy.topicGraphCrossSource}</span> : null}
          </div>
          <h3>{activeNode.node.label}</h3>
          <div className="wb-kv">
            <span>{copy.topicGraphWeight}</span>
            <b>{activeNode.node.weight}</b>
          </div>
          <div className="wb-kv">
            <span>{copy.topicGraphSources}</span>
            <b>{activeNode.node.sourceIds?.join(", ") || activeNode.node.sourceId || "—"}</b>
          </div>
          {activeNode.node.kind === "topic" && onFocusTopic ? (
            <button type="button" className="wb-btn sm" onClick={() => onFocusTopic(activeNode.node.label)}>
              {copy.topicGraphFilterTopic} #{activeNode.node.label}
            </button>
          ) : null}
          <button type="button" className="wb-btn sm ghost" onClick={() => onSelectNode(null)}>
            {copy.topicGraphClearSelection}
          </button>
        </div>
      ) : null}
    </div>
  );
}
