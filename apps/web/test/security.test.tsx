/**
 * Security tests for the L1 web workbench:
 *  - XSS payloads in message text, sender names and conversation titles are
 *    rendered strictly as escaped text nodes (zero injected <script>/<img>).
 *  - Zero raw-HTML injection APIs in `apps/web/src/`.
 *  - `javascript:` / `data:` links are blocked; only http(s) links render.
 *  - CSRF token lives only in memory (never localStorage/URL/meta).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Workbench } from "../src/components/Workbench";
import { SafeLink, UntrustedUrlText } from "../src/components/SafeUrlLink";
import { SafeLinkifiedText } from "../src/components/SafeText";
import { GraphView } from "../src/components/GraphView";
import { isSafeHref, safeHref } from "../src/lib/security";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const here = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(here, "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// A tiny mock gateway: every API call the Workbench makes.
// ---------------------------------------------------------------------------

interface MockData {
  conversations: unknown[];
  messagesByUrn: Record<string, unknown[]>;
}

function startMockGateway(data: MockData): Promise<{ url: string; requests: Array<{ method: string; path: string }>; close: () => Promise<void> }> {
  const requests: Array<{ method: string; path: string }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ method: req.method ?? "GET", path: url.pathname + url.search });
    const ok = (d: unknown) => {
      const body = JSON.stringify({ ok: true, data: d, meta: { server_ts_ms: Date.now() } });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
    };
    let chunks = "";
    req.on("data", (c) => (chunks += c));
    req.on("end", () => {
      const p = url.pathname;
      if (p === "/api/v1/conversations") {
        ok({ items: data.conversations, has_more: false });
      } else if (p.startsWith("/api/v1/conversations/") && p.endsWith("/messages")) {
        const urn = decodeURIComponent(p.slice("/api/v1/conversations/".length, -"/messages".length));
        ok({ items: data.messagesByUrn[urn] ?? [], has_more: false });
      } else if (p === "/api/v1/memories") {
        ok({ items: [], has_more: false });
      } else if (p === "/api/v1/graph") {
        ok({ nodes: [], edges: [], updatedAtMs: 0 });
      } else if (p === "/api/v1/sources") {
        ok({ items: [{ source_id: "demo" }, { source_id: "wechat" }] });
      } else {
        ok({});
      }
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function setApiBase(base: string): () => void {
  const orig = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const full = url.startsWith("http") ? url : `${base}${url}`;
    return orig(full, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = orig;
  };
}

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------

describe("XSS hardening — message text and titles render as plain text", () => {
  it("renders <img onerror> and <script> payloads as escaped text with zero injected elements", async () => {
    const XSS_IMG = `<img src=x onerror="alert(1)">`;
    const XSS_SCRIPT = `<script>alert(document.cookie)</script>`;
    const conv = {
      urn: "op://demo/conversation/conv-1",
      source_id: "demo",
      native_id: "conv-1",
      title: `Title ${XSS_IMG}`,
      kind: "group",
      updated_at_ms: 1_735_000_000_000,
      unread_count: 0,
      muted: false,
      pinned: false,
      capabilities: { can_read: true, can_write: false, write_mode: "none" },
    };
    const msg = {
      urn: "op://demo/message/m-1",
      conversation_urn: conv.urn,
      source_id: "demo",
      native_id: "m-1",
      sender: { id: "u-1", name: `Evil <img src=x onerror=alert(2)>` },
      is_mine: false,
      timestamp_ms: 1_735_000_000_000,
      content_type: "text",
      text: `Hello ${XSS_SCRIPT} ${XSS_IMG} world`,
      status: "normal",
    };
    const gw = await startMockGateway({
      conversations: [conv],
      messagesByUrn: { [conv.urn]: [msg] },
    });
    const restore = setApiBase(gw.url);
    try {
      const { container } = render(
        <Workbench
          channel="all"
          sources={["demo", "wechat"]}
          selectedUrn={conv.urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const text = await waitFor(() => {
        const el = screen.getByTestId("message-text");
        expect(el.textContent).toContain("Hello");
        return el;
      });
      // The payloads appear verbatim as TEXT (not parsed into elements).
      expect(text.textContent).toContain(XSS_SCRIPT);
      expect(text.textContent).toContain(XSS_IMG);

      // Zero injected script/img elements anywhere in the rendered tree.
      expect(container.querySelectorAll("script").length).toBe(0);
      expect(container.querySelectorAll("img").length).toBe(0);
      expect(container.querySelectorAll("[onerror]").length).toBe(0);
      // The conversation title is also plain text.
      expect(screen.getByTestId("thread-title").textContent).toContain(XSS_IMG);
      expect(screen.getByTestId("thread-title").querySelector("img")).toBeNull();
      // The sender name keeps the raw text node.
      expect(screen.getByTestId("message").textContent).toContain("Evil");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("GraphView memory digests and node labels render payloads as text", async () => {
    const gw = await startMockGateway({ conversations: [], messagesByUrn: {} });
    // Override endpoints with payload-laden data.
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const ok = (d: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: d, meta: { server_ts_ms: Date.now() } }));
      };
      if (url.pathname === "/api/v1/graph") {
        ok({
          nodes: [
            {
              id: "topic:<script>",
              kind: "topic",
              label: `<script>alert(1)</script>`,
              sourceIds: ["wechat", "demo"],
              weight: 3,
              firstSeenMs: 1,
              lastSeenMs: 1,
            },
          ],
          edges: [],
          updatedAtMs: 1,
        });
      } else if (url.pathname === "/api/v1/memories") {
        ok({
          items: [
            {
              urn: "op://demo/memory/m1",
              source_id: "demo",
              kind: "summary",
              title: `<img src=x onerror=alert(1)>`,
              text: `<b>bold?</b> <script>alert(2)</script>`,
              timestamp_ms: 1_735_000_000_000,
            },
          ],
          has_more: false,
        });
      } else {
        ok({});
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as AddressInfo;
    const restore = setApiBase(`http://127.0.0.1:${addr.port}`);
    try {
      const { container } = render(<GraphView onToast={() => undefined} refreshTick={0} />);
      // The graph renders first as its own segmented sub-tab; labels are text nodes.
      const texts = await waitFor(() => {
        const found = Array.from(container.querySelectorAll("svg text")).map((t) => t.textContent ?? "");
        expect(found.some((t) => t.includes("<script>alert"))).toBe(true);
        return found;
      });
      expect(texts.some((t) => t.includes("<script>alert"))).toBe(true);
      expect(container.querySelectorAll("svg script").length).toBe(0);
      // Switch to the 记忆与话题纪要 sub-tab to render memory digests safely.
      fireEvent.click(screen.getByTestId("graph-subtab-memories"));
      const card = await waitFor(() => screen.getByTestId("memory-card"));
      expect(card.textContent).toContain("<script>alert(2)</script>");
      expect(container.querySelectorAll("script").length).toBe(0);
      expect(container.querySelectorAll("img").length).toBe(0);
      expect(container.querySelectorAll("b").length).toBe(0);
    } finally {
      restore();
      await new Promise<void>((r) => server.close(() => r()));
      await gw.close();
    }
  });
});

describe("XSS hardening — no raw-HTML injection APIs in apps/web/src", () => {
  it("contains zero occurrences of dangerous raw-HTML props/sinks", () => {
    const files = walk(SRC_DIR);
    expect(files.length).toBeGreaterThan(10);
    const forbidden = ["dangerously" + "SetInnerHTML", "inner" + "HTML", "outer" + "HTML", "document." + "write"];
    const hits: string[] = [];
    for (const f of files) {
      const content = readFileSync(f, "utf8");
      for (const token of forbidden) {
        if (content.includes(token)) hits.push(`${f} -> ${token}`);
      }
    }
    expect(hits).toEqual([]);
  });
});

describe("XSS hardening — link href allowlist", () => {
  it("safeHref allows only http/https and rejects javascript:/data:/vbscript:/control-char tricks", () => {
    expect(safeHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeHref("http://example.com")).toBe("http://example.com/");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("JavaScript:alert(1)")).toBeNull();
    expect(safeHref("  javascript:alert(1)")).toBeNull();
    expect(safeHref("java\tscript:alert(1)")).toBeNull();
    expect(safeHref("java\nscript:alert(1)")).toBeNull();
    expect(safeHref("\u0000javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
    expect(safeHref("vbscript:msgbox(1)")).toBeNull();
    expect(safeHref("file:///etc/passwd")).toBeNull();
    expect(safeHref("")).toBeNull();
    expect(safeHref(null)).toBeNull();
    expect(isSafeHref("https://ok.example")).toBe(true);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
  });

  it("renders a javascript: href as inert text, never as an anchor", () => {
    const { container } = render(<SafeLink href="javascript:alert(1)">click me</SafeLink>);
    expect(container.querySelectorAll("a").length).toBe(0);
    expect(container.textContent).toContain("click me");

    const { container: good } = render(<SafeLink href="https://example.com/x">ok</SafeLink>);
    const a = good.querySelector("a");
    expect(a).not.toBeNull();
    expect(a?.getAttribute("href")).toBe("https://example.com/x");
    expect(a?.getAttribute("rel")).toContain("noopener");
  });

  it("UntrustedUrlText blocks dangerous schemes and links safe ones", () => {
    const { container } = render(<UntrustedUrlText url="javascript:alert(1)" />);
    expect(container.querySelectorAll("a").length).toBe(0);
    expect(container.textContent).toBe("javascript:alert(1)");

    const { container: good } = render(<UntrustedUrlText url="https://example.com/path" />);
    expect(good.querySelector("a")?.getAttribute("href")).toBe("https://example.com/path");
  });

  it("SafeLinkifiedText auto-links only http(s) and leaves javascript:/data: as plain text", () => {
    const { container } = render(
      <SafeLinkifiedText text="go to https://example.com/a and javascript:alert(1) and data:text/html,x" />,
    );
    const anchors = Array.from(container.querySelectorAll("a"));
    expect(anchors.length).toBe(1);
    expect(anchors[0]?.getAttribute("href")).toBe("https://example.com/a");
    expect(container.textContent).toContain("javascript:alert(1)");
    expect(container.textContent).toContain("data:text/html,x");
    // No script / onerror anywhere.
    expect(container.querySelectorAll("script").length).toBe(0);
  });

  it("XSS payloads inside anchor text or url are not executed", () => {
    const { container } = render(
      <SafeLinkifiedText text={`<img src=x onerror=alert(1)> https://example.com/"onmouseover="alert(2)`} />,
    );
    expect(container.querySelectorAll("img").length).toBe(0);
    expect(container.querySelectorAll("[onerror]").length).toBe(0);
    const a = container.querySelector("a");
    if (a) {
      // The href must not contain a raw quote injection — URL parsing encodes it.
      expect(a.getAttribute("href") ?? "").not.toContain('"');
      expect(a.getAttribute("onmouseover")).toBeNull();
    }
  });
});

describe("Token handling — CSRF stays in memory only", () => {
  it("never persists csrf tokens into storage, the URL, or <meta>", async () => {
    const files = walk(SRC_DIR);
    for (const f of files) {
      const content = readFileSync(f, "utf8");
      // No storage write of csrf.
      expect(/localStorage\.setItem\([^)]*csrf/i.test(content)).toBe(false);
      expect(/sessionStorage\.setItem\([^)]*csrf/i.test(content)).toBe(false);
      // No URL construction with csrf/token query params.
      expect(/[?&]csrf/i.test(content)).toBe(false);
      expect(/token=/.test(content)).toBe(false);
      // No <meta> writes.
      expect(/createElement\(["']meta["']\)/.test(content)).toBe(false);
    }
    // The session module only exposes an in-memory variable.
    const sessionSrc = readFileSync(join(SRC_DIR, "api", "session.ts"), "utf8");
    expect(sessionSrc).toContain("let csrfToken");
    // Strip comments before the static check.
    const sessionCode = sessionSrc.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(sessionCode).not.toMatch(/localStorage|sessionStorage|document\./);
  });
});
