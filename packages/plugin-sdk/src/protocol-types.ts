/**
 * Thin re-export of the `@one-persona/protocol` schemas/types used by the SDK,
 * so the client validation surface stays in one place.
 */
export {
  ActionResultSchema,
  ApprovalRecordSchema,
  ContextEventSchema,
  ContextItemSchema,
  JsonRpcResponseSchema,
  PluginHealthSchema,
  type ActionResult,
  type ActionSpec,
  type ActorRef,
  type ApprovalRecord,
  type ApprovalState,
  type ContextEvent,
  type ContextItem,
  type JsonRpcId,
  type Message,
  type Page,
} from "@one-persona/protocol";

export type { Conversation as ContextReadConversation } from "@one-persona/protocol";
