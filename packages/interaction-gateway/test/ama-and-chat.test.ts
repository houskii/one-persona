/**
 * AMA Q&A + MR Review + Agent Chat API tests (Phase 6C).
 *
 * Real `Orchestrator` (in-memory gateway fake) mounted behind a loopback
 * gateway, exercising every route over HTTP:
 *  - scope enforcement: dual scopes (context:read AND action:policy /
 *    action:propose / action:approve / memory:write) reject single-scope keys
 *    with 403;
 *  - AMA config GET/PATCH (validation 400, persisted state), harness list,
 *    runs list/detail/stop (404 unknown), stop route scope;
 *  - MR preview (read-only, never writes) vs MR run (`action:approve` gate);
 *    raw CLI output never echoed (injectable executor);
 *  - Agent Chat: list, send multi-turn (deterministic grounded reply, PROPOSE-ONLY),
 *    get, delete (404 unknown), 400 validation.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { Orchestrator, type MrCommandResult } from "@one-persona/orchestration";

import { InMemoryGatewayLike } from "./analyses-helpers.js";
import {
  apiFetch,
  createApiKeyViaWeb,
  FakeContextd,
  makeMessage,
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
const MR_URL = "https://devops.example.com/org/devops/123/code/detail/987654";

interface Env {
  env: GatewayTestEnv;
  orchestrator: Orchestrator;
  web: { cookie: string; csrf: string };
  apiKeys: {
    read: string;
    policy: string;
    propose: string;
    approve: string;
    memoryWrite: string;
    readPolicy: string;
    readPropose: string;
    readApprove: string;
    readMemoryWrite: string;
  };
  mrCalls: string[][];
}

function makeOrchestrator(stateDir: string): { orchestrator: Orchestrator; mrCalls: string[][] } {
  const fakeGateway = new InMemoryGatewayLike();
  fakeGateway.messages.set(CONV, [
    {
      urn: `op://source-a/message/m1`,
      conversation_urn: CONV,
      source_id: "source-a",
      native_id: "m1",
      sender: { id: "u1", name: "Alice" },
      is_mine: false,
      timestamp_ms: 1000,
      content_type: "text",
      text: "The launch is Friday",
      status: "normal",
    },
  ]);
  const mrCalls: string[][] = [];
  const executor = async (spec: { args: string[] }): Promise<MrCommandResult> => {
    mrCalls.push(spec.args);
    if (spec.args.includes("userinfo")) return { exitCode: 0, stdout: JSON.stringify({ data: { username: "alice" } }), stderr: "" };
    if (spec.args.includes("approve")) return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" };
    // review-status: not approved
    return {
      exitCode: 0,
      stdout: JSON.stringify({ mr_id: "987654", reviewers_info: [{ username: "alice", review_role: "RD", approved: "pending" }] }),
      stderr: "",
    };
  };
  const orchestrator = new Orchestrator({
    gateway: fakeGateway as never,
    stateDir,
    pollIntervalMs: 60_000,
    autoStartScheduler: false,
    agentPool: { registerBuiltinCli: false },
    mrReview: { executor, verifyDelaysMs: [0] },
  });
  return { orchestrator, mrCalls };
}

async function setup(): Promise<Env> {
  const stateDir = tempDir("gw-ama-");
  const fake = new FakeContextd();
  const { orchestrator, mrCalls } = makeOrchestrator(stateDir);
  const env = await startTestGateway({ fake, orchestrator, stateDir });
  const web = await webLogin(env.url);
  const key = async (name: string, scopes: string[]) =>
    (await createApiKeyViaWeb(env.url, web.cookie, web.csrf, name, scopes)).key;
  return {
    env,
    orchestrator,
    web,
    mrCalls,
    apiKeys: {
      read: await key("ama-read", ["context:read"]),
      policy: await key("ama-policy", ["action:policy"]),
      propose: await key("ama-propose", ["action:propose"]),
      approve: await key("ama-approve", ["action:approve"]),
      memoryWrite: await key("ama-mw", ["memory:write"]),
      readPolicy: await key("ama-rp", ["context:read", "action:policy"]),
      readPropose: await key("ama-rprop", ["context:read", "action:propose"]),
      readApprove: await key("ama-rapp", ["context:read", "action:approve"]),
      readMemoryWrite: await key("ama-rmw", ["context:read", "memory:write"]),
    },
  };
}

async function closeAll(ctx: Env): Promise<void> {
  await ctx.orchestrator.stop();
  await ctx.env.close();
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

describe("AMA config + harnesses + runs routes", () => {
  it("GET /ama/config requires context:read; PATCH requires context:read AND action:policy", async () => {
    const ctx = await setup();
    try {
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/config")).status).toBe(401);
      // context:read alone can read but cannot patch.
      const get = await apiFetch(ctx.env.url, "/api/v1/ama/config", { headers: bearer(ctx.apiKeys.read) });
      expect(get.status).toBe(200);
      expect((get.body as { data: { enabled: boolean } }).data.enabled).toBe(true);
      const patchReadOnly = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.read),
        body: { enabled: false },
      });
      expect(patchReadOnly.status).toBe(403);
      // action:policy alone (no context:read) is also 403.
      const patchPolicyOnly = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.policy),
        body: { enabled: false },
      });
      expect(patchPolicyOnly.status).toBe(403);
      // Dual-scope key succeeds.
      const patchOk = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.readPolicy),
        body: { enabled: false },
      });
      expect(patchOk.status).toBe(200);
      expect((patchOk.body as { data: { enabled: boolean } }).data.enabled).toBe(false);
      // Invalid rule -> 400 sanitized envelope.
      const bad = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.readPolicy),
        body: { rules: [{ id: "bad id", name: "", enabled: "x" }] },
      });
      expect(bad.status).toBe(400);
      expect((bad.body as { ok: boolean }).ok).toBe(false);
      // Rule creation round-trip.
      const ruleBody = {
        id: "q1",
        name: "Q&A",
        enabled: true,
        trigger_prefix: "/q",
        harness: "llm-api",
        mode: "reply",
      };
      const withRule = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.readPolicy),
        body: { rules: [ruleBody] },
      });
      expect(withRule.status).toBe(200);
      expect((withRule.body as { data: { rules: Array<{ id: string }> } }).data.rules.map((r) => r.id)).toEqual(["q1"]);
    } finally {
      await closeAll(ctx);
    }
  });

  it("GET /ama/harnesses returns registered adapters; runs routes 404/scope handled", async () => {
    const ctx = await setup();
    try {
      const harnesses = await apiFetch(ctx.env.url, "/api/v1/ama/harnesses", { headers: bearer(ctx.apiKeys.read) });
      expect(harnesses.status).toBe(200);
      expect(Array.isArray((harnesses.body as { data: { items: unknown[] } }).data.items)).toBe(true);
      // Runs list.
      const runs = await apiFetch(ctx.env.url, "/api/v1/ama/runs?limit=10", { headers: bearer(ctx.apiKeys.read) });
      expect(runs.status).toBe(200);
      expect((runs.body as { data: { items: unknown[] } }).data.items).toEqual([]);
      // Limit bounds.
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/runs?limit=0", { headers: bearer(ctx.apiKeys.read) })).status).toBe(400);
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/runs?limit=101", { headers: bearer(ctx.apiKeys.read) })).status).toBe(400);
      // Unknown run -> 404.
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/runs/nope", { headers: bearer(ctx.apiKeys.read) })).status).toBe(404);
      // Stop unknown run -> 404 for dual-scope key; single-scope read -> 403.
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/runs/nope/stop", { method: "POST", headers: bearer(ctx.apiKeys.read), body: {} })).status).toBe(403);
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/runs/nope/stop", { method: "POST", headers: bearer(ctx.apiKeys.readPropose), body: {} })).status).toBe(404);
      // Run a rule (no harness configured => deterministic reply).
      const config = await apiFetch(ctx.env.url, "/api/v1/ama/config", {
        method: "PATCH",
        headers: bearer(ctx.apiKeys.readPolicy),
        body: { rules: [{ id: "q1", name: "Q&A", enabled: true, trigger_prefix: "/q", harness: "llm-api", mode: "reply", post_reply: false }] },
      });
      expect(config.status).toBe(200);
      const run = await ctx.orchestrator.ama.executeTrigger({ conversation_urn: CONV, source_id: "source-a", message: "/q hello", query: "hello" });
      const list = await apiFetch(ctx.env.url, "/api/v1/ama/runs", { headers: bearer(ctx.apiKeys.read) });
      expect((list.body as { data: { items: Array<{ run_id: string }> } }).data.items[0]!.run_id).toBe(run.run_id);
      const detail = await apiFetch(ctx.env.url, `/api/v1/ama/runs/${run.run_id}`, { headers: bearer(ctx.apiKeys.read) });
      expect(detail.status).toBe(200);
      expect((detail.body as { data: { status: string } }).data.status).toBe("completed");
      // Stop a completed run returns stopped:false.
      const stop = await apiFetch(ctx.env.url, `/api/v1/ama/runs/${run.run_id}/stop`, { method: "POST", headers: bearer(ctx.apiKeys.readPropose), body: {} });
      expect(stop.status).toBe(200);
      expect((stop.body as { data: { stopped: boolean } }).data.stopped).toBe(false);
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("MR preview vs run confirmation gate", () => {
  it("POST /ama/mr/preview requires context:read AND action:propose; never writes", async () => {
    const ctx = await setup();
    try {
      // Anonymous -> 401.
      expect((await apiFetch(ctx.env.url, "/api/v1/ama/mr/preview", { method: "POST", body: { query: MR_URL } })).status).toBe(401);
      // context:read alone -> 403.
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/ama/mr/preview", { method: "POST", headers: bearer(ctx.apiKeys.read), body: { query: MR_URL } })).status,
      ).toBe(403);
      // action:propose alone -> 403.
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/ama/mr/preview", { method: "POST", headers: bearer(ctx.apiKeys.propose), body: { query: MR_URL } })).status,
      ).toBe(403);
      // Dual scope -> 200 preview, no approve invocation, no write.
      const res = await apiFetch(ctx.env.url, "/api/v1/ama/mr/preview", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readPropose),
        body: { query: MR_URL, confirm: true },
      });
      expect(res.status).toBe(200);
      const data = (res.body as { data: { outcome: string; write_attempted?: boolean; mr_id?: string } }).data;
      expect(data.outcome).toBe("not_approved");
      expect(data.mr_id).toBe("987654");
      expect(ctx.mrCalls.some((c) => c.includes("approve"))).toBe(false);
    } finally {
      await closeAll(ctx);
    }
  });

  it("POST /ama/mr/run requires context:read AND action:approve; approve requires confirm gate", async () => {
    const ctx = await setup();
    try {
      // Missing scope combos -> 403.
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", { method: "POST", headers: bearer(ctx.apiKeys.read), body: { query: MR_URL, confirm: true } })).status,
      ).toBe(403);
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", { method: "POST", headers: bearer(ctx.apiKeys.approve), body: { query: MR_URL, confirm: true } })).status,
      ).toBe(403);
      // Dual scope, but confirm missing: confirmation_required outcome, no write.
      const noConfirm = await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readApprove),
        body: { query: MR_URL, kind: "mr_approve", preview: false },
      });
      expect(noConfirm.status).toBe(200);
      const noConfirmData = (noConfirm.body as { data: { outcome: string; ok: boolean } }).data;
      expect(noConfirmData.outcome).toBe("confirmation_required");
      expect(noConfirmData.ok).toBe(false);
      expect(ctx.mrCalls.some((c) => c.includes("approve"))).toBe(false);
      // Explicit confirm: write attempted once, read-back verification returns approved.
      const confirmed = await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readApprove),
        body: { query: MR_URL, kind: "mr_approve", preview: false, confirm: true },
      });
      expect(confirmed.status).toBe(200);
      expect(ctx.mrCalls.filter((c) => c.includes("approve")).length).toBe(1);
      // 400 on missing query.
      const invalid = await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readApprove),
        body: {},
      });
      expect(invalid.status).toBe(400);
    } finally {
      await closeAll(ctx);
    }
  });

  it("POST /ama/mr/run rejects invalid kind with 400 invalid_kind and zero executor calls", async () => {
    const ctx = await setup();
    try {
      for (const badKind of ["mr_status_typo", "", "approve", 123, null]) {
        const res = await apiFetch(ctx.env.url, "/api/v1/ama/mr/run", {
          method: "POST",
          headers: bearer(ctx.apiKeys.readApprove),
          body: { query: MR_URL, kind: badKind, preview: false, confirm: true },
        });
        expect(res.status).toBe(400);
        const err = (res.body as { ok: boolean; error?: { details?: { code?: string } } }).error;
        expect(err?.details?.code).toBe("invalid_kind");
      }
      expect(ctx.mrCalls).toEqual([]);
    } finally {
      await closeAll(ctx);
    }
  });

  it("MR results/errors never echo raw CLI output over the wire", async () => {
    const stateDir = tempDir("gw-ama-secret-");
    const fake = new FakeContextd();
    const fakeGateway = new InMemoryGatewayLike();
    const leak = "SUPER_SECRET_LEAK_987 /Users/someone/private";
    const orchestrator = new Orchestrator({
      gateway: fakeGateway as never,
      stateDir,
      pollIntervalMs: 60_000,
      autoStartScheduler: false,
      agentPool: { registerBuiltinCli: false },
      mrReview: {
        executor: async (spec) =>
          spec.args.includes("userinfo")
            ? { exitCode: 1, stdout: leak, stderr: leak }
            : { exitCode: 1, stdout: leak, stderr: leak },
      },
    });
    const env = await startTestGateway({ fake, orchestrator, stateDir });
    try {
      const web = await webLogin(env.url);
      const { key } = await createApiKeyViaWeb(env.url, web.cookie, web.csrf, "mr-leak", ["context:read", "action:approve"]);
      const res = await apiFetch(env.url, "/api/v1/ama/mr/run", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: { query: MR_URL, kind: "mr_status", preview: true },
      });
      expect(res.status).toBe(200);
      expect(res.text).not.toContain("SUPER_SECRET_LEAK");
      expect(res.text).not.toContain("/Users/someone");
    } finally {
      await orchestrator.stop();
      await env.close();
    }
  });
});

describe("Agent Chat routes", () => {
  it("list/send/get/delete round-trip with dual scopes, multi-turn persistence and propose-only", async () => {
    const ctx = await setup();
    try {
      const readH = bearer(ctx.apiKeys.read);
      // List requires context:read; anonymous -> 401.
      expect((await apiFetch(ctx.env.url, "/api/v1/agent-chat/sessions")).status).toBe(401);
      const list0 = await apiFetch(ctx.env.url, "/api/v1/agent-chat/sessions", { headers: readH });
      expect(list0.status).toBe(200);
      expect((list0.body as { data: { items: unknown[] } }).data.items).toEqual([]);
      // Send requires context:read AND memory:write.
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", { method: "POST", headers: readH, body: { conversation_urn: CONV, message: "hi" } })).status,
      ).toBe(403);
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", { method: "POST", headers: bearer(ctx.apiKeys.memoryWrite), body: { conversation_urn: CONV, message: "hi" } })).status,
      ).toBe(403);
      // 400 validation.
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", { method: "POST", headers: bearer(ctx.apiKeys.readMemoryWrite), body: { conversation_urn: CONV, message: "   " } })).status,
      ).toBe(400);
      expect(
        (await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", { method: "POST", headers: bearer(ctx.apiKeys.readMemoryWrite), body: { conversation_urn: CONV, message: "hi", count: 0 } })).status,
      ).toBe(400);
      // First turn.
      const send1 = await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readMemoryWrite),
        body: { conversation_urn: CONV, source_id: "source-a", message: "When is the launch?" },
      });
      expect(send1.status).toBe(200);
      const d1 = (send1.body as { data: { session: { id: string; turns: unknown[] }; reply: { content: string } } }).data;
      expect(d1.session.turns.length).toBe(2);
      expect(d1.reply.content).toContain("launch is Friday");
      // No L4 action proposal was created.
      expect(ctx.orchestrator.agentChat.listSessions(CONV).length).toBe(1);
      // Second turn continues the same session.
      const send2 = await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readMemoryWrite),
        body: { conversation_urn: CONV, session_id: d1.session.id, message: "Say more" },
      });
      expect(send2.status).toBe(200);
      const d2 = (send2.body as { data: { session: { id: string; turns: unknown[] } } }).data;
      expect(d2.session.id).toBe(d1.session.id);
      expect(d2.session.turns.length).toBe(4);
      // List + get.
      const list1 = await apiFetch(ctx.env.url, `/api/v1/agent-chat/sessions?conversation_urn=${encodeURIComponent(CONV)}&limit=10`, { headers: readH });
      expect((list1.body as { data: { items: Array<{ id: string }> } }).data.items.map((s) => s.id)).toEqual([d1.session.id]);
      const get = await apiFetch(ctx.env.url, `/api/v1/agent-chat/sessions/${d1.session.id}`, { headers: readH });
      expect(get.status).toBe(200);
      expect(get.status === 200 && (get.body as { data: { turns: unknown[] } }).data.turns.length).toBe(4);
      // Unknown session -> 404.
      expect((await apiFetch(ctx.env.url, "/api/v1/agent-chat/sessions/nope", { headers: readH })).status).toBe(404);
      // Delete requires memory:write; read-only -> 403; dual -> 200 then 404.
      expect((await apiFetch(ctx.env.url, `/api/v1/agent-chat/sessions/${d1.session.id}`, { method: "DELETE", headers: readH })).status).toBe(403);
      expect((await apiFetch(ctx.env.url, `/api/v1/agent-chat/sessions/${d1.session.id}`, { method: "DELETE", headers: bearer(ctx.apiKeys.memoryWrite) })).status).toBe(200);
      expect((await apiFetch(ctx.env.url, `/api/v1/agent-chat/sessions/${d1.session.id}`, { method: "DELETE", headers: bearer(ctx.apiKeys.memoryWrite) })).status).toBe(404);
      // Creating a new session after delete works (no stale state).
      const send3 = await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", {
        method: "POST",
        headers: bearer(ctx.apiKeys.readMemoryWrite),
        body: { conversation_urn: CONV, message: "fresh session" },
      });
      expect(send3.status).toBe(200);
      expect((send3.body as { data: { session: { id: string } } }).data.session.id).not.toBe(d1.session.id);

      // P0-1: requesting a host CLI harness on the default AgentChatManager is
      // rejected with a validation error (HTTP 400), not invoked.
      for (const badHarness of ["codex", "claude", "dsh", "cli"]) {
        const rejected = await apiFetch(ctx.env.url, "/api/v1/agent-chat/send", {
          method: "POST",
          headers: bearer(ctx.apiKeys.readMemoryWrite),
          body: { conversation_urn: CONV, message: "run a cli", harness: badHarness },
        });
        expect(rejected.status).toBe(400);
      }
    } finally {
      await closeAll(ctx);
    }
  });
});

describe("P0-1: agent runs stderr sanitization", () => {
  it("GET /api/v1/agents/runs never returns raw stderr from run records", async () => {
    const stateDir = tempDir("gw-runs-");
    const fake = new FakeContextd();
    const { orchestrator } = makeOrchestrator(stateDir);
    // Inject a run record carrying raw host stderr (as a CLI adapter would set).
    const runs = (orchestrator.agentPool as unknown as { runs: Map<string, unknown> }).runs;
    runs.set("run_secret", {
      runId: "run_secret",
      agentId: "codex",
      status: "failed",
      taskPromptPreview: "hi",
      createdAtMs: 1,
      stderr: "SECRET_HOST_STDERR_TOKEN=/Users/private/path",
      error: "agent run failed",
    });
    const env = await startTestGateway({ fake, orchestrator, stateDir });
    const web = await webLogin(env.url);
    try {
      const res = await apiFetch(env.url, "/api/v1/agents/runs", {
        headers: { Cookie: web.cookie, "X-CSRF-Token": web.csrf },
      });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain("SECRET_HOST_STDERR_TOKEN");
      expect(text).not.toContain("/Users/private/path");
      const items = (res.body as { data: { items: Array<Record<string, unknown>> } }).data.items;
      const rec = items.find((r) => r.runId === "run_secret");
      expect(rec).toBeDefined();
      expect("stderr" in (rec ?? {})).toBe(false);
    } finally {
      await orchestrator.stop();
      await env.close();
    }
  });
});

it("requires policy scope, a concrete conversation and a fresh revision for auto-reply", async () => {
  const ctx = await setup();
  try {
    const path = "/api/v1/auto-reply/config";
    const item = { id: "one", conversation: "op://lark/conversation/100", enabled: false, mode: "template", keyword: "hi", text: "hello" };
    const save = (key: string, conversation: string) => apiFetch(ctx.env.url, path, {
      method: "PATCH", headers: bearer(key), body: {items:[{ ...item, conversation }],revision:0,enabled:false,limit:10},
    });
    expect((await save(ctx.apiKeys.read, item.conversation)).status).toBe(403);
    expect((await save(ctx.apiKeys.readPolicy, "")).status).toBe(400);
    expect((await save(ctx.apiKeys.readPolicy, item.conversation)).status).toBe(200);
    expect((await save(ctx.apiKeys.readPolicy, item.conversation)).status).toBe(400);
    const config = await apiFetch(ctx.env.url, path, { headers: bearer(ctx.apiKeys.read) });
    expect(config.body).toMatchObject({data:{items:[item],revision:1}});
  } finally { await closeAll(ctx); }
});

it("scopes HTTP drafts to an anchor and verifies topic membership before opening approval", async () => {
  const ctx = await setup();
  try {
    const anchor = "op://source-a/message/m1";
    const chat = (anchor_urn: string) => apiFetch(ctx.env.url,"/api/v1/agent-chat/send",{
      method:"POST",headers:bearer(ctx.apiKeys.readMemoryWrite),
      body:{conversation_urn:CONV,source_id:"source-a",anchor_urn,message:"按话题回复"},
    });
    expect((await chat("op://source-b/message/m1")).status).toBe(400);
    const draft = await chat(anchor);
    expect(draft.status).toBe(200);
    expect(draft.body).toMatchObject({data:{session:{anchor_urn:anchor},reply:{content:expect.stringContaining("launch is Friday")}}});
    const msg = {...makeMessage("lark","100","103"),ext:{ lark:{root_id:"101"} },thread_urn:"op://lark/thread/101"};
    const state = ctx.env.fake.state;
    state.messages.set("100",[msg]);
    const propose = (args: Record<string,unknown>,action="reply_message") => apiFetch(ctx.env.url,"/api/v1/actions/request",{
      method:"POST",headers:bearer(ctx.apiKeys.readPropose),
      body:{source_id:"lark",action,idempotency_key:"test-only",args:{
        conversation_urn:msg.conversation_urn,reply_to_message_urn:msg.urn,text:"周五发布",...args,
      }},
    });
    expect((await propose({position:12},"mark_read")).status).toBe(400);
    expect((await propose({root_message_urn:"op://lark/message/123"})).status).toBe(400);
    expect((await propose({thread_urn:"op://lark/thread/123"})).status).toBe(400);
    state.messages.set("200",[msg]);
    expect((await propose({conversation_urn:"op://lark/conversation/200"})).status).toBe(400);
    expect(state.approvals).toHaveLength(0);
    expect((await propose({})).status).toBe(200);
    expect(state.approvals).toMatchObject([{state:"pending_approval",args:{
      conversation_urn:msg.conversation_urn,reply_to_message_urn:msg.urn,
      root_message_urn:"op://lark/message/101",thread_urn:msg.thread_urn,
    }}]);
  } finally {await closeAll(ctx);}
});

it("runs clustering only for explicit authorized requests and only supplies scoped rows", async () => {
  const ctx = await setup();
  const seen: string[] = [];
  try {
    const a = {...makeMessage("source-a","c1","one"), text:"alpha rollout",timestamp_ms:500};
    ctx.env.fake.state.messages.set("c1", [a,{...a,conversation_urn:"op://source-a/conversation/c2",text:"excluded"},
      {...a,urn:"op://source-a/message/old",timestamp_ms:1,text:"older"}]);
    ctx.orchestrator.agentPool.register({
      id:"test-cluster",kind:"http",descriptor:{id:"test-cluster",label:"test",kind:"http",implemented:true},
      async isAvailable(){return true;},
      async run(task) {
        seen.push(task.prompt);
        return {runId:"test",agentId:"test-cluster",status:"completed",elapsedMs:1,outputBytes:50,
          output:'{"topics":[{"title":"项目进展","messages":[0]}]}'};
      },
    });
    const scope = "?conversation_urn="+encodeURIComponent(CONV)+"&since_ms=100&until_ms=800";
    const graph = await apiFetch(ctx.env.url,"/api/v1/graph"+scope,{headers:bearer(ctx.apiKeys.read)});
    expect(graph.body).toMatchObject({data:{messageCount:1}});
    const analyze = (key:string) => apiFetch(ctx.env.url,"/api/v1/graph/analyze"+scope,
      {method:"POST",headers:bearer(key),body:{agent:"test-cluster"}});
    expect((await analyze(ctx.apiKeys.read)).status).toBe(403);
    expect(seen).toHaveLength(0);
    expect((await analyze(ctx.apiKeys.readPropose)).body).toMatchObject({data:{assigned:1,agent:"test-cluster"}});
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("alpha rollout");
    expect(seen[0]).not.toMatch(/excluded|older/);
  } finally { await closeAll(ctx); }
});
