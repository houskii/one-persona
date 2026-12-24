/**
 * Native Chrome DevTools Protocol (CDP) browser bridge for the web write driver.
 *
 * Talks to a loopback Chrome DevTools endpoint directly over `fetch` + the
 * built-in `WebSocket` (Node 22+), with no third-party dependency and no
 * Playwright runtime. The same `web_bridge.js` payload that the legacy
 * Playwright worker evaluates inside the page is evaluated here with
 * `Runtime.evaluate`.
 *
 * Security guards:
 * - `cdp_url` must be strictly loopback (`127.0.0.1`, `localhost`, `[::1]`)
 *   with no path, query, or credentials (SSRF prevention).
 * - `messenger_url` must be HTTPS (or plain HTTP only for loopback hosts),
 *   with a non-empty hostname and no credentials.
 * - Errors never embed page HTML, cookies, tokens, or stack traces.
 *
 * Write safety:
 * - Write evaluations are serialized with an async mutex so concurrent
 *   actions never clobber the single page.
 * - Each call has a strict timeout (default 30 s).
 * - Committing a write (`send` / `reply` / `react`) that loses its response
 *   to a timeout or dropped socket throws `-32007 ambiguous_write`; the
 *   gateway then moves the approval to `awaiting_receipt` and the receipt
 *   check decides whether the write landed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { JSON_RPC_ERROR_CODES } from "@one-persona/protocol";
import { PluginRpcError } from "@one-persona/plugin-sdk";

/** Default per-call CDP evaluation timeout. */
export const CDP_DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Delay between SIGTERM and SIGKILL when tearing down a spawned browser.
 *
 * P0-4: must stay well under `op-contextd`'s `plugin.shutdown` grace
 * (`crates/contextd/src/server.rs`: 800 ms) so the SIGTERM -> SIGKILL
 * process-group teardown completes BEFORE the host kills the Node plugin
 * process (which would otherwise orphan Chrome).
 */
export const KILL_GRACE_MS = 350;
/** Maximum time to wait for a freshly spawned browser to expose its endpoint. */
const LAUNCH_ENDPOINT_TIMEOUT_MS = 20_000;
/** Cap on the page script source (the bundled bridge). */
const MAX_BRIDGE_SOURCE_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// URL validation (SSRF / credential guards)
// ---------------------------------------------------------------------------

// `URL.hostname` keeps the brackets around an IPv6 literal (`[::1]`), while
// configs and logs sometimes omit them; accept both spellings.
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * Validate a CDP endpoint URL. Accepts only `http(s)://` loopback URLs with an
 * explicit port, no path/query/fragment, and no credentials. Throws
 * `-32602 invalid_params` otherwise.
 */
export function validateCdpUrl(raw: string): URL {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "cdp_url must be a non-empty loopback URL such as http://127.0.0.1:9222",
    );
  }
  const url = parseUrl(raw.trim());
  if (!url) {
    throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "cdp_url is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "cdp_url must use http:// or https://");
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "cdp_url must point at a loopback host (127.0.0.1, localhost, or [::1]); refusing non-loopback CDP endpoints",
    );
  }
  if (url.username || url.password) {
    throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "cdp_url must not embed credentials");
  }
  if (!url.port) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "cdp_url must include an explicit loopback debugging port",
    );
  }
  if (url.pathname && url.pathname !== "/") {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "cdp_url must not include a path, query, or fragment",
    );
  }
  return new URL(`${url.protocol}//${url.host}`);
}

/**
 * Validate the messenger page URL. HTTPS is required for remote hosts; plain
 * HTTP is accepted only for loopback hosts (local test fixtures). Credentials
 * are always rejected.
 */
export function validateMessengerUrl(raw: string): URL {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "messenger_url is not configured",
    );
  }
  const url = parseUrl(raw.trim());
  if (!url) {
    throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "messenger_url is not a valid URL");
  }
  if (url.username || url.password) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.invalidParams,
      "messenger_url must not embed credentials",
    );
  }
  if (!url.hostname) {
    throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, "messenger_url must have a hostname");
  }
  if (url.protocol === "https:") {
    return url;
  }
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) {
    return url;
  }
  throw new PluginRpcError(
    JSON_RPC_ERROR_CODES.invalidParams,
    "messenger_url must use https:// (plain http is only allowed for loopback test hosts)",
  );
}

/**
 * Mirror of `playwright_worker.py:messenger_page`, hardened with a path
 * segment boundary.
 *
 * The old `startsWith` check let `/next/messenger-evil` (a different page on
 * the same host) authorize a write on the messenger page's behalf. The
 * expected path is normalized (trailing slashes removed) and the current
 * path must either BE that path or be nested under it (`basePath + "/"`).
 */
export function isMessengerPage(currentUrl: string, expectedUrl: string): boolean {
  try {
    const current = new URL(currentUrl);
    const expected = new URL(expectedUrl);
    if (current.protocol !== expected.protocol) return false;
    if (current.host !== expected.host) return false;
    const basePath = expected.pathname.replace(/\/+$/, "");
    if (basePath === "") return true; // expected root: any path on the host matches
    return current.pathname === basePath || current.pathname.startsWith(basePath + "/");
  } catch {
    return false;
  }
}

/** Stable label that never leaks `origin/<account>` or any profile secret. */
export function scopeFingerprint(scope: string): string {
  return `scope-${createHash("sha256").update(scope).digest("hex").slice(0, 12)}`;
}

function sanitizeErrorLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Only short identifier-ish labels from the bridge; never free text.
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(trimmed)) return null;
  return trimmed;
}

/** Bridge method -> gateway action name, used only in sanitized error messages. */
const ACTION_NAMES: Record<string, string> = {
  send: "send_message",
  reply: "reply_message",
  react: "react",
};

/**
 * Write methods whose delivery is ambiguous once they have been dispatched
 * into the page runtime. `send` / `reply` / `react` all mutate state inside
 * the page, so any in-page timeout / unconfirmed outcome must surface as
 * `-32007 ambiguous_write` (never `accepted`, never `-32004`).
 */
const AMBIGUOUS_METHODS = new Set(["send", "reply", "react"]);

/**
 * Write statuses returned by `web_bridge.js` that mean "the write may or may
 * not have landed". Anything else (e.g. `read_back_verified`, `accepted`) is
 * a confirmed delivery.
 */
const AMBIGUOUS_BRIDGE_STATUSES = new Set(["unconfirmed", "timeout", "pending"]);

/** Substrings that identify an in-page send/react timeout error label. */
const IN_PAGE_TIMEOUT_PATTERN = /(timeout|timed[_\s-]?out|unconfirmed|pending)/i;

/**
 * Whether a bridge error label / status represents an in-page timeout or an
 * unconfirmed delivery. Only short identifier-like labels can reach here
 * (the bridge response parser sanitizes them).
 */
function isAmbiguousBridgeOutcome(method: string, label: string | null | undefined): boolean {
  if (!AMBIGUOUS_METHODS.has(method)) return false;
  if (!label) return false;
  return AMBIGUOUS_BRIDGE_STATUSES.has(label.toLowerCase()) || IN_PAGE_TIMEOUT_PATTERN.test(label);
}

// ---------------------------------------------------------------------------
// Public types / config
// ---------------------------------------------------------------------------

export type WriteBridgeMode = "http" | "cdp_browser";

export interface CdpBridgeConfig {
  /** Attach to an existing loopback Chrome/Chromium debugging endpoint. */
  cdp_url?: string;
  /** Messenger page URL (required). */
  messenger_url?: string;
  /** Browser profile directory (default `~/.one-persona/browser/default`). */
  profile_dir?: string;
  /** Chrome/Chromium executable used when `cdp_url` is not configured. */
  chrome_binary?: string;
  /**
   * Extra arguments appended after the standard Chrome flags (used by the
   * P0-4 launch tests to run a dummy browser script through `node`).
   */
  chrome_args_hint?: string;
  /**
   * Max time to wait for a freshly launched browser to expose its CDP
   * endpoint (default 20 s). Primarily useful for tests.
   */
  launch_endpoint_timeout_ms?: number;
  /** Run headless (default true). */
  headless?: boolean;
  /** Expected account scope; actions on a different account are refused. */
  expected_scope?: string;
  /** Per-call timeout in milliseconds (default 30_000). */
  timeout_ms?: number;
}

export interface CdpBridgeOptions {
  config?: Partial<CdpBridgeConfig>;
  /** Override the bundled `web_bridge.js` source (tests can use a stub). */
  bridgeScript?: string;
  /** Override the bundled bridge loader (tests). */
  loadBridgeScript?: () => Promise<string>;
}

export interface CdpWriteResult {
  outcome: "accepted";
  driver_ref: string;
  message_id?: string;
  status?: string;
  details?: Record<string, unknown>;
}

export interface CdpHealthResult {
  status: "ok" | "auth_required" | "degraded";
  message?: string;
  details?: Record<string, unknown>;
}

export interface BridgeWriteRequest {
  method: "send" | "reply" | "react";
  chat: string;
  text?: string;
  to?: string;
  message?: string;
  type?: string;
  idempotency_key?: string;
}

// ---------------------------------------------------------------------------
// Bundled bridge source
// ---------------------------------------------------------------------------

const here = dirname(fileURLToPath(import.meta.url));

/** Resolve the bundled `web_bridge.js` shipped in `<plugin>/assets/`. */
export function resolveBridgeAssetPath(): string {
  // Works from `dist/*.js` and `src/*.ts` alike: `here/..` is the plugin root.
  const pluginRoot = resolve(here, "..");
  return resolve(pluginRoot, "assets", "web_bridge.js");
}

async function loadBundledBridgeScript(): Promise<string> {
  const assetPath = resolveBridgeAssetPath();
  const raw = await readFile(assetPath, "utf8");
  if (Buffer.byteLength(raw, "utf8") > MAX_BRIDGE_SOURCE_BYTES) {
    throw new Error("web_bridge.js asset exceeds size limit");
  }
  return raw.trim();
}

// ---------------------------------------------------------------------------
// Async mutex
// ---------------------------------------------------------------------------

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }
}

// ---------------------------------------------------------------------------
// DevTools HTTP helpers
// ---------------------------------------------------------------------------

interface CdpTarget {
  id?: string;
  type?: string;
  url?: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

async function fetchJson(url: string, timeoutMs: number, externalSignal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const onExternalAbort = (): void => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // P0-1: never follow HTTP 3xx redirects. The CDP endpoint is loopback;
    // a redirect to a non-loopback host would turn the bridge into an SSRF
    // proxy. `redirect: "error"` makes `fetch` reject on any 3xx response.
    const response = await fetch(url, {
      redirect: "error",
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return (await response.json()) as unknown;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

async function listTargets(cdpBase: string, timeoutMs: number, signal?: AbortSignal): Promise<CdpTarget[]> {
  const payload = await fetchJson(`${cdpBase}/json/list`, timeoutMs, signal);
  if (!Array.isArray(payload)) return [];
  return payload.filter((entry): entry is CdpTarget => entry !== null && typeof entry === "object");
}

function pickPageTarget(targets: CdpTarget[]): CdpTarget | null {
  const pages = targets.filter((t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string");
  if (pages.length > 0) return pages[0]!;
  // Some Chrome builds omit `type` on the new-tab target.
  return targets.find((t) => typeof t.webSocketDebuggerUrl === "string") ?? null;
}

function wsUrlFor(cdpBase: string, target: CdpTarget): string {
  const ws = target.webSocketDebuggerUrl;
  if (typeof ws === "string" && ws) {
    let parsed: URL;
    try {
      parsed = new URL(ws);
    } catch {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "CDP page target returned a malformed WebSocket URL",
      );
    }
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "CDP page target returned a non-WebSocket URL",
      );
    }
    // The endpoint we talk to is loopback; a ws URL pointing anywhere else is
    // refused rather than followed.
    if (!isLoopbackHost(parsed.hostname)) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "CDP page target returned a non-loopback WebSocket URL; refusing to attach",
      );
    }
    return parsed.toString();
  }
  if (typeof target.id === "string" && target.id) {
    return `${cdpBase.replace(/^http/, "ws")}/devtools/page/${target.id}`;
  }
  throw new PluginRpcError(
    JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
    "CDP page target has no WebSocket debugger URL",
  );
}

/** Find an ephemeral, currently free loopback port. */
async function pickEphemeralPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", (err) => reject(err));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => {
        if (port > 0) resolvePort(port);
        else reject(new Error("could not allocate a loopback port"));
      });
    });
  });
}

function chromeCandidates(binary?: string): string[] {
  if (binary) return [binary];
  if (process.platform === "darwin") {
    return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  }
  return ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
}

// ---------------------------------------------------------------------------
// CDP JSON-RPC client (one WebSocket connection)
// ---------------------------------------------------------------------------

class CdpSocket {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(private readonly wsUrl: string) {}

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && !this.closed;
  }

  async connect(timeoutMs: number): Promise<void> {
    if (this.isOpen) return;
    this.closed = false;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.rejectAll(new Error("cdp_connect_timeout"));
        reject(new Error("cdp_connect_timeout"));
      }, timeoutMs);
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      ws.addEventListener("open", () => settle(resolve));
      ws.addEventListener("error", () => {
        settle(() => reject(new Error("cdp_connect_failed")));
        this.onTransportClosed("cdp_socket_error");
      });
      ws.addEventListener("close", () => {
        settle(() => reject(new Error("cdp_socket_closed")));
        this.onTransportClosed("cdp_socket_closed");
      });
      ws.addEventListener("message", (event: MessageEvent) => {
        const data = typeof event.data === "string" ? event.data : "";
        if (!data) return;
        let frame: { id?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown } };
        try {
          frame = JSON.parse(data) as typeof frame;
        } catch {
          return;
        }
        if (typeof frame.id !== "number") return;
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.error) pending.reject(new Error("cdp_rpc_error"));
        else pending.resolve(frame.result);
      });
    });
  }

  private onTransportClosed(reason: string): void {
    this.rejectAll(new Error(reason));
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  /** Send one CDP command and await its result with a strict timeout. */
  send(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || this.closed) {
        reject(new Error("cdp_socket_not_open"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("cdp_timeout"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("cdp_send_failed"));
      }
    });
  }

  /** Close the WebSocket without waiting for a handshake reply. */
  close(): void {
    this.closed = true;
    this.rejectAll(new Error("cdp_socket_closed"));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, "shutdown");
      } catch {
        /* ignore */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// The browser bridge
// ---------------------------------------------------------------------------

interface SpawnedBrowser {
  child: ChildProcess;
  pid: number;
  cdpBase: string;
}

export class CdpBrowserBridge {
  private readonly config: CdpBridgeConfig;
  private readonly mutex = new AsyncMutex();
  private bridgeScript: string | null = null;
  private readonly bridgeLoader: () => Promise<string>;
  private socket: CdpSocket | null = null;
  private socketUrl: string | null = null;
  private spawned: SpawnedBrowser | null = null;
  private launching: Promise<void> | null = null;
  private shuttingDown = false;
  private readonly shutdownController = new AbortController();

  constructor(options: CdpBridgeOptions = {}) {
    this.config = { ...(options.config ?? {}) };
    this.bridgeLoader =
      options.loadBridgeScript ??
      (async () => {
        if (options.bridgeScript !== undefined) return options.bridgeScript.trim();
        return loadBundledBridgeScript();
      });
  }

  get timeoutMs(): number {
    const fromConfig = this.config.timeout_ms;
    const envRaw = process.env.ONE_PERSONA_CDP_TIMEOUT_MS;
    const envValue = envRaw !== undefined && envRaw !== "" ? Number(envRaw) : NaN;
    for (const candidate of [fromConfig, envValue]) {
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 100) {
        return Math.floor(candidate);
      }
    }
    return CDP_DEFAULT_TIMEOUT_MS;
  }

  private get messengerUrl(): URL | null {
    const raw = this.config.messenger_url ?? process.env.ONE_PERSONA_MESSENGER_URL ?? "";
    if (!raw.trim()) return null;
    return validateMessengerUrl(raw);
  }

  private get profileDir(): string {
    const raw = this.config.profile_dir ?? join(homedir(), ".one-persona", "browser", "default");
    if (raw === "~") return homedir();
    if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
    return raw;
  }

  /** Configured CDP attach base URL (validated; throws when invalid). */
  private attachBaseUrl(): string | null {
    const raw = this.config.cdp_url;
    if (!raw || !raw.trim()) return null;
    return validateCdpUrl(raw).toString().replace(/\/+$/, "");
  }

  // ---- health ----------------------------------------------------------

  /**
   * Report connection state without spawning Chrome for an unconfigured or
   * unvalidated configuration.
   */
  async health(): Promise<CdpHealthResult> {
    const baseDetails: Record<string, unknown> = { mode: "cdp_browser" };
    const configuredMessenger = this.config.messenger_url ?? process.env.ONE_PERSONA_MESSENGER_URL ?? "";
    if (!configuredMessenger.trim()) {
      return {
        status: "auth_required",
        message: "messenger_url is not configured for cdp_browser mode",
        details: baseDetails,
      };
    }
    let messenger: URL;
    try {
      messenger = validateMessengerUrl(configuredMessenger);
    } catch (err) {
      return {
        status: "auth_required",
        message: safeErrorLabel(err, "messenger_url is invalid"),
        details: baseDetails,
      };
    }
    try {
      this.attachBaseUrl();
    } catch (err) {
      return {
        status: "degraded",
        message: safeErrorLabel(err, "cdp_url is invalid"),
        details: baseDetails,
      };
    }
    try {
      return await this.mutex.run(async () => {
        const socket = await this.ensureSocket();
        const pageUrl = await this.currentPageUrl(socket);
        if (!isMessengerPage(pageUrl, messenger.toString())) {
          return {
            status: "auth_required" as const,
            message: `messenger web session requires login in profile ${this.profileDir}`,
            details: { ...baseDetails, reasoning: "login_required" },
          };
        }
        const account = await this.evaluateBridge(socket, { method: "account" }, this.timeoutMs);
        if (!account.ok) {
          return {
            status: "auth_required" as const,
            message: `messenger web session requires login in profile ${this.profileDir}`,
            details: { ...baseDetails, reasoning: account.error },
          };
        }
        const scope = accountScope(account);
        const expected = this.config.expected_scope;
        if (expected && (!scope || scope !== expected)) {
          return {
            status: "auth_required" as const,
            message: "messenger web session account does not match expected_scope",
            details: { ...baseDetails, reasoning: "scope_mismatch" },
          };
        }
        return {
          status: "ok" as const,
          message: "messenger web session is logged in",
          details: {
            ...baseDetails,
            scope: scope ? scopeFingerprint(scope) : null,
          },
        };
      });
    } catch (err) {
      return {
        status: "degraded",
        message: safeErrorLabel(err, "cdp_unreachable"),
        details: baseDetails,
      };
    }
  }

  // ---- writes ----------------------------------------------------------

  /**
   * Evaluate a write through the page bridge. Throws `PluginRpcError` with
   * the gateway's standard plugin codes.
   */
  async evaluateWrite(request: BridgeWriteRequest): Promise<CdpWriteResult> {
    const messenger = this.messengerUrl;
    if (!messenger) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.authRequired,
        "messenger_url is not configured",
        { code: "auth_required" },
      );
    }
    const timeoutMs = this.timeoutMs;
    return this.mutex.run(async () => {
      this.throwIfShuttingDown();
      const socket = await this.ensureSocket();
      this.throwIfShuttingDown();
      const pageUrl = await this.currentPageUrl(socket);
      this.throwIfShuttingDown();
      if (!isMessengerPage(pageUrl, messenger.toString())) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.authRequired,
          `messenger web session requires login in profile ${this.profileDir}`,
          { code: "auth_required", reasoning: "login_required" },
        );
      }
      const account = await this.evaluateBridge(socket, { method: "account" }, timeoutMs);
      this.throwIfShuttingDown();
      if (!account.ok) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.authRequired,
          `messenger web session requires login in profile ${this.profileDir}`,
          { code: "auth_required", reasoning: account.error },
        );
      }
      const scope = accountScope(account);
      const expected = this.config.expected_scope;
      if (expected && (!scope || scope !== expected)) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.targetMismatch,
          "messenger account scope does not match expected_scope",
          { code: "target_mismatch", reasoning: "scope_mismatch" },
        );
      }
      this.throwIfShuttingDown();
      const payload = this.toBridgeRequest(request, scope ?? undefined);
      let response: BridgeEvalResponse;
      try {
        response = await this.evaluateBridge(socket, payload, timeoutMs);
      } catch (err) {
        // The write command was already dispatched into the page runtime. A
        // timeout or transport drop here is ambiguous: never let the gateway
        // treat it as a clean failure that could be retried (double-send).
        this.invalidateSocket();
        const reason = safeErrorLabel(err, "transport_error");
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.ambiguousWrite,
          `ambiguous write: ${request.method} was dispatched to the browser page but the CDP transport failed (${reason})`,
          { code: "ambiguous_write", action: request.method },
        );
      }
      if (!response.ok) {
        throw this.bridgeErrorToRpc(response, request.method);
      }
      return toWriteResult(request, response);
    });
  }

  private toBridgeRequest(request: BridgeWriteRequest, scope: string | undefined): Record<string, unknown> {
    const base: Record<string, unknown> = { chat: request.chat, ...(scope ? { scope } : {}) };
    if (request.method === "send") {
      return {
        ...base,
        method: "send",
        text: request.text ?? "",
        to: null,
        // `web_bridge.js` keys the send receipt on `request_id` (the `cid`
        // stored on the message); `idempotency_key` is carried along as the
        // canonical task-level name so callers/tests can assert on it.
        request_id: request.idempotency_key,
        idempotency_key: request.idempotency_key,
        format: "text",
      };
    }
    if (request.method === "reply") {
      return {
        ...base,
        method: "reply",
        text: request.text ?? "",
        to: request.to ?? null,
        request_id: request.idempotency_key,
        idempotency_key: request.idempotency_key,
        format: "text",
      };
    }
    return {
      ...base,
      method: "react",
      // `web_bridge.js` reads `message` + `type`; `message_id` + `emoji` are
      // carried as canonical aliases for the task-level request shape.
      message: request.message ?? "",
      message_id: request.message ?? "",
      type: request.type ?? "",
      emoji: request.type ?? "",
      remove: false,
    };
  }

  private bridgeErrorToRpc(response: BridgeErrorResponse, method: string): PluginRpcError {
    const error = response.error ?? "messenger_request_failed";
    const actionName = ACTION_NAMES[method] ?? method;
    // P0-2: an in-page send/react timeout or unconfirmed delivery means the
    // write was already dispatched into the page and may have landed. Map it
    // to `-32007 ambiguous_write` (never `-32004`, never `accepted`) so the
    // gateway moves the approval to `awaiting_receipt` instead of treating it
    // as a clean failure that could be retried.
    if (isAmbiguousBridgeOutcome(method, error)) {
      return new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.ambiguousWrite,
        `ambiguous write: ${actionName} timed out in the browser page and the delivery is unconfirmed (${error})`,
        { code: "ambiguous_write", action: method, reasoning: error },
      );
    }
    if (error === "messenger_account_changed" || error === "messenger_account_unavailable") {
      return new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.authRequired,
        `messenger account changed or is unavailable while ${actionName}`,
        { code: "auth_required", reasoning: error },
      );
    }
    if (
      error === "message_not_in_chat" ||
      error === "reply_message_not_in_chat" ||
      error === "unsupported_or_unverified_chat" ||
      error === "message_unavailable"
    ) {
      return new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.targetMismatch,
        `messenger target mismatch while ${actionName}`,
        { code: "target_mismatch", reasoning: error },
      );
    }
    return new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      `messenger bridge failed while ${actionName}`,
      { code: error, action: method },
    );
  }

  // ---- page session + transport lifecycle -------------------------------

  private invalidateSocket(): void {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
      this.socketUrl = null;
    }
  }

  private async ensureSocket(): Promise<CdpSocket> {
    this.throwIfShuttingDown();
    if (this.socket?.isOpen && this.socketUrl) return this.socket;
    this.invalidateSocket();
    await this.ensureBrowserEndpoint();
    this.throwIfShuttingDown();
    const base = this.socketBase();
    let targets: CdpTarget[];
    try {
      targets = await listTargets(base, this.timeoutMs, this.shutdownController.signal);
    } catch {
      this.throwIfShuttingDown();
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "the browser CDP endpoint is unreachable",
      );
    }
    this.throwIfShuttingDown();
    const target = pickPageTarget(targets);
    if (!target) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "no CDP page target is available in the browser",
      );
    }
    const wsUrl = wsUrlFor(base, target);
    const socket = new CdpSocket(wsUrl);
    const onShutdownAbort = (): void => socket.close();
    this.shutdownController.signal.addEventListener("abort", onShutdownAbort, { once: true });
    try {
      this.throwIfShuttingDown();
      await socket.connect(Math.min(this.timeoutMs, 10_000));
    } catch {
      socket.close();
      this.throwIfShuttingDown();
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "unable to connect to the browser CDP WebSocket",
      );
    } finally {
      this.shutdownController.signal.removeEventListener("abort", onShutdownAbort);
    }
    if (this.shuttingDown) {
      socket.close();
      this.throwIfShuttingDown();
    }
    this.socket = socket;
    this.socketUrl = wsUrl;
    return socket;
  }

  /**
   * Resolve the URL of the exact page attached to `socket`.
   *
   * P0-1: `location.href` is evaluated on the **attached socket** and is the
   * sole source of truth. Never fall back to `/json/list` (another tab's URL
   * must never authorize a write on the attached socket); if `location.href`
   * cannot be read, fail closed with `""` (`auth_required`).
   */
  private async currentPageUrl(socket: CdpSocket): Promise<string> {
    try {
      const result = await socket.send(
        "Runtime.evaluate",
        { expression: "location.href", returnByValue: true, awaitPromise: false },
        Math.min(this.timeoutMs, 5_000),
      );
      return extractEvaluateString(result) ?? "";
    } catch {
      return "";
    }
  }

  private socketBase(): string {
    if (this.spawned) return this.spawned.cdpBase;
    const attached = this.attachBaseUrl();
    if (attached) return attached;
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.authRequired,
      "cdp_url or a launchable browser is not configured",
    );
  }

  private async ensureBrowserEndpoint(): Promise<void> {
    if (this.shuttingDown) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "browser bridge is shutting down",
      );
    }
    if (this.spawned) return;
    if (this.config.cdp_url) return; // Attach mode.
    if (!this.launching) {
      this.launching = this.launchBrowser().finally(() => {
        this.launching = null;
      });
    }
    await this.launching;
  }

  /**
   * Spawn Chrome/Chromium detached in its own process group.
   *
   * P0-4: every failure path (spawn error, endpoint timeout, navigation
   * error, or shutdown racing the launch) must tear down the freshly spawned
   * process group and clear `this.spawned` before throwing, so no browser
   * process is ever orphaned.
   */
  private async launchBrowser(): Promise<void> {
    const profileDir = this.profileDir;
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    try {
      await chmod(profileDir, 0o700);
    } catch {
      /* best effort on filesystems without POSIX modes */
    }
    // Shutdown may have arrived while we were preparing the profile dir.
    this.throwIfShuttingDown();
    const port = await pickEphemeralPort();
    const cdpBase = `http://127.0.0.1:${port}`;
    const headless = this.config.headless !== false;
    const candidates = chromeCandidates(this.config.chrome_binary);
    let lastError: unknown = null;
    // Optional extra args run as the binary's leading arguments (e.g. a test
    // dummy browser script passed to `node`).
    const extraArgs = this.config.chrome_args_hint ? [this.config.chrome_args_hint] : [];
    for (const binary of candidates) {
      this.throwIfShuttingDown();
      if (binary.includes("/") && !existsSync(binary)) continue;
      try {
        const child = await spawnChrome(binary, port, profileDir, headless, extraArgs);
        this.spawned = { child, pid: child.pid ?? -1, cdpBase };
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!this.spawned) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "could not launch a Chrome/Chromium browser for cdp_browser mode",
        {
          code: "browser_launch_failed",
          reasoning: safeErrorLabel((lastError as Error)?.message, "spawn_failed"),
        },
      );
    }
    const endpointTimeout =
      typeof this.config.launch_endpoint_timeout_ms === "number" &&
      Number.isFinite(this.config.launch_endpoint_timeout_ms) &&
      this.config.launch_endpoint_timeout_ms > 0
        ? Math.floor(this.config.launch_endpoint_timeout_ms)
        : LAUNCH_ENDPOINT_TIMEOUT_MS;
    try {
      await this.waitForEndpoint(cdpBase, endpointTimeout);
      this.throwIfShuttingDown();
      await this.openMessengerTab();
      this.throwIfShuttingDown();
    } catch (err) {
      // Any launch failure (or a shutdown that raced the launch) tears the
      // process group down immediately and clears `this.spawned` so the next
      // call retries cleanly instead of leaking a zombie browser.
      await this.teardownSpawned();
      throw err;
    }
  }

  private throwIfShuttingDown(): void {
    if (!this.shuttingDown) return;
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      "browser bridge is shutting down",
    );
  }

  /** Tear down `this.spawned` (if any) and clear it. Idempotent. */
  private async teardownSpawned(): Promise<void> {
    const spawned = this.spawned;
    this.spawned = null;
    if (!spawned) return;
    await terminateProcessGroup(spawned.pid).catch(() => undefined);
  }

  /** Sleep up to `ms`, resolving early as soon as `shuttingDown` flips. */
  private sleepUnlessShutdown(ms: number): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    return new Promise<void>((resolveSleep) => {
      const timer = setTimeout(() => {
        clearInterval(poller);
        resolveSleep();
      }, ms);
      const poller = setInterval(() => {
        if (this.shuttingDown) {
          clearTimeout(timer);
          clearInterval(poller);
          resolveSleep();
        }
      }, 10);
    });
  }

  private async waitForEndpoint(cdpBase: string, timeoutMs: number): Promise<void> {
    const start = Date.now();
    let delay = 50;
    while (Date.now() - start < timeoutMs) {
      // P0-4: bail out of the endpoint wait immediately when shutdown arrives
      // so the launch teardown (and `shutdown()`'s await of `launching`)
      // completes fast instead of waiting out the full 20 s launch timeout.
      this.throwIfShuttingDown();
      const exitCode = this.spawned?.child.exitCode;
      if (exitCode !== null && exitCode !== undefined) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
          "the launched browser exited before its CDP endpoint became available",
        );
      }
      try {
        await listTargets(cdpBase, 1_000, this.shutdownController.signal);
        return;
      } catch {
        this.throwIfShuttingDown();
        /* not ready yet */
      }
      await this.sleepUnlessShutdown(delay);
      delay = Math.min(delay * 2, 500);
    }
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      "the launched browser did not expose a CDP endpoint in time",
    );
  }

  private async openMessengerTab(): Promise<void> {
    this.throwIfShuttingDown();
    const messenger = this.messengerUrl;
    if (!messenger) return;
    const base = this.socketBase();
    const targets = await listTargets(base, this.timeoutMs, this.shutdownController.signal).catch(() => [] as CdpTarget[]);
    this.throwIfShuttingDown();
    const page = pickPageTarget(targets);
    if (page && typeof page.url === "string" && isMessengerPage(page.url, messenger.toString())) {
      return;
    }
    let wsUrl: string;
    try {
      wsUrl = wsUrlFor(base, page ?? {});
    } catch {
      return; // No target yet; the browser will create one once navigated.
    }
    const nav = new CdpSocket(wsUrl);
    const onShutdownAbort = (): void => nav.close();
    this.shutdownController.signal.addEventListener("abort", onShutdownAbort, { once: true });
    try {
      await nav.connect(Math.min(this.timeoutMs, 10_000));
      await nav.send("Page.navigate", { url: messenger.toString() }, Math.min(this.timeoutMs, 15_000));
    } catch {
      /* best effort: the caller will evaluate against the current page */
    } finally {
      this.shutdownController.signal.removeEventListener("abort", onShutdownAbort);
      nav.close();
    }
  }

  // ---- bridge evaluation ------------------------------------------------

  private async evaluateBridge(
    socket: CdpSocket,
    request: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<BridgeEvalResponse> {
    const script = await this.bridgeScriptSource();
    // `web_bridge.js` is an async arrow `(request, attachmentHandler) => {…}`.
    // Evaluate it inside an async IIFE so `awaitPromise` resolves to a JSON string.
    const expression = `(async () => { const bridge = (${script}); return await bridge(${JSON.stringify(request)}, null); })()`;
    const result = await socket.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs,
    );
    if (extractException(result)) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
        "the page bridge threw an exception",
        { code: "bridge_exception" },
      );
    }
    return parseBridgeResponse(extractEvaluateString(result));
  }

  private async bridgeScriptSource(): Promise<string> {
    if (this.bridgeScript === null) {
      const loaded = await this.bridgeLoader();
      if (Buffer.byteLength(loaded, "utf8") > MAX_BRIDGE_SOURCE_BYTES) {
        throw new PluginRpcError(
          JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
          "the web bridge script is too large",
        );
      }
      this.bridgeScript = loaded;
    }
    return this.bridgeScript;
  }

  // ---- shutdown ---------------------------------------------------------

  /**
   * Close the CDP socket and tear down any Chrome process group this plugin
   * spawned. An externally attached `cdp_url` browser is never touched.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.shutdownController.abort();
    this.invalidateSocket();
    // P0-4: abort any in-flight `/json/list` or `Page.navigate` immediately,
    // start tearing down any already-spawned browser right away (do NOT block
    // behind a hanging 1s probe), then also await `launching` and tear down
    // again in case a spawn completed concurrently.
    await this.teardownSpawned();
    const launching = this.launching;
    if (launching) {
      await launching.catch(() => undefined);
    }
    await this.teardownSpawned();
  }
}

// ---------------------------------------------------------------------------
// Process-group teardown
// ---------------------------------------------------------------------------

async function terminateProcessGroup(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return; // already gone
    }
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    try {
      process.kill(-pid, 0);
    } catch {
      return; // group gone
    }
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function spawnChrome(
  binary: string,
  port: number,
  profileDir: string,
  headless: boolean,
  extraArgs: string[] = [],
): Promise<ChildProcess> {
  return new Promise((resolveChild, reject) => {
    const args = [
      ...extraArgs,
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      ...(headless ? ["--headless=new"] : []),
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      "about:blank",
    ];
    let child: ChildProcess;
    try {
      child = spawn(binary, args, { stdio: ["ignore", "ignore", "ignore"], detached: true });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolveChild(child);
    });
  });
}

// ---------------------------------------------------------------------------
// Runtime.evaluate result helpers
// ---------------------------------------------------------------------------

interface BridgeSuccessResponse {
  ok: true;
  result?: unknown;
}

interface BridgeErrorResponse {
  ok: false;
  error?: string;
  code?: number | null;
}

export type BridgeEvalResponse = BridgeSuccessResponse | BridgeErrorResponse;

function accountScope(response: BridgeEvalResponse): string | null {
  if (!response.ok) return null;
  const result = (response.result ?? {}) as Record<string, unknown>;
  return typeof result.scope === "string" && result.scope ? result.scope : null;
}

function extractException(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  return Boolean((result as { exceptionDetails?: unknown }).exceptionDetails);
}

function extractEvaluateString(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const remote = (result as { result?: { type?: unknown; value?: unknown } }).result;
  if (!remote || typeof remote.value !== "string") return null;
  return remote.value;
}

function parseBridgeResponse(raw: string | null): BridgeEvalResponse {
  if (raw === null) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      "the page bridge returned no payload",
      { code: "invalid_bridge_response" },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      "the page bridge returned an invalid JSON payload",
      { code: "invalid_bridge_response" },
    );
  }
  if (!parsed || typeof parsed !== "object") {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      "the page bridge returned an invalid payload",
      { code: "invalid_bridge_response" },
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.ok === true) {
    return { ok: true, result: record.result };
  }
  const error = typeof record.error === "string" ? record.error : "messenger_request_failed";
  return {
    ok: false,
    error: sanitizeErrorLabel(error) ?? "messenger_request_failed",
    code: typeof record.code === "number" ? record.code : null,
  };
}

function toWriteResult(request: BridgeWriteRequest, response: BridgeEvalResponse): CdpWriteResult {
  if (!response.ok) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.transientMirrorError,
      `messenger bridge failed while ${request.method}`,
    );
  }
  const result = (response.result ?? {}) as Record<string, unknown>;
  const status = typeof result.status === "string" ? result.status : "accepted";
  // P0-2: a successful-looking bridge response whose status is `unconfirmed`,
  // `timeout` or `pending` is still an ambiguous write — the page runtime
  // dispatched the write but could not confirm it. NEVER report `accepted`.
  if (isAmbiguousBridgeOutcome(request.method, status)) {
    throw new PluginRpcError(
      JSON_RPC_ERROR_CODES.plugin.ambiguousWrite,
      `ambiguous write: ${ACTION_NAMES[request.method] ?? request.method} was dispatched to the browser page but the in-page delivery is ${status}`,
      { code: "ambiguous_write", action: request.method, reasoning: status },
    );
  }
  const messageId = typeof result.message_id === "string" && result.message_id ? result.message_id : undefined;
  const driverRef =
    request.method === "react"
      ? `web:react:${String(result.chat_id ?? request.chat)}:${String(result.message_id ?? request.message ?? "")}:${String(result.type ?? request.type ?? "")}`
      : `web:${status}:${messageId ?? request.idempotency_key ?? "unknown"}`;
  return {
    outcome: "accepted",
    driver_ref: driverRef,
    ...(messageId ? { message_id: messageId } : {}),
    status,
    details: {
      bridge_status: status,
      chat_id: result.chat_id ?? request.chat,
      ...(typeof result.request_id === "string" ? { request_id: result.request_id } : {}),
    },
  };
}

function safeErrorLabel(err: unknown, fallback: string): string {
  if (err instanceof PluginRpcError) return err.message;
  if (err instanceof Error) {
    const label = sanitizeErrorLabel(err.message);
    if (label) return label;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Singleton accessor (shared across health + execute for one config)
// ---------------------------------------------------------------------------

let sharedBridge: { key: string; bridge: CdpBrowserBridge } | null = null;

/** Build the config identity key used to share one bridge per config. */
function bridgeKey(config: CdpBridgeConfig): string {
  return JSON.stringify({
    cdp_url: config.cdp_url ?? null,
    messenger_url: config.messenger_url ?? null,
    profile_dir: config.profile_dir ?? null,
    chrome_binary: config.chrome_binary ?? null,
    chrome_args_hint: config.chrome_args_hint ?? null,
    launch_endpoint_timeout_ms: config.launch_endpoint_timeout_ms ?? null,
    headless: config.headless ?? null,
    expected_scope: config.expected_scope ?? null,
    timeout_ms: config.timeout_ms ?? null,
  });
}

/** Get or create the process-wide bridge for a config key. */
export function getSharedCdpBridge(config: CdpBridgeConfig): CdpBrowserBridge {
  const key = bridgeKey(config);
  if (sharedBridge && sharedBridge.key === key) return sharedBridge.bridge;
  // A different config replaces the shared bridge; shut the previous one down
  // in the background so its spawned Chrome is not orphaned.
  const previous = sharedBridge?.bridge;
  const bridge = new CdpBrowserBridge({ config });
  sharedBridge = { key, bridge };
  if (previous) void previous.shutdown();
  return bridge;
}

/** Tear down the shared bridge (called by `plugin.shutdown`). */
export async function shutdownSharedCdpBridge(): Promise<void> {
  const current = sharedBridge;
  sharedBridge = null;
  if (current) await current.bridge.shutdown();
}
