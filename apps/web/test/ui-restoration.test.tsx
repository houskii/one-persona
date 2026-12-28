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

import { AutoReplyPanel } from "../src/components/AutoReplyPanel";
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
  saved?: unknown;
  action?: {action:string;args:Record<string,unknown>};
  analyses?: unknown[];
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
      else if (p === "/api/v1/analyses") ok({items:data.analyses ?? []});
      else if (p === "/api/v1/graph") ok(data.graph ?? { nodes: [], edges: [], updatedAtMs: 0 });
      else if (p === "/api/v1/sources") ok({ items: data.sources ?? [{ source_id: "wechat" }, { source_id: "demo" }] });
      else if (p === "/api/v1/actions") ok({items:[{source_id:"lark",actions:[{name:"mark_read"}]}]});
      else if (p === "/api/v1/actions/request") {
        data.action = JSON.parse(body);
        ok({outcome:"approval_required",approval_id:"manual-1"});
      }
      else if (p === "/api/v1/approvals/manual-1") ok({...data.action,id:"manual-1",state:"pending"});
      else if (p === "/api/v1/approvals") ok({ items: [] });
      else if (p === "/api/v1/auto-reply/config") {
        if (req.method === "PATCH") data.saved = JSON.parse(body);
        ok(data.saved ?? { revision: 0, items: [], limit: 10, enabled: false });
      }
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

  it("roster `运行态 ›` opens system health over the active conversation", async () => {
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
      await waitFor(() => expect(screen.getByTestId("health-popover")).toBeTruthy());
      expect(screen.getByTestId("roster-island")).toBeTruthy();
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

describe("Conversation isolation and responsive navigation", () => {
  it("ignores a late history response, unrelated memories and unsolicited read requests", async () => {
    const b = "op://demo/conversation/conv-b";
    const gw = await startMock({
      conversations: [conv({}), conv({urn:b,title:"第二个会话"})],
      messagesByUrn: { [CONV_A]: [msg(CONV_A,{text:"旧会话的消息"})], [b]: [msg(b,{text:"新会话的消息"})] },
      memories: [{urn:"op://demo/memory/1", parent_urn:CONV_A, text:"第二个会话", title:"其他会话摘要", tags:["无关标签"], timestamp_ms:1}],
    });
    const restore = bindFetch(gw.url);
    const realFetch = globalThis.fetch;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let pending: Promise<Response> | undefined;
    globalThis.fetch = (input, init) => {
      const res = realFetch(input, init);
      if (!String(input).includes(encodeURIComponent(CONV_A) + "/messages")) return res;
      pending = res.then(async value => { await hold; return value; });
      return pending;
    };
    try {
      render(<AppShell session={null} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await waitFor(() => expect(pending).toBeDefined());
      fireEvent.click(screen.getByTestId("conversation-" + b));
      await screen.findByText("新会话的消息");
      await act(async () => { release(); await pending; });
      expect(screen.queryByText("旧会话的消息")).toBeNull();
      expect(screen.getByTestId("context-island").textContent).not.toContain("其他会话摘要");
      expect(screen.getByTestId("context-island").textContent).not.toContain("无关标签");
      expect(screen.getByTestId("workbench").classList.contains("show-thread")).toBe(true);
      fireEvent.click(screen.getByLabelText("返回会话列表"));
      expect(screen.getByTestId("workbench").classList.contains("show-thread")).toBe(false);
      fireEvent.click(screen.getByTestId("ctx-backfill-btn"));
      await waitFor(() => expect((screen.getByTestId("backfill-conversation") as HTMLSelectElement).value).toBe(b));
      expect(gw.requests.some(r => r.startsWith("POST"))).toBe(false);
    } finally {
      release();
      restore();
      await gw.close();
    }
  });

  it("combines unread with group or watch filters without sending an invalid conversation kind", async () => {
    const b = "op://demo/conversation/b";
    const gw = await startMock({
      conversations: [conv({unread_count:1}), conv({urn:b,kind:"dm",pinned:true})], messagesByUrn: {},
    });
    const restore = bindFetch(gw.url);
    try {
      render(<AppShell session={null} onSignedOut={() => undefined} createStreamClient={() => null} />);
      await screen.findByTestId("conversation-" + b);
      fireEvent.click(screen.getByTestId("kind-filter-unread"));
      expect(screen.queryByTestId("conversation-" + b)).toBeNull();
      expect(screen.getByTestId("conversation-" + CONV_A)).toBeTruthy();
      fireEvent.click(screen.getByTestId("scope-watch"));
      expect(screen.queryByTestId("conversation-" + CONV_A)).toBeNull();
      fireEvent.click(screen.getByTestId("kind-filter-unread"));
      expect(screen.getByTestId("conversation-" + b)).toBeTruthy();
      expect(gw.requests.some(r => r.includes("kind=unread"))).toBe(false);
    } finally {
      restore();
      await gw.close();
    }
  });
});

it("saves only an explicitly scoped auto-reply rule with both switches initially off", async () => {
  const urn = "op://lark/conversation/100";
  const data: MockData = {
    conversations: [conv({ source_id: "lark", urn, kind: "dm", title: "测试私聊" }), conv({ source_id: "wechat", kind: "dm" })],
    messagesByUrn: {},
  };
  const gateway = await startMock(data);
  const restore = bindFetch(gateway.url);
  setCsrfToken("demo");
  try {
    render(<AutoReplyPanel onToast={() => {}} />);
    fireEvent.click(await screen.findByText("+ 新建私聊规则"));
    await screen.findByRole("option", {name: /测试私聊/});
    expect(screen.queryByRole("option", {name: /项目讨论群/})).toBeNull();
    expect((screen.getByText("保存策略") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("指定会话"), {target:{value:urn}});
    fireEvent.change(screen.getByLabelText("触发关键词"), {target:{value:"你好"}});
    fireEvent.change(screen.getByLabelText("回复内容"), {target:{value:"稍后回复"}});
    fireEvent.click(screen.getByText("保存策略"));
    await waitFor(() => expect(data.saved).toMatchObject({
      enabled: false, revision: 0, limit: 10, items: [{ conversation: urn, enabled: false, keyword: "你好", text: "稍后回复" }],
    }));
    expect(gateway.requests.filter(r => !r.startsWith("GET"))).toEqual(["PATCH /api/v1/auto-reply/config"]);
  } finally {
    restore();
    await gateway.close();
  }
});

it("indexes backfill by message day and keeps other channels out of the date suggestions", async () => {
  const gw = await startMock({
    conversations: [conv({})], messagesByUrn: {},
    analyses: [
      {id: "a", day: "2024-05-20", source_id: "demo", conversation_urn: CONV_A, topics: [], summary: "历史纪要", created_at_ms: Date.now()},
      {id: "b", day: "2024-05-21", source_id: "wechat", conversation_urn: CONV_W, topics: [], summary: "其他通道", created_at_ms: Date.now()},
    ],
  });
  const restore = bindFetch(gw.url);
  try {
    render(<GraphView channel="demo" initialSubView="memories" refreshTick={0} onToast={() => {}} />);
    const day = await screen.findByRole("button", {name: "05/20"});
    expect(screen.queryByText("历史纪要")).toBeNull();
    expect(screen.queryByRole("button", {name: "05/21"})).toBeNull();
    fireEvent.click(day);
    expect(await screen.findByText("历史纪要")).toBeTruthy();
    expect(screen.queryByText("其他通道")).toBeNull();
  } finally {
    restore();
    await gw.close();
  }
});

it("opens and scrolls locally, persists account settings, and only proposes mark_read on click", async () => {
  const urn = "op://lark/conversation/100";
  const data: MockData = {
    conversations:[conv({source_id:"lark",urn,unread_count:2,ext:{ lark:{last_position:15,account_scope:"sample"} }})],
    messagesByUrn:{[urn]:[msg(urn,{source_id:"lark",text:"[合并转发] 发布 (2 条消息)",ext:{ lark:{forwarded:[
      {text:"周五发布",sender:"同事"},{text:"[合并转发] 细节",forwarded:[{text:"18:00"}]},
    ]} }})]},
  };
  const gw = await startMock(data);
  const restore = bindFetch(gw.url);
  setCsrfToken("test");
  const approvals: unknown[] = [];
  const view = () => render(<Workbench channel="all" sources={["lark"]} selectedUrn={urn}
    onSelectConversation={()=>undefined} onApprovalRequired={a=>approvals.push(a)}
    onToast={()=>undefined} refreshTick={0} rightCollapsed={false} onToggleRight={()=>undefined}/>);
  try {
    const first = view();
    fireEvent.scroll(await screen.findByTestId("message"));
    expect(screen.getByText("2 条记录")).toBeTruthy();
    fireEvent.click(screen.getByText("本地静音"));
    fireEvent.click(screen.getByText("Pin"));
    first.unmount();
    view();
    await screen.findByText("取消静音");
    expect(screen.getByText("取消 Pin")).toBeTruthy();
    expect(gw.requests.every(r=>r.startsWith("GET"))).toBe(true);
    fireEvent.click(await screen.findByTestId("manual-read"));
    await waitFor(()=>expect(approvals).toHaveLength(1));
    expect(data.action).toMatchObject({action:"mark_read",args:{conversation_urn:urn,manual:true,position:15}});
    expect(gw.requests.filter(r=>!r.startsWith("GET"))).toEqual(["POST /api/v1/actions/request"]);
  } finally {
    cleanup();
    localStorage.removeItem("onepersona.roster.mute");
    localStorage.removeItem("onepersona.roster.watch");
    restore();
    await gw.close();
  }
});

it("keeps a delayed graph response from replacing a newly selected chat and its avatars", async () => {
  const original = globalThis.fetch;
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const chats = [conv({title:"甲群"}),conv({urn:CONV_W,title:"乙群",source_id:"wechat"})];
  const seen: string[] = [];
  globalThis.fetch = async input => {
    const u = new URL(String(input),"http://localhost");
    let data: unknown = {items:[]};
    if (u.pathname === "/api/v1/conversations") data = {items:chats};
    if (u.pathname === "/api/v1/graph") {
      const chat = u.searchParams.get("conversation_urn") ?? "all";
      seen.push(chat);
      if (chat === CONV_A) await slow;
      const label = chat === CONV_W ? "正确话题" : "其他话题";
      data = {updatedAtMs:42,nodes:[
        {id:"topic:demo",kind:"topic",label,weight:4,sourceIds:["demo"]},
        {id:"person:one",kind:"person",label:"成员",weight:4,avatar:"img_a",sourceIds:["demo"]},
      ],edges:[{from:"person:one",to:"topic:demo",kind:"mentions",weight:4}]};
    }
    return new Response(JSON.stringify({ok:true,data}));
  };
  try {
    render(<GraphView onToast={()=>{}} refreshTick={0}/>);
    fireEvent.click(await screen.findByText("甲群"));
    fireEvent.click(screen.getByText("乙群"));
    await waitFor(()=>expect(screen.getByTestId("graph-topic-item-demo").textContent).toContain("正确话题"));
    await act(async()=>{ release(); await slow; });
    expect(seen).toContain(CONV_A);
    expect(seen).toContain(CONV_W);
    expect(screen.getByTestId("graph-topic-item-demo").textContent).toContain("正确话题");
    expect(document.querySelector("svg image")?.getAttribute("href")).toBe("/api/v1/avatar?key=img_a");
    expect(screen.getByTestId("graph-person-item-one").querySelector("img")?.getAttribute("src")).toBe("/api/v1/avatar?key=img_a");
  } finally { release(); globalThis.fetch=original; }
});

it("splits legacy mixed-conversation summaries without carrying over the other topic", async () => {
  const {splitDigest} = await import("../src/components/Workbench");
  const rows = splitDigest({urn:"op://memory-local/item/test",source_id:"memory-local",kind:"memory",timestamp_ms:10,
    title:"mixed",tags:["curator","kind:summary","secret"],parent_urn:CONV_A,text:"["+CONV_A+"]\n- alpha\n["+CONV_W+"]\n- beta"});
  expect(rows.map(m=>[m.parent_urn,m.text])).toEqual([[CONV_A,"- alpha"],[CONV_W,"- beta"]]);
  expect(rows[1]?.tags).not.toContain("secret");
});
