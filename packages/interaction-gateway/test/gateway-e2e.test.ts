/**
 * Full real-process E2E: spawns the compiled Rust `op-contextd` binary with
 * two mock stdio sources (one writable, one read-only) + a real `Orchestrator`
 * + `InteractionGatewayServer` (`op-server`) over real TCP loopback
 * (`127.0.0.1:0`).
 *
 * Exercises: /api/v1/conversations (P95 < 50ms), messages, memories, graph,
 * actions/request -> approvals -> approve, scheduler/jobs, webhooks, and SSE
 * /api/v1/stream end-to-end.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ContextdClient } from "@one-persona/plugin-sdk";
import { Orchestrator } from "@one-persona/orchestration";

import { InteractionGatewayServer } from "../src/index.js";
import { apiFetch, createApiKeyViaWeb, openSse, TEST_WEB_PASSCODE, webLogin } from "./support.js";
import type { TokenScope } from "@one-persona/protocol";

const here = dirname(fileURLToPath(import.meta.url));
/** packages/interaction-gateway/test -> repo root */
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");
const ORCH_DIST = resolve(REPO_ROOT, "packages", "orchestration", "dist", "index.js");

function ensureBinaries(): void {
  const env = { ...process.env, ...(existsSync(resolve(REPO_ROOT, ".cargo-home")) ? { CARGO_HOME: resolve(REPO_ROOT, ".cargo-home") } : {}) };
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], { cwd: REPO_ROOT, stdio: "pipe", env });
  }
}

function readPluginScript(distImport: string, runtime: { sourceId: string; driverId: string; message: Record<string, unknown> }): string {
  const sourceId = JSON.stringify(runtime.sourceId);
  const message = JSON.stringify(runtime.message);
  return `
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const sourceId = ${sourceId};
const message = ${message};
const conversations = [{
  urn: "op://" + sourceId + "/conversation/conv-1",
  source_id: sourceId,
  native_id: "conv-1",
  title: "Conversation " + sourceId,
  kind: "group",
  updated_at_ms: 1735000000000,
  unread_count: 1,
  muted: false,
  pinned: false,
  capabilities: { can_read: true, can_write: false, write_mode: "none" },
}];
let emitted = 0;
const server = runStdioPlugin({
  manifest: {
    protocol_version: "1.0",
    id: ${JSON.stringify(runtime.driverId)},
    name: "Mock read " + sourceId,
    version: "0.1.0",
    role: "read",
    runtime: { kind: "stdio", command: ["node", "unused"] },
    capabilities: ["read.conversations.list", "read.messages.list"],
    config_schema: { type: "object", properties: {} },
  },
  handlers: {
    listConversations: () => ({ items: conversations, next_cursor: null, has_more: false }),
    listMessages: () => {
      // Emit a fresh unique event every time the lists are pulled (idempotent per id).
      emitted += 1;
      server.emitEvent({ seq: 0, event_id: "e2e:" + sourceId + ":message.created:" + emitted, source_id: sourceId, driver_id: ${JSON.stringify(runtime.driverId)}, type: "message.created", timestamp_ms: message.timestamp_ms, payload: message });
      return { items: [message], next_cursor: null, has_more: false };
    },
  },
});
server.closed.then(() => process.exit(0));
`;
}

function writePluginScript(distImport: string, driverId: string, execLog: string): string {
  return `
import { appendFileSync } from "node:fs";
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const execLog = ${JSON.stringify(execLog)};
const actions = [{ name: "send_message", description: "Send a message", transport: "http", risk_level: "low", args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, text: { type: "string" } } } }];
const server = runStdioPlugin({
  manifest: { protocol_version: "1.0", id: ${JSON.stringify(driverId)}, name: "Mock write", version: "0.1.0", role: "write", runtime: { kind: "stdio", command: ["node", "unused"] }, capabilities: ["actions.list", "actions.preview", "actions.execute", "actions.send_message"], config_schema: { type: "object", properties: {} }, permissions: [], risk_level: "low" },
  handlers: {
    listActions: () => actions,
    previewAction: (name, args) => ({ action: name, summary: "Propose '" + String(args.text ?? "") + "'", warnings: [] }),
    executeAction: ({ name, idempotency_key }) => { appendFileSync(execLog, JSON.stringify({ name, idempotency_key }) + "\\n"); return { outcome: "accepted", driver_ref: "e2e-ref-" + Date.now() }; },
  },
});
server.closed.then(() => process.exit(0));
`;
}

function buildMessage(sourceId: string, text: string): Record<string, unknown> {
  return {
    urn: `op://${sourceId}/message/m-${sourceId}-1`,
    conversation_urn: `op://${sourceId}/conversation/conv-1`,
    source_id: sourceId,
    native_id: `m-${sourceId}-1`,
    sender: { id: `u-${sourceId}`, name: `Sender ${sourceId}` },
    is_mine: false,
    timestamp_ms: 1_735_000_000_000,
    content_type: "text",
    text,
    status: "normal",
  };
}

interface PluginFile {
  id: string;
  manifest: string;
}

function writePlugin(
  root: string,
  name: string,
  script: string,
  manifestObj: { id: string; name: string; role: "read" | "write"; capabilities: string[] },
): PluginFile {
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
        ...manifestObj,
        runtime: { kind: "stdio", command: ["node", scriptPath] },
      },
      null,
      2,
    ),
    "utf8",
  );
  return { id: manifestObj.id, manifest: manifestPath };
}

async function waitForSocket(path: string, timeoutMs = 15_000): Promise<void> {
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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, message: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timed out: ${message}`);
    await sleep(25);
  }
}

describe("interaction-gateway E2E (real op-contextd + Orchestrator + op-server over TCP)", () => {
  let root: string;
  let stateDir: string;
  let gatewayStateDir: string;
  let socketPath: string;
  let execLog: string;
  let daemon: ChildProcess;
  let client: ContextdClient;
  let orchestrator: Orchestrator;
  let server: InteractionGatewayServer;
  let baseUrl: string;
  let apiKey: string;
  let cookie: string;
  let csrf: string;

  async function makeKey(name: string, scopes: TokenScope[]): Promise<string> {
    return (await createApiKeyViaWeb(baseUrl, cookie, csrf, name, scopes)).key;
  }

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "gw-e2e-"));
    stateDir = join(root, "orchestrator-state");
    gatewayStateDir = join(root, "gateway-state");
    socketPath = join(root, "contextd.sock");
    execLog = join(root, "exec.ndjson");

    const distImport = pathToFileURL(SDK_DIST).href;
    const readA = writePlugin(
      root,
      "read-source-a",
      readPluginScript(distImport, { sourceId: "source-a", driverId: "mock-read-a", message: buildMessage("source-a", "E2E hello from source-a") }),
      { id: "mock-read-a", name: "Mock read A", role: "read", capabilities: ["read.conversations.list", "read.messages.list"] },
    );
    const writeA = writePlugin(root, "write-source-a", writePluginScript(distImport, "mock-write-a", execLog), {
      id: "mock-write-a",
      name: "Mock write A",
      role: "write",
      capabilities: ["actions.list", "actions.preview", "actions.execute", "actions.send_message"],
    });
    const configPath = join(root, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          sources: {
            "source-a": {
              read_driver: "mock-read-a",
              write_driver: "mock-write-a",
              write_enabled: true,
              write_policy: { default: "confirm", whitelist_targets: [], rate_limit_per_hour: 100 },
              read_plugin: { manifest: readA.manifest, config: {} },
              write_plugin: { manifest: writeA.manifest, config: {} },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    daemon = spawn(BIN, ["--socket", socketPath, "--state-dir", join(root, "contextd-state"), "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let daemonErr = "";
    daemon.stderr?.on("data", (c: Buffer) => (daemonErr += c.toString()));
    await waitForSocket(socketPath).catch((err) => {
      throw new Error(`${(err as Error).message}; daemon stderr: ${daemonErr}`);
    });
    client = new ContextdClient({ socketPath, requestTimeoutMs: 10_000 });
    await client.connect();
    await waitUntil(async () => {
      const plugins = await client.listPlugins();
      return plugins.items.length === 2 && plugins.items.every((p) => p.running);
    }, "plugins did not start");
    // Trigger the read driver's listMessages so it emits its message.created event.
    await client.listMessages({ source_id: "source-a", conversation_id: "conv-1" });
    await waitUntil(async () => (await client.pullEvents({})).length >= 1, "event not persisted");

    orchestrator = new Orchestrator({
      gateway: client,
      stateDir,
      pollIntervalMs: 40,
      agentPool: { registerBuiltinCli: false },
      curator: { batchWindowMs: 150, maxBatchSize: 50 },
      webhooks: { allowPrivateNetworks: true, baseRetryDelayMs: 10 },
      autoStartScheduler: false,
    });
    await orchestrator.start();

    server = new InteractionGatewayServer({
      contextd: client,
      orchestrator,
      stateDir: gatewayStateDir,
      host: "127.0.0.1",
      port: 0,
      streamPollIntervalMs: 30,
      streamHeartbeatMs: 250,
      webLoginPasscode: TEST_WEB_PASSCODE,
    });
    const addr = await server.start();
    baseUrl = addr.url;

    // Web login requires the configured passcode (no passwordless default).
    const anonymous = await apiFetch(baseUrl, "/api/v1/auth/web/login", { method: "POST", body: {} });
    expect(anonymous.status).toBe(401);
    const login = await webLogin(baseUrl);
    cookie = login.cookie;
    csrf = login.csrf;
    apiKey = await makeKey("e2e-key", ["context:read"]);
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
      await waitForExit(daemon).catch(() => daemon.kill("SIGKILL"));
    }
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

  it("GET /api/v1/conversations returns real data with P95 < 50ms over 30 samples", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const start = performance.now();
      const res = await apiFetch(baseUrl, "/api/v1/conversations", { headers: { Authorization: `Bearer ${apiKey}` } });
      samples.push(performance.now() - start);
      expect(res.status).toBe(200);
      const data = (res.body as { ok: boolean; data: { items: Array<{ urn: string; source_id: string }>; has_more: boolean }; meta: { server_ts_ms: number } }).data;
      expect(data.items.length).toBeGreaterThan(0);
      expect(data.items[0]!.source_id).toBe("source-a");
      expect((res.body as { meta: { server_ts_ms: number } }).meta.server_ts_ms).toBeGreaterThan(0);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95)]!;
    expect(p95, `P95=${p95.toFixed(2)}ms samples=${samples.map((s) => s.toFixed(1)).join(",")}`).toBeLessThan(50);
  });

  it("GET /api/v1/conversations/:urn/messages returns the real messages", async () => {
    const urn = encodeURIComponent("op://source-a/conversation/conv-1");
    const res = await apiFetch(baseUrl, `/api/v1/conversations/${urn}/messages`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    expect(res.status).toBe(200);
    const items = (res.body as { data: { items: Array<{ text: string; urn: string }> } }).data.items;
    expect(items.length).toBeGreaterThan(0);
    expect(items[0]!.text).toContain("E2E hello from source-a");
  });

  it("memories: POST then GET via memory:write/memory:read scopes against the real FTS5 store", async () => {
    const memKey = await makeKey("e2e-mem", ["memory:read", "memory:write"]);
    const item = {
      urn: "op://source-a/item/mem-e2e-1",
      source_id: "source-a",
      kind: "memory",
      title: "E2E memory",
      text: "quantum unicorn appears in e2e memory",
      timestamp_ms: Date.now(),
      actors: [],
    };
    const created = await apiFetch(baseUrl, "/api/v1/memories", {
      method: "POST",
      headers: { Authorization: `Bearer ${memKey}` },
      body: { item },
    });
    expect(created.status).toBe(200);
    expect((created.body as { data: { stored: boolean } }).data.stored).toBe(true);
    const list = await apiFetch(baseUrl, "/api/v1/memories?query=quantum%20unicorn", {
      headers: { Authorization: `Bearer ${memKey}` },
    });
    expect(list.status).toBe(200);
    const items = (list.body as { data: { items: Array<{ urn: string; text: string }> } }).data.items;
    expect(items.some((m) => m.urn === item.urn)).toBe(true);
  });

  it("graph: GET /api/v1/graph returns the curator's topic graph", async () => {
    // Wait for the curator to process the pulled event and build the graph.
    const res = await apiFetch(baseUrl, "/api/v1/graph", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(res.status).toBe(200);
    const data = (res.body as { data: { nodes: Array<{ kind: string; label: string }>; edges: Array<{ source: string; target: string }> } }).data;
    expect(Array.isArray(data.nodes)).toBe(true);
    expect(Array.isArray(data.edges)).toBe(true);
  });

  it("actions/request -> approvals list -> GET approval -> approve executes through the real L4 ledger", async () => {
    const proposeKey = await makeKey("e2e-propose", ["action:propose", "context:read"]);
    const approveKey = await makeKey("e2e-approve", ["action:approve", "context:read"]);

    // Propose.
    const proposeRes = await apiFetch(baseUrl, "/api/v1/actions/request", {
      method: "POST",
      headers: { Authorization: `Bearer ${proposeKey}` },
      body: {
        source_id: "source-a",
        action: "send_message",
        args: { conversation_urn: "op://source-a/conversation/conv-1", text: "E2E approval message" },
        idempotency_key: "e2e-idem-1",
      },
    });
    expect(proposeRes.status).toBe(200);
    const proposed = (proposeRes.body as { data: { outcome: string; approval_id: string; state: string } }).data;
    expect(proposed.outcome).toBe("approval_required");
    expect(proposed.approval_id).toMatch(/^appr_|^[A-Za-z0-9_-]+$/);
    expect(proposed.state).toBe("pending_approval");

    // List approvals — the same approval is visible.
    const list = await apiFetch(baseUrl, "/api/v1/approvals?state=pending_approval", {
      headers: { Authorization: `Bearer ${proposeKey}` },
    });
    expect(list.status).toBe(200);
    const approvals = (list.body as { data: { items: Array<{ id: string }> } }).data.items;
    expect(approvals.some((a) => a.id === proposed.approval_id)).toBe(true);

    // GET the approval record.
    const get = await apiFetch(baseUrl, `/api/v1/approvals/${proposed.approval_id}`, {
      headers: { Authorization: `Bearer ${proposeKey}` },
    });
    expect(get.status).toBe(200);
    expect((get.body as { data: { id: string } }).data.id).toBe(proposed.approval_id);

    // The propose key CANNOT approve (403) — mode-scope enforcement against real L4.
    const forbiddenApprove = await apiFetch(baseUrl, `/api/v1/approvals/${proposed.approval_id}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${proposeKey}` },
      body: {},
    });
    expect(forbiddenApprove.status).toBe(403);

    // Nothing executed yet.
    expect(existsSync(execLog)).toBe(false);

    // Approve with an action:approve key -> the L4 ledger executes the write driver.
    const approveRes = await apiFetch(baseUrl, `/api/v1/approvals/${proposed.approval_id}/approve`, {
      method: "POST",
      headers: { Authorization: `Bearer ${approveKey}` },
      body: {},
    });
    expect(approveRes.status).toBe(200);
    const approved = (approveRes.body as { data: { outcome: string; approval_id: string } }).data;
    expect(approved.outcome).toBe("accepted");
    expect(approved.approval_id).toBe(proposed.approval_id);

    // The write driver was invoked exactly once with the same idempotency key.
    await waitUntil(() => existsSync(execLog), "exec log not written");
    const lines = readFileSync(execLog, "utf8").trim().split("\n").filter(Boolean);
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0]!).idempotency_key).toBe("e2e-idem-1");

    // The approval transitioned to verified (or awaiting_receipt) in L4.
    const after = await apiFetch(baseUrl, `/api/v1/approvals/${proposed.approval_id}`, {
      headers: { Authorization: `Bearer ${approveKey}` },
    });
    expect(["verified", "awaiting_receipt"]).toContain((after.body as { data: { state: string } }).data.state);
  });

  it("scheduler: create/list/trigger/delete decision via API with the real persisted scheduler", async () => {
    const policyKey = await makeKey("e2e-policy", ["action:policy", "context:read"]);
    // NOTE: orchestrator autoStartScheduler=false; CRUD still works via API.
    const jobId = `e2e-job-${Date.now()}`;
    const create = await apiFetch(baseUrl, "/api/v1/scheduler/jobs", {
      method: "POST",
      headers: { Authorization: `Bearer ${policyKey}` },
      body: { id: jobId, name: "E2E job", schedule: { intervalMs: 3_600_000 }, action: "curator_flush", enabled: false },
    });
    expect(create.status).toBe(201);
    expect((create.body as { data: { id: string } }).data.id).toBe(jobId);

    const list = await apiFetch(baseUrl, "/api/v1/scheduler/jobs", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(list.status).toBe(200);
    expect((list.body as { data: { items: Array<{ id: string }> } }).data.items.some((j) => j.id === jobId)).toBe(true);

    const trigger = await apiFetch(baseUrl, `/api/v1/scheduler/jobs/${jobId}/trigger`, {
      method: "POST",
      headers: { Authorization: `Bearer ${policyKey}` },
      body: {},
    });
    expect(trigger.status).toBe(200);
    expect((trigger.body as { data: { jobId: string; status: string } }).data.jobId).toBe(jobId);
    expect(["ok", "error", "skipped"]).toContain((trigger.body as { data: { status: string } }).data.status);

    const del = await apiFetch(baseUrl, `/api/v1/scheduler/jobs/${jobId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${policyKey}` },
    });
    expect(del.status).toBe(200);
  });

  it("webhooks: create never returns the plaintext secret; GET redacts; delete works", async () => {
    const policyKey = await makeKey("e2e-webhook-policy", ["action:policy", "context:read"]);
    const created = await apiFetch(baseUrl, "/api/v1/webhooks", {
      method: "POST",
      headers: { Authorization: `Bearer ${policyKey}` },
      body: { url: "http://127.0.0.1:9/hook", eventTypes: ["analysis.digest.created"], secret: "whsec_e2e_supersecret_value" },
    });
    expect(created.status).toBe(201);
    expect(created.text).not.toContain("whsec_e2e_supersecret_value");
    expect(created.text).not.toContain("secret");
    const sub = (created.body as { data: { id: string } }).data;

    const list = await apiFetch(baseUrl, "/api/v1/webhooks", { headers: { Authorization: `Bearer ${policyKey}` } });
    expect(list.status).toBe(200);
    expect(list.text).not.toContain("whsec_e2e_supersecret_value");
    expect((list.body as { data: { items: Array<{ id: string; secret?: unknown }> } }).data.items.some((w) => w.id === sub.id && w.secret === undefined)).toBe(true);

    // A context:read key cannot list webhooks (403).
    const forbidden = await apiFetch(baseUrl, "/api/v1/webhooks", { headers: { Authorization: `Bearer ${apiKey}` } });
    expect(forbidden.status).toBe(403);

    const del = await apiFetch(baseUrl, `/api/v1/webhooks/${sub.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${policyKey}` },
    });
    expect(del.status).toBe(200);
  });

  it("webhooks: GET /api/v1/webhooks/deliveries is reachable (not shadowed by /webhooks/:id) and returns 200 with the deliveries list", async () => {
    const policyKey = await makeKey("e2e-deliveries", ["action:policy", "context:read"]);
    const res = await apiFetch(baseUrl, "/api/v1/webhooks/deliveries", { headers: { Authorization: `Bearer ${policyKey}` } });
    expect(res.status).toBe(200);
    const body = res.body as { ok: boolean; data: { items: unknown[] } };
    expect(body.ok).toBe(true);
    expect(Array.isArray(body.data.items)).toBe(true);
    // With a subscription_id filter it is still the deliveries endpoint (empty list, not 404).
    const filtered = await apiFetch(baseUrl, "/api/v1/webhooks/deliveries?subscription_id=sub_nope", {
      headers: { Authorization: `Bearer ${policyKey}` },
    });
    expect(filtered.status).toBe(200);
    expect((filtered.body as { data: { items: unknown[] } }).data.items).toEqual([]);
    // Sanity: /webhooks/:id is still reachable for a real (unknown) id -> 404 webhook not found.
    const byId = await apiFetch(baseUrl, "/api/v1/webhooks/wh_missing", { headers: { Authorization: `Bearer ${policyKey}` } });
    expect(byId.status).toBe(404);
    expect((byId.body as { error: { message: string } }).error.message).toContain("webhook not found");
  });

  it("SSE /api/v1/stream streams a live context event end-to-end and replays from after_seq", async () => {
    const sse = await openSse(server.address().port, "/api/v1/stream?topics=context", { Authorization: `Bearer ${apiKey}` });
    expect(sse.status).toBe(200);
    // Trigger another message.created through the real read driver.
    await client.listMessages({ source_id: "source-a", conversation_id: "conv-1" });
    await sse.waitFor((frames) => frames.some((f) => f.type === "event" && f.topic === "context"), 10_000);
    const event = sse.frames.find((f) => f.type === "event" && f.topic === "context")!;
    expect(typeof event.seq).toBe("number");
    expect(typeof event.frame_id).toBe("string");
    const lastSeq = event.seq as number;
    await sse.close();
    await waitUntil(() => server.activeStreamCount() === 0, "sse closed");

    // Replay from just before the last event we saw: the same event is delivered again.
    const sse2 = await openSse(server.address().port, `/api/v1/stream?topics=context&after_seq=${lastSeq - 1}`, {
      Authorization: `Bearer ${apiKey}`,
    });
    await sse2.waitFor((frames) => frames.some((f) => f.type === "event" && f.seq === lastSeq), 5_000);
    const replayed = sse2.frames.filter((f) => f.type === "event" && f.seq === lastSeq);
    expect(replayed.length).toBe(1);
    await sse2.close();
    await waitUntil(() => server.activeStreamCount() === 0, "sse2 closed");

    // With the latest seq the backlog is fully drained: no events replayed.
    const sse3 = await openSse(server.address().port, `/api/v1/stream?topics=context&after_seq=${lastSeq}`, {
      Authorization: `Bearer ${apiKey}`,
    });
    await sleep(120);
    expect(sse3.frames.filter((f) => f.type === "event" && (f.seq as number) <= lastSeq)).toEqual([]);
    await sse3.close();
    await waitUntil(() => server.activeStreamCount() === 0, "sse3 closed");
  });
});

