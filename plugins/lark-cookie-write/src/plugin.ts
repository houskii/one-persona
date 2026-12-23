/**
 * lark-cookie-write — write driver for the `lark` source over the web cookie
 * channel.
 *
 * Actions (all `transport: "http"`):
 * - `send_message` (risk medium): send text to a conversation
 * - `reply_message` (risk medium): reply/quote a message in a conversation
 * - `react` (risk low): add an emoji reaction to a message
 *
 * Authentication: a cookie file (`config.cookie_path` or
 * `~/.im-shadow/lark/web-cookies.json`). Missing cookies -> `-32001
 * auth_required`.
 *
 * Execution POSTs to the configured `gateway_base_url` (injectable `fetch` for
 * tests) carrying the `idempotency_key` both in the JSON body and in the
 * `Idempotency-Key` header so the endpoint can deduplicate retries.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  JSON_RPC_ERROR_CODES,
  type ActionPreview,
  type ActionSpec,
} from "@one-persona/protocol";
import { PluginRpcError, type PluginInitializeParams } from "@one-persona/plugin-sdk";

export const PLUGIN_ID = "lark-cookie-write";
export const ACTIONS: ActionSpec[] = [
  {
    name: "send_message",
    description: "Send a text message to an lark conversation via the web cookie channel.",
    transport: "http",
    risk_level: "medium",
    args_schema: {
      type: "object",
      properties: {
        conversation_urn: { type: "string" },
        text: { type: "string" },
      },
      required: ["conversation_urn", "text"],
    },
  },
  {
    name: "reply_message",
    description: "Reply to (quote) a message in an lark conversation via the web cookie channel.",
    transport: "http",
    risk_level: "medium",
    args_schema: {
      type: "object",
      properties: {
        conversation_urn: { type: "string" },
        reply_to_message_urn: { type: "string" },
        text: { type: "string" },
      },
      required: ["conversation_urn", "text"],
    },
  },
  {
    name: "react",
    description: "Add an emoji reaction to a message in an lark conversation via the web cookie channel.",
    transport: "http",
    risk_level: "low",
    args_schema: {
      type: "object",
      properties: {
        conversation_urn: { type: "string" },
        message_urn: { type: "string" },
        emoji: { type: "string" },
      },
      required: ["conversation_urn", "message_urn", "emoji"],
    },
  },
];

export interface CookieWriteConfig {
  /** Path to the cookie file (defaults to `~/.im-shadow/lark/web-cookies.json`). */
  cookie_path?: string;
  /** Base URL of the lark web gateway API (e.g. `http://127.0.0.1:9999`). */
  gateway_base_url?: string;
  /** Optional own user id (for previews) */
  my_user_id?: string;
}

export interface CookieWriteOptions {
  /** Config override (takes precedence over `plugin.initialize` config). */
  config?: CookieWriteConfig;
  /** Injectable fetch implementation (tests hit a local mock HTTP server). */
  fetchImpl?: typeof fetch;
  /** Injectable cookie reader (tests can stub the file). */
  readCookieFile?: (path: string) => Promise<string | null>;
}

export interface CookieWriteRuntime {
  readonly config: CookieWriteConfig;
  onInitialize(init: PluginInitializeParams): void;
  listActions(): ActionSpec[];
  previewAction(name: string, args: Record<string, unknown>): ActionPreview;
  executeAction(params: {
    name: string;
    args: Record<string, unknown>;
    idempotency_key: string;
    approval_id?: string;
  }): Promise<unknown>;
  health(): Promise<{
    status: "ok" | "auth_required";
    message?: string;
    checked_at_ms?: number;
    details?: Record<string, unknown>;
  }>;
}

export function defaultCookiePath(): string {
  return join(homedir(), ".im-shadow", "lark", "web-cookies.json");
}

/** Normalize a cookie file payload to a `Cookie` header value. */
export function normalizeCookiePayload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    // Raw `name=value; name2=value2` string.
    return trimmed;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    const parts: string[] = [];
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const name = (item as { name?: unknown }).name;
        const value = (item as { value?: unknown }).value;
        if (typeof name === "string" && name && value !== undefined) {
          parts.push(`${name}=${String(value)}`);
        }
      }
    }
    return parts.length > 0 ? parts.join("; ") : null;
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.cookie === "string" && obj.cookie.trim()) return obj.cookie.trim();
    if (typeof obj.cookies === "string" && obj.cookies.trim()) return obj.cookies.trim();
    if (Array.isArray(obj.cookies)) return normalizeCookiePayload(JSON.stringify(obj.cookies));
    // Flat map of name -> value.
    const parts: string[] = [];
    for (const [name, value] of Object.entries(obj)) {
      if (typeof value === "string" || typeof value === "number") {
        parts.push(`${name}=${String(value)}`);
      }
    }
    return parts.length > 0 ? parts.join("; ") : null;
  }
  return null;
}

export async function readCookieFromFile(path: string): Promise<string | null> {
  try {
    const raw = await readFile(path, "utf8");
    return normalizeCookiePayload(raw);
  } catch {
    return null;
  }
}

/**
 * A normalized `Cookie` header is usable when it contains at least one
 * non-empty `name=value` pair (a bare or empty value is treated as invalid).
 */
export function isUsableCookie(cookie: string | null): boolean {
  if (!cookie) return false;
  return cookie.split(";").some((part) => {
    const idx = part.indexOf("=");
    if (idx <= 0) return false;
    return part.slice(0, idx).trim().length > 0 && part.slice(idx + 1).trim().length > 0;
  });
}

function urnTail(value: unknown, marker: string): string | null {
  if (typeof value !== "string" || !value) return null;
  const idx = value.indexOf(marker);
  if (idx === -1) return value;
  return value.slice(idx + marker.length).replace(/^\/+|\/+$/g, "");
}

function summarizeText(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function createCookieWriteRuntime(options: CookieWriteOptions = {}): CookieWriteRuntime {
  const runtime: CookieWriteRuntime = {
    config: { ...(options.config ?? {}) },

    onInitialize(init: PluginInitializeParams): void {
      if (init.config && typeof init.config === "object") {
        const cfg = init.config as Record<string, unknown>;
        if (typeof cfg.cookie_path === "string" && !options.config?.cookie_path) {
          runtime.config.cookie_path = cfg.cookie_path;
        }
        if (typeof cfg.gateway_base_url === "string" && !options.config?.gateway_base_url) {
          runtime.config.gateway_base_url = cfg.gateway_base_url;
        }
        if (typeof cfg.my_user_id === "string" && !options.config?.my_user_id) {
          runtime.config.my_user_id = cfg.my_user_id;
        }
      }
    },

    listActions(): ActionSpec[] {
      return ACTIONS;
    },

    previewAction(name: string, args: Record<string, unknown>): ActionPreview {
      const conv = typeof args.conversation_urn === "string" ? args.conversation_urn : "(unknown conversation)";
      const warnings: string[] = [];
      if (name === "react") {
        return {
          action: name,
          summary: `React ${String(args.emoji ?? "")} on ${String(args.message_urn ?? "(unknown message)")} in ${conv}`,
          target: conv.startsWith("op://") ? { conversation_urn: conv } : undefined,
          warnings,
        };
      }
      const text = String(args.text ?? "");
      if (!text.trim()) {
        warnings.push("Message text is empty");
      }
      if (text.length > 500) {
        warnings.push(`Message is long (${text.length} chars)`);
      }
      if (name === "reply_message") {
        const quote = String(args.reply_to_message_urn ?? args.quote_urn ?? args.reply_to ?? "");
        const preview = quote ? `quoting ${quote}` : "without a quote reference";
        return {
          action: name,
          summary: `Reply to ${conv} (${preview}): “${summarizeText(text)}”`,
          target: conv.startsWith("op://") ? { conversation_urn: conv } : undefined,
          warnings,
        };
      }
      return {
        action: name,
        summary: `Send message to ${conv}: “${summarizeText(text)}”`,
        target: conv.startsWith("op://") ? { conversation_urn: conv } : undefined,
        warnings,
      };
    },

    async executeAction(params): Promise<unknown> {
      const { name, args, idempotency_key } = params;
      const cookiePath = runtime.config.cookie_path || defaultCookiePath();
      const cookie = options.readCookieFile
        ? await options.readCookieFile(cookiePath)
        : await readCookieFromFile(cookiePath);
      if (!cookie) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.authRequired,
          `lark web cookie is missing: provide a valid cookie file at ${cookiePath} (login to the lark web channel or export web-cookies.json)`,
          { code: "auth_required", cookie_path: cookiePath },
        );
      }
      const baseUrl = (runtime.config.gateway_base_url ?? "").replace(/\/+$/, "");
      if (!baseUrl) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.invalidParams,
          "lark-cookie-write: gateway_base_url is not configured",
        );
      }
      const conversationUrn = args.conversation_urn ?? args.conversation_id;
      if (typeof conversationUrn !== "string" || !conversationUrn) {
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `${name}: conversation_urn is required`);
      }
      const conversationId = urnTail(conversationUrn, "conversation/") ?? conversationUrn;

      let path: string;
      let body: Record<string, unknown>;
      if (name === "send_message" || name === "reply_message") {
        const text = args.text;
        if (typeof text !== "string" || !text) {
          throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `${name}: text is required`);
        }
        path = "/api/messages";
        body = {
          conversation_id: conversationId,
          text,
          idempotency_key,
        };
        if (name === "reply_message") {
          const replyUrn = args.reply_to_message_urn ?? args.reply_to ?? args.quote_urn;
          body.reply_to_message_id = urnTail(replyUrn, "message/") ?? replyUrn ?? null;
        }
        if (params.approval_id) body.approval_id = params.approval_id;
      } else if (name === "react") {
        const emoji = args.emoji;
        const messageUrn = args.message_urn ?? args.message_id;
        if (typeof emoji !== "string" || !emoji) {
          throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "react: emoji is required");
        }
        if (typeof messageUrn !== "string" || !messageUrn) {
          throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "react: message_urn is required");
        }
        path = "/api/reactions";
        body = {
          conversation_id: conversationId,
          message_id: urnTail(messageUrn, "message/") ?? messageUrn,
          emoji,
          idempotency_key,
        };
      } else {
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `unknown action: ${name}`);
      }

      const doFetch = options.fetchImpl ?? fetch;
      let response: Response;
      try {
        response = await doFetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie,
            "idempotency-key": idempotency_key,
          },
          body: JSON.stringify(body),
        });
      } catch (err) {
        // The request may have reached the server: signal an ambiguous write.
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.ambiguousWrite,
          `lark-cookie-write: network error while ${name}: ${(err as Error).message}`,
          { code: "ambiguous_write" },
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.authRequired,
          `lark-cookie-write: cookie rejected (HTTP ${response.status}); refresh ${cookiePath}`,
          { status: response.status },
        );
      }
      if (!response.ok) {
        // P0-5: never embed raw upstream response body text in the error
        // (it could leak tokens/PII/HTML). Report only the status + action.
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
          `lark-cookie-write: ${name} failed with HTTP ${response.status}`,
          { status: response.status, action: name },
        );
      }
      let payload: Record<string, unknown> = {};
      try {
        payload = (await response.json()) as Record<string, unknown>;
      } catch {
        payload = {};
      }
      const messageId =
        (typeof payload.message_id === "string" && payload.message_id) ||
        (typeof payload.server_id === "string" && payload.server_id) ||
        (typeof payload.id === "string" && payload.id) ||
        `ref-${idempotency_key}`;
      return {
        outcome: "accepted",
        driver_ref: `lark-cookie:${messageId}`,
        message_id: messageId,
      };
    },

    async health() {
      const cookiePath = runtime.config.cookie_path || defaultCookiePath();
      const cookie = options.readCookieFile
        ? await options.readCookieFile(cookiePath)
        : await readCookieFromFile(cookiePath);
      const baseDetails = {
        cookie_path: cookiePath,
        gateway_configured: Boolean(runtime.config.gateway_base_url),
      };
      if (!cookie || !isUsableCookie(cookie)) {
        return {
          status: "auth_required" as const,
          message: `lark web cookie is missing or invalid at ${cookiePath}; login to the lark web channel or export web-cookies.json`,
          details: baseDetails,
          checked_at_ms: Date.now(),
        };
      }
      return {
        status: "ok" as const,
        message: "lark-cookie-write ready",
        details: baseDetails,
        checked_at_ms: Date.now(),
      };
    },
  };
  return runtime;
}
