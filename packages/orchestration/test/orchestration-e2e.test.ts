/**
 * Real `op-contextd` integration E2E for L3 orchestration.
 *
 * Spawns the compiled `op-contextd` binary with two completely distinct mock
 * stdio sources:
 *   - `source-a`: read + write (write policy `confirm` -> proposals become
 *     `pending_approval`, never executed without user approval);
 *   - `wechat`: read-only (write disabled / policy `deny` -> proposals are
 *     denied by L4's policy gate).
 *
 * Verifies the full pipeline through the real gateway:
 *   mock drivers event.emit -> Orchestrator/EventPump pulls by `after_seq`
 *   -> Curator upserts summaries into the real FTS5 memory store
 *      (`memory.query` finds them) and builds a unified cross-source graph
 *   -> Auto-Reply triggers on both sources (pending_approval / denied)
 *   -> a signed HMAC webhook is delivered to a real local HTTP server
 *   -> restarting the Orchestrator from the same stateDir resumes from
 *      `last_seq` and does NOT reprocess old events.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ContextdClient } from "@one-persona/plugin-sdk";

import { Orchestrator, type AutoReplyRule } from "../src/index.js";
import { waitFor } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
/** packages/orchestration/test -> repo root */
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");

const SCENARIO_ID = "curator-e2e-batch";
const WEBHOOK_SECRET = "whsec_e2e_secret_value";
const SHARED_TOPIC = "zeta";

function ensureBinaries(): void {
  const cargoHome = resolve(REPO_ROOT, ".cargo-home");
  const env = { ...process.env, ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}) };
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], { cwd: REPO_ROOT, stdio: "pipe" });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], { cwd: REPO_ROOT, stdio: "pipe", env });
  }
}

/** Mock stdio read driver: emits one message.created event then offers read.* handlers. */
function readPluginScript(
  distImport: string,
  runtime: { sourceId: string; eventId: string; message: Record<string, unknown>; driverId: string },
): string {
  return `
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const sourceId = ${JSON.stringify(runtime.sourceId)};
const eventId = ${JSON.stringify(runtime.eventId)};
const message = ${JSON.stringify(runtime.message)};
const conversations = [{
  urn: "op://" + sourceId + "/conversation/conv-1",
  source_id: sourceId,
  native_id: "conv-1",
  title: "Conversation for " + sourceId,
  kind: "group",
  updated_at_ms: 1735000000000,
  unread_count: 1,
  muted: false,
  pinned: false,
  capabilities: { can_read: true, can_write: false, write_mode: "none" },
}];
let emitted = false;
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
      if (!emitted) {
        emitted = true;
        server.emitEvent({
          seq: 0,
          event_id: eventId,
          source_id: sourceId,
          driver_id: ${JSON.stringify(runtime.driverId)},
          type: "message.created",
          timestamp_ms: message.timestamp_ms,
          payload: message,
        });
      }
      return { items: [message], next_cursor: null, has_more: false };
    },
  },
});
server.closed.then(() => process.exit(0));
`;
}

/** Mock stdio write driver: supports send_message / reply_message. */
function writePluginScript(distImport: string, driverId: string, execLog: string): string {
  return `
import { appendFileSync } from "node:fs";
import { runStdioPlugin } from ${JSON.stringify(distImport)};
const execLog = ${JSON.stringify(execLog)};
const actions = [
  {
    name: "send_message",
    description: "Send a message",
    transport: "http",
    risk_level: "low",
    args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, text: { type: "string" } } },
  },
  {
    name: "reply_message",
    description: "Reply to a message",
    transport: "http",
    risk_level: "low",
    args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, text: { type: "string" } } },
  },
];
const server = runStdioPlugin({
  manifest: {
    protocol_version: "1.0",
    id: ${JSON.stringify(driverId)},
    name: "Mock write",
    version: "0.1.0",
    role: "write",
    runtime: { kind: "stdio", command: ["node", "unused"] },
    capabilities: ["actions.list", "actions.preview", "actions.execute", "actions.send_message", "actions.reply_message"],
    config_schema: { type: "object", properties: {} },
    permissions: [],
    risk_level: "low",
  },
  handlers: {
    listActions: () => actions,
    previewAction: (name, args) => ({
      action: name,
      summary: "Propose '" + String(args.text ?? "") + "'",
      warnings: [],
    }),
    executeAction: ({ name, idempotency_key }) => {
      appendFileSync(execLog, JSON.stringify({ name, idempotency_key }) + "\\n");
      return { outcome: "accepted", driver_ref: "e2e-ref-" + Date.now() };
    },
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

/** Write the plugin runtime script + its validated manifest file. */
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

async function startWebhookReceiver(port: number): Promise<{ server: Server; requests: Array<{ headers: IncomingMessage["headers"]; rawBody: string }> }> {
  const requests: Array<{ headers: IncomingMessage["headers"]; rawBody: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ headers: req.headers, rawBody: Buffer.concat(chunks).toString("utf8") });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", () => resolveListen()));
  return { server, requests };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

describe("Orchestrator + real op-contextd E2E (two distinct sources)", () => {
  let root: string;
  let stateDir: string;
  let socketPath: string;
  let execLog: string;
  let daemon: ChildProcess;
  let client: ContextdClient;

  const autoReplyRules: AutoReplyRule[] = [
    {
      id: "agent-cmd",
      commandPrefixes: ["/agent"],
      reply: { mode: "template", template: "AUTO-REPLY:{{prompt}}" },
    },
  ];

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "orch-e2e-"));
    stateDir = join(root, "orchestrator-state");
    socketPath = join(root, "contextd.sock");
    execLog = join(root, "exec.ndjson");

    const distImport = pathToFileURL(SDK_DIST).href;
    const messageA = buildMessage("source-a", `/agent Discuss the ${SHARED_TOPIC} roadmap launch plan`);
    const messageW = buildMessage("wechat", `/agent Agree with ${SHARED_TOPIC} roadmap, follow up on the doc`);

    const readA = writePlugin(
      root,
      "read-source-a",
      readPluginScript(distImport, {
        sourceId: "source-a",
        eventId: "source-a:message.created:m-source-a-1",
        message: messageA,
        driverId: "mock-read-a",
      }),
      { id: "mock-read-a", name: "Mock read A", role: "read", capabilities: ["read.conversations.list", "read.messages.list"] },
    );
    const readW = writePlugin(
      root,
      "read-wechat",
      readPluginScript(distImport, {
        sourceId: "wechat",
        eventId: "wechat:message.created:m-wechat-1",
        message: messageW,
        driverId: "mock-read-w",
      }),
      { id: "mock-read-w", name: "Mock read wechat", role: "read", capabilities: ["read.conversations.list", "read.messages.list"] },
    );
    const writeA = writePlugin(root, "write-source-a", writePluginScript(distImport, "mock-write-a", execLog), {
      id: "mock-write-a",
      name: "Mock write A",
      role: "write",
      capabilities: ["actions.list", "actions.preview", "actions.execute", "actions.send_message", "actions.reply_message"],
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
            wechat: {
              read_driver: "mock-read-w",
              // No write driver / write disabled -> policy gate denies.
              write_enabled: false,
              write_policy: { default: "deny", whitelist_targets: [], rate_limit_per_hour: 100 },
              read_plugin: { manifest: readW.manifest, config: {} },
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
    daemon.once("exit", (code) => {
      if (code !== 0 && code !== null) console.error(`op-contextd exited early (${code}): ${daemonErr}`);
    });
    try {
      await waitForSocket(socketPath);
    } catch (err) {
      throw new Error(`${(err as Error).message}; daemon stderr: ${daemonErr}; config=${readFileSync(configPath, "utf8")}`);
    }
    client = new ContextdClient({ socketPath, requestTimeoutMs: 10_000 });
    await client.connect();
    const start = Date.now();
    for (;;) {
      const plugins = await client.listPlugins();
      if (plugins.items.length === 3 && plugins.items.every((p) => p.running)) break;
      if (Date.now() - start > 15_000) throw new Error("plugins did not start in time");
      await new Promise((r) => setTimeout(r, 100));
    }
    // Trigger the read drivers' listMessages handlers so each emits its message.created event.
    await client.listMessages({ source_id: "source-a", conversation_id: "conv-1" });
    await client.listMessages({ source_id: "wechat", conversation_id: "conv-1" });
    // Wait for both events to land in the gateway event store.
    const evStart = Date.now();
    for (;;) {
      const events = await client.pullEvents({});
      const hasA = events.some((e) => e.event_id === "source-a:message.created:m-source-a-1");
      const hasW = events.some((e) => e.event_id === "wechat:message.created:m-wechat-1");
      if (hasA && hasW) break;
      if (Date.now() - evStart > 10_000) throw new Error(`events not persisted: ${JSON.stringify(events.map((e) => e.event_id))}`);
      await new Promise((r) => setTimeout(r, 50));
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

  it("full pipeline: EventPump -> Curator (FTS5 memory + cross-source graph) -> Auto-Reply (proposal / denied) -> signed webhook -> restart resumes from last_seq", async () => {
    const port = await freePort();
    const receiver = await startWebhookReceiver(port);
    const webhookUrl = `http://127.0.0.1:${port}/hook`;

    // Orchestrator wired to the REAL ContextdClient (structural ContextGatewayClient).
    const orchestrator = new Orchestrator({
      gateway: client,
      stateDir,
      pollIntervalMs: 40,
      // Hermetic: never auto-register built-in CLI adapters (a real host
      // `codex`/`claude` binary on $PATH must never be spawned by tests).
      agentPool: { registerBuiltinCli: false },
      curator: { batchWindowMs: 150, maxBatchSize: 50 },
      webhooks: { allowPrivateNetworks: true, baseRetryDelayMs: 10 },
      autoReply: { rules: autoReplyRules },
      autoStartScheduler: false,
    });
    orchestrator.webhooks.addSubscription({
      id: "e2e-hook",
      url: webhookUrl,
      secret: WEBHOOK_SECRET,
      eventTypes: ["analysis.digest.created"],
    });
    await orchestrator.start();
    try {
      // 1. EventPump pulls both sources; curator buffers then flushes on the quiet window.
      await waitFor(() => orchestrator.curator.pendingCount() === 0 && orchestrator.eventPump.getLastSeq() >= 2, 10_000);
      const summary = await orchestrator.flushCurator().catch(() => null);
      // Curator's quiet-window flush may already have drained the buffer before our manual flush.
      // Wait for the digest event to be emitted and memory + graph populated.
      await waitFor(
        () => orchestrator.curator.getGraph().nodes.some((n) => n.kind === "topic" && n.label === SHARED_TOPIC),
        10_000,
      );
      const graph = orchestrator.curator.getGraph();
      const topicNode = graph.nodes.find((n) => n.kind === "topic" && n.label === SHARED_TOPIC)!;
      expect(topicNode, "shared topic node in graph").toBeDefined();
      expect(topicNode.sourceIds.sort()).toEqual(["source-a", "wechat"]); // cross-source!

      // 2. Curator upserted digests into the real FTS5 memory store; memory.query finds them.
      const memStart = Date.now();
      let memoryItems: Array<{ urn: string; text: string; tags?: string[] }> = [];
      for (;;) {
        const page = await client.queryMemory({ query: SHARED_TOPIC, limit: 20 });
        memoryItems = page.items as unknown as Array<{ urn: string; text: string; tags?: string[] }>;
        if (memoryItems.length > 0) break;
        if (Date.now() - memStart > 10_000) throw new Error("memory.query found no curator digests");
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(memoryItems.some((m) => m.tags?.includes("curator"))).toBe(true);
      const summaryItem = memoryItems.find((m) => (m.tags ?? []).includes("kind:summary"));
      expect(summaryItem).toBeDefined();
      expect(summaryItem!.text).toContain("Sender source-a");

      // 3. Auto-Reply proposals: source-a -> pending_approval (confirm), wechat -> denied.
      const proposals = orchestrator.autoReply.listProposals();
      const propA = proposals.find((p) => p.sourceId === "source-a")!;
      const propW = proposals.find((p) => p.sourceId === "wechat")!;
      expect(propA).toBeDefined();
      expect(propW).toBeDefined();
      expect(propA.outcome).toBe("approval_required");
      expect(propA.state).toBe("pending_approval");
      expect(propA.requestedBy).toBe("auto-reply:agent-cmd");
      expect(propA.idempotencyKey).toMatch(/^auto-reply:agent-cmd:[0-9a-f]{32}$/);
      expect(propW.outcome).toBe("denied");
      expect(propW.errorCode).toBe("write_unavailable");

      // Nothing has actually executed: no approval was ever granted and the
      // write driver's exec log stays empty.
      const execEarly = existsSync(execLog) ? readFileSync(execLog, "utf8").trim() : "";
      expect(execEarly).toBe("");
      // L4 has exactly one pending approval, and it is the source-a proposal.
      const pending = await client.listApprovals({ state: "pending_approval" });
      expect(pending.items.length).toBe(1);
      expect(pending.items[0]!.source_id).toBe("source-a");
      expect(pending.items[0]!.idempotency_key).toBe(propA.idempotencyKey);
      expect(pending.items[0]!.requested_by).toBe("auto-reply:agent-cmd");

      // 4. Replaying the same proposal through the gateway is idempotent (no duplicate approval).
      const replay = await client.requestAction({
        source_id: "source-a",
        action: "reply_message",
        args: { conversation_urn: "op://source-a/conversation/conv-1", text: "replay" },
        idempotency_key: propA.idempotencyKey,
        requested_by: "auto-reply:agent-cmd",
      });
      expect(replay.approval_id).toBe(pending.items[0]!.id);
      const pendingAfterReplay = await client.listApprovals({ state: "pending_approval" });
      expect(pendingAfterReplay.items.length).toBe(1);

      // 5. Signed HMAC webhook delivery reaches the local HTTP server.
      const evStart = Date.now();
      while (receiver.requests.length === 0) {
        if (Date.now() - evStart > 10_000) throw new Error("no webhook delivered");
        await new Promise((r) => setTimeout(r, 50));
      }
      const received = receiver.requests[0]!;
      const signature = received.headers["x-onepersona-signature-256"] as string;
      const timestamp = received.headers["x-onepersona-timestamp"] as string;
      expect(received.headers["x-onepersona-event-id"]).toMatch(/^analysis\.digest\.created:/);
      expect(received.headers["x-onepersona-delivery-id"]).toMatch(/^dlv_/);
      const expected = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(`${timestamp}.${received.rawBody}`).digest("hex")}`;
      expect(signature).toBe(expected);
      const body = JSON.parse(received.rawBody);
      expect(body.event).toBe("analysis.digest.created");
      expect(body.data.sourceIds.sort()).toEqual(["source-a", "wechat"]);

      // 6. Cursor persisted: cursor.json holds last_seq and the seen event ids.
      const cursorFile = JSON.parse(readFileSync(join(stateDir, "cursor.json"), "utf8"));
      expect(cursorFile.lastSeq).toBeGreaterThanOrEqual(2);
      expect(cursorFile.seenEventIds).toEqual(
        expect.arrayContaining(["source-a:message.created:m-source-a-1", "wechat:message.created:m-wechat-1"]),
      );

      // Stop the first orchestrator cleanly.
      await orchestrator.stop();

      // 7. Restart a fresh Orchestrator from the SAME stateDir: it resumes
      //    from last_seq and does NOT reprocess old events.
      const restarted = new Orchestrator({
        gateway: client,
        stateDir,
        pollIntervalMs: 40,
        // Hermetic: never auto-register built-in CLI adapters (a real host
        // `codex`/`claude` binary on $PATH must never be spawned by tests).
        agentPool: { registerBuiltinCli: false },
        curator: { batchWindowMs: 150, maxBatchSize: 50 },
        webhooks: { allowPrivateNetworks: true, baseRetryDelayMs: 10 },
        autoReply: { rules: autoReplyRules },
        autoStartScheduler: false,
      });
      // The restarted Orchestrator reloads the persisted webhook subscription
      // and delivery log from stateDir.
      const deliveriesBefore = restarted.webhooks.listDeliveries().length;
      const proposalsBefore = restarted.autoReply.listProposals().length;
      expect(deliveriesBefore).toBe(1);
      expect(proposalsBefore).toBeGreaterThanOrEqual(2);
      await restarted.start();
      try {
        await restarted.pollOnce();
        await new Promise((r) => setTimeout(r, 200));
        // No new proposals or deliveries are created by the restart: the
        // persisted cursor means old events are never reprocessed.
        expect(restarted.autoReply.listProposals().length).toBe(proposalsBefore);
        expect(restarted.curator.pendingCount()).toBe(0);
        expect(restarted.webhooks.listDeliveries().length).toBe(deliveriesBefore);
        expect(receiver.requests.length).toBe(1);
        expect(restarted.eventPump.getLastSeq()).toBe(cursorFile.lastSeq);
        expect(await restarted.flushCurator()).toBeNull();
        // Graph reloaded from stateDir/graph.json.
        expect(restarted.curator.getGraph().nodes.some((n) => n.kind === "topic" && n.label === SHARED_TOPIC)).toBe(true);
        // L4 still has exactly one pending approval (no duplicate from restart).
        const pendingRestart = await client.listApprovals({ state: "pending_approval" });
        expect(pendingRestart.items.length).toBe(1);
      } finally {
        await restarted.stop();
      }
      // summary from the first flush is either computed or the quiet-window
      // flush already drained it; both are successful paths.
      expect(summary === null || summary.messageCount === 2).toBe(true);
    } finally {
      await receiver.server.close();
    }
  }, 60_000);
});
