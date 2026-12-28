/**
 * `InteractionGatewayServer` — the L2 interaction gateway (`op-server`).
 *
 * Built on Node's `http` server with zero framework dependencies:
 *  - REST `/api/v1/*` endpoints with the unified response envelope
 *  - three-client auth (Web cookie+CSRF, Mobile bearer pairing, Headless API keys)
 *  - multiplexed `/api/v1/stream` over SSE and WebSocket (native upgrade)
 *  - optional static web bundle hosting (`staticDir`)
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";

import {
  GATEWAY_ERROR_CODES,
  parseStreamSubscription,
  replyTarget,
  TOKEN_SCOPES,
  type ActionResult,
  type ApprovalRecord,
  type ContextItem,
  type TokenScope,
} from "@one-persona/protocol";
import {
  scopedMessages, buildScopedGraph, analyzeGraph,
  AgentChatNotFoundError,
  AgentChatValidationError,
  AmaValidationError,
  BackfillConflictError,
  BackfillValidationError,
  CustomAnalysisValidationError,
  type Orchestrator,
} from "@one-persona/orchestration";
import type { ContextdClient } from "@one-persona/plugin-sdk";

import { Authenticator, requireScopes, type Principal } from "./auth/authenticator.js";
import { AuthStore, dedupeScopes } from "./auth/auth-store.js";
import { randomToken, safeEqual, sha256Hex } from "./auth/crypto.js";
import { ApiError, mapUpstreamError, toEnvelopeError } from "./errors.js";
import {
  compileRoute,
  getHeader,
  matchRoute,
  qs,
  qsBool,
  qsInt,
  readJsonObject,
  sendJson,
  sendSuccess,
  type HttpContext,
  type RouteSpec,
} from "./http.js";
import { serveStatic } from "./static.js";
import { StreamHub, resolveAfterSeq } from "./stream.js";
import {
  MAX_WS_MESSAGE_BYTES,
  acceptWebSocket,
  type WsConnection,
} from "./ws.js";

export interface InteractionGatewayOptions {
  /** Socket path of `op-contextd` (used to build a ContextdClient when `contextd` is omitted). */
  socketPath?: string;
  /** Pre-built L4 client (tests / CLI). */
  contextd?: ContextdClient;
  /** L3 orchestrator mounted behind the gateway. */
  orchestrator?: Orchestrator;
  /** State directory for auth.json + orchestration state. */
  stateDir: string;
  host?: string;
  port?: number;
  /** Optional static web bundle directory (Phase 5 apps/web). */
  staticDir?: string;
  /** Extra allowed `Origin`s for mutating cookie-auth requests. */
  allowedOrigins?: string[];
  /** Force `Secure` on session cookies. */
  secureCookies?: boolean;
  /** Trust `X-Forwarded-Proto` behind a TLS proxy. */
  trustProxy?: boolean;
  /** Web session TTL (default 12h). */
  webSessionTtlMs?: number;
  /** Access token TTL (default 1h). */
  accessTokenTtlMs?: number;
  /** Refresh token TTL (default 30d). */
  refreshTokenTtlMs?: number;
  /** One-time pairing code TTL (default 5 min). */
  pairingCodeTtlMs?: number;
  /** Context event poll interval for the stream (default 100ms). */
  streamPollIntervalMs?: number;
  /** Stream ring buffer capacity (default 1024). */
  streamRingCapacity?: number;
  /** Stream heartbeat interval (default 15s). */
  streamHeartbeatMs?: number;
  /** Reject `POST /auth/web/login` entirely (pairing-only deployments). */
  disableWebLogin?: boolean;
  /**
   * Optional shared passcode/bootstrap secret for `POST /auth/web/login`.
   * When set, the request body must carry the matching `passcode` (or a valid
   * one-time `pairing_code`). When unset, `POST /auth/web/login` REJECTS with
   * 401 unless a valid one-time `pairing_code` is presented or
   * `allowPasswordlessLoopbackLogin` was explicitly enabled.
   */
  webLoginPasscode?: string;
  /**
   * Explicit opt-in for passwordless web login from a loopback TCP peer.
   * Never enabled by default: without it, `POST /auth/web/login` always
   * requires a passcode or a one-time pairing code.
   */
  allowPasswordlessLoopbackLogin?: boolean;
  /** Clock injection (tests). */
  now?: () => number;
  /** Contextd RPC timeout (default 10s). */
  contextdTimeoutMs?: number;
}

export interface GatewayAddress {
  host: string;
  port: number;
  url: string;
}

/** Token scopes — everything a full user session / pairing code gets by default. */
export const DEFAULT_USER_SCOPES: readonly TokenScope[] = [
  "context:read",
  "memory:read",
  "memory:write",
  "action:propose",
  "action:approve",
  "action:policy",
];

/** Safe-image MIME allowlist for `GET /api/v1/media?format=raw` (never SVG/HTML). */
export const SAFE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

type Handler = (ctx: HttpContext, principal: Principal | null) => Promise<void> | void;

interface InternalRoute extends RouteSpec {
  handler: Handler;
}

export class InteractionGatewayServer {
  readonly authStore: AuthStore;
  readonly auth: Authenticator;
  readonly streamHub: StreamHub;
  readonly contextd: ContextdClient;
  readonly orchestrator: Orchestrator | undefined;
  readonly stateDir: string;
  private readonly options: InteractionGatewayOptions;
  private readonly host: string;
  private readonly port: number;
  private readonly staticDir: string | undefined;
  private readonly routes: InternalRoute[] = [];
  private readonly now: () => number;
  private server: Server | null = null;
  private listening = false;
  private startedAtMs = 0;
  private contextPollTimer: NodeJS.Timeout | null = null;
  private lastPumpedContextSeq = 0;
  private contextPollInFlight = false;
  private wsConnections = new Set<WsConnection>();
  private closing = false;

  constructor(options: InteractionGatewayOptions) {
    this.options = options;
    this.stateDir = options.stateDir;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 8765;
    this.staticDir = options.staticDir;
    this.now = options.now ?? (() => Date.now());
    this.orchestrator = options.orchestrator;

    this.authStore = new AuthStore({
      stateDir: options.stateDir,
      ...(options.webSessionTtlMs !== undefined ? { webSessionTtlMs: options.webSessionTtlMs } : {}),
      ...(options.accessTokenTtlMs !== undefined ? { accessTokenTtlMs: options.accessTokenTtlMs } : {}),
      ...(options.refreshTokenTtlMs !== undefined ? { refreshTokenTtlMs: options.refreshTokenTtlMs } : {}),
      ...(options.pairingCodeTtlMs !== undefined ? { pairingCodeTtlMs: options.pairingCodeTtlMs } : {}),
      now: this.now,
    });
    this.auth = new Authenticator({
      store: this.authStore,
      ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
      trustProxy: options.trustProxy ?? false,
      secureCookies: options.secureCookies ?? false,
    });

    if (options.contextd) {
      this.contextd = options.contextd;
    } else if (options.socketPath) {
      // Deferred construction so the server module does not hard-depend on the
      // plugin-sdk at import time; contextd is passed by the CLI/tests.
      throw new Error("InteractionGatewayServer requires either `contextd` or `socketPath` (use createGateway)");
    } else {
      throw new Error("InteractionGatewayServer requires `contextd`");
    }

    this.streamHub = new StreamHub({
      ...(options.streamRingCapacity !== undefined ? { ringCapacity: options.streamRingCapacity } : {}),
      ...(options.streamHeartbeatMs !== undefined ? { heartbeatIntervalMs: options.streamHeartbeatMs } : {}),
      now: this.now,
    });
    this.registerRoutes();
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async start(): Promise<GatewayAddress> {
    if (this.listening && this.server) return this.address();
    this.closing = false;
    this.startedAtMs = this.now();
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as Socket, head);
    });
    server.keepAliveTimeout = 5_000;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.port, this.host, () => {
        server.off("error", rejectListen);
        resolveListen();
      });
    });
    this.server = server;
    this.listening = true;
    if (this.orchestrator) {
      this.streamHub.attachBus(this.orchestrator.bus);
    }
    this.startContextPolling();
    return this.address();
  }

  address(): GatewayAddress {
    const addr = this.server?.address();
    const port = addr && typeof addr === "object" ? addr.port : this.port;
    const host = this.host;
    return { host, port, url: `http://${host}:${port}` };
  }

  /** Stop accepting new connections, close all streams + timers. */
  async close(): Promise<void> {
    this.closing = true;
    this.streamHub.closeAll("server closing");
    if (this.contextPollTimer) {
      clearInterval(this.contextPollTimer);
      this.contextPollTimer = null;
    }
    for (const ws of [...this.wsConnections]) {
      try {
        ws.close(1001, "server closing");
      } catch {
        /* ignore */
      }
    }
    this.wsConnections.clear();
    const server = this.server;
    this.server = null;
    this.listening = false;
    if (!server) return;
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      // Force-close lingering keep-alive sockets so close() resolves promptly.
      server.closeAllConnections?.();
    });
  }

  /** Number of active stream connections (leak verification). */
  activeStreamCount(): number {
    return this.streamHub.activeStreamCount();
  }

  private startContextPolling(): void {
    const interval = Math.max(10, this.options.streamPollIntervalMs ?? 100);
    // Prime the context watermark so a late subscriber does NOT receive the
    // whole backlog unless it explicitly asked for `after_seq`.
    void this.primeContextWatermark();
    this.contextPollTimer = setInterval(() => {
      void this.pollContextEvents();
    }, interval);
    this.contextPollTimer.unref?.();
  }

  private async primeContextWatermark(): Promise<void> {
    try {
      if (this.contextd && typeof this.contextd.pullEvents === "function") {
        // Use the gateway's own event store head from gateway.health.
        const health = (await this.contextd.gatewayHealth()) as { last_seq?: number };
        if (typeof health.last_seq === "number" && health.last_seq > this.lastPumpedContextSeq) {
          this.lastPumpedContextSeq = health.last_seq;
        }
      }
    } catch {
      /* contextd may not be reachable yet; polling retries */
    }
  }

  private async pollContextEvents(): Promise<void> {
    if (this.contextPollInFlight || this.closing) return;
    this.contextPollInFlight = true;
    try {
      let events: Array<{
        seq: number;
        event_id: string;
        source_id: string;
        driver_id: string;
        type: string;
        timestamp_ms: number;
        payload: Record<string, unknown>;
      }> = [];
      try {
        events = await this.contextd.pullEvents({ after_cursor: String(this.lastPumpedContextSeq), limit: 200 });
      } catch {
        return; // transient upstream failure; retry next tick
      }
      // Handle paging if there are more than 200 events.
      for (const ev of events) {
        if (ev.seq <= this.lastPumpedContextSeq) continue;
        this.lastPumpedContextSeq = ev.seq;
        this.streamHub.publishContextEvent(ev);
      }
      if (events.length >= 200) {
        // Drain again on the next tick; keep cursor advanced.
      }
    } finally {
      this.contextPollInFlight = false;
    }
  }

  // =========================================================================
  // Routing
  // =========================================================================

  private route(method: string, pattern: string, handler: Handler, isPublic = false): void {
    this.routes.push({ ...compileRoute(method, pattern, isPublic), handler });
  }

  private registerRoutes(): void {
    // ---- Public / health -------------------------------------------------
    this.route("GET", "/api/v1/health", (ctx, principal) => this.handleHealth(ctx, principal), true);
    this.route("GET", "/api/v1/auth/session", (ctx, principal) => this.handleSession(ctx, principal), true);
    this.route("POST", "/api/v1/auth/web/login", (ctx) => this.handleWebLogin(ctx), true);
    this.route("POST", "/api/v1/auth/web/logout", (ctx) => this.handleWebLogout(ctx), true);
    this.route("POST", "/api/v1/auth/pair/exchange", (ctx) => this.handlePairExchange(ctx), true);
    this.route("POST", "/api/v1/auth/token/refresh", (ctx) => this.handleTokenRefresh(ctx), true);
    this.route("POST", "/api/v1/auth/token/revoke", (ctx) => this.handleTokenRevoke(ctx), true);

    // ---- Auth management (action:policy) --------------------------------
    this.route("POST", "/api/v1/auth/keys", (ctx, p) => this.handleCreateKey(ctx, p));
    this.route("GET", "/api/v1/auth/keys", (ctx, p) => this.handleListKeys(ctx, p));
    this.route("DELETE", "/api/v1/auth/keys/:id", (ctx, p) => this.handleRevokeKey(ctx, p));
    this.route("POST", "/api/v1/auth/pair/create", (ctx, p) => this.handleCreatePairingCode(ctx, p));

    // ---- Context read (context:read) ------------------------------------
    this.route("GET", "/api/v1/sources", (ctx, p) => this.handleSources(ctx, p));
    this.route("GET", "/api/v1/plugins", (ctx, p) => this.handlePlugins(ctx, p));
    this.route("GET", "/api/v1/conversations", (ctx, p) => this.handleConversations(ctx, p));
    this.route("GET", "/api/v1/conversations/:urn/messages", (ctx, p) => this.handleMessages(ctx, p));
    this.route("GET", "/api/v1/actors/search", (ctx, p) => this.handleActorsSearch(ctx, p));
    this.route("POST", "/api/v1/graph/analyze", (ctx,p) => this.handleGraph(ctx,p,true));
    this.route("GET", "/api/v1/graph", (ctx, p) => this.handleGraph(ctx, p));
    this.route("GET", "/api/v1/avatar", (ctx, p) => this.handleAvatar(ctx, p));
    this.route("GET", "/api/v1/media", (ctx, p) => this.handleMedia(ctx, p));

    // ---- Memory ----------------------------------------------------------
    this.route("GET", "/api/v1/memories", (ctx, p) => this.handleListMemories(ctx, p));
    this.route("POST", "/api/v1/memories", (ctx, p) => this.handleCreateMemory(ctx, p));

    // ---- Approvals / actions ---------------------------------------------
    this.route("GET", "/api/v1/approvals", (ctx, p) => this.handleListApprovals(ctx, p));
    this.route("GET", "/api/v1/approvals/:id", (ctx, p) => this.handleGetApproval(ctx, p));
    this.route("POST", "/api/v1/approvals/:id/approve", (ctx, p) => this.handleApprove(ctx, p));
    this.route("POST", "/api/v1/approvals/:id/reject", (ctx, p) => this.handleReject(ctx, p));
    this.route("GET", "/api/v1/actions", (ctx, p) => this.handleListActions(ctx, p));
    this.route("POST", "/api/v1/actions/request", (ctx, p) => this.handleActionRequest(ctx, p));

    // ---- Analyses (backfill / custom / merge / list / detail) ------------
    // NOTE: ALL static/prefix routes MUST precede `/api/v1/analyses/:id`
    // (which would otherwise shadow `/analyses/backfill`, `/analyses/custom`
    // and `/analyses/merge`).
    this.route("GET", "/api/v1/analyses/backfill", (ctx, p) => this.handleBackfillStatus(ctx, p));
    this.route("POST", "/api/v1/analyses/backfill", (ctx, p) => this.handleStartBackfill(ctx, p));
    this.route("POST", "/api/v1/analyses/backfill/:jobId/cancel", (ctx, p) => this.handleCancelBackfill(ctx, p));
    this.route("GET", "/api/v1/analyses/custom", (ctx, p) => this.handleListCustomAnalyses(ctx, p));
    this.route("POST", "/api/v1/analyses/custom", (ctx, p) => this.handleRunCustomAnalysis(ctx, p));
    this.route("DELETE", "/api/v1/analyses/custom/:id", (ctx, p) => this.handleDeleteCustomAnalysis(ctx, p));
    this.route("POST", "/api/v1/analyses/merge", (ctx, p) => this.handleMergeAnalyses(ctx, p));
    this.route("GET", "/api/v1/analyses", (ctx, p) => this.handleListAnalyses(ctx, p));
    this.route("GET", "/api/v1/analyses/:id", (ctx, p) => this.handleGetAnalysis(ctx, p));
    this.route("DELETE", "/api/v1/analyses/:id", (ctx, p) => this.handleDeleteAnalysis(ctx, p));

    // ---- Scheduler -------------------------------------------------------
    this.route("GET", "/api/v1/scheduler/jobs", (ctx, p) => this.handleListJobs(ctx, p));
    this.route("POST", "/api/v1/scheduler/jobs", (ctx, p) => this.handleCreateJob(ctx, p));
    this.route("GET", "/api/v1/scheduler/jobs/:id", (ctx, p) => this.handleGetJob(ctx, p));
    this.route("PATCH", "/api/v1/scheduler/jobs/:id", (ctx, p) => this.handleUpdateJob(ctx, p));
    this.route("DELETE", "/api/v1/scheduler/jobs/:id", (ctx, p) => this.handleDeleteJob(ctx, p));
    this.route("POST", "/api/v1/scheduler/jobs/:id/trigger", (ctx, p) => this.handleTriggerJob(ctx, p));
    this.route("GET", "/api/v1/scheduler/history", (ctx, p) => this.handleSchedulerHistory(ctx, p));
    this.route("POST", "/api/v1/curator/flush", (ctx, p) => this.handleCuratorFlush(ctx, p));

    // ---- Webhooks --------------------------------------------------------
    // NOTE: `/webhooks/deliveries` MUST be registered BEFORE `/webhooks/:id`
    // or the parameterized route shadows it with `:id = "deliveries"`.
    this.route("GET", "/api/v1/webhooks", (ctx, p) => this.handleListWebhooks(ctx, p));
    this.route("POST", "/api/v1/webhooks", (ctx, p) => this.handleCreateWebhook(ctx, p));
    this.route("GET", "/api/v1/webhooks/deliveries", (ctx, p) => this.handleListWebhookDeliveries(ctx, p));
    this.route("GET", "/api/v1/webhooks/:id", (ctx, p) => this.handleGetWebhook(ctx, p));
    this.route("PATCH", "/api/v1/webhooks/:id", (ctx, p) => this.handleUpdateWebhook(ctx, p));
    this.route("DELETE", "/api/v1/webhooks/:id", (ctx, p) => this.handleDeleteWebhook(ctx, p));

    // ---- Agents ----------------------------------------------------------
    this.route("GET", "/api/v1/agents", (ctx, p) => this.handleListAgents(ctx, p));
    this.route("POST", "/api/v1/agents/run", (ctx, p) => this.handleRunAgent(ctx, p));
    this.route("GET", "/api/v1/agents/runs", (ctx, p) => this.handleListAgentRuns(ctx, p));

    // ---- AMA Q&A + MR review (Phase 6C) ---------------------------------
    // NOTE: static/prefix routes MUST precede `/api/v1/ama/runs/:id`.
    this.route("GET", "/api/v1/auto-reply/config", (ctx, p) => {
      requireScopes(p, [["context:read"]]);
      sendSuccess(ctx.res, this.requireOrchestrator().autoReply.dashboardConfig());
    });
    this.route("PATCH", "/api/v1/auto-reply/config", async (ctx, p) => {
      requireScopes(p, [["context:read"]]);
      requireScopes(p, [["action:policy"]]);
      const engine = this.requireOrchestrator().autoReply;
      const body = await readJsonObject(ctx.req);
      try {
        if (!Array.isArray(body.items) || body.items.some(r => typeof r?.conversation !== "string"
          || (r.scope === undefined && !r.conversation.startsWith("op://lark/conversation/")))) {
          throw new Error("unsupported conversation");
        }
        sendSuccess(ctx.res, engine.saveDashboard(body));
      } catch {
        throw ApiError.invalidRequest("保存失败，请检查规则是否重复或刷新后重试。");
      }
    });
    this.route("GET", "/api/v1/ama/config", (ctx, p) => this.handleAmaConfigGet(ctx, p));
    this.route("PATCH", "/api/v1/ama/config", (ctx, p) => this.handleAmaConfigPatch(ctx, p));
    this.route("GET", "/api/v1/ama/harnesses", (ctx, p) => this.handleAmaHarnesses(ctx, p));
    this.route("GET", "/api/v1/ama/runs", (ctx, p) => this.handleAmaRunsList(ctx, p));
    this.route("GET", "/api/v1/ama/runs/:id", (ctx, p) => this.handleAmaRunGet(ctx, p));
    this.route("POST", "/api/v1/ama/runs/:id/stop", (ctx, p) => this.handleAmaRunStop(ctx, p));
    this.route("POST", "/api/v1/ama/mr/preview", (ctx, p) => this.handleAmaMrPreview(ctx, p));
    this.route("POST", "/api/v1/ama/mr/run", (ctx, p) => this.handleAmaMrRun(ctx, p));

    // ---- Agent Chat sessions (Phase 6C) ---------------------------------
    // NOTE: `/agent-chat/sessions` routes precede `/agent-chat/sessions/:id`.
    this.route("GET", "/api/v1/agent-chat/sessions", (ctx, p) => this.handleAgentChatList(ctx, p));
    this.route("GET", "/api/v1/agent-chat/sessions/:id", (ctx, p) => this.handleAgentChatGet(ctx, p));
    this.route("POST", "/api/v1/agent-chat/send", (ctx, p) => this.handleAgentChatSend(ctx, p));
    this.route("DELETE", "/api/v1/agent-chat/sessions/:id", (ctx, p) => this.handleAgentChatDelete(ctx, p));
  }

  // =========================================================================
  // Request pipeline
  // =========================================================================

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      this.sendError(res, ApiError.invalidRequest("malformed url"));
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    try {
      // CORS preflight (not needed for same-origin, but simple + safe).
      if (method === "OPTIONS" && pathname.startsWith("/api/")) {
        const origin = getHeader(req, "origin");
        const headers: Record<string, string> = {
          "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Authorization,Content-Type,X-CSRF-Token,X-API-Key,Last-Event-ID",
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        };
        if (origin && this.auth.isAllowedOrigin(req, origin)) headers["Access-Control-Allow-Origin"] = origin;
        res.writeHead(204, headers);
        res.end();
        return;
      }

      if (pathname === "/api/v1/stream" && method === "GET") {
        await this.handleStreamSse(req, res, url);
        return;
      }

      // Match API route.
      if (pathname.startsWith("/api/")) {
        const match = matchRoute(this.routes, method, pathname);
        if (!match) {
          // Distinguish 404 vs 405.
          const anyMethod = this.routes.some((r) => r.regex.test(pathname));
          if (anyMethod) throw new ApiError(405, GATEWAY_ERROR_CODES.invalidRequest, "method not allowed");
          throw ApiError.notFound("route not found");
        }
        const { route, params } = match;
        let principal: Principal | null = null;
        // Authentication: Bearer (mobile / API key) or Web cookie (+ CSRF on
        // mutating methods). NEVER query-string tokens.
        if (!route.public) {
          principal = this.auth.authenticate(req);
          if (principal) {
            // Attach origin check for browser-originated mutating requests too.
            if (principal.client_type === "web" && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
              // already validated in authenticate(); nothing more.
            }
          }
        } else {
          // Public routes may still carry a session (e.g. /health with context:read).
          try {
            principal = this.auth.authenticate(req);
          } catch {
            // A failing CSRF on a public route should not block public access;
            // treat as anonymous.
            principal = null;
          }
        }
        const ctx: HttpContext = { req, res, url, method, params, query: url.searchParams };
        await route.handler(ctx, principal);
        return;
      }

      // Static hosting hook (Phase 5 apps/web).
      if (this.staticDir && (method === "GET" || method === "HEAD")) {
        if (serveStatic(this.staticDir, req, res, pathname, req.url ?? pathname)) return;
      }

      throw ApiError.notFound("not found");
    } catch (err) {
      this.sendError(res, err);
    }
  }

  private sendError(res: ServerResponse, err: unknown): void {
    const { status, body } = toEnvelopeError(err);
    sendJson(res, status, body);
  }

  // =========================================================================
  // Auth endpoints
  // =========================================================================

  private async handleHealth(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Public minimal health (no sensitive details).
    if (!principal) {
      sendSuccess(ctx.res, { status: "ok" });
      return;
    }
    // Authenticated but requires context:read for the full plugin health view.
    if (principal.scopes.includes("context:read")) {
      await this.sendFullHealth(ctx);
      return;
    }
    sendSuccess(ctx.res, { status: "ok" });
  }

  private async sendFullHealth(ctx: HttpContext): Promise<void> {
    try {
      const [health, plugins] = await Promise.all([
        this.contextd.gatewayHealth(),
        this.contextd.listPlugins(),
      ]);
      sendSuccess(ctx.res, {
        status: "ok",
        server_ts_ms: health.server_ts_ms ?? this.now(),
        last_seq: health.last_seq ?? 0,
        sources: health.sources ?? 0,
        plugins: health.plugins ?? plugins.items.length,
        plugin_items: plugins.items.map((p) => ({
          id: (p.manifest as { id?: string }).id ?? "unknown",
          running: p.running,
          health: p.health,
        })),
        active_streams: this.streamHub.activeStreamCount(),
      });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  /**
   * True when the deployment explicitly opted into passwordless loopback web
   * login AND this request came from the local loopback peer. Both conditions
   * are required: the default (no opt-in) never advertises this, and a
   * non-loopback peer never sees it even when the opt-in is on.
   */
  private loopbackPasswordlessAdvertised(req: IncomingMessage): boolean {
    return (
      this.options.allowPasswordlessLoopbackLogin === true &&
      !this.options.disableWebLogin &&
      this.isLoopbackPeer(req)
    );
  }

  private handleSession(ctx: HttpContext, principal: Principal | null): void {
    if (!principal) {
      // Unauthenticated probe. When (and ONLY when) passwordless loopback
      // login is explicitly enabled for this loopback peer, advertise it in the
      // 401 details so the web workbench can auto-login without a passcode.
      if (this.loopbackPasswordlessAdvertised(ctx.req)) {
        throw ApiError.unauthorized("authentication required", { passwordless_loopback: true });
      }
      throw ApiError.unauthorized();
    }
    const data: Record<string, unknown> = {
      client_type: principal.client_type,
      scopes: principal.scopes,
      ...(principal.expires_at_ms !== undefined ? { expires_at_ms: principal.expires_at_ms } : {}),
      ...(principal.session_id ? { session_id: principal.session_id } : {}),
      ...(principal.device_id ? { device_id: principal.device_id } : {}),
      ...(principal.key_id ? { key_id: principal.key_id } : {}),
    };
    if (principal.client_type === "web" && principal.session_id) {
      // Mirror the session-bound CSRF token. It is not an authentication
      // secret (useless without the HttpOnly cookie), so returning it to the
      // already-authenticated web session is safe and keeps the token stable
      // across page reloads.
      const token = this.authStore.csrfTokenForSession(principal.session_id);
      if (token) data.csrf_token = token;
    }
    sendSuccess(ctx.res, data);
  }

  private sessionTokenFromRequest(req: IncomingMessage): string | null {
    const cookies = req.headers.cookie;
    if (!cookies) return null;
    for (const part of cookies.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      if (name === "op_session") return part.slice(idx + 1).trim();
    }
    return null;
  }

  private isLoopbackPeer(req: IncomingMessage): boolean {
    const addr = req.socket.remoteAddress ?? "";
    return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
  }

  /** Require a valid Origin (if the header is present) for a browser-originated request. */
  private assertAllowedOriginIfPresent(req: IncomingMessage): void {
    const origin = getHeader(req, "origin");
    if (origin !== undefined && !this.auth.isAllowedOrigin(req, origin)) {
      throw ApiError.forbidden("forbidden");
    }
  }

  private async handleWebLogin(ctx: HttpContext): Promise<void> {
    if (this.options.disableWebLogin) throw ApiError.forbidden("web login is disabled");
    // Origin check: a browser always sends Origin on cross-origin POSTs; if it
    // is present it MUST be an allowed origin (blocks cross-site login CSRF).
    this.assertAllowedOriginIfPresent(ctx.req);
    const body = await readJsonObject(ctx.req);

    const configuredPasscode = this.options.webLoginPasscode;
    const providedPasscode = typeof body.passcode === "string" ? body.passcode : "";
    const providedPairing =
      typeof body.pairing_code === "string" && body.pairing_code.trim() !== "" ? body.pairing_code.trim() : "";

    // Explicit credentials always take precedence: a wrong passcode or a bogus
    // pairing code is rejected with 401 even when passwordless loopback login
    // is enabled (no silent fallback to an anonymous local session). A valid
    // one-time pairing code alone is a credential too (it carries the scopes
    // the browser session gets).
    if (providedPairing !== "") {
      const exchanged = this.authStore.exchangePairingCode(providedPairing);
      if (!exchanged) throw ApiError.unauthorized("invalid or expired pairing code");
      const created = this.authStore.createWebSession(exchanged.scopes);
      this.sendLoginResponse(ctx, created);
      return;
    }

    if (providedPasscode !== "") {
      // An explicit passcode is ALWAYS checked (whether or not one is
      // configured): a wrong passcode never falls through to a passwordless
      // local session.
      const passcodeOk =
        configuredPasscode !== undefined &&
        configuredPasscode !== "" &&
        safeEqual(sha256Hex(providedPasscode), sha256Hex(configuredPasscode));
      if (!passcodeOk) throw ApiError.unauthorized("invalid passcode");
      const created = this.authStore.createWebSession(DEFAULT_USER_SCOPES);
      this.sendLoginResponse(ctx, created);
      return;
    }

    // No credential provided. Passwordless login is ONLY possible when
    // explicitly opted in, web login is not disabled, the TCP peer is loopback
    // AND (if present) the Origin is allowed (checked above). This takes
    // precedence over a configured passcode: an explicit opt-in means the local
    // browser may enter without presenting the passcode (a wrong explicit
    // passcode was already rejected above).
    if (this.loopbackPasswordlessAdvertised(ctx.req)) {
      const created = this.authStore.createWebSession(DEFAULT_USER_SCOPES);
      this.sendLoginResponse(ctx, created);
      return;
    }

    if (configuredPasscode !== undefined && configuredPasscode !== "") {
      // Passcode-configured deployment with no credential presented -> reject.
      throw ApiError.unauthorized("invalid passcode");
    }
    throw ApiError.unauthorized("passcode or pairing_code is required");
  }

  private sendLoginResponse(ctx: HttpContext, created: { record: { expires_at_ms: number; created_at_ms: number; scopes: readonly TokenScope[] }; sessionToken: string; csrfToken: string }): void {
    const ttlMs = created.record.expires_at_ms - created.record.created_at_ms;
    const cookie = this.auth.sessionCookie(ctx.req, created.sessionToken, Math.floor(ttlMs / 1000));
    sendJson(
      ctx.res,
      200,
      {
        ok: true,
        data: {
          csrf_token: created.csrfToken,
          expires_at_ms: created.record.expires_at_ms,
          scopes: created.record.scopes,
        },
        meta: { server_ts_ms: this.now() },
      },
      { "Set-Cookie": cookie },
    );
  }

  private async handleWebLogout(ctx: HttpContext): Promise<void> {
    const sessionToken = this.sessionTokenFromRequest(ctx.req);
    if (sessionToken) {
      // A logged-in browser must pass the same Origin + CSRF checks as any
      // other mutating cookie-auth route, so a cross-site form cannot force
      // the user's session to end.
      const session = this.authStore.verifyWebSession(sessionToken);
      if (session) {
        this.assertAllowedOriginIfPresent(ctx.req);
        const csrfHeader = getHeader(ctx.req, "x-csrf-token");
        if (!csrfHeader || !this.authStore.verifyCsrf(session, csrfHeader)) {
          throw ApiError.forbidden("missing or invalid csrf token");
        }
      }
      this.authStore.revokeWebSession(sessionToken);
    }
    sendJson(
      ctx.res,
      200,
      { ok: true, data: { logged_out: true }, meta: { server_ts_ms: this.now() } },
      { "Set-Cookie": this.auth.clearSessionCookie(ctx.req) },
    );
  }

  private async handleCreatePairingCode(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const body = await readJsonObject(ctx.req);
    const rawScopes = body.scopes;
    let scopes: TokenScope[];
    if (rawScopes === undefined) {
      scopes = [...DEFAULT_USER_SCOPES];
    } else {
      if (!Array.isArray(rawScopes)) throw ApiError.invalidRequest("scopes must be an array");
      const invalid = rawScopes.filter((s) => typeof s !== "string" || !(TOKEN_SCOPES as readonly string[]).includes(s));
      if (invalid.length > 0) throw ApiError.invalidRequest("unknown scope in scopes");
      scopes = dedupeScopes(rawScopes as TokenScope[]);
      if (scopes.length === 0) throw ApiError.invalidRequest("scopes must contain at least one valid scope");
    }
    const label = typeof body.label === "string" ? body.label.slice(0, 64) : undefined;
    const issued = this.authStore.createPairingCode(scopes, label);
    sendSuccess(ctx.res, {
      pair_id: issued.record.id,
      pairing_code: issued.code,
      expires_at_ms: issued.expires_at_ms,
      scopes: issued.record.scopes,
    });
  }

  private async handlePairExchange(ctx: HttpContext): Promise<void> {
    const body = await readJsonObject(ctx.req);
    const code = typeof body.pairing_code === "string" ? body.pairing_code : typeof body.code === "string" ? body.code : "";
    if (!code) throw ApiError.invalidRequest("pairing_code is required");
    const deviceId = typeof body.device_id === "string" ? body.device_id.slice(0, 128) : undefined;
    const exchanged = this.authStore.exchangePairingCode(code, deviceId);
    if (!exchanged) throw ApiError.unauthorized("invalid or expired pairing code");
    sendSuccess(ctx.res, {
      access_token: exchanged.access_token,
      refresh_token: exchanged.refresh_token,
      access_expires_at_ms: exchanged.access_expires_at_ms,
      refresh_expires_at_ms: exchanged.refresh_expires_at_ms,
      scopes: exchanged.scopes,
      device_id: exchanged.device_id,
    });
  }

  private async handleTokenRefresh(ctx: HttpContext): Promise<void> {
    const body = await readJsonObject(ctx.req);
    const refresh = typeof body.refresh_token === "string" ? body.refresh_token : "";
    if (!refresh) throw ApiError.invalidRequest("refresh_token is required");
    const rotated = this.authStore.rotateRefreshToken(refresh);
    if (!rotated) throw ApiError.unauthorized("invalid or revoked refresh token");
    sendSuccess(ctx.res, {
      access_token: rotated.access_token,
      refresh_token: rotated.refresh_token,
      access_expires_at_ms: rotated.access_expires_at_ms,
      refresh_expires_at_ms: rotated.refresh_expires_at_ms,
      scopes: rotated.scopes,
      device_id: rotated.device_id,
    });
  }

  private async handleTokenRevoke(ctx: HttpContext): Promise<void> {
    const body = await readJsonObject(ctx.req);
    const token =
      typeof body.refresh_token === "string"
        ? body.refresh_token
        : typeof body.token === "string"
          ? body.token
          : typeof body.access_token === "string"
            ? body.access_token
            : "";
    if (!token) throw ApiError.invalidRequest("refresh_token is required");
    // Revocation is proven ONLY by presenting the actual bearer token
    // (`opr_...` refresh or `opa_...` access): possession of the secret is the
    // proof of ownership, matched via sha256 + constant-time compare. A raw
    // session id is NEVER a revocation credential (it is public metadata).
    if (!token.startsWith("opa_") && !token.startsWith("opr_")) {
      throw ApiError.unauthorized("a bearer refresh_token or access_token is required to revoke a session");
    }
    // If the caller also authenticates as a web session, give the same
    // Origin + CSRF protection as every other mutating cookie-auth route.
    if (this.sessionTokenFromRequest(ctx.req)) {
      this.auth.authenticate(ctx.req);
    }
    const revoked = this.authStore.revokeMobileSession(token);
    if (!revoked) throw ApiError.unauthorized("invalid token");
    sendSuccess(ctx.res, { revoked });
  }

  private async handleCreateKey(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const body = await readJsonObject(ctx.req);
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 128) : undefined;
    if (!name) throw ApiError.invalidRequest("name is required");
    const rawScopes = body.scopes;
    if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
      throw ApiError.invalidRequest("scopes must be a non-empty array");
    }
    const invalid = rawScopes.filter((s) => typeof s !== "string" || !(TOKEN_SCOPES as readonly string[]).includes(s));
    if (invalid.length > 0) throw ApiError.invalidRequest("unknown scope in scopes");
    const scopes = dedupeScopes(rawScopes as TokenScope[]);
    if (scopes.length === 0) throw ApiError.invalidRequest("scopes must contain at least one valid scope");
    const created = this.authStore.createApiKey(name, scopes);
    // Return the plaintext key ONCE. Only the hash is persisted.
    sendSuccess(ctx.res, {
      id: created.record.id,
      name: created.record.name,
      key: created.key,
      prefix: created.record.prefix,
      scopes: created.record.scopes,
      created_at_ms: created.record.created_at_ms,
    });
  }

  private handleListKeys(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const items = this.authStore.listApiKeys().map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      scopes: k.scopes,
      created_at_ms: k.created_at_ms,
      revoked_at_ms: k.revoked_at_ms,
    }));
    sendSuccess(ctx.res, { items });
  }

  private handleRevokeKey(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const id = ctx.params.id!;
    const revoked = this.authStore.revokeApiKey(id);
    if (!revoked) throw ApiError.notFound("api key not found");
    sendSuccess(ctx.res, { id, revoked: true });
  }

  // =========================================================================
  // Context read endpoints
  // =========================================================================

  private async handleSources(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    try {
      const result = await this.contextd.listSources();
      sendSuccess(ctx.res, { items: result.items ?? [] });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handlePlugins(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    try {
      const result = await this.contextd.listPlugins();
      sendSuccess(ctx.res, {
        items: (result.items ?? []).map((p) => ({
          id: (p.manifest as { id?: string }).id ?? "unknown",
          manifest: p.manifest,
          running: p.running,
          health: p.health,
          state: (p.health as { status?: string } | undefined)?.status ?? (p.running ? "ok" : "starting"),
        })),
      });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleConversations(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    try {
      const page = await this.contextd.listConversations({
        ...(qs(ctx.query, "source_id") ? { source_id: qs(ctx.query, "source_id")! } : {}),
        ...(qs(ctx.query, "query") ? { query: qs(ctx.query, "query")! } : {}),
        ...(qs(ctx.query, "kind") ? { kind: qs(ctx.query, "kind")! } : {}),
        ...(qs(ctx.query, "cursor") ? { cursor: qs(ctx.query, "cursor")! } : {}),
        ...(qsInt(ctx.query, "limit", { min: 1, max: 500 }) !== undefined ? { limit: qsInt(ctx.query, "limit")! } : {}),
      });
      sendSuccess(ctx.res, { items: page.items, has_more: page.has_more }, { next_cursor: page.next_cursor ?? null });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleMessages(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const urn = ctx.params.urn!;
    try {
      const page = await this.contextd.listMessages({
        conversation_id: urn,
        ...(qs(ctx.query, "source_id") ? { source_id: qs(ctx.query, "source_id")! } : {}),
        ...(qs(ctx.query, "before_cursor") ? { before_cursor: qs(ctx.query, "before_cursor")! } : {}),
        ...(qs(ctx.query, "after_cursor") ? { after_cursor: qs(ctx.query, "after_cursor")! } : {}),
        ...(qsInt(ctx.query, "limit", { min: 1, max: 500 }) !== undefined ? { limit: qsInt(ctx.query, "limit")! } : {}),
      });
      sendSuccess(ctx.res, { items: page.items, has_more: page.has_more }, { next_cursor: page.next_cursor ?? null });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleActorsSearch(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const query = qs(ctx.query, "query") ?? "";
    if (!query) throw ApiError.invalidRequest("query is required");
    try {
      const result = await this.contextd.searchActors({
        query,
        ...(qs(ctx.query, "source_id") ? { source_id: qs(ctx.query, "source_id")! } : {}),
        ...(qsInt(ctx.query, "limit", { min: 1, max: 200 }) !== undefined ? { limit: qsInt(ctx.query, "limit")! } : {}),
      });
      sendSuccess(ctx.res, { items: result.items ?? [] });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  /**
   * `GET /api/v1/media?media_urn=...&source_id=...&format=raw|json`
   *
   * Requires `context:read`. Proxies `read.media.fetch` from `op-contextd`
   * and serves the bytes as a raw image response (default) or as a
   * `SuccessEnvelope` carrying the validated `ReadMediaFetchResponse`.
   *
   * Raw mode enforces a strict safe-image MIME allowlist: `image/svg+xml`,
   * `text/html` and any executable/script type are rejected with 415.
   */
  private async handleMedia(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const mediaUrn = qs(ctx.query, "media_urn");
    if (!mediaUrn || mediaUrn.trim() === "") {
      throw ApiError.invalidRequest("media_urn is required");
    }
    const format = (qs(ctx.query, "format") ?? "raw").trim().toLowerCase();
    if (format !== "raw" && format !== "json") {
      throw ApiError.invalidRequest("format must be raw or json");
    }
    const sourceId = qs(ctx.query, "source_id");
    let media: { mime_type: string; data_base64?: string; local_path?: string };
    try {
      media = await this.contextd.fetchMedia({
        media_urn: mediaUrn,
        ...(sourceId ? { source_id: sourceId } : {}),
      });
    } catch (err) {
      throw mapUpstreamError(err);
    }
    const mime = (media.mime_type ?? "").trim().toLowerCase();
    if (format === "json") {
      sendSuccess(ctx.res, media);
      return;
    }
    // Raw mode: strict safe-image allowlist.
    if (!SAFE_IMAGE_MIMES.has(mime)) {
      throw new ApiError(415, GATEWAY_ERROR_CODES.invalidRequest, "unsupported media mime type", {
        mime_type: mime || "unknown",
      });
    }
    if (typeof media.data_base64 !== "string") {
      throw new ApiError(404, GATEWAY_ERROR_CODES.notFound, "media has no inline data");
    }
    const decoded = Buffer.from(media.data_base64, "base64");
    if (decoded.length === 0) {
      throw new ApiError(404, GATEWAY_ERROR_CODES.notFound, "media has no inline data");
    }
    if (ctx.res.headersSent || ctx.res.writableEnded) return;
    ctx.res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": String(decoded.length),
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=3600",
    });
    ctx.res.end(decoded);
  }

  private async handleAvatar(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const key = qs(ctx.query, "key");
    if (!key || !/^[a-zA-Z0-9_-]{1,200}$/.test(key)) throw ApiError.invalidRequest("Invalid avatar key");
    // Same fixed public CDN as the legacy dashboard. No cookies or redirects.
    const url = "https://s1-imfile.feishucdn.com/static-resource/v1/" + key +
      "~?image_size=72x72&cut_type=&quality=&format=webp&sticker_format=.webp";
    const limit = 512 * 1024;
    try {
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
      const mime = response.headers.get("content-type")?.split(";")[0]?.toLowerCase() ?? "";
      if (!response.ok || !SAFE_IMAGE_MIMES.has(mime) || !response.body ||
        Number(response.headers.get("content-length")) > limit) {
        await response.body?.cancel();
        throw ApiError.notFound("Avatar unavailable");
      }
      const reader = response.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) { await reader.cancel(); throw ApiError.notFound("Avatar unavailable"); }
        parts.push(chunk.value);
      }
      if (!size) throw ApiError.notFound("Avatar unavailable");
      ctx.res.writeHead(200, { "Content-Type": mime, "Content-Length": size, "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=86400" });
      ctx.res.end(Buffer.concat(parts));
    } catch {
      throw ApiError.notFound("Avatar unavailable");
    }
  }

  private async handleGraph(ctx: HttpContext, principal: Principal | null, analyze = false): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    if (analyze) requireScopes(principal, [["action:propose"]]);
    const since = qsInt(ctx.query, "since_ms", { min: 0 });
    const until = qsInt(ctx.query, "until_ms", { min: 0 });
    const conversation = qs(ctx.query, "conversation_urn");
    const source = qs(ctx.query, "source_id");
    if (analyze || conversation || source || since !== undefined || until !== undefined) {
      if (since === undefined || until === undefined || since >= until || until - since > 8 * 86400000 ||
          (conversation && (!/^op:\/\/[^/]+\/conversation\/[^/]+$/.test(conversation) ||
            (source && !conversation.startsWith("op://" + source + "/"))))) {
        throw ApiError.invalidRequest("请指定有效会话和日期范围");
      }
      const { messages, truncated } = await scopedMessages(this.contextd, {
        since, until, conversation, source: source || conversation?.split("/")[2],
      });
      if (!analyze || !messages.length) {
        sendSuccess(ctx.res, { ...buildScopedGraph(messages), truncated });
        return;
      }
      const { agent } = await readJsonObject(ctx.req);
      const pool = this.requireOrchestrator().agentPool;
      if (typeof agent !== "string" || !(await pool.getAdapter(agent)?.isAvailable())) {
        throw ApiError.invalidRequest("所选 Agent 不可用");
      }
      try {
        sendSuccess(ctx.res, { ...await analyzeGraph(pool, agent, messages), truncated: truncated || messages.length > 100 });
      } catch {
        throw ApiError.invalidRequest("Agent 未返回有效的聚类结果，请重试或切换引擎。");
      }
      return;
    }
    const graph = this.orchestrator?.curator.getGraph() ?? { nodes: [], edges: [], updatedAtMs: 0 };
    sendSuccess(ctx.res, graph);
  }

  // =========================================================================
  // Memory endpoints
  // =========================================================================

  private async handleListMemories(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["memory:read"]]);
    try {
      const page = await this.contextd.queryMemory({
        newest: qs(ctx.query, "order") === "newest",
        since_ms: qsInt(ctx.query, "since_ms", { min: 0 }),
        until_ms: qsInt(ctx.query, "until_ms", { min: 0 }),
        parent_urn: qs(ctx.query, "parent_urn") ?? undefined,
        ...(qs(ctx.query, "query") ? { query: qs(ctx.query, "query")! } : {}),
        ...(qs(ctx.query, "kinds") ? { kinds: qs(ctx.query, "kinds")!.split(",").filter(Boolean) } : {}),
        ...(qs(ctx.query, "cursor") ? { cursor: qs(ctx.query, "cursor")! } : {}),
        ...(qsInt(ctx.query, "limit", { min: 1, max: 500 }) !== undefined ? { limit: qsInt(ctx.query, "limit")! } : {}),
      });
      sendSuccess(ctx.res, { items: page.items, has_more: page.has_more }, { next_cursor: page.next_cursor ?? null });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleCreateMemory(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["memory:write"]]);
    const body = await readJsonObject(ctx.req);
    const raw = (body.item && typeof body.item === "object" ? body.item : body) as Record<string, unknown>;
    // Validate via the protocol schema; reject malformed items with 400.
    let item: ContextItem;
    try {
      // Lazy import avoids a top-level zod dependency in this module path.
      const { ContextItemSchema } = await import("@one-persona/protocol");
      item = ContextItemSchema.parse(raw) as ContextItem;
    } catch {
      throw ApiError.invalidRequest("invalid memory item");
    }
    try {
      const result = await this.contextd.upsertMemory(item);
      sendSuccess(ctx.res, result);
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  // =========================================================================
  // Approvals / actions
  // =========================================================================

  private async handleListApprovals(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"], ["action:propose"], ["action:approve"]]);
    const state = qs(ctx.query, "state");
    try {
      const result = await this.contextd.listApprovals(state ? ({ state } as never) : {});
      sendSuccess(ctx.res, { items: result.items });
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleGetApproval(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"], ["action:propose"], ["action:approve"]]);
    const id = ctx.params.id!;
    try {
      const result = await this.contextd.listApprovals({});
      const found = result.items.find((a) => a.id === id);
      if (!found) throw ApiError.notFound("approval not found");
      sendSuccess(ctx.res, found);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw mapUpstreamError(err);
    }
  }

  private async handleApprove(ctx: HttpContext, principal: Principal | null): Promise<void> {
    const p = requireScopes(principal, [["action:approve"]]);
    const id = ctx.params.id!;
    try {
      const result = await this.contextd.approveAction({ approval_id: id, actor: actorFor(p) });
      this.emitApprovalBusEvent("approval.approved", { approval_id: id, actor: actorFor(p), outcome: result.outcome });
      sendSuccess(ctx.res, result);
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleReject(ctx: HttpContext, principal: Principal | null): Promise<void> {
    const p = requireScopes(principal, [["action:approve"]]);
    const id = ctx.params.id!;
    try {
      const result = await this.contextd.rejectAction({ approval_id: id, actor: actorFor(p) });
      this.emitApprovalBusEvent("approval.rejected", { approval_id: id, actor: actorFor(p), outcome: result.outcome });
      sendSuccess(ctx.res, result);
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleListActions(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"], ["action:propose"], ["action:approve"]]);
    try {
      const result = await this.contextd.listActions({
        ...(qs(ctx.query, "source_id") ? { source_id: qs(ctx.query, "source_id")! } : {}),
      });
      sendSuccess(ctx.res, result);
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private async handleActionRequest(ctx: HttpContext, principal: Principal | null): Promise<void> {
    const p = requireScopes(principal, [["action:propose"]]);
    const body = await readJsonObject(ctx.req);
    const sourceId = typeof body.source_id === "string" ? body.source_id : "";
    const action = typeof body.action === "string" ? body.action : "";
    const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key : "";
    if (!sourceId || !action || !idempotencyKey) {
      throw ApiError.invalidRequest("source_id, action, idempotency_key are required");
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
    try {
      if (sourceId === "lark" && action === "reply_message") {
        requireScopes(p, [["context:read"]]);
        const parent = args.reply_to_message_urn ?? args.reply_to ?? args.quote_urn;
        if (typeof args.conversation_urn !== "string" || typeof parent !== "string" ||
          !args.conversation_urn.startsWith("op://lark/conversation/") || !parent.startsWith("op://lark/message/")) {
          throw ApiError.invalidRequest("请指定有效的会话和原消息。");
        }
        const { message } = await this.contextd.getMessage({ source_id: sourceId, conversation_id: args.conversation_urn, message_id: parent });
        if (message.urn !== parent || message.source_id !== sourceId || message.conversation_urn !== args.conversation_urn ||
          !["normal", "edited"].includes(message.status) || message.content_type === "system") {
          throw ApiError.invalidRequest("原消息已失效或不属于当前会话。");
        }
        const target = replyTarget(message);
        if ((args.root_message_urn && args.root_message_urn !== target.root_message_urn) ||
          (args.thread_urn && args.thread_urn !== target.thread_urn)) throw ApiError.invalidRequest("回复话题已变化，请重新选择。");
        Object.assign(args, target);
      }
      if (action === "mark_read" && (args.manual !== true || !Number.isSafeInteger(args.position) || Number(args.position) < 0)) {
        throw ApiError.invalidRequest("需要手动选择标为已读的位置。");
      }
      const result: ActionResult = await this.contextd.requestAction({
        source_id: sourceId,
        action,
        args,
        idempotency_key: idempotencyKey,
        requested_by: typeof body.requested_by === "string" && body.requested_by ? body.requested_by : actorFor(p),
        ...(typeof body.approval_id === "string" ? { approval_id: body.approval_id } : {}),
      });
      this.emitApprovalBusEvent("approval.requested", {
        source_id: sourceId,
        action,
        outcome: result.outcome,
        approval_id: result.approval_id,
        state: result.state,
      });
      sendSuccess(ctx.res, result);
    } catch (err) {
      throw mapUpstreamError(err);
    }
  }

  private emitApprovalBusEvent(type: string, payload: Record<string, unknown>): void {
    try {
      this.orchestrator?.bus.emit(type, "approval", payload);
    } catch {
      /* bus emission is best-effort */
    }
  }

  // =========================================================================
  // Scheduler / curator
  // =========================================================================

  private requireOrchestrator(): Orchestrator {
    if (!this.orchestrator) throw ApiError.notFound("orchestration is not mounted");
    return this.orchestrator;
  }

  private handleListJobs(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    sendSuccess(ctx.res, { items: orch.scheduler.listJobs() });
  }

  private async handleCreateJob(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    try {
      const job = orch.scheduler.addJob({
        id: typeof body.id === "string" && body.id ? body.id : `job_${randomBytes(4).toString("hex")}`,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        schedule: (body.schedule ?? {}) as ({ intervalMs?: number; cron?: string }),
        action: (typeof body.action === "string" ? body.action : "curator_flush") as never,
        ...(body.params && typeof body.params === "object" ? { params: body.params as Record<string, unknown> } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      sendSuccess(ctx.res, job, { status: 201 });
    } catch (err) {
      throw ApiError.invalidRequest((err as Error).message);
    }
  }

  private handleGetJob(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const job = orch.scheduler.getJob(ctx.params.id!);
    if (!job) throw ApiError.notFound("job not found");
    sendSuccess(ctx.res, job);
  }

  private async handleUpdateJob(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    try {
      const job = orch.scheduler.updateJob(ctx.params.id!, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(body.schedule ? { schedule: body.schedule as { intervalMs?: number; cron?: string } } : {}),
        ...(typeof body.action === "string" ? { action: body.action as never } : {}),
        ...(body.params && typeof body.params === "object" ? { params: body.params as Record<string, unknown> } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      sendSuccess(ctx.res, job);
    } catch (err) {
      throw ApiError.notFound((err as Error).message);
    }
  }

  private handleDeleteJob(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const removed = orch.scheduler.removeJob(ctx.params.id!);
    if (!removed) throw ApiError.notFound("job not found");
    sendSuccess(ctx.res, { id: ctx.params.id!, removed: true });
  }

  private async handleTriggerJob(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    try {
      const record = await orch.scheduler.triggerNow(ctx.params.id!);
      sendSuccess(ctx.res, record);
    } catch (err) {
      throw ApiError.notFound((err as Error).message);
    }
  }

  private handleSchedulerHistory(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const jobId = qs(ctx.query, "job_id");
    sendSuccess(ctx.res, { items: orch.scheduler.getHistory(jobId) });
  }

  private async handleCuratorFlush(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const summary = await orch.flushCurator();
    sendSuccess(ctx.res, { summary });
  }

  // =========================================================================
  // Analyses (historical backfill + custom analysis)
  // =========================================================================

  private handleBackfillStatus(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const conversationUrn = qs(ctx.query, "conversation_urn");
    const limit = qsInt(ctx.query, "limit", { min: 1, max: 100 }) ?? 50;
    const job = orch.backfill.getStatus(conversationUrn ?? undefined, limit);
    // `job` is the latest job for the conversation (or globally); also return
    // every known job for the conversation so a client can pick an active one.
    const jobs = orch.backfill
      .listJobs(limit)
      .filter((j) => (conversationUrn ? j.conversation_urn === conversationUrn : true));
    sendSuccess(ctx.res, { job: job ?? null, jobs });
  }

  private async handleStartBackfill(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Starting a backfill reads conversation messages (`context:read`) AND
    // writes analyses + summary memory (`memory:write`): BOTH are required.
    requireScopes(principal, [["context:read", "memory:write"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const agent = typeof body.agent === "string" ? body.agent : undefined;
    if (agent) {
      requireScopes(principal, [["action:propose"]]);
      if (!(await orch.agentPool.getAdapter(agent)?.isAvailable())) throw ApiError.invalidRequest("所选分析引擎不可用");
    }
    const conversationUrn =
      typeof body.conversation_urn === "string" ? body.conversation_urn.trim() : "";
    if (!conversationUrn) throw ApiError.invalidRequest("conversation_urn is required");
    const startMs = typeof body.start_ms === "number" ? body.start_ms : undefined;
    if (startMs === undefined || !Number.isFinite(startMs)) {
      throw ApiError.invalidRequest("start_ms is required and must be a finite number");
    }
    const endMs = typeof body.end_ms === "number" ? body.end_ms : undefined;
    if (endMs !== undefined && !Number.isFinite(endMs)) {
      throw ApiError.invalidRequest("end_ms must be a finite number");
    }
    try {
      const job = orch.backfill.startBackfill({
        ...(agent ? {agent} : {}),
        conversation_urn: conversationUrn,
        ...(typeof body.source_id === "string" && body.source_id ? { source_id: body.source_id } : {}),
        start_ms: startMs,
        ...(endMs !== undefined ? { end_ms: endMs } : {}),
        ...(typeof body.skip_analyzed === "boolean" ? { skip_analyzed: body.skip_analyzed } : {}),
        ...(typeof body.batch_size === "number" ? { batch_size: body.batch_size } : {}),
        ...(typeof body.max_messages === "number" ? { max_messages: body.max_messages } : {}),
      });
      sendSuccess(ctx.res, job, { status: 202 });
    } catch (err) {
      if (err instanceof BackfillConflictError) {
        throw ApiError.conflict(err.message);
      }
      if (err instanceof BackfillValidationError) {
        throw ApiError.invalidRequest(err.message);
      }
      throw err;
    }
  }

  private handleCancelBackfill(ctx: HttpContext, principal: Principal | null): void {
    // Cancelling reads the job record and writes analysis state: BOTH scopes.
    requireScopes(principal, [["context:read", "memory:write"]]);
    const orch = this.requireOrchestrator();
    const jobId = ctx.params.jobId!;
    const job = orch.backfill.getJob(jobId);
    if (!job) throw ApiError.notFound("backfill job not found");
    const cancelled = orch.backfill.cancelJob(jobId);
    sendSuccess(ctx.res, { id: jobId, cancelled, job: orch.backfill.getJob(jobId) ?? job });
  }

  private handleListCustomAnalyses(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const conversationUrn = qs(ctx.query, "conversation_urn");
    const limit = qsInt(ctx.query, "limit", { min: 1, max: 50 }) ?? 20;
    const items = orch.customAnalysis.list(conversationUrn ?? undefined, limit);
    sendSuccess(ctx.res, { items });
  }

  private async handleRunCustomAnalysis(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Custom analysis reads the conversation (`context:read`) and persists an
    // analysis record (`memory:write`): BOTH are required.
    requireScopes(principal, [["context:read", "memory:write"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const agent = typeof body.agent === "string" ? body.agent : undefined;
    if (agent) {
      requireScopes(principal, [["action:propose"]]);
      if (!(await orch.agentPool.getAdapter(agent)?.isAvailable())) throw ApiError.invalidRequest("所选分析引擎不可用");
    }
    const conversationUrn = typeof body.conversation_urn === "string" ? body.conversation_urn.trim() : "";
    if (!conversationUrn) throw ApiError.invalidRequest("conversation_urn is required");
    const instruction = typeof body.instruction === "string" ? body.instruction : "";
    if (instruction.trim() === "") throw ApiError.invalidRequest("instruction is required");
    const messageIds = Array.isArray(body.message_ids)
      ? body.message_ids.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : undefined;
    try {
      const record = await orch.customAnalysis.analyze({
        ...(agent ? {agent} : {}),
        conversation_urn: conversationUrn,
        ...(typeof body.source_id === "string" && body.source_id ? { source_id: body.source_id } : {}),
        instruction,
        ...(typeof body.count === "number" ? { count: body.count } : {}),
        ...(messageIds && messageIds.length > 0 ? { message_ids: messageIds } : {}),
        ...(typeof body.want_reply === "boolean" ? { want_reply: body.want_reply } : {}),
      });
      sendSuccess(ctx.res, record, { status: 200 });
    } catch (err) {
      if (err instanceof CustomAnalysisValidationError) {
        throw ApiError.invalidRequest(err.message);
      }
      throw err;
    }
  }

  private handleDeleteCustomAnalysis(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["memory:write"]]);
    const orch = this.requireOrchestrator();
    const id = ctx.params.id!;
    const removed = orch.customAnalysis.delete(id);
    if (!removed) throw ApiError.notFound("custom analysis not found");
    sendSuccess(ctx.res, { id, removed: true });
  }

  private async handleMergeAnalyses(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Merging reads existing analyses (`context:read`) and writes a merged
    // record + memory item (`memory:write`): BOTH are required.
    requireScopes(principal, [["context:read", "memory:write"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const conversationUrn = typeof body.conversation_urn === "string" ? body.conversation_urn.trim() : "";
    if (!conversationUrn) throw ApiError.invalidRequest("conversation_urn is required");
    const analysisIds = Array.isArray(body.analysis_ids)
      ? body.analysis_ids.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : undefined;
    const day = typeof body.day === "string" && body.day.trim() !== "" ? body.day.trim() : undefined;
    try {
      const record = await orch.backfill.mergeAnalyses({
        conversation_urn: conversationUrn,
        ...(analysisIds && analysisIds.length > 0 ? { analysis_ids: analysisIds } : {}),
        ...(day ? { day } : {}),
      });
      sendSuccess(ctx.res, record, { status: 200 });
    } catch (err) {
      if (err instanceof BackfillValidationError) throw ApiError.invalidRequest(err.message);
      throw err;
    }
  }

  private handleListAnalyses(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const conversationUrn = qs(ctx.query, "conversation_urn");
    const limit = qsInt(ctx.query, "limit", { min: 1, max: 500 }) ?? 100;
    const items = orch.backfill.listAnalyses({
      ...(conversationUrn ? { conversation_urn: conversationUrn } : {}),
      limit,
    });
    sendSuccess(ctx.res, { items });
  }

  private handleGetAnalysis(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const id = ctx.params.id!;
    const record = orch.backfill.getAnalysis(id);
    if (!record) throw ApiError.notFound("analysis not found");
    sendSuccess(ctx.res, record);
  }

  private handleDeleteAnalysis(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["memory:write"]]);
    const orch = this.requireOrchestrator();
    const id = ctx.params.id!;
    const removed = orch.backfill.deleteAnalysis(id);
    if (!removed) throw ApiError.notFound("analysis not found");
    sendSuccess(ctx.res, { id, removed: true });
  }

  // =========================================================================
  // Webhooks
  // =========================================================================

  private redactSubscription(sub: Record<string, unknown>): Record<string, unknown> {
    const { secret: _secret, ...rest } = sub;
    return rest;
  }

  private handleListWebhooks(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const items = orch.webhooks.listSubscriptions().map((s) => this.redactSubscription(s as unknown as Record<string, unknown>));
    sendSuccess(ctx.res, { items });
  }

  private async handleCreateWebhook(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const url = typeof body.url === "string" ? body.url : "";
    if (!url) throw ApiError.invalidRequest("url is required");
    try {
      const sub = orch.webhooks.addSubscription({
        ...(typeof body.id === "string" && body.id ? { id: body.id } : {}),
        url,
        secret: typeof body.secret === "string" ? body.secret : randomToken("whsec_", 24),
        ...(Array.isArray(body.eventTypes) ? { eventTypes: body.eventTypes as string[] } : {}),
        ...(Array.isArray(body.sourceIds) ? { sourceIds: body.sourceIds as string[] } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      // NEVER return the plaintext secret after creation.
      sendSuccess(ctx.res, this.redactSubscription(sub as unknown as Record<string, unknown>), { status: 201 });
    } catch (err) {
      throw ApiError.invalidRequest((err as Error).message);
    }
  }

  private handleGetWebhook(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const sub = orch.webhooks.getSubscription(ctx.params.id!, { includeSecrets: false });
    if (!sub) throw ApiError.notFound("webhook not found");
    sendSuccess(ctx.res, this.redactSubscription(sub as unknown as Record<string, unknown>));
  }

  private async handleUpdateWebhook(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    try {
      const sub = orch.webhooks.updateSubscription(ctx.params.id!, {
        ...(typeof body.url === "string" ? { url: body.url } : {}),
        ...(typeof body.secret === "string" ? { secret: body.secret } : {}),
        ...(Array.isArray(body.eventTypes) ? { eventTypes: body.eventTypes as string[] } : {}),
        ...(Array.isArray(body.sourceIds) ? { sourceIds: body.sourceIds as string[] } : {}),
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
      });
      sendSuccess(ctx.res, this.redactSubscription(sub as unknown as Record<string, unknown>));
    } catch (err) {
      throw ApiError.invalidRequest((err as Error).message);
    }
  }

  private handleDeleteWebhook(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const removed = orch.webhooks.removeSubscription(ctx.params.id!);
    if (!removed) throw ApiError.notFound("webhook not found");
    sendSuccess(ctx.res, { id: ctx.params.id!, removed: true });
  }

  private handleListWebhookDeliveries(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const items = orch.webhooks.listDeliveries({
      ...(qs(ctx.query, "subscription_id") ? { subscriptionId: qs(ctx.query, "subscription_id")! } : {}),
    });
    sendSuccess(ctx.res, { items });
  }

  // =========================================================================
  // Agents
  // =========================================================================

  private handleListAgents(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const adapters = orch.agentPool.listAdapters();
    sendSuccess(ctx.res, {
      items: adapters,
      runs: orch.agentPool.listRuns().map((r) => ({
        runId: r.runId,
        agentId: r.agentId,
        status: r.status,
        createdAtMs: r.createdAtMs,
        finishedAtMs: r.finishedAtMs,
      })),
      stats: orch.agentPool.stats(),
    });
  }

  private async handleListAgentRuns(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    // NEVER return raw host stderr text over the API — strip it from every run record.
    sendSuccess(ctx.res, {
      items: orch.agentPool.listRuns().map((r) => {
        const { stderr: _stderr, ...safe } = r;
        void _stderr;
        return safe;
      }),
    });
  }

  private async handleRunAgent(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["action:propose"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    if (!prompt) throw ApiError.invalidRequest("prompt is required");
    const agentId = typeof body.agent === "string" ? body.agent : typeof body.agent_id === "string" ? body.agent_id : "llm-api";
    const timeoutMs = typeof body.timeout_ms === "number" ? body.timeout_ms : undefined;
    try {
      const result = await orch.agentPool.run(agentId, { prompt, ...(typeof body.system === "string" ? { system: body.system } : {}) }, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      sendSuccess(ctx.res, result);
    } catch (err) {
      // Agent failures are surfaced as a gateway error without raw stderr.
      throw ApiError.invalidRequest("agent run failed");
    }
  }

  // =========================================================================
  // AMA Q&A + MR review (Phase 6C)
  // =========================================================================

  private handleAmaConfigGet(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    sendSuccess(ctx.res, orch.ama.getConfig());
  }

  private async handleAmaConfigPatch(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Changing AMA trigger rules/policy requires BOTH the read scope and policy authority.
    requireScopes(principal, [["context:read"]]);
    requireScopes(principal, [["action:policy"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    try {
      const config = orch.ama.updateConfig(body);
      sendSuccess(ctx.res, config);
    } catch (err) {
      if (err instanceof AmaValidationError) throw ApiError.invalidRequest(err.message);
      throw err;
    }
  }

  private async handleAmaHarnesses(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const refresh = qsBool(ctx.query, "refresh") === true;
    const items = await orch.ama.listHarnesses(refresh);
    sendSuccess(ctx.res, { items });
  }

  private handleAmaRunsList(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const limit = qsInt(ctx.query, "limit", { min: 1, max: 100 }) ?? 50;
    sendSuccess(ctx.res, { items: orch.ama.listRuns(limit) });
  }

  private handleAmaRunGet(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const run = orch.ama.getRun(ctx.params.id!);
    if (!run) throw ApiError.notFound("ama run not found");
    sendSuccess(ctx.res, run);
  }

  private handleAmaRunStop(ctx: HttpContext, principal: Principal | null): void {
    // Stopping a run needs BOTH read access and proposal authority (never an approval).
    requireScopes(principal, [["context:read"]]);
    requireScopes(principal, [["action:propose"]]);
    const orch = this.requireOrchestrator();
    const id = ctx.params.id!;
    const existing = orch.ama.getRun(id);
    if (!existing) throw ApiError.notFound("ama run not found");
    const stopped = orch.ama.stopRun(id);
    sendSuccess(ctx.res, { id, stopped, run: orch.ama.getRun(id) ?? existing });
  }

  private parseMrBody(body: Record<string, unknown>): { query: string; quote?: string; confirm?: boolean; preview?: boolean } {
    const query = typeof body.query === "string" ? body.query : "";
    const quote = typeof body.quote === "string" ? body.quote : undefined;
    const confirm = body.confirm === true;
    const preview = body.preview === true;
    if (query.trim() === "" && (quote === undefined || quote.trim() === "")) {
      throw ApiError.invalidRequest("query is required");
    }
    return { query, ...(quote !== undefined ? { quote } : {}), confirm, preview };
  }

  private async handleAmaMrPreview(ctx: HttpContext, principal: Principal | null): Promise<void> {
    requireScopes(principal, [["context:read"]]);
    requireScopes(principal, [["action:propose"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const { query, quote } = this.parseMrBody(body);
    // Always preview-only: never submits a write regardless of body.preview/confirm.
    const result = await orch.mrReview.run({ kind: "mr_status", query, ...(quote !== undefined ? { quote } : {}), preview: true });
    sendSuccess(ctx.res, sanitizeMrResult(result));
  }

  private async handleAmaMrRun(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Approving an MR is an action:approve operation (dual scope with context:read).
    requireScopes(principal, [["context:read"]]);
    requireScopes(principal, [["action:approve"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const { query, quote, confirm, preview } = this.parseMrBody(body);
    const rawKind = body.kind === undefined ? "mr_approve" : body.kind;
    if (rawKind !== "mr_status" && rawKind !== "mr_approve") {
      throw ApiError.invalidRequest("kind must be mr_status or mr_approve", { code: "invalid_kind" });
    }
    const kind = rawKind;
    const result = await orch.mrReview.run({
      kind,
      query,
      ...(quote !== undefined ? { quote } : {}),
      preview,
      confirm,
    });
    sendSuccess(ctx.res, sanitizeMrResult(result));
  }

  // =========================================================================
  // Agent Chat sessions (Phase 6C)
  // =========================================================================

  private handleAgentChatList(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const conversationUrn = qs(ctx.query, "conversation_urn");
    const limit = qsInt(ctx.query, "limit", { min: 1, max: 100 }) ?? 20;
    sendSuccess(ctx.res, { items: orch.agentChat.listSessions(conversationUrn ?? undefined, limit) });
  }

  private handleAgentChatGet(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["context:read"]]);
    const orch = this.requireOrchestrator();
    const session = orch.agentChat.getSession(ctx.params.id!);
    if (!session) throw ApiError.notFound("agent chat session not found");
    sendSuccess(ctx.res, session);
  }

  private async handleAgentChatSend(ctx: HttpContext, principal: Principal | null): Promise<void> {
    // Sending reads conversation context (context:read) and writes chat session
    // state (memory:write): BOTH are required. PROPOSE-ONLY: never requestAction.
    requireScopes(principal, [["context:read"]]);
    requireScopes(principal, [["memory:write"]]);
    const orch = this.requireOrchestrator();
    const body = await readJsonObject(ctx.req);
    const conversationUrn = typeof body.conversation_urn === "string" ? body.conversation_urn.trim() : "";
    if (!conversationUrn) throw ApiError.invalidRequest("conversation_urn is required");
    const message = typeof body.message === "string" ? body.message : "";
    const sessionId = typeof body.session_id === "string" && body.session_id.trim() !== "" ? body.session_id.trim() : undefined;
    const messageIds = Array.isArray(body.message_ids)
      ? body.message_ids.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : undefined;
    try {
      const res = await orch.agentChat.send({
        ...(typeof body.anchor_urn === "string" && body.anchor_urn ? { anchor_urn: body.anchor_urn } : {}),
        conversation_urn: conversationUrn,
        message,
        ...(typeof body.source_id === "string" && body.source_id ? { source_id: body.source_id } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(typeof body.harness === "string" && body.harness ? { harness: body.harness } : {}),
        ...(typeof body.count === "number" ? { count: body.count } : {}),
        ...(messageIds && messageIds.length > 0 ? { message_ids: messageIds } : {}),
      });
      sendSuccess(ctx.res, res);
    } catch (err) {
      if (err instanceof AgentChatNotFoundError) throw ApiError.notFound("agent chat session not found");
      if (err instanceof AgentChatValidationError) throw ApiError.invalidRequest(err.message);
      throw err;
    }
  }

  private handleAgentChatDelete(ctx: HttpContext, principal: Principal | null): void {
    requireScopes(principal, [["memory:write"]]);
    const orch = this.requireOrchestrator();
    const id = ctx.params.id!;
    const removed = orch.agentChat.deleteSession(id);
    if (!removed) throw ApiError.notFound("agent chat session not found");
    sendSuccess(ctx.res, { id, removed: true });
  }

  // =========================================================================
  // Stream handlers
  // =========================================================================

  private async handleStreamSse(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const principal = this.auth.authenticate(req);
      if (!principal || !principal.scopes.includes("context:read")) {
        if (!principal) throw ApiError.unauthorized();
        throw ApiError.forbidden("insufficient scope");
      }
      let subscription;
      try {
        subscription = parseStreamSubscription(url.searchParams);
      } catch (err) {
        throw ApiError.invalidRequest((err as Error).message);
      }
      let afterSeq: number | undefined;
      try {
        afterSeq = resolveAfterSeq(url.searchParams, req);
      } catch (err) {
        throw ApiError.invalidRequest((err as Error).message);
      }
      // Make sure we have the latest context events in the ring before replay.
      await this.pollContextEvents();
      this.streamHub.addSseClient(req, res, subscription, afterSeq);
    } catch (err) {
      this.sendError(res, err);
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    // Only `/api/v1/stream` supports upgrades.
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (url.pathname !== "/api/v1/stream") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (req.method !== "GET") {
      rejectUpgrade(socket, 405, "Method Not Allowed");
      return;
    }
    // Authenticate BEFORE upgrading: 401/403 before the WS handshake completes.
    let principal: Principal | null = null;
    try {
      principal = this.auth.authenticate(req);
    } catch (err) {
      if (err instanceof ApiError) {
        rejectUpgrade(socket, err.status, err.code);
        return;
      }
      rejectUpgrade(socket, 401, "unauthorized");
      return;
    }
    if (!principal) {
      rejectUpgrade(socket, 401, "unauthorized");
      return;
    }
    if (!principal.scopes.includes("context:read")) {
      rejectUpgrade(socket, 403, "forbidden");
      return;
    }
    // Cross-Site WebSocket Hijacking (CSWSH) defense: a cookie-authenticated
    // browser WebSocket upgrade MUST carry an allowed Origin (browsers do not
    // apply CORS to WebSockets). Missing or disallowed Origin -> 403 BEFORE
    // the 101 handshake.
    if (principal.client_type === "web") {
      const origin = getHeader(req, "origin");
      if (!origin || !this.auth.isAllowedOrigin(req, origin)) {
        rejectUpgrade(socket, 403, "forbidden");
        return;
      }
    }
    let subscription;
    try {
      subscription = parseStreamSubscription(url.searchParams);
    } catch (err) {
      rejectUpgrade(socket, 400, "invalid_request");
      return;
    }
    let afterSeq: number | undefined;
    try {
      afterSeq = resolveAfterSeq(url.searchParams, req);
    } catch {
      rejectUpgrade(socket, 400, "invalid_request");
      return;
    }
    const ws = acceptWebSocket(req, socket, head, { maxMessageBytes: MAX_WS_MESSAGE_BYTES, path: url.pathname + url.search });
    if (!ws) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    this.wsConnections.add(ws);
    void this.pollContextEvents().finally(() => {
      if (ws.closed) return;
      this.streamHub.addWsClient(socket, subscription, afterSeq, {
        send: (data) => ws.send(data),
        close: (code, reason) => ws.close(code, reason),
      });
    });
    socket.once("close", () => {
      this.wsConnections.delete(ws);
    });
  }
}

function actorFor(principal: Principal): string {
  switch (principal.client_type) {
    case "web":
      return `web:${principal.session_id ?? principal.id}`;
    case "mobile":
      return `mobile:${principal.device_id ?? principal.id}`;
    case "api_key":
      return `api_key:${principal.key_id ?? principal.id}`;
    default:
      return "anonymous";
  }
}

function rejectUpgrade(socket: Socket, status: number, message: string): void {
  const reason = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 404 ? "Not Found" : status === 405 ? "Method Not Allowed" : status === 400 ? "Bad Request" : "Error";
  const body = JSON.stringify({ ok: false, error: { code: message, message } });
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
        "Content-Type: application/json; charset=utf-8\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n` +
        "Connection: close\r\n" +
        "\r\n" +
        body,
    );
  } catch {
    /* ignore */
  }
  socket.destroy();
}

/** Strip any non-safe fields from an MR result before sending over the wire (no raw CLI output). */
function sanitizeMrResult(result: {
  ok: boolean;
  kind: string;
  mr_id?: string;
  outcome: string;
  message: string;
  error?: string;
  verified?: boolean;
  attempts?: number;
  write_attempted?: boolean;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ok: result.ok,
    kind: result.kind,
    outcome: result.outcome,
    message: result.message,
  };
  if (result.mr_id !== undefined) out.mr_id = result.mr_id;
  if (result.error !== undefined) out.error = result.error;
  if (result.verified !== undefined) out.verified = result.verified;
  if (result.attempts !== undefined) out.attempts = result.attempts;
  if (result.write_attempted !== undefined) out.write_attempted = result.write_attempted;
  return out;
}

export { ApiError };
