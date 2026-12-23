/**
 * @one-persona/interaction-gateway — L2 interaction gateway (`op-server`).
 *
 * Mounts `ContextdClient` (L4) + `Orchestrator` (L3) behind a zero-dependency
 * HTTP/SSE/WebSocket server with three-client auth (Web cookie+CSRF, Mobile
 * bearer pairing, Headless scoped API keys), the unified response envelope,
 * a multiplexed `/api/v1/stream` with lossless `after_seq` replay, and an
 * optional static web bundle host (Phase 5 `apps/web`).
 */
import { ContextdClient } from "@one-persona/plugin-sdk";
import type { Orchestrator } from "@one-persona/orchestration";

import { InteractionGatewayServer, type InteractionGatewayOptions } from "./server.js";

export * from "./errors.js";
export * from "./http.js";
export * from "./stream.js";
export * from "./static.js";
export * from "./auth/crypto.js";
export * from "./auth/auth-store.js";
export * from "./auth/authenticator.js";
export * from "./server.js";
export { acceptWebSocket, computeWsAccept, type WsConnection } from "./ws.js";

/**
 * Convenience factory used by the CLI: builds a `ContextdClient` from
 * `socketPath` when one is not supplied, then constructs the server.
 */
export function createGateway(options: InteractionGatewayOptions): InteractionGatewayServer {
  let contextd = options.contextd;
  if (!contextd) {
    if (!options.socketPath) throw new Error("createGateway requires socketPath or contextd");
    contextd = new ContextdClient({
      socketPath: options.socketPath,
      requestTimeoutMs: options.contextdTimeoutMs ?? 10_000,
    });
  }
  return new InteractionGatewayServer({ ...options, contextd });
}

/** Type guard for the mounted orchestrator surface (used by CLI/tests). */
export function isOrchestrator(value: unknown): value is Orchestrator {
  return !!value && typeof value === "object" && typeof (value as { start?: unknown }).start === "function";
}
