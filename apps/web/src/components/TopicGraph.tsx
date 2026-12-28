/**
 * Topic & People Cluster Graph — a 1:1 React port of the legacy
 * `web/assets/cluster-graph.js` renderer.
 *
 * - `.cluster-stage` grid: `minmax(0, 1fr) 264px` (collapses to 1fr on narrow
 *   screens) with a `.cluster-canvas` SVG and a `.cluster-inspector` side
 *   panel — ZERO overlapping absolute containers.
 * - Topics are colored rounded-pill badges (`wrapTitle` 2-line wrapped Chinese
 *   labels) arranged on an affinity-ordered ring; people are circular initial
 *   avatars placed via a deterministic spiral anti-collision (`nearPoint` +
 *   `hitsBadge`) around their linked topics, connected by soft quadratic links.
 * - Pan / zoom / wheel / drag + a clickable inspector with overview stats,
 *   ranked topic & person lists, and detailed node cards.
 * - Cross-source topics carry the dashed amber `.cluster-overlap` ring.
 *
 * The input is a `TopicGraph` (nodes + edges) adapted into the legacy
 * rich-graph shape `ClusterGraphData`; callers with a richer payload (from the
 * `/api/v1/graph` endpoint) can pass it directly.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AvatarContent } from "./MessageContent";
import type { GraphNode, TopicGraph } from "../api/types";
import { copy, sourceShortLabel } from "../lib/copy";

export interface TopicGraphProps {
  graph: TopicGraph;
  selectedNodeId: string | null;
  onSelectNode: (node: GraphNode | null) => void;
  onFocusTopic?: (topic: string) => void;
  /** Cap visible topics (default 20, by weight) so the canvas stays airy. */
  showOverlap?: boolean;
  maxTopics?: number;
  /** Cap visible people (default 36). */
  maxPeople?: number;
}

const PALETTE = [
  "#2563eb", "#ea580c", "#16a34a", "#db2777", "#7c3aed", "#ca8a04",
  "#0891b2", "#dc2626", "#65a30d", "#4f46e5", "#d97706", "#0d9488",
];

const TOPIC_MAX = 20;
const PEOPLE_MAX = 36;

// ---------------------------------------------------------------------------
// Rich graph shapes (mirrors the legacy cluster-graph.js `graph` payload)
// ---------------------------------------------------------------------------

export interface ClusterTopic {
  id: string;
  title: string;
  topic_key?: string;
  summary?: string;
  message_count: number;
  participant_count: number;
  start_at?: number;
  end_at?: number;
  sourceIds: string[];
  /** Optional precomputed overlap flag (cross-source). */
  overlap?: boolean;
  /** Original node label (may be raw payload). */
  label: string;
}

export interface ClusterPersonTopic {
  topic_id: string;
  count: number;
}

export interface ClusterPerson {
  id: string;
  author: string;
  avatar?: string;
  sender_id?: string;
  total_messages: number;
  topics: ClusterPersonTopic[];
  overlap: boolean;
}

export interface ClusterEdge {
  id: string;
  source: string;
  target: string;
  weight: number;
}

export interface ClusterStats {
  topic_count: number;
  people_count: number;
  overlap_people_count: number;
  tagged_messages: number;
  total_tagged_messages: number;
  total_topic_count: number;
}

export interface ClusterGraphData {
  topics: ClusterTopic[];
  people: ClusterPerson[];
  edges: ClusterEdge[];
  stats: ClusterStats;
}

// ---------------------------------------------------------------------------
// Pure layout helpers (ported verbatim from cluster-graph.js)
// ---------------------------------------------------------------------------

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function hashColor(value: string): string {
  let hash = 0;
  for (const char of value) hash = (Math.imul(31, hash) + (char.codePointAt(0) ?? 0)) >>> 0;
  return PALETTE[hash % PALETTE.length]!;
}

function topicColor(topic: Pick<ClusterTopic, "topic_key" | "title">): string {
  const key = topic.topic_key?.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  return hashColor(key || topic.title.normalize("NFC"));
}

export function initial(name: string): string {
  return Array.from(name.trim())[0] || "?";
}

const clockFmt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dayFmt = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });

export function timeRange(topic: Pick<ClusterTopic, "start_at" | "end_at">): string {
  const start = topic.start_at;
  const end = topic.end_at;
  if (!start || !end) return "时间未记录";
  const from = clockFmt.format(start);
  const to = clockFmt.format(end);
  if (dayFmt.format(start) !== dayFmt.format(end)) return `${dayFmt.format(start)} ${from}–${dayFmt.format(end)} ${to}`;
  return from === to ? from : `${from}–${to}`;
}

function charUnits(ch: string): number {
  return ch.charCodeAt(0) <= 0x7f ? 0.56 : 1;
}

export function textUnits(text: string): number {
  let sum = 0;
  for (const ch of Array.from(text)) sum += charUnits(ch);
  return sum;
}

export function clipByUnits(value: string, maxUnits = 20): string {
  const chars = Array.from(String(value || "").trim());
  let units = 0;
  let out = "";
  for (let i = 0; i < chars.length; i += 1) {
    const next = units + charUnits(chars[i]!);
    if (next > maxUnits) return out.trimEnd() + "…";
    units = next;
    out += chars[i];
  }
  return out;
}

/** Legacy 2-line title wrap: clips to ~20 units and picks a word-aware break. */
export function wrapTitle(value: string, maxUnits = 20): string[] {
  const text = clipByUnits(value, maxUnits);
  const chars = Array.from(text);
  const total = textUnits(text);
  if (total <= 10.5 || chars.length <= 10) return [text];
  const target = total / 2;
  let best = Math.ceil(chars.length / 2);
  let bestScore = Infinity;
  let acc = 0;
  for (let i = 1; i < chars.length; i += 1) {
    acc += charUnits(chars[i - 1]!);
    const diff = Math.abs(acc - target);
    const midWord = /[A-Za-z0-9]/.test(chars[i - 1]!) && /[A-Za-z0-9]/.test(chars[i]!);
    const leadingPunct = /[、，。：；！？）】》,.:;!?]/.test(chars[i]!);
    const afterPunct = /[、，。：；！？\s]/.test(chars[i - 1]!);
    const score = diff + (midWord ? 1.8 : 0) + (leadingPunct ? 2.5 : 0) - (afterPunct ? 0.35 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  const line1 = chars.slice(0, best).join("").trim();
  const line2 = chars.slice(best).join("").trim();
  return line2 ? [line1, line2] : [line1];
}

export function titleText(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join("") + "…" : value;
}

/** Deterministic golden-angle spiral placement (mirrors `nearPoint`). */
export function nearPoint(x: number, y: number, accepts: (px: number, py: number) => boolean): { x: number; y: number } | null {
  for (let i = 0; i < 900; i += 1) {
    const radius = 9 * Math.sqrt(i);
    const angle = i * 2.399963229728653;
    const px = x + radius * Math.cos(angle);
    const py = y + radius * Math.sin(angle);
    if (accepts(px, py)) return { x: px, y: py };
  }
  return null;
}

interface BadgeBox {
  lx: number;
  ly: number;
  bw: number;
  bh: number;
}

/** Closest point on a badge's AABB to the avatar center (mirrors `hitsBadge`). */
export function hitsBadge(x: number, y: number, radius: number, topic: BadgeBox): boolean {
  const dx = Math.max(0, Math.abs(x - topic.lx) - topic.bw / 2);
  const dy = Math.max(0, Math.abs(y - topic.ly) - topic.bh / 2);
  return dx * dx + dy * dy < radius * radius;
}

function orderTopicsByAffinity(rawTopics: ClusterTopic[], people: ClusterPerson[]): ClusterTopic[] {
  if (rawTopics.length <= 3) return rawTopics;
  const affinity = new Map<string, number>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const person of people || []) {
    const list = person.topics || [];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const k = pairKey(list[i]!.topic_id, list[j]!.topic_id);
        affinity.set(k, (affinity.get(k) || 0) + Math.min(list[i]!.count || 1, list[j]!.count || 1) + 1);
      }
    }
  }
  const remaining = [...rawTopics];
  const ordered = [remaining.shift()!];
  while (remaining.length) {
    const last = ordered[ordered.length - 1]!;
    let bestIdx = 0;
    let bestScore = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i]!;
      const score = (affinity.get(pairKey(last.id, candidate.id)) || 0) * 1000 + (candidate.message_count || 0);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0]!);
  }
  return ordered;
}

export interface PlacedTopic extends ClusterTopic {
  x: number;
  y: number;
  lx: number;
  ly: number;
  bw: number;
  bh: number;
  titleLines: string[];
  halo: number;
  fullHalo: number;
  meta: string;
  color: string;
}

export interface PlacedPerson extends ClusterPerson {
  x: number;
  y: number;
  radius: number;
  color: string;
}

export interface ClusterLayout {
  width: number;
  height: number;
  topics: PlacedTopic[];
  byTopic: Map<string, PlacedTopic>;
  people: PlacedPerson[];
  byPerson: Map<string, PlacedPerson>;
}

/** Legacy `layout(graph)` — ring of topic badges + spiral-placed people. */
export function layout(graph: ClusterGraphData): ClusterLayout {
  const orderedTopics = orderTopicsByAffinity(graph.topics, graph.people);
  const n = orderedTopics.length;
  const peopleFactor = Math.sqrt(Math.max(1, graph.people.length));
  const rx =
    n === 1 ? 0 : n === 2 ? 95 : n <= 4 ? 122 : clamp(128 + Math.sqrt(n) * 32 + peopleFactor * 4.2, 165, 272);
  const ry = rx * 0.84;
  let width = Math.max(700, 2 * rx + 420, peopleFactor * 108);
  let height = Math.max(500, 2 * ry + 370, peopleFactor * 94);
  const cx = width / 2;
  const cy = height / 2;
  const topics: PlacedTopic[] = [];
  for (const [index, source] of orderedTopics.entries()) {
    const angle = (n === 2 ? Math.PI : -Math.PI / 2) + (index * 2 * Math.PI) / n;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const x = cx + rx * ux;
    const y = cy + ry * uy;
    const meta = `${source.message_count} 条 · ${timeRange(source)}`;
    const titleLines = wrapTitle(source.title, 20);
    const maxLineUnits = Math.max(...titleLines.map(textUnits));
    const bw = clamp(Math.max(maxLineUnits * 13.8 + 36, meta.length * 6.5 + 24), 144, 246);
    const bh = titleLines.length > 1 ? 66 : 48;
    const halo = clamp(92 + Math.sqrt(source.message_count) * 3.4 + Math.sqrt(source.participant_count) * 4.5, 102, 168);
    const anchor = nearPoint(
      x + ux * (halo * 0.68),
      y + uy * (halo * 0.68),
      (px, py) =>
        px >= bw / 2 + 12 &&
        px <= width - bw / 2 - 12 &&
        py >= bh / 2 + 12 &&
        py <= height - bh / 2 - 12 &&
        topics.every(
          (topic) => Math.abs(px - topic.lx) >= (bw + topic.bw) / 2 + 10 || Math.abs(py - topic.ly) >= (bh + topic.bh) / 2 + 10,
        ),
    );
    const point = anchor || { x: cx, y: height + bh / 2 + 12 };
    if (!anchor) height += bh + 20;
    topics.push({
      ...source,
      x,
      y,
      lx: point.x,
      ly: point.y,
      bw,
      bh,
      titleLines,
      halo,
      fullHalo: halo,
      meta,
      color: PALETTE[index % PALETTE.length]!,
    });
  }
  const maxIdleHalo = n <= 4 ? 260 : n <= 8 ? 185 : 158;
  const byTopic = new Map(topics.map((topic) => [topic.id, topic]));
  const cells = new Map<string, PlacedPerson[]>();
  const bucketSize = 72;
  const cellKey = (x: number, y: number) => `${x},${y}`;
  function room(x: number, y: number, radius: number): boolean {
    if (x < radius + 16 || x > width - radius - 16 || y < radius + 12 || y > height - radius - 30) return false;
    if (topics.some((topic) => hitsBadge(x, y, radius + 10, topic))) return false;
    const col = Math.floor(x / bucketSize);
    const row = Math.floor(y / bucketSize);
    for (let i = col - 1; i <= col + 1; i += 1) {
      for (let j = row - 1; j <= row + 1; j += 1) {
        for (const person of cells.get(cellKey(i, j)) || []) {
          if (Math.hypot(x - person.x, y - person.y) < radius + person.radius + 14) return false;
        }
      }
    }
    return true;
  }
  const people: PlacedPerson[] = [];
  const ordered = [...graph.people].sort(
    (a, b) => Number(b.overlap) - Number(a.overlap) || b.total_messages - a.total_messages,
  );
  let overflowCol = 0;
  let overflowRowY: number | null = null;
  for (const source of ordered) {
    const entries = source.topics
      .map((row) => ({ topic: byTopic.get(row.topic_id), weight: Math.pow(row.count || 1, 1.45) }))
      .filter((item): item is { topic: PlacedTopic; weight: number } => Boolean(item.topic));
    const memberships = entries.map((item) => item.topic);
    const totalWeight = entries.reduce((sum, item) => sum + item.weight, 0);
    const radius = clamp(10 + Math.sqrt(source.total_messages) * 2.2, 14, 26);
    const tx =
      totalWeight > 0
        ? entries.reduce((sum, item) => sum + item.topic.x * item.weight, 0) / totalWeight
        : cx;
    const ty =
      totalWeight > 0
        ? entries.reduce((sum, item) => sum + item.topic.y * item.weight, 0) / totalWeight
        : cy;
    let point: { x: number; y: number } | null = null;
    if (source.overlap && memberships.length > 0) {
      // Keep shared speakers in the intersection whenever there is still room in it.
      point = nearPoint(
        tx,
        ty,
        (x, y) => room(x, y, radius) && memberships.every((topic) => Math.hypot(x - topic.x, y - topic.y) + radius <= topic.halo),
      );
    }
    if (!point) {
      const angle = Math.atan2(ty - cy, tx - cx) + 1.05;
      const offset = source.overlap || memberships.length === 0 ? 0 : 28;
      point = nearPoint(tx + offset * Math.cos(angle), ty + offset * Math.sin(angle), (x, y) => room(x, y, radius));
    }
    if (!point) {
      // Arrange any overflow people in compact horizontal rows rather than a tall vertical column.
      const stepX = 68;
      const cols = Math.max(1, Math.floor((width - 80) / stepX));
      if (overflowRowY === null || overflowCol >= cols) {
        overflowCol = 0;
        overflowRowY = height + radius + 18;
        height += radius * 2 + 44;
      }
      const startX = (width - (cols - 1) * stepX) / 2;
      point = { x: startX + overflowCol * stepX, y: overflowRowY };
      overflowCol += 1;
    }
    for (const topic of memberships) {
      const reach = Math.hypot(point.x - topic.x, point.y - topic.y) + radius + 5;
      topic.fullHalo = Math.max(topic.fullHalo, reach);
      if (!source.overlap || reach <= maxIdleHalo) {
        topic.halo = Math.min(maxIdleHalo, Math.max(topic.halo, reach));
      }
    }
    const person: PlacedPerson = {
      ...source,
      x: point.x,
      y: point.y,
      radius,
      color: hashColor(source.sender_id || source.author),
    };
    people.push(person);
    const cell = cellKey(Math.floor(point.x / bucketSize), Math.floor(point.y / bucketSize));
    const bucket = cells.get(cell);
    if (bucket) bucket.push(person);
    else cells.set(cell, [person]);
  }
  return { width, height, topics, byTopic, people, byPerson: new Map(people.map((person) => [person.id, person])) };
}

// ---------------------------------------------------------------------------
// Adapter: `TopicGraph` (nodes + edges) -> `ClusterGraphData`
// ---------------------------------------------------------------------------

function nodeIdOf(kind: "topic" | "person", node: GraphNode): string {
  const prefix = `${kind}:`;
  return node.id.startsWith(prefix) ? node.id.slice(prefix.length) : node.id;
}

/**
 * Builds the legacy cluster payload from the generic graph response:
 *  - topic nodes -> topics (capped to the top `maxTopics` by weight)
 *  - person nodes -> people (capped to the top `maxPeople`, prioritizing people
 *    connected to visible topics)
 *  - `discusses` / `mentions` / `participates_in` edges -> person↔topic links.
 *  - `conversation` nodes are folded into their topics' counts so they never
 *    clutter the canvas.
 */
export function buildClusterGraph(graph: TopicGraph, maxTopics = TOPIC_MAX, maxPeople = PEOPLE_MAX): ClusterGraphData {
  const topicNodes = graph.nodes
    .filter((n) => n.kind === "topic")
    .slice()
    .sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.label.localeCompare(b.label));
  const totalTopicCount = topicNodes.length;
  const visibleTopics = topicNodes.slice(0, Math.max(1, maxTopics));
  const visibleTopicKeys = new Set(visibleTopics.map((n) => nodeIdOf("topic", n)));
  const fullKeyById = new Map<string, string>();
  for (const n of visibleTopics) fullKeyById.set(n.id, nodeIdOf("topic", n));

  const personNodes = graph.nodes
    .filter((n) => n.kind === "person")
    .slice()
    .sort((a, b) => (b.weight || 0) - (a.weight || 0) || a.label.localeCompare(b.label));

  // Always build a full person->topics map so cross-source overlap detection is accurate.
  const edges = graph.edges ?? [];
  const personIds = new Set(personNodes.map(n => n.id));
  const topicIds = new Set(topicNodes.map(n => n.id));
  const allTopicKey = (id: string) => {
    const node = topicNodes.find((n) => n.id === id);
    return node ? nodeIdOf("topic", node) : id;
  };
  const fullPersonTopicMap = new Map<string, ClusterPersonTopic[]>();
  for (const e of edges) {
    const kind = e.kind;
    if (kind === "conversation" || kind === "") continue;
    let personId: string | null = null;
    let topicNodeId: string | null = null;
    if (personIds.has(e.from) && topicIds.has(e.to)) {
      personId = e.from;
      topicNodeId = e.to;
    } else if (personIds.has(e.to) && topicIds.has(e.from)) {
      personId = e.to;
      topicNodeId = e.from;
    }
    if (!personId || !topicNodeId) continue;
    const key = allTopicKey(topicNodeId);
    const list = fullPersonTopicMap.get(personId) ?? [];
    const found = list.find((row) => row.topic_id === key);
    if (found) found.count += e.weight || 1;
    else list.push({ topic_id: key, count: e.weight || 1 });
    fullPersonTopicMap.set(personId, list);
  }

  const personHasVisible = new Map<string, boolean>();
  for (const p of personNodes) {
    personHasVisible.set(
      p.id,
      (fullPersonTopicMap.get(p.id) ?? []).some((row) => visibleTopicKeys.has(row.topic_id)),
    );
  }
  const connectedPeople = visibleTopics.length > 0
    ? personNodes.filter((p) => personHasVisible.get(p.id) === true)
    : personNodes;
  const candidatePeople = connectedPeople.length > 0 ? connectedPeople : personNodes;
  const orderedPeople = [...candidatePeople].sort(
    (a, b) =>
      Number(personHasVisible.get(b.id) ?? false) - Number(personHasVisible.get(a.id) ?? false) ||
      (b.weight || 0) - (a.weight || 0) ||
      a.label.localeCompare(b.label),
  );
  const visiblePeople = orderedPeople.slice(0, Math.max(1, maxPeople));

  const topics: ClusterTopic[] = visibleTopics.map((n) => {
    const key = fullKeyById.get(n.id)!;
    const participantIds = new Set<string>();
    for (const [personId, rows] of fullPersonTopicMap) {
      if (rows.some((row) => row.topic_id === key)) participantIds.add(personId);
    }
    return {
      id: key,
      label: n.label,
      title: n.label,
      topic_key: key,
      message_count: Math.max(1, Math.round(n.weight || 1)),
      participant_count: Math.max(1, participantIds.size),
      start_at: n.firstSeenMs || undefined,
      end_at: n.lastSeenMs || undefined,
      sourceIds: n.sourceIds?.length ? n.sourceIds : n.sourceId ? [n.sourceId] : [],
      overlap: (n.sourceIds?.length ?? 0) > 1,
    };
  });
  const visibleTopicSet = new Set(topics.map((t) => t.id));

  const people: ClusterPerson[] = visiblePeople.map((n) => {
    const key = nodeIdOf("person", n);
    const rawTopics = fullPersonTopicMap.get(n.id) ?? [];
    const topics = rawTopics.filter((row) => visibleTopicSet.has(row.topic_id));
    const distinctAll = new Set(rawTopics.map((r) => r.topic_id));
    return {
      id: key,
      author: n.label,
      sender_id: n.actorId || key,
      avatar: n.avatar,
      total_messages: Math.max(1, Math.round(n.weight || 1)),
      topics,
      overlap: distinctAll.size > 1,
    };
  });

  const clusterEdges: ClusterEdge[] = [];
  for (const person of people) {
    for (const row of person.topics) {
      clusterEdges.push({
        id: `${person.id}->${row.topic_id}`,
        source: person.id,
        target: row.topic_id,
        weight: row.count,
      });
    }
  }

  const overlapPeople = people.filter((p) => p.overlap).length;
  const taggedMessages = topics.reduce((sum, t) => sum + t.message_count, 0);
  const totalTagged = topicNodes.reduce((sum, t) => sum + Math.max(1, Math.round(t.weight || 1)), 0);
  const stats: ClusterStats = {
    topic_count: topics.length,
    people_count: people.length,
    overlap_people_count: overlapPeople,
    tagged_messages: taggedMessages,
    total_tagged_messages: totalTagged,
    total_topic_count: totalTopicCount,
  };
  return { topics, people, edges: clusterEdges, stats };
}

// ---------------------------------------------------------------------------
// React component
// ---------------------------------------------------------------------------

type Selection = { kind: "topic" | "person"; id: string } | null;

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function TopicGraphView({
  graph,
  selectedNodeId,
  onSelectNode,
  onFocusTopic,
  showOverlap = true,
  maxTopics = TOPIC_MAX,
  maxPeople = PEOPLE_MAX,
}: TopicGraphProps) {
  const [selected, setSelected] = useState<Selection>(null);
  const [viewBox, setViewBox] = useState<ViewBox | null>(null);
  const [dragging, setDragging] = useState(false);
  const [, setDraggingFrame] = useState(0);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pointerRef = useRef<{
    id: number;
    person: PlacedPerson | null;
    start: { x: number; y: number };
    matrix: DOMMatrix | null;
    clientX: number;
    clientY: number;
    x: number;
    y: number;
    moved: boolean;
  } | null>(null);
  const suppressNextPersonClickRef = useRef<string | null>(null);

  const cluster = useMemo(() => buildClusterGraph(graph, maxTopics, maxPeople), [graph, maxTopics, maxPeople]);
  const layoutResult = useMemo(() => layout(cluster), [cluster]);

  // Reset the view box whenever the layout dimensions change.
  const originalBox = useMemo<ViewBox>(
    () => ({ x: 0, y: 0, w: layoutResult.width, h: layoutResult.height }),
    [layoutResult.width, layoutResult.height],
  );
  useEffect(() => {
    setViewBox({ ...originalBox });
  }, [originalBox]);

  // Internal selection is the source of truth (the legacy graph owns its own
  // highlight + inspector). Click changes are reported once to the parent via a
  // one-way callback and are never read back, so there is no update loop.
  const onSelectRef = useRef(onSelectNode);
  onSelectRef.current = onSelectNode;

  const select = useCallback(
    (value: Selection) => {
      setSelected(value);
      if (!value) {
        onSelectRef.current(null);
        return;
      }
      const node: GraphNode | null =
        value.kind === "topic"
          ? graph.nodes.find((n) => n.kind === "topic" && (n.id === value.id || nodeIdOf("topic", n) === value.id)) ?? null
          : graph.nodes.find((n) => n.kind === "person" && (n.id === value.id || nodeIdOf("person", n) === value.id)) ?? null;
      onSelectRef.current(node);
    },
    [graph.nodes],
  );

  const toggle = useCallback(
    (kind: "topic" | "person", id: string) => {
      if (selected?.kind === kind && selected.id === id) select(null);
      else select({ kind, id });
    },
    [selected, select],
  );

  const currentView = viewBox ?? originalBox;

  const zoom = useCallback(
    (factor: number, point?: { x: number; y: number }) => {
      setViewBox((prev) => {
        const vb = prev ?? originalBox;
        const pt = point ?? { x: vb.x + vb.w / 2, y: vb.y + vb.h / 2 };
        const width = clamp(vb.w / factor, originalBox.w / 8, originalBox.w * 1.6);
        const f = width / vb.w;
        return { x: pt.x - (pt.x - vb.x) * f, y: pt.y - (pt.y - vb.y) * f, w: width, h: vb.h * f };
      });
    },
    [originalBox],
  );

  const resetView = useCallback(() => setViewBox({ ...originalBox }), [originalBox]);

  const svgPoint = useCallback((svg: SVGSVGElement, clientX: number, clientY: number, matrix?: DOMMatrix | null) => {
    const ctm = matrix ?? (typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null);
    if (!ctm) return { x: clientX, y: clientY };
    const inv = ctm.inverse();
    const pt = new DOMPoint(clientX, clientY).matrixTransform(inv);
    return { x: pt.x, y: pt.y };
  }, []);

  // ---- Highlighting logic (mirrors legacy `highlight`) ----
  const selectedPerson = selected?.kind === "person" ? layoutResult.byPerson.get(selected.id) ?? null : null;
  const baseFillOpacity = layoutResult.topics.length <= 4 ? 0.13 : layoutResult.topics.length <= 8 ? 0.055 : 0.025;
  const baseStrokeOpacity = layoutResult.topics.length <= 4 ? 0.78 : layoutResult.topics.length <= 8 ? 0.55 : 0.38;
  const baseEdgeOpacity = cluster.edges.length > 45 ? 0.32 : cluster.edges.length > 25 ? 0.48 : 0.65;

  // ---- Wheel / pointer handlers ----
  const onWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    e.preventDefault();
    const pt = svgPoint(svg, e.clientX, e.clientY);
    zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, pt);
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || pointerRef.current) return;
    const target = e.target as Element;
    if (target.closest("[data-graph-topic]")) return;
    const svg = svgRef.current;
    if (!svg) return;
    const personId = target.closest("[data-graph-person]")?.getAttribute("data-graph-person");
    const person = personId ? layoutResult.byPerson.get(personId) ?? null : null;
    const vb = currentView;
    const matrix = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
    const start = svgPoint(svg, e.clientX, e.clientY, matrix);
    pointerRef.current = {
      id: e.pointerId,
      person,
      start,
      matrix,
      clientX: e.clientX,
      clientY: e.clientY,
      x: person?.x ?? vb.x,
      y: person?.y ?? vb.y,
      moved: false,
    };
    svg.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - pointer.clientX, e.clientY - pointer.clientY) > 4) pointer.moved = true;
    if (!pointer.moved) return;
    const svg = svgRef.current;
    if (!svg) return;
    // Use the CTM snapshotted at pointerDown so panning does not oscillate
    // against the mutating viewBox.
    const point = svgPoint(svg, e.clientX, e.clientY, pointer.matrix);
    const dx = point.x - pointer.start.x;
    const dy = point.y - pointer.start.y;
    if (pointer.person) {
      const person = pointer.person;
      const px = clamp(pointer.x + dx, person.radius + 12, layoutResult.width - person.radius - 12);
      const py = clamp(pointer.y + dy, person.radius + 12, layoutResult.height - person.radius - 25);
      if (layoutResult.topics.some((topic) => hitsBadge(px, py, person.radius + 10, topic))) return;
      person.x = px;
      person.y = py;
      setDragging(true);
      setDraggingFrame((n) => n + 1);
    } else {
      setDragging(true);
      setViewBox((prev) => {
        const vb = prev ?? originalBox;
        const maxPanX = originalBox.w * 0.85;
        const maxPanY = originalBox.h * 0.85;
        return {
          ...vb,
          x: clamp(pointer.x - dx, -maxPanX, maxPanX),
          y: clamp(pointer.y - dy, -maxPanY, maxPanY),
        };
      });
    }
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.id !== e.pointerId) return;
    if (pointer.person) {
      // Suppress the browser's follow-up click event for both person click
      // (already toggled here) and person drag (should not toggle on drop).
      suppressNextPersonClickRef.current = pointer.person.id;
      if (!pointer.moved) toggle("person", pointer.person.id);
    } else if (!pointer.moved) {
      select(null);
    }
    pointerRef.current = null;
    setDragging(false);
    svgRef.current?.releasePointerCapture?.(e.pointerId);
  };

  const onPointerCancel = () => {
    pointerRef.current = null;
    setDragging(false);
  };

  if (cluster.topics.length === 0) {
    return (
      <div className="cluster cluster-root">
        <div className="cluster-stage single">
          <div className="cluster-canvas">
            <p className="cluster-empty">{copy.topicGraphEmpty}</p>
          </div>
        </div>
      </div>
    );
  }

  const vb = currentView;
  const viewAttr = `${vb.x} ${vb.y} ${vb.w} ${vb.h}`;

  // ---- Inspector content ----
  const inspectorNode = (() => {
    if (!selected) return null;
    if (selected.kind === "topic") {
      const topic = layoutResult.byTopic.get(selected.id);
      if (!topic) return null;
      const participants = layoutResult.people
        .map((person) => ({ person, count: person.topics.find((row) => row.topic_id === topic.id)?.count ?? 0 }))
        .filter((row) => row.count > 0)
        .sort((a, b) => b.count - a.count);
      return (
        <>
          <h2>{copy.graphInspectorTitle}</h2>
          <h3>{topic.title}</h3>
          <p>
            {timeRange(topic)} · {topic.message_count} {copy.graphInspectorMessages}
            {topic.sourceIds.length > 0 ? ` · ${topic.sourceIds.map((s) => sourceShortLabel(s)).join(" / ")}` : ""}
          </p>
          {topic.summary ? <p className="cluster-summary">{topic.summary}</p> : null}
          {onFocusTopic ? (
            <button
              type="button"
              className="cluster-action"
              onClick={() => onFocusTopic(topic.title)}
              data-testid="graph-focus-topic"
            >
              {copy.topicGraphFilterTopic}
            </button>
          ) : null}
          <h3>
            {copy.graphInspectorParticipants}（{participants.length}）
          </h3>
          <div className="cluster-list">
            {participants.map(({ person, count }) => (
              <button
                key={person.id}
                type="button"
                className="cluster-item"
                onClick={() => select({ kind: "person", id: person.id })}
              >
                <span className="cluster-person-label">
                  <span className="cluster-avatar" style={{ backgroundColor: person.color }}>
                    <AvatarContent label={person.author} image={person.avatar} />
                  </span>
                  <span>{person.author}</span>
                </span>
                <span>
                  {count} 条{person.overlap ? " · 跨话题" : ""}
                </span>
              </button>
            ))}
          </div>
        </>
      );
    }
    const person = layoutResult.byPerson.get(selected.id);
    if (!person) return null;
    return (
      <>
        <h2>{copy.graphInspectorTitle}</h2>
        <h3>
          <span className="cluster-person-label">
            <span className="cluster-avatar" style={{ backgroundColor: person.color }}>
              <AvatarContent label={person.author} image={person.avatar} />
            </span>
            <span>{person.author}</span>
          </span>
        </h3>
        <p>
          共发言 {person.total_messages} 条 · 参与 {person.topics.length} 个话题
        </p>
        <h3>{copy.graphInspectorTopicDist}</h3>
        <div className="cluster-list">
          {person.topics.map((row) => {
            const topic = layoutResult.byTopic.get(row.topic_id);
            if (!topic) return null;
            return (
              <button
                key={row.topic_id}
                type="button"
                className="cluster-item"
                onClick={() => select({ kind: "topic", id: topic.id })}
              >
                <span>
                  <span className="cluster-dot" style={{ backgroundColor: topic.color }} />
                  {topic.title}
                </span>
                <span>{row.count} 条</span>
              </button>
            );
          })}
        </div>
      </>
    );
  })();

  // ---- Overview inspector (no selection) ----
  const overview = selected ? null : (
    <>
      <h2>{copy.graphInspectorTitle}</h2>
      <h3>{copy.graphInspectorOverview}</h3>
      <div className="cluster-stats">
        {(
          [
            [copy.graphOverviewTopics, cluster.stats.topic_count],
            [copy.graphOverviewPeople, cluster.stats.people_count],
            ["跨话题人物", cluster.stats.overlap_people_count],
            [copy.graphOverviewLinks, cluster.edges.length],
          ] as Array<[string, number | string]>
        ).map(([label, value]) => (
          <div className="cluster-stat" key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </div>
        ))}
      </div>
      {cluster.stats.total_topic_count > cluster.stats.topic_count ? (
        <p>
          图中展示 {cluster.stats.topic_count}/{cluster.stats.total_topic_count} 个话题（{cluster.stats.tagged_messages} 次话题关联），
          已按权重保留最活跃的话题。
        </p>
      ) : null}
      <h3>{copy.graphInspectorActive}</h3>
      <div className="cluster-list">
        {layoutResult.topics.slice().sort((a,b) => b.message_count - a.message_count).slice(0, 8).map((topic) => (
          <button
            key={topic.id}
            type="button"
            className="cluster-item"
            onClick={() => select({ kind: "topic", id: topic.id })}
            data-testid={`graph-topic-item-${topic.id}`}
          >
            <span>
              <span className="cluster-dot" style={{ backgroundColor: topic.color }} />
              {topic.title}
            </span>
            <span>{topic.message_count} 条</span>
          </button>
        ))}
      </div>
      <h3>{copy.graphInspectorPeople}</h3>
      <div className="cluster-list">
        {layoutResult.people.slice().sort((a,b) => b.total_messages - a.total_messages).slice(0, 8).map((person) => (
          <button
            key={person.id}
            type="button"
            className="cluster-item"
            onClick={() => select({ kind: "person", id: person.id })}
            data-testid={`graph-person-item-${person.id}`}
          >
            <span className="cluster-person-label">
              <span className="cluster-avatar" style={{ backgroundColor: person.color }}>
                <AvatarContent label={person.author} image={person.avatar} />
              </span>
              <span>{person.author}</span>
            </span>
            <span>
              {person.total_messages} 条 · {person.topics.length} 话题
            </span>
          </button>
        ))}
      </div>
    </>
  );

  const topicActive = (topic: PlacedTopic): boolean => {
    if (!selected) return true;
    if (selectedPerson) return selectedPerson.topics.some((row) => row.topic_id === topic.id);
    return selected.kind === "topic" && selected.id === topic.id;
  };
  const personActive = (person: PlacedPerson): boolean => {
    if (!selected) return true;
    if (selectedPerson) return selectedPerson.id === person.id;
    return person.topics.some((row) => row.topic_id === selected.id);
  };

  return (
    <div className="cluster cluster-root" data-testid="topic-graph">
      <div className="cluster-stage">
        <div className="cluster-canvas">
          <svg
            ref={svgRef}
            className={`graph-svg${dragging ? " dragging" : ""}`}
            viewBox={viewAttr}
            role="group"
            aria-label={copy.topicGraphAria}
            data-testid="topic-graph-svg"
            onWheel={onWheel}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onLostPointerCapture={onPointerCancel}
          >
            <defs />
            {/* Layer 0: topic halos */}
            <g>
              {layoutResult.topics.map((topic) => {
                const focused = selected?.kind === "topic" && selected.id === topic.id;
                const active = topicActive(topic);
                return (
                  <circle
                    key={`halo-${topic.id}`}
                    cx={topic.x}
                    cy={topic.y}
                    r={focused ? topic.fullHalo : topic.halo}
                    fill={topic.color}
                    fillOpacity={focused ? 0.16 : baseFillOpacity}
                    stroke={topic.color}
                    strokeWidth={focused ? 3 : layoutResult.topics.length <= 8 ? 2 : 1.5}
                    strokeOpacity={focused ? 0.95 : baseStrokeOpacity}
                    strokeDasharray={focused ? "none" : "7 4"}
                    opacity={active ? 1 : 0.1}
                  />
                );
              })}
            </g>
            {/* Layer 1: person -> topic links */}
            <g>
              {layoutResult.people.flatMap((person) =>
                person.topics.map((row) => {
                  const topic = layoutResult.byTopic.get(row.topic_id);
                  if (!topic) return null;
                  const active = personActive(person);
                  const edgeActive = active && (!selected || selectedPerson || topic.id === selected.id);
                  const mx = (person.x + topic.lx) / 2 + (topic.ly - person.y) * 0.07;
                  const my = (person.y + topic.ly) / 2 + (person.x - topic.lx) * 0.07;
                  const opacity = edgeActive
                    ? selected
                      ? 0.88
                      : showOverlap && person.overlap
                        ? baseEdgeOpacity + 0.12
                        : baseEdgeOpacity
                    : 0.06;
                  return (
                    <path
                      key={`${person.id}->${topic.id}`}
                      d={`M ${person.x} ${person.y} Q ${mx} ${my} ${topic.lx} ${topic.ly}`}
                      fill="none"
                      stroke={topic.color}
                      strokeWidth={clamp(0.9 + row.count * 0.18, 1.2, 5.2)}
                      strokeOpacity={opacity}
                    />
                  );
                }),
              )}
            </g>
            {/* Layer 2: topic badges */}
            <g>
              {layoutResult.topics.map((topic) => {
                const active = topicActive(topic);
                const focused = selected?.kind === "topic" && selected.id === topic.id;
                const twoLine = topic.titleLines.length > 1;
                return (
                  <g
                    key={`badge-${topic.id}`}
                    transform={`translate(${topic.lx},${topic.ly})`}
                    tabIndex={0}
                    role="button"
                    data-graph-topic={topic.id}
                    aria-label={`${topic.title}，${topic.message_count} 条消息`}
                    aria-pressed={focused}
                    opacity={active ? 1 : 0.24}
                    style={{ ["--topic-color" as string]: topic.color, cursor: "pointer" }}
                    onClick={() => toggle("topic", topic.id)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      toggle("topic", topic.id);
                    }}
                  >
                    <rect
                      x={-topic.bw / 2}
                      y={-topic.bh / 2}
                      width={topic.bw}
                      height={topic.bh}
                      rx={10}
                      fill="var(--graph-card)"
                      stroke={topic.color}
                      strokeWidth={2}
                    />
                    <circle cx={-topic.bw / 2 + 12} cy={twoLine ? -14 : -6} r={4} fill={topic.color} />
                    {twoLine ? (
                      <>
                        <text x={5} y={-11} textAnchor="middle" fontSize={13} fontWeight={680}>
                          {topic.titleLines[0]}
                        </text>
                        <text x={5} y={6} textAnchor="middle" fontSize={13} fontWeight={680}>
                          {topic.titleLines[1]}
                        </text>
                        <text className="cluster-topic-meta" y={23} textAnchor="middle" fontSize={11} fontWeight={600}>
                          {topic.meta}
                        </text>
                      </>
                    ) : (
                      <>
                        <text x={5} y={-3} textAnchor="middle" fontSize={13} fontWeight={680}>
                          {topic.titleLines[0]}
                        </text>
                        <text className="cluster-topic-meta" y={15} textAnchor="middle" fontSize={11} fontWeight={600}>
                          {topic.meta}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
            </g>
            {/* Layer 3: people avatars */}
            <g>
              {layoutResult.people.map((person) => {
                const active = personActive(person);
                const focused = selectedPerson?.id === person.id;
                const r = person.radius;
                const count = String(person.total_messages);
                const bw = Math.max(18, count.length * 6.4 + 8);
                const bx = r * 0.71;
                const by = -r * 0.74;
                return (
                  <g
                    key={`person-${person.id}`}
                    className="cluster-person"
                    transform={`translate(${person.x},${person.y})`}
                    tabIndex={0}
                    role="button"
                    data-graph-person={person.id}
                    aria-label={`${person.author}，${person.total_messages} 条消息`}
                    aria-pressed={focused}
                    opacity={active ? 1 : 0.25}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (suppressNextPersonClickRef.current === person.id) {
                        suppressNextPersonClickRef.current = null;
                        return;
                      }
                      toggle("person", person.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      toggle("person", person.id);
                    }}
                  >
                    <circle
                      className="cluster-overlap"
                      r={r + 4.5}
                      visibility={showOverlap && person.overlap ? "visible" : "hidden"}
                    />
                    <circle r={r} fill={person.color} stroke="var(--graph-card)" strokeWidth={2.5} />
                    <text
                      className="cluster-initial"
                      dy=".35em"
                      textAnchor="middle"
                      fontSize={r * 0.84}
                      fontWeight={700}
                    >
                      {initial(person.author)}
                    </text>
                    {person.avatar && /^[a-zA-Z0-9_-]{1,200}$/.test(person.avatar) &&
                      <image href={"/api/v1/avatar?key=" + encodeURIComponent(person.avatar)}
                        x={-r} y={-r} width={2*r} height={2*r} clipPath="circle(50%)" preserveAspectRatio="xMidYMid slice"
                        onError={e => e.currentTarget.setAttribute("visibility","hidden")} />}
                    <rect
                      x={bx - bw / 2}
                      y={by - 8}
                      width={bw}
                      height={16}
                      rx={8}
                      fill="var(--graph-card)"
                      stroke={person.color}
                      strokeWidth={1.3}
                    />
                    <text x={bx} y={by + 3} textAnchor="middle" fontSize={9} fontWeight={700}>
                      {count}
                    </text>
                    <text y={r + 14} textAnchor="middle" fontSize={11} fontWeight={600}>
                      {titleText(person.author, 7)}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>

          <div className="cluster-zoom">
            <button type="button" onClick={() => zoom(1.25)} title={copy.topicGraphZoomIn} aria-label={copy.topicGraphZoomIn}>
              ＋
            </button>
            <button type="button" onClick={() => zoom(0.8)} title={copy.topicGraphZoomOut} aria-label={copy.topicGraphZoomOut}>
              −
            </button>
            <button type="button" onClick={resetView} title={copy.topicGraphResetAria} aria-label={copy.topicGraphResetAria}>
              {copy.topicGraphReset}
            </button>
          </div>

          <div className="cluster-legend">
            {layoutResult.topics.map((topic) => (
              <span key={topic.id}>
                <span className="cluster-dot" style={{ backgroundColor: topic.color }} />
                {topic.title}
              </span>
            ))}
          </div>
        </div>

        <aside className="cluster-inspector" aria-label={copy.graphInspectorTitle} data-testid="cluster-inspector">
          {selected ? inspectorNode : overview}
        </aside>
      </div>
    </div>
  );
}
