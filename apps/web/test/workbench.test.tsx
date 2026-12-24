/**
 * Workbench behavior tests:
 *  - read-only source (can_write: false) physically disables the composer and
 *    blocks any `actions/request`.
 *  - writable source submits `actions/request` with an idempotency key and
 *    opens the Approval Confirmation Modal when `approval_required`.
 *  - high-risk / gui approval requires the explicit confirm checkbox before
 *    "Approve & Execute" enables.
 *  - channel filter switches between `all` and a specific source while reusing
 *    the SAME unified 3-column layout.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Workbench } from "../src/components/Workbench";
import { ApprovalModal, needsAntiMisclickGuard } from "../src/components/ApprovalModal";
import { AppShell } from "../src/components/AppShell";
import { setCsrfToken } from "../src/api/session";
import type { ApprovalRecord } from "../src/api/types";

// ---------------------------------------------------------------------------
// Mock gateway with per-test behavior
// ---------------------------------------------------------------------------

interface MockConfig {
  conversations: Array<Record<string, unknown>>;
  messagesByUrn: Record<string, Array<Record<string, unknown>>>;
  approvals?: ApprovalRecord[];
  requestedActions?: Array<Record<string, unknown>>;
  actionOutcome?: string;
  failApprovalFetch?: boolean;
}

interface MockGateway {
  url: string;
  requests: Array<{ method: string; path: string; body: unknown; csrf?: string; cookie?: string }>;
  config: MockConfig;
  close: () => Promise<void>;
}

async function startMock(config: MockConfig): Promise<MockGateway> {
  const requests: MockGateway["requests"] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let bodyText = "";
    req.on("data", (c) => (bodyText += c));
    req.on("end", () => {
      let body: unknown = null;
      try {
        body = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        body = null;
      }
      requests.push({
        method: req.method ?? "GET",
        path: url.pathname + url.search,
        body,
        csrf: req.headers["x-csrf-token"] as string | undefined,
        cookie: req.headers["cookie"] as string | undefined,
      });
      const ok = (d: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: d, meta: { server_ts_ms: Date.now() } }));
      };
      const p = url.pathname;
      if (p === "/api/v1/conversations") {
        const sourceId = url.searchParams.get("source_id");
        const items = config.conversations.filter((c) => !sourceId || c.source_id === sourceId);
        ok({ items, has_more: false }, 200);
      } else if (p.startsWith("/api/v1/conversations/") && p.endsWith("/messages")) {
        const urn = decodeURIComponent(p.slice("/api/v1/conversations/".length, -"/messages".length));
        ok({ items: config.messagesByUrn[urn] ?? [], has_more: false });
      } else if (p === "/api/v1/memories") {
        ok({ items: [], has_more: false });
      } else if (p === "/api/v1/sources") {
        ok({ items: [{ source_id: "wechat" }, { source_id: "demo" }] });
      } else if (p === "/api/v1/plugins") {
        ok({ items: [] });
      } else if (p === "/api/v1/health") {
        ok({ status: "ok", sources: 2, plugins: 0 });
      } else if (p === "/api/v1/graph") {
        ok({ nodes: [], edges: [], updatedAtMs: 0 });
      } else if (p === "/api/v1/approvals") {
        ok({ items: config.approvals ?? [] });
      } else if (p.startsWith("/api/v1/approvals/") && p.endsWith("/approve")) {
        ok({ outcome: "accepted", state: "verified" });
      } else if (p.startsWith("/api/v1/approvals/") && p.endsWith("/reject")) {
        ok({ outcome: "denied", state: "rejected" });
      } else if (p === "/api/v1/actions/request") {
        const rec: ApprovalRecord = {
          id: "appr_new",
          source_id: "demo",
          action: "send_message",
          args: { text: "hi" },
          risk_level: "high",
          transport: "gui",
          state: "pending_approval",
          idempotency_key: String((body as { idempotency_key?: string })?.idempotency_key ?? ""),
          preview: {
            action: "send_message",
            summary: "Send message to Conversation demo",
            target: { title: "Conversation demo" },
            warnings: ["This will send a real message"],
          },
          requested_by: "web:test",
          created_at_ms: Date.now(),
          updated_at_ms: Date.now(),
          history: [{ at_ms: Date.now(), from: null, to: "pending_approval" }],
        };
        (config.approvals ??= []).push(rec);
        config.requestedActions ??= [];
        config.requestedActions.push(body as Record<string, unknown>);
        ok({ outcome: config.actionOutcome ?? "approval_required", approval_id: rec.id });
      } else if (p.startsWith("/api/v1/approvals/")) {
        if (config.failApprovalFetch) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "internal_error", message: "boom" } }));
          return;
        }
        const id = decodeURIComponent(p.slice("/api/v1/approvals/".length));
        const found = (config.approvals ?? []).find((a) => a.id === id);
        if (found) ok(found);
        else ok({ error: "not found" }, 404);
      } else if (p === "/api/v1/scheduler/jobs" || p === "/api/v1/scheduler/history" || p === "/api/v1/webhooks" || p === "/api/v1/webhooks/deliveries") {
        ok({ items: [] });
      } else if (p === "/api/v1/auth/keys") {
        ok({ items: [] });
      } else if (p === "/api/v1/agents/run") {
        ok({ output: "agent says hi" });
      } else {
        ok({});
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    config,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function bindFetch(base: string): () => void {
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

function makeConversation(overrides: Record<string, unknown>) {
  return {
    urn: "op://demo/conversation/conv-1",
    source_id: "demo",
    native_id: "conv-1",
    title: "Conversation conv-1",
    kind: "group",
    updated_at_ms: 1_735_000_000_000,
    unread_count: 0,
    muted: false,
    pinned: false,
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    ...overrides,
  };
}

function makeMessage(convUrn: string, text: string, overrides: Record<string, unknown> = {}) {
  return {
    urn: `op://demo/message/${Math.random().toString(36).slice(2)}`,
    conversation_urn: convUrn,
    source_id: "demo",
    native_id: "m",
    sender: { id: "u-1", name: "Alice" },
    is_mine: false,
    timestamp_ms: 1_735_000_000_000,
    content_type: "text",
    text,
    status: "normal",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  setCsrfToken(null);
});

// ---------------------------------------------------------------------------

describe("Read-only source lock", () => {
  it("physically disables the composer for can_write:false and never calls actions/request", async () => {
    const roUrn = "op://wechat/conversation/ro-1";
    const gw = await startMock({
      conversations: [
        makeConversation({
          urn: roUrn,
          source_id: "wechat",
          native_id: "ro-1",
          title: "WeChat Group (read-only)",
          capabilities: { can_read: true, can_write: false, write_mode: "none" },
        }),
      ],
      messagesByUrn: { [roUrn]: [makeMessage(roUrn, "hello from wechat")] },
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["wechat", "demo"]}
          selectedUrn={roUrn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      // Read-only banner is visible.
      const banner = await waitFor(() => screen.getByTestId("readonly-banner"));
      expect(banner.textContent).toContain("Read-only source — outbound sending is disabled by L4 policy");

      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(input.disabled).toBe(true);
      expect(input.getAttribute("placeholder")).toContain("read-only");
      const send = screen.getByTestId("send-button") as HTMLButtonElement;
      expect(send.disabled).toBe(true);

      // Even a forced click/change must not issue actions/request.
      fireEvent.change(input, { target: { value: "should not send" } });
      fireEvent.click(send);
      await act(async () => {
        await Promise.resolve();
      });
      expect(gw.requests.some((r) => r.path === "/api/v1/actions/request")).toBe(false);
    } finally {
      restore();
      await gw.close();
    }
  });

  it("also locks when write_mode is none even if can_write is true", async () => {
    const urn = "op://demo/conversation/conv-none";
    const gw = await startMock({
      conversations: [
        makeConversation({
          urn,
          native_id: "conv-none",
          title: "Locked by write_mode",
          capabilities: { can_read: true, can_write: true, write_mode: "none" },
        }),
      ],
      messagesByUrn: {},
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      await waitFor(() => screen.getByTestId("readonly-banner"));
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);
      expect((screen.getByTestId("send-button") as HTMLButtonElement).disabled).toBe(true);
    } finally {
      restore();
      await gw.close();
    }
  });

  it("shows the read-only lock icon badge in the roster", async () => {
    const urn = "op://wechat/conversation/ro-2";
    const gw = await startMock({
      conversations: [
        makeConversation({
          urn,
          source_id: "wechat",
          native_id: "ro-2",
          title: "Locked WeChat chat",
          capabilities: { can_read: true, can_write: false, write_mode: "none" },
        }),
      ],
      messagesByUrn: {},
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["wechat"]}
          selectedUrn={urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      await waitFor(() => screen.getByTestId("readonly-badge"));
      expect(screen.getByTestId("readonly-badge").textContent).toContain("read-only");
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Writable source send flow", () => {
  it("submits actions/request with idempotency_key + CSRF, then opens the Approval Modal", async () => {
    const urn = "op://demo/conversation/w-1";
    const gw = await startMock({
      conversations: [
        makeConversation({
          urn,
          native_id: "w-1",
          title: "Writable chat",
          capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
        }),
      ],
      messagesByUrn: { [urn]: [makeMessage(urn, "hi there")] },
    });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-in-memory-123");
    try {
      let opened: ApprovalRecord | null = null;
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={(a) => {
            opened = a;
          }}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      // Writable → no banner, composer enabled.
      await waitFor(() => expect(screen.getByTestId("thread-title").textContent).toContain("Writable chat"));
      expect(screen.queryByTestId("readonly-banner")).toBeNull();
      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(input.disabled).toBe(false);
      fireEvent.change(input, { target: { value: "Hello world" } });
      const send = screen.getByTestId("send-button") as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      await act(async () => {
        fireEvent.click(send);
      });

      await waitFor(() => expect(gw.requests.some((r) => r.path === "/api/v1/actions/request")).toBe(true));
      const req = gw.requests.find((r) => r.path === "/api/v1/actions/request")!;
      expect(req.method).toBe("POST");
      expect(req.csrf).toBe("csrf-in-memory-123");
      const body = req.body as Record<string, unknown>;
      expect(body.source_id).toBe("demo");
      expect(body.action).toBe("send_message");
      expect(typeof body.idempotency_key).toBe("string");
      expect((body.idempotency_key as string).length).toBeGreaterThan(8);
      expect((body.args as Record<string, unknown>).text).toBe("Hello world");

      await waitFor(() => expect(opened).not.toBeNull());
      expect(opened!.id).toBe("appr_new");
      expect(opened!.preview?.summary).toContain("Send message");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("ApprovalModal opens for approval_required and high-risk requires the confirm checkbox", async () => {
    const approval: ApprovalRecord = {
      id: "appr_high",
      source_id: "demo",
      action: "send_message",
      args: { text: "Danger" },
      risk_level: "high",
      transport: "gui",
      state: "pending_approval",
      idempotency_key: "idem-12345678",
      preview: {
        action: "send_message",
        summary: "Send message to Danger group",
        target: { title: "Danger group" },
        warnings: ["GUI transport drives a real client"],
      },
      requested_by: "web:test",
      created_at_ms: 1_735_000_000_000,
      updated_at_ms: 1_735_000_000_000,
      history: [{ at_ms: 1_735_000_000_000, from: null, to: "pending_approval" }],
    };
    expect(needsAntiMisclickGuard(approval)).toBe(true);

    const gw = await startMock({ conversations: [], messagesByUrn: {}, approvals: [approval] });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-abc");
    try {
      render(<ApprovalModal approval={approval} onClose={() => undefined} />);
      const modal = screen.getByTestId("approval-modal");
      expect(modal.textContent).toContain("Approval required");
      expect(within(modal).getByTestId("approval-summary").textContent).toContain("Send message to Danger group");
      expect(within(modal).getByTestId("approval-message-preview").textContent).toContain("Danger");
      expect(within(modal).getByTestId("approval-warnings").textContent).toContain("GUI transport");
      expect(modal.textContent).toContain("idem-12345678");

      const approveBtn = within(modal).getByTestId("approve-button") as HTMLButtonElement;
      // Anti-misclick guard: disabled until the checkbox is ticked.
      expect(approveBtn.disabled).toBe(true);
      const checkbox = within(modal).getByTestId("approval-confirm-checkbox") as HTMLInputElement;
      fireEvent.click(checkbox);
      expect(checkbox.checked).toBe(true);
      expect(approveBtn.disabled).toBe(false);

      // Approve calls the endpoint WITH CSRF and then closes.
      await act(async () => {
        fireEvent.click(approveBtn);
      });
      await waitFor(() => expect(gw.requests.some((r) => r.path === "/api/v1/approvals/appr_high/approve")).toBe(true));
      const req = gw.requests.find((r) => r.path === "/api/v1/approvals/appr_high/approve")!;
      expect(req.csrf).toBe("csrf-abc");
      expect(req.method).toBe("POST");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("low-risk http approvals do not require the guard checkbox", async () => {
    const approval: ApprovalRecord = {
      id: "appr_low",
      source_id: "demo",
      action: "mark_read",
      args: {},
      risk_level: "low",
      transport: "http",
      state: "pending_approval",
      idempotency_key: "idem-low-123",
      preview: { action: "mark_read", summary: "Mark conversation read", target: { title: "Chat" }, warnings: [] },
      requested_by: "web:test",
      created_at_ms: 1,
      updated_at_ms: 1,
      history: [{ at_ms: 1, from: null, to: "pending_approval" }],
    };
    expect(needsAntiMisclickGuard(approval)).toBe(false);
    render(<ApprovalModal approval={approval} onClose={() => undefined} />);
    expect(screen.queryByTestId("approval-confirm-checkbox")).toBeNull();
    expect((screen.getByTestId("approve-button") as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("Unified 3-column layout + channel switching", () => {
  it("switches between `all` and a specific source while keeping the same 3-column layout", async () => {
    const wechatUrn = "op://wechat/conversation/wx-1";
    const demoUrn = "op://demo/conversation/dm-1";
    const gw = await startMock({
      conversations: [
        makeConversation({
          urn: wechatUrn,
          source_id: "wechat",
          native_id: "wx-1",
          title: "WeChat Family",
          capabilities: { can_read: true, can_write: false, write_mode: "none" },
        }),
        makeConversation({
          urn: demoUrn,
          source_id: "demo",
          native_id: "dm-1",
          title: "Demo Project",
          capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
        }),
      ],
      messagesByUrn: {
        [wechatUrn]: [makeMessage(wechatUrn, "WeChat message")],
        [demoUrn]: [makeMessage(demoUrn, "Demo message")],
      },
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <AppShell
          session={{ client_type: "web", scopes: ["context:read"], csrf_token: "csrf-xyz" }}
          onSignedOut={() => undefined}
          createStreamClient={() => null}
        />,
      );
      // All Channels: both conversations visible in the same roster island.
      await waitFor(() => expect(screen.getByTestId(`conversation-${wechatUrn}`)).toBeTruthy());
      expect(screen.getByTestId(`conversation-${demoUrn}`)).toBeTruthy();
      // 3-column layout markers present.
      expect(screen.getByTestId("roster-island")).toBeTruthy();
      expect(screen.getByTestId("thread-island")).toBeTruthy();
      expect(screen.getByTestId("context-island")).toBeTruthy();
      expect(document.documentElement.dataset.channel).toBe("all");

      // Wait for the live source list to arrive (GET /api/v1/sources).
      await waitFor(() =>
        expect(gw.requests.some((r) => r.method === "GET" && r.path === "/api/v1/sources")).toBe(true),
      );
      // Open the channel menu and jump to the WeChat source.
      fireEvent.click(screen.getByTestId("channel-switcher"));
      await waitFor(() => screen.getByTestId("channel-menu"));
      await waitFor(() => screen.getByTestId("channel-option-wechat"));
      await act(async () => {
        fireEvent.click(screen.getByTestId("channel-option-wechat"));
      });
      // Channel aura updates; only wechat conversations remain in the SAME layout.
      await waitFor(() => expect(document.documentElement.dataset.channel).toBe("wechat"));
      await waitFor(() => expect(screen.queryByTestId(`conversation-${demoUrn}`)).toBeNull());
      expect(screen.getByTestId(`conversation-${wechatUrn}`)).toBeTruthy();
      expect(screen.getByTestId("roster-island")).toBeTruthy();
      expect(screen.getByTestId("thread-island")).toBeTruthy();
      expect(screen.getByTestId("context-island")).toBeTruthy();

      // The wechat view shows the read-only lock banner once its conversation is selected.
      await waitFor(() => expect(screen.getByTestId("readonly-banner")).toBeTruthy());
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);

      // Switch back to All Channels via the ⌘K palette → unified view restored.
      fireEvent.click(screen.getByTestId("palette-trigger"));
      await waitFor(() => screen.getByTestId("command-palette"));
      await act(async () => {
        fireEvent.click(screen.getByTestId("command-channel-all"));
      });
      await waitFor(() => expect(document.documentElement.dataset.channel).toBe("all"));
      await waitFor(() => expect(screen.getByTestId(`conversation-${demoUrn}`)).toBeTruthy());

      // The conversation list request carried the source filter.
      expect(gw.requests.some((r) => r.path === "/api/v1/conversations?limit=200&source_id=wechat")).toBe(true);
    } finally {
      restore();
      await gw.close();
    }
  });

  it("renders the Dynamic Island and stream state, adapting to stream status", async () => {
    const gw = await startMock({ conversations: [], messagesByUrn: {} });
    const restore = bindFetch(gw.url);
    try {
      const { StreamClient } = await import("../src/api/stream");
      const fake = new StreamClient({
        createEventSource: () => ({
          close: () => undefined,
          onopen: null,
          onerror: null,
          onmessage: null,
          addEventListener: () => undefined,
        }),
      });
      render(
        <AppShell
          session={{ client_type: "web", scopes: ["context:read"] }}
          onSignedOut={() => undefined}
          createStreamClient={() => fake}
        />,
      );
      const island = await waitFor(() => screen.getByTestId("dynamic-island"));
      expect(island).toBeTruthy();
      expect(screen.getByTestId("stream-status").textContent).toBe("Connecting");
      // Click the island opens the health popover.
      await act(async () => {
        fireEvent.click(island);
      });
      expect(screen.getByTestId("health-popover")).toBeTruthy();
      expect(screen.getByTestId("health-stream").textContent).toBe("Connecting");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("fails closed when GET /api/v1/approvals/:id fails (never synthesizes downgraded medium/http modal)", async () => {
    const writableConv = {
      urn: "op://demo/conversation/c1",
      source_id: "demo",
      native_id: "c1",
      title: "Demo Chat",
      kind: "dm",
      updated_at_ms: 1700000000000,
      unread_count: 0,
      muted: false,
      pinned: false,
      capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    };
    const gw = await startMock({
      conversations: [writableConv],
      messagesByUrn: { [writableConv.urn]: [] },
      failApprovalFetch: true,
    });
    const restore = bindFetch(gw.url);
    const openedApprovals: ApprovalRecord[] = [];
    setCsrfToken("opc_test_csrf");
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={writableConv.urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={(a) => openedApprovals.push(a)}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const input = await waitFor(() => screen.getByTestId("composer-input"));
      fireEvent.change(input, { target: { value: "hello high risk" } });
      await act(async () => {
        fireEvent.click(screen.getByTestId("send-button"));
      });
      await waitFor(() => expect(screen.getByTestId("composer-error")).toBeTruthy());
      expect(openedApprovals).toHaveLength(0);
      expect(screen.getByTestId("composer-error").textContent).toContain("Approvals tab");
    } finally {
      setCsrfToken(null);
      restore();
      await gw.close();
    }
  });

  it("renders DESC gateway messages in chronological order (oldest top, newest bottom) and passes source_id", async () => {
    const conv = {
      urn: "op://demo/conversation/c-order",
      source_id: "demo",
      native_id: "c-order",
      title: "Chrono Chat",
      kind: "dm",
      updated_at_ms: 1700000003000,
      unread_count: 0,
      muted: false,
      pinned: false,
      capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    };
    const gw = await startMock({
      conversations: [conv],
      // Gateway returns newest-first (DESC)
      messagesByUrn: {
        [conv.urn]: [
          {
            urn: "op://demo/message/m3",
            conversation_urn: conv.urn,
            source_id: "demo",
            native_id: "m3",
            sender: { id: "u1", name: "Alice" },
            is_mine: false,
            timestamp_ms: 1700000003000,
            content_type: "text",
            text: "third newest",
            status: "normal",
          },
          {
            urn: "op://demo/message/m1",
            conversation_urn: conv.urn,
            source_id: "demo",
            native_id: "m1",
            sender: { id: "u1", name: "Alice" },
            is_mine: false,
            timestamp_ms: 1700000001000,
            content_type: "text",
            text: "first oldest",
            status: "normal",
          },
        ],
      },
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={conv.urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const rendered = await waitFor(() => {
        const items = screen.getAllByTestId("message-text");
        expect(items).toHaveLength(2);
        return items;
      });
      expect(rendered[0]!.textContent).toBe("first oldest");
      expect(rendered[1]!.textContent).toBe("third newest");
      expect(
        gw.requests.some((r) => r.path.includes("/messages?") && r.path.includes("source_id=demo")),
      ).toBe(true);
    } finally {
      restore();
      await gw.close();
    }
  });

  it("preserves CSRF token during AppShell signOut so logout carries X-CSRF-Token", async () => {
    const { getCsrfToken } = await import("../src/api/session");
    const gw = await startMock({ conversations: [], messagesByUrn: {} });
    const restore = bindFetch(gw.url);
    setCsrfToken("opc_logout_csrf");
    let csrfDuringSignOut: string | null = null;
    try {
      render(
        <AppShell
          session={{ client_type: "web", scopes: ["context:read"] }}
          onSignedOut={() => {
            csrfDuringSignOut = getCsrfToken();
          }}
          createStreamClient={() => null}
        />,
      );
      const btn = await waitFor(() => screen.getByRole("button", { name: /sign out/i }));
      fireEvent.click(btn);
      expect(csrfDuringSignOut).toBe("opc_logout_csrf");
    } finally {
      setCsrfToken(null);
      restore();
      await gw.close();
    }
  });
});

describe("Phase 6A rich media attachments + interactive cards in message bubbles", () => {
  it("renders image thumbnails, a file chip and a structured card inside the bubble", async () => {
    const conv = makeConversation({ urn: "op://demo/conversation/c-media", native_id: "c-media", title: "Media Chat" });
    const card = {
      label: "卡片",
      title: "Deploy finished",
      subtitle: "prod",
      template: "green",
      tags: [{ text: "OK", color: "green" }],
      summary: "",
      blocks: [
        {
          type: "text",
          runs: [
            { text: "All " },
            { text: "green", style: "bold" },
            { text: "Docs", style: "link", url: "https://example.com/docs" },
            { text: "Evil", style: "link", url: "javascript:alert(1)" },
          ],
        },
        { type: "table", header: ["Name", "Score"], rows: [[[{ text: "Alice" }], [{ text: "10" }]]] },
        { type: "actions", buttons: [{ text: "Open", url: "https://example.com/open" }, { text: "Bad", url: "javascript:alert(1)" }] },
      ],
    };
    const gw = await startMock({
      conversations: [conv],
      messagesByUrn: {
        [conv.urn]: [
          {
            urn: "op://demo/message/m-media",
            conversation_urn: conv.urn,
            source_id: "demo",
            native_id: "m-media",
            sender: { id: "u1", name: "Alice" },
            is_mine: false,
            timestamp_ms: 1700000001000,
            content_type: "card",
            text: "Deploy finished",
            status: "normal",
            attachments: [
              { id: "ImgKey12345", kind: "image", urn: "op://demo/media/images/ImgKey12345", name: "shot.png", fetchable: true },
              { id: "f1", kind: "file", name: "report.pdf", size_bytes: 2048, fetchable: false },
            ],
            ext: { demo: { card } },
          },
        ],
      },
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={conv.urn}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const messages = await waitFor(() => {
        const items = screen.getAllByTestId("message");
        expect(items).toHaveLength(1);
        return items;
      });
      expect(within(messages[0]!).getByTestId("interactive-card")).toBeTruthy();
      expect(within(messages[0]!).getByTestId("attachment-image")).toBeTruthy();
      const fileChip = within(messages[0]!).getByTestId("attachment-file");
      expect(fileChip.textContent).toContain("report.pdf");
      expect(fileChip.textContent).toContain("2.0 KB");
      // Card has exactly one safe anchor (https); the javascript: button is inert.
      const anchors = within(messages[0]!).getAllByRole("link");
      for (const a of anchors) {
        expect(a.getAttribute("href") ?? "").not.toMatch(/^javascript:/);
      }
    } finally {
      restore();
      await gw.close();
    }
  });
});
