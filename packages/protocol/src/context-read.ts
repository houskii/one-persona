/**
 * Context Read Protocol v1 (docs/protocols/v2-protocol-and-plan.md §2).
 *
 * Design rules enforced here:
 * - Core fields are platform-agnostic (no wechat/demo-doc specific field names).
 * - `ext` is a namespaced extension bag: unknown namespace keys must round-trip
 *   losslessly and are never rejected. Values stay small JSON (binaries live in
 *   `AttachmentRef` + `read.media.fetch`).
 */
import { z } from "zod";
import { URN_REGEX } from "./urn.js";

/** A well-formed `op://<source_id>/<entity>/<native_id>` URN. */
export const UrnSchema = z
  .string()
  .regex(
    URN_REGEX,
    "expected URN of the form op://<source_id>/<entity>/<native_id>",
  );

/**
 * Extension bag: namespace -> arbitrary JSON object. Unknown namespaces are
 * preserved verbatim; values must be JSON objects (not arrays/strings) because
 * each namespace owns a record of platform-specific fields.
 */
export const ExtBagSchema = z.record(z.string(), z.record(z.string(), z.unknown()));
export type ExtBag = Record<string, Record<string, unknown>>;

export const ActorRefSchema = z.object({
  /** Stable id within the source. */
  id: z.string().min(1),
  name: z.string(),
  alias: z.string().optional(),
  /** Media reference key; fetched lazily by `read.media.fetch`. */
  avatar_ref: z.string().optional(),
  is_bot: z.boolean().optional(),
  ext: ExtBagSchema.optional(),
});
export type ActorRef = z.infer<typeof ActorRefSchema>;

export const AttachmentKindSchema = z.enum([
  "image",
  "file",
  "audio",
  "video",
  "sticker",
  "other",
]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1),
  kind: AttachmentKindSchema,
  /** Canonical media URN (`op://<source>/media/<bucket>/<key>`) for `read.media.fetch`. */
  urn: z.string().min(1).optional(),
  name: z.string().optional(),
  mime_type: z.string().optional(),
  size_bytes: z.number().int().nonnegative().optional(),
  width: z.number().int().nonnegative().optional(),
  height: z.number().int().nonnegative().optional(),
  /** false means restricted / not downloaded; clients must not force a fetch. */
  fetchable: z.boolean(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const ContextItemKindSchema = z.enum([
  "message",
  "conversation",
  "document",
  "event",
  "issue",
  "memory",
  "other",
]);
export type ContextItemKind = z.infer<typeof ContextItemKindSchema>;

export const ContextItemSchema = z.object({
  urn: UrnSchema,
  source_id: z.string().min(1),
  kind: ContextItemKindSchema,
  title: z.string().optional(),
  /** Normalized plain text for search, analysis and agents. */
  text: z.string(),
  timestamp_ms: z.number().int().nonnegative(),
  actors: z.array(ActorRefSchema),
  parent_urn: UrnSchema.nullable().optional(),
  tags: z.array(z.string()).optional(),
  ext: ExtBagSchema.optional(),
});
export type ContextItem = z.infer<typeof ContextItemSchema>;

export const ConversationKindSchema = z.enum([
  "dm",
  "group",
  "channel",
  "bot",
  "thread",
]);
export type ConversationKind = z.infer<typeof ConversationKindSchema>;

export const ConversationCapabilitiesSchema = z.object({
  can_read: z.boolean(),
  can_write: z.boolean(),
  write_mode: z.enum(["none", "confirm", "whitelist"]),
});
export type ConversationCapabilities = z.infer<typeof ConversationCapabilitiesSchema>;

export const ConversationSchema = z.object({
  urn: UrnSchema,
  /** Logical source id (not the driver implementation name). */
  source_id: z.string().min(1),
  native_id: z.string().min(1),
  title: z.string(),
  kind: ConversationKindSchema,
  updated_at_ms: z.number().int().nonnegative(),
  unread_count: z.number().int().nonnegative(),
  muted: z.boolean(),
  pinned: z.boolean(),
  last_message_preview: z.string().optional(),
  capabilities: ConversationCapabilitiesSchema,
  ext: ExtBagSchema.optional(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const MessageContentTypeSchema = z.enum([
  "text",
  "rich_text",
  "image",
  "file",
  "audio",
  "video",
  "card",
  "system",
  "other",
]);
export type MessageContentType = z.infer<typeof MessageContentTypeSchema>;

export const MessageStatusSchema = z.enum([
  "normal",
  "edited",
  "recalled",
  "deleted",
]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const MessageSchema = z.object({
  urn: UrnSchema,
  conversation_urn: UrnSchema,
  source_id: z.string().min(1),
  native_id: z.string().min(1),
  sender: ActorRefSchema,
  is_mine: z.boolean(),
  timestamp_ms: z.number().int().nonnegative(),
  content_type: MessageContentTypeSchema,
  /** Every rich/card/non-text payload must degrade to readable text here. */
  text: z.string(),
  reply_to_urn: UrnSchema.nullable().optional(),
  thread_urn: UrnSchema.nullable().optional(),
  attachments: z.array(AttachmentRefSchema).optional(),
  status: MessageStatusSchema,
  ext: ExtBagSchema.optional(),
});
export type Message = z.infer<typeof MessageSchema>;

export const ContextEventTypeSchema = z.enum([
  "message.created",
  "message.updated",
  "conversation.updated",
  "item.upserted",
  "driver.health",
  "action.state_changed",
]);
export type ContextEventType = z.infer<typeof ContextEventTypeSchema>;

/**
 * Event envelope with the gateway-assigned globally monotonic `seq`.
 * `payload` carries the event-specific body (e.g. a serialized Message or
 * Conversation) and arbitrary unknown keys are preserved losslessly.
 */
export const ContextEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  /** Plugin-side idempotency event id used for gateway deduplication. */
  event_id: z.string().min(1),
  source_id: z.string().min(1),
  driver_id: z.string().min(1),
  type: ContextEventTypeSchema,
  timestamp_ms: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()),
});
export type ContextEvent = z.infer<typeof ContextEventSchema>;

/**
 * Validate that a batch of events carries strictly increasing `seq` values
 * (`events[i].seq > events[i - 1].seq`). Mirrors the Rust
 * `validate_event_sequence`; the gateway calls this before persisting a
 * pulled batch so `after_seq` replay is lossless.
 *
 * Returns the list of problems (empty = valid).
 */
export function validateEventSequence(events: readonly ContextEvent[]): string[] {
  const problems: string[] = [];
  for (let i = 1; i < events.length; i += 1) {
    const previous = events[i - 1];
    const current = events[i];
    if (!previous || !current) continue;
    if (current.seq <= previous.seq) {
      problems.push(
        `context_event seq must be strictly increasing: ${previous.seq} followed by ${current.seq}`,
      );
    }
  }
  return problems;
}

/** Opaque pagination cursor. Clients must treat it as an unreadable string. */
export const PageCursorSchema = z.string().min(1);
export type PageCursor = z.infer<typeof PageCursorSchema>;

export interface Page<T> {
  items: T[];
  next_cursor: PageCursor | null;
  has_more: boolean;
}

/** Build the canonical `{ items, next_cursor, has_more }` paged response. */
export function makePage<T>(
  items: T[],
  nextCursor: PageCursor | null = null,
  hasMore = nextCursor !== null,
): Page<T> {
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

/** Paged response schema factory — never forget `next_cursor`/`has_more` again. */
export function pageSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    next_cursor: PageCursorSchema.nullable(),
    has_more: z.boolean(),
  });
}

/** Pagination input shared by list/query requests. */
export const PageRequestSchema = z.object({
  cursor: PageCursorSchema.nullable().optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
export type PageRequest = z.infer<typeof PageRequestSchema>;

// ---------------------------------------------------------------------------
// Standard read.* RPC methods (§2.4)
// ---------------------------------------------------------------------------

export const ReadConversationsListRequestSchema = z.object({
  query: z.string().optional(),
  kind: ConversationKindSchema.optional(),
  cursor: PageCursorSchema.nullable().optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
export type ReadConversationsListRequest = z.infer<
  typeof ReadConversationsListRequestSchema
>;

export const ReadConversationsListResponseSchema = pageSchema(ConversationSchema);
export type ReadConversationsListResponse = z.infer<
  typeof ReadConversationsListResponseSchema
>;

export const ReadMessagesListRequestSchema = z
  .object({
    conversation_id: z.string().min(1),
    before_cursor: PageCursorSchema.nullable().optional(),
    after_cursor: PageCursorSchema.nullable().optional(),
    limit: z.number().int().min(1).max(500).default(50),
  })
  .refine(
    (value) => !(value.before_cursor && value.after_cursor),
    "before_cursor and after_cursor are mutually exclusive",
  );
export type ReadMessagesListRequest = z.infer<typeof ReadMessagesListRequestSchema>;

export const ReadMessagesListResponseSchema = pageSchema(MessageSchema);
export type ReadMessagesListResponse = z.infer<typeof ReadMessagesListResponseSchema>;

export const ReadMessagesGetRequestSchema = z.object({
  conversation_id: z.string().min(1),
  message_id: z.string().min(1),
});
export type ReadMessagesGetRequest = z.infer<typeof ReadMessagesGetRequestSchema>;

export const ReadMessagesGetResponseSchema = z.object({ message: MessageSchema });
export type ReadMessagesGetResponse = z.infer<typeof ReadMessagesGetResponseSchema>;

export const ReadActorsSearchRequestSchema = z.object({
  query: z.string(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type ReadActorsSearchRequest = z.infer<
  typeof ReadActorsSearchRequestSchema
>;

export const ReadActorsSearchResponseSchema = z.object({
  items: z.array(ActorRefSchema),
});
export type ReadActorsSearchResponse = z.infer<
  typeof ReadActorsSearchResponseSchema
>;

export const ReadMediaFetchRequestSchema = z.object({
  media_ref: z.string().min(1),
  max_bytes: z.number().int().min(1).optional(),
});
export type ReadMediaFetchRequest = z.infer<typeof ReadMediaFetchRequestSchema>;

export const ReadMediaFetchResponseSchema = z
  .object({
    mime_type: z.string().min(1),
    data_base64: z.string().optional(),
    local_path: z.string().optional(),
    /** Decoded size of the returned media payload in bytes (when known). */
    size_bytes: z.number().int().nonnegative().optional(),
  })
  .refine(
    (value) => value.data_base64 !== undefined || value.local_path !== undefined,
    "read.media.fetch response needs data_base64 or local_path",
  );
export type ReadMediaFetchResponse = z.infer<typeof ReadMediaFetchResponseSchema>;

export const ReadItemsQueryRequestSchema = z.object({
  query: z.string().default(""),
  kinds: z.array(ContextItemKindSchema).optional(),
  since_ms: z.number().int().nonnegative().optional(),
  cursor: PageCursorSchema.nullable().optional(),
  limit: z.number().int().min(1).max(500).default(50),
});
export type ReadItemsQueryRequest = z.infer<typeof ReadItemsQueryRequestSchema>;

export const ReadItemsQueryResponseSchema = pageSchema(ContextItemSchema);
export type ReadItemsQueryResponse = z.infer<typeof ReadItemsQueryResponseSchema>;

export const ReadEventsPullRequestSchema = z.object({
  after_cursor: PageCursorSchema.nullable().optional(),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ReadEventsPullRequest = z.infer<typeof ReadEventsPullRequestSchema>;

/** `read.events.pull` returns a plain array; streamed pushes use `event.emit`. */
export const ReadEventsPullResponseSchema = z.array(ContextEventSchema);
export type ReadEventsPullResponse = z.infer<typeof ReadEventsPullResponseSchema>;

/** Method name registry for the Context Read Protocol v1. */
export const CONTEXT_READ_METHODS = {
  conversationsList: "read.conversations.list",
  messagesList: "read.messages.list",
  messagesGet: "read.messages.get",
  actorsSearch: "read.actors.search",
  mediaFetch: "read.media.fetch",
  itemsQuery: "read.items.query",
  eventsPull: "read.events.pull",
} as const;
export type ContextReadMethod =
  (typeof CONTEXT_READ_METHODS)[keyof typeof CONTEXT_READ_METHODS];
