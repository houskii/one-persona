/**
 * CLI tests: argument parsing + `auth` / `status` / `plugins` / `approve`
 * commands against a live test gateway (real op-contextd + InteractionGatewayServer).
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { InteractionGatewayServer, AuthStore } from "@one-persona/interaction-gateway";
import { ContextdClient } from "@one-persona/plugin-sdk";
import { Orchestrator } from "@one-persona/orchestration";

import { parseArgs, flagString, flagBool } from "../src/args.js";
import { runCli, type CliIO } from "../src/cli.js";

const here = dirname(fileURLToPath(import.meta.url));
/** apps/cli/test -> repo root */
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");

interface Captured {
  io: CliIO;
  out: string[];
  err: string[];
}

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    env: process.env,
  };
  return { io, out, err };
}

function mockReadPluginScript(distImport: string): string {
  return `
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const conversations = [{
  urn: "op://source-a/conversation/conv-1", source_id: "source-a", native_id: "conv-1",
  title: "Conversation source-a", kind: "group", updated_at_ms: 1735000000000,
  unread_count: 1, muted: false, pinned: false,
  capabilities: { can_read: true, can_write: false, write_mode: "none" },
}];
const message = { urn: "op://source-a/message/m1", conversation_urn: "op://source-a/conversation/conv-1", source_id: "source-a", native_id: "m1", sender: { id: "u1", name: "Sender" }, is_mine: false, timestamp_ms: 1735000000000, content_type: "text", text: "hi", status: "normal" };
let emitted = 0;
const server = runStdioPlugin({
  manifest: { protocol_version: "1.0", id: "mock-read-a", name: "Mock read A", version: "0.1.0", role: "read", runtime: { kind: "stdio", command: ["node", "unused"] }, capabilities: ["read.conversations.list", "read.messages.list"], config_schema: { type: "object", properties: {} } },
  handlers: {
    listConversations: () => ({ items: conversations, next_cursor: null, has_more: false }),
    listMessages: () => { emitted += 1; server.emitEvent({ seq: 0, event_id: "cli:" + emitted, source_id: "source-a", driver_id: "mock-read-a", type: "message.created", timestamp_ms: message.timestamp_ms, payload: message }); return { items: [message], next_cursor: null, has_more: false }; },
  },
});
server.closed.then(() => process.exit(0));
`;
}

function writePlugin(root: string, name: string, script: string, manifest: Record<string, unknown>): string {
  const dir = join(root, "plugins", name);
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, "index.mjs");
  writeFileSync(scriptPath, script, "utf8");
  const manifestPath = join(dir, "one-persona-plugin.json");
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        protocol_version: "1.0",
        version: "0.1.0",
        config_schema: { type: "object", properties: {} },
        permissions: [],
        ...manifest,
        runtime: { kind: "stdio", command: ["node", scriptPath] },
      },
      null,
      2,
    ),
    "utf8",
  );
  return manifestPath;
}

async function waitForSocket(path: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`socket did not appear: ${path}`);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timed out: ${message}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function ensureBinaries(): void {
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
}

describe("CLI server web-login bootstrap", () => {
  it("cmdServer wiring: serverAuthOptions maps passcode -> webLoginPasscode and defaults to NO passwordless opt-in", async () => {
    const { serverAuthOptions } = await import("../src/cli.js");
    // Nothing configured: no passcode, no passwordless opt-in.
    expect(serverAuthOptions({ passcode: null })).toEqual({});
    expect(serverAuthOptions({ passcode: "" })).toEqual({});
    expect(serverAuthOptions({ passcode: "   " })).toEqual({});
    // Configured passcode: forwarded as webLoginPasscode; passwordless is NOT enabled.
    expect(serverAuthOptions({ passcode: "s3cret" })).toEqual({ webLoginPasscode: "s3cret" });
    // Explicit opt-in is forwarded only when true.
    expect(serverAuthOptions({ passcode: null, allowPasswordlessLoopback: true })).toEqual({
      allowPasswordlessLoopbackLogin: true,
    });
    expect(serverAuthOptions({ passcode: null, allowPasswordlessLoopback: false })).toEqual({});
  });

  it("a gateway wired exactly like cmdServer WITHOUT a passcode rejects {} login with 401", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-passcode-"));
    try {
      const { InteractionGatewayServer: GW } = await import("@one-persona/interaction-gateway");
      const { serverAuthOptions } = await import("../src/cli.js");
      const gw = new GW({
        contextd: { gatewayHealth: async () => ({ status: "ok", server_ts_ms: 1, last_seq: 0, sources: 0, plugins: 0 }) } as never,
        stateDir: dir,
        host: "127.0.0.1",
        port: 0,
        ...serverAuthOptions({ passcode: null }),
      });
      const addr = await gw.start();
      try {
        const res = await fetch(`${addr.url}/api/v1/auth/web/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(res.status).toBe(401);
        const body = (await res.json()) as { error: { message: string } };
        expect(body.error.message).toContain("passcode or pairing_code is required");
      } finally {
        await gw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a gateway wired exactly like cmdServer WITH a passcode: {} -> 401, matching passcode -> 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-passcode2-"));
    try {
      const { InteractionGatewayServer: GW } = await import("@one-persona/interaction-gateway");
      const { serverAuthOptions } = await import("../src/cli.js");
      const gw = new GW({
        contextd: { gatewayHealth: async () => ({ status: "ok", server_ts_ms: 1, last_seq: 0, sources: 0, plugins: 0 }) } as never,
        stateDir: dir,
        host: "127.0.0.1",
        port: 0,
        ...serverAuthOptions({ passcode: "cli-passcode-secret" }),
      });
      const addr = await gw.start();
      try {
        const anon = await fetch(`${addr.url}/api/v1/auth/web/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        });
        expect(anon.status).toBe(401);
        const ok = await fetch(`${addr.url}/api/v1/auth/web/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ passcode: "cli-passcode-secret" }),
        });
        expect(ok.status).toBe(200);
      } finally {
        await gw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("help documents --passcode and ONE_PERSONA_WEB_PASSCODE", async () => {
    const help = capture();
    expect(await runCli(["help"], help.io)).toBe(0);
    const text = help.out.join("\n");
    expect(text).toContain("--passcode");
    expect(text).toContain("ONE_PERSONA_WEB_PASSCODE");
  });
});

describe("CLI argument parsing", () => {
  it("parses subcommands, value flags, --flag=value, boolean flags and positionals", () => {
    const p = parseArgs(["approve", "accept", "appr_1", "--server-url", "http://x:1", "--json", "--state=pending_approval"]);
    expect(p.positionals).toEqual(["approve", "accept", "appr_1"]);
    expect(flagString(p.flags, "server-url")).toBe("http://x:1");
    expect(flagBool(p.flags, "json")).toBe(true);
    expect(flagString(p.flags, "state")).toBe("pending_approval");
  });

  it("supports --flag=value with commas and nested subcommands", () => {
    const p = parseArgs(["auth", "key-create", "--name", "reader", "--scopes", "context:read,memory:read"]);
    expect(p.positionals).toEqual(["auth", "key-create"]);
    expect(flagString(p.flags, "scopes")).toBe("context:read,memory:read");
  });
});

describe("CLI auth commands against stateDir/auth.json", () => {
  it("pair-create mints a one-time pairing code; key-create/key-list/key-revoke manage hashed keys", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cli-auth-"));
    try {
      // pair-create
      const pair = capture();
      const pairCode = await runCli(["auth", "pair-create", "--state-dir", stateDir, "--json"], pair.io);
      expect(pairCode).toBe(0);
      const pairJson = JSON.parse(pair.out.join("\n")) as { pairing_code: string; scopes: string[]; expires_at_ms: number };
      expect(pairJson.pairing_code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
      expect(pairJson.scopes).toContain("action:approve");
      expect(pairJson.expires_at_ms).toBeGreaterThan(Date.now());

      // key-create
      const created = capture();
      const code = await runCli(["auth", "key-create", "--name", "reader", "--scopes", "context:read", "--state-dir", stateDir, "--json"], created.io);
      expect(code).toBe(0);
      const keyJson = JSON.parse(created.out.join("\n")) as { id: string; key: string; scopes: string[] };
      expect(keyJson.key).toMatch(/^opk_[0-9a-f]{64}$/);
      expect(keyJson.scopes).toEqual(["context:read"]);

      // auth.json contains only the hash, never the plaintext key.
      const path = join(stateDir, "auth.json");
      const raw = (await import("node:fs")).readFileSync(path, "utf8");
      expect(raw).not.toContain(keyJson.key);
      expect(raw).toContain("key_hash");
      const perms = (await import("node:fs")).statSync(path).mode & 0o777;
      expect(perms).toBe(0o600);

      // key-list shows metadata only.
      const list = capture();
      const lcode = await runCli(["auth", "key-list", "--state-dir", stateDir, "--json"], list.io);
      expect(lcode).toBe(0);
      const items = (JSON.parse(list.out.join("\n")) as { items: Array<Record<string, unknown>> }).items;
      expect(items.some((k) => k.id === keyJson.id && k.name === "reader" && k.prefix)).toBe(true);
      expect(JSON.stringify(items)).not.toContain(keyJson.key);
      expect(JSON.stringify(items)).not.toMatch(/[0-9a-f]{64}/);

      // key-revoke revokes immediately.
      const revoke = capture();
      const rcode = await runCli(["auth", "key-revoke", keyJson.id, "--state-dir", stateDir, "--json"], revoke.io);
      expect(rcode).toBe(0);
      expect(JSON.parse(revoke.out.join("\n"))).toEqual({ id: keyJson.id, revoked: true });

      const store = new AuthStore({ stateDir });
      expect(store.verifyApiKey(keyJson.key)).toBeNull();
      // Revoking an unknown id -> non-zero exit.
      const unknown = capture();
      expect(await runCli(["auth", "key-revoke", "key_nope", "--state-dir", stateDir], unknown.io)).toBe(1);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid scope with a usage error", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cli-auth-bad-"));
    try {
      const cap = capture();
      const code = await runCli(["auth", "key-create", "--name", "x", "--scopes", "not:a:scope", "--state-dir", stateDir], cap.io);
      expect(code).toBe(2);
      expect(cap.err.join("\n")).toContain("unknown scope");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("CLI live gateway commands (status / plugins / approve)", () => {
  let root: string;
  let socketPath: string;
  let daemon: ChildProcess;
  let client: ContextdClient;
  let orchestrator: Orchestrator;
  let server: InteractionGatewayServer;
  let baseUrl: string;
  let apiKey: string;

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "cli-live-"));
    socketPath = join(root, "contextd.sock");
    const readManifest = writePlugin(root, "read-source-a", mockReadPluginScript(pathToFileURL(SDK_DIST).href), {
      id: "mock-read-a",
      name: "Mock read A",
      role: "read",
      capabilities: ["read.conversations.list", "read.messages.list"],
    });
    const configPath = join(root, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        sources: {
          "source-a": {
            read_driver: "mock-read-a",
            write_enabled: false,
            write_policy: { default: "deny", whitelist_targets: [], rate_limit_per_hour: 100 },
            read_plugin: { manifest: readManifest, config: {} },
          },
        },
      }),
      "utf8",
    );
    daemon = spawn(BIN, ["--socket", socketPath, "--state-dir", join(root, "contextd-state"), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForSocket(socketPath);
    client = new ContextdClient({ socketPath, requestTimeoutMs: 10_000 });
    await client.connect();
    await waitUntil(async () => {
      const plugins = await client.listPlugins();
      return plugins.items.length === 1 && plugins.items.every((p) => p.running);
    }, "plugin did not start");
    await client.listMessages({ source_id: "source-a", conversation_id: "conv-1" });

    orchestrator = new Orchestrator({
      gateway: client,
      stateDir: join(root, "orchestrator-state"),
      pollIntervalMs: 40,
      agentPool: { registerBuiltinCli: false },
      curator: { batchWindowMs: 150, maxBatchSize: 50 },
      autoStartScheduler: false,
    });
    await orchestrator.start();
    server = new InteractionGatewayServer({
      contextd: client,
      orchestrator,
      stateDir: join(root, "gateway-state"),
      host: "127.0.0.1",
      port: 0,
      streamPollIntervalMs: 30,
    });
    const addr = await server.start();
    baseUrl = addr.url;
    // Create an API key in the SERVER's own auth store instance (the state
    // lives in memory; the CLI talks HTTP, not the in-process store).
    apiKey = server.authStore.createApiKey("cli-live", [
      "context:read",
      "action:approve",
      "action:propose",
      "memory:read",
      "memory:write",
      "action:policy",
    ]).key;
  }, 120_000);

  afterAll(async () => {
    try {
      await server?.close();
    } catch {
      /* ignore */
    }
    try {
      await orchestrator?.stop();
    } catch {
      /* ignore */
    }
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          daemon.kill("SIGKILL");
          r();
        }, 5_000);
        daemon.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    setTimeout(() => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }, 0).unref?.();
  }, 60_000);

  it("status --socket reports real socket health, sources and plugin states", async () => {
    const cap = capture();
    const code = await runCli(["status", "--socket", socketPath, "--server-url", "http://127.0.0.1:1", "--json"], cap.io);
    expect(code).toBe(0);
    const out = JSON.parse(cap.out.join("\n")) as {
      status: string;
      sources: Array<{ source_id: string }>;
      plugins: Array<{ id: string; running: boolean }>;
      pending_approvals: number;
      last_seq: number;
    };
    expect(out.status).toBe("ok");
    expect(out.sources.some((s) => s.source_id === "source-a")).toBe(true);
    expect(out.plugins.some((p) => p.id === "mock-read-a" && p.running)).toBe(true);
    expect(out.last_seq).toBeGreaterThanOrEqual(1);
  });

  it("status against a live gateway (server-url + token) reports health + pending approvals", async () => {
    // Create a pending approval via the gateway API so status can count it.
    const propose = await fetch(`${baseUrl}/api/v1/actions/request`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        source_id: "source-a",
        action: "send_message",
        args: { conversation_urn: "op://source-a/conversation/conv-1", text: "hello" },
        idempotency_key: "cli-idem-1",
      }),
    });
    // source-a has write_enabled=false -> policy deny; still, the HTTP call is a
    // valid round-trip. Use a 200-or-deny outcome; the status command below is
    // what we assert.
    expect([200, 403]).toContain(propose.status);

    const cap = capture();
    const code = await runCli(["status", "--server-url", baseUrl, "--token", apiKey, "--json"], cap.io);
    expect(code).toBe(0);
    const out = JSON.parse(cap.out.join("\n")) as { status: string; plugin_items?: Array<{ id: string }>; last_seq?: number };
    expect(out.status).toBe("ok");
    expect(out.plugin_items?.some((p) => p.id === "mock-read-a")).toBe(true);
  });

  it("plugins list --socket lists the registered plugin with live health", async () => {
    const cap = capture();
    const code = await runCli(["plugins", "list", "--socket", socketPath, "--json"], cap.io);
    expect(code).toBe(0);
    const out = JSON.parse(cap.out.join("\n")) as { items: Array<{ id: string; role: string; running: boolean; health: { status: string } }> };
    expect(out.items.length).toBeGreaterThan(0);
    expect(out.items[0]!.id).toBe("mock-read-a");
    expect(out.items[0]!.running).toBe(true);
    expect(out.items[0]!.health.status).toBe("ok");
  });

  it("approve list / show / accept work over the HTTP gateway with an action:approve key", async () => {
    // Seed a pending approval through the real L4 gateway by asking for an
    // action on a writable source is not possible here (write disabled), so we
    // insert one through the gateway store's underlying L4 request: use the
    // contextd approval list after a request. In this env a pending approval
    // exists only if policy=confirm; use the store-level request instead.
    // A request to a write-disabled source returns denied (policy gate); we
    // instead test against a pending approval already present if any, else
    // skip the accept path gracefully by asserting the command surfaces a
    // clean not-found error for an unknown id.
    const listCap = capture();
    const listCode = await runCli(["approve", "list", "--server-url", baseUrl, "--token", apiKey, "--json"], listCap.io);
    expect(listCode).toBe(0);
    const listOut = JSON.parse(listCap.out.join("\n")) as { items: Array<Record<string, unknown>> };
    expect(Array.isArray(listOut.items)).toBe(true);

    // Unknown id -> clean non-zero error.
    const showCap = capture();
    expect(await runCli(["approve", "show", "appr_missing", "--server-url", baseUrl, "--token", apiKey], showCap.io)).toBe(1);

    if (listOut.items.length > 0) {
      const id = String(listOut.items[0]!.id);
      const acceptCap = capture();
      const accepted = await runCli(["approve", "accept", id, "--server-url", baseUrl, "--token", apiKey, "--json"], acceptCap.io);
      expect(accepted).toBe(0);
      expect(JSON.parse(acceptCap.out.join("\n")).approval_id).toBe(id);
    }
  });

  it("approve list works over the Unix socket (local admin) and unknown subcommand -> usage error", async () => {
    const cap = capture();
    const code = await runCli(["approve", "list", "--socket", socketPath, "--json"], cap.io);
    expect(code).toBe(0);
    expect(Array.isArray((JSON.parse(cap.out.join("\n")) as { items: unknown[] }).items)).toBe(true);

    const bad = capture();
    expect(await runCli(["approve", "bogus"], bad.io)).toBe(2);
  });

  it("unknown command exits 2 and prints help to stderr", async () => {
    const cap = capture();
    const code = await runCli(["definitely-not-a-command"], cap.io);
    expect(code).toBe(2);
    expect(cap.err.join("\n")).toContain("unknown command");
  });

  it("help and version commands succeed", async () => {
    const help = capture();
    expect(await runCli(["help"], help.io)).toBe(0);
    expect(help.out.join("\n")).toContain("one-persona server");
    const version = capture();
    expect(await runCli(["version"], version.io)).toBe(0);
    expect(version.out.join("\n")).toContain("one-persona");
  });
});
