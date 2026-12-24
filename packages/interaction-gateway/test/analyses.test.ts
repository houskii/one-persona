/**
 * Analyses API tests (Phase 6B: historical backfill + custom analysis).
 *
 * Uses a real `Orchestrator` backed by an in-memory gateway fake + an
 * in-memory `FakeContextd` for the gateway's non-orchestration RPCs, so the
 * routes are exercised end-to-end over loopback TCP.
 *
 * Covers:
 *  - auth/scope enforcement (`context:read` vs `memory:write` -> 403),
 *  - route ordering (`/analyses/backfill`, `/analyses/custom`, `/analyses/merge`
 *    are NOT shadowed by `/analyses/:id`),
 *  - backfill start (202) + conflict (409) + invalid params (400),
 *  - cancel (404 unknown, 200 known), merge, delete,
 *  - SSE `backfill.*` delivery on the analysis topic.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@one-persona/protocol";
import { Orchestrator } from "@one-persona/orchestration";

import { InMemoryGatewayLike } from "./analyses-helpers.js";
import {
  apiFetch,
  createApiKeyViaWeb,
  FakeContextd,
  openSse,
  startTestGateway,
  webLogin,
  type GatewayTestEnv,
} from "./support.js";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

const CONV = "op://source-a/conversation/c1";
const DAY = 86_400_000;

function makeMsg(n: number, ts: number, text = `message ${n} about roadmap`): Message {
  return {
    urn: `op://source-a/message/m${n}`,
    conversation_urn: CONV,
    source_id: "source-a",
    native_id: `m${n}`,
    sender: { id: "u1", name: "Alice" },
    is_mine: false,
    timestamp_ms: ts,
    content_type: "text",
    text,
    status: "normal",
  };
}

interface Env {
  env: GatewayTestEnv;
  orchestrator: Orchestrator;
  web: { cookie: string; csrf: string };
  readOnlyKey: string;
  writeKey: string;
  readOnlyId: string;
  writeId: string;
}

async function setup(opts: { blockList?: boolean } = {}): Promise<Env> {
  const stateDir = tempDir("gw-analyses-");
  const fake = new FakeContextd();
  const fakeGateway = new InMemoryGatewayLike();
  const base = new Date(2024, 2, 10, 12, 0, 0).getTime();
  fakeGateway.messages.set(CONV, Array.from({ length: 6 }, (_, i) => makeMsg(i, base + i * 3600_000)));
  if (opts.blockList) {
    // Hold the first listMessages until released so the job stays running.
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    const original = fakeGateway.listMessages.bind(fakeGateway);
    let blocked = false;
    fakeGateway.listMessages = async (params) => {
      if (!blocked) {
        blocked = true;
        await gate;
      }
      return original(params);
    };
  }
  const orchestrator = new Orchestrator({
    gateway: fakeGateway as never,
    stateDir,
    pollIntervalMs: 60_000,
    agentPool: { registerBuiltinCli: false },
    autoStartScheduler: false,
  });
  const env = await startTestGateway({ fake, orchestrator, stateDir });
  const web = await webLogin(env.url);
  // API keys: a read-only one (context:read) and a memory:write one.
  const readOnly = await createApiKeyViaWeb(env.url, web.cookie, web.csrf, "read-only", ["context:read"]);
  const writable = await createApiKeyViaWeb(env.url, web.cookie, web.csrf, "writer", ["context:read", "memory:write"]);
  return {
    env,
    orchestrator,
    web,
    readOnlyKey: readOnly.key,
    writeKey: writable.key,
    readOnlyId: readOnly.id,
    writeId: writable.id,
  };
}

let released: (() => void) | null = null;

async function closeAll(ctx: Env): Promise<void> {
  await ctx.orchestrator.stop();
  await ctx.env.close();
}

const baseMs = new Date(2024, 2, 10, 11, 0, 0).getTime();

describe("Analyses routes: auth + scope enforcement", () => {
  it("requires context:read for GET /analyses/backfill and rejects API keys lacking it", async () => {
    const ctx = await setup();
    try {
      // Anonymous -> 401.
      const anon = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill");
      expect(anon.status).toBe(401);
      // read-only key has context:read -> 200.
      const ok = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", { headers: { Authorization: `Bearer ${ctx.readOnlyKey}` } });
      expect(ok.status).toBe(200);
      // memory:write-only key lacks context:read -> 403.
      const mwOnly = await createApiKeyViaWeb(ctx.env.url, ctx.web.cookie, ctx.web.csrf, "mw-only", ["memory:write"]);
      const denied = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", { headers: { Authorization: `Bearer ${mwOnly.key}` } });
      expect(denied.status).toBe(403);
    } finally {
      await closeAll(ctx);
    }
  });

  it("requires memory:write for POST routes; a context:read-only key gets 403", async () => {
    const ctx = await setup();
    try {
      const start = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.readOnlyKey}` },
        body: { conversation_urn: CONV, start_ms: baseMs, end_ms: baseMs + DAY },
      });
      expect(start.status).toBe(403);
      const custom = await apiFetch(ctx.env.url, "/api/v1/analyses/custom", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.readOnlyKey}` },
        body: { conversation_urn: CONV, instruction: "summarize" },
      });
      expect(custom.status).toBe(403);
      const merge = await apiFetch(ctx.env.url, "/api/v1/analyses/merge", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.readOnlyKey}` },
        body: { conversation_urn: CONV },
      });
      expect(merge.status).toBe(403);
    } finally {
      await closeAll(ctx);
    }
  });

  it("enforces DUAL scopes (context:read + memory:write) on POST /analyses/backfill, /custom, /merge and /backfill/:jobId/cancel", async () => {
    const ctx = await setup();
    try {
      // A key holding ONLY memory:write is denied on every write route.
      const mwOnly = await createApiKeyViaWeb(ctx.env.url, ctx.web.cookie, ctx.web.csrf, "mw-only-dual", ["memory:write"]);
      const mwH = { Authorization: `Bearer ${mwOnly.key}` };
      const start = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: mwH,
        body: { conversation_urn: CONV, start_ms: baseMs, end_ms: baseMs + DAY },
      });
      expect(start.status).toBe(403);
      const custom = await apiFetch(ctx.env.url, "/api/v1/analyses/custom", {
        method: "POST",
        headers: mwH,
        body: { conversation_urn: CONV, instruction: "summarize" },
      });
      expect(custom.status).toBe(403);
      const merge = await apiFetch(ctx.env.url, "/api/v1/analyses/merge", {
        method: "POST",
        headers: mwH,
        body: { conversation_urn: CONV },
      });
      expect(merge.status).toBe(403);
      const cancel = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill/bf_any/cancel", {
        method: "POST",
        headers: mwH,
        body: {},
      });
      expect(cancel.status).toBe(403);

      // A key with BOTH scopes succeeds on the same routes.
      const bothH = { Authorization: `Bearer ${ctx.writeKey}` };
      const startOk = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: bothH,
        body: { conversation_urn: CONV, start_ms: baseMs - DAY, end_ms: baseMs + 2 * DAY, batch_size: 2 },
      });
      expect(startOk.status).toBe(202);
      const customOk = await apiFetch(ctx.env.url, "/api/v1/analyses/custom", {
        method: "POST",
        headers: bothH,
        body: { conversation_urn: CONV, instruction: "summarize", count: 5 },
      });
      expect(customOk.status).toBe(200);
      // Wait for the backfill to complete so there are >= 2 analyses to merge.
      const jobId = (startOk.body as { data: { id: string } }).data.id;
      const { waitFor } = await import("./analyses-helpers.js");
      await waitFor(() => ctx.orchestrator.backfill.getJob(jobId)?.status === "completed");
      const items = ctx.orchestrator.backfill.listAnalyses({ conversation_urn: CONV });
      expect(items.length).toBeGreaterThanOrEqual(2);
      const mergeOk = await apiFetch(ctx.env.url, "/api/v1/analyses/merge", {
        method: "POST",
        headers: bothH,
        body: { conversation_urn: CONV, analysis_ids: items.map((i) => i.id) },
      });
      expect(mergeOk.status).toBe(200);
      // Cancel route with both scopes (unknown job -> 404, not 403).
      const cancelOk = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill/bf_unknown/cancel", {
        method: "POST",
        headers: bothH,
        body: {},
      });
      expect(cancelOk.status).toBe(404);
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("Analyses route ordering (static/prefix routes before /analyses/:id)", () => {
  it("GET /analyses/backfill & GET /analyses/custom are NOT shadowed by GET /analyses/:id", async () => {
    const ctx = await setup();
    try {
      const h = { Authorization: `Bearer ${ctx.readOnlyKey}` };
      const backfill = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", { headers: h });
      expect(backfill.status).toBe(200);
      const backfillBody = backfill.body as { data: { job: unknown; jobs: unknown[] } };
      expect(Array.isArray(backfillBody.data.jobs)).toBe(true);
      expect("job" in backfillBody.data).toBe(true);
      const custom = await apiFetch(ctx.env.url, "/api/v1/analyses/custom?limit=5", { headers: h });
      expect(custom.status).toBe(200);
      expect(Array.isArray((custom.body as { data: { items: unknown[] } }).data.items)).toBe(true);
      // A truly unknown analysis id still hits the param route and 404s.
      const unknown = await apiFetch(ctx.env.url, "/api/v1/analyses/an_does_not_exist", { headers: h });
      expect(unknown.status).toBe(404);
    } finally {
      await closeAll(ctx);
    }
  });

  it("DELETE /analyses/custom/:id is reachable and 404s for an unknown id", async () => {
    const ctx = await setup();
    try {
      const res = await apiFetch(ctx.env.url, "/api/v1/analyses/custom/ca_unknown", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${ctx.writeKey}` },
      });
      expect(res.status).toBe(404);
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("Backfill start, conflict, cancellation, merge, delete", () => {
  it("POST /analyses/backfill starts a job (202), rejects invalid params (400), and conflicts (409)", async () => {
    const ctx = await setup({ blockList: true });
    try {
      const h = { Authorization: `Bearer ${ctx.writeKey}` };
      const started = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: h,
        body: { conversation_urn: CONV, source_id: "source-a", start_ms: baseMs, end_ms: baseMs + DAY, batch_size: 2 },
      });
      expect(started.status).toBe(202);
      const job = (started.body as { data: { id: string; status: string } }).data;
      expect(job.id).toMatch(/^bf_/);
      expect(["queued", "running"]).toContain(job.status);

      // Concurrent job for the same conversation -> 409.
      const conflict = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: h,
        body: { conversation_urn: CONV, start_ms: baseMs, end_ms: baseMs + DAY },
      });
      expect(conflict.status).toBe(409);
      expect((conflict.body as { error: { code: string } }).error.code).toBe("conflict");

      // Invalid params -> 400.
      const bad = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: h,
        body: { conversation_urn: CONV, start_ms: baseMs + DAY, end_ms: baseMs },
      });
      expect(bad.status).toBe(400);
      const missing = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: h,
        body: { start_ms: baseMs },
      });
      expect(missing.status).toBe(400);
      const badBatch = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: h,
        body: { conversation_urn: "op://source-a/conversation/other", start_ms: baseMs, end_ms: baseMs + DAY, batch_size: 9999 },
      });
      expect(badBatch.status).toBe(400);

      // Cancel the running job: 200 + cancelled.
      const cancel = await apiFetch(ctx.env.url, `/api/v1/analyses/backfill/${job.id}/cancel`, {
        method: "POST",
        headers: h,
        body: {},
      });
      expect(cancel.status).toBe(200);
      released!();
      // Unknown job -> 404.
      const cancelUnknown = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill/bf_unknown/cancel", {
        method: "POST",
        headers: h,
        body: {},
      });
      expect(cancelUnknown.status).toBe(404);
      // Wait for the job to settle as cancelled.
      const { waitFor } = await import("./analyses-helpers.js");
      await waitFor(() => ctx.orchestrator.backfill.getJob(job.id)?.status === "cancelled");
    } finally {
      await closeAll(ctx);
    }
  });

  it("completes a backfill, lists/get/merge/delete analyses via the API", async () => {
    const ctx = await setup();
    try {
      const wh = { Authorization: `Bearer ${ctx.writeKey}` };
      const rh = { Authorization: `Bearer ${ctx.readOnlyKey}` };
      const started = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: wh,
        body: { conversation_urn: CONV, source_id: "source-a", start_ms: baseMs - DAY, end_ms: baseMs + 2 * DAY, batch_size: 2 },
      });
      expect(started.status).toBe(202);
      const jobId = (started.body as { data: { id: string } }).data.id;
      const { waitFor } = await import("./analyses-helpers.js");
      await waitFor(() => ctx.orchestrator.backfill.getJob(jobId)?.status === "completed");

      // Status endpoint surfaces the completed job.
      const statusRes = await apiFetch(ctx.env.url, `/api/v1/analyses/backfill?conversation_urn=${encodeURIComponent(CONV)}`, { headers: rh });
      expect(statusRes.status).toBe(200);
      const statusData = (statusRes.body as { data: { job: { status: string } } }).data;
      expect(statusData.job.status).toBe("completed");
      // `limit` is validated (1..100) and forwarded to backfill.getStatus/listJobs.
      const limited = await apiFetch(ctx.env.url, `/api/v1/analyses/backfill?conversation_urn=${encodeURIComponent(CONV)}&limit=1`, { headers: rh });
      expect(limited.status).toBe(200);
      expect((limited.body as { data: { jobs: unknown[] } }).data.jobs.length).toBeLessThanOrEqual(1);
      const badLimit = await apiFetch(ctx.env.url, `/api/v1/analyses/backfill?limit=0`, { headers: rh });
      expect(badLimit.status).toBe(400);
      const badLimitUpper = await apiFetch(ctx.env.url, `/api/v1/analyses/backfill?limit=101`, { headers: rh });
      expect(badLimitUpper.status).toBe(400);

      // List analyses.
      const list = await apiFetch(ctx.env.url, `/api/v1/analyses?conversation_urn=${encodeURIComponent(CONV)}&limit=50`, { headers: rh });
      expect(list.status).toBe(200);
      const items = (list.body as { data: { items: Array<{ id: string; day: string; message_count: number }> } }).data.items;
      expect(items.length).toBeGreaterThanOrEqual(1);

      // Get one.
      const one = await apiFetch(ctx.env.url, `/api/v1/analyses/${items[0]!.id}`, { headers: rh });
      expect(one.status).toBe(200);
      expect((one.body as { data: { id: string } }).data.id).toBe(items[0]!.id);
      const oneMissing = await apiFetch(ctx.env.url, "/api/v1/analyses/an_missing", { headers: rh });
      expect(oneMissing.status).toBe(404);

      // Merge (needs >= 2 records; the 6 messages with batch_size=2 span 11h -> 1 day -> 3 batches).
      expect(items.length).toBeGreaterThanOrEqual(2);
      const merge = await apiFetch(ctx.env.url, "/api/v1/analyses/merge", {
        method: "POST",
        headers: wh,
        body: { conversation_urn: CONV, analysis_ids: items.map((i) => i.id) },
      });
      expect(merge.status).toBe(200);
      const merged = (merge.body as { data: { id: string; kind: string } }).data;
      expect(merged.kind).toBe("merged");

      // Delete the merged analysis.
      const del = await apiFetch(ctx.env.url, `/api/v1/analyses/${merged.id}`, { method: "DELETE", headers: wh });
      expect(del.status).toBe(200);
      expect((del.body as { data: { removed: boolean } }).data.removed).toBe(true);
      const delAgain = await apiFetch(ctx.env.url, `/api/v1/analyses/${merged.id}`, { method: "DELETE", headers: wh });
      expect(delAgain.status).toBe(404);
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("Custom analysis API (propose-only)", () => {
  it("POST /analyses/custom returns a draft reply without calling requestAction; list + delete work", async () => {
    const ctx = await setup();
    try {
      const wh = { Authorization: `Bearer ${ctx.writeKey}` };
      const rh = { Authorization: `Bearer ${ctx.readOnlyKey}` };
      const run = await apiFetch(ctx.env.url, "/api/v1/analyses/custom", {
        method: "POST",
        headers: wh,
        body: { conversation_urn: CONV, source_id: "source-a", instruction: "draft a reply", count: 10, want_reply: true },
      });
      expect(run.status).toBe(200);
      const record = (run.body as { data: { id: string; suggested_reply?: string; message_count: number } }).data;
      expect(record.id).toMatch(/^ca_/);
      expect(record.message_count).toBeGreaterThan(0);
      expect(typeof record.suggested_reply).toBe("string");
      // PROPOSE-ONLY: no requestAction on the orchestrator gateway.
      expect((ctx.orchestrator.gateway as unknown as { actionRequests?: unknown[] }).actionRequests ?? []).toEqual([]);
      // No approvals were created in the gateway's action ledger either.
      expect(ctx.env.fake.state.approvals).toEqual([]);

      const list = await apiFetch(ctx.env.url, `/api/v1/analyses/custom?conversation_urn=${encodeURIComponent(CONV)}&limit=5`, { headers: rh });
      expect(list.status).toBe(200);
      expect((list.body as { data: { items: Array<{ id: string }> } }).data.items.some((i) => i.id === record.id)).toBe(true);

      const del = await apiFetch(ctx.env.url, `/api/v1/analyses/custom/${record.id}`, { method: "DELETE", headers: wh });
      expect(del.status).toBe(200);
      const delAgain = await apiFetch(ctx.env.url, `/api/v1/analyses/custom/${record.id}`, { method: "DELETE", headers: wh });
      expect(delAgain.status).toBe(404);

      // Invalid instruction -> 400.
      const bad = await apiFetch(ctx.env.url, "/api/v1/analyses/custom", {
        method: "POST",
        headers: wh,
        body: { conversation_urn: CONV, instruction: "   " },
      });
      expect(bad.status).toBe(400);
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("SSE backfill.* delivery", () => {
  it("streams backfill.started/progress/completed frames to an analysis-topic subscriber (and not to context-only)", async () => {
    const ctx = await setup();
    try {
      const rh = { Authorization: `Bearer ${ctx.readOnlyKey}` };
      const sse = await openSse(ctx.env.port, "/api/v1/stream?topics=analysis", rh);
      expect(sse.status).toBe(200);
      const start = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.writeKey}` },
        body: { conversation_urn: CONV, source_id: "source-a", start_ms: baseMs - DAY, end_ms: baseMs + 2 * DAY, batch_size: 2 },
      });
      expect(start.status).toBe(202);
      const jobId = (start.body as { data: { id: string } }).data.id;
      await sse.waitFor(
        (frames) =>
          frames.some((f) => {
            const payload = (f.payload ?? {}) as { event_type?: string; data?: { job_id?: string } };
            return payload.event_type === "backfill.completed" && payload.data?.job_id === jobId;
          }),
        5000,
      );
      const eventTypes = sse.frames
        .map((f) => (f.payload ?? {}) as { event_type?: string; data?: { job_id?: string } })
        .filter((p) => p.data?.job_id === jobId)
        .map((p) => p.event_type);
      expect(eventTypes).toContain("backfill.started");
      expect(eventTypes).toContain("backfill.progress");
      expect(eventTypes).toContain("backfill.completed");
      for (const f of sse.frames) {
        const p = (f.payload ?? {}) as { event_type?: string };
        if (p.event_type?.startsWith("backfill.")) expect(f.topic).toBe("analysis");
      }
      await sse.close();

      // A context-only subscriber does NOT receive backfill.* frames.
      const ctxOnly = await openSse(ctx.env.port, "/api/v1/stream?topics=context", rh);
      const start2 = await apiFetch(ctx.env.url, "/api/v1/analyses/backfill", {
        method: "POST",
        headers: { Authorization: `Bearer ${ctx.writeKey}` },
        body: { conversation_urn: CONV, source_id: "source-a", start_ms: baseMs - DAY, end_ms: baseMs + 2 * DAY, batch_size: 2, skip_analyzed: false },
      });
      expect(start2.status).toBe(202);
      const jobId2 = (start2.body as { data: { id: string } }).data.id;
      const { waitFor } = await import("./analyses-helpers.js");
      await waitFor(() => ctx.orchestrator.backfill.getJob(jobId2)?.status === "completed");
      const backfillFrames = ctxOnly.frames.filter(
        (f) => ((f.payload ?? {}) as { event_type?: string }).event_type?.startsWith("backfill."),
      );
      expect(backfillFrames).toEqual([]);
      await ctxOnly.close();
    } finally {
      await closeAll(ctx);
    }
  });
});
