/**
 * `GET /api/v1/media` — safe media proxy for `read.media.fetch`.
 *
 *  - unauth -> 401
 *  - missing `media_urn` -> 400
 *  - `format=raw` (default) -> image bytes + strict safe-image headers
 *  - `format=json` -> `SuccessEnvelope` with the validated response
 *  - unsafe MIME (`image/svg+xml`, `text/html`) that upstream returns is
 *    rejected with 415 in raw mode (never served as an image or HTML)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { apiFetch, startTestGateway, webLogin, type GatewayTestEnv } from "./support.js";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const SVG_BYTES = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");

describe("interaction-gateway GET /api/v1/media", () => {
  let env: GatewayTestEnv;
  let cookie: string;

  beforeAll(async () => {
    env = await startTestGateway();
    env.fake.state.media.set("op://demo/media/images/PngKey123", {
      mime_type: "image/png",
      data_base64: PNG_BYTES.toString("base64"),
    });
    env.fake.state.media.set("op://demo/media/images/SvgKey123", {
      mime_type: "image/svg+xml",
      data_base64: SVG_BYTES.toString("base64"),
    });
    env.fake.state.media.set("op://demo/media/images/HtmlKey123", {
      mime_type: "text/html",
      data_base64: Buffer.from("<html><script>alert(1)</script></html>").toString("base64"),
    });
    ({ cookie } = await webLogin(env.url));
  });

  afterAll(async () => {
    await env.close();
  });

  it("returns 401 when unauthenticated", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}`,
    );
    expect(res.status).toBe(401);
  });

  it("returns 400 when media_urn is missing", async () => {
    const res = await apiFetch(env.url, "/api/v1/media", { headers: { Cookie: cookie } });
    expect(res.status).toBe(400);
    expect((res.body as { error?: { code?: string } }).error?.code).toBe("invalid_request");
  });

  it("returns 400 for an invalid format value", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}&format=bogus`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(400);
  });

  it("serves raw image bytes with strict safe-image headers by default", async () => {
    const res = await fetch(
      `${env.url}/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("cache-control")).toBe("private, max-age=3600");
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(PNG_BYTES)).toBe(true);
  });

  it("passes source_id through to contextd.fetchMedia", async () => {
    const calls: unknown[] = [];
    const original = env.fake.fetchMedia.bind(env.fake);
    // Wrap the fake to record the params.
    (env.fake as unknown as { fetchMedia: (p: Record<string, unknown>) => Promise<unknown> }).fetchMedia = async (
      p: Record<string, unknown>,
    ) => {
      calls.push(p);
      return original(p);
    };
    try {
      const res = await apiFetch(
        env.url,
        `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}&source_id=demo&format=json`,
        { headers: { Cookie: cookie } },
      );
      expect(res.status).toBe(200);
      expect(calls).toEqual([
        { media_urn: "op://demo/media/images/PngKey123", source_id: "demo" },
      ]);
    } finally {
      (env.fake as unknown as { fetchMedia: typeof original }).fetchMedia = original;
    }
  });

  it("returns a SuccessEnvelope for format=json", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}&format=json`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(200);
    const body = res.body as {
      ok: boolean;
      data?: { mime_type?: string; data_base64?: string };
      meta?: { server_ts_ms?: number };
    };
    expect(body.ok).toBe(true);
    expect(body.data?.mime_type).toBe("image/png");
    expect(body.data?.data_base64).toBe(PNG_BYTES.toString("base64"));
    expect(typeof body.meta?.server_ts_ms).toBe("number");
  });

  it("rejects an unsafe image/svg+xml MIME in raw mode with 415", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/SvgKey123")}`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(415);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.text).not.toContain("<svg");
  });

  it("rejects text/html from upstream in raw mode with 415", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/HtmlKey123")}`,
      { headers: { Cookie: cookie } },
    );
    expect(res.status).toBe(415);
  });

  it("maps an unknown media urn to a 4xx without leaking upstream text", async () => {
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/Missing123")}`,
      { headers: { Cookie: cookie } },
    );
    expect([400, 404]).toContain(res.status);
    const body = res.body as { error?: { message?: string } };
    expect(body.error?.message ?? "").not.toContain("media not found");
  });

  it("requires context:read scope (a memory-only key is forbidden)", async () => {
    const { cookie: adminCookie, csrf } = await webLogin(env.url);
    const created = await apiFetch(env.url, "/api/v1/auth/keys", {
      method: "POST",
      cookie: adminCookie,
      headers: { "X-CSRF-Token": csrf },
      body: { name: "memory-only", scopes: ["memory:read"] },
    });
    expect(created.status).toBe(200);
    const key = (created.body as { data?: { key?: string } }).data?.key ?? "";
    expect(key.length).toBeGreaterThan(0);
    const res = await apiFetch(
      env.url,
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/PngKey123")}`,
      { headers: { Authorization: `Bearer ${key}` } },
    );
    expect(res.status).toBe(403);
  });
});
