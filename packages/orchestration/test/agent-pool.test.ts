/**
 * AgentPool unit tests:
 *  - CLI runner argv safety (explicit argv, no shell, prompt never
 *    interpreted as shell), env allowlist, output cap.
 *  - Concurrency limit + bounded FIFO queue + cancel while queued/running.
 *  - Timeout + AbortSignal + pool shutdown: the spawned child process must be
 *    ACTUALLY dead (`process.kill(pid, 0)` -> ESRCH), incl. grandchildren in
 *    the process group.
 *  - `llm-api` mock HTTP: success, timeout, abort, error redaction (API key
 *    never in error messages), usage tokens.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentPool,
  AgentRunError,
  LlmApiAdapter,
  buildArgv,
  buildSanitizedEnv,
  isAgentRunError,
  type AgentDescriptor,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  type AgentTask,
} from "../src/index.js";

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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForDead(pid: number, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!pidAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`process ${pid} still alive after ${timeoutMs}ms`);
}

/** Fake adapter used to test pool concurrency/queue/cancel semantics. */
class FakeAdapter implements AgentAdapter {
  readonly kind = "http" as const;
  readonly descriptor: AgentDescriptor;
  readonly calls: Array<{ task: AgentTask; opts: AgentRunOptions }> = [];
  private readonly gates: Array<() => void> = [];
  private waiters: Array<() => void> = [];
  constructor(readonly id: string, private readonly behavior: "gate" | "instant" | "throw" = "instant") {
    this.descriptor = { id, kind: "http", label: id, implemented: true };
  }
  /** Release every run currently gated (and any future gated run). */
  private released = false;
  release(): void {
    this.released = true;
    for (const resolve of this.waiters.splice(0)) resolve();
    for (const resolve of this.gates.splice(0)) resolve();
  }
  async isAvailable(): Promise<boolean> {
    return true;
  }
  async run(task: AgentTask, opts: AgentRunOptions): Promise<AgentRunResult> {
    this.calls.push({ task, opts });
    const start = Date.now();
    if (this.behavior === "throw") {
      throw new AgentRunError("boom", "failed");
    }
    if (this.behavior === "gate" && !this.released) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => reject(new AgentRunError("cancelled", "cancelled"));
        if (opts.signal?.aborted) return onAbort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(resolve);
      });
    }
    return {
      runId: opts.metadata?.runId as string,
      agentId: this.id,
      status: "completed",
      output: `ok:${task.prompt}`,
      elapsedMs: Date.now() - start,
      outputBytes: 3,
    };
  }
}

describe("cli-runner argv safety", () => {
  it("builds an explicit argv array and never uses a shell", () => {
    const { argv, usesStdinPrompt } = buildArgv(
      { id: "cli", command: "my-agent", args: ["--json"], argsTemplate: ["--prompt", "{{prompt}}"], stdinPrompt: false },
      { prompt: "hello; rm -rf / # $(whoami) `id`" },
      "task-1",
      "/tmp",
    );
    expect(argv).toEqual(["--json", "--prompt", "hello; rm -rf / # $(whoami) `id`"]);
    expect(usesStdinPrompt).toBe(false);
  });

  it("defaults to stdin prompt delivery when the template has no {{prompt}}", () => {
    const { argv, usesStdinPrompt } = buildArgv(
      { id: "cli", command: "my-agent", args: ["--mode", "json"] },
      { prompt: "hello" },
      "task-1",
    );
    expect(argv).toEqual(["--mode", "json"]);
    expect(usesStdinPrompt).toBe(true);
  });

  it("sanitizes the environment allowlist and drops secrets", () => {
    const env = buildSanitizedEnv(
      { PATH: "/usr/bin", HOME: "/home/x", OPENAI_API_KEY: "sk-secret", ANTHROPIC_API_KEY: "sk-ant", AWS_SECRET_ACCESS_KEY: "aws", GITHUB_TOKEN: "ghp", FOO: "bar" },
      { ONE_PERSONA_TAG: "t" },
    );
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/x");
    expect(env.ONE_PERSONA_TAG).toBe("t");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.FOO).toBeUndefined();
  });
});

describe("CLI adapter subprocess hygiene (real node child processes)", () => {
  /** Write a fake CLI script that reads its prompt from stdin and echoes it. */
  function fakeCli(dir: string, body: string): string {
    const script = join(dir, "fake-cli.mjs");
    writeFileSync(script, body, "utf8");
    return script;
  }

  it("passes prompt via stdin (no shell interpretation of metacharacters) and captures stdout", async () => {
    const dir = tempDir("orch-cli-");
    const script = fakeCli(
      dir,
      `let data = ""; process.stdin.on("data", (c) => (data += c)); process.stdin.on("end", () => { process.stdout.write("echo:" + data + "|argv:" + JSON.stringify(process.argv.slice(2))); });`,
    );
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    const prompt = "hello; rm -rf / && $(id) `whoami` | cat > /tmp/nope";
    const result = await pool.run("cli", { prompt });
    expect(result.status).toBe("completed");
    expect(result.output).toBe(`echo:${prompt}|argv:[]`);
    await pool.shutdown();
  });

  it("terminates a runaway infinite-output child at maxOutputBytes (bounded capture + process group ESRCH)", async () => {
    const dir = tempDir("orch-cli-");
    const pidFile = join(dir, "runaway.pid");
    const grandPidFile = join(dir, "runaway-grand.pid");
    // Runaway child that spawns a sleeping grandchild in the same process group
    // and spams stdout forever.
    const script = fakeCli(
      dir,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
const chunk = "x".repeat(16 * 1024);
setInterval(() => { process.stdout.write(chunk); }, 1);
process.stdin.resume();`,
    );
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    const started = Date.now();
    let caught: unknown;
    try {
      await pool.run("cli", { prompt: "hi" }, { maxOutputBytes: 4096, timeoutMs: 15_000 });
    } catch (err) {
      caught = err;
    }
    // Overflow is a terminal `failed` with a clear message — the child was
    // terminated, never allowed to keep spamming stdout.
    expect(isAgentRunError(caught)).toBe(true);
    expect((caught as AgentRunError).status).toBe("failed");
    expect((caught as AgentRunError).message).toContain("exceeded maxOutputBytes");
    // Bounded stderr capture on the error envelope.
    expect(Buffer.byteLength((caught as AgentRunError).stderr ?? "", "utf8")).toBeLessThanOrEqual(4096);
    expect(Date.now() - started).toBeLessThan(5000);
    const { readFileSync } = await import("node:fs");
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    const grandPid = Number.parseInt(readFileSync(grandPidFile, "utf8"), 10);
    expect(Number.isFinite(childPid)).toBe(true);
    expect(Number.isFinite(grandPid)).toBe(true);
    await waitForDead(childPid);
    await waitForDead(grandPid);
    await pool.shutdown();
  });

  it("tears down an orphaned sleeping grandchild after the direct child exits immediately", async () => {
    const dir = tempDir("orch-cli-");
    const grandPidFile = join(dir, "orphan-grand.pid");
    const script = fakeCli(
      dir,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
grand.once("spawn", () => {
  writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
  // Direct child exits right away, leaving the grandchild alive in its group.
  process.exit(0);
});`,
    );
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    let caught: unknown;
    try {
      await pool.run("cli", { prompt: "quick exit" });
    } catch (err) {
      caught = err;
    }
    // Either the run observed the orphaned group as alive and failed (teardown
    // reports no surviving processes) or it completed after tearing the group
    // down; either way ZERO grandchildren may survive.
    if (caught !== undefined) {
      expect((caught as AgentRunError).status).toBe("failed");
    }
    const { existsSync } = await import("node:fs");
    expect(existsSync(grandPidFile)).toBe(true);
    const { readFileSync } = await import("node:fs");
    const grandPid = Number.parseInt(readFileSync(grandPidFile, "utf8"), 10);
    expect(Number.isFinite(grandPid)).toBe(true);
    await waitForDead(grandPid);
    await pool.shutdown();
  });

  it("hard timeout kills the whole process group (child + grandchild) -> ESRCH", async () => {
    const dir = tempDir("orch-cli-");
    const pidFile = join(dir, "child.pid");
    const grandPidFile = join(dir, "grand.pid");
    // Child spawns a detached-ish grandchild (same process group) that sleeps.
    const script = fakeCli(
      dir,
      `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
writeFileSync(${JSON.stringify(grandPidFile)}, String(grand.pid));
process.stdin.resume();
setInterval(() => {}, 1000);`,
    );
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    const started = Date.now();
    let caught: unknown;
    try {
      await pool.run("cli", { prompt: "hang" }, { timeoutMs: 300 });
    } catch (err) {
      caught = err;
    }
    expect(isAgentRunError(caught)).toBe(true);
    expect((caught as AgentRunError).status).toBe("timed_out");
    expect(Date.now() - started).toBeLessThan(5000);
    const { readFileSync } = await import("node:fs");
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    const grandPid = Number.parseInt(readFileSync(grandPidFile, "utf8"), 10);
    expect(Number.isFinite(childPid)).toBe(true);
    await waitForDead(childPid);
    await waitForDead(grandPid);
    await pool.shutdown();
  });

  it("AbortSignal kills a running child -> ESRCH", async () => {
    const dir = tempDir("orch-cli-");
    const pidFile = join(dir, "child.pid");
    const script = fakeCli(
      dir,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.resume();
setInterval(() => {}, 1000);`,
    );
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    const controller = new AbortController();
    const runPromise = pool.run("cli", { prompt: "hang" }, { timeoutMs: 30_000, signal: controller.signal });
    const { readFileSync } = await import("node:fs");
    const start = Date.now();
    let childPid = NaN;
    while (Date.now() - start < 3000 && Number.isNaN(childPid)) {
      try {
        childPid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
      } catch {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(Number.isFinite(childPid)).toBe(true);
    expect(pidAlive(childPid)).toBe(true);
    controller.abort();
    let caught: unknown;
    try {
      await runPromise;
    } catch (err) {
      caught = err;
    }
    expect((caught as AgentRunError).status).toBe("cancelled");
    await waitForDead(childPid);
    await pool.shutdown();
  });

  it("non-zero exit code fails the run with stderr captured", async () => {
    const dir = tempDir("orch-cli-");
    const script = fakeCli(dir, `process.stderr.write("bad things"); process.exit(3);`);
    const pool = new AgentPool({ registerBuiltinCli: false });
    pool.registerCliAdapter({ id: "cli", command: process.execPath, args: [script], stdinPrompt: true });
    let caught: unknown;
    try {
      await pool.run("cli", { prompt: "x" });
    } catch (err) {
      caught = err;
    }
    expect((caught as AgentRunError).status).toBe("failed");
    expect((caught as AgentRunError).exitCode).toBe(3);
    expect((caught as AgentRunError).stderr).toContain("bad things");
    await pool.shutdown();
  });
});

describe("AgentPool concurrency, queue, cancellation, events", () => {
  it("enforces maxConcurrency with a FIFO queue and tracks run statuses", async () => {
    const adapter = new FakeAdapter("fake", "gate");
    const pool = new AgentPool({ adapters: [adapter], maxConcurrency: 2 });
    const events: Array<{ type: string; status: string; runId: string }> = [];
    pool["bus"].onAny((e) => {
      const p = e.payload as { status: string; runId: string };
      events.push({ type: e.type, status: p.status, runId: p.runId });
    });
    const runs = [1, 2, 3, 4].map((i) => pool.run("fake", { id: `run-${i}`, prompt: `p${i}` }));
    // Give the microtasks a chance to start the first two.
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.stats()).toEqual({ active: 2, queued: 2, maxConcurrency: 2 });
    expect(pool.getRun("run-1")?.status).toBe("running");
    expect(pool.getRun("run-3")?.status).toBe("queued");
    adapter.release();
    const results = await Promise.all(runs);
    expect(results.map((r) => r.output)).toEqual(["ok:p1", "ok:p2", "ok:p3", "ok:p4"]);
    // FIFO start order: 1,2 before 3,4.
    const order = adapter.calls.map((c) => c.task.id);
    expect(order.slice(0, 2)).toEqual(["run-1", "run-2"]);
    expect(order.slice(2)).toEqual(["run-3", "run-4"]);
    expect(events.some((e) => e.type === "agent.run.updated" && e.status === "completed")).toBe(true);
    expect(pool.stats()).toEqual({ active: 0, queued: 0, maxConcurrency: 2 });
    await pool.shutdown();
  });

  it("cancels a queued run before it starts and reports cancelled", async () => {
    const adapter = new FakeAdapter("fake", "gate");
    const pool = new AgentPool({ adapters: [adapter], maxConcurrency: 1 });
    const r1 = pool.run("fake", { id: "r1", prompt: "a" });
    const controller = new AbortController();
    const r2 = pool.run("fake", { id: "r2", prompt: "b" }, { signal: controller.signal });
    const r3 = pool.run("fake", { id: "r3", prompt: "c" });
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.stats().queued).toBe(2);
    controller.abort();
    let caught: unknown;
    try {
      await r2;
    } catch (err) {
      caught = err;
    }
    expect((caught as AgentRunError).status).toBe("cancelled");
    expect(pool.stats().queued).toBe(1);
    adapter.release();
    await Promise.all([r1, r3]);
    expect(adapter.calls.map((c) => c.task.id)).toEqual(["r1", "r3"]);
    await pool.shutdown();
  });

  it("cancels a running run and propagates the abort signal", async () => {
    const adapter = new FakeAdapter("fake", "gate");
    const pool = new AgentPool({ adapters: [adapter], maxConcurrency: 1 });
    const p = pool.run("fake", { id: "run-cancel", prompt: "x" });
    await new Promise((r) => setTimeout(r, 10));
    expect(pool.cancel("run-cancel")).toBe(true);
    let caught: unknown;
    try {
      await p;
    } catch (err) {
      caught = err;
    }
    expect((caught as AgentRunError).status).toBe("cancelled");
    expect(pool.getRun("run-cancel")?.status).toBe("cancelled");
    await pool.shutdown();
  });

  it("rejects when the bounded queue is full", async () => {
    const adapter = new FakeAdapter("fake", "gate");
    const pool = new AgentPool({ adapters: [adapter], maxConcurrency: 1, maxQueueSize: 1 });
    const r1 = pool.run("fake", { id: "q1", prompt: "a" });
    const r2 = pool.run("fake", { id: "q2", prompt: "b" });
    await expect(pool.run("fake", { id: "q3", prompt: "c" })).rejects.toThrow(/queue is full/);
    adapter.release();
    await Promise.all([r1, r2]);
    await pool.shutdown();
  });

  it("runPreferred resolves the first available adapter and read-only context helpers use read.*/memory.*", async () => {
    const { InMemoryGateway, makeMessage } = await import("./helpers.js");
    const gw = new InMemoryGateway();
    const msg = makeMessage({ sourceId: "source-a", nativeId: "m1", text: "hello", conversationNativeId: "c1" });
    gw.messages.set("c1", [msg]);
    const adapter = new FakeAdapter("fake");
    const pool = new AgentPool({ adapters: [adapter], gateway: gw });
    const res = await pool.runPreferred("missing-agent", { prompt: "p" });
    expect(res.agentId).toBe("fake");
    const ctx = await pool.fetchConversationContext({ sourceId: "source-a", conversationId: "c1" });
    expect(ctx.recentMessages?.length).toBe(1);
    expect(ctx.actors?.[0]?.id).toBe(msg.sender.id);
    const memories = await pool.searchMemories({ query: "hello" });
    expect(memories).toEqual([]);
    expect(gw.actionRequests).toEqual([]); // helpers never write
    await pool.shutdown();
  });

  it("shutdown aborts active runs and awaits child exit", async () => {
    const adapter = new FakeAdapter("fake", "gate");
    const pool = new AgentPool({ adapters: [adapter], maxConcurrency: 2 });
    const p1 = pool.run("fake", { id: "s1", prompt: "a" });
    const p2 = pool.run("fake", { id: "s2", prompt: "b" });
    await new Promise((r) => setTimeout(r, 10));
    const shutdownPromise = pool.shutdown();
    await expect(p1).rejects.toThrow();
    await expect(p2).rejects.toThrow();
    await shutdownPromise;
    expect(pool.stats().active).toBe(0);
    await expect(pool.run("fake", { prompt: "after" })).rejects.toThrow(/shutting down/);
  });
});

describe("llm-api adapter (mock HTTP)", () => {
  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  it("POSTs to /chat/completions with Bearer key, parses content + usage", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return jsonResponse(200, {
        id: "cmpl-1",
        model: "test-model",
        choices: [{ message: { role: "assistant", content: "hello back" } }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      });
    }) as typeof fetch;
    const adapter = new LlmApiAdapter({
      baseUrl: "https://llm.example/v1/",
      apiKey: "sk-super-secret",
      model: "test-model",
      fetch: fakeFetch,
    });
    expect(await adapter.isAvailable()).toBe(true);
    const result = await adapter.run({ prompt: "hi there", system: "be nice" }, { metadata: { runId: "r1" } });
    expect(result.output).toBe("hello back");
    expect(result.inputTokens).toBe(7);
    expect(result.outputTokens).toBe(3);
    expect(result.model).toBe("test-model");
    expect(result.runId).toBe("r1");
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://llm.example/v1/chat/completions");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-super-secret");
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.model).toBe("test-model");
    expect(body.messages).toEqual([
      { role: "system", content: "be nice" },
      { role: "user", content: "hi there" },
    ]);
  });

  it("never leaks the API key in error messages (HTTP error, network error, thrown error message)", async () => {
    const secret = "sk-LEAK-CANARY-123";
    const httpErrFetch = (async () =>
      jsonResponse(401, { error: { message: `invalid key ${secret}` } })) as typeof fetch;
    const adapter = new LlmApiAdapter({ baseUrl: "https://llm.example/v1", apiKey: secret, model: "m", fetch: httpErrFetch });
    let caught: unknown;
    try {
      await adapter.run({ prompt: "x" }, {});
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgentRunError);
    expect((caught as Error).message).not.toContain(secret);
    expect((caught as Error).message).toContain("HTTP 401");
    expect((caught as Error).message).not.toContain("invalid key");

    const netErrFetch = (async () => {
      throw new Error(`connect failed with header auth Bearer ${secret}`);
    }) as typeof fetch;
    const adapter2 = new LlmApiAdapter({ baseUrl: "https://llm.example/v1", apiKey: secret, model: "m", fetch: netErrFetch });
    let caught2: unknown;
    try {
      await adapter2.run({ prompt: "x" }, {});
    } catch (err) {
      caught2 = err;
    }
    expect((caught2 as Error).message).not.toContain(secret);
  });

  it("times out and aborts cleanly", async () => {
    const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as typeof fetch;
    const adapter = new LlmApiAdapter({ baseUrl: "https://llm.example/v1", model: "m", fetch: hangingFetch });
    let caught: unknown;
    try {
      await adapter.run({ prompt: "x" }, { timeoutMs: 100 });
    } catch (err) {
      caught = err;
    }
    expect((caught as AgentRunError).status).toBe("timed_out");

    const controller = new AbortController();
    const p = adapter.run({ prompt: "x" }, { timeoutMs: 5000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    let caught2: unknown;
    try {
      await p;
    } catch (err) {
      caught2 = err;
    }
    expect((caught2 as AgentRunError).status).toBe("cancelled");
  });

  it("pool auto-registers llm-api from llmApi config and runs through it", async () => {
    const fakeFetch = (async () =>
      jsonResponse(200, { choices: [{ message: { content: "pooled" } }] })) as typeof fetch;
    const pool = new AgentPool({
      registerBuiltinCli: false,
      llmApi: { baseUrl: "https://llm.example/v1", apiKey: "k", model: "m", fetch: fakeFetch },
    });
    expect(pool.listAdapters().map((a) => a.id)).toContain("llm-api");
    const res = await pool.runPreferred("llm-api", { prompt: "hi" });
    expect(res.output).toBe("pooled");
    await pool.shutdown();
  });
});

describe("built-in CLI adapter descriptors", () => {
  it("registers codex/claude/orca/agy/dsh by default with declared kinds", () => {
    const pool = new AgentPool({ availableProbe: () => false });
    const ids = pool.listAdapters().map((a) => a.id).sort();
    expect(ids).toEqual(["agy", "claude", "codex", "dsh", "orca"]);
    for (const d of pool.listAdapters()) {
      expect(d.kind).toBe("cli");
      expect(d.implemented).toBe(true);
    }
  });
});
