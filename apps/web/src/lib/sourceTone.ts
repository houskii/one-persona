/**
 * Shared source tint helper for tiny inline channel dots and tags.
 * Uses the legacy channel icon gradients (飞 blue, 微 green, 全 indigo→emerald)
 * and falls back to a stable palette for custom plugin sources.
 */
const PALETTE = ["#2563eb", "#ea580c", "#16a34a", "#db2777", "#7c3aed", "#ca8a04", "#0891b2", "#dc2626", "#65a30d", "#4f46e5", "#d97706", "#0d9488"];

export function sourceTone(sourceId: string): { dot: string; soft: string; strong: string } {
  if (sourceId === "wechat") return { dot: "linear-gradient(135deg,#07c160,#059669)", soft: "rgba(7, 193, 96, 0.14)", strong: "#059669" };
  if (sourceId === "all") return { dot: "linear-gradient(135deg,#6366f1,#10b981)", soft: "rgba(99, 102, 241, 0.14)", strong: "#4f46e5" };
  let hash = 0;
  for (let i = 0; i < sourceId.length; i += 1) hash = (Math.imul(31, hash) + sourceId.codePointAt(i)!) >>> 0;
  const tint = PALETTE[hash % PALETTE.length]!;
  return { dot: `linear-gradient(135deg, ${tint}, ${tint})`, soft: `${tint}22`, strong: tint };
}
