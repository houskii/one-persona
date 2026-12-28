/**
 * Phase 6C web tests:
 *  - Agent Chat drawer: toggle from conversation header, multi-turn send
 *    (session create + continue), turns rendered, "Use as draft" copies the
 *    assistant reply into the composer textarea WITHOUT auto-submitting, and
 *    respects the read-only lock (disabled button, draft not applied).
 *  - AMA & MR Review panel: toggle AMA enabled, add and remove a trigger rule,
 *    harness list + recent runs, MR read-only preview form and the confirmation
 *    checkbox gate for approval.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Workbench } from "../src/components/Workbench";
import { ApprovalsView } from "../src/components/ApprovalsView";
import { setCsrfToken } from "../src/api/session";
import type { AmaConfig, AmaRunRecord, AgentChatSession, MrReviewResult } from "../src/api/types";

interface MockState {
  conversations: Array<Record<string, unknown>>;
  messagesByUrn: Record<string, Array<Record<string, unknown>>>;
  sessions: AgentChatSession[];
  amaConfig: AmaConfig;
  harnesses: Array<{ id: string; kind: string; label: string; available: boolean; implemented: boolean }>;
  runs: AmaRunRecord[];
  mrResult: MrReviewResult | null;
}

interface MockGateway {
  url: string;
  state: MockState;
  requests: Array<{ method: string; path: string; body: unknown; csrf?: string }>;
  close: () => Promise<void>;
}

function makeConversation(overrides: Record<string, unknown> = {}) {
  return {
    urn: "op://demo/conversation/conv-1",
    source_id: "demo",
    native_id: "conv-1",
    title: "Demo Project",
    kind: "group",
    updated_at_ms: 1_735_000_000_000,
    unread_count: 0,
    muted: false,
    pinned: false,
    capabilities: { can_read: true, can_write: true, write_mode: "confirm" },
    ...overrides,
  };
}

function makeMessage(convUrn: string, text: string) {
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
  };
}

function defaultState(partial: Partial<MockState> = {}): MockState {
  return {
    conversations: [makeConversation()],
    messagesByUrn: { "op://demo/conversation/conv-1": [makeMessage("op://demo/conversation/conv-1", "The launch is Friday")] },
    sessions: [],
    amaConfig: { enabled: true, reply_limit: 200, rules: [] },
    harnesses: [
      { id: "llm-api", kind: "http", label: "LLM API", available: true, implemented: true },
      { id: "codex", kind: "cli", label: "Codex CLI", available: false, implemented: true },
    ],
    runs: [],
    mrResult: { ok: true, kind: "mr_status", mr_id: "123", outcome: "not_approved", message: "MR 123: your approval was not found yet." },
    ...partial,
  };
}

async function startMock(state: MockState): Promise<MockGateway> {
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
      requests.push({ method: req.method ?? "GET", path: url.pathname + url.search, body, csrf: req.headers["x-csrf-token"] as string | undefined });
      const ok = (d: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: d, meta: { server_ts_ms: Date.now() } }));
      };
      const p = url.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      if (p === "/api/v1/conversations") {
        ok({ items: state.conversations, has_more: false });
      } else if (p.startsWith("/api/v1/conversations/") && p.endsWith("/messages")) {
        const urn = decodeURIComponent(p.slice("/api/v1/conversations/".length, -"/messages".length));
        ok({ items: state.messagesByUrn[urn] ?? [], has_more: false });
      } else if (p === "/api/v1/memories") {
        ok({ items: [], has_more: false });
      } else if (p === "/api/v1/agent-chat/sessions" && method === "GET") {
        const conv = url.searchParams.get("conversation_urn");
        ok({ items: state.sessions.filter((s) => !conv || s.conversation_urn === conv) });
      } else if (p.startsWith("/api/v1/agent-chat/sessions/") && method === "GET") {
        const id = decodeURIComponent(p.slice("/api/v1/agent-chat/sessions/".length));
        const found = state.sessions.find((s) => s.id === id);
        if (found) ok(found);
        else {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: { code: "not_found", message: "not found" } }));
        }
      } else if (p.startsWith("/api/v1/agent-chat/sessions/") && method === "DELETE") {
        const id = decodeURIComponent(p.slice("/api/v1/agent-chat/sessions/".length));
        state.sessions = state.sessions.filter((s) => s.id !== id);
        ok({ id, removed: true });
      } else if (p === "/api/v1/agent-chat/send" && method === "POST") {
        const b = body as { anchor_urn?: string; conversation_urn: string; message: string; session_id?: string; source_id?: string };
        let session = b.session_id ? state.sessions.find((s) => s.id === b.session_id) : undefined;
        if (!session) {
          session = {
            id: `acs_${state.sessions.length + 1}`,
            conversation_urn: b.conversation_urn,
            ...(b.anchor_urn ? {anchor_urn:b.anchor_urn} : {}),
            source_id: b.source_id ?? "demo",
            harness: "llm-api",
            title: b.message.slice(0, 40),
            created_at_ms: 1_735_000_000_000,
            updated_at_ms: 1_735_000_000_000,
            turns: [],
          };
          state.sessions.unshift(session);
        }
        const replyText = `Reply to: ${b.message}`;
        session.turns.push({ role: "user", content: b.message, created_at_ms: 1_735_000_000_000 });
        session.turns.push({ role: "assistant", content: replyText, created_at_ms: 1_735_000_000_001, harness: "llm-api" });
        session.updated_at_ms = 1_735_000_000_002;
        ok({ session, reply: session.turns[session.turns.length - 1], method: "deterministic" });
      } else if (p === "/api/v1/ama/config" && method === "GET") {
        ok(state.amaConfig);
      } else if (p === "/api/v1/ama/config" && method === "PATCH") {
        const patch = body as Partial<AmaConfig>;
        state.amaConfig = { ...state.amaConfig, ...patch };
        ok(state.amaConfig);
      } else if (p === "/api/v1/ama/harnesses") {
        ok({ items: state.harnesses });
      } else if (p === "/api/v1/ama/runs" && method === "GET") {
        ok({ items: state.runs });
      } else if (p.startsWith("/api/v1/ama/runs/") && p.endsWith("/stop") && method === "POST") {
        const id = decodeURIComponent(p.slice("/api/v1/ama/runs/".length, -"/stop".length));
        state.runs = state.runs.map((r) => (r.run_id === id ? { ...r, status: "stopped" } : r));
        ok({ id, stopped: true });
      } else if (p === "/api/v1/ama/mr/preview" && method === "POST") {
        ok(state.mrResult);
      } else if (p === "/api/v1/ama/mr/run" && method === "POST") {
        ok({ ...state.mrResult, kind: "mr_approve", outcome: "approved", message: "MR 123: approved and verified.", verified: true, write_attempted: true });
      } else if (p === "/api/v1/approvals") {
        ok({ items: [] });
      } else {
        ok({});
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state,
    requests,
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

afterEach(() => {
  cleanup();
  setCsrfToken(null);
});

const CONV = "op://demo/conversation/conv-1";

function renderWorkbench(urn = CONV) {
  return render(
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
}

describe("Agent Chat drawer", () => {
  it("sends multi-turn questions and 'Use as draft' copies into the composer without submitting", async () => {
    const gw = await startMock(defaultState());
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-chat");
    try {
      renderWorkbench();
      // Wait for the conversation to load and the composer to appear.
      await waitFor(() => screen.getByTestId("composer-input"));
      fireEvent.click(screen.getByTestId("agent-chat-toggle"));
      await waitFor(() => screen.getByTestId("agent-chat-drawer"));

      const input = screen.getByTestId("agent-chat-input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "When is the launch?" } });
      fireEvent.click(screen.getByTestId("agent-chat-send"));
      await waitFor(() => screen.getByText("Reply to: When is the launch?"));
      expect(screen.getByTestId("agent-chat-turn-user").textContent).toContain("When is the launch?");

      // Wait for the first send to settle (composer cleared, button re-enabled).
      await waitFor(() => expect((screen.getByTestId("agent-chat-input") as HTMLTextAreaElement).value).toBe(""));
      await waitFor(() => expect((screen.getByTestId("agent-chat-send") as HTMLButtonElement).disabled).toBe(true));
      // Second turn continues the same session.
      fireEvent.change(screen.getByTestId("agent-chat-input"), { target: { value: "Say more" } });
      await waitFor(() => expect((screen.getByTestId("agent-chat-send") as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByTestId("agent-chat-send"));
      await waitFor(() => screen.getByText("Reply to: Say more"));
      const sends = gw.requests.filter((r) => r.path === "/api/v1/agent-chat/send");
      expect(sends.length).toBe(2);
      const secondBody = sends[1]!.body as { session_id?: string; conversation_urn?: string };
      expect(secondBody.session_id).toBe("acs_1");
      expect(secondBody.conversation_urn).toBe(CONV);
      // The send attaches the CSRF token.
      expect(sends[0]!.csrf).toBe("csrf-chat");

      // Wait for the drawer to settle (send button disabled again after the list refresh).
      await waitFor(() => expect((screen.getByTestId("agent-chat-send") as HTMLButtonElement).disabled).toBe(true));
      // "Use as draft" copies the assistant reply into the composer textarea.
      await waitFor(() => screen.getByTestId("agent-chat-use-draft-3"));
      fireEvent.click(screen.getByTestId("agent-chat-use-draft-3"));
      const composer = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(composer.value).toBe("Reply to: Say more");
      // Never auto-submitted: no actions/request was issued.
      expect(gw.requests.some((r) => r.path === "/api/v1/actions/request")).toBe(false);
    } finally {
      restore();
    }
  });

  it("respects the read-only lock: 'Use as draft' disabled and draft not applied", async () => {
    const roUrn = "op://wechat/conversation/ro-1";
    const gw = await startMock(
      defaultState({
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
        sessions: [
          {
            id: "acs_ro",
            conversation_urn: roUrn,
            source_id: "wechat",
            harness: "llm-api",
            title: "Existing session",
            created_at_ms: 1,
            updated_at_ms: 2,
            turns: [
              { role: "user", content: "hi", created_at_ms: 1 },
              { role: "assistant", content: "hello from agent", created_at_ms: 2 },
            ],
          },
        ],
      }),
    );
    const restore = bindFetch(gw.url);
    try {
      renderWorkbench(roUrn);
      await waitFor(() => screen.getByTestId("readonly-banner"));
      fireEvent.click(screen.getByTestId("agent-chat-toggle"));
      await waitFor(() => screen.getByTestId("agent-chat-drawer"));
      await waitFor(() => screen.getByText("hello from agent"));
      const draftBtn = screen.getByText("填入草稿").closest("button") as HTMLButtonElement;
      expect(draftBtn.disabled).toBe(true);
      const composer = screen.getByTestId("composer-input") as HTMLTextAreaElement;
      expect(composer.disabled).toBe(true);
      fireEvent.click(draftBtn);
      expect(composer.value).toBe("");
    } finally {
      restore();
    }
  });

  it("lists, switches and deletes sessions", async () => {
    const gw = await startMock(
      defaultState({
        sessions: [
          { id: "acs_a", conversation_urn: CONV, harness: "llm-api", title: "Session A", created_at_ms: 1, updated_at_ms: 5, turns: [{ role: "user", content: "q-a", created_at_ms: 1 }, { role: "assistant", content: "a-a", created_at_ms: 2 }] },
          { id: "acs_b", conversation_urn: CONV, harness: "llm-api", title: "Session B", created_at_ms: 1, updated_at_ms: 3, turns: [{ role: "user", content: "q-b", created_at_ms: 1 }, { role: "assistant", content: "a-b", created_at_ms: 2 }] },
        ],
      }),
    );
    const restore = bindFetch(gw.url);
    try {
      renderWorkbench();
      await waitFor(() => screen.getByTestId("agent-chat-toggle"));
      fireEvent.click(screen.getByTestId("agent-chat-toggle"));
      await waitFor(() => screen.getByTestId("agent-chat-session-acs_a"));
      await waitFor(() => screen.getByText("a-a"));
      fireEvent.click(screen.getByTestId("agent-chat-session-acs_b"));
      await waitFor(() => screen.getByText("a-b"));
      fireEvent.click(screen.getByTestId("agent-chat-delete-acs_b"));
      await waitFor(() => expect(screen.queryByTestId("agent-chat-session-acs_b")).toBeNull());
      expect(gw.requests.some((r) => r.method === "DELETE" && r.path === "/api/v1/agent-chat/sessions/acs_b")).toBe(true);
    } finally {
      restore();
    }
  });

  it("P0-2: switching from read-only conversation A to writable B clears A's reply and cannot insert it into B's composer", async () => {
    const urnA = "op://demo/conversation/conv-a";
    const urnB = "op://demo/conversation/conv-b";
    // Conversation A is read-only with an existing Agent Chat reply.
    const sessionA: AgentChatSession = {
      id: "acs_a_ro",
      conversation_urn: urnA,
      source_id: "demo",
      harness: "llm-api",
      title: "A session",
      created_at_ms: 1,
      updated_at_ms: 2,
      turns: [
        { role: "user", content: "what is A?", created_at_ms: 1 },
        { role: "assistant", content: "REPLY_FROM_CONVERSATION_A", created_at_ms: 2 },
      ],
    };
    const gw = await startMock(
      defaultState({
        conversations: [
          makeConversation({
            urn: urnA,
            native_id: "conv-a",
            title: "Conversation A (read-only)",
            capabilities: { can_read: true, can_write: false, write_mode: "none" },
          }),
          makeConversation({ urn: urnB, native_id: "conv-b", title: "Conversation B (writable)" }),
        ],
        messagesByUrn: {
          [urnA]: [makeMessage(urnA, "hello from A")],
          [urnB]: [makeMessage(urnB, "hello from B")],
        },
        sessions: [sessionA],
      }),
    );
    const restore = bindFetch(gw.url);
    try {
      // Render on conversation A (read-only).
      const view = renderWorkbench(urnA);
      await waitFor(() => screen.getByTestId("readonly-banner"));
      fireEvent.click(screen.getByTestId("agent-chat-toggle"));
      await waitFor(() => screen.getByTestId("agent-chat-drawer"));
      await waitFor(() => screen.getByText("REPLY_FROM_CONVERSATION_A"));
      // A's "Use as draft" is disabled (read-only) and the draft is not applied.
      const draftBtnA = screen.getByTestId("agent-chat-use-draft-1") as HTMLButtonElement;
      expect(draftBtnA.disabled).toBe(true);
      fireEvent.click(draftBtnA);
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");

      // Switch to writable conversation B.
      view.rerender(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={urnB}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      await waitFor(() => expect(screen.getByTestId("thread-title").textContent).toBe("Conversation B (writable)"));
      await waitFor(() => expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(false));

      // A's reply must be CLEARED from the drawer (no cross-conversation bleed).
      await waitFor(() => expect(screen.queryByText("REPLY_FROM_CONVERSATION_A")).toBeNull());
      expect(screen.queryByTestId("agent-chat-use-draft-1")).toBeNull();
      // No "Use as draft" button exists for A's now-stale turns, so nothing can be inserted.
      const draftButtons = screen.queryAllByText("Use as draft");
      expect(draftButtons.length).toBe(0);
      // The compose draft is empty; A's reply was never inserted into B's composer.
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
      // Sending from B never references session A.
      fireEvent.change(screen.getByTestId("agent-chat-input"), { target: { value: "question for B" } });
      fireEvent.click(screen.getByTestId("agent-chat-send"));
      await waitFor(() => screen.getByText("Reply to: question for B"));
      const sends = gw.requests.filter((r) => r.path === "/api/v1/agent-chat/send");
      expect(sends.length).toBe(1);
      expect((sends[0]!.body as { session_id?: string; conversation_urn?: string }).conversation_urn).toBe(urnB);
      expect((sends[0]!.body as { session_id?: string }).session_id).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("P0-2: 'Use as draft' is gated on the active session belonging to the current conversation", async () => {
    // If the drawer ever receives a session that belongs to another conversation
    // (e.g. a stale in-flight response), it must render no turns and offer no
    // draft insertion into the current (writable) conversation.
    const urnA = "op://demo/conversation/conv-a";
    const urnB = "op://demo/conversation/conv-b";
    const gw = await startMock(
      defaultState({
        conversations: [
          makeConversation({ urn: urnA, native_id: "conv-a", title: "Conversation A" }),
          makeConversation({ urn: urnB, native_id: "conv-b", title: "Conversation B" }),
        ],
        messagesByUrn: {
          [urnA]: [makeMessage(urnA, "hello from A")],
          [urnB]: [makeMessage(urnB, "hello from B")],
        },
        sessions: [
          {
            id: "acs_a",
            conversation_urn: urnA,
            harness: "llm-api",
            title: "A session",
            created_at_ms: 1,
            updated_at_ms: 2,
            turns: [
              { role: "user", content: "what is A?", created_at_ms: 1 },
              { role: "assistant", content: "REPLY_FROM_CONVERSATION_A", created_at_ms: 2 },
            ],
          },
        ],
      }),
    );
    const restore = bindFetch(gw.url);
    try {
      const view = renderWorkbench(urnA);
      await waitFor(() => screen.getByTestId("agent-chat-toggle"));
      fireEvent.click(screen.getByTestId("agent-chat-toggle"));
      await waitFor(() => screen.getByText("REPLY_FROM_CONVERSATION_A"));
      // On A (writable), the draft button is enabled and copies A's reply into A's composer.
      const draftBtnA = screen.getByTestId("agent-chat-use-draft-1") as HTMLButtonElement;
      expect(draftBtnA.disabled).toBe(false);
      fireEvent.click(draftBtnA);
      expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("REPLY_FROM_CONVERSATION_A");
      // Now switch to B: A's session and draft are cleared; nothing from A reaches B's composer.
      view.rerender(
        <Workbench
          channel="all"
          sources={["demo"]}
          selectedUrn={urnB}
          onSelectConversation={() => undefined}
          onApprovalRequired={() => undefined}
          onToast={() => undefined}
          refreshTick={0}
        />,
      );
      await waitFor(() => expect(screen.queryByText("REPLY_FROM_CONVERSATION_A")).toBeNull());
      expect(screen.queryAllByText("填入草稿").length).toBe(0);
      await waitFor(() => expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe(""));
    } finally {
      restore();
    }
  });
});

describe("AMA & MR Review panel", () => {
  it("toggles AMA enabled, adds a rule and removes it", async () => {
    const gw = await startMock(
      defaultState({
        amaConfig: {
          enabled: true,
          reply_limit: 200,
          rules: [{ id: "q1", name: "Q&A", enabled: true, trigger_prefix: "/q", harness: "llm-api", mode: "reply" }],
        },
      }),
    );
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-ama");
    try {
      render(<ApprovalsView onToast={() => undefined} refreshTick={0} externalApproval={null} onClearExternalApproval={() => undefined} />);
      fireEvent.click(screen.getByRole("tab", {name:"快捷指令 · AMA"}));
      await waitFor(() => screen.getByTestId("ama-panel"));
      await waitFor(() => expect((screen.getByTestId("ama-enabled-toggle") as HTMLInputElement).checked).toBe(true));

      // Toggle AMA enabled.
      const toggle = screen.getByTestId("ama-enabled-toggle") as HTMLInputElement;
      fireEvent.click(toggle);
      await waitFor(() => expect((screen.getByTestId("ama-enabled-toggle") as HTMLInputElement).checked).toBe(false));
      const patch = gw.requests.filter((r) => r.path === "/api/v1/ama/config" && r.method === "PATCH");
      expect(patch[0]!.body).toEqual({ enabled: false });
      expect(patch[0]!.csrf).toBe("csrf-ama");

      // Add a rule.
      fireEvent.change(screen.getByTestId("ama-rule-id"), { target: { value: "q2" } });
      fireEvent.change(screen.getByTestId("ama-rule-name"), { target: { value: "Review Q&A" } });
      fireEvent.change(screen.getByTestId("ama-rule-trigger"), { target: { value: "/review" } });
      fireEvent.change(screen.getByTestId("ama-rule-harness"), { target: { value: "llm-api" } });
      fireEvent.click(screen.getByTestId("ama-rule-add"));
      await waitFor(() => screen.getByTestId("ama-rule-q2"));
      const patch2 = gw.requests.filter((r) => r.path === "/api/v1/ama/config" && r.method === "PATCH")[1]!;
      expect(((patch2.body as { rules: Array<{ id: string; trigger_prefix: string; mode: string }> }).rules).find((r) => r.id === "q2")).toMatchObject({ trigger_prefix: "/review", mode: "reply", enabled: true });
      expect(gw.state.amaConfig.rules.map((r) => r.id)).toContain("q2");

      // Remove the rule.
      fireEvent.click(screen.getByTestId("ama-rule-remove-q1"));
      await waitFor(() => expect(screen.queryByTestId("ama-rule-q1")).toBeNull());
      expect(gw.state.amaConfig.rules.map((r) => r.id)).toEqual(["q2"]);
    } finally {
      restore();
    }
  });

  it("renders harnesses, recent runs with Stop for a running run, and MR preview with approval gate", async () => {
    const gw = await startMock(
      defaultState({
        runs: [
          { run_id: "run_1", conversation_urn: CONV, source_id: "demo", rule_id: "q1", rule_name: "Q&A", harness: "llm-api", query: "still running", status: "running", reply: "", started_at_ms: 1 },
          { run_id: "run_2", conversation_urn: CONV, source_id: "demo", rule_id: "q1", rule_name: "Q&A", harness: "llm-api", query: "done", status: "completed", reply: "finished answer", started_at_ms: 1 },
        ],
      }),
    );
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-mr");
    try {
      render(<ApprovalsView onToast={() => undefined} refreshTick={0} externalApproval={null} onClearExternalApproval={() => undefined} />);
      await waitFor(() => screen.getByTestId("ama-harness-llm-api"));
      expect(screen.getByTestId("ama-harness-codex").textContent).toContain("不可用");
      await waitFor(() => screen.getByTestId("ama-run-run_1"));

      // Stop the running run.
      fireEvent.click(screen.getByTestId("ama-run-stop-run_1"));
      await waitFor(() => expect(gw.requests.some((r) => r.path === "/api/v1/ama/runs/run_1/stop" && r.method === "POST")).toBe(true));
      await waitFor(() => expect(within(screen.getByTestId("ama-run-run_1")).getByText("已停止")).toBeTruthy());

      fireEvent.click(screen.getByRole("tab", {name:"快捷指令 · AMA"}));
      // MR preview is read-only.
      fireEvent.change(screen.getByTestId("mr-query-input"), { target: { value: "https://devops.example.com/org/devops/123/code/detail/456" } });
      fireEvent.click(screen.getByTestId("mr-preview-button"));
      await waitFor(() => screen.getByTestId("mr-result"));
      const previewReq = gw.requests.find((r) => r.path === "/api/v1/ama/mr/preview");
      expect(previewReq?.body).toMatchObject({ preview: true });
      expect(screen.getByTestId("mr-result").textContent).toContain("not_approved");

      // Approve is gated behind the confirmation checkbox.
      const approveBtn = screen.getByTestId("mr-approve-button") as HTMLButtonElement;
      expect(approveBtn.disabled).toBe(true);
      fireEvent.click(screen.getByTestId("mr-confirm-checkbox"));
      expect(approveBtn.disabled).toBe(false);
      fireEvent.change(screen.getByTestId("mr-query-input"), {target: {value: "https://devops.example.com/org/devops/123/code/detail/789"}});
      expect(approveBtn.disabled).toBe(true);
      expect(screen.queryByTestId("mr-result")).toBeNull();
      fireEvent.change(screen.getByTestId("mr-query-input"), {target: {value: "https://devops.example.com/org/devops/123/code/detail/456"}});
      fireEvent.click(screen.getByTestId("mr-confirm-checkbox"));
      fireEvent.click(approveBtn);
      await waitFor(() => expect(gw.requests.some((r) => r.path === "/api/v1/ama/mr/run")).toBe(true));
      const runReq = gw.requests.find((r) => r.path === "/api/v1/ama/mr/run");
      expect(runReq?.body).toMatchObject({ kind: "mr_approve", preview: false, confirm: true });
    } finally {
      restore();
    }
  });
});

it("keeps the quoted parent and original root when applying a topic draft", async () => {
  const conv = "op://demo/conversation/conv-1";
  const message = {...makeMessage(conv,"什么时候发布？"),urn:"op://demo/message/103",native_id:"103",
    reply_to_urn:"op://demo/message/102",thread_urn:"op://demo/thread/101",ext:{demo:{root_id:"101"}}};
  const gw = await startMock(defaultState({messagesByUrn:{[conv]:[message]}}));
  const restore = bindFetch(gw.url);
  setCsrfToken("csrf-topic");
  try {
    renderWorkbench();
    fireEvent.click(await screen.findByText("按话题回复"));
    fireEvent.change(await screen.findByTestId("agent-chat-input"),{target:{value:"周五发布"}});
    fireEvent.click(screen.getByTestId("agent-chat-send"));
    fireEvent.click(await screen.findByTestId("agent-chat-use-draft-1"));
    expect(gw.requests.find(r=>r.path==="/api/v1/agent-chat/send")?.body).toMatchObject({anchor_urn:message.urn,conversation_urn:conv});
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toContain("周五发布");
    const action = () => gw.requests.find(r=>r.path==="/api/v1/actions/request");
    expect(action()).toBeUndefined();
    fireEvent.click(screen.getByLabelText("取消引用"));
    expect(screen.getByText(/这份草稿属于当前引用/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(()=>expect(action()?.body).toMatchObject({action:"reply_message",args:{
      conversation_urn:conv,reply_to_message_urn:message.urn,root_message_urn:"op://demo/message/101",thread_urn:message.thread_urn,
    }}));
  } finally {restore();}
});
