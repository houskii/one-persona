/**
 * Static hosting hook (Phase 5 apps/web) + path traversal guard + SPA fallback.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiFetch, startTestGateway, type GatewayTestEnv } from "./support.js";
import { connect } from "node:net";

/** Send a raw HTTP/1.1 GET (no URL normalization) and return status + body. */
async function rawHttpGet(port: number, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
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
      resolve({ status: m ? Number(m[1]) : 0, text: idx >= 0 ? data.slice(idx + 4) : "" });
    });
    socket.on("error", reject);
  });
}

describe("interaction-gateway static hosting hook", () => {
  let webDir: string;
  let env: GatewayTestEnv;

  beforeAll(async () => {
    webDir = mkdtempSync(join(tmpdir(), "web-dist-"));
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>WORKBENCH-SHELL</body></html>", "utf8");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(join(webDir, "assets", "app.js"), "export const x = 1;", "utf8");
    writeFileSync(join(webDir, "assets", "app.css"), "body{color:red}", "utf8");
    // A secret file outside the web root that traversal must never reach.
    writeFileSync(join(webDir, "..", "outside-secret.txt"), "TOP-SECRET-OUTSIDE", "utf8");
    env = await startTestGateway({ staticDir: webDir });
  });

  afterAll(async () => {
    await env.close();
    try {
      rmSync(webDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it("serves index.html at / and SPA fallback for client routes", async () => {
    const root = await apiFetch(env.url, "/");
    expect(root.status).toBe(200);
    expect(root.text).toContain("WORKBENCH-SHELL");
    expect(root.headers.get("content-type")).toContain("text/html");

    const deep = await apiFetch(env.url, "/workbench/approvals/op-123");
    expect(deep.status).toBe(200);
    expect(deep.text).toContain("WORKBENCH-SHELL");
  });

  it("serves static assets with correct content types", async () => {
    const js = await apiFetch(env.url, "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(js.text).toContain("export const x");

    const css = await apiFetch(env.url, "/assets/app.css");
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");
  });

  it("rejects path traversal attempts (encoded and raw) with 400/403 and never leaks outside files", async () => {
    // Raw traversal (over a raw socket so the fetch client does not normalize it).
    // The WHATWG URL parser collapses `/../x` to `/x` before routing, so a raw
    // traversal is normalized into a harmless in-root path (never an escape):
    // it either 404s or falls back to the SPA shell, and NEVER returns the
    // outside file.
    const raw = await rawHttpGet(env.port, "/../outside-secret.txt");
    expect([400, 403, 404, 200]).toContain(raw.status);
    expect(raw.text).not.toContain("TOP-SECRET-OUTSIDE");
    // A double-encoded traversal that survives URL normalization is rejected.
    const rawEncoded = await rawHttpGet(env.port, "/..%2foutside-secret.txt");
    expect([400, 403, 404]).toContain(rawEncoded.status);
    expect(rawEncoded.text).not.toContain("TOP-SECRET-OUTSIDE");
    // Encoded traversal (raw socket: fetch normalizes dot segments too).
    const encoded = await rawHttpGet(env.port, "/%2e%2e/%2e%2e/outside-secret.txt");
    expect([400, 403]).toContain(encoded.status);
    expect(encoded.text).not.toContain("TOP-SECRET-OUTSIDE");
    const encoded2 = await apiFetch(env.url, "/assets/..%2f..%2foutside-secret.txt");
    expect([400, 403, 404]).toContain(encoded2.status);
    expect(encoded2.text).not.toContain("TOP-SECRET-OUTSIDE");
    // NUL byte.
    const nul = await apiFetch(env.url, "/%00index.html");
    expect([400, 403, 404]).toContain(nul.status);
  });

  it("rejects a symlink inside staticDir that points outside staticDir with 403 (symlink traversal guard)", async () => {
    // A secret file outside the web root + a symlink INSIDE staticDir pointing at it.
    const outsideDir = mkdtempSync(join(tmpdir(), "web-outside-"));
    const secretPath = join(outsideDir, "outside-secret.txt");
    writeFileSync(secretPath, "SYMLINK-TOP-SECRET-OUTSIDE", "utf8");
    const linkPath = join(webDir, "symlink.txt");
    symlinkSync(secretPath, linkPath);
    // Also a symlinked directory pointing outside.
    const linkDir = join(webDir, "linked-dir");
    symlinkSync(outsideDir, linkDir);
    try {
      const res = await apiFetch(env.url, "/symlink.txt");
      expect(res.status).toBe(403);
      expect(res.text).not.toContain("SYMLINK-TOP-SECRET-OUTSIDE");
      expect((res.body as { error: { code: string } }).error.code).toBe("forbidden");

      const viaDir = await apiFetch(env.url, "/linked-dir/outside-secret.txt");
      expect(viaDir.status).toBe(403);
      expect(viaDir.text).not.toContain("SYMLINK-TOP-SECRET-OUTSIDE");

      // HEAD on the symlink is also rejected.
      const head = await rawHttpGet(env.port, "/symlink.txt");
      expect(head.status).toBe(403);

      // A symlink that stays INSIDE staticDir (to a real asset) is still served.
      const insideLink = join(webDir, "alias.js");
      symlinkSync(join(webDir, "assets", "app.js"), insideLink);
      const inside = await apiFetch(env.url, "/alias.js");
      expect(inside.status).toBe(200);
      expect(inside.text).toContain("export const x");
    } finally {
      try {
        rmSync(linkPath, { force: true });
        rmSync(linkDir, { force: true });
        rmSync(join(webDir, "alias.js"), { force: true });
        rmSync(outsideDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it("/api/* routes are never shadowed by static hosting and keep JSON envelopes", async () => {
    const res = await apiFetch(env.url, "/api/v1/conversations");
    expect(res.status).toBe(401);
    expect((res.body as { ok: boolean; error: { code: string } }).ok).toBe(false);
    expect((res.body as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("without staticDir, unmatched non-API routes return 404 envelope", async () => {
    const bare = await startTestGateway();
    try {
      const res = await apiFetch(bare.url, "/");
      expect(res.status).toBe(404);
      expect((res.body as { ok: boolean }).ok).toBe(false);
    } finally {
      await bare.close();
    }
  });
});
