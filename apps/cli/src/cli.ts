/**
 * `one-persona` unified CLI: subcommands wrapping op-contextd / op-server
 * lifecycle, status, plugins, approvals and auth management.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  AuthStore,
  InteractionGatewayServer,
  type AuthStoreOptions,
} from "@one-persona/interaction-gateway";
import { Orchestrator } from "@one-persona/orchestration";
import { ContextdClient } from "@one-persona/plugin-sdk";
import { TOKEN_SCOPES, type TokenScope } from "@one-persona/protocol";

import { flagBool, flagNumber, flagString, parseArgs, requireFlag, UsageError } from "./args.js";
import { defaultServerUrl, defaultSocketPath, defaultStateDir, defaultStateRoot, locateContextdBinary } from "./paths.js";

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** Environment (tests inject). */
  env: Record<string, string | undefined>;
}

const defaultIO: CliIO = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
};

const HELP = `one-persona — One Persona v2 unified CLI

Usage:
  one-persona contextd [--state-dir <dir>] [--socket <path>] [--config <path>]
  one-persona server [--host 127.0.0.1] [--port 8765] [--state-dir <dir>] [--socket <path>] [--static-dir <dir>]
                     [--passcode <secret>] [--pairing-code]
                     (web login requires --passcode or ONE_PERSONA_WEB_PASSCODE; when unset a one-time pairing code is printed)
  one-persona status [--socket <path>] [--server-url <url>]
  one-persona plugins list [--socket <path>]
  one-persona approve list [--server-url <url>] [--state <state>]
  one-persona approve show <id> [--server-url <url>]
  one-persona approve accept <id> [--server-url <url>] [--token <api-key>]
  one-persona approve reject <id> [--server-url <url>] [--token <api-key>]
  one-persona auth pair-create [--scopes <csv>] [--label <text>] [--state-dir <dir>]
  one-persona auth key-create --name <name> --scopes <csv> [--state-dir <dir>]
  one-persona auth key-list [--state-dir <dir>]
  one-persona auth key-revoke <id> [--state-dir <dir>]
  one-persona version
  one-persona help

Global flags:
  --json     Machine-readable JSON output
  --quiet    Suppress non-essential output
`;

export interface RunContext {
  io: CliIO;
  argv: string[];
}

/** Dispatch a parsed command. Returns the process exit code. */
export async function runCli(argv: readonly string[], io: CliIO = defaultIO): Promise<number> {
  const parsed = parseArgs(argv);
  const [command, ...rest] = parsed.positionals;
  const flags = parsed.flags;

  if (!command || command === "help" || flagBool(flags, "help")) {
    io.stdout(HELP);
    return 0;
  }
  if (command === "version") {
    io.stdout("one-persona 0.1.0");
    return 0;
  }

  try {
    switch (command) {
      case "contextd":
        return await cmdContextd(readArgs(rest, flags), io);
      case "server":
        return await cmdServer(readArgs(rest, flags), io);
      case "status":
        return await cmdStatus(readArgs(rest, flags), io);
      case "plugins":
        return await cmdPlugins(rest, flags, io);
      case "approve":
        return await cmdApprove(rest, flags, io);
      case "auth":
        return await cmdAuth(rest, flags, io);
      default:
        io.stderr(`unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`error: ${err.message}`);
      return err.exitCode;
    }
    if (err instanceof CliError) {
      io.stderr(`error: ${err.message}`);
      return err.exitCode;
    }
    io.stderr(`error: ${describeSafeError(err)}`);
    return 1;
  }
}

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

function readArgs(rest: string[], flags: Record<string, string | boolean>): { rest: string[]; flags: Record<string, string | boolean> } {
  return { rest, flags };
}

/** Strip any token-like strings from an error message before printing. */
function describeSafeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg
    .replace(/opk_[0-9a-f]+/g, "opk_***")
    .replace(/opa_[0-9a-f]+/g, "opa_***")
    .replace(/opr_[0-9a-f]+/g, "opr_***")
    .replace(/ops_[0-9a-f]+/g, "ops_***")
    .replace(/opc_[0-9a-f]+/g, "opc_***")
    .slice(0, 500);
}

function emit(io: CliIO, flags: Record<string, string | boolean>, human: string, json: unknown): void {
  if (flagBool(flags, "json")) io.stdout(JSON.stringify(json));
  else io.stdout(human);
}

// ===========================================================================
// contextd — spawns op-contextd with signal forwarding
// ===========================================================================

async function cmdContextd(args: { rest: string[]; flags: Record<string, string | boolean> }, io: CliIO): Promise<number> {
  const flags = args.flags;
  const bin = flagString(flags, "bin", locateContextdBinary()) ?? locateContextdBinary();
  const stateDir = flagString(flags, "state-dir", defaultStateDir()) ?? defaultStateDir();
  const socketPath = flagString(flags, "socket", defaultSocketPath()) ?? defaultSocketPath();
  const config = flagString(flags, "config");
  const childArgs = ["--socket", socketPath, "--state-dir", stateDir];
  if (config) childArgs.push("--config", config);

  if (!existsSync(bin) && !bin.includes("/")) {
    throw new CliError(`op-contextd binary not found (${bin}); build it with \`cargo build -p contextd\` or set --bin`);
  }

  const child = spawn(bin, childArgs, { stdio: ["ignore", "inherit", "inherit"] });
  return await new Promise<number>((resolve) => {
    let forwarded = false;
    const forward = (signal: NodeJS.Signals): void => {
      forwarded = true;
      try {
        child.kill(signal);
      } catch {
        /* ignore */
      }
    };
    const onInt = (): void => forward("SIGINT");
    const onTerm = (): void => forward("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    const cleanup = (): void => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    };
    child.on("error", (err) => {
      cleanup();
      io.stderr(`failed to spawn op-contextd: ${describeSafeError(err)}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      cleanup();
      void forwarded;
      if (code !== null) resolve(code);
      else if (signal === "SIGINT") resolve(130);
      else if (signal === "SIGTERM") resolve(143);
      else resolve(1);
    });
  });
}

// ===========================================================================
// server — starts op-server (InteractionGatewayServer + Orchestrator)
// ===========================================================================

async function cmdServer(args: { rest: string[]; flags: Record<string, string | boolean> }, io: CliIO): Promise<number> {
  const flags = args.flags;
  const host = flagString(flags, "host", "127.0.0.1") ?? "127.0.0.1";
  const port = flagNumber(flags, "port", 8765) ?? 8765;
  const stateDir = flagString(flags, "state-dir", defaultStateDir()) ?? defaultStateDir();
  const socketPath = flagString(flags, "socket", defaultSocketPath()) ?? defaultSocketPath();
  const staticDir = flagString(flags, "static-dir");
  const noOrchestrator = flagBool(flags, "no-orchestrator");
  // Web login credentials: NEVER passwordless by default. The shared passcode
  // comes from --passcode or ONE_PERSONA_WEB_PASSCODE; when neither is set we
  // mint a one-time pairing code the browser can use to log in once.
  const passcode = flagString(flags, "passcode") || io.env.ONE_PERSONA_WEB_PASSCODE || undefined;
  // Optional explicit loopback-only passwordless opt-in (never the default).
  const allowPasswordlessLoopback = flagBool(flags, "allow-passwordless-loopback");

  const contextd = new ContextdClient({ socketPath, requestTimeoutMs: 10_000 });
  let orchestrator: Orchestrator | undefined;
  if (!noOrchestrator) {
    orchestrator = new Orchestrator({
      gateway: contextd,
      stateDir: join(stateDir, "orchestration"),
      pollIntervalMs: 250,
      curator: { batchWindowMs: 1_500 },
    });
    await orchestrator.start().catch((err) => {
      io.stderr(`warning: orchestrator failed to start: ${describeSafeError(err)}`);
    });
  }
  const server = new InteractionGatewayServer({
    contextd,
    orchestrator,
    stateDir,
    host,
    port,
    ...(staticDir ? { staticDir } : {}),
    ...serverAuthOptions({ passcode: passcode ?? null, allowPasswordlessLoopback }),
  });
  const addr = await server.start();
  io.stdout(`op-server listening on ${addr.url}${staticDir ? ` (static: ${staticDir})` : ""}`);
  io.stdout(`state dir: ${stateDir}`);
  io.stdout(`contextd socket: ${socketPath}`);
  if (passcode) {
    io.stdout("web login: enabled (passcode configured)");
  } else if (allowPasswordlessLoopback) {
    io.stdout("web login: passwordless loopback login explicitly enabled");
  } else {
    // No passcode configured: print a one-time pairing code for the browser.
    const issued = server.authStore.createPairingCode(
      [...TOKEN_SCOPES],
      "web bootstrap",
    );
    io.stdout(`web login passcode: not set (use --passcode or ONE_PERSONA_WEB_PASSCODE)`);
    io.stdout(`one-time web pairing code: ${issued.code} (expires ${new Date(issued.expires_at_ms).toISOString()})`);
    io.stdout(`log in with: curl -X POST ${addr.url}/api/v1/auth/web/login -H 'Content-Type: application/json' -d '{"pairing_code":"${issued.code}"}'`);
    io.stdout("mint another code with: one-persona auth pair-create");
  }

  return await new Promise<number>((resolve) => {
    let stopping = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (stopping) return;
      stopping = true;
      io.stdout(`\n[${signal}] shutting down...`);
      try {
        await server.close();
      } catch {
        /* ignore */
      }
      try {
        await orchestrator?.stop();
      } catch {
        /* ignore */
      }
      resolve(0);
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
  });
}

/**
 * Web-login auth wiring for `cmdServer`, factored out so tests can assert the
 * exact option mapping. NEVER enables passwordless login unless explicitly
 * opted in: the passcode comes from `--passcode` / `ONE_PERSONA_WEB_PASSCODE`.
 */
export function serverAuthOptions(input: {
  passcode: string | null;
  allowPasswordlessLoopback?: boolean;
}): { webLoginPasscode?: string; allowPasswordlessLoopbackLogin?: boolean } {
  const out: { webLoginPasscode?: string; allowPasswordlessLoopbackLogin?: boolean } = {};
  if (input.passcode && input.passcode.trim() !== "") out.webLoginPasscode = input.passcode;
  if (input.allowPasswordlessLoopback === true) out.allowPasswordlessLoopbackLogin = true;
  return out;
}

// ===========================================================================
// status — gateway health, sources, plugin states, pending approvals
// ===========================================================================

async function cmdStatus(args: { rest: string[]; flags: Record<string, string | boolean> }, io: CliIO): Promise<number> {
  const flags = args.flags;
  const socketPath = flagString(flags, "socket", defaultSocketPath()) ?? defaultSocketPath();
  const serverUrl = flagString(flags, "server-url", defaultServerUrl()) ?? defaultServerUrl();
  const token = flagString(flags, "token", io.env.ONE_PERSONA_API_KEY);

  // Prefer the running gateway when reachable; if unauthenticated `/health`
  // omits source/plugin details and the local contextd socket exists, enrich
  // from the socket so local `one-persona status` shows full counts.
  const gateway = await tryGatewayStatus(serverUrl, token);
  if (gateway) {
    if (gateway.sources === undefined && gateway.plugins === undefined && existsSync(socketPath)) {
      const client = new ContextdClient({ socketPath, requestTimeoutMs: 5_000, connectTimeoutMs: 2_000 });
      try {
        const [health, sources, plugins, approvals] = await Promise.all([
          client.gatewayHealth(),
          client.listSources(),
          client.listPlugins(),
          client.listApprovals({ state: "pending_approval" }),
        ]);
        const enriched: StatusPayload = {
          ...gateway,
          last_seq: health.last_seq,
          sources: sources.items,
          plugins: plugins.items.map((p) => ({
            id: (p.manifest as { id?: string }).id ?? "unknown",
            running: p.running,
            health: p.health,
          })),
          pending_approvals: approvals.items.length,
        };
        emit(io, flags, formatStatus(enriched), enriched);
        return 0;
      } catch {
        // Fall back to gateway-only status when socket is busy/unreachable.
      } finally {
        client.close();
      }
    }
    emit(io, flags, formatStatus(gateway), gateway);
    return 0;
  }

  // Fallback: talk directly to op-contextd over the Unix socket.
  const client = new ContextdClient({ socketPath, requestTimeoutMs: 5_000, connectTimeoutMs: 2_000 });
  try {
    const health = await client.gatewayHealth();
    const sources = await client.listSources();
    const plugins = await client.listPlugins();
    const approvals = await client.listApprovals({ state: "pending_approval" });
    const out = {
      mode: "socket" as const,
      status: health.status,
      last_seq: health.last_seq,
      sources: sources.items,
      plugins: plugins.items.map((p) => ({
        id: (p.manifest as { id?: string }).id ?? "unknown",
        running: p.running,
        health: p.health,
      })),
      pending_approvals: approvals.items.length,
    };
    emit(io, flags, formatStatus(out), out);
    return 0;
  } catch (err) {
    throw new CliError(`cannot reach gateway (${serverUrl}) or op-contextd (${socketPath}): ${describeSafeError(err)}`, 1);
  } finally {
    client.close();
  }
}

type StatusPayload = {
  mode?: string;
  status: string;
  last_seq?: number;
  sources?: Array<Record<string, unknown>> | number;
  plugins?: Array<Record<string, unknown>> | number;
  plugin_items?: Array<Record<string, unknown>>;
  pending_approvals?: number;
};

async function tryGatewayStatus(serverUrl: string, token: string | undefined): Promise<StatusPayload | null> {
  try {
    const res = await fetch(`${serverUrl.replace(/\/$/, "")}/api/v1/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { ok: boolean; data: StatusPayload };
    if (!body.ok) return null;
    const data = body.data;
    let pending = 0;
    if (token) {
      try {
        const approvals = await fetch(`${serverUrl.replace(/\/$/, "")}/api/v1/approvals?state=pending_approval`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(4_000),
        });
        const aj = (await approvals.json()) as { ok: boolean; data?: { items?: unknown[] } };
        if (aj.ok) pending = aj.data?.items?.length ?? 0;
      } catch {
        /* ignore */
      }
    }
    return { mode: "gateway", ...data, ...(pending ? { pending_approvals: pending } : {}) };
  } catch {
    return null;
  }
}

function formatStatus(payload: StatusPayload): string {
  const lines: string[] = [];
  lines.push(`status: ${payload.status}${payload.mode ? ` (${payload.mode})` : ""}`);
  if (payload.last_seq !== undefined) lines.push(`last_seq: ${payload.last_seq}`);
  const rawSources = payload.sources as unknown;
  const sources = Array.isArray(rawSources) ? (rawSources as Array<Record<string, unknown>>) : [];
  lines.push(`sources: ${typeof rawSources === "number" ? rawSources : sources.length}`);
  for (const s of sources) {
    const sid = (s as { source_id?: string }).source_id ?? "?";
    const read = (s as { read_driver?: string }).read_driver;
    const write = (s as { write_driver?: string }).write_driver;
    lines.push(`  - ${sid}${read ? ` (read: ${read}` : ""}${write ? link(write) : read ? ")" : ""}`);
  }
  const rawPlugins = payload.plugins as unknown;
  const plugins = Array.isArray(payload.plugin_items)
    ? (payload.plugin_items as Array<Record<string, unknown>>)
    : Array.isArray(rawPlugins)
      ? (rawPlugins as Array<Record<string, unknown>>)
      : [];
  lines.push(`plugins: ${typeof rawPlugins === "number" ? rawPlugins : plugins.length}`);
  for (const p of plugins) {
    const id = (p as { id?: string }).id ?? "?";
    const running = (p as { running?: boolean }).running;
    const h = (p as { health?: { status?: string } }).health;
    lines.push(`  - ${id}: ${h?.status ?? (running ? "ok" : "starting")}`);
  }
  if (payload.pending_approvals !== undefined) lines.push(`pending_approvals: ${payload.pending_approvals}`);
  return lines.join("\n");
}

function link(write: string): string {
  return `, write: ${write})`;
}

// ===========================================================================
// plugins list
// ===========================================================================

async function cmdPlugins(rest: string[], flags: Record<string, string | boolean>, io: CliIO): Promise<number> {
  const [sub] = rest;
  if (sub !== "list") {
    throw new UsageError(`unknown plugins subcommand: ${sub ?? "(none)"} (expected: list)`);
  }
  const socketPath = flagString(flags, "socket", defaultSocketPath()) ?? defaultSocketPath();
  const client = new ContextdClient({ socketPath, requestTimeoutMs: 5_000, connectTimeoutMs: 2_000 });
  try {
    const result = await client.listPlugins();
    const items = result.items.map((p) => ({
      id: (p.manifest as { id?: string }).id ?? "unknown",
      name: (p.manifest as { name?: string }).name,
      role: (p.manifest as { role?: string }).role,
      running: p.running,
      health: p.health,
    }));
    const human = items.length === 0
      ? "no plugins registered"
      : items.map((p) => `${p.id}\t${p.role ?? "-"}\t${p.running ? "running" : "stopped"}\t${(p.health as { status?: string } | undefined)?.status ?? "-"}`).join("\n");
    emit(io, flags, human, { items });
    return 0;
  } catch (err) {
    throw new CliError(`cannot list plugins via ${socketPath}: ${describeSafeError(err)}`, 1);
  } finally {
    client.close();
  }
}

// ===========================================================================
// approve list | show <id> | accept <id> | reject <id>
// ===========================================================================

async function cmdApprove(rest: string[], flags: Record<string, string | boolean>, io: CliIO): Promise<number> {
  const [action, id] = rest;
  const socketPath = flagString(flags, "socket", defaultSocketPath()) ?? defaultSocketPath();
  const serverUrl = flagString(flags, "server-url", defaultServerUrl()) ?? defaultServerUrl();
  const token = flagString(flags, "token", io.env.ONE_PERSONA_API_KEY);
  const useServer = flags.server === true || flags["server-url"] !== undefined;

  if (!action) throw new UsageError("missing approve action (list | show <id> | accept <id> | reject <id>)");

  // Prefer the HTTP gateway when an API key is provided or --server-url is set.
  if (useServer && token) {
    return await approveViaServer(action, id, flags, io, serverUrl, token);
  }

  // Direct L4 access over the Unix socket (local admin).
  const client = new ContextdClient({ socketPath, requestTimeoutMs: 10_000, connectTimeoutMs: 2_000 });
  try {
    switch (action) {
      case "list": {
        const state = flagString(flags, "state") as Parameters<typeof client.listApprovals>[0] extends { state?: infer S } ? S : never;
        const result = await client.listApprovals(state ? { state } : {});
        const human = result.items.length === 0
          ? "no approvals"
          : result.items.map((a) => `${a.id}\t${a.state}\t${a.source_id}/${a.action}\t${a.requested_by}`).join("\n");
        emit(io, flags, human, { items: result.items });
        return 0;
      }
      case "show": {
        if (!id) throw new UsageError("missing approval id");
        const result = await client.listApprovals({});
        const found = result.items.find((a) => a.id === id);
        if (!found) throw new CliError(`approval not found: ${id}`, 1);
        emit(io, flags, JSON.stringify(found, null, 2), found);
        return 0;
      }
      case "accept": {
        if (!id) throw new UsageError("missing approval id");
        const result = await client.approveAction({ approval_id: id, actor: "cli:approve" });
        emit(io, flags, `approved ${id}: ${result.outcome}${result.state ? ` (${result.state})` : ""}`, { approval_id: id, ...result });
        return 0;
      }
      case "reject": {
        if (!id) throw new UsageError("missing approval id");
        const result = await client.rejectAction({ approval_id: id, actor: "cli:approve" });
        emit(io, flags, `rejected ${id}: ${result.outcome}${result.state ? ` (${result.state})` : ""}`, { approval_id: id, ...result });
        return 0;
      }
      default:
        throw new UsageError(`unknown approve action: ${action}`);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof CliError) throw err;
    throw new CliError(`approve ${action} failed: ${describeSafeError(err)}`, 1);
  } finally {
    client.close();
  }
}

async function approveViaServer(
  action: string,
  id: string | undefined,
  flags: Record<string, string | boolean>,
  io: CliIO,
  serverUrl: string,
  token: string,
): Promise<number> {
  const base = serverUrl.replace(/\/$/, "");
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const call = async (path: string, init?: RequestInit): Promise<{ status: number; body: unknown; text: string }> => {
    const res = await fetch(`${base}${path}`, { ...init, headers });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { status: res.status, body, text };
  };
  switch (action) {
    case "list": {
      const state = flagString(flags, "state");
      const r = await call(`/api/v1/approvals${state ? `?state=${encodeURIComponent(state)}` : ""}`);
      if (r.status !== 200) throw new CliError(`gateway returned ${r.status}: ${describeSafeError(r.text)}`, 1);
      const items = (r.body as { data: { items: Array<Record<string, unknown>> } }).data.items;
      const human = items.length === 0
        ? "no approvals"
        : items.map((a) => `${a.id}\t${a.state}\t${a.source_id}/${a.action}\t${a.requested_by}`).join("\n");
      emit(io, flags, human, { items });
      return 0;
    }
    case "show": {
      if (!id) throw new UsageError("missing approval id");
      const r = await call(`/api/v1/approvals/${encodeURIComponent(id)}`);
      if (r.status !== 200) throw new CliError(`approval not found: ${id}`, 1);
      const data = (r.body as { data: unknown }).data;
      emit(io, flags, JSON.stringify(data, null, 2), data);
      return 0;
    }
    case "accept": {
      if (!id) throw new UsageError("missing approval id");
      const r = await call(`/api/v1/approvals/${encodeURIComponent(id)}/approve`, { method: "POST", body: "{}" });
      if (r.status !== 200) throw new CliError(`approve failed (${r.status}): ${describeSafeError(r.text)}`, 1);
      const data = (r.body as { data: Record<string, unknown> }).data;
      emit(io, flags, `approved ${id}: ${String(data.outcome)}${data.state ? ` (${String(data.state)})` : ""}`, data);
      return 0;
    }
    case "reject": {
      if (!id) throw new UsageError("missing approval id");
      const r = await call(`/api/v1/approvals/${encodeURIComponent(id)}/reject`, { method: "POST", body: "{}" });
      if (r.status !== 200) throw new CliError(`reject failed (${r.status}): ${describeSafeError(r.text)}`, 1);
      const data = (r.body as { data: Record<string, unknown> }).data;
      emit(io, flags, `rejected ${id}: ${String(data.outcome)}${data.state ? ` (${String(data.state)})` : ""}`, data);
      return 0;
    }
    default:
      throw new UsageError(`unknown approve action: ${action}`);
  }
}

// ===========================================================================
// auth — pair-create | key-create | key-list | key-revoke (stateDir/auth.json)
// ===========================================================================

async function cmdAuth(rest: string[], flags: Record<string, string | boolean>, io: CliIO): Promise<number> {
  const [sub, id] = rest;
  const stateDir = flagString(flags, "state-dir", defaultStateDir()) ?? defaultStateDir();
  const opts: AuthStoreOptions = { stateDir };
  const store = new AuthStore(opts);
  try {
    switch (sub) {
      case "pair-create": {
        const scopes = parseScopes(flagString(flags, "scopes")) ?? undefined;
        const label = flagString(flags, "label");
        const issued = store.createPairingCode(scopes ?? defaultUserScopes(), label || undefined);
        emit(io, flags, `pairing code: ${issued.code} (expires ${new Date(issued.expires_at_ms).toISOString()})`, {
          pairing_code: issued.code,
          pair_id: issued.record.id,
          expires_at_ms: issued.expires_at_ms,
          scopes: issued.record.scopes,
        });
        return 0;
      }
      case "key-create": {
        const name = requireFlag(flags, "name");
        const scopes = parseScopes(requireFlag(flags, "scopes"));
        if (!scopes || scopes.length === 0) throw new UsageError("--scopes must contain at least one valid scope");
        const created = store.createApiKey(name, scopes);
        emit(io, flags, `created key ${created.record.id}\n${created.record.name}\t${created.record.prefix}\t${created.record.scopes.join(",")}\n${created.key}\n(store this key now; it is shown only once)`, {
          id: created.record.id,
          name: created.record.name,
          prefix: created.record.prefix,
          scopes: created.record.scopes,
          key: created.key,
        });
        return 0;
      }
      case "key-list": {
        const items = store.listApiKeys().map((k) => ({
          id: k.id,
          name: k.name,
          prefix: k.prefix,
          scopes: k.scopes,
          created_at_ms: k.created_at_ms,
          revoked_at_ms: k.revoked_at_ms,
        }));
        const human = items.length === 0
          ? "no api keys"
          : items.map((k) => `${k.id}\t${k.name}\t${k.prefix}\t${k.scopes.join(",")}\t${k.revoked_at_ms ? "revoked" : "active"}`).join("\n");
        emit(io, flags, human, { items });
        return 0;
      }
      case "key-revoke": {
        if (!id) throw new UsageError("missing api key id");
        const revoked = store.revokeApiKey(id);
        if (!revoked) throw new CliError(`api key not found: ${id}`, 1);
        emit(io, flags, `revoked key ${id}`, { id, revoked: true });
        return 0;
      }
      default:
        throw new UsageError(`unknown auth subcommand: ${sub ?? "(none)"} (expected: pair-create | key-create | key-list | key-revoke <id>)`);
    }
  } finally {
    // Nothing to close — AuthStore writes synchronously.
  }
}

function defaultUserScopes(): TokenScope[] {
  return [...TOKEN_SCOPES];
}

function parseScopes(csv: string | undefined): TokenScope[] | null {
  if (csv === undefined) return null;
  const parts = csv.split(",").map((s) => s.trim()).filter(Boolean);
  for (const p of parts) {
    if (!(TOKEN_SCOPES as readonly string[]).includes(p)) {
      throw new UsageError(`unknown scope: ${p} (valid: ${TOKEN_SCOPES.join(", ")})`);
    }
  }
  return parts as TokenScope[];
}

// Small helpers used by tests to assert state.
export function readAuthState(stateDir: string): { exists: boolean; contents: string | null } {
  const path = join(stateDir, "auth.json");
  if (!existsSync(path)) return { exists: false, contents: null };
  return { exists: true, contents: readFileSync(path, "utf8") };
}

export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

export { defaultStateRoot };
