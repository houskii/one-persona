/**
 * Typed in-process event bus for L3 orchestration domain events.
 *
 * Phase 4's `/api/v1/stream` (L2 interaction gateway) subscribes here and
 * maps frames onto the `StreamTopic` channels: `analysis`, `agent`,
 * `approval`, `health` (plus `scheduler`/custom domains).
 */
import type { StreamTopic } from "@one-persona/protocol";

export type OrchestrationEventTopic =
  | "analysis"
  | "agent"
  | "approval"
  | "scheduler"
  | "webhook"
  | "context"
  | "health";

export interface OrchestrationEvent<T = unknown> {
  /** Namespaced event name, e.g. `analysis.digest.created`. */
  type: string;
  topic: OrchestrationEventTopic;
  /** Monotonic bus sequence (process-local). */
  seq: number;
  timestampMs: number;
  payload: T;
}

export type OrchestrationEventListener<T = unknown> = (
  event: OrchestrationEvent<T>,
) => void | Promise<void>;

/** Map an orchestration topic to the protocol's `StreamTopic` enum. */
export function toStreamTopic(topic: OrchestrationEventTopic): StreamTopic | null {
  switch (topic) {
    case "analysis":
    case "agent":
    case "approval":
    case "context":
    case "health":
      return topic;
    default:
      return null;
  }
}

export class OrchestrationEventBus {
  private seq = 0;
  private readonly listeners = new Map<string, Set<OrchestrationEventListener>>();
  private readonly anyListeners = new Set<OrchestrationEventListener>();

  /** Publish an event to all matching type/prefix/wildcard listeners. */
  emit<T = unknown>(
    type: string,
    topic: OrchestrationEventTopic,
    payload: T,
    timestampMs: number = Date.now(),
  ): OrchestrationEvent<T> {
    const event: OrchestrationEvent<T> = {
      type,
      topic,
      seq: ++this.seq,
      timestampMs,
      payload,
    };
    const targets = new Set<OrchestrationEventListener>();
    this.collectListeners(type, targets);
    for (const listener of targets) {
      void this.invoke(listener, event);
    }
    return event;
  }

  /** Subscribe to an exact type (`analysis.digest.created`), prefix (`analysis.*`), or `*`. */
  on<T = unknown>(pattern: string, listener: OrchestrationEventListener<T>): () => void {
    let set = this.listeners.get(pattern);
    if (!set) {
      set = new Set();
      this.listeners.set(pattern, set);
    }
    set.add(listener as OrchestrationEventListener);
    return () => {
      set!.delete(listener as OrchestrationEventListener);
    };
  }

  /** Subscribe to every event on the bus. */
  onAny(listener: OrchestrationEventListener): () => void {
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  /** Subscribe to one topic channel. */
  onTopic(topic: OrchestrationEventTopic, listener: OrchestrationEventListener): () => void {
    const handler: OrchestrationEventListener = (event) => {
      if (event.topic === topic) return listener(event);
      return undefined;
    };
    return this.onAny(handler);
  }

  removeAllListeners(): void {
    this.listeners.clear();
    this.anyListeners.clear();
  }

  private collectListeners(type: string, out: Set<OrchestrationEventListener>): void {
    for (const listener of this.anyListeners) out.add(listener);
    const exact = this.listeners.get(type);
    if (exact) for (const listener of exact) out.add(listener);
    const wildcard = this.listeners.get("*");
    if (wildcard) for (const listener of wildcard) out.add(listener);
    // Prefix subscriptions like `analysis.*`.
    const dot = type.indexOf(".");
    if (dot !== -1) {
      const prefix = `${type.slice(0, dot)}.*`;
      const prefixSet = this.listeners.get(prefix);
      if (prefixSet) for (const listener of prefixSet) out.add(listener);
    }
  }

  private async invoke(listener: OrchestrationEventListener, event: OrchestrationEvent): Promise<void> {
    try {
      await listener(event);
    } catch {
      // Listeners must never break the producer; the event is best-effort fanout.
    }
  }
}
