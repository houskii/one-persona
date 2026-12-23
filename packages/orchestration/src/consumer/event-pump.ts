/**
 * Shared `EventPump`: consumes `op-contextd`'s monotonic `seq` stream via
 * `read.events.pull` with an `after_seq` cursor.
 *
 * Correctness invariants:
 *  - `lastSeq` and seen `event_id`s are persisted to `stateDir/cursor.json`
 *    atomically AFTER the downstream handlers for a batch all succeed. If any
 *    handler throws, the batch is retried on the next tick (at-least-once).
 *  - Deduplicates by `event_id` and by `seq <= lastSeq` (so a replay of old
 *    events is a no-op, including after restart from the same stateDir).
 *  - Graceful start/stop; polls on an interval.
 *  - Fans out to registered subscribers (`curator`, `webhooks`, `auto-reply`,
 *    `scheduler` triggers). A subscriber with `critical: true` (default) that
 *    throws blocks cursor advancement so its events are redelivered.
 */
import { statePath, readJsonFile, writeJsonAtomic } from "../util/state-file.js";
import type { ContextEvent } from "@one-persona/protocol";
import type { ContextGatewayClient } from "../gateway.js";

export interface EventCursorState {
  version: 1;
  lastSeq: number;
  /** Bounded recent event ids (dedupe window across restarts). */
  seenEventIds: string[];
  updatedAtMs: number;
}

export interface EventPumpSubscriber {
  /** Stable subscriber name (curator, webhooks, auto-reply, scheduler). */
  name: string;
  /**
   * Handle a batch of new (already deduplicated, ordered) events. Chain of
   * responsibility: the pump awaits each subscriber in registration order.
   */
  onEvents: (events: ContextEvent[]) => void | Promise<void>;
  /**
   * When true (default), a thrown error from `onEvents` aborts the batch before
   * the cursor advances so the batch is retried. Set false for best-effort
   * listeners (e.g. pure observers).
   */
  critical?: boolean;
}

export interface EventPumpOptions {
  gateway: ContextGatewayClient;
  stateDir: string;
  /** Poll interval (ms), default 250. */
  pollIntervalMs?: number;
  /** Max events per `read.events.pull` request (default 200). */
  batchSize?: number;
  /** Max event ids kept in the dedupe window (default 2000). */
  dedupeWindow?: number;
  /** Optional initial cursor when no cursor file exists (default 0). */
  initialSeq?: number;
  /** Injectable clock (tests). */
  now?: () => number;
}

const CURSOR_FILE = "cursor.json";
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_DEDUPE_WINDOW = 2000;

export class EventPump {
  private readonly gateway: ContextGatewayClient;
  private readonly cursorPath: string;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly dedupeWindow: number;
  private readonly now: () => number;

  private readonly subscribers: EventPumpSubscriber[] = [];
  private readonly seenEventIds: string[] = [];
  private readonly seenEventIdSet = new Set<string>();
  private lastSeq = 0;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private generation = 0;
  private inflight: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(options: EventPumpOptions) {
    this.gateway = options.gateway;
    this.cursorPath = statePath(options.stateDir, CURSOR_FILE);
    this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
    this.dedupeWindow = Math.max(1, options.dedupeWindow ?? DEFAULT_DEDUPE_WINDOW);
    this.now = options.now ?? (() => Date.now());
    this.loadCursor(options.initialSeq ?? 0);
  }

  /** Register a fan-out subscriber. Returns an unsubscribe function. */
  subscribe(subscriber: EventPumpSubscriber): () => void {
    this.subscribers.push(subscriber);
    return () => {
      const idx = this.subscribers.indexOf(subscriber);
      if (idx !== -1) this.subscribers.splice(idx, 1);
    };
  }

  getLastSeq(): number {
    return this.lastSeq;
  }

  isRunning(): boolean {
    return this.running;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  /** Start polling (idempotent). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation += 1;
    this.scheduleNext(0);
  }

  /** Stop polling and await any in-flight poll cycle. */
  async stop(): Promise<void> {
    this.running = false;
    this.generation += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      try {
        await this.inflight;
      } catch {
        /* ignore */
      }
      this.inflight = null;
    }
  }

  /**
   * Run one poll cycle now: pull events after `lastSeq`, deduplicate, fan out
   * to subscribers, then persist the cursor. Returns the events delivered to
   * subscribers. Safe to call manually in tests.
   */
  async pollOnce(): Promise<ContextEvent[]> {
    if (this.polling) return [];
    this.polling = true;
    try {
      const out = await this.pollLoop();
      this.lastError = null;
      return out;
    } catch (err) {
      this.lastError = (err as Error).message;
      throw err;
    } finally {
      this.polling = false;
    }
  }

  private async pollLoop(): Promise<ContextEvent[]> {
    const delivered: ContextEvent[] = [];
    // Drain all available pages in this cycle (bounded by pagination).
    for (;;) {
      const raw = await this.gateway.pullEvents({
        after_cursor: this.lastSeq > 0 ? String(this.lastSeq) : null,
        limit: this.batchSize,
      });
      if (raw.length === 0) break;
      const fresh = this.dedupe(raw);
      if (fresh.length === 0) {
        // Only duplicates came back; nothing to deliver. Avoid infinite loop.
        break;
      }
      await this.fanOut(fresh);
      // Persist only AFTER every critical subscriber succeeded.
      const maxSeq = fresh[fresh.length - 1]!.seq;
      if (maxSeq > this.lastSeq) this.lastSeq = maxSeq;
      this.rememberIds(fresh.map((e) => e.event_id));
      this.persistCursor();
      delivered.push(...fresh);
      if (raw.length < this.batchSize) break;
    }
    return delivered;
  }

  private dedupe(raw: ContextEvent[]): ContextEvent[] {
    const out: ContextEvent[] = [];
    const localIds = new Set<string>();
    // Sort defensively, keeping the stream monotonic.
    const sorted = [...raw].sort((a, b) => a.seq - b.seq);
    for (const event of sorted) {
      if (event.seq <= this.lastSeq) continue;
      if (this.seenEventIdSet.has(event.event_id)) continue;
      if (localIds.has(event.event_id)) continue;
      localIds.add(event.event_id);
      out.push(event);
    }
    return out;
  }

  private async fanOut(events: ContextEvent[]): Promise<void> {
    for (const subscriber of this.subscribers) {
      const critical = subscriber.critical !== false;
      try {
        await subscriber.onEvents(events);
      } catch (err) {
        if (critical) throw err;
        // Best-effort subscribers never block the cursor.
        // eslint-disable-next-line no-console
        console.warn(`[event-pump] subscriber ${subscriber.name} failed: ${(err as Error).message}`);
      }
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    const gen = this.generation;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.running || gen !== this.generation) return;
      this.inflight = (async () => {
        try {
          await this.pollOnce();
          this.lastError = null;
        } catch (err) {
          this.lastError = (err as Error).message;
        } finally {
          this.inflight = null;
        }
        if (this.running && gen === this.generation) this.scheduleNext(this.pollIntervalMs);
      })();
    }, delayMs);
    this.timer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Cursor persistence
  // -------------------------------------------------------------------------

  private loadCursor(defaultSeq: number): void {
    const state = readJsonFile<EventCursorState>(this.cursorPath);
    if (!state || typeof state.lastSeq !== "number" || !Number.isFinite(state.lastSeq)) {
      this.lastSeq = Math.max(0, defaultSeq);
      return;
    }
    this.lastSeq = Math.max(0, Math.trunc(state.lastSeq));
    if (Array.isArray(state.seenEventIds)) {
      for (const id of state.seenEventIds) {
        if (typeof id === "string" && !this.seenEventIdSet.has(id)) {
          this.seenEventIds.push(id);
          this.seenEventIdSet.add(id);
        }
      }
      this.trimSeenIds();
    }
  }

  private rememberIds(ids: string[]): void {
    for (const id of ids) {
      if (this.seenEventIdSet.has(id)) continue;
      this.seenEventIds.push(id);
      this.seenEventIdSet.add(id);
    }
    this.trimSeenIds();
  }

  private trimSeenIds(): void {
    while (this.seenEventIds.length > this.dedupeWindow) {
      const evicted = this.seenEventIds.shift();
      if (evicted !== undefined) this.seenEventIdSet.delete(evicted);
    }
  }

  private persistCursor(): void {
    const state: EventCursorState = {
      version: 1,
      lastSeq: this.lastSeq,
      seenEventIds: this.seenEventIds,
      updatedAtMs: this.now(),
    };
    writeJsonAtomic(this.cursorPath, state);
  }
}
