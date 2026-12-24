/**
 * UI restoration & P0 regression tests (1:1 legacy design system parity):
 *
 *  1. Topbar: legacy 3-column `.topbar` with brand-switcher (飞 / 微 / 全),
 *     3-space segmented `.tabs` (`消息空间` / `情报中心` / `分身引擎`),
 *     centered `.dynamic-island`, and right `.chrome-btn` (`指令 ⌘K`,
 *     `浅色/深色`, `偏好`).
 *  2. Roster: legacy `.scope` pill + `.find` search & `未读` chip, red corner
 *     unread badge `.count-badge.ava-badge` on `.chat-ava-wrap`, clean 2-line
 *     rows, and `.roster-footer-bar` (`本地镜像实时守护中` + `运行态 ›`).
 *  3. Thread: clean `.thread-head` (no `op://` URN or raw English pills),
 *     conditional `.dock-reveal-btn.right-reveal` ONLY `.visible` when right
 *     island is collapsed, centered `.system-pill` for system messages,
 *     localized non-text badges, right-aligned `.msg.mine`.
 *  4. Context island: `.ctx-card` collapsible `<details className="ctx-topic-fold">`,
 *     internal/noise tag filter (`origin:*`, `kind:*`, `curator`, `img_v3_*`),
 *     `立即分析本会话`, `✦ 分享上下文到 Agent`, `按时间范围历史补分析`.
 *  5. Intelligence Center (`情报中心`): legacy `.analysis-top-island` + 2-column
 *     `.analysis-layout` (`.analysis-sidebar` + `.analysis-workspace`) +
 *     mutually exclusive sub-views + `TopicGraph` P0 regressions (single-toggle
 *     person pointer+click, non-lollipop disconnected people layout).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AppShell } from "../src/components/AppShell";
import { Workbench } from "../src/components/Workbench";
import { GraphView } from "../src/components/GraphView";
import { TopicGraphView, buildClusterGraph, layout, wrapTitle, nearPoint } from "../src/components/TopicGraph";
import { setCsrfToken } from "../src/api/session";
import type { TopicGraph } from "../src/api/types";

interface MockData {
  conversations: Array<Record<string, unknown>>;
  messagesByUrn: Record<string, Array<Record<string, unknown>>>;
  memories?: Array<Record<string, unknown>>;
  graph?: { nodes: unknown[]; edges: unknown[]; updatedAtMs?: number };
  sources?: Array<Record<string, unknown>>;
}

async function startMock(data: MockData): Promise<{ url: string; close: () => Promise<void>; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const ok = (d: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: d, meta: { server_ts_ms: Date.now() } }));
      };
      const p = url.pathname;
      if (p === "/api/v1/conversations") ok({ items: data.conversations, has_more: false });
      else if (p.startsWith("/api/v1/conversations/") && p.endsWith("/messages")) {
        const urn = decodeURIComponent(p.slice("/api/v1/conversations/".length, -"/messages".length));
        ok({ items: data.messagesByUrn[urn] ?? [], has_more: false });
      } else if (p === "/api/v1/memories") ok({ items: data.memories ?? [], has_more: false });
      else if (p === "/api/v1/graph") ok(data.graph ?? { nodes: [], edges: [], updatedAtMs: 0 });
      else if (p === "/api/v1/sources") ok({ items: data.sources ?? [{ source_id: "wechat" }, { source_id: "demo" }] });
      else if (p === "/api/v1/approvals") ok({ items: [] });
      else if (p === "/api/v1/health") ok({ status: "ok", sources: 2, plugins: 0 });
      else ok({});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${addr.port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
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

const CONV_A = "op://demo/conversation/conv-a";
const CONV_W = "op://wechat/conversation/wx-1";

function conv(overrides: Record<string, unknown>) {
  return {
    urn: CONV_A,
    source_id: "demo",
    native_id: "conv-a",
    title: "项目讨论群",
    kind: "group",
    updated_at_ms: new Date(2024, 4, 20, 9, 5).getTime(),
    unread_count: 0,
    muted: false,
    pinned: false,
    last_message_preview: "这是一条很长很长的最后消息预览内容，用来验证单行截断并且不会撑破布局的小尾巴",
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    ...overrides,
  };
}

function msg(convUrn: string, overrides: Record<string, unknown> = {}) {
  return {
    urn: `op://demo/message/${Math.random().toString(36).slice(2)}`,
    conversation_urn: convUrn,
    source_id: "demo",
    native_id: "m",
    sender: { id: "u-1", name: "Alice" },
    is_mine: false,
    timestamp_ms: new Date(2024, 4, 20, 9, 10).getTime(),
    content_type: "text",
    text: "hello",
    status: "normal",
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  setCsrfToken(null);
});

describe("Defect 1 — Legacy Topbar & channel switcher", () => {
  it("renders legacy 3-space segmented tabs (消息空间 / 情报中心 / 分身引擎) and top-right 指令 / 浅色 / 偏好", async () => {
    const gw = await startMock({ conversations: [], messagesByUrn: {} });
    const restore = bindFetch(gw.url);
    try {
      render(<AppShell session={{ client_type: "web", scopes: ["context:read"] }} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await waitFor(() => screen.getByTestId("tab-messages"));
      const tabs = screen.getByRole("tablist", { name: "功能分区" });
      const labels = within(tabs).getAllByRole("tab").map((t) => t.textContent ?? "");
      expect(labels).toEqual(["消息空间", "情报中心", "分身引擎"]);
      expect(screen.getByTestId("palette-trigger").textContent).toContain("指令");
      expect(screen.getByTestId("tab-control").textContent?.trim()).toBe("偏好");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("channel popover shows colored glyph badges (全 / 微) + status tags driven by /sources", async () => {
    const gw = await startMock({
      conversations: [],
      messagesByUrn: {},
      sources: [{ source_id: "wechat" }, { source_id: "demo" }],
    });
    const restore = bindFetch(gw.url);
    try {
      render(<AppShell session={{ client_type: "web", scopes: ["context:read"] }} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await waitFor(() => screen.getByTestId("channel-switcher"));
      await waitFor(() => expect(gw.requests.some((r) => r === "GET /api/v1/sources")).toBe(true));
      await act(async () => {
        fireEvent.click(screen.getByTestId("channel-switcher"));
      });
      const menu = await waitFor(() => screen.getByTestId("channel-menu"));
      const all = within(menu).getByTestId("channel-option-all");
      expect(within(all).getByText("全")).toBeTruthy();
      expect(all.textContent).toContain("聚合");
      const wx = within(menu).getByTestId("channel-option-wechat");
      expect(within(wx).getByText("微")).toBeTruthy();
      expect(wx.textContent).toContain("微信 · WeChat");
      const demo = within(menu).getByTestId("channel-option-demo");
      expect(demo.textContent).toContain("demo");
      expect(demo.textContent).toContain("已连接");
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Defect 2 — Left roster island", () => {
  it("renders legacy .scope + .find bar, red avatar corner unread badge, and .roster-footer-bar", async () => {
    const gw = await startMock({
      conversations: [
        conv({ urn: CONV_A, title: "项目讨论群", unread_count: 3 }),
        conv({ urn: CONV_W, source_id: "wechat", native_id: "wx-1", title: "家庭群", kind: "dm", unread_count: 0 }),
      ],
      messagesByUrn: {},
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo", "wechat"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
          onOpenControl={() => undefined}
        />,
      );
      await waitFor(() => screen.getByTestId(`conversation-${CONV_A}`));
      expect(screen.getByTestId("kind-filter-all").textContent).toContain("全部");
      expect(screen.getByTestId("kind-filter-all").textContent).toContain("2");
      expect(screen.getByTestId("kind-filter-dm").textContent).toContain("私聊");
      expect(screen.getByTestId("kind-filter-group").textContent).toContain("群聊");
      expect(screen.getByTestId("kind-filter-unread").textContent).toContain("未读");

      const row = screen.getByTestId(`conversation-${CONV_A}`);
      expect(row.textContent).toContain("这是一条很长很长");
      const badge = within(row).getByTestId("unread-badge");
      expect(badge.textContent).toBe("3");
      expect(badge.className).toContain("ava-badge");
      expect(row.querySelector(".source-inline-dot")).not.toBeNull();

      const foot = row.closest(".roster")!.querySelector(".roster-footer-bar")!;
      expect(foot.textContent).toContain("本地镜像实时守护中");
      expect(screen.getByTestId("roster-runtime").textContent).toContain("运行态");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("omits source tags in single-channel mode", async () => {
    const gw = await startMock({
      conversations: [conv({ urn: CONV_A, title: "单频道群" })],
      messagesByUrn: {},
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="demo"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const row = await waitFor(() => screen.getByTestId(`conversation-${CONV_A}`));
      expect(row.querySelector(".source-inline-pill")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("roster `运行态 ›` switches to the Control/Preferences view", async () => {
    const gw = await startMock({
      conversations: [conv({ urn: CONV_A, title: "会话" })],
      messagesByUrn: { [CONV_A]: [] },
    });
    const restore = bindFetch(gw.url);
    try {
      render(<AppShell session={{ client_type: "web", scopes: ["context:read"] }} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await waitFor(() => screen.getByTestId("roster-runtime"));
      await act(async () => {
        fireEvent.click(screen.getByTestId("roster-runtime"));
      });
      await waitFor(() => expect(screen.getByTestId("control-center")).toBeTruthy());
      expect(screen.getByTestId("tab-control").getAttribute("aria-current")).toBe("page");
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Defect 3 — Center thread island", () => {
  it("clean header without op:// URN, and right-reveal button is only .visible when rightCollapsed=true", async () => {
    const gw = await startMock({ conversations: [conv({ urn: CONV_A, title: "项目讨论群" })], messagesByUrn: { [CONV_A]: [] } });
    const restore = bindFetch(gw.url);
    try {
      const { rerender } = render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
          rightCollapsed={false}
          onToggleRight={() => undefined}
        />,
      );
      const head = (await waitFor(() => screen.getByTestId("thread-title"))).closest(".thread-head")!;
      expect(head.textContent).not.toContain("op://");
      expect(head.textContent).not.toMatch(/\bgroup\b/);
      expect(within(head as HTMLElement).getByTestId("agent-chat-toggle").textContent).toContain("AI 对话");
      expect(within(head as HTMLElement).getByTestId("zen-toggle").textContent).toContain("专注模式");
      expect(within(head as HTMLElement).getByTestId("rail-toggle").className).not.toContain("visible");

      rerender(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
          rightCollapsed={true}
          onToggleRight={() => undefined}
        />,
      );
      expect(within(head as HTMLElement).getByTestId("rail-toggle").className).toContain("visible");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("system messages render as a centered pill; mine is right-aligned; no raw English badges", async () => {
    const gw = await startMock({
      conversations: [conv({ urn: CONV_A, title: "系统测试群" })],
      messagesByUrn: {
        [CONV_A]: [
          msg(CONV_A, { urn: "op://demo/message/sys", content_type: "system", text: "你已加入群聊", is_mine: false }),
          msg(CONV_A, { urn: "op://demo/message/me", content_type: "text", text: "我的回复", is_mine: true }),
          msg(CONV_A, { urn: "op://demo/message/audio", content_type: "audio", text: "[语音]" }),
          msg(CONV_A, { urn: "op://demo/message/other", content_type: "other", text: "未知类型" }),
        ],
      },
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const sys = await waitFor(() => screen.getByTestId("system-message"));
      expect(sys.className).toContain("system");
      expect(sys.textContent).toContain("你已加入群聊");
      expect(sys.querySelector(".avatar")).toBeNull();
      expect(sys.querySelector(".msg-meta")).toBeNull();
      expect(sys.querySelector(".bubble")).toBeNull();

      const mine = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/me")!;
      expect(mine.className).toContain("mine");

      const audioMsg = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/audio")!;
      expect(within(audioMsg).getByTestId("content-type-badge").textContent).toBe("语音");

      const otherMsg = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/other")!;
      expect(within(otherMsg).queryByTestId("content-type-badge")).toBeNull();
      expect(screen.queryByText("other")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Defect 4 — Right context island & noise tag filtering", () => {
  it("filters internal/noise tags, strips URN/Digest prefixes, and renders legacy ctx cards", async () => {
    const gw = await startMock({
      conversations: [conv({ urn: CONV_A, title: "项目讨论群" })],
      messagesByUrn: { [CONV_A]: [] },
      memories: [
        {
          urn: "op://demo/memory/m1",
          source_id: "demo",
          kind: "summary",
          title: "Digest batch_1_abc: 本周进展",
          text: "[op://demo/conversation/conv-a] 完成了一个里程碑",
          timestamp_ms: Date.now() - 60_000,
          tags: ["roadmap", "origin:demo", "kind:summary", "curator", "img_v3_0218l_38c89b90", "enterprise_12345"],
        },
      ],
    });
    const restore = bindFetch(gw.url);
    try {
      render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      const island = await waitFor(() => screen.getByTestId("context-island"));
      await waitFor(() => screen.getByTestId("context-topics"));
      const topics = screen.getByTestId("context-topics").textContent ?? "";
      expect(topics).toContain("#roadmap");
      expect(topics).not.toContain("origin:demo");
      expect(topics).not.toContain("kind:summary");
      expect(topics).not.toContain("curator");
      expect(topics).not.toContain("img_v3_");
      expect(topics).not.toContain("enterprise_");

      const text = island.textContent ?? "";
      expect(text).not.toContain("op://");
      expect(text).toContain("本会话最新话题");
      expect(text).toContain("本周进展");
      expect(text).toContain("立即分析本会话");
      expect(text).toContain("分享上下文到 Agent");
      expect(screen.getByTestId("ask-agent-toggle")).toBeTruthy();
    } finally {
      restore();
      await gw.close();
    }
  });
});

// ---------------------------------------------------------------------------

const SAMPLE_GRAPH: TopicGraph = {
  nodes: [
    ...Array.from({ length: 24 }, (_, i) => ({
      id: `topic:t${i + 1}`,
      kind: "topic",
      label: `话题 ${i + 1}`,
      sourceIds: i % 3 === 0 ? ["wechat", "demo"] : ["demo"],
      weight: 30 - i,
      firstSeenMs: 1,
      lastSeenMs: 2,
    })),
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `person:p${i + 1}`,
      kind: "person",
      label: `成员 ${i + 1}`,
      sourceIds: ["demo"],
      actorId: `person:p${i + 1}`,
      weight: 20 - (i % 15),
      firstSeenMs: 1,
      lastSeenMs: 2,
    })),
  ],
  edges: Array.from({ length: 120 }, (_, i) => ({
    id: `e${i}`,
    from: `person:p${(i % 50) + 1}`,
    to: `topic:t${(i % 24) + 1}`,
    kind: "discusses",
    weight: 1,
    sourceIds: ["demo"],
    firstSeenMs: 1,
    lastSeenMs: 2,
  })),
  updatedAtMs: 1,
};

describe("Defect 5 — Legacy Intelligence Center + TopicGraph P0 regressions", () => {
  it("GraphView renders legacy .analysis-layout with sidebar + mutually exclusive sub-views", async () => {
    const gw = await startMock({ conversations: [conv({ urn: CONV_A, title: "讨论群" })], messagesByUrn: {}, graph: SAMPLE_GRAPH as unknown as { nodes: unknown[]; edges: unknown[] } });
    const restore = bindFetch(gw.url);
    try {
      render(<GraphView onToast={() => undefined} refreshTick={0} />);
      await waitFor(() => screen.getByTestId("graph-subtabs"));
      expect(screen.getByText("按会话聚合")).toBeTruthy();
      expect(screen.getByTestId("graph-subview-graph")).toBeTruthy();
      expect(screen.queryByTestId("graph-subview-memories")).toBeNull();
      expect(screen.queryByTestId("analysis-panel")).toBeNull();

      fireEvent.click(screen.getByTestId("graph-subtab-memories"));
      await waitFor(() => screen.getByTestId("graph-subview-memories"));
      expect(screen.queryByTestId("graph-subview-graph")).toBeNull();

      fireEvent.click(screen.getByTestId("graph-subtab-analysis"));
      await waitFor(() => screen.getByTestId("analysis-panel"));
      expect(screen.queryByTestId("graph-subview-memories")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("TopicGraph person node pointer-down + pointer-up + click toggles selection ONCE (not twice)", () => {
    const selected: Array<string | null> = [];
    const graph: TopicGraph = {
      nodes: [
        { id: "topic:t1", kind: "topic", label: "冷启动", sourceIds: ["demo"], weight: 5, firstSeenMs: 1, lastSeenMs: 2 },
        { id: "person:p1", kind: "person", label: "林溪", sourceIds: ["demo"], weight: 3, firstSeenMs: 1, lastSeenMs: 2 },
      ],
      edges: [{ id: "e1", from: "person:p1", to: "topic:t1", kind: "discusses", weight: 3, sourceIds: ["demo"], firstSeenMs: 1, lastSeenMs: 2 }],
      updatedAtMs: 1,
    };
    render(
      <TopicGraphView
        graph={graph}
        selectedNodeId={null}
        onSelectNode={(n) => selected.push(n?.id ?? null)}
      />,
    );
    const person = document.querySelector("[data-graph-person]") as Element;
    expect(person).toBeTruthy();
    fireEvent.pointerDown(person, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(person, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.click(person);
    // Selection should fire once on pointerUp, and the subsequent synthetic click must be suppressed.
    expect(selected).toHaveLength(1);
    expect(selected[0]).toBeTruthy();
  });

  it("TopicGraph filters disconnected people and keeps compact aspect ratio (no vertical lollipop stick)", () => {
    const graph: TopicGraph = {
      nodes: [
        { id: "topic:t1", kind: "topic", label: "性能排查", sourceIds: ["demo"], weight: 10, firstSeenMs: 1, lastSeenMs: 2 },
        { id: "person:p1", kind: "person", label: "林溪", sourceIds: ["demo"], weight: 5, firstSeenMs: 1, lastSeenMs: 2 },
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `person:orphan_${i}`,
          kind: "person",
          label: `路人${i}`,
          sourceIds: ["demo"],
          weight: 1,
          firstSeenMs: 1,
          lastSeenMs: 2,
        })),
      ],
      edges: [{ id: "e1", from: "person:p1", to: "topic:t1", kind: "discusses", weight: 5, sourceIds: ["demo"], firstSeenMs: 1, lastSeenMs: 2 }],
      updatedAtMs: 1,
    };
    const data = buildClusterGraph(graph, 20, 36);
    // Only the connected person is kept when topics exist.
    expect(data.people).toHaveLength(1);
    expect(data.people[0]?.author).toBe("林溪");
    const res = layout(data);
    expect(res.height).toBeLessThan(900);
  });

  it("cluster layout helpers match the legacy cluster-graph.js mechanics", () => {
    expect(wrapTitle("这是一个非常非常长的话题标题需要换行")).toEqual(["这是一个非常非常长", "的话题标题需要换行"]);
    expect(wrapTitle("短标题")).toEqual(["短标题"]);
    expect(nearPoint(0, 0, () => true)).not.toBeNull();
    const data = buildClusterGraph(SAMPLE_GRAPH, 20, 36);
    expect(data.topics).toHaveLength(20);
    expect(data.people.length).toBeLessThanOrEqual(36);
    const l = layout(data);
    for (const p of l.people) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.y).toBeGreaterThan(0);
    }
  });
});
