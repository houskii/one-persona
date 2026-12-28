/** The parent is the clicked message. The root belongs to the discussion. */
interface TopicMessage {
  urn: string;
  native_id: string;
  source_id: string;
  conversation_urn: string;
  timestamp_ms: number;
  content_type: string;
  status: string;
  reply_to_urn?: string | null;
  thread_urn?: string | null;
  ext?: Record<string, Record<string, unknown>>;
}

export function replyRoot(m: TopicMessage): string {
  const root = m.ext?.[m.source_id]?.root_id;
  if (typeof root === "string" && /^[\w-]+$/.test(root) && root !== "0") {
    return "op://" + m.source_id + "/message/" + root;
  }
  return m.reply_to_urn || m.urn;
}

export function replyTarget(m: TopicMessage) {
  return {
    reply_to_message_urn: m.urn,
    root_message_urn: replyRoot(m),
    ...(m.thread_urn ? { thread_urn: m.thread_urn } : {}),
  };
}

/** A standalone desktop message may have thread_id == id. It is not a
 * separate discussion until we see a parent, a real thread or a child. */
export function replyContext<T extends TopicMessage>(rows: T[], anchor: T, limit = 20, strict = false): T[] {
  const root = replyRoot(anchor);
  const candidates = rows.filter(m => m.source_id === anchor.source_id && m.conversation_urn === anchor.conversation_urn
    && !["deleted", "recalled"].includes(m.status) && m.content_type !== "system");
  const sameTopic = (m: T) => m.urn === root || m.urn === anchor.urn || replyRoot(m) === root ||
    (!!anchor.thread_urn && m.thread_urn === anchor.thread_urn);
  const threaded = strict || root !== anchor.urn || (anchor.thread_urn && !anchor.thread_urn.endsWith("/" + anchor.native_id))
    || candidates.some(m => m.urn !== anchor.urn && sameTopic(m));
  const seen = new Map<string, T>();
  for (const m of candidates) {
    if (threaded ? sameTopic(m) : !m.reply_to_urn && (!m.thread_urn || m.thread_urn.endsWith("/" + m.native_id))
        && m.timestamp_ms <= anchor.timestamp_ms && anchor.timestamp_ms - m.timestamp_ms <= 15 * 60000) {
      seen.set(m.urn, m);
    }
  }
  seen.set(anchor.urn, anchor);
  const sorted = [...seen.values()].sort((a,b) => a.timestamp_ms - b.timestamp_ms || a.urn.localeCompare(b.urn));
  const keep = new Set([anchor.urn]);
  if (seen.has(root) && limit > 1) keep.add(root);
  for (let i = sorted.length - 1; i >= 0 && keep.size < limit; --i) keep.add(sorted[i]!.urn);
  return sorted.filter(m => keep.has(m.urn));
}
