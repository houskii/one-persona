/**
 * Interaction Gateway Protocol v1 (docs/protocols/v2-protocol-and-plan.md §4.2).
 *
 * - Unified response envelope:
 *     `{ ok: true, data, meta: { next_cursor?, server_ts_ms } }`
 *     `{ ok: false, error: { code, message, details? } }`
 * - Token scopes across the three client classes (Web Cookie+CSRF, Mobile Bearer,
 *   Headless API key).
 * - Multiplexed stream subscription: `GET /api/v1/stream?topics=...&after_seq=<n>`
 *   over SSE or WebSocket with lossless `after_seq` replay.
 */
import { z } from "zod";

/** Token scopes, grouped by read / write capability. */
export const TokenScopeSchema = z.enum([
  "context:read",
  "memory:read",
  "memory:write",
  "action:propose",
  "action:approve",
  "action:policy",
]);
export type TokenScope = z.infer<typeof TokenScopeSchema>;

export const TOKEN_SCOPES: readonly TokenScope[] = TokenScopeSchema.options;

/** Legacy / shorthand scopes accepted in policy configuration but never grantable. */
export const SCOPE_GROUPS = {
  read: ["context:read", "memory:read"],
  propose: ["action:propose"],
  approve: ["action:approve"],
  policy: ["action:policy"],
} as const satisfies Record<string, readonly TokenScope[]>;

/** Error payload returned inside `{ ok: false, error }`. */
export const EnvelopeErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type EnvelopeError = z.infer<typeof EnvelopeErrorSchema>;

export const EnvelopeMetaSchema = z.object({
  next_cursor: z.string().min(1).nullable().optional(),
  server_ts_ms: z.number().int().nonnegative(),
  /** Optional extras (request id, rate limit info) kept for forward compatibility. */
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type EnvelopeMeta = z.infer<typeof EnvelopeMetaSchema>;

/**
 * Response envelope factory. `data` is the payload of a successful response;
 * `meta` is required on success (at least `server_ts_ms`), and carries
 * `next_cursor` for paged endpoints.
 */
export function successEnvelope<T>(
  data: T,
  meta: EnvelopeMeta,
): { ok: true; data: T; meta: EnvelopeMeta } {
  return { ok: true, data, meta };
}

export function errorEnvelope(
  error: EnvelopeError,
): { ok: false; error: EnvelopeError } {
  return { ok: false, error };
}

export const SuccessEnvelopeSchema = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.object({
    ok: z.literal(true),
    data: dataSchema,
    meta: EnvelopeMetaSchema,
  });

export const ErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: EnvelopeErrorSchema,
});

export const EnvelopeSchema = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.union([SuccessEnvelopeSchema(dataSchema), ErrorEnvelopeSchema]);

export type SuccessEnvelope<T> = {
  ok: true;
  data: T;
  meta: EnvelopeMeta;
};
export type ErrorEnvelope = { ok: false; error: EnvelopeError };
export type Envelope<T> = SuccessEnvelope<T> | ErrorEnvelope;

/** Multiplexed event stream channels. */
export const StreamTopicSchema = z.enum([
  "context",
  "analysis",
  "agent",
  "approval",
  "health",
]);
export type StreamTopic = z.infer<typeof StreamTopicSchema>;
export const STREAM_TOPICS: readonly StreamTopic[] = StreamTopicSchema.options;

/** `GET /api/v1/stream?topics=context,analysis&after_seq=<n>` query contract. */
export const StreamSubscriptionSchema = z.object({
  topics: z
    .array(StreamTopicSchema)
    .min(1)
    .refine(
      (topics) => new Set(topics).size === topics.length,
      "duplicate topics are not allowed",
    ),
  /** Resume point: replay every frame with `seq > after_seq`. */
  after_seq: z.number().int().nonnegative().optional(),
});
export type StreamSubscription = z.infer<typeof StreamSubscriptionSchema>;

/** SSE frame names / WS message types pushed over `/api/v1/stream`. */
export const StreamFrameTypeSchema = z.enum([
  "event",
  "heartbeat",
  "error",
  "resync_required",
]);
export type StreamFrameType = z.infer<typeof StreamFrameTypeSchema>;

export const StreamFrameSchema = z.object({
  type: StreamFrameTypeSchema,
  topic: StreamTopicSchema.optional(),
  /** Monotonic global seq of the underlying ContextEvent (when type = event). */
  seq: z.number().int().nonnegative().optional(),
  /** Stable frame id for SSE `id:` / resumable WS ack. */
  frame_id: z.string().min(1),
  timestamp_ms: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.unknown()).optional(),
  /** Present on `error` frames. */
  error: EnvelopeErrorSchema.optional(),
});
export type StreamFrame = z.infer<typeof StreamFrameSchema>;

/**
 * Parse the stream query string into a validated subscription. Accepts a raw
 * query string (`"topics=context,agent&after_seq=42"`), a `URLSearchParams`, or
 * an already-parsed object.
 */
export function parseStreamSubscription(
  input: string | URLSearchParams | StreamSubscription,
): StreamSubscription {
  if (typeof input === "object" && !(input instanceof URLSearchParams)) {
    return StreamSubscriptionSchema.parse(input);
  }
  const params = input instanceof URLSearchParams ? input : new URLSearchParams(input);
  const rawTopics = params.get("topics");
  const topics = rawTopics
    ? rawTopics
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    : [...STREAM_TOPICS];
  const rawAfter = params.get("after_seq");
  const subscription: Record<string, unknown> = { topics };
  if (rawAfter !== null && rawAfter.trim() !== "") {
    const parsed = Number.parseInt(rawAfter, 10);
    if (Number.isNaN(parsed)) {
      throw new TypeError(`after_seq must be an integer, got ${JSON.stringify(rawAfter)}`);
    }
    subscription.after_seq = parsed;
  }
  return StreamSubscriptionSchema.parse(subscription);
}

/** Standard gateway error codes (envelope `error.code`). */
export const GATEWAY_ERROR_CODES = {
  unauthorized: "unauthorized",
  forbidden: "forbidden",
  notFound: "not_found",
  invalidRequest: "invalid_request",
  rateLimited: "rate_limited",
  conflict: "conflict",
  internalError: "internal_error",
} as const;
export type GatewayErrorCode =
  (typeof GATEWAY_ERROR_CODES)[keyof typeof GATEWAY_ERROR_CODES];
