// Mock stdio plugin used by the Rust contextd integration tests.
//
// Implements the Plugin Wire Protocol v1 NDJSON JSON-RPC 2.0 subset needed
// for permission / approval / concurrency tests:
//   plugin.initialize, plugin.health, plugin.shutdown,
//   read.conversations.list, read.messages.list,
//   actions.list, actions.preview, actions.execute
//
// Behaviour can be tuned via env vars:
//   MOCK_ROLE=write|read
//   MOCK_EXEC_LOG=<file>   append one line per actions.execute call
//   MOCK_EXEC_FAIL=1       actions.execute returns an error
import readline from "node:readline";
import fs from "node:fs";

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const execLog = process.env.MOCK_EXEC_LOG || "";

function execCount() {
  if (!execLog) return 0;
  try {
    return fs.readFileSync(execLog, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function recordExec(payload) {
  if (!execLog) return;
  fs.appendFileSync(execLog, JSON.stringify(payload) + "\n");
}

const conversations = [
  {
    urn: "op://demo-im/conversation/conv-1",
    source_id: "demo-im",
    native_id: "conv-1",
    title: "Demo group",
    kind: "group",
    updated_at_ms: 1735000000000,
    unread_count: 0,
    muted: false,
    pinned: true,
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    ext: { demo: { avatar_key: "k" } },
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
    text: "hello",
    status: "normal",
    ext: { custom_future: { kept: true, nested: { a: [1, 2] } } },
  },
];

const actionTransport = process.env.MOCK_ACTION_TRANSPORT || "http";
const execMode = process.env.MOCK_EXEC_MODE || "";

const actions = [
  {
    name: "send_message",
    description: "Send a message",
    transport: actionTransport,
    risk_level: "low",
    args_schema: { type: "object", properties: { conversation_urn: { type: "string" }, text: { type: "string" } } },
  },
];

function handle(method, params) {
  switch (method) {
    case "plugin.initialize":
      if (params.config?.manual_read) {
        actions.push({
          name: "mark_read", description: "Manual read", transport: "http",
          risk_level: "medium", args_schema: { type: "object" },
        });
      }
      return { ok: true, protocol_version: "1.0" };
    case "plugin.health":
      return { status: "ok" };
    case "plugin.shutdown":
      // exit after replying
      setTimeout(() => process.exit(0), 20);
      return { ok: true };
    case "read.conversations.list":
      return { items: conversations, next_cursor: null, has_more: false };
    case "read.messages.list":
      return { items: messages, next_cursor: null, has_more: false };
    case "read.messages.get":
      return { message: messages[0] };
    case "read.actors.search":
      return { items: [{ id: "u1", name: "Demo User" }] };
    case "read.items.query":
      return { items: [], next_cursor: null, has_more: false };
    case "read.media.fetch":
      return { mime_type: "image/png", data_base64: "AAAA" };
    case "actions.list": {
      const mode = process.env.MOCK_ACTIONS_LIST_MODE || "";
      if (mode === "error") {
        const err = new Error("actions.list unavailable");
        err.code = -32603;
        throw err;
      }
      if (mode === "malformed") return "not-an-array";
      if (mode === "omit_action") return [];
      if (mode === "malformed_spec") return [{ name: "send_message", transport: "bogus", risk_level: "low" }];
      return actions;
    }
    case "actions.preview":
      return {
        action: params && params.name ? params.name : "send_message",
        summary: "Send message preview",
        warnings: [],
      };
    case "actions.execute":
      if (execMode === "timeout") {
        // Simulate an ambiguous write: never respond to this request.
        recordExec({ name: params && params.name, key: params && params.idempotency_key, count: execCount() + 1, mode: "timeout" });
        return undefined;
      }
      if (execMode === "exit") {
        // Simulate the driver dying mid-request (ambiguous write / closed).
        recordExec({ name: params && params.name, key: params && params.idempotency_key, count: execCount() + 1, mode: "exit" });
        process.exit(0);
      }
      if (execMode === "ambiguous_32007") {
        // Simulate a driver that cannot tell whether the write landed: it
        // reports JSON-RPC -32007 ambiguous_write explicitly.
        recordExec({ name: params && params.name, key: params && params.idempotency_key, count: execCount() + 1, mode: "ambiguous_32007" });
        const err = new Error("upstream timeout: write outcome unknown");
        err.code = -32007;
        throw err;
      }
      if (process.env.MOCK_EXEC_FAIL === "1") {
        const err = new Error("mock driver refused");
        err.code = -32005;
        throw err;
      }
      recordExec({ name: params && params.name, key: params && params.idempotency_key, count: execCount() + 1 });
      return { outcome: "accepted", driver_ref: `mock-ref-${execCount()}` };
    default: {
      const err = new Error(`method not found: ${method}`);
      err.code = -32601;
      throw err;
    }
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = frame.id;
  if (id === undefined) return;
  try {
    const result = handle(frame.method, frame.params);
    if (result === undefined) return; // intentional silence (ambiguous/timeout mode)
    send({ jsonrpc: "2.0", id, result });
  } catch (err) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: typeof err.code === "number" ? err.code : -32603, message: String(err.message || err) },
    });
  }
});
