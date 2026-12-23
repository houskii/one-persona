/**
 * Cross-process E2E: the real TS `lark-cookie-write` plugin (via the stdio
 * plugin SDK) mounted on `op-contextd` as the write driver for source `lark`,
 * talking to a local mock HTTP endpoint with cookie auth.
 *
 * Covers:
 *  - requestAction -> approval_required -> approveAction -> plugin POSTs to
 *    the mock endpoint carrying the idempotency_key -> awaiting_receipt ->
 *    the read driver observes the message -> verifyReceipt(true) -> verified.
 *  - timeout path: the endpoint never answers -> execute call times out ->
 *    awaiting_receipt (ambiguous write) -> verifyReceipt(false) -> unconfirmed.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ContextdClient } from "@one-persona/plugin-sdk";

const here = dirname(fileURLToPath(import.meta.url));
/** plugins/lark-cookie-write/test -> repo root */
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");
const PLUGIN_DIST = resolve(REPO_ROOT, "plugins", "lark-cookie-write", "dist", "cli.js");
const SHIPPED_MANIFEST = resolve(REPO_ROOT, "plugins", "lark-cookie-write", "one-persona-plugin.json");

function ensureBinaries(): void {
  const cargoHome = resolve(REPO_ROOT, ".cargo-home");
  const env = {
    ...process.env,
    ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}),
  };
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(PLUGIN_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/lark-cookie-write", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], { cwd: REPO_ROOT, stdio: "pipe", env });
  }
}

const readPluginScript = (distImport: string, manifestJson: string, observedFile: string) => `
import { existsSync, readFileSync } from "node:fs";
import { runStdioPlugin } from ${JSON.stringify(distImport)};

const manifest = ${manifestJson};
const observedFile = ${JSON.stringify(observedFile)};
const conversation = {
  urn: "op://lark/conversation/ch-1",
  source_id: "lark",
  native_id: "ch-1",
  title: "lark mock chat",
  kind: "dm",
  updated_at_ms: 1735000000000,
  unread_count: 0,
  muted: false,
  pinned: false,
  capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
  ext: { lark: { chat_type: "dm" } },
};
const readObserved = () => {
  if (!existsSync(observedFile)) return [];
  return readFileSync(observedFile, "utf8").split("\\n").filter(Boolean).map((line, i) => {
    const rec = JSON.parse(line);
    return {
      urn: "op://lark/message/" + rec.message_id,
      conversation_urn: conversation.urn,
      source_id: "lark",
      native_id: rec.message_id,
      sender: { id: "me", name: "Me" },
      is_mine: true,
      timestamp_ms: 1735000001000 + i,
      content_type: "text",
      text: rec.text,
      status: "normal",
      ext: { lark: { idempotency_key: rec.idempotency_key } },
    };
  });
};
const server = runStdioPlugin({
  manifest,
  handlers: {
    listConversations: () => ({ items: [conversation], next_cursor: null, has_more: false }),
    listMessages: () => ({ items: readObserved(), next_cursor: null, has_more: false }),
    getMessage: (params) => {
      const obj = (params ?? {});
      const message = readObserved().find((m) => m.native_id === String(obj.message_id ?? ""));
      if (!message) throw new Error("not found");
      return { message };
    },
  },
});
server.closed.then(() => process.exit(0));
`;

interface MockState {
  server: Server;
  port: number;
  requests: Array<{ url: string; cookie?: string; idempotencyKey?: string; body: Record<string, unknown> }>;
  hang: boolean;
}

function startMockServer(observedFile: string): Promise<MockState> {
  const state: MockState = { server: null as unknown as Server, port: 0, requests: [], hang: false };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw || "{}") as Record<string, unknown>;
      } catch {
        body = {};
      }
      state.requests.push({
        url: req.url ?? "",
        cookie: req.headers.cookie,
        idempotencyKey:
          (req.headers["idempotency-key"] as string | undefined) ??
          (typeof body.idempotency_key === "string" ? body.idempotency_key : undefined),
        body,
      });
      if (state.hang || body.text === "slow-timeout") {
        // Never respond: forces the gateway's per-request timeout (ambiguous write).
        return;
      }
      if (req.url === "/api/messages") {
        const messageId = "srv-" + String(body.idempotency_key ?? "x");
        appendFileSync(
          observedFile,
          JSON.stringify({ message_id: messageId, text: body.text, idempotency_key: body.idempotency_key }) + "\n",
          "utf8",
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, message_id: messageId }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    });
  });
  state.server = server;
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      state.port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(state);
    });
  });
}

async function waitForSocket(path: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`socket did not appear: ${path}`);
}

async function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error("process did not exit in time")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

describe("lark-cookie-write plugin + op-contextd E2E", () => {
  let root: string;
  let socketPath: string;
  let stateDir: string;
  let cookiePath: string;
  let observedFile: string;
  let mock: MockState;
  let daemon: ChildProcess;
  let client: ContextdClient;

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "lark-cookie-e2e-"));
    socketPath = join(root, "contextd.sock");
    stateDir = join(root, "state");
    cookiePath = join(root, "web-cookies.json");
    observedFile = join(root, "observed.ndjson");
    writeFileSync(cookiePath, JSON.stringify({ cookie: "sid=e2e-cookie; csrf=e2e-csrf" }), "utf8");
    mock = await startMockServer(observedFile);

    // Mock read driver manifest + script.
    const distImport = pathToFileURL(SDK_DIST).href;
    const readScript = join(root, "mock-read.mjs");
    const readManifestPath = join(root, "read-plugin", "one-persona-plugin.json");
    mkdirSync(dirname(readManifestPath), { recursive: true });
    const readManifest = {
      protocol_version: "1.0",
      id: "lark-mock-read",
      name: "lark mock read driver (observes the write)",
      version: "0.1.0",
      role: "read",
      runtime: { kind: "stdio", command: ["node", readScript] },
      capabilities: ["read.conversations.list", "read.messages.list", "read.messages.get"],
      config_schema: { type: "object", properties: {} },
      permissions: ["fs.read"],
      risk_level: "low",
    };
    writeFileSync(readScript, readPluginScript(distImport, JSON.stringify(readManifest, null, 2), observedFile), "utf8");
    writeFileSync(readManifestPath, JSON.stringify(readManifest, null, 2), "utf8");

    // Write plugin manifest: the shipped manifest with an absolute CLI command.
    const shipped = JSON.parse(readFileSync(SHIPPED_MANIFEST, "utf8")) as Record<string, unknown>;
    const writeManifest = {
      ...shipped,
      runtime: { kind: "stdio", command: ["node", PLUGIN_DIST] },
    };
    const writeManifestPath = join(root, "write-plugin", "one-persona-plugin.json");
    mkdirSync(dirname(writeManifestPath), { recursive: true });
    writeFileSync(writeManifestPath, JSON.stringify(writeManifest, null, 2), "utf8");

    const configPath = join(root, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          sources: {
            lark: {
              read_driver: "lark-mock-read",
              write_driver: "lark-cookie-write",
              write_enabled: true,
              write_policy: { default: "confirm", whitelist_targets: [], rate_limit_per_hour: 100 },
              write_transport: "http",
              read_plugin: { manifest: readManifestPath },
              write_plugin: {
                manifest: writeManifestPath,
                config: {
                  cookie_path: cookiePath,
                  gateway_base_url: `http://127.0.0.1:${mock.port}`,
                },
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    daemon = spawn(BIN, ["--socket", socketPath, "--state-dir", stateDir, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForSocket(socketPath);
    client = new ContextdClient({ socketPath, requestTimeoutMs: 20_000 });
    await client.connect();
    const start = Date.now();
    for (;;) {
      const plugins = await client.listPlugins();
      const allRunning = plugins.items.length === 2 && plugins.items.every((p) => p.running);
      if (allRunning) break;
      if (Date.now() - start > 15_000) throw new Error("plugins did not start in time");
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 120_000);

  afterAll(async () => {
    try {
      client?.close();
    } catch {
      /* ignore */
    }
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await waitForExit(daemon).catch(() => daemon.kill("SIGKILL"));
    }
    await new Promise<void>((resolveClose) => mock?.server.close(() => resolveClose()));
    if (root) {
      setTimeout(() => {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }, 0).unref?.();
    }
  }, 60_000);

  it("actions.list exposes lark-cookie-write actions", async () => {
    const actions = await client.listActions();
    const names = actions.items.flatMap((i) => i.actions.map((a) => a.name)).sort();
    expect(names).toEqual(["react", "reply_message", "send_message"]);
  });

  it("request -> approve -> cookie plugin POSTs to mock endpoint -> awaiting_receipt -> read observes -> verified", async () => {
    const requested = await client.requestAction({
      source_id: "lark",
      action: "send_message",
      args: { conversation_urn: "op://lark/conversation/ch-1", text: "hello from lark cookie write" },
      idempotency_key: "lark-e2e-idem-1",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    expect(requested.state).toBe("pending_approval");
    const approvalId = requested.approval_id!;
    expect(approvalId).toMatch(/^apr_[0-9a-f]{16}$/);

    // The mock endpoint has not been hit yet.
    expect(mock.requests.length).toBe(0);

    const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
    expect(approved.outcome).toBe("accepted");
    expect(approved.state).toBe("awaiting_receipt");

    // The plugin POSTed to the local mock HTTP server with cookie + idempotency key.
    expect(mock.requests.length).toBe(1);
    const req = mock.requests[0]!;
    expect(req.url).toBe("/api/messages");
    expect(req.cookie).toBe("sid=e2e-cookie; csrf=e2e-csrf");
    expect(req.idempotencyKey).toBe("lark-e2e-idem-1");
    expect(req.body).toMatchObject({
      conversation_id: "ch-1",
      text: "hello from lark cookie write",
      idempotency_key: "lark-e2e-idem-1",
    });

    // The read driver observes the message on the read channel.
    const observed = await client.listMessages({ conversation_id: "ch-1" });
    expect(observed.items.length).toBe(1);
    expect(observed.items[0]!.text).toBe("hello from lark cookie write");
    expect(observed.items[0]!.source_id).toBe("lark");

    const verified = await client.verifyReceipt({ approval_id: approvalId, verified: true, actor: "e2e-read" });
    expect(verified.state).toBe("verified");
    const approvals = await client.listApprovals({ state: "verified" });
    expect(approvals.items.some((a) => a.id === approvalId)).toBe(true);
  }, 60_000);

  it("timeout path: execute call times out -> awaiting_receipt -> verifyReceipt(false) -> unconfirmed", async () => {
    const requested = await client.requestAction({
      source_id: "lark",
      action: "send_message",
      args: { conversation_urn: "op://lark/conversation/ch-1", text: "slow-timeout" },
      idempotency_key: "lark-e2e-idem-timeout",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    const approvalId = requested.approval_id!;

    // The endpoint hangs; the gateway's per-request timeout (10 s) fires and
    // the approval becomes awaiting_receipt (ambiguous write).
    const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
    // Ambiguous write: the driver timed out, so the approval awaits receipt
    // verification (outcome is reported as failed with error.code ambiguous_write).
    expect(approved.state).toBe("awaiting_receipt");
    expect(approved.error?.code).toBe("ambiguous_write");

    const unconfirmed = await client.verifyReceipt({
      approval_id: approvalId,
      verified: false,
      actor: "e2e-read",
    });
    expect(unconfirmed.state).toBe("unconfirmed");
  }, 60_000);
});
