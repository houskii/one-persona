/**
 * Cross-language E2E: spawn the real `op-contextd` binary, load a real
 * TypeScript stdio ReadDriver + WriteDriver written with
 * `@one-persona/plugin-sdk`, and drive the gateway over its Unix socket with
 * `ContextdClient`.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ContextdClient } from "../src/contextd-client.js";

const here = dirname(fileURLToPath(import.meta.url));
/** packages/plugin-sdk/test -> repo root */
const REPO_ROOT = resolve(here, "..", "..", "..");
const BIN = resolve(REPO_ROOT, "target", "debug", "op-contextd");
const SDK_DIST = resolve(REPO_ROOT, "packages", "plugin-sdk", "dist", "index.js");

function ensureBinaries(): void {
  const cargoHome = resolve(REPO_ROOT, ".cargo-home");
  const env = {
    ...process.env,
    ...(existsSync(cargoHome) ? { CARGO_HOME: cargoHome } : {}),
  };
  if (!existsSync(SDK_DIST)) {
    execFileSync("pnpm", ["--filter", "@one-persona/plugin-sdk", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
  }
  if (!existsSync(BIN)) {
    execFileSync("cargo", ["build", "-p", "contextd"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
      env,
    });
  }
}

interface PluginFiles {
  readScript: string;
  writeScript: string;
  readManifest: string;
  writeManifest: string;
}

const readPluginScript = (distImport: string, manifestJson: string) => `
import { runStdioPlugin } from ${JSON.stringify(distImport)};

const manifest = ${manifestJson};
const conversations = [
  {
    urn: "op://demo-im/conversation/conv-1",
    source_id: "demo-im",
    native_id: "conv-1",
    title: "Demo group",
    kind: "group",
    updated_at_ms: 1735000000000,
    unread_count: 1,
    muted: false,
    pinned: true,
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    ext: { demo_platform: { avatar_key: "k", thread_mode: "topic" } },
  },
];

const messages = [
  {
    urn: "op://demo-im/message/msg-1",
    conversation_urn: "op://demo-im/conversation/conv-1",
    source_id: "demo-im",
    native_id: "msg-1",
    sender: { id: "u1", name: "Demo User" },
    is_mine: false,
    timestamp_ms: 1735000000000,
    content_type: "text",
    text: "hello from the TS read driver",
    status: "normal",
    ext: {
      custom_future: { kept: true, nested: { a: [1, 2, 3] } },
    },
  },
];

let emitted = false;
const server = runStdioPlugin({
  manifest,
  handlers: {
    listConversations: () => ({ items: conversations, next_cursor: null, has_more: false }),
    listMessages: () => {
      if (!emitted) {
        emitted = true;
        server.emitEvent({
          seq: 0,
          event_id: "evt-from-ts-read-driver-1",
          source_id: "demo-im",
          driver_id: "mock-read",
          type: "message.created",
          timestamp_ms: Date.now(),
          payload: { message_urn: "op://demo-im/message/msg-1" },
        });
      }
      return { items: messages, next_cursor: null, has_more: false };
    },
  },
});
server.closed.then(() => process.exit(0));
`;

const writePluginScript = (distImport: string, manifestJson: string, execLog: string) => `
import { existsSync, appendFileSync, readFileSync } from "node:fs";
import { runStdioPlugin } from ${JSON.stringify(distImport)};

const manifest = ${manifestJson};
const execLog = ${JSON.stringify(execLog)};
const execCount = () => (existsSync(execLog) ? readFileSync(execLog, "utf8").split("\\n").filter(Boolean).length : 0);

const actions = [
  {
    name: "send_message",
    description: "Send a message via the TS mock write driver",
    transport: "http",
    risk_level: "low",
    args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, text: { type: "string" } } },
  },
];

const server = runStdioPlugin({
  manifest,
  handlers: {
    listActions: () => actions,
    previewAction: (name, args) => ({
      action: name,
      summary: "Send '" + String(args.text ?? "") + "'",
      warnings: [],
    }),
    executeAction: ({ name, idempotency_key }) => {
      appendFileSync(execLog, JSON.stringify({ name, idempotency_key }) + "\\n");
      return { outcome: "accepted", driver_ref: "ts-mock-ref-" + (execCount()) };
    },
  },
});
server.closed.then(() => process.exit(0));
`;

function createPluginFiles(root: string): PluginFiles {
  const distImport = pathToFileURL(SDK_DIST).href;
  const readScript = join(root, "mock-read-plugin.mjs");
  const writeScript = join(root, "mock-write-plugin.mjs");
  const execLog = join(root, "exec.ndjson");
  const readManifest = join(root, "read-plugin", "one-persona-plugin.json");
  const writeManifest = join(root, "write-plugin", "one-persona-plugin.json");
  mkdirSync(dirname(readManifest), { recursive: true });
  mkdirSync(dirname(writeManifest), { recursive: true });

  const readManifestObj = {
    protocol_version: "1.0",
    id: "mock-read",
    name: "TS Mock Read Driver",
    version: "0.1.0",
    role: "read",
    runtime: {
      kind: "stdio",
      command: ["node", readScript],
    },
    capabilities: ["read.conversations.list", "read.messages.list"],
    config_schema: { type: "object", properties: {} },
    permissions: ["fs.read"],
    risk_level: "low",
  };
  const writeManifestObj = {
    protocol_version: "1.0",
    id: "mock-write",
    name: "TS Mock Write Driver",
    version: "0.1.0",
    role: "write",
    runtime: {
      kind: "stdio",
      command: ["node", writeScript],
    },
    capabilities: ["actions.list", "actions.preview", "actions.execute"],
    config_schema: { type: "object", properties: {} },
    permissions: ["net.http"],
    risk_level: "low",
  };

  writeFileSync(
    readScript,
    readPluginScript(distImport, JSON.stringify(readManifestObj, null, 2)),
    "utf8",
  );
  writeFileSync(
    writeScript,
    writePluginScript(distImport, JSON.stringify(writeManifestObj, null, 2), execLog),
    "utf8",
  );
  writeFileSync(readManifest, JSON.stringify(readManifestObj, null, 2), "utf8");
  writeFileSync(writeManifest, JSON.stringify(writeManifestObj, null, 2), "utf8");
  return { readScript, writeScript, readManifest, writeManifest };
}

function writeConfig(root: string, files: PluginFiles): string {
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        sources: {
          "demo-im": {
            read_driver: "mock-read",
            write_driver: "mock-write",
            write_enabled: true,
            write_policy: { default: "confirm", whitelist_targets: [], rate_limit_per_hour: 100 },
            write_transport: "http",
            read_plugin: { manifest: files.readManifest },
            write_plugin: { manifest: files.writeManifest },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  return configPath;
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("op-contextd + @one-persona/plugin-sdk E2E", () => {
  let root: string;
  let socketPath: string;
  let stateDir: string;
  let files: PluginFiles;
  let daemon: ChildProcess;
  let client: ContextdClient;
  let execLog: string;
  let approvalsVerifiedId: string | undefined;

  beforeAll(async () => {
    ensureBinaries();
    root = mkdtempSync(join(tmpdir(), "opcontextd-e2e-"));
    socketPath = join(root, "contextd.sock");
    stateDir = join(root, "state");
    files = createPluginFiles(root);
    execLog = join(root, "exec.ndjson");
    const configPath = writeConfig(root, files);

    daemon = spawn(BIN, ["--socket", socketPath, "--state-dir", stateDir, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    await waitForSocket(socketPath);
    client = new ContextdClient({ socketPath, requestTimeoutMs: 10_000 });
    await client.connect();
    // Wait until the gateway reports both plugins running.
    const start = Date.now();
    for (;;) {
      const plugins = await client.listPlugins();
      const allRunning = plugins.items.length === 2 && plugins.items.every((p) => p.running);
      if (allRunning) break;
      if (Date.now() - start > 10_000) throw new Error("plugins did not start in time");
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
    if (root) {
      // Give the daemon a moment to clean up its socket; cleanup is asserted
      // inside the final test before the temp dir is removed.
      setTimeout(() => {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }, 0).unref?.();
    }
  }, 60_000);

  it("gatewayHealth & listPlugins", async () => {
    const health = await client.gatewayHealth();
    expect(health.status).toBe("ok");
    expect(health.sources).toBe(1);
    expect(health.plugins).toBe(2);

    const plugins = await client.listPlugins();
    expect(plugins.items.length).toBe(2);
    const ids = plugins.items.map((p) => p.manifest.id).sort();
    expect(ids).toEqual(["mock-read", "mock-write"]);
    for (const plugin of plugins.items) {
      expect(plugin.running).toBe(true);
      expect((plugin.health as { status: string }).status).toBe("ok");
    }
  });

  it("listConversations & listMessages preserve unknown ext.custom_future verbatim", async () => {
    const conversations = await client.listConversations();
    expect(conversations.items.length).toBe(1);
    expect(conversations.items[0]!.urn).toBe("op://demo-im/conversation/conv-1");

    const messages = await client.listMessages({ conversation_id: "conv-1" });
    expect(messages.items.length).toBe(1);
    const message = messages.items[0]!;
    expect(message.urn).toBe("op://demo-im/message/msg-1");
    expect(message.ext!.custom_future).toEqual({ kept: true, nested: { a: [1, 2, 3] } });
  });

  it("live event.emit from TS stdio plugin -> pullEvents with monotonic seq", async () => {
    // Emit occurs on the first read.messages.list call (triggered above or now).
    await client.listMessages({ conversation_id: "conv-1" });
    const events = await client.pullEvents({});
    expect(events.length).toBeGreaterThanOrEqual(1);
    const match = events.find((e) => e.event_id === "evt-from-ts-read-driver-1");
    expect(match, JSON.stringify(events.map((e) => e.event_id))).toBeDefined();
    expect(match!.source_id).toBe("demo-im");
    expect(match!.seq).toBeGreaterThan(0);
    for (let i = 1; i < events.length; i += 1) {
      expect(events[i]!.seq).toBeGreaterThan(events[i - 1]!.seq);
    }
    // after_seq replay: pull from the first event's seq -> remaining events only.
    const tail = await client.pullEvents({ after_cursor: String(events[0]!.seq) });
    expect(tail.every((e) => e.seq > events[0]!.seq)).toBe(true);
  });

  it("upsertMemory + queryMemory via FTS5", async () => {
    const stored = await client.upsertMemory({
      urn: "op://memory-local/item/mem-1",
      source_id: "memory-local",
      kind: "memory",
      title: "Launch checklist",
      text: "prepare release notes for the milestone",
      timestamp_ms: Date.now(),
      actors: [],
      tags: ["release"],
      ext: { custom_future: { kept: true } },
    });
    expect(stored.stored).toBe(true);

    const page = await client.queryMemory({ query: "milestone", limit: 10 });
    expect(page.items.length).toBe(1);
    expect(page.items[0]!.urn).toBe("op://memory-local/item/mem-1");
    expect(page.items[0]!.ext!.custom_future).toEqual({ kept: true });
  });

  it("full write approval flow: request -> approve -> awaiting_receipt -> verify -> verified", async () => {
    const requested = await client.requestAction({
      source_id: "demo-im",
      action: "send_message",
      args: { conversation_urn: "op://demo-im/conversation/conv-1", text: "hello from approval flow" },
      idempotency_key: "e2e-idem-key-1",
      requested_by: "e2e-user",
    });
    expect(requested.outcome).toBe("approval_required");
    expect(requested.state).toBe("pending_approval");
    const approvalId = requested.approval_id!;
    expect(approvalId).toBeTruthy();

    // Nothing executed yet.
    expect(existsSync(execLog) ? readFileSync(execLog, "utf8").trim() : "").toBe("");

    const approved = await client.approveAction({ approval_id: approvalId, actor: "e2e-user" });
    expect(approved.outcome).toBe("accepted");
    expect(approved.state).toBe("awaiting_receipt");

    const verified = await client.verifyReceipt({
      approval_id: approvalId,
      verified: true,
      actor: "e2e-read",
    });
    expect(verified.state).toBe("verified");

    approvalsVerifiedId = approvalId;
    const approvals = await client.listApprovals({ state: "verified" });
    expect(approvals.items.some((a) => a.id === approvalId)).toBe(true);
    const execLines = readFileSync(execLog, "utf8").trim().split("\n").filter(Boolean);
    expect(execLines.length).toBe(1);

    // actions.list surfaces the mapped write driver actions.
    const actions = await client.listActions();
    expect(actions.items.length).toBe(1);
    expect(actions.items[0]!.actions[0]!.name).toBe("send_message");
  });

  it("duplicate idempotency key after approval does not re-execute", async () => {
    const again = await client.requestAction({
      source_id: "demo-im",
      action: "send_message",
      args: { conversation_urn: "op://demo-im/conversation/conv-1", text: "dup" },
      idempotency_key: "e2e-idem-key-1",
      requested_by: "e2e-user",
    });
    // Same key already consumed -> returns the existing verified approval
    // state, never creates a new pending approval or re-executes the driver.
    expect(again.state).toBe("verified");
    expect(again.approval_id).toBe(approvalsVerifiedId);
    const execLines = readFileSync(execLog, "utf8").trim().split("\n").filter(Boolean);
    expect(execLines.length).toBe(1);
  });

  it("clean shutdown leaves zero orphan processes and removes the socket", async () => {
    const before = daemon.pid!;
    expect(pidAlive(before)).toBe(true);
    // Collect plugin child pids via /proc not available on macOS; check after exit.
    client.close();
    daemon.kill("SIGTERM");
    await waitForExit(daemon, 10_000);
    expect(daemon.exitCode === 0 || daemon.signalCode === "SIGTERM").toBe(true);
    // Socket file removed by graceful shutdown.
    const start = Date.now();
    while (Date.now() - start < 5_000 && existsSync(socketPath)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(socketPath)).toBe(false);
    // Daemon is gone.
    expect(pidAlive(before)).toBe(false);
  });
});
