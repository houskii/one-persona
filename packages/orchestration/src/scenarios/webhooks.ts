/**
 * Webhooks — signed, retried, persisted delivery of orchestration events.
 *
 * - Subscription registry persisted in `stateDir/webhooks.json` (atomic
 *   temp+rename, 0600).
 * - HMAC-SHA256 signing over `${timestampMs}.${rawBody}` exposed as
 *   `X-OnePersona-Signature-256: sha256=<hex>`, alongside
 *   `X-OnePersona-Timestamp`, `X-OnePersona-Event-Id`, `X-OnePersona-Delivery-Id`.
 * - SSRF/safety guard (enabled by default) rejecting non-http(s) schemes and
 *   loopback/private/link-local addresses; tests can opt out or inject a
 *   custom `fetch` and allowlist loopback hosts.
 * - Bounded exponential backoff retries: 5xx / network errors / 429 retry up
 *   to `maxRetries`; other 4xx are terminal (no retry).
 * - Delivery log persisted with SANITIZED error messages: secrets and raw
 *   response bodies are NEVER stored or logged.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { OrchestrationEventBus, type OrchestrationEvent } from "../util/bus.js";
import { readJsonFile, statePath, writeJsonAtomic } from "../util/state-file.js";
import type { ContextEvent } from "@one-persona/protocol";

export interface WebhookSubscription {
  id: string;
  url: string;
  /** HMAC signing secret (never logged). */
  secret: string;
  /** Event names to deliver; `["*"]` matches all. */
  eventTypes: string[];
  /** Optional logical source filter (context events + event payload sourceIds). */
  sourceIds?: string[];
  enabled: boolean;
  /** Max retry attempts after the first failure (default 3). */
  maxRetries: number;
  /** Per-attempt request timeout (ms, default 10_000). */
  timeoutMs: number;
}

export interface WebhookDelivery {
  id: string;
  subscriptionId: string;
  eventId: string;
  eventType: string;
  url: string;
  status: "pending" | "delivered" | "failed" | "retrying";
  attempts: number;
  createdAtMs: number;
  updatedAtMs: number;
  lastAttemptAtMs?: number;
  lastStatusCode?: number;
  lastError?: string;
  nextAttemptAtMs?: number;
  /** Populated on terminal success/failure. */
  completedAtMs?: number;
}

export interface WebhookDeliveryAttempt {
  attempt: number;
  atMs: number;
  statusCode?: number;
  ok: boolean;
  error?: string;
}

export interface WebhookStateFile {
  version: 1;
  updatedAtMs: number;
  subscriptions: WebhookSubscription[];
  deliveries: WebhookDelivery[];
  attempts: Record<string, WebhookDeliveryAttempt[]>;
}

export interface WebhookDispatchEvent {
  eventId: string;
  eventType: string;
  timestampMs: number;
  payload: Record<string, unknown>;
  sourceId?: string;
}

export interface WebhookDispatcherOptions {
  stateDir: string;
  bus?: OrchestrationEventBus;
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
  /** Enable SSRF guard (default true). Ignored when a custom `fetch` is set AND `ssrfGuard` is explicitly false. */
  ssrfGuard?: boolean;
  /** Allow loopback/private addresses for explicitly listed hosts (tests / local receivers). */
  allowPrivateNetworks?: boolean;
  /** Extra hostnames explicitly allowed through the SSRF guard. */
  allowedHosts?: string[];
  /** Base retry delay in ms (default 200; exponential 2^attempt with jitter-free cap). */
  baseRetryDelayMs?: number;
  /** Max retry delay cap in ms (default 30_000). */
  maxRetryDelayMs?: number;
  /** Max delivery log entries retained (default 500). */
  maxDeliveries?: number;
  /** Injectable clock. */
  now?: () => number;
  /** Injectable DNS resolver for the SSRF guard. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

const WEBHOOKS_FILE = "webhooks.json";
const DEFAULT_MAX_DELIVERIES = 500;
const DEFAULT_RETRY_BASE_MS = 200;
const DEFAULT_RETRY_CAP_MS = 30_000;

/** Build the canonical HMAC-SHA256 signature hex over `${timestampMs}.${rawBody}`. */
export function computeWebhookSignature(secret: string, timestampMs: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampMs}.${rawBody}`).digest("hex");
}

export function webhookSignatureHeader(secret: string, timestampMs: number, rawBody: string): string {
  return `sha256=${computeWebhookSignature(secret, timestampMs, rawBody)}`;
}

/** Constant-time verification helper exposed for receivers/tests. */
export function verifyWebhookSignature(
  secret: string,
  timestampMs: number,
  rawBody: string,
  signatureHeader: string,
): boolean {
  const expected = `sha256=${computeWebhookSignature(secret, timestampMs, rawBody)}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

/**
 * Parse an IPv6 literal into its 8 16-bit groups. Handles the `::` ellipsis
 * and an embedded dotted-quad IPv4 tail (`::ffff:10.0.0.1`) in BOTH the
 * textual and the canonical hex-group form Node's `URL` produces
 * (`::ffff:a00:1`, `0:0:0:0:0:ffff:a9fe:a9fe`). Returns null when `ip` is not
 * a valid IPv6 literal.
 */
function parseIPv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().trim();
  // Strip a zone identifier (`fe80::1%en0`) and surrounding brackets.
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  text = text.replace(/^\[|\]$/g, "");
  if (text === "") return null;
  // Embedded dotted-quad tail (e.g. `::ffff:10.0.0.1` or `0:0:0:0:0:ffff:10.0.0.1`)
  // -> replace the dotted quad with its two hex groups before expansion.
  let v4Groups: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const afterLastColon = lastColon === -1 ? text : text.slice(lastColon + 1);
  if (afterLastColon.includes(".")) {
    if (lastColon === -1) return null;
    const parts = afterLastColon.split(".");
    if (parts.length !== 4) return null;
    const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number.parseInt(p, 10) : NaN));
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
    v4Groups = [
      ((octets[0]! << 8) | octets[1]!) & 0xffff,
      ((octets[2]! << 8) | octets[3]!) & 0xffff,
    ];
    text = `${text.slice(0, lastColon + 1)}${v4Groups[0]!.toString(16)}:${v4Groups[1]!.toString(16)}`;
  }
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const out: number[] = [];
    for (const p of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };
  const doubleColon = text.indexOf("::");
  let groups: number[];
  if (doubleColon === -1) {
    const side = parseSide(text);
    if (!side) return null;
    groups = side;
  } else {
    if (text.indexOf("::", doubleColon + 2) !== -1) return null; // at most one `::`
    const head = parseSide(text.slice(0, doubleColon));
    const tail = parseSide(text.slice(doubleColon + 2));
    if (!head || !tail) return null;
    const explicit = head.length + tail.length;
    if (explicit > 7) return null;
    groups = [...head, ...new Array<number>(8 - explicit).fill(0), ...tail];
  }
  return groups.length === 8 ? groups : null;
}

function ipv4FromGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** True when `ip` is a loopback/private/link-local/reserved address (IPv4 or IPv6). */
function isPrivateIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) {
    const groups = parseIPv6Groups(ip);
    if (!groups) return true; // unparseable literal: fail closed
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
    // Unspecified `::` and loopback `::1`.
    if (groups.every((g) => g === 0)) return true;
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
    // fc00::/7 (unique local: fc00-fdff) and fe80::/10 (link-local: fe80-febf).
    if ((g0 & 0xfe00) === 0xfc00) return true;
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // ff00::/8 multicast.
    if ((g0 & 0xff00) === 0xff00) return true;
    // IPv4-mapped `::ffff:0:0/96` (dotted-quad OR hex-group form, e.g.
    // `::ffff:a00:1` or `0:0:0:0:0:ffff:7f00:1`): extract the 4 octets and
    // run the IPv4 check.
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateIPv4(ipv4FromGroups(g6, g7));
    }
    // IPv4-compatible `::/96` (deprecated) also embeds an IPv4 address.
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIPv4(ipv4FromGroups(g6, g7));
    }
    // NAT64 well-known prefix `64:ff9b::/96` embedding a private IPv4.
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateIPv4(ipv4FromGroups(g6, g7));
    }
    return false;
  }
  return false;
}

/**
 * SSRF guard: validates scheme + resolves the hostname and rejects
 * loopback/private/link-local addresses unless explicitly allowed.
 */
export async function assertUrlSafe(
  rawUrl: string,
  options: { allowPrivateNetworks?: boolean; allowedHosts?: string[]; resolveHost?: (h: string) => Promise<string[]> } = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("invalid webhook url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported webhook scheme: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) {
    if (options.allowPrivateNetworks || options.allowedHosts?.includes(host)) return url;
    throw new Error(`webhook host blocked by SSRF guard: ${host}`);
  }
  if (options.allowPrivateNetworks || options.allowedHosts?.includes(host)) return url;
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = options.resolveHost
        ? await options.resolveHost(host)
        : (await lookup(host, { all: true })).map((r) => r.address);
    } catch {
      throw new Error(`webhook host could not be resolved: ${host}`);
    }
  }
  for (const address of addresses) {
    if (isPrivateIp(address)) {
      throw new Error(`webhook host resolves to a private address and is blocked: ${host}`);
    }
  }
  return url;
}

/** Deep-redact the persistent subscription secret from an outgoing payload. */
export function redactSecretsDeep<T>(value: T, secrets: readonly string[]): T {
  const active = secrets.filter((s) => typeof s === "string" && s.length > 0);
  if (active.length === 0) return value;
  const scrub = (input: unknown): unknown => {
    if (typeof input === "string") {
      let out = input;
      for (const secret of active) out = out.split(secret).join("***");
      return out;
    }
    if (Array.isArray(input)) return input.map((item) => scrub(item));
    if (input && typeof input === "object") {
      const result: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
        // Never forward fields that look like credentials.
        if (/^(secret|api[_-]?key|token|password|authorization)$/i.test(key)) {
          result[key] = "***";
          continue;
        }
        result[key] = scrub(val);
      }
      return result;
    }
    return input;
  };
  return scrub(value) as T;
}

/** Remove secret-looking strings / query values from an error string. */
export function sanitizeErrorText(text: string, secret?: string): string {
  let out = text;
  if (secret && secret.length > 0) out = out.split(secret).join("***");
  // Strip credential-like query params and bearer tokens.
  out = out.replace(/([?&](?:key|token|secret|sig|signature)=)[^&\s]+/gi, "$1***");
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***");
  out = out.slice(0, 300);
  return out;
}

/** Whether a status code is retryable (5xx, 429). Other 4xx are terminal. */
export function isRetryableStatus(status: number): boolean {
  if (status === 429) return true;
  return status >= 500 && status <= 599;
}

export class WebhookDispatcher {
  private readonly bus: OrchestrationEventBus;
  private readonly stateFilePath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ssrfGuard: boolean;
  private readonly allowPrivateNetworks: boolean;
  private readonly allowedHosts: string[];
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxDeliveries: number;
  private readonly now: () => number;
  private readonly resolveHost: ((h: string) => Promise<string[]>) | undefined;

  private readonly subscriptions = new Map<string, WebhookSubscription>();
  private readonly deliveries: WebhookDelivery[] = [];
  private readonly attemptsByDelivery = new Map<string, WebhookDeliveryAttempt[]>();
  private readonly inFlightTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeDeliveries = new Set<Promise<void>>();
  private readonly stoppedResolvers = new Set<() => void>();
  /** Per-attempt AbortControllers for in-flight HTTP requests (aborted on stop()). */
  private readonly activeRequests = new Set<AbortController>();
  private stopping = false;
  /** Every secret ever registered (redacts outgoing payloads + logs). */
  private readonly knownSecrets = new Set<string>();

  constructor(options: WebhookDispatcherOptions) {
    this.bus = options.bus ?? new OrchestrationEventBus();
    this.stateFilePath = statePath(options.stateDir, WEBHOOKS_FILE);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.ssrfGuard = options.ssrfGuard ?? true;
    this.allowPrivateNetworks = options.allowPrivateNetworks ?? false;
    this.allowedHosts = options.allowedHosts ?? [];
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_RETRY_BASE_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_RETRY_CAP_MS;
    this.maxDeliveries = options.maxDeliveries ?? DEFAULT_MAX_DELIVERIES;
    this.now = options.now ?? (() => Date.now());
    this.resolveHost = options.resolveHost;
    this.loadState();
  }

  // -------------------------------------------------------------------------
  // Subscription CRUD
  // -------------------------------------------------------------------------

  addSubscription(input: {
    id?: string;
    url: string;
    secret: string;
    eventTypes?: string[];
    sourceIds?: string[];
    enabled?: boolean;
    maxRetries?: number;
    timeoutMs?: number;
  }): WebhookSubscription {
    const id = input.id ?? `wh_${randomUUID().slice(0, 8)}`;
    if (this.subscriptions.has(id)) throw new Error(`webhook subscription already exists: ${id}`);
    validateSubscriptionInput(input);
    const sub: WebhookSubscription = {
      id,
      url: input.url,
      secret: input.secret,
      eventTypes: input.eventTypes && input.eventTypes.length > 0 ? [...input.eventTypes] : ["*"],
      sourceIds: input.sourceIds ? [...input.sourceIds] : undefined,
      enabled: input.enabled ?? true,
      maxRetries: input.maxRetries ?? 3,
      timeoutMs: input.timeoutMs ?? 10_000,
    };
    this.subscriptions.set(id, sub);
    this.knownSecrets.add(sub.secret);
    this.persist();
    this.bus.emit("webhook.subscription.added", "webhook", { subscription: publicSubscription(sub) });
    return { ...sub };
  }

  updateSubscription(
    id: string,
    patch: Partial<Pick<WebhookSubscription, "url" | "secret" | "eventTypes" | "sourceIds" | "enabled" | "maxRetries" | "timeoutMs">>,
  ): WebhookSubscription {
    const sub = this.subscriptions.get(id);
    if (!sub) throw new Error(`unknown webhook subscription: ${id}`);
    const merged = { ...sub, ...patch };
    validateSubscriptionInput(merged);
    this.subscriptions.set(id, merged);
    this.knownSecrets.add(merged.secret);
    this.persist();
    return { ...merged };
  }

  removeSubscription(id: string): boolean {
    const existed = this.subscriptions.delete(id);
    if (existed) this.persist();
    return existed;
  }

  /** List subscriptions with `secret` redacted (never surfaced by default). */
  listSubscriptions(options: { includeSecrets?: boolean } = {}): WebhookSubscription[] {
    return [...this.subscriptions.values()].map((s) =>
      options.includeSecrets ? { ...s } : publicSubscription(s),
    );
  }

  /**
   * Admin/full view of a subscription (includes the secret — used by the
   * scheduler's `webhook_ping` action). `listSubscriptions` stays redacted.
   */
  getSubscription(id: string, options: { includeSecrets?: boolean } = {}): WebhookSubscription | undefined {
    const sub = this.subscriptions.get(id);
    if (!sub) return undefined;
    return options.includeSecrets === false ? publicSubscription(sub) : { ...sub };
  }

  /** Delivery log (newest last), optionally filtered. */
  listDeliveries(filter: { subscriptionId?: string; status?: WebhookDelivery["status"] } = {}): WebhookDelivery[] {
    return this.deliveries
      .filter((d) => (!filter.subscriptionId || d.subscriptionId === filter.subscriptionId) && (!filter.status || d.status === filter.status))
      .map((d) => ({ ...d }));
  }

  /** Attempt log for one delivery. */
  getAttempts(deliveryId: string): WebhookDeliveryAttempt[] {
    return (this.attemptsByDelivery.get(deliveryId) ?? []).map((a) => ({ ...a }));
  }

  // -------------------------------------------------------------------------
  // Event fan-out
  // -------------------------------------------------------------------------

  /** EventPump subscriber adapter: dispatches matching orchestrations events. */
  onContextEvents = (events: ContextEvent[]): void => {
    for (const ev of events) {
      // Forward raw context events as `context.event` for subscribers that
      // want source-scoped filters.
      if (ev.type === "message.created") {
        this.dispatch({
          eventId: ev.event_id,
          eventType: `context.${ev.type}`,
          timestampMs: ev.timestamp_ms,
          payload: {
            seq: ev.seq,
            event_id: ev.event_id,
            source_id: ev.source_id,
            driver_id: ev.driver_id,
            type: ev.type,
            timestamp_ms: ev.timestamp_ms,
            payload: ev.payload,
          },
          sourceId: ev.source_id,
        });
      }
    }
  };

  /** Subscribe to the orchestration event bus: every bus event becomes a webhook candidate. */
  attachBus(bus: OrchestrationEventBus = this.bus): () => void {
    return bus.onAny((event) => {
      this.dispatchFromBusEvent(event);
    });
  }

  dispatchFromBusEvent(event: OrchestrationEvent): void {
    // Never fan out webhook lifecycle events (`webhook.delivery.succeeded`,
    // `webhook.delivery.failed`, `webhook.subscription.added`, ...): a
    // subscription with `eventTypes: ["*"]` would otherwise recursively
    // deliver its own delivery events in an infinite feedback loop.
    if (event.topic === "webhook" || event.type.startsWith("webhook.")) return;
    const payload = event.payload as Record<string, unknown> | null;
    const sourceId =
      payload && typeof payload === "object" && typeof (payload as { sourceId?: unknown }).sourceId === "string"
        ? ((payload as { sourceId?: string }).sourceId as string)
        : undefined;
    this.dispatch({
      eventId: `${event.type}:${event.seq}`,
      eventType: event.type,
      timestampMs: event.timestampMs,
      payload: payload as Record<string, unknown>,
      sourceId,
    });
  }

  /**
   * Enqueue deliveries for one event to every matching enabled subscription
   * (or just `onlySubscriptionId` when given). Returns the created delivery
   * records (one per matching subscription).
   */
  dispatch(event: WebhookDispatchEvent, onlySubscriptionId?: string): WebhookDelivery[] {
    const created: WebhookDelivery[] = [];
    for (const sub of this.subscriptions.values()) {
      if (onlySubscriptionId !== undefined && sub.id !== onlySubscriptionId) continue;
      if (!sub.enabled) continue;
      if (!matchesEventType(sub.eventTypes, event.eventType)) continue;
      if (sub.sourceIds && sub.sourceIds.length > 0) {
        if (!event.sourceId || !sub.sourceIds.includes(event.sourceId)) continue;
      }
      const delivery: WebhookDelivery = {
        id: `dlv_${randomUUID().slice(0, 12)}`,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        url: sub.url,
        status: "pending",
        attempts: 0,
        createdAtMs: this.now(),
        updatedAtMs: this.now(),
      };
      this.deliveries.push(delivery);
      created.push(delivery);
      this.trimDeliveries();
      this.persist();
      // Never leak any known subscription secret (or credential-like field) in
      // the outgoing webhook payload.
      const safeEvent: WebhookDispatchEvent = {
        ...event,
        payload: redactSecretsDeep(event.payload, [...this.knownSecrets]),
      };
      void this.runDelivery(delivery.id, sub, safeEvent);
    }
    return created.map((d) => ({ ...d }));
  }

  /** Wait for all currently in-flight deliveries (and scheduled retries) to settle. */
  async flush(): Promise<void> {
    const deadline = Date.now() + 60_000;
    while ((this.activeDeliveries.size > 0 || this.inFlightTimers.size > 0) && Date.now() < deadline) {
      if (this.activeDeliveries.size > 0) {
        await Promise.allSettled([...this.activeDeliveries]);
      } else {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }

  /** Cancel retry timers, abort in-flight requests and wait for deliveries to settle (dispatcher shutdown). */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.inFlightTimers.values()) clearTimeout(timer);
    this.inFlightTimers.clear();
    for (const resolve of this.stoppedResolvers) resolve();
    this.stoppedResolvers.clear();
    // Abort every in-flight HTTP attempt so shutdown never hangs on a slow or
    // unreachable receiver.
    for (const controller of this.activeRequests) controller.abort();
    this.activeRequests.clear();
    await Promise.allSettled([...this.activeDeliveries]);
  }

  /** Re-enable dispatching after a stop() (used when the orchestrator restarts). */
  resume(): void {
    this.stopping = false;
  }

  private track(promise: Promise<void>): void {
    this.activeDeliveries.add(promise);
    promise.finally(() => {
      this.activeDeliveries.delete(promise);
    });
  }

  private async runDelivery(deliveryId: string, sub: WebhookSubscription, event: WebhookDispatchEvent): Promise<void> {
    const job = (async () => {
      const delivery = this.deliveries.find((d) => d.id === deliveryId);
      if (!delivery) return;
      let attempt = 0;
      for (;;) {
        // Stop retry loops immediately: check at the top of EVERY iteration
        // (including after waking from the retry sleep) and never make another
        // attempt once `stop()` has been requested.
        if (this.stopping) return;
        attempt += 1;
        const atMs = this.now();
        delivery.attempts = attempt;
        delivery.lastAttemptAtMs = atMs;
        delivery.updatedAtMs = atMs;

        let outcome: { ok: boolean; statusCode?: number; error?: string; retryable: boolean };
        try {
          outcome = await this.sendOnce(sub, event, deliveryId, atMs);
        } catch (err) {
          outcome = {
            ok: false,
            error: sanitizeErrorText((err as Error)?.message ?? String(err), sub.secret),
            retryable: true,
          };
        }
        const attemptRecord: WebhookDeliveryAttempt = {
          attempt,
          atMs,
          statusCode: outcome.statusCode,
          ok: outcome.ok,
          error: outcome.error,
        };
        this.pushAttempt(deliveryId, attemptRecord);

        // A stop() aborted this in-flight attempt: settle without recording a
        // terminal failure or scheduling any retry.
        if (this.stopping) return;

        if (outcome.ok) {
          delivery.status = "delivered";
          delivery.lastStatusCode = outcome.statusCode;
          delivery.lastError = undefined;
          delivery.completedAtMs = this.now();
          delivery.updatedAtMs = delivery.completedAtMs;
          this.persist();
          this.bus.emit("webhook.delivery.succeeded", "webhook", {
            deliveryId,
            subscriptionId: sub.id,
            eventId: event.eventId,
            eventType: event.eventType,
            attempts: attempt,
            statusCode: outcome.statusCode,
          });
          return;
        }

        delivery.lastStatusCode = outcome.statusCode;
        delivery.lastError = sanitizeErrorText(
          outcome.error ?? (outcome.statusCode ? `HTTP ${outcome.statusCode}` : "delivery failed"),
          sub.secret,
        );
        delivery.updatedAtMs = this.now();

        const canRetry = outcome.retryable && attempt <= sub.maxRetries;
        if (!canRetry) {
          delivery.status = "failed";
          delivery.completedAtMs = delivery.updatedAtMs;
          this.persist();
          this.bus.emit("webhook.delivery.failed", "webhook", {
            deliveryId,
            subscriptionId: sub.id,
            eventId: event.eventId,
            eventType: event.eventType,
            attempts: attempt,
            statusCode: outcome.statusCode,
            error: delivery.lastError,
          });
          return;
        }

        const delayMs = Math.min(this.maxRetryDelayMs, this.baseRetryDelayMs * 2 ** (attempt - 1));
        delivery.status = "retrying";
        delivery.nextAttemptAtMs = this.now() + delayMs;
        this.persist();
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            this.inFlightTimers.delete(deliveryId);
            resolve();
          };
          const timer = setTimeout(finish, delayMs);
          timer.unref?.();
          if (this.stopping) {
            clearTimeout(timer);
            finish();
            return;
          }
          this.inFlightTimers.set(deliveryId, timer);
          this.stoppedResolvers.add(finish);
        });
        delivery.nextAttemptAtMs = undefined;
      }
    })();
    this.track(job);
  }

  private async sendOnce(
    sub: WebhookSubscription,
    event: WebhookDispatchEvent,
    deliveryId: string,
    timestampMs: number,
  ): Promise<{ ok: boolean; statusCode?: number; error?: string; retryable: boolean }> {
    if (this.ssrfGuard) {
      try {
        await assertUrlSafe(sub.url, {
          allowPrivateNetworks: this.allowPrivateNetworks,
          allowedHosts: this.allowedHosts,
          resolveHost: this.resolveHost,
        });
      } catch (err) {
        // Blocked URL: terminal failure, never retried.
        return { ok: false, error: sanitizeErrorText((err as Error).message, sub.secret), retryable: false };
      }
    }

    const rawBody = JSON.stringify({
      id: deliveryId,
      event: event.eventType,
      event_id: event.eventId,
      timestamp_ms: event.timestampMs,
      data: event.payload,
    });
    const signature = webhookSignatureHeader(sub.secret, timestampMs, rawBody);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "one-persona-webhook/1.0",
      "x-onepersona-signature-256": signature,
      "x-onepersona-timestamp": String(timestampMs),
      "x-onepersona-event-id": event.eventId,
      "x-onepersona-delivery-id": deliveryId,
    };

    const controller = new AbortController();
    this.activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), sub.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(sub.url, {
        method: "POST",
        headers,
        body: rawBody,
        signal: controller.signal,
        // SSRF guard: NEVER follow redirects. A public URL that 302s to
        // `http://127.0.0.1:...` or an internal address must be rejected.
        redirect: "manual",
      });
      // Drain/cancel the body without EVER storing it.
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      // 3xx responses: a redirect is a terminal, non-retryable failure (the
      // target could be an internal/loopback address that bypasses the guard).
      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          statusCode: response.status,
          error: "webhook redirects are blocked by SSRF guard",
          retryable: false,
        };
      }
      if (response.ok) return { ok: true, statusCode: response.status, retryable: false };
      return {
        ok: false,
        statusCode: response.status,
        error: `HTTP ${response.status}`,
        retryable: isRetryableStatus(response.status),
      };
    } catch (err) {
      const aborted = controller.signal.aborted;
      return {
        ok: false,
        error: sanitizeErrorText(aborted ? `request timed out after ${sub.timeoutMs}ms` : ((err as Error)?.message ?? String(err)), sub.secret),
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
      this.activeRequests.delete(controller);
    }
  }

  private pushAttempt(deliveryId: string, record: WebhookDeliveryAttempt): void {
    const list = this.attemptsByDelivery.get(deliveryId) ?? [];
    list.push(record);
    this.attemptsByDelivery.set(deliveryId, list);
  }

  private trimDeliveries(): void {
    while (this.deliveries.length > this.maxDeliveries) {
      const removed = this.deliveries.shift();
      if (removed) this.attemptsByDelivery.delete(removed.id);
    }
  }

  private loadState(): void {
    const loaded = readJsonFile<WebhookStateFile>(this.stateFilePath);
    if (!loaded || loaded.version !== 1) return;
    if (Array.isArray(loaded.subscriptions)) {
      for (const sub of loaded.subscriptions) {
        if (sub && typeof sub.id === "string" && typeof sub.url === "string") {
          this.subscriptions.set(sub.id, {
            ...sub,
            eventTypes: Array.isArray(sub.eventTypes) ? sub.eventTypes : ["*"],
            enabled: sub.enabled !== false,
            maxRetries: typeof sub.maxRetries === "number" ? sub.maxRetries : 3,
            timeoutMs: typeof sub.timeoutMs === "number" ? sub.timeoutMs : 10_000,
          });
          if (typeof sub.secret === "string" && sub.secret.length > 0) this.knownSecrets.add(sub.secret);
        }
      }
    }
    if (Array.isArray(loaded.deliveries)) {
      for (const d of loaded.deliveries) {
        if (d && typeof d.id === "string") this.deliveries.push(d);
      }
    }
    if (loaded.attempts && typeof loaded.attempts === "object") {
      for (const [id, list] of Object.entries(loaded.attempts)) {
        if (Array.isArray(list)) this.attemptsByDelivery.set(id, list);
      }
    }
  }

  private persist(): void {
    const attempts: Record<string, WebhookDeliveryAttempt[]> = {};
    for (const [id, list] of this.attemptsByDelivery) attempts[id] = list;
    // Only length-meaningful secrets are scrubbed from generic string fields
    // (a 1-char secret like "s" would shred every payload).
    const secrets = [...this.knownSecrets].filter((s) => s.length >= 8);
    const safeDeliveries = this.deliveries.map((d) => ({
      ...d,
      lastError: d.lastError ? redactSecretsDeep(d.lastError, secrets) : undefined,
    }));
    const safeAttempts: Record<string, WebhookDeliveryAttempt[]> = {};
    for (const [id, list] of Object.entries(attempts)) {
      safeAttempts[id] = list.map((a) => ({
        ...a,
        error: a.error ? redactSecretsDeep(a.error, secrets) : undefined,
      }));
    }
    const state: WebhookStateFile = {
      version: 1,
      updatedAtMs: this.now(),
      subscriptions: [...this.subscriptions.values()],
      deliveries: safeDeliveries,
      attempts: safeAttempts,
    };
    writeJsonAtomic(this.stateFilePath, state);
  }
}

function matchesEventType(patterns: string[], eventType: string): boolean {
  for (const pattern of patterns) {
    if (pattern === "*" || pattern === eventType) return true;
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -1);
      if (eventType.startsWith(prefix)) return true;
    }
  }
  return false;
}

function validateSubscriptionInput(input: { url: string; secret: string; maxRetries?: number; timeoutMs?: number }): void {
  if (!input.url || typeof input.url !== "string") throw new Error("webhook url is required");
  try {
    new URL(input.url);
  } catch {
    throw new Error("webhook url is invalid");
  }
  if (!input.secret || typeof input.secret !== "string") throw new Error("webhook secret is required");
  if (input.maxRetries !== undefined && (!Number.isInteger(input.maxRetries) || input.maxRetries < 0 || input.maxRetries > 20)) {
    throw new Error("maxRetries must be an integer in [0, 20]");
  }
  if (input.timeoutMs !== undefined && (typeof input.timeoutMs !== "number" || input.timeoutMs <= 0)) {
    throw new Error("timeoutMs must be positive");
  }
}

/** Redact the secret before exposing a subscription outward. */
function publicSubscription(sub: WebhookSubscription): WebhookSubscription {
  return { ...sub, secret: "***" };
}
