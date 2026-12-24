/**
 * UI restoration tests (1:1 legacy design system parity):
 *
 *  1. Topbar: channel popover shows the legacy colored glyph badges (飞 / 微 / 全)
 *     + status tags, single-row segmented space tabs (消息空间 / 情报中心 /
 *     审批与自动化 / 插件与计划), compact `退出登录` button (never a bulky
 *     `本地会话 · 退出登录` pill).
 *  2. Roster: single-line filter bar (全部 N / 私聊 / 群聊 / 未读), clean
 *     single-line preview rows, no raw source tag in single-channel mode,
 *     roster footer `● 本地镜像实时守护中` + `运行态 ›` switching to control.
 *  3. Thread: clean header (no `op://` URN / raw `group` / raw source pills),
 *     `AI 对话` + `专注模式` + rail toggle; system messages render as a centered
 *     pill with NO avatar / sender / white bubble; own messages right-aligned;
 *     non-text content badges localized Chinese only (`other`/`audio` never
 *     leak as raw English).
 *  4. Context island: no debug table (URN / 来源 / 写入模式 / 能力), sleek
 *     status strip + topic pills + memory cards + ask box.
 *  5. GraphView: three mutually exclusive segmented sub-tabs; cluster graph
 *     inspector renders overview stats + ranked lists; TopicGraph caps to the
 *     top 20 topics / 36 people and uses the legacy badge + avatar mechanics.
 *  6. No `dangerouslySetInnerHTML` anywhere (covered by security.test).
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

describe("Defect 1 — Topbar & channel switcher", () => {
  it("renders one-row segmented space tabs with the legacy labels and a compact sign-out", async () => {
    const gw = await startMock({ conversations: [], messagesByUrn: {} });
    const restore = bindFetch(gw.url);
    try {
      render(<AppShell session={{ client_type: "web", scopes: ["context:read"] }} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await waitFor(() => screen.getByTestId("tab-messages"));
      const tabs = screen.getByRole("tablist", { name: "功能分区" });
      const labels = within(tabs).getAllByRole("tab").map((t) => t.textContent ?? "");
      expect(labels.some((l) => l.includes("消息空间"))).toBe(true);
      expect(labels.some((l) => l.includes("情报中心"))).toBe(true);
      expect(labels.some((l) => l.includes("审批与自动化"))).toBe(true);
      expect(labels.some((l) => l.includes("插件与计划"))).toBe(true);
      // Compact sign-out: never the bulky `本地会话 · 退出登录` pill.
      const signOut = await waitFor(() => screen.getByTestId("signout-button"));
      expect(signOut.textContent?.trim()).toBe("退出登录");
      expect(signOut.textContent).not.toContain("本地会话");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("channel popover shows colored glyph badges (全 / 微 / 飞) + status tags driven by /sources", async () => {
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
      // The first known source uses the 飞 glyph; a custom plugin falls back to its initial.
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
  it("renders a single-line filter bar, clean single-line previews and the legacy footer", async () => {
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
      // Filter bar has exactly 全部 / 私聊 / 群聊 / 未读 on one row.
      const allBtn = screen.getByTestId("kind-filter-all");
      expect(allBtn.textContent).toContain("全部");
      expect(allBtn.textContent).toContain("2");
      expect(screen.getByTestId("kind-filter-dm").textContent).toContain("私聊");
      expect(screen.getByTestId("kind-filter-group").textContent).toContain("群聊");
      expect(screen.getByTestId("kind-filter-unread").textContent).toContain("未读");
      // Roster rows: clean preview + unread pill, and cross-source mode shows a tiny inline dot (not a bulky tag row).
      const row = screen.getByTestId(`conversation-${CONV_A}`);
      expect(row.textContent).toContain("这是一条很长很长");
      expect(within(row).getByTestId("unread-badge").textContent).toBe("3");
      expect(row.querySelector(".wb-chat-meta .wb-source-dot")).not.toBeNull();
      // Roster footer bar: 本地镜像实时守护中 + 运行态 ›
      const foot = row.closest(".wb-island")!.querySelector(".wb-roster-foot")!;
      expect(foot.textContent).toContain("本地镜像实时守护中");
      const runtime = screen.getByTestId("roster-runtime");
      expect(runtime.textContent).toContain("运行态");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("omits the source tag in single-channel mode", async () => {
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
      expect(row.querySelector(".wb-source-inline")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("roster `运行态 ›` switches to the Plugins/Control space", async () => {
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
      expect(screen.getByTestId("tab-control").getAttribute("aria-selected")).toBe("true");
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Defect 3 — Center thread island", () => {
  it("clean header: no op:// URN, no raw `group` / source pill; actions = AI 对话 / 专注模式 / rail toggle", async () => {
    const gw = await startMock({ conversations: [conv({ urn: CONV_A, title: "项目讨论群" })], messagesByUrn: { [CONV_A]: [] } });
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
          onToggleRight={() => undefined}
        />,
      );
      const head = (await waitFor(() => screen.getByTestId("thread-title"))).closest(".wb-thread-head")!;
      expect(head.textContent).not.toContain("op://");
      expect(head.textContent).not.toMatch(/\bgroup\b/);
      expect(head.querySelector('[data-testid="thread-urn"]')).toBeNull();
      expect(within(head as HTMLElement).getByTestId("agent-chat-toggle").textContent).toContain("AI 对话");
      expect(within(head as HTMLElement).getByTestId("zen-toggle").textContent).toContain("专注模式");
      expect(within(head as HTMLElement).getByTestId("rail-toggle")).toBeTruthy();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("system messages render as a centered pill with no avatar/sender/bubble; mine is right-aligned; no raw English badges", async () => {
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
      expect(sys.querySelector(".wb-avatar")).toBeNull();
      expect(sys.querySelector(".wb-msg-meta")).toBeNull();
      expect(sys.querySelector(".wb-bubble")).toBeNull();
      // Own message is right-aligned (`mine`).
      const mine = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/me")!;
      expect(mine.className).toContain("mine");
      // Audio badge is localized Chinese (语音), not raw `audio`.
      const audioMsg = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/audio")!;
      const badge = within(audioMsg).getByTestId("content-type-badge");
      expect(badge.textContent).toBe("语音");
      // `other` content type shows NO raw English badge at all.
      const otherMsg = screen.getAllByTestId("message").find((m) => m.getAttribute("data-message-urn") === "op://demo/message/other")!;
      expect(within(otherMsg).queryByTestId("content-type-badge")).toBeNull();
      expect(screen.queryByText("other")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("专注模式 collapses both side islands (zen mode)", async () => {
    const gw = await startMock({ conversations: [conv({ urn: CONV_A, title: "会话" })], messagesByUrn: { [CONV_A]: [] } });
    const restore = bindFetch(gw.url);
    try {
      let left = false;
      let right = false;
      const { rerender } = render(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
          leftCollapsed={left}
          rightCollapsed={right}
          onToggleLeft={() => {
            left = !left;
          }}
          onToggleRight={() => {
            right = !right;
          }}
        />,
      );
      await waitFor(() => screen.getByTestId("zen-toggle"));
      await act(async () => {
        fireEvent.click(screen.getByTestId("zen-toggle"));
      });
      expect(left).toBe(true);
      expect(right).toBe(true);
      rerender(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={CONV_A}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
          leftCollapsed={left}
          rightCollapsed={right}
        />,
      );
      expect(screen.getByTestId("roster-island").className).toContain("collapsed");
      expect(screen.getByTestId("context-island").className).toContain("collapsed");
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("Defect 4 — Right context island", () => {
  it("has no debug table (URN / 来源 / 写入模式 / 能力), shows a sleek status strip + memories + ask box", async () => {
    const gw = await startMock({
      conversations: [conv({ urn: CONV_A, title: "项目讨论群" })],
      messagesByUrn: { [CONV_A]: [] },
      memories: [
        { urn: "op://demo/memory/m1", source_id: "demo", kind: "summary", title: "本周进展", text: "完成了一个里程碑", timestamp_ms: Date.now() - 60_000, tags: ["roadmap"] },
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
      await waitFor(() => screen.getByTestId("context-status-line"));
      const text = island.textContent ?? "";
      expect(text).not.toContain("op://");
      expect(text).not.toContain("写入模式");
      expect(text).not.toContain("能力");
      // Status strip: `群聊 · 可写需审批`
      const strip = screen.getByTestId("context-status-line");
      expect(strip.textContent).toContain("群聊");
      expect(strip.textContent).toContain("可写需审批");
      // Memory card + ask box title.
      expect(text).toContain("相关记忆与洞察");
      expect(text).toContain("向 AI 提问");
      expect(await waitFor(() => screen.getByTestId("ask-agent-toggle"))).toBeTruthy();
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

describe("Defect 5 — Intelligence & Graph layout + cluster-graph port", () => {
  it("GraphView renders mutually exclusive segmented sub-tabs with zero overlap", async () => {
    const gw = await startMock({ conversations: [], messagesByUrn: {}, graph: SAMPLE_GRAPH as unknown as { nodes: unknown[]; edges: unknown[] } });
    const restore = bindFetch(gw.url);
    try {
      render(<GraphView onToast={() => undefined} refreshTick={0} />);
      await waitFor(() => screen.getByTestId("graph-subtabs"));
      const tabs = within(screen.getByTestId("graph-subtabs")).getAllByRole("tab");
      expect(tabs.map((t) => t.textContent)).toEqual(["聚类关系图", "记忆与话题纪要", "历史回填与自定义分析"]);
      // Default = graph sub-view, only one sub-view mounted at a time.
      expect(screen.getByTestId("graph-subview-graph")).toBeTruthy();
      expect(screen.queryByTestId("graph-subview-memories")).toBeNull();
      expect(screen.queryByTestId("analysis-panel")).toBeNull();

      fireEvent.click(screen.getByTestId("graph-subtab-memories"));
      await waitFor(() => screen.getByTestId("graph-subview-memories"));
      expect(screen.queryByTestId("graph-subview-graph")).toBeNull();
      expect(screen.queryByTestId("analysis-panel")).toBeNull();

      fireEvent.click(screen.getByTestId("graph-subtab-analysis"));
      await waitFor(() => screen.getByTestId("analysis-panel"));
      expect(screen.queryByTestId("graph-subview-graph")).toBeNull();
      expect(screen.queryByTestId("graph-subview-memories")).toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("TopicGraph caps to top 20 topics / 36 people, renders pill badges + avatar initials + inspector stats", async () => {
    const gw = await startMock({ conversations: [], messagesByUrn: {}, graph: SAMPLE_GRAPH as unknown as { nodes: unknown[]; edges: unknown[] } });
    const restore = bindFetch(gw.url);
    try {
      render(<GraphView onToast={() => undefined} refreshTick={0} />);
      const graph = await waitFor(() => screen.getByTestId("topic-graph"));
      // Top-20 topics only (never a 24-topic blob).
      await waitFor(() => expect(graph.querySelectorAll("[data-graph-topic]").length).toBe(20));
      expect(graph.querySelectorAll("[data-graph-person]").length).toBeLessThanOrEqual(36);
      // Inspector overview stats: 话题数 / 人物数 / 跨源话题 / 连线数.
      const inspector = screen.getByTestId("cluster-inspector");
      expect(inspector.textContent).toContain("话题数");
      expect(inspector.textContent).toContain("人物数");
      expect(inspector.textContent).toContain("跨源话题");
      expect(inspector.textContent).toContain("连线数");
      // Clicking a topic badge opens the detailed inspector + filter-memories action.
      const badge = graph.querySelector("[data-graph-topic]") as Element;
      await act(async () => {
        fireEvent.click(badge);
      });
      await waitFor(() => screen.getByTestId("graph-focus-topic"));
      expect(screen.getByTestId("cluster-inspector").textContent).toContain("参与发言人");
      // Cross-source topic rings use the dashed amber `.cluster-overlap` class.
      expect(graph.querySelector(".cluster-overlap")).not.toBeNull();
    } finally {
      restore();
      await gw.close();
    }
  });

  it("cluster layout helpers match the legacy cluster-graph.js mechanics", () => {
    expect(wrapTitle("这是一个非常非常长的话题标题需要换行")).toEqual(["这是一个非常非常长", "的话题标题需要换行"]);
    expect(wrapTitle("短标题")).toEqual(["短标题"]);
    expect(nearPoint(0, 0, () => true)).not.toBeNull();
    const data = buildClusterGraph(SAMPLE_GRAPH, 20, 36);
    expect(data.topics).toHaveLength(20);
    expect(data.people.length).toBeLessThanOrEqual(36);
    expect(data.stats.total_topic_count).toBe(24);
    const l = layout(data);
    // Every person is placed inside the canvas bounds (no overlap with edge bleed).
    for (const p of l.people) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.y).toBeGreaterThan(0);
    }
    // Two topics never overlap their badge boxes.
    for (let i = 0; i < l.topics.length; i += 1) {
      for (let j = i + 1; j < l.topics.length; j += 1) {
        const a = l.topics[i]!;
        const b = l.topics[j]!;
        const apart = Math.abs(a.lx - b.lx) >= (a.bw + b.bw) / 2 || Math.abs(a.ly - b.ly) >= (a.bh + b.bh) / 2;
        expect(apart).toBe(true);
      }
    }
  });

  it("TopicGraphView renders an empty state (no crash) when the graph has no topics", () => {
    render(
      <TopicGraphView
        graph={{ nodes: [], edges: [] }}
        selectedNodeId={null}
        onSelectNode={() => undefined}
      />,
    );
    expect(screen.getByText("这个时段还没有已打标的话题。")).toBeTruthy();
  });
});
