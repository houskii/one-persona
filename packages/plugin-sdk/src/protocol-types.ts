/**
 * Thin re-export of the `@one-persona/protocol` schemas/types used by the SDK,
 * so the client validation surface stays in one place.
 */
export {
  ActionResultSchema,
  ActionSpecSchema,
  ApprovalRecordSchema,
  ContextEventSchema,
  ContextItemSchema,
  JsonRpcResponseSchema,
  PluginHealthSchema,
  ReadActorsSearchResponseSchema,
  ReadConversationsListResponseSchema,
  ReadItemsQueryResponseSchema,
  ReadMediaFetchResponseSchema,
  ReadMessagesGetResponseSchema,
  ReadMessagesListResponseSchema,
  type ActionResult,
  type ActionSpec,
  type ActorRef,
  type ApprovalRecord,
  type ApprovalState,
  type ContextEvent,
  type ContextItem,
  type Conversation,
  type JsonRpcId,
  type Message,
  type Page,
  type ReadMediaFetchResponse,
} from "@one-persona/protocol";

export type { Conversation as ContextReadConversation } from "@one-persona/protocol";
