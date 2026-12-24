/**
 * TypeScript stdio plugin server for the One Persona Plugin Wire Protocol v1.
 *
 * Speaks NDJSON JSON-RPC 2.0 on `stdin` / `stdout`:
 *   inbound:  plugin.initialize / plugin.health / plugin.shutdown / read.* / actions.*
 *   outbound: `event.emit` notifications (via `emitEvent`)
 *
 * At startup the manifest is validated with `PluginManifestSchema`; a
 * `role: "read"` plugin that declares any `actions.*` capability is rejected
 * before it can ever serve a request.
 */
import {
  ActionPreviewSchema,
  ActionSpecSchema,
  JSON_RPC_ERROR_CODES,
  JsonRpcRequestSchema,
  PluginHealthSchema,
  PluginManifestSchema,
  type ActionPreview,
  type ActionSpec,
  type ContextEvent,
  type JsonRpcId,
  type PluginHealth,
  type PluginManifest,
} from "@one-persona/protocol";

export interface StdioPluginHandlers {
  /** `read.conversations.list` */
  listConversations?: (params: unknown) => unknown;
  /** `read.messages.list` */
  listMessages?: (params: unknown) => unknown;
  /** `read.messages.get` */
  getMessage?: (params: unknown) => unknown;
  /** `read.actors.search` */
  searchActors?: (params: unknown) => unknown;
  /** `read.media.fetch` */
  fetchMedia?: (params: unknown) => unknown;
  /** `read.items.query` */
  queryItems?: (params: unknown) => unknown;
  /** `actions.list` -> ActionSpec[] */
  listActions?: () => ActionSpec[];
  /** `actions.preview(name, args)` -> ActionPreview */
  previewAction?: (name: string, args: Record<string, unknown>) => ActionPreview;
  /** `actions.execute(name, args, idempotency_key)` */
  executeAction?: (params: {
    name: string;
    args: Record<string, unknown>;
    idempotency_key: string;
    approval_id?: string;
  }) => unknown | Promise<unknown>;
  /** Optional custom health callback (sync or async). */
  health?: () => PluginHealth | Promise<PluginHealth>;
  /**
   * Optional hook invoked when `plugin.initialize` arrives. Receives the
   * gateway-provided `config`, `data_dir` and protocol metadata (the gateway
   * passes the manifest entry's `config` here).
   */
  onInitialize?: (init: PluginInitializeParams) => void | Promise<void>;
  /**
   * Optional hook invoked when `plugin.shutdown` arrives (after the reply is
   * queued, before the server stops reading). Awaited before `closed` resolves
   * so plugins can release sockets, child processes and other resources.
   *
   * P0-4: also invoked (at most once) when stdin reaches EOF without a prior
   * `plugin.shutdown`, so a host crash / closed pipe still tears down
   * spawned browser process groups instead of orphaning them.
   */
  onShutdown?: () => void | Promise<void>;
}

/** `plugin.initialize` params sent by `op-contextd` (all fields optional). */
export interface PluginInitializeParams {
  protocol_version?: string;
  config?: unknown;
  data_dir?: string;
  capabilities?: string[];
}

export interface StdioPluginOptions {
  /** Manifest (already parsed JSON) — validated on startup. */
  manifest: PluginManifest;
  handlers?: StdioPluginHandlers;
  /** Input stream (default `process.stdin`). */
  input?: NodeJS.ReadableStream;
  /** Output stream (default `process.stdout`). */
  output?: NodeJS.WritableStream;
}

export interface StdioPluginServer {
  /** Validate the manifest and begin serving requests from `input`. */
  start(): void;
  /** Send an `event.emit` notification carrying a `ContextEvent`. */
  emitEvent(event: ContextEvent): void;
  /** Resolves once the server has shut down. */
  readonly closed: Promise<void>;
  /** Programmatic shutdown (same as receiving `plugin.shutdown`). */
  shutdown(): void;
}

/** JSON-RPC error with a standard One Persona plugin code. */
export class PluginRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "PluginRpcError";
    this.code = code;
    this.data = data;
  }
}

const READ_ROLE_FORBIDDEN = /^actions\./;

/** P0-4: max NDJSON frame size accepted from stdin (bytes, excluding `\n`). */
export const MAX_STDIO_FRAME_BYTES = 4 * 1024 * 1024;

/** Validate the manifest and enforce read-role isolation at startup. */
export function validateManifestForPluginServer(manifest: PluginManifest): PluginManifest {
  const parsed = PluginManifestSchema.parse(manifest);
  if (parsed.role === "read") {
    const illegal = parsed.capabilities.filter((cap) => READ_ROLE_FORBIDDEN.test(cap));
    if (illegal.length > 0) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.permissionDenied,
        `role="read" plugins must not declare actions.* capabilities (found: ${illegal.join(", ")})`,
      );
    }
  }
  return parsed;
}

/**
 * Create a stdio plugin server. `start()` reads NDJSON lines from `input`,
 * answers JSON-RPC requests, and stops on `plugin.shutdown`.
 */
export function createStdioPluginServer(options: StdioPluginOptions): StdioPluginServer {
  const manifest = validateManifestForPluginServer(options.manifest);
  const handlers = options.handlers ?? {};
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  let closedResolve!: () => void;
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });
  let isClosed = false;
  let buffer = "";

  // P0-4: `onShutdown` is idempotent — invoked at most once whether it is
  // triggered by the `plugin.shutdown` RPC, stdin EOF/close, or the
  // programmatic `shutdown()`. `closed` resolves only AFTER it settles.
  let shutdownHookStarted = false;
  let shutdownHookPromise: Promise<void> | null = null;
  const runShutdownHook = (): void => {
    if (shutdownHookStarted) return;
    shutdownHookStarted = true;
    if (!handlers.onShutdown) return;
    try {
      shutdownHookPromise = Promise.resolve(handlers.onShutdown()).catch(() => undefined);
    } catch {
      shutdownHookPromise = Promise.resolve();
    }
  };

  const send = (frame: unknown): void => {
    if (isClosed && (frame as { method?: string })?.method !== undefined) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  const sendResult = (id: JsonRpcId, result: unknown): void => {
    send({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id: JsonRpcId | null, code: number, message: string, data?: unknown): void => {
    send({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data },
    });
  };

  const executeAction = async (params: unknown): Promise<unknown> => {
    if (!handlers.executeAction) {
      throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "actions.execute not implemented");
    }
    const obj = (params ?? {}) as Record<string, unknown>;
    return handlers.executeAction({
      name: String(obj.name ?? ""),
      args: (obj.args ?? {}) as Record<string, unknown>,
      idempotency_key: String(obj.idempotency_key ?? ""),
      approval_id: obj.approval_id ? String(obj.approval_id) : undefined,
    });
  };

  const listActions = (): ActionSpec[] => {
    if (!handlers.listActions) return [];
    return handlers.listActions().map((spec) => ActionSpecSchema.parse(spec));
  };

  const previewAction = (params: unknown): ActionPreview => {
    if (!handlers.previewAction) {
      throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "actions.preview not implemented");
    }
    const obj = (params ?? {}) as Record<string, unknown>;
    return ActionPreviewSchema.parse(
      handlers.previewAction(String(obj.name ?? ""), (obj.args ?? {}) as Record<string, unknown>),
    );
  };

  const handle = async (method: string, params: unknown): Promise<unknown> => {
    // P0-1: a read-role plugin can never serve actions.* — even if handlers
    // were supplied by the caller.
    if (manifest.role === "read" && method.startsWith("actions.")) {
      throw new PluginRpcError(
        JSON_RPC_ERROR_CODES.plugin.permissionDenied,
        `role="read" plugin ${manifest.id} must not handle ${method}`,
      );
    }
    switch (method) {
      case "plugin.initialize": {
        const init = (params ?? {}) as PluginInitializeParams;
        if (handlers.onInitialize) {
          await handlers.onInitialize(init);
        }
        return {
          ok: true,
          protocol_version: "1.0",
          plugin_id: manifest.id,
          role: manifest.role,
          capabilities: manifest.capabilities,
        };
      }
      case "plugin.health": {
        const health: PluginHealth = handlers.health
          ? await handlers.health()
          : { status: "ok", checked_at_ms: Date.now() };
        return PluginHealthSchema.parse(health);
      }
      case "plugin.shutdown": {
        // P0-4: idempotent — the hook runs at most once even if `finish()`
        // below (or a racing stdin EOF) has already started it.
        runShutdownHook();
        if (shutdownHookPromise) await shutdownHookPromise;
        return { ok: true };
      }
      case "read.conversations.list":
        if (!handlers.listConversations) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.listConversations(params);
      case "read.messages.list":
        if (!handlers.listMessages) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.listMessages(params);
      case "read.messages.get":
        if (!handlers.getMessage) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.getMessage(params);
      case "read.actors.search":
        if (!handlers.searchActors) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.searchActors(params);
      case "read.media.fetch":
        if (!handlers.fetchMedia) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.fetchMedia(params);
      case "read.items.query":
        if (!handlers.queryItems) throw new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.unimplemented, "not implemented");
        return handlers.queryItems(params);
      case "actions.list":
        return listActions();
      case "actions.preview":
        return previewAction(params);
      case "actions.execute":
        return executeAction(params);
      default:
        throw new PluginRpcError(JSON_RPC_ERROR_CODES.methodNotFound, `method not found: ${method}`);
    }
  };

  const onLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: unknown;
    try {
      frame = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, JSON_RPC_ERROR_CODES.parseError, `parse error: ${(err as Error).message}`);
      return;
    }
    // Notifications (no id) are ignored by the plugin server.
    if (frame && typeof frame === "object" && !("id" in frame)) return;
    const parsed = JsonRpcRequestSchema.safeParse(frame);
    if (!parsed.success) {
      const rawId = (frame as { id?: unknown })?.id;
      const id = typeof rawId === "string" || typeof rawId === "number" ? (rawId as JsonRpcId) : null;
      sendError(id, JSON_RPC_ERROR_CODES.invalidRequest, parsed.error.issues[0]?.message ?? "invalid request");
      return;
    }
    const request = parsed.data;
    try {
      const result = await handle(request.method, request.params);
      sendResult(request.id, result);
      if (request.method === "plugin.shutdown") {
        finish();
      }
    } catch (err) {
      const code = err instanceof PluginRpcError ? err.code : JSON_RPC_ERROR_CODES.internalError;
      const message = err instanceof Error ? err.message : String(err);
      const data = err instanceof PluginRpcError ? err.data : undefined;
      sendError(request.id, code, message, data);
    }
  };

  const finish = (): void => {
    if (isClosed) return;
    isClosed = true;
    input.removeListener("data", onData);
    input.removeListener("end", onInputClosed);
    input.removeListener("close", onInputClosed);
    runShutdownHook();
    const hook = shutdownHookPromise;
    if (hook) {
      // Wait for the shutdown hook to release sockets / child processes
      // before reporting `closed` so callers can rely on a clean teardown.
      void hook.then(() => closedResolve());
    } else {
      closedResolve();
    }
  };

  // P0-4: stdin EOF / close without a `plugin.shutdown` RPC is a shutdown too.
  // Without this, a host that dies (or closes the pipe) would leave a spawned
  // browser process group orphaned forever.
  const onInputClosed = (): void => {
    finish();
  };

  const onData = (chunk: Buffer | string): void => {
    buffer += chunk.toString();
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_STDIO_FRAME_BYTES) {
        // P0-4: oversized frame -> reject cleanly and drop buffered data.
        buffer = "";
        sendError(null, JSON_RPC_ERROR_CODES.invalidRequest, `frame exceeds max size of ${MAX_STDIO_FRAME_BYTES} bytes`);
        break;
      }
      void onLine(line);
      newlineIndex = buffer.indexOf("\n");
    }
    // A partial frame that already exceeds the limit without a newline is
    // dropped immediately so unbounded memory growth is impossible.
    if (Buffer.byteLength(buffer, "utf8") > MAX_STDIO_FRAME_BYTES) {
      buffer = "";
      sendError(null, JSON_RPC_ERROR_CODES.invalidRequest, `frame exceeds max size of ${MAX_STDIO_FRAME_BYTES} bytes`);
    }
  };

  return {
    start(): void {
      input.setEncoding?.("utf8");
      input.on("data", onData);
      input.on("end", onInputClosed);
      input.on("close", onInputClosed);
    },
    emitEvent(event: ContextEvent): void {
      send({
        jsonrpc: "2.0",
        method: "event.emit",
        params: event,
      });
    },
    closed,
    shutdown(): void {
      finish();
    },
  };
}

/** Convenience: create and start a stdio plugin server from options. */
export function runStdioPlugin(options: StdioPluginOptions): StdioPluginServer {
  const server = createStdioPluginServer(options);
  server.start();
  return server;
}
