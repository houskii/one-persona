/**
 * lark-cookie-write — write driver for the `lark` source over the web cookie
 * channel.
 *
 * Actions (all `transport: "http"`):
 * - `send_message` (risk medium): send text to a conversation
 * - `reply_message` (risk medium): reply/quote a message in a conversation
 * - `react` (risk low): add an emoji reaction to a message
 *
 * Two transports are supported, selected by `config.mode`:
 * - `"http"` (default): a cookie file (`config.cookie_path` or
 *   `~/.im-shadow/lark/web-cookies.json`) + a configured `gateway_base_url`.
 *   Execution POSTs to the gateway carrying the `idempotency_key` both in the
 *   JSON body and in the `Idempotency-Key` header.
 * - `"cdp_browser"`: a native CDP browser bridge (`cdp-bridge.ts`) that attaches
 *   to a loopback Chrome DevTools endpoint (`cdp_url`) or launches Chrome with
 *   a persistent profile, then evaluates the bundled `web_bridge.js` against a
 *   logged-in messenger page configured by `messenger_url`.
 *
 * `mode` auto-selects `"cdp_browser"` when `mode === "cdp_browser"` or when
 * `cdp_url` / `messenger_url` are set without `gateway_base_url`; otherwise it
 * defaults to `"http"` so existing HTTP configurations keep working unchanged.
 *
 * Authentication:
 * - `http`: missing/invalid cookie -> `-32001 auth_required`.
 * - `cdp_browser`: missing `messenger_url` or a redirected/login page ->
 *   `-32001 auth_required`.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { executeShadow } from "./im-shadow-action.js";

import {
  JSON_RPC_ERROR_CODES,
  type ActionPreview,
  type ActionSpec,
} from "@one-persona/protocol";
import { PluginRpcError, type PluginInitializeParams } from "@one-persona/plugin-sdk";

import {
  CdpBrowserBridge,
  type BridgeWriteRequest,
  type CdpBridgeConfig,
  type CdpWriteResult,
  type WriteBridgeMode,
} from "./cdp-bridge.js";

export { validateCdpUrl, validateMessengerUrl, isMessengerPage, scopeFingerprint } from "./cdp-bridge.js";
export {
  CdpBrowserBridge,
  resolveBridgeAssetPath,
  shutdownSharedCdpBridge,
  getSharedCdpBridge,
} from "./cdp-bridge.js";
export type { CdpBridgeConfig, BridgeWriteRequest, CdpWriteResult, WriteBridgeMode } from "./cdp-bridge.js";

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
        root_message_urn: { type: "string" },
        thread_urn: { type: "string" },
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

const MARK_READ: ActionSpec = {
  name: "mark_read", description: "Mark the selected conversation read through the displayed position after manual confirmation.",
  transport: "http", risk_level: "medium",
  args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, position: { type: "integer" }, manual: { const: true } },
    required: ["conversation_urn", "position", "manual"] },
};

export interface CookieWriteConfig {
  im_shadow_python?: string;
  im_shadow_module_dir?: string;
  /** Transport mode (`"http"` default, or `"cdp_browser"`). */
  mode?: WriteBridgeMode;
  /** Path to the cookie file (defaults to `~/.im-shadow/lark/web-cookies.json`). */
  cookie_path?: string;
  /** Base URL of the lark web gateway API (e.g. `http://127.0.0.1:9999`). */
  gateway_base_url?: string;
  /** Optional own user id (for previews) */
  my_user_id?: string;
  /** Loopback Chrome DevTools endpoint to attach to (`cdp_browser` mode). */
  cdp_url?: string;
  /** Messenger page URL (`cdp_browser` mode). No default: must be configured. */
  messenger_url?: string;
  /** Browser profile directory (`cdp_browser` mode, default `~/.one-persona/browser/default`). */
  profile_dir?: string;
  /** Chrome/Chromium executable used when `cdp_url` is not configured. */
  chrome_binary?: string;
  /** Extra leading args for the browser binary (tests only). */
  chrome_args_hint?: string;
  /** Max time to wait for a launched browser's CDP endpoint (default 20 s). */
  launch_endpoint_timeout_ms?: number;
  /** Run the launched browser headless (default true). */
  headless?: boolean;
  /** Expected account scope; actions on a different account are refused. */
  expected_scope?: string;
  /** Per-call CDP timeout in milliseconds (default 30_000). */
  timeout_ms?: number;
}

export interface CookieWriteOptions {
  /** Config override (takes precedence over `plugin.initialize` config). */
  config?: CookieWriteConfig;
  /** Injectable fetch implementation (tests hit a local mock HTTP server). */
  fetchImpl?: typeof fetch;
  /** Injectable cookie reader (tests can stub the file). */
  readCookieFile?: (path: string) => Promise<string | null>;
  /** Injectable CDP bridge (tests use a mock CDP server; default is lazy). */
  bridge?: CdpBrowserBridge;
  /** Override the bundled bridge script source (tests can use a stub). */
  bridgeScript?: string;
}

export interface CookieWriteRuntime {
  readonly config: CookieWriteConfig;
  readonly mode: WriteBridgeMode;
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
    status: "ok" | "auth_required" | "degraded";
    message?: string;
    checked_at_ms?: number;
    details?: Record<string, unknown>;
  }>;
  /** Release resources (CDP socket + spawned browser). Idempotent. */
  shutdown(): Promise<void>;
}

export function defaultCookiePath(): string {
  return join(homedir(), ".im-shadow", "lark", "web-cookies.json");
}

/** Default browser profile directory for `cdp_browser` mode. */
export function defaultProfileDir(): string {
  return join(homedir(), ".one-persona", "browser", "default");
}

/**
 * Characters that must never appear in a `Cookie` header value:
 * CR/LF (HTTP response splitting / header injection and multiline leaks),
 * NUL and other C0/C1 control characters.
 */
const UNSAFE_COOKIE_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * P0-3: reject a candidate cookie part or full header value containing CR,
 * LF, NUL or any other control character. Returns the value unchanged when
 * safe, or `null` when it must be rejected. Never echoes the offending value.
 */
function rejectUnsafeCookieValue(raw: string): string | null {
  if (UNSAFE_COOKIE_CHARS.test(raw)) return null;
  return raw;
}

/**
 * Normalize a cookie file payload to a `Cookie` header value.
 *
 * P0-3: any raw or parsed cookie value containing CR/LF, NUL or other
 * control characters is rejected outright (`null`) so a malicious or
 * corrupted cookie file can never inject a second HTTP header or leak a
 * multiline value.
 */
export function normalizeCookiePayload(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    // Raw `name=value; name2=value2` string.
    // P0-3: a raw cookie file may legitimately end with a single trailing
    // newline; strip that one line terminator and reject any OTHER control
    // character (embedded `\n`/`\r`/NUL would inject a second HTTP header).
    const withoutTrailingNewline = raw.replace(/[\r\n]+$/, "");
    return rejectUnsafeCookieValue(withoutTrailingNewline) === null ? null : trimmed;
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
          const pair = `${name}=${String(value)}`;
          if (rejectUnsafeCookieValue(pair) === null) return null;
          parts.push(pair);
        }
      }
    }
    if (parts.length === 0) return null;
    return rejectUnsafeCookieValue(parts.join("; "));
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    // P0-3: validate the RAW string before trimming — `trim()` would silently
    // strip a trailing `\r\n` and hide a multiline/injection payload. Any
    // control character anywhere in the raw value rejects the whole payload.
    if (typeof obj.cookie === "string" && obj.cookie.trim()) {
      if (rejectUnsafeCookieValue(obj.cookie) === null) return null;
      return obj.cookie.trim();
    }
    if (typeof obj.cookies === "string" && obj.cookies.trim()) {
      if (rejectUnsafeCookieValue(obj.cookies) === null) return null;
      return obj.cookies.trim();
    }
    if (Array.isArray(obj.cookies)) return normalizeCookiePayload(JSON.stringify(obj.cookies));
    // Flat map of name -> value.
    const parts: string[] = [];
    for (const [name, value] of Object.entries(obj)) {
      if (typeof value === "string" || typeof value === "number") {
        const pair = `${name}=${String(value)}`;
        if (rejectUnsafeCookieValue(pair) === null) return null;
        parts.push(pair);
      }
    }
    if (parts.length === 0) return null;
    return rejectUnsafeCookieValue(parts.join("; "));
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
  // P0-3: a cookie header containing CR/LF/NUL/control characters is never
  // usable, no matter how many valid-looking `name=value` pairs it holds.
  if (rejectUnsafeCookieValue(cookie) === null) return false;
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

/**
 * Resolve the effective transport mode from config.
 *
 * "cdp_browser" wins when explicitly requested, or when a CDP/messenger URL is
 * configured without a gateway base URL. Everything else stays "http" so
 * existing HTTP configs and tests behave exactly as before.
 */
export function resolveMode(config: CookieWriteConfig): WriteBridgeMode {
  if (config.mode === "cdp_browser") return "cdp_browser";
  if (config.mode === "http") return "http";
  const hasCdp = Boolean(config.cdp_url?.trim() || config.messenger_url?.trim());
  const hasGateway = Boolean(config.gateway_base_url?.trim());
  if (hasCdp && !hasGateway) return "cdp_browser";
  return "http";
}

function applyString(cfg: Record<string, unknown>, key: string): string | undefined {
  const value = cfg[key];
  return typeof value === "string" && value ? value : undefined;
}

export function createCookieWriteRuntime(options: CookieWriteOptions = {}): CookieWriteRuntime {
  let bridge: CdpBrowserBridge | null = options.bridge ?? null;

  const runtime: CookieWriteRuntime = {
    config: { ...(options.config ?? {}) },

    get mode(): WriteBridgeMode {
      return resolveMode(runtime.config);
    },

    onInitialize(init: PluginInitializeParams): void {
      if (init.config && typeof init.config === "object") {
        const cfg = init.config as Record<string, unknown>;
        const setIfUnset = (key: keyof CookieWriteConfig, value: unknown): void => {
          if (options.config?.[key] !== undefined) return;
          if (value === undefined) return;
          (runtime.config as Record<string, unknown>)[key] = value;
        };
        setIfUnset("mode", cfg.mode === "http" || cfg.mode === "cdp_browser" ? cfg.mode : undefined);
        setIfUnset("im_shadow_python", applyString(cfg, "im_shadow_python"));
        setIfUnset("im_shadow_module_dir", applyString(cfg, "im_shadow_module_dir"));
        setIfUnset("cookie_path", applyString(cfg, "cookie_path"));
        setIfUnset("gateway_base_url", applyString(cfg, "gateway_base_url"));
        setIfUnset("my_user_id", applyString(cfg, "my_user_id"));
        setIfUnset("cdp_url", applyString(cfg, "cdp_url"));
        setIfUnset("messenger_url", applyString(cfg, "messenger_url"));
        setIfUnset("profile_dir", applyString(cfg, "profile_dir"));
        setIfUnset("chrome_binary", applyString(cfg, "chrome_binary"));
        setIfUnset("chrome_args_hint", applyString(cfg, "chrome_args_hint"));
        if (typeof cfg.launch_endpoint_timeout_ms === "number" && Number.isFinite(cfg.launch_endpoint_timeout_ms)) {
          setIfUnset("launch_endpoint_timeout_ms", cfg.launch_endpoint_timeout_ms);
        }
        setIfUnset("expected_scope", applyString(cfg, "expected_scope"));
        if (typeof cfg.headless === "boolean") setIfUnset("headless", cfg.headless);
        if (typeof cfg.timeout_ms === "number" && Number.isFinite(cfg.timeout_ms)) {
          setIfUnset("timeout_ms", cfg.timeout_ms);
        }
        // The injected bridge was configured for the previous options; reset
        // so a freshly initialized config builds one from the merged values.
        if (!options.bridge) bridge = null;
      }
    },

    listActions(): ActionSpec[] {
      return usesShadow(runtime) ? [...ACTIONS, MARK_READ] : ACTIONS;
    },

    previewAction(name: string, args: Record<string, unknown>): ActionPreview {
      const conv = typeof args.conversation_urn === "string" ? args.conversation_urn : "(unknown conversation)";
      const warnings: string[] = [];
      if (name === "mark_read") {
        return { action: name, summary: "将此会话标为已读，截止位置 " + args.position,
          target: { conversation_urn: conv }, warnings: ["确认后将同步修改飞书未读状态。"] };
      }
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
      if (runtime.mode === "cdp_browser") {
        return executeCdp(runtime, bridgeFor, params);
      }
      if (usesShadow(runtime)) {
        return executeShadow(runtime.config.im_shadow_python!, runtime.config.im_shadow_module_dir!,
          runtime.config.cookie_path || defaultCookiePath(), params);
      }
      return executeHttp(runtime, params);
    },

    async health() {
      if (runtime.mode === "cdp_browser") {
        const health = await bridgeFor().health();
        return { ...health, checked_at_ms: Date.now() };
      }
      return healthHttp(runtime);
    },

    async shutdown(): Promise<void> {
      if (bridge) {
        const current = bridge;
        bridge = null;
        await current.shutdown();
      }
    },
  };

  /** Lazily create the CDP bridge from the current config. */
  function bridgeFor(): CdpBrowserBridge {
    if (options.bridge) {
      bridge = options.bridge;
      return options.bridge;
    }
    if (!bridge) {
      const cdpConfig: CdpBridgeConfig = {
        cdp_url: runtime.config.cdp_url,
        messenger_url: runtime.config.messenger_url,
        profile_dir: runtime.config.profile_dir,
        chrome_binary: runtime.config.chrome_binary,
        chrome_args_hint: runtime.config.chrome_args_hint,
        launch_endpoint_timeout_ms: runtime.config.launch_endpoint_timeout_ms,
        headless: runtime.config.headless,
        expected_scope: runtime.config.expected_scope,
        timeout_ms: runtime.config.timeout_ms,
      };
      bridge = new CdpBrowserBridge({ config: cdpConfig, bridgeScript: options.bridgeScript });
    }
    return bridge;
  }

  // ---- HTTP transport ---------------------------------------------------

  async function executeHttp(
    rt: CookieWriteRuntime,
    params: { name: string; args: Record<string, unknown>; idempotency_key: string; approval_id?: string },
  ): Promise<unknown> {
    const { name, args, idempotency_key } = params;
    const cookiePath = rt.config.cookie_path || defaultCookiePath();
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
    const baseUrl = (rt.config.gateway_base_url ?? "").replace(/\/+$/, "");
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
        if (typeof replyUrn !== "string" || !replyUrn) throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "Missing reply target");
        body.reply_to_message_id = urnTail(replyUrn, "message/") ?? replyUrn;
        if (args.root_message_urn) body.root_id = urnTail(args.root_message_urn, "message/");
        if (args.thread_urn) body.thread_id = urnTail(args.thread_urn, "thread/");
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
    } catch {
      // The request may have reached the server: signal an ambiguous write.
      // P0-3: only a sanitized label is surfaced — never the raw fetch error
      // message, which could echo request headers (including the Cookie
      // header) or a cookie value fragment.
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.ambiguousWrite,
        `lark-cookie-write: network error while ${name}`,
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
  }

  function usesShadow(rt: CookieWriteRuntime): boolean {
    return rt.mode === "http" && !rt.config.gateway_base_url && !!rt.config.im_shadow_python && !!rt.config.im_shadow_module_dir;
  }

  async function healthHttp(rt: CookieWriteRuntime): Promise<{
    status: "ok" | "auth_required" | "degraded";
    message?: string;
    checked_at_ms?: number;
    details?: Record<string, unknown>;
  }> {
    const cookiePath = rt.config.cookie_path || defaultCookiePath();
    const cookie = options.readCookieFile
      ? await options.readCookieFile(cookiePath)
      : await readCookieFromFile(cookiePath);
    const baseDetails = {
      mode: "http",
      cookie_path: cookiePath,
      gateway_configured: Boolean(rt.config.gateway_base_url),
      ...(usesShadow(rt) ? { adapter: "im-shadow" } : {}),
    };
    if (!cookie || !isUsableCookie(cookie)) {
      return {
        status: "auth_required" as const,
        message: `lark web cookie is missing or invalid at ${cookiePath}; login to the lark web channel or export web-cookies.json`,
        details: baseDetails,
        checked_at_ms: Date.now(),
      };
    }
    if (!rt.config.gateway_base_url && (!usesShadow(rt) || !existsSync(rt.config.im_shadow_python!) ||
        !existsSync(join(rt.config.im_shadow_module_dir!, "lark_shadow", "actions.py")))) {
      return { status: "degraded" as const, message: "Write adapter unavailable", details: baseDetails };
    }
    return {
      status: "ok" as const,
      message: "lark-cookie-write ready",
      details: baseDetails,
      checked_at_ms: Date.now(),
    };
  }

  // ---- CDP transport ----------------------------------------------------

  async function executeCdp(
    rt: CookieWriteRuntime,
    bridgeProvider: () => CdpBrowserBridge,
    params: { name: string; args: Record<string, unknown>; idempotency_key: string; approval_id?: string },
  ): Promise<CdpWriteResult> {
    const { name, args, idempotency_key } = params;
    const conversationUrn = args.conversation_urn ?? args.conversation_id;
    if (typeof conversationUrn !== "string" || !conversationUrn) {
      throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `${name}: conversation_urn is required`);
    }
    const conversationId = urnTail(conversationUrn, "conversation/") ?? conversationUrn;

    let request: BridgeWriteRequest;
    if (name === "send_message" || name === "reply_message") {
      const text = args.text;
      if (typeof text !== "string" || !text) {
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `${name}: text is required`);
      }
      if (name === "reply_message") {
        const replyUrn = args.reply_to_message_urn ?? args.reply_to ?? args.quote_urn;
        const replyTo = urnTail(replyUrn, "message/") ?? replyUrn;
        if (typeof replyTo !== "string" || !replyTo) {
          throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "reply_message: reply_to_message_urn is required");
        }
        request = {
          method: "reply",
          chat: conversationId,
          to: replyTo,
          text,
          idempotency_key,
        };
      } else {
        request = {
          method: "send",
          chat: conversationId,
          text,
          idempotency_key,
        };
      }
    } else if (name === "react") {
      const emoji = args.emoji;
      const messageUrn = args.message_urn ?? args.message_id;
      if (typeof emoji !== "string" || !emoji) {
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "react: emoji is required");
      }
      if (typeof messageUrn !== "string" || !messageUrn) {
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "react: message_urn is required");
      }
      request = {
        method: "react",
        chat: conversationId,
        message: urnTail(messageUrn, "message/") ?? messageUrn,
        type: emoji,
      };
    } else {
      throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, `unknown action: ${name}`);
    }
    void rt;
    return bridgeProvider().evaluateWrite(request);
  }

  return runtime;
}
