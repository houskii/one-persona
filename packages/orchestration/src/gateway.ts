/**
 * `ContextGatewayClient` — the ONLY gateway surface L3 orchestration is allowed
 * to touch. It is a strict, read/propose-only subset of
 * `@one-persona/plugin-sdk`'s `ContextdClient`:
 *
 *  - reads: `pullEvents`, `listConversations`, `listMessages`, `getMessage`,
 *    `searchActors`, `queryItems`, `queryMemory`
 *  - memory writes: `upsertMemory` (curator digests only)
 *  - write intents: `requestAction` (proposals ONLY — `actions.approve` /
 *    `actions.reject` are deliberately NOT part of this interface so agents
 *    and auto-reply can never bypass L4's policy gate).
 *
 * `ContextdClient` structurally implements this interface, so production wires
 * the real gateway while unit tests can use a fast in-memory implementation.
 */
import type {
  ActionResult,
  ActorRef,
  ContextEvent,
  ContextItem,
  Conversation,
  Message,
  Page,
} from "@one-persona/protocol";

export interface PullEventsParams {
  since_ms?: number;
  until_ms?: number;
  after_cursor?: string | null;
  limit?: number;
}

export interface ListConversationsParams {
  source_id?: string;
  query?: string;
  kind?: string;
  cursor?: string | null;
  limit?: number;
}

export interface ListMessagesParams {
  source_id?: string;
  conversation_id: string;
  before_cursor?: string | null;
  after_cursor?: string | null;
  limit?: number;
}

export interface GetMessageParams {
  source_id?: string;
  conversation_id: string;
  message_id: string;
}

export interface SearchActorsParams {
  source_id?: string;
  query: string;
  limit?: number;
}

export interface QueryItemsParams {
  source_id?: string;
  query?: string;
  kinds?: string[];
  since_ms?: number;
  cursor?: string | null;
  limit?: number;
}

export interface QueryMemoryParams {
  query?: string;
  kinds?: string[];
  since_ms?: number;
  cursor?: string | null;
  limit?: number;
}

export interface RequestActionParams {
  source_id: string;
  action: string;
  args?: Record<string, unknown>;
  idempotency_key: string;
  requested_by?: string;
  approval_id?: string;
}

/**
 * Structural subset of `ContextdClient`. Note: `call()` is intentionally NOT
 * exposed — L3 can never issue arbitrary RPCs (e.g. `actions.approve`).
 */
export interface ContextGatewayClient {
  pullEvents(params?: PullEventsParams): Promise<ContextEvent[]>;
  listConversations(params?: ListConversationsParams): Promise<Page<Conversation>>;
  listMessages(params: ListMessagesParams): Promise<Page<Message>>;
  getMessage(params: GetMessageParams): Promise<{ message: Message }>;
  searchActors(params: SearchActorsParams): Promise<{ items: ActorRef[] }>;
  queryItems(params?: QueryItemsParams): Promise<Page<ContextItem>>;
  queryMemory(params?: QueryMemoryParams): Promise<Page<ContextItem>>;
  upsertMemory(item: ContextItem): Promise<{ urn: string; stored: boolean }>;
  requestAction(params: RequestActionParams): Promise<ActionResult>;
}

/**
 * Runtime guard: verify the object satisfies the L3 gateway surface.
 *
 * The L3 code only ever types its gateway reference as `ContextGatewayClient`
 * (which has no `approveAction` / `rejectAction` / `call`), so it cannot
 * approve or bypass the policy gate. The real `ContextdClient` does expose
 * those methods for L2 (`op-server`) use, so we accept it structurally here;
 * `hasApproveBypass()` reports whether the object carries approval methods so
 * wiring can be audited.
 */
export function assertGatewayClientShape(client: unknown): asserts client is ContextGatewayClient {
  const obj = client as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object") {
    throw new TypeError("ContextGatewayClient must be an object");
  }
  const required = [
    "pullEvents",
    "listConversations",
    "listMessages",
    "getMessage",
    "searchActors",
    "queryItems",
    "queryMemory",
    "upsertMemory",
    "requestAction",
  ] as const;
  for (const name of required) {
    if (typeof obj[name] !== "function") {
      throw new TypeError(`ContextGatewayClient missing method: ${name}`);
    }
  }
}

/** True when the wired client also exposes approve/reject/call methods (e.g. a full ContextdClient). */
export function hasApproveBypass(client: unknown): boolean {
  const obj = client as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object") return false;
  return ["approveAction", "rejectAction", "call"].some((name) => typeof obj[name] === "function");
}
