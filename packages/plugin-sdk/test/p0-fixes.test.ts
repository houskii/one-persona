/**
 * Targeted tests for the P0 review fixes in `@one-persona/plugin-sdk`:
 * - P0-1: read-role stdio plugin refuses `actions.*` even if handlers exist.
 * - P0-4: oversized NDJSON frame is rejected by the stdio plugin server and
 *         by the ContextdClient.
 * - P0-6: ContextdClient validates typed read responses with Zod.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { ContextdClient, MAX_CLIENT_FRAME_BYTES } from "../src/contextd-client.js";
import {
  MAX_STDIO_FRAME_BYTES,
  createStdioPluginServer,
  type StdioPluginServer,
} from "../src/stdio-plugin-server.js";
import type { PluginManifest } from "@one-persona/protocol";

const readManifest: PluginManifest = {
  protocol_version: "1.0",
  id: "ts-read-plugin",
  version: "0.1.0",
  role: "read",
  runtime: { kind: "stdio", command: ["node"] },
  capabilities: ["read.conversations.list"],
  config_schema: { type: "object", properties: {} },
  permissions: [],
};

const writeManifest: PluginManifest = {
  protocol_version: "1.0",
  id: "ts-write-plugin",
  version: "0.1.0",
  role: "write",
  runtime: { kind: "stdio", command: ["node"] },
  capabilities: ["actions.list", "actions.preview", "actions.execute"],
  config_schema: { type: "object", properties: {} },
  permissions: [],
};

/** Minimal NDJSON reader helper for driving a stdio plugin server in-process. */
function harness(manifest: PluginManifest, handlers: Parameters<typeof createStdioPluginServer>[0]["handlers"]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const server: StdioPluginServer = createStdioPluginServer({
    manifest,
    handlers,
    input,
    output,
  });
  server.start();
  let buffer = "";
  const frames: Array<Record<string, unknown>> = [];
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line) frames.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const send = (frame: unknown): void => {
    input.write(`${JSON.stringify(frame)}\n`);
  };
  const waitFor = async (predicate: (f: Record<string, unknown>) => boolean, timeoutMs = 3000) => {
    const start = Date.now();
    for (;;) {
      const found = frames.find(predicate);
      if (found) return found;
      if (Date.now() - start > timeoutMs) throw new Error(`timed out; frames=${JSON.stringify(frames)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { server, send, frames, waitFor };
}

describe("P0-5 async plugin.health handlers are awaited", () => {
  it("awaits an async health() and reports auth_required", async () => {
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
      health: async () => {
        await new Promise((r) => setTimeout(r, 5));
        return {
          status: "auth_required",
          message: "cookie missing",
          details: { cookie_path: "/nonexistent" },
          checked_at_ms: Date.now(),
        };
      },
    });
    h.send({ jsonrpc: "2.0", id: 11, method: "plugin.health", params: {} });
    const resp = await h.waitFor((f) => f.id === 11);
    const result = resp.result as Record<string, unknown>;
    expect(result.status).toBe("auth_required");
    expect(result.message).toBe("cookie missing");
    expect((result.details as Record<string, unknown>).cookie_path).toBe("/nonexistent");
    h.server.shutdown();
  });

  it("still supports a sync health() handler (backwards compatible)", async () => {
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
      health: () => ({ status: "ok", checked_at_ms: Date.now() }),
    });
    h.send({ jsonrpc: "2.0", id: 12, method: "plugin.health", params: {} });
    const resp = await h.waitFor((f) => f.id === 12);
    expect((resp.result as Record<string, unknown>).status).toBe("ok");
    h.server.shutdown();
  });
});

describe("P0-1 read-role plugin refuses actions.* even with handlers", () => {
  it("rejects actions.execute with -32002 permission_denied", async () => {
    let executed = false;
    const h = harness(readManifest, {
      executeAction: () => {
        executed = true;
        return { outcome: "accepted" };
      },
      listActions: () => [],
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
    });
    h.send({ jsonrpc: "2.0", id: 1, method: "actions.execute", params: { name: "send_message", args: {}, idempotency_key: "k" } });
    const resp = await h.waitFor((f) => f.id === 1);
    const error = resp.error as { code: number; message: string };
    expect(error.code).toBe(-32002);
    expect(error.message).toContain("role=\"read\"");
    expect(executed).toBe(false);

    // actions.list also refused.
    h.send({ jsonrpc: "2.0", id: 2, method: "actions.list", params: {} });
    const resp2 = await h.waitFor((f) => f.id === 2);
    expect((resp2.error as { code: number }).code).toBe(-32002);
    h.server.shutdown();
  });

  it("allows read.* for a read-role plugin", async () => {
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
    });
    h.send({ jsonrpc: "2.0", id: 1, method: "read.conversations.list", params: {} });
    const resp = await h.waitFor((f) => f.id === 1);
    expect(resp.error).toBeUndefined();
    expect(resp.result).toEqual({ items: [], next_cursor: null, has_more: false });
    h.server.shutdown();
  });

  it("write-role plugin still serves actions.*", async () => {
    const h = harness(writeManifest, {
      listActions: () => [
        { name: "send_message", transport: "http", risk_level: "low", args_schema: { type: "object", properties: {} } },
      ],
    });
    h.send({ jsonrpc: "2.0", id: 1, method: "actions.list", params: {} });
    const resp = await h.waitFor((f) => f.id === 1);
    expect(resp.error).toBeUndefined();
    expect((resp.result as unknown[]).length).toBe(1);
    h.server.shutdown();
  });
});

describe("P0-4 oversized NDJSON frame is rejected", () => {
  it("stdio plugin server returns -32600 for an oversized frame", async () => {
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
    });
    // A frame larger than the limit without a newline.
    h.send("x".repeat(MAX_STDIO_FRAME_BYTES + 1024));
    const resp = await h.waitFor((f) => f.error !== undefined, 5000);
    const error = resp.error as { code: number; message: string };
    expect(error.code).toBe(-32600);
    expect(error.message).toContain("max size");
    h.server.shutdown();
  });
});

describe("P0-4 ContextdClient rejects an oversized NDJSON frame", () => {
  it("closes the connection and rejects pending requests when a frame exceeds the limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opc-client-big-"));
    const socketPath = join(dir, "s.sock");
    const server: Server = createServer((socket) => {
      socket.on("data", () => {
        // Respond with an unbounded line (no newline inside the payload).
        socket.write("x".repeat(MAX_CLIENT_FRAME_BYTES + 1024));
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new ContextdClient({ socketPath, requestTimeoutMs: 5000 });
    await expect(client.listConversations()).rejects.toThrow(/frame|closed|timeout|socket/i);
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("P0-6 ContextdClient validates typed read responses with Zod", () => {
  async function withFakeServer(
    responder: (method: string, id: number) => unknown,
  ): Promise<{ client: ContextdClient; cleanup: () => Promise<void> }> {
    const dir = mkdtempSync(join(tmpdir(), "opc-client-"));
    const socketPath = join(dir, "s.sock");
    const server: Server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          if (!line) continue;
          const req = JSON.parse(line) as { id: number; method: string };
          const result = responder(req.method, req.id);
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client = new ContextdClient({ socketPath, requestTimeoutMs: 2000 });
    return {
      client,
      cleanup: async () => {
        client.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("rejects a malformed read.conversations.list response", async () => {
    const { client, cleanup } = await withFakeServer(() => ({
      items: "not-an-array",
      next_cursor: null,
      has_more: false,
    }));
    await expect(client.listConversations()).rejects.toThrow();
    await cleanup();
  });

  it("rejects a malformed read.messages.list response", async () => {
    const { client, cleanup } = await withFakeServer(() => ({ items: [{ urn: "bad" }], next_cursor: null, has_more: false }));
    await expect(client.listMessages({ conversation_id: "c1" })).rejects.toThrow();
    await cleanup();
  });

  it("rejects malformed read.messages.get / read.actors.search / read.media.fetch", async () => {
    const { client, cleanup } = await withFakeServer((method) => {
      switch (method) {
        case "read.messages.get":
          return { message: { urn: "not-a-urn" } };
        case "read.actors.search":
          return { items: "nope" };
        case "read.media.fetch":
          return { mime_type: "image/png" }; // neither data_base64 nor local_path
        default:
          return {};
      }
    });
    await expect(client.getMessage({ conversation_id: "c1", message_id: "m1" })).rejects.toThrow();
    await expect(client.searchActors({ query: "x" })).rejects.toThrow();
    await expect(client.fetchMedia({ media_ref: "r1" })).rejects.toThrow();
    await cleanup();
  });

  it("rejects malformed actions.list payloads and action specs", async () => {
    const { client, cleanup } = await withFakeServer(() => ({
      items: [{ source_id: "demo", actions: [{ name: "x", transport: "bogus", risk_level: "low" }] }],
    }));
    await expect(client.listActions()).rejects.toThrow();
    await cleanup();
  });

  it("accepts a valid read.conversations.list response", async () => {
    const conv = {
      urn: "op://demo-im/conversation/conv-1",
      source_id: "demo-im",
      native_id: "conv-1",
      title: "Demo",
      kind: "group",
      updated_at_ms: 1,
      unread_count: 0,
      muted: false,
      pinned: false,
      capabilities: { can_read: true, can_write: false, write_mode: "none" },
    };
    const { client, cleanup } = await withFakeServer(() => ({
      items: [conv],
      next_cursor: null,
      has_more: false,
    }));
    const page = await client.listConversations();
    expect(page.items.length).toBe(1);
    expect(page.items[0]!.urn).toBe("op://demo-im/conversation/conv-1");
    await cleanup();
  });
});

describe("plugin.shutdown runs the optional onShutdown hook", () => {
  it("awaits async onShutdown before replying and closing", async () => {
    let hookRan = false;
    let closed = false;
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
      onShutdown: async () => {
        await new Promise((r) => setTimeout(r, 10));
        hookRan = true;
      },
    });
    void h.server.closed.then(() => {
      closed = true;
    });
    h.send({ jsonrpc: "2.0", id: 21, method: "plugin.shutdown", params: {} });
    const resp = await h.waitFor((f) => f.id === 21);
    expect(resp.result).toEqual({ ok: true });
    expect(hookRan).toBe(true);
    // The hook completes before the server reports itself closed.
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).toBe(true);
  });

  it("still supports shutdown without an onShutdown hook", async () => {
    const h = harness(readManifest, {
      listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
    });
    h.send({ jsonrpc: "2.0", id: 22, method: "plugin.shutdown", params: {} });
    const resp = await h.waitFor((f) => f.id === 22);
    expect(resp.result).toEqual({ ok: true });
  });
});

describe("P0-4 stdin EOF runs onShutdown exactly once (no orphaned browser groups)", () => {
  it("fires onShutdown when stdin hits EOF without a prior plugin.shutdown RPC", async () => {
    let calls = 0;
    let closed = false;
    const input = new PassThrough();
    const output = new PassThrough();
    const server: StdioPluginServer = createStdioPluginServer({
      manifest: readManifest,
      handlers: {
        listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
        onShutdown: async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 10));
        },
      },
      input,
      output,
    });
    server.start();
    void server.closed.then(() => {
      closed = true;
    });
    // No `plugin.shutdown` RPC — the host simply closes stdin (EOF).
    input.end();
    // Wait for the server to report closed (after the async hook settled).
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server.closed did not resolve after stdin EOF")), 2_000);
      void server.closed.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    expect(calls).toBe(1);
    expect(closed).toBe(true);
    // A late plugin.shutdown RPC or a second close must not re-run the hook.
    server.shutdown();
    input.emit("close");
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
  });

  it("fires onShutdown at most once when plugin.shutdown RPC and EOF both arrive", async () => {
    let calls = 0;
    const input = new PassThrough();
    const output = new PassThrough();
    const server: StdioPluginServer = createStdioPluginServer({
      manifest: readManifest,
      handlers: {
        listConversations: () => ({ items: [], next_cursor: null, has_more: false }),
        onShutdown: async () => {
          calls += 1;
          await new Promise((r) => setTimeout(r, 10));
        },
      },
      input,
      output,
    });
    server.start();
    let buffer = "";
    const frames: Array<Record<string, unknown>> = [];
    output.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
        if (line) frames.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 31, method: "plugin.shutdown", params: {} })}\n`);
    // EOF arrives immediately after (host closes the pipe).
    input.end();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no plugin.shutdown reply")), 2_000);
      const poll = setInterval(() => {
        if (frames.some((f) => f.id === 31)) {
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        }
      }, 5);
    });
    await server.closed;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
  });
});

it("reconnects after a missing socket without replaying an interrupted action", async () => {
  const dir = mkdtempSync(join(tmpdir(), "op-restart-"));
  const socketPath = join(dir, "gateway.sock");
  const client = new ContextdClient({ socketPath, requestTimeoutMs: 1500 });
  const calls: string[] = [];
  const server = createServer(socket => socket.on("data", chunk => {
    const frame = JSON.parse(chunk.toString());
    calls.push(frame.method);
    if (calls.length === 1) socket.end('{"partial":');
    else socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: "ok" }) + "\n");
  }));
  try {
    await expect(client.call("gateway.health")).rejects.toThrow();
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    await expect(client.call("actions.request")).rejects.toThrow();
    await expect(client.call("gateway.health")).resolves.toBe("ok");
    expect(calls).toEqual(["actions.request", "gateway.health"]);
  } finally {
    client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
