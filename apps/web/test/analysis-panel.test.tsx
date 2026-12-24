/**
 * Historical Backfill & Custom Analysis panel tests (Phase 6B):
 *  - backfill trigger: conversation selector + range + skip-analyzed toggle
 *    POSTs `/api/v1/analyses/backfill` with the right payload.
 *  - progress display + Cancel: react to SSE `backfill.*` frames, show
 *    `processed_batches / total_batches`, status badge, and enable Cancel.
 *  - custom analysis: POST `/api/v1/analyses/custom`, render result + copyable
 *    reply draft (propose-only, never sent).
 *  - delete action: removes an analysis card and calls DELETE.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { AnalysisPanel, type BackfillFrameEvent } from "../src/components/AnalysisPanel";
import { setCsrfToken } from "../src/api/session";
import type { AnalysisRecord, BackfillJob, Conversation, CustomAnalysisRecord } from "../src/api/types";

interface MockState {
  analyses: AnalysisRecord[];
  customs: CustomAnalysisRecord[];
  job: BackfillJob | null;
  jobs: BackfillJob[];
}

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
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

function makeAnalysis(overrides: Partial<AnalysisRecord> = {}): AnalysisRecord {
  return {
    id: "an_1",
    kind: "backfill",
    conversation_urn: "op://demo/conversation/conv-1",
    source_id: "demo",
    day: "2024-03-10",
    message_ids: ["m1", "m2"],
    message_count: 2,
    summary: "Day 2024-03-10 summary",
    topics: ["roadmap"],
    created_at_ms: 1_735_000_000_000,
    ...overrides,
  };
}

function makeCustom(overrides: Partial<CustomAnalysisRecord> = {}): CustomAnalysisRecord {
  return {
    id: "ca_1",
    conversation_urn: "op://demo/conversation/conv-1",
    source_id: "demo",
    instruction: "summarize open questions",
    message_ids: ["m1"],
    message_count: 1,
    summary: "custom summary text",
    created_at_ms: 1_735_000_000_000,
    ...overrides,
  };
}

function makeJob(overrides: Partial<BackfillJob> = {}): BackfillJob {
  return {
    id: "bf_1",
    conversation_urn: "op://demo/conversation/conv-1",
    source_id: "demo",
    start_ms: 1,
    end_ms: 2,
    skip_analyzed: true,
    batch_size: 100,
    max_messages: 2000,
    status: "running",
    fetched: 0,
    skipped: 0,
    total_messages: 10,
    total_batches: 4,
    completed_batches: 1,
    created_ids: ["an_1"],
    truncated: false,
    started_at_ms: 1,
    updated_at_ms: 1,
    ...overrides,
  };
}

interface MockGateway {
  url: string;
  state: MockState;
  requests: Array<{ method: string; path: string; body: unknown; csrf?: string }>;
  close: () => Promise<void>;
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
      const method = req.method ?? "GET";
      if (p === "/api/v1/analyses/backfill" && method === "GET") {
        ok({ job: state.job, jobs: state.jobs });
      } else if (p === "/api/v1/analyses/backfill" && method === "POST") {
        const job = makeJob({ id: "bf_started", status: "queued", completed_batches: 0, created_ids: [] });
        state.job = job;
        state.jobs = [job];
        ok(job, 202);
      } else if (p.startsWith("/api/v1/analyses/backfill/") && p.endsWith("/cancel")) {
        const id = decodeURIComponent(p.slice("/api/v1/analyses/backfill/".length, -"/cancel".length));
        const job = makeJob({ id, status: "cancelled" });
        state.job = job;
        ok({ id, cancelled: true, job });
      } else if (p === "/api/v1/analyses" && method === "GET") {
        ok({ items: state.analyses });
      } else if (p.startsWith("/api/v1/analyses/") && method === "DELETE") {
        const id = decodeURIComponent(p.slice("/api/v1/analyses/".length));
        state.analyses = state.analyses.filter((a) => a.id !== id);
        ok({ id, removed: true });
      } else if (p === "/api/v1/analyses/custom" && method === "GET") {
        ok({ items: state.customs });
      } else if (p === "/api/v1/analyses/custom" && method === "POST") {
        const b = body as { instruction?: string; want_reply?: boolean };
        const rec = makeCustom({ id: "ca_new", instruction: b?.instruction ?? "", summary: "Fresh custom summary", ...(b?.want_reply ? { suggested_reply: "Hi Alice, thanks for reaching out!" } : {}) });
        state.customs = [rec, ...state.customs];
        ok(rec);
      } else if (p.startsWith("/api/v1/analyses/custom/") && method === "DELETE") {
        const id = decodeURIComponent(p.slice("/api/v1/analyses/custom/".length));
        state.customs = state.customs.filter((c) => c.id !== id);
        ok({ id, removed: true });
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

const CONVERSATIONS = [
  makeConversation({ urn: "op://demo/conversation/conv-1", native_id: "conv-1", title: "Demo Project" }),
  makeConversation({ urn: "op://wechat/conversation/wx-1", source_id: "wechat", native_id: "wx-1", title: "WeChat Family" }),
];

describe("AnalysisPanel — backfill trigger + progress + cancel", () => {
  it("triggers a backfill with the selected conversation, range and skip-analyzed toggle", async () => {
    const gw = await startMock({ analyses: [], customs: [], job: null, jobs: [] });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-backfill");
    try {
      render(<AnalysisPanel conversations={CONVERSATIONS} onToast={() => undefined} />);
      const select = (await waitFor(() => screen.getByTestId("backfill-conversation"))) as HTMLSelectElement;
      expect(select.value).toBe("op://demo/conversation/conv-1");
      fireEvent.change(select, { target: { value: "op://wechat/conversation/wx-1" } });
      fireEvent.change(screen.getByTestId("backfill-range"), { target: { value: "30d" } });
      fireEvent.click(screen.getByTestId("backfill-skip-analyzed")); // toggle off
      expect((screen.getByTestId("backfill-skip-analyzed") as HTMLInputElement).checked).toBe(false);

      await act(async () => {
        fireEvent.click(screen.getByTestId("backfill-start"));
      });
      await waitFor(() => expect(gw.requests.some((r) => r.method === "POST" && r.path === "/api/v1/analyses/backfill")).toBe(true));
      const req = gw.requests.find((r) => r.method === "POST" && r.path === "/api/v1/analyses/backfill")!;
      expect(req.csrf).toBe("csrf-backfill");
      const body = req.body as Record<string, unknown>;
      expect(body.conversation_urn).toBe("op://wechat/conversation/wx-1");
      expect(body.source_id).toBe("wechat");
      expect(body.skip_analyzed).toBe(false);
      const span = (body.end_ms as number) - (body.start_ms as number);
      expect(span).toBe(30 * 24 * 60 * 60 * 1000);
    } finally {
      restore();
      await gw.close();
    }
  });

  it("shows live progress from SSE backfill.* frames and cancels the job", async () => {
    const job = makeJob({ id: "bf_live", status: "running", completed_batches: 1, total_batches: 4 });
    const gw = await startMock({ analyses: [makeAnalysis()], customs: [], job, jobs: [job] });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-cancel");
    try {
      const { rerender } = render(<AnalysisPanel conversations={CONVERSATIONS} onToast={() => undefined} />);
      // Initial status from GET /analyses/backfill.
      await waitFor(() => expect(screen.getByTestId("backfill-status").textContent).toBe("running"));
      expect(screen.getByTestId("backfill-batches").textContent).toContain("1 / 4 batches");

      // An SSE backfill.progress frame advances the progress indicator.
      const frame: BackfillFrameEvent = {
        event_type: "backfill.progress",
        data: { job_id: "bf_live", id: "bf_live", status: "running", completed_batches: 3, total_batches: 4,  conversation_urn: "op://demo/conversation/conv-1" },
      };
      rerender(<AnalysisPanel conversations={CONVERSATIONS} onToast={() => undefined} backfillFrames={[frame]} />);
      await waitFor(() => expect(screen.getByTestId("backfill-batches").textContent).toContain("3 / 4 batches"));

      // Cancel button is visible while running and POSTs the cancel route.
      const cancel = screen.getByTestId("backfill-cancel");
      await act(async () => {
        fireEvent.click(cancel);
      });
      await waitFor(() => expect(gw.requests.some((r) => r.method === "POST" && r.path === "/api/v1/analyses/backfill/bf_live/cancel")).toBe(true));
      const cancelReq = gw.requests.find((r) => r.path === "/api/v1/analyses/backfill/bf_live/cancel")!;
      expect(cancelReq.csrf).toBe("csrf-cancel");
      await waitFor(() => expect(screen.getByTestId("backfill-status").textContent).toBe("cancelled"));
    } finally {
      restore();
      await gw.close();
    }
  });
});

describe("AnalysisPanel — custom analysis + draft display + delete", () => {
  it("runs a custom analysis and shows the result plus a copyable reply draft", async () => {
    const gw = await startMock({ analyses: [], customs: [], job: null, jobs: [] });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-custom");
    try {
      render(<AnalysisPanel conversations={CONVERSATIONS} onToast={() => undefined} />);
      await waitFor(() => screen.getByTestId("custom-instruction"));
      fireEvent.change(screen.getByTestId("custom-instruction"), { target: { value: "draft a reply to Alice" } });
      fireEvent.change(screen.getByTestId("custom-count"), { target: { value: "100" } });
      fireEvent.click(screen.getByTestId("custom-want-reply"));
      expect((screen.getByTestId("custom-want-reply") as HTMLInputElement).checked).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByTestId("custom-run"));
      });
      await waitFor(() => expect(gw.requests.some((r) => r.method === "POST" && r.path === "/api/v1/analyses/custom")).toBe(true));
      const req = gw.requests.find((r) => r.method === "POST" && r.path === "/api/v1/analyses/custom")!;
      expect(req.csrf).toBe("csrf-custom");
      const body = req.body as Record<string, unknown>;
      expect(body.instruction).toBe("draft a reply to Alice");
      expect(body.count).toBe(100);
      expect(body.want_reply).toBe(true);
      expect(body.conversation_urn).toBe("op://demo/conversation/conv-1");

      // Result + draft render as text.
      await waitFor(() => expect(screen.getByTestId("custom-result")).toBeTruthy());
      expect(screen.getByTestId("custom-result-summary").textContent).toContain("Fresh custom summary");
      const draft = screen.getByTestId("custom-draft");
      expect(draft.textContent).toContain("Hi Alice, thanks for reaching out!");
      expect(within(draft).getByTestId("custom-draft-copy")).toBeTruthy();
      // Draft is explicitly labelled as not sent (propose-only).
      expect(draft.textContent).toContain("not sent");
    } finally {
      restore();
      await gw.close();
    }
  });

  it("deletes a saved backfill analysis and a saved custom analysis", async () => {
    const gw = await startMock({
      analyses: [makeAnalysis({ id: "an_del", summary: "backfill to delete" }), makeAnalysis({ id: "an_keep", day: "2024-03-11", summary: "keep me" })],
      customs: [makeCustom({ id: "ca_del", instruction: "custom to delete" })],
      job: null,
      jobs: [],
    });
    const restore = bindFetch(gw.url);
    setCsrfToken("csrf-del");
    try {
      render(<AnalysisPanel conversations={CONVERSATIONS} onToast={() => undefined} />);
      // Two analysis cards + one custom card.
      await waitFor(() => expect(screen.getAllByTestId("analysis-card")).toHaveLength(2));
      expect(screen.getAllByTestId("custom-analysis-card")).toHaveLength(1);

      // Delete the first backfill analysis card.
      const firstCard = screen.getAllByTestId("analysis-card")[0]!;
      const delBtn = within(firstCard).getByTestId("analysis-delete");
      await act(async () => {
        fireEvent.click(delBtn);
      });
      await waitFor(() => expect(gw.requests.some((r) => r.method === "DELETE" && r.path === "/api/v1/analyses/an_del")).toBe(true));
      await waitFor(() => expect(screen.getAllByTestId("analysis-card")).toHaveLength(1));
      expect(screen.getByTestId("analysis-summary").textContent).toContain("keep me");
      const delReq = gw.requests.find((r) => r.path === "/api/v1/analyses/an_del")!;
      expect(delReq.csrf).toBe("csrf-del");

      // Delete the custom analysis card.
      await act(async () => {
        fireEvent.click(screen.getByTestId("custom-delete"));
      });
      await waitFor(() => expect(gw.requests.some((r) => r.method === "DELETE" && r.path === "/api/v1/analyses/custom/ca_del")).toBe(true));
      await waitFor(() => expect(screen.queryAllByTestId("custom-analysis-card")).toHaveLength(0));
    } finally {
      restore();
      await gw.close();
    }
  });
});
