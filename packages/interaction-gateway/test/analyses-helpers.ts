/**
 * In-memory `ContextGatewayClient` + `waitFor` helper for the analyses API
 * tests (kept separate so the main `support.ts` stays focused on the gateway
 * fake).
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

export function waitFor(predicate: () => boolean, timeoutMs = 5000, intervalMs = 10): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`waitFor timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

/**
 * Fast in-memory `ContextGatewayClient` for the Orchestrator in analyses tests.
 * `listMessages` paginates newest-first with `before_cursor` = the previous
 * page's last URN, mirroring the real gateway.
 */
export class InMemoryGatewayLike {
  readonly conversations: Conversation[] = [];
  readonly messages = new Map<string, Message[]>();
  readonly memories: ContextItem[] = [];
  readonly actionRequests: Array<Record<string, unknown>> = [];
  private events: ContextEvent[] = [];
  private seq = 0;

  async pullEvents(params: { after_cursor?: string | null; limit?: number } = {}): Promise<ContextEvent[]> {
    const after = params.after_cursor ? Number.parseInt(params.after_cursor, 10) : 0;
    const limit = params.limit ?? 200;
    return this.events.filter((e) => e.seq > after).slice(0, limit);
  }

  async listConversations(): Promise<Page<Conversation>> {
    return { items: [...this.conversations], next_cursor: null, has_more: false };
  }

  async listMessages(params: {
    conversation_id: string;
    before_cursor?: string | null;
    limit?: number;
  }): Promise<Page<Message>> {
    const all = this.messages.get(params.conversation_id) ?? [];
    const sorted = [...all].sort((a, b) => b.timestamp_ms - a.timestamp_ms || (a.urn < b.urn ? -1 : a.urn > b.urn ? 1 : 0));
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

  async searchActors(): Promise<{ items: ActorRef[] }> {
    return { items: [] };
  }

  async queryItems(): Promise<Page<ContextItem>> {
    return { items: [], next_cursor: null, has_more: false };
  }

  async queryMemory(params: { query?: string; limit?: number } = {}): Promise<Page<ContextItem>> {
    const q = (params.query ?? "").toLowerCase();
    return {
      items: this.memories.filter((m) => (q === "" ? true : m.text.toLowerCase().includes(q))).slice(0, params.limit ?? 100),
      next_cursor: null,
      has_more: false,
    };
  }

  async upsertMemory(item: ContextItem): Promise<{ urn: string; stored: boolean }> {
    const idx = this.memories.findIndex((m) => m.urn === item.urn);
    if (idx === -1) this.memories.push(item);
    else this.memories[idx] = item;
    return { urn: item.urn, stored: true };
  }

  async requestAction(params: Record<string, unknown>): Promise<ActionResult> {
    this.actionRequests.push(params);
    return { outcome: "approval_required", approval_id: "appr_x", state: "pending_approval" };
  }
}
