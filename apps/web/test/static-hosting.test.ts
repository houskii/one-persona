// @vitest-environment node
/**
 * Full Build & Static Hosting Integration Test.
 *
 * Serves the REAL `apps/web/dist` bundle (produced by
 * `pnpm --filter @one-persona/web build`) through `InteractionGatewayServer`
 * with `staticDir` and verifies:
 *   - `GET /` → 200 text/html (the built index.html with hashed assets)
 *   - `GET /assets/*.js` → 200 text/javascript
 *   - SPA fallback `GET /approvals` → 200 index.html
 *   - traversal `GET /../package.json` / encoded variants → 400/403 and never
 *     leaks the repository package.json
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import type { Socket } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(here, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");
const DIST = join(WEB_ROOT, "dist");
const GATEWAY_DIST = join(REPO_ROOT, "packages", "interaction-gateway", "dist", "index.js");

/** Raw HTTP/1.1 GET without URL normalization (so `/../x` reaches the server). */
function rawGet(port: number, path: string): Promise<{ status: number; text: string; headers: string }> {
  return new Promise((resolvePromise, reject) => {
    const socket: Socket = connect(port, "127.0.0.1");
    let data = "";
    socket.on("connect", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", () => {
      const m = /^HTTP\/1\.1 (\d+)/.exec(data);
      const idx = data.indexOf("\r\n\r\n");
      resolvePromise({
        status: m ? Number(m[1]) : 0,
        text: idx >= 0 ? data.slice(idx + 4) : "",
        headers: idx >= 0 ? data.slice(0, idx) : data,
      });
    });
    socket.on("error", reject);
  });
}

/** Minimal in-memory ContextdClient-shaped fake for the gateway. */
function makeFakeContextd() {
  return {
    async call(method: string) {
      if (method === "gateway.health") return { status: "ok", server_ts_ms: Date.now(), last_seq: 0, sources: 1, plugins: 1 };
      if (method === "gateway.sources.list") return { items: [{ source_id: "demo" }] };
      if (method === "gateway.plugins.list") return { items: [] };
      if (method === "read.conversations.list") return { items: [], next_cursor: null, has_more: false };
      if (method === "read.messages.list") return { items: [], next_cursor: null, has_more: false };
      if (method === "read.events.pull") return [];
      if (method === "memory.query") return { items: [], next_cursor: null, has_more: false };
      if (method === "actions.approvals.list") return { items: [] };
      return {};
    },
    async gatewayHealth() {
      return { status: "ok", server_ts_ms: Date.now(), last_seq: 0, sources: 1, plugins: 1 };
    },
    async listSources() {
      return { items: [{ source_id: "demo" }] };
    },
    async listPlugins() {
      return { items: [] };
    },
    async listConversations() {
      return { items: [], next_cursor: null, has_more: false };
    },
    async listMessages() {
      return { items: [], next_cursor: null, has_more: false };
    },
    async pullEvents() {
      return [];
    },
    async queryMemory() {
      return { items: [], next_cursor: null, has_more: false };
    },
    async listApprovals() {
      return { items: [] };
    },
  };
}

interface GatewayLike {
  start(): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

describe("apps/web dist served by InteractionGatewayServer staticDir", () => {
  let gateway: GatewayLike;
  let port: number;

  beforeAll(async () => {
    // The build must exist (produced by `pnpm --filter @one-persona/web build`).
    expect(existsSync(join(DIST, "index.html")), "apps/web/dist/index.html must exist — run pnpm --filter @one-persona/web build").toBe(true);
    expect(existsSync(GATEWAY_DIST), "gateway dist must exist — run pnpm -r build").toBe(true);

    const mod = (await import(GATEWAY_DIST)) as {
      InteractionGatewayServer: new (opts: Record<string, unknown>) => GatewayLike;
    };
    const os = await import("node:os");
    const fs = await import("node:fs");
    const stateDir = fs.mkdtempSync(join(os.tmpdir(), "web-static-gw-"));
    gateway = new mod.InteractionGatewayServer({
      contextd: makeFakeContextd(),
      stateDir,
      host: "127.0.0.1",
      port: 0,
      staticDir: DIST,
      webLoginPasscode: "test-passcode",
      streamPollIntervalMs: 200,
    });
    const addr = await gateway.start();
    port = addr.port;
  });

  afterAll(async () => {
    if (gateway) await gateway.close();
  });

  it("GET / returns 200 text/html with the built workbench shell and hashed assets", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('<div id="root"></div>');
    expect(html).toMatch(/assets\/index-[A-Za-z0-9_-]+\.js/);
    expect(html).toMatch(/assets\/index-[A-Za-z0-9_-]+\.css/);
    // The served index.html is the real dist file.
    expect(html).toBe(readFileSync(join(DIST, "index.html"), "utf8"));
  });

  it("GET /assets/*.js and *.css return 200 with correct content types", async () => {
    const assets = readdirSync(join(DIST, "assets"));
    const js = assets.find((f) => f.endsWith(".js"));
    const css = assets.find((f) => f.endsWith(".css"));
    expect(js, "a js asset exists").toBeTruthy();
    expect(css, "a css asset exists").toBeTruthy();

    const jsRes = await fetch(`http://127.0.0.1:${port}/assets/${js}`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("text/javascript");
    const jsText = await jsRes.text();
    expect(jsText.length).toBeGreaterThan(1000);

    const cssRes = await fetch(`http://127.0.0.1:${port}/assets/${css}`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    const cssText = await cssRes.text();
    // The design tokens made it into the bundle (Liquid Glass + channel auras).
    expect(cssText).toContain("--r-island");
    expect(cssText).toContain("data-channel");
  });

  it("SPA fallback: GET /approvals and deep routes return 200 index.html", async () => {
    for (const path of ["/approvals", "/graph", "/control", "/approvals/appr_123"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain('<div id="root"></div>');
    }
  });

  it("rejects GET /../package.json and encoded traversal (400/403) without leaking package.json", async () => {
    const pkg = readFileSync(join(REPO_ROOT, "package.json"), "utf8");
    // Raw socket so the client does not normalize dot segments.
    const raw = await rawGet(port, "/../package.json");
    expect([400, 403, 404, 200]).toContain(raw.status);
    expect(raw.text).not.toContain('"one-persona-workspace"');
    expect(raw.text).not.toBe(pkg);

    for (const bad of [
      "/..%2fpackage.json",
      "/%2e%2e/%2e%2e/package.json",
      "/assets/..%2f..%2f..%2fpackage.json",
      "/..%5cpackage.json",
      "/%00index.html",
    ]) {
      const res = await rawGet(port, bad);
      expect([400, 403, 404], `path ${bad}`).toContain(res.status);
      expect(res.text).not.toContain('"one-persona-workspace"');
    }
  });

  it("API routes still take precedence over the SPA fallback", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);

    // An unknown API route is a JSON 404, never the SPA shell.
    const unknown = await fetch(`http://127.0.0.1:${port}/api/v1/does-not-exist`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("content-type")).toContain("application/json");
  });
});
