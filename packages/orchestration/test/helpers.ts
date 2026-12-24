/**
 * Test helpers: fast in-memory `ContextGatewayClient` implementation and
 * event/message builders shared by the orchestration unit/scenario tests.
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

import type {
  ContextGatewayClient,
  ListConversationsParams,
  ListMessagesParams,
  QueryItemsParams,
  QueryMemoryParams,
  RequestActionParams,
} from "../src/gateway.js";

export interface RecordedActionRequest extends RequestActionParams {
  outcome: ActionResult;
  calls: number;
}

/**
 * In-memory `ContextGatewayClient` for unit/scenario tests. Records every
 * `requestAction` call and lets each test supply a custom policy outcome
 * (deny / approval_required / accepted) per source.
 */
export class InMemoryGateway implements ContextGatewayClient {
  readonly events: ContextEvent[] = [];
  readonly memories: ContextItem[] = [];
  readonly conversations: Conversation[] = [];
  readonly messages = new Map<string, Message[]>();
  readonly actionRequests: RequestActionParams[] = [];
  readonly byIdempotencyKey = new Map<string, ActionResult>();
  policy: (params: RequestActionParams) => ActionResult = () => ({
    outcome: "approval_required",
    approval_id: `appr_${Math.random().toString(36).slice(2, 10)}`,
    state: "pending_approval",
    error: undefined,
  });
  /** Optional hook invoked on every requestAction (assert no approve calls). */
  onRequestAction?: (params: RequestActionParams) => void;
  private seq = 0;

  appendEvent(event: Omit<ContextEvent, "seq">): ContextEvent {
    const full: ContextEvent = { ...event, seq: ++this.seq };
    this.events.push(full);
    return full;
  }

  async pullEvents(params: { after_cursor?: string | null; limit?: number } = {}): Promise<ContextEvent[]> {
    const after = params.after_cursor ? Number.parseInt(params.after_cursor, 10) : 0;
    const limit = params.limit ?? 200;
    return this.events.filter((e) => e.seq > after).slice(0, limit);
  }

  async listConversations(_params: ListConversationsParams = {}): Promise<Page<Conversation>> {
    return { items: [...this.conversations], next_cursor: null, has_more: false };
  }

  /**
   * Newest-first cursor pagination mirroring the real gateway: messages are
   * ordered by `timestamp_ms` descending; `before_cursor` is an opaque cursor
   * (the previous page's `next_cursor`), and `next_cursor` is the last
   * returned message's URN when more older messages remain.
   */
  async listMessages(params: ListMessagesParams): Promise<Page<Message>> {
    const items = this.messages.get(params.conversation_id) ?? [];
    const sorted = [...items].sort((a, b) => b.timestamp_ms - a.timestamp_ms || (a.urn < b.urn ? -1 : a.urn > b.urn ? 1 : 0));
    let startIdx = 0;
    if (params.before_cursor) {
      const idx = sorted.findIndex((m) => m.urn === params.before_cursor);
      startIdx = idx === -1 ? sorted.length : idx + 1;
    }
    const limit = params.limit ?? sorted.length;
    const page = sorted.slice(startIdx, startIdx + limit);
    const hasMore = startIdx + page.length < sorted.length;
    const last = page[page.length - 1];
    return { items: page, next_cursor: hasMore && last ? last.urn : null, has_more: hasMore };
  }

  async getMessage(params: { conversation_id: string; message_id: string }): Promise<{ message: Message }> {
    const all = this.messages.get(params.conversation_id) ?? [];
    const found = all.find((m) => m.native_id === params.message_id || m.urn === params.message_id);
    if (!found) throw new Error(`message not found: ${params.message_id}`);
    return { message: found };
  }

  async searchActors(_params: { query: string; limit?: number }): Promise<{ items: ActorRef[] }> {
    return { items: [] };
  }

  async queryItems(_params?: QueryItemsParams): Promise<Page<ContextItem>> {
    return { items: [], next_cursor: null, has_more: false };
  }

  async queryMemory(params: QueryMemoryParams = {}): Promise<Page<ContextItem>> {
    return { items: this.queryMemoriesSync(params), next_cursor: null, has_more: false };
  }

  /** Synchronous substring search mirroring the in-memory store (tests). */
  queryMemoriesSync(params: { query?: string; kinds?: string[]; limit?: number } = {}): ContextItem[] {
    const q = (params.query ?? "").toLowerCase();
    return this.memories
      .filter((m) => (q === "" ? true : m.text.toLowerCase().includes(q) || (m.title ?? "").toLowerCase().includes(q)))
      .slice(0, params.limit ?? 100);
  }

  async upsertMemory(item: ContextItem): Promise<{ urn: string; stored: boolean }> {
    const idx = this.memories.findIndex((m) => m.urn === item.urn);
    if (idx === -1) this.memories.push(item);
    else this.memories[idx] = item;
    return { urn: item.urn, stored: true };
  }

  async requestAction(params: RequestActionParams): Promise<ActionResult> {
    this.actionRequests.push({ ...params });
    this.onRequestAction?.(params);
    // Deterministic idempotency: same key returns the first outcome.
    const existing = this.byIdempotencyKey.get(params.idempotency_key);
    if (existing) return existing;
    const result = this.policy(params);
    this.byIdempotencyKey.set(params.idempotency_key, result);
    return result;
  }

  /** Spy surface: ensure the orchestrator never calls these (they must not exist). */
  get forbiddenMethods(): string[] {
    const obj = this as unknown as Record<string, unknown>;
    return ["call", "approveAction", "rejectAction"].filter((k) => typeof obj[k] === "function");
  }
}

export function makeMessage(input: {
  sourceId: string;
  nativeId: string;
  conversationNativeId?: string;
  text: string;
  sender?: { id: string; name: string };
  isMine?: boolean;
  timestampMs?: number;
}): Message {
  const convNative = input.conversationNativeId ?? "conv-1";
  const sender = input.sender ?? { id: `u_${input.sourceId}_1`, name: `User ${input.sourceId}` };
  return {
    urn: `op://${input.sourceId}/message/${input.nativeId}`,
    conversation_urn: `op://${input.sourceId}/conversation/${convNative}`,
    source_id: input.sourceId,
    native_id: input.nativeId,
    sender: { id: sender.id, name: sender.name },
    is_mine: input.isMine ?? false,
    timestamp_ms: input.timestampMs ?? 1_735_000_000_000,
    content_type: "text",
    text: input.text,
    status: "normal",
  };
}

export function makeMessageEvent(input: {
  eventId: string;
  sourceId: string;
  message: Message;
  type?: "message.created" | "message.updated";
  timestampMs?: number;
}): Omit<ContextEvent, "seq"> {
  return {
    event_id: input.eventId,
    source_id: input.sourceId,
    driver_id: `mock-${input.sourceId}`,
    type: input.type ?? "message.created",
    timestamp_ms: input.timestampMs ?? input.message.timestamp_ms,
    payload: { ...input.message },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 10): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}
