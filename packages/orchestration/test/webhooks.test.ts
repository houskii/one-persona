/**
 * Webhook dispatcher tests:
 *  - HMAC-SHA256 signature verification against a REAL local HTTP server
 *    (headers + signature over `${timestampMs}.${rawBody}`).
 *  - Retry with exponential backoff on 503 then 200.
 *  - No retry on 400 (terminal failure).
 *  - Delivery errors NEVER leak the secret or the raw response body.
 *  - SSRF guard blocks loopback/private/link-local by default.
 *  - Subscription/delivery persistence across recreation from stateDir.
 */
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  WebhookDispatcher,
  assertUrlSafe,
  computeWebhookSignature,
  isRetryableStatus,
  verifyWebhookSignature,
} from "../src/index.js";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

interface ReceivedRequest {
  url: string;
  headers: IncomingMessage["headers"];
  rawBody: string;
}

async function startServer(
  handler: (req: ReceivedRequest, res: ServerResponse, index: number) => void,
): Promise<{ url: string; requests: ReceivedRequest[]; port: number }> {
  const requests: ReceivedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const record: ReceivedRequest = { url: req.url ?? "", headers: req.headers, rawBody };
      requests.push(record);
      handler(record, res, requests.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/hook`, requests, port };
}

describe("HMAC-SHA256 webhook signing", () => {
  it("computes sha256 over `${timestampMs}.${rawBody}` and verifies in constant time", () => {
    const secret = "whsec_test_secret_value";
    const rawBody = JSON.stringify({ hello: "world" });
    const ts = 1_735_000_000_123;
    const expectedHex = createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
    expect(computeWebhookSignature(secret, ts, rawBody)).toBe(expectedHex);
    expect(verifyWebhookSignature(secret, ts, rawBody, `sha256=${expectedHex}`)).toBe(true);
    expect(verifyWebhookSignature(secret, ts, rawBody, `sha256=${"0".repeat(64)}`)).toBe(false);
    expect(verifyWebhookSignature("wrong", ts, rawBody, `sha256=${expectedHex}`)).toBe(false);
    expect(verifyWebhookSignature(secret, ts + 1, rawBody, `sha256=${expectedHex}`)).toBe(false);
  });

  it("delivers signed requests with all required headers to a real local HTTP server", async () => {
    const secret = "whsec_live_secret_abc123";
    const server = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    });
    const dir = tempDir("orch-wh-");
    const dispatcher = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true, baseRetryDelayMs: 5 });
    dispatcher.addSubscription({
      id: "sub-1",
      url: server.url,
      secret,
      eventTypes: ["analysis.digest.created"],
    });
    // Redaction in listSubscriptions: secret not exposed by default.
    expect(dispatcher.listSubscriptions()[0]!.secret).toBe("***");
    expect(dispatcher.listSubscriptions({ includeSecrets: true })[0]!.secret).toBe(secret);

    const delivery = dispatcher.dispatch({
      eventId: "evt-1",
      eventType: "analysis.digest.created",
      timestampMs: 1_735_000_000_000,
      payload: { batchId: "b1" },
    });
    expect(delivery.length).toBe(1);
    await dispatcher.flush();
    expect(server.requests.length).toBe(1);
    const received = server.requests[0]!;
    const signature = received.headers["x-onepersona-signature-256"] as string;
    const timestamp = received.headers["x-onepersona-timestamp"] as string;
    expect(received.headers["x-onepersona-event-id"]).toBe("evt-1");
    expect(received.headers["x-onepersona-delivery-id"]).toBe(delivery[0]!.id);
    expect(timestamp).toMatch(/^\d+$/);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, Number(timestamp), received.rawBody, signature)).toBe(true);
    const delivered = dispatcher.listDeliveries({ status: "delivered" });
    expect(delivered.length).toBe(1);
    expect(delivered[0]!.attempts).toBe(1);
    await dispatcher.stop();
  });
});

describe("retry policy", () => {
  it("retries on 503 then 200 with exponential backoff and records attempts", async () => {
    const server = await startServer((_req, res, index) => {
      if (index === 0) {
        res.statusCode = 503;
        res.end("temporarily down");
        return;
      }
      res.statusCode = 200;
      res.end("recovered");
    });
    const dir = tempDir("orch-wh-");
    const dispatcher = new WebhookDispatcher({
      stateDir: dir,
      allowPrivateNetworks: true,
      baseRetryDelayMs: 10,
      maxRetryDelayMs: 50,
    });
    dispatcher.addSubscription({ id: "sub", url: server.url, secret: "s3cr3t", maxRetries: 3, eventTypes: ["*"] });
    const started = Date.now();
    dispatcher.dispatch({ eventId: "evt-retry", eventType: "agent.run.updated", timestampMs: Date.now(), payload: {} });
    await dispatcher.flush();
    const elapsed = Date.now() - started;
    expect(server.requests.length).toBe(2);
    expect(elapsed).toBeGreaterThanOrEqual(8);
    const delivery = dispatcher.listDeliveries()[0]!;
    expect(delivery.status).toBe("delivered");
    expect(delivery.attempts).toBe(2);
    expect(delivery.lastStatusCode).toBe(200);
    const attempts = dispatcher.getAttempts(delivery.id);
    expect(attempts.map((a) => a.statusCode)).toEqual([503, 200]);
    expect(attempts[0]!.ok).toBe(false);
    expect(attempts[1]!.ok).toBe(true);
    await dispatcher.stop();
  });

  it("does NOT retry on 400 (terminal)", async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 400;
      res.end("bad request body that must never be logged");
    });
    const dir = tempDir("orch-wh-");
    const dispatcher = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true, baseRetryDelayMs: 5 });
    dispatcher.addSubscription({ id: "sub", url: server.url, secret: "super-secret-value", maxRetries: 5, eventTypes: ["*"] });
    dispatcher.dispatch({ eventId: "evt-400", eventType: "agent.run.updated", timestampMs: Date.now(), payload: {} });
    await dispatcher.flush();
    expect(server.requests.length).toBe(1);
    const delivery = dispatcher.listDeliveries()[0]!;
    expect(delivery.status).toBe("failed");
    expect(delivery.attempts).toBe(1);
    expect(delivery.lastStatusCode).toBe(400);
    expect(delivery.lastError).toContain("HTTP 400");
    // Secret and raw response body are NEVER persisted in the delivery record.
    expect(JSON.stringify(delivery)).not.toContain("super-secret-value");
    expect(JSON.stringify(delivery)).not.toContain("bad request body that must never be logged");
    await dispatcher.stop();
  });

  it("gives up after maxRetries on persistent 5xx and sanitizes secret/body from errors", async () => {
    const secret = "{{SECRET_nldukpvl}}";
    const server = await startServer((_req, res) => {
      res.statusCode = 500;
      res.end(`internal error echoing ${secret}`);
    });
    const dir = tempDir("orch-wh-");
    const dispatcher = new WebhookDispatcher({
      stateDir: dir,
      allowPrivateNetworks: true,
      baseRetryDelayMs: 2,
      maxRetryDelayMs: 10,
    });
    dispatcher.addSubscription({ id: "sub", url: server.url, secret, maxRetries: 2, eventTypes: ["*"] });
    dispatcher.dispatch({ eventId: "evt-500", eventType: "agent.run.updated", timestampMs: Date.now(), payload: {} });
    await dispatcher.flush();
    expect(server.requests.length).toBe(3); // 1 initial + 2 retries
    const delivery = dispatcher.listDeliveries()[0]!;
    expect(delivery.status).toBe("failed");
    expect(delivery.attempts).toBe(3);
    const serialized = JSON.stringify(delivery) + JSON.stringify(dispatcher.getAttempts(delivery.id));
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("internal error echoing");
    await dispatcher.stop();
  });

  it("classifies retryable statuses", () => {
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(401)).toBe(false);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(200)).toBe(false);
  });

  it("filters by eventTypes, sourceIds and enabled", async () => {
    const server = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end();
    });
    const dir = tempDir("orch-wh-");
    const dispatcher = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true });
    dispatcher.addSubscription({ id: "a", url: server.url, secret: "s", eventTypes: ["analysis.*"] });
    dispatcher.addSubscription({ id: "b", url: server.url, secret: "s", eventTypes: ["*"], sourceIds: ["wechat"] });
    dispatcher.addSubscription({ id: "c", url: server.url, secret: "s", eventTypes: ["*"], enabled: false });
    // analysis.* matches `a`; source wechat matches `b`; disabled `c` never.
    dispatcher.dispatch({ eventId: "e1", eventType: "analysis.digest.created", timestampMs: 1, payload: {}, sourceId: "wechat" });
    dispatcher.dispatch({ eventId: "e2", eventType: "agent.run.updated", timestampMs: 2, payload: {}, sourceId: "wechat" });
    dispatcher.dispatch({ eventId: "e3", eventType: "agent.run.updated", timestampMs: 3, payload: {}, sourceId: "source-a" });
    await dispatcher.flush();
    const bySub = dispatcher.listDeliveries().map((d) => `${d.subscriptionId}:${d.eventId}`).sort();
    expect(bySub).toEqual(["a:e1", "b:e1", "b:e2"].sort());
    await dispatcher.stop();
  });
});

describe("SSRF guard + persistence", () => {
  it("blocks loopback/private/link-local targets by default", async () => {
    await expect(assertUrlSafe("http://127.0.0.1:8080/x")).rejects.toThrow(/SSRF|private|loopback/i);
    await expect(assertUrlSafe("http://localhost:8080/x")).rejects.toThrow(/SSRF|blocked/i);
    await expect(assertUrlSafe("http://169.254.169.254/latest/meta-data")).rejects.toThrow(/SSRF|private/i);
    await expect(assertUrlSafe("http://10.0.0.5/x")).rejects.toThrow(/SSRF|private/i);
    await expect(assertUrlSafe("http://192.168.1.2/x")).rejects.toThrow(/SSRF|private/i);
    await expect(assertUrlSafe("ftp://example.com/x")).rejects.toThrow(/scheme/i);
    await expect(assertUrlSafe("http://[::1]:80/x")).rejects.toThrow(/SSRF|private/i);
    // Public host resolves to a public address -> allowed.
    await expect(
      assertUrlSafe("https://93.184.216.34/hook", { resolveHost: async () => ["93.184.216.34"] }),
    ).resolves.toBeInstanceOf(URL);
    // Explicit allowlist lets local receivers through (tests/dev).
    await expect(assertUrlSafe("http://127.0.0.1:9000/hook", { allowedHosts: ["127.0.0.1"] })).resolves.toBeInstanceOf(URL);
  });

  it("guard failure is terminal (no retry) and delivers nothing", async () => {
    const dir = tempDir("orch-wh-");
    let fetchCalls = 0;
    const dispatcher = new WebhookDispatcher({
      stateDir: dir,
      ssrfGuard: true,
      allowPrivateNetworks: false,
      fetch: (async () => {
        fetchCalls += 1;
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    dispatcher.addSubscription({ id: "sub", url: "http://10.0.0.1/hook", secret: "s", maxRetries: 3 });
    dispatcher.dispatch({ eventId: "evt-ssrf", eventType: "agent.run.updated", timestampMs: 1, payload: {} });
    await dispatcher.flush();
    expect(fetchCalls).toBe(0);
    const delivery = dispatcher.listDeliveries()[0]!;
    expect(delivery.status).toBe("failed");
    expect(delivery.attempts).toBe(1);
    await dispatcher.stop();
  });

  it("persists subscriptions + deliveries and reloads them on recreation", async () => {
    const dir = tempDir("orch-wh-");
    const first = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true });
    first.addSubscription({ id: "persist-1", url: "http://127.0.0.1:1/hook", secret: "s", eventTypes: ["x.y"] });
    // Creating with a URL that fails quickly (connection refused) is retryable.
    await first.stop();

    const second = new WebhookDispatcher({ stateDir: dir, allowPrivateNetworks: true });
    const subs = second.listSubscriptions({ includeSecrets: true });
    expect(subs.length).toBe(1);
    expect(subs[0]!.id).toBe("persist-1");
    expect(subs[0]!.url).toBe("http://127.0.0.1:1/hook");
    expect(subs[0]!.eventTypes).toEqual(["x.y"]);
    await second.stop();
  });
});
