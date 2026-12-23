/**
 * Integration-style tests for the built-in handler wiring:
 *  - `createSchedulerHandlers` -> webhook_ping dispatches a signed delivery to
 *    a matching subscription; agent_prompt runs through the AgentPool.
 *  - Webhook payload redaction: a subscription secret or credential-like field
 *    never leaves in the outgoing body.
 *  - Orchestrator construction wires the curator flush + event pump + webhook
 *    bus fan-out (analysis.* -> webhook subscription).
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentPool,
  Orchestrator,
  SchedulerScenario,
  WebhookDispatcher,
  createSchedulerHandlers,
  verifyWebhookSignature,
} from "../src/index.js";
import type { AgentAdapter, AgentRunResult } from "../src/agents/types.js";
import { InMemoryGateway, makeMessage, makeMessageEvent, waitFor } from "./helpers.js";

const tmpDirs: string[] = [];
const servers: Server[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((r) => server.close(() => r()));
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

class StaticAgent implements AgentAdapter {
  readonly id = "static";
  readonly kind = "http" as const;
  readonly descriptor = { id: "static", kind: "http" as const, label: "static", implemented: true };
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async run(): Promise<AgentRunResult> {
    return { runId: "r", agentId: "static", status: "completed", output: "scheduled answer", elapsedMs: 1, outputBytes: 10 };
  }
}

describe("scheduler handler factory + webhook_ping", () => {
  it("dispatches a webhook_ping delivery and runs agent_prompt through the AgentPool", async () => {
    const received: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ headers: req.headers, body });
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dir = tempDir("orch-handlers-");
    const webhooks = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true, baseRetryDelayMs: 5 });
    const subscription = webhooks.addSubscription({
      id: "ping-sub",
      url: `http://127.0.0.1:${port}/ping`,
      secret: "ping-secret-value",
      eventTypes: ["scheduler.webhook_ping"],
    });
    const pool = new AgentPool({ adapters: [new StaticAgent()] });
    const handlers = createSchedulerHandlers({ agentPool: pool, webhooks });
    const scheduler = new SchedulerScenario({ stateDir: dir, ...handlers });
    scheduler.addJob({ id: "ping", schedule: { intervalMs: 60_000 }, action: "webhook_ping", params: { webhookId: "ping-sub" } });
    scheduler.addJob({ id: "prompt", schedule: { intervalMs: 60_000 }, action: "agent_prompt", params: { prompt: "say hi" } });

    const ping = await scheduler.triggerNow("ping");
    expect(ping.status).toBe("ok");
    expect(ping.summary).toContain("dispatched 1 ping");
    await webhooks.flush();
    expect(received.length).toBe(1);
    const sig = received[0]!.headers["x-onepersona-signature-256"] as string;
    const ts = Number(received[0]!.headers["x-onepersona-timestamp"]);
    expect(verifyWebhookSignature(subscription.secret, ts, received[0]!.body, sig)).toBe(true);
    expect(JSON.parse(received[0]!.body).event).toBe("scheduler.webhook_ping");

    const prompt = await scheduler.triggerNow("prompt");
    expect(prompt.status).toBe("ok");
    expect(prompt.summary).toBe("scheduled answer");

    await scheduler.stop();
    await webhooks.stop();
    await pool.shutdown();
  });
});

describe("webhook payload redaction", () => {
  it("strips subscription secrets and credential-like fields from outgoing delivery bodies", async () => {
    const secret = "whsec_very_secret_string";
    const received: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push(body);
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dir = tempDir("orch-redact-");
    const dispatcher = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true, baseRetryDelayMs: 5 });
    dispatcher.addSubscription({ id: "s", url: `http://127.0.0.1:${port}/x`, secret, eventTypes: ["*"] });
    dispatcher.dispatch({
      eventId: "e1",
      eventType: "analysis.digest.created",
      timestampMs: 1,
      payload: { note: `leaked ${secret} here`, apiKey: "sk-live-123", nested: { token: "tok-abc" } },
    });
    await dispatcher.flush();
    expect(received.length).toBe(1);
    const body = received[0]!;
    expect(body).not.toContain(secret);
    expect(body).not.toContain("sk-live-123");
    expect(body).not.toContain("tok-abc");
    const parsed = JSON.parse(body);
    expect(parsed.data.note).toBe("leaked *** here");
    expect(parsed.data.apiKey).toBe("***");
    await dispatcher.stop();
  });
});

describe("context.* webhook fan-out with sourceId filter", () => {
  it("delivers context.message.created only for the sourceIds the subscription opted into", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push(body);
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dir = tempDir("orch-ctxfan-");
    const dispatcher = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true, baseRetryDelayMs: 5 });
    dispatcher.addSubscription({
      id: "ctx-a",
      url: `http://127.0.0.1:${port}/ctx`,
      secret: "context-secret-value",
      eventTypes: ["context.*"],
      sourceIds: ["source-a"],
    });
    const evA = { ...makeMessageEvent({ eventId: "e-a", sourceId: "source-a", message: makeMessage({ sourceId: "source-a", nativeId: "m1", text: "from a" }) }), seq: 1 };
    const evW = { ...makeMessageEvent({ eventId: "e-w", sourceId: "wechat", message: makeMessage({ sourceId: "wechat", nativeId: "m2", text: "from w" }) }), seq: 2 };
    dispatcher.onContextEvents([evA, evW]);
    await dispatcher.flush();
    expect(received.length).toBe(1);
    const body = JSON.parse(received[0]!);
    expect(body.event).toBe("context.message.created");
    expect(body.data.source_id).toBe("source-a");
    await dispatcher.stop();
  });
});

describe("Orchestrator bus fan-out to webhooks", () => {
  it("analysis.digest.created from the curator reaches a webhook subscription subscribed to analysis.*", async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push(body);
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const dir = tempDir("orch-fanout-");
    const gw = new InMemoryGateway();
    gw.appendEvent(makeMessageEvent({ eventId: "e1", sourceId: "source-b", message: makeMessage({ sourceId: "source-b", nativeId: "m1", text: "discuss roadmap with team" }) }));
    const orchestrator = new Orchestrator({
      gateway: gw,
      stateDir: dir,
      pollIntervalMs: 200,
      // Hermetic: never auto-register built-in CLI adapters (a real host
      // `codex`/`claude` binary on $PATH must never be spawned by tests).
      agentPool: { registerBuiltinCli: false },
      curator: { batchWindowMs: 40 },
      webhooks: { allowPrivateNetworks: true, baseRetryDelayMs: 5 },
      autoReply: { rules: [] },
      autoStartScheduler: false,
    });
    orchestrator.webhooks.addSubscription({ id: "fan", url: `http://127.0.0.1:${port}/fan`, secret: "fanout-secret-value", eventTypes: ["analysis.*"] });
    await orchestrator.start();
    try {
      await waitFor(() => received.length > 0, 5000);
      const body = JSON.parse(received[0]!);
      expect(body.event).toBe("analysis.digest.created");
      expect(body.data.sourceIds).toEqual(["source-b"]);
    } finally {
      await orchestrator.stop();
    }
  });
});
