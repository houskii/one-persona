/**
 * Generic, platform-agnostic normalizers for `ContextEvent` payloads.
 *
 * L3 MUST NEVER branch on platform-specific source ids or private `ext.*`
 * keys. Every payload is interpreted purely through the Context Read v1
 * core schema (`Message` / `Conversation` shapes).
 */
import { MessageSchema, type ContextEvent, type Message } from "@one-persona/protocol";

/**
 * Extract a normalized `Message` from an event payload.
 *
 * The gateway's real drivers serialize the full `Message` as the event
 * `payload` (`message.created` / `message.updated`). We accept:
 *  1. the message object directly;
 *  2. `{ message: Message }`;
 *  3. a minimal payload with `message_urn`/`text` (best-effort fallback).
 * Unknown `ext` namespaces are preserved verbatim by the schema.
 */
export function extractMessageFromEvent(event: ContextEvent): Message | null {
  if (event.type !== "message.created" && event.type !== "message.updated") return null;
  const payload = event.payload ?? {};
  const candidate =
    payload.message && typeof payload.message === "object"
      ? (payload.message as Record<string, unknown>)
      : (payload as Record<string, unknown>);

  const parsed = MessageSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;

  // Fallback: some producers emit a lightweight payload with core fields.
  const fallback = {
    urn: typeof candidate.urn === "string" ? candidate.urn : `op://${event.source_id}/message/${event.event_id}`,
    conversation_urn:
      typeof candidate.conversation_urn === "string"
        ? candidate.conversation_urn
        : `op://${event.source_id}/conversation/unknown`,
    source_id: typeof candidate.source_id === "string" ? candidate.source_id : event.source_id,
    native_id: typeof candidate.native_id === "string" ? candidate.native_id : event.event_id,
    sender:
      candidate.sender && typeof candidate.sender === "object"
        ? candidate.sender
        : { id: "unknown", name: "unknown" },
    is_mine: typeof candidate.is_mine === "boolean" ? candidate.is_mine : false,
    timestamp_ms:
      typeof candidate.timestamp_ms === "number" ? Math.max(0, Math.trunc(candidate.timestamp_ms)) : event.timestamp_ms,
    content_type: typeof candidate.content_type === "string" ? candidate.content_type : "text",
    text: typeof candidate.text === "string" ? candidate.text : "",
    status: typeof candidate.status === "string" ? candidate.status : "normal",
  };
  const parsedFallback = MessageSchema.safeParse(fallback);
  return parsedFallback.success ? parsedFallback.data : null;
}

/** True when the event is a `message.created` carrying a usable message. */
export function isIncomingMessageEvent(event: ContextEvent): boolean {
  return event.type === "message.created" && extractMessageFromEvent(event) !== null;
}

/** Short actor label: name when present, else id. */
export function actorLabel(sender: { id: string; name?: string } | undefined): string {
  if (!sender) return "unknown";
  return sender.name && sender.name.trim() !== "" ? sender.name : sender.id;
}
