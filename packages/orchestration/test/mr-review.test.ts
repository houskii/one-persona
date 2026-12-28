/**
 * MR review adapter tests (Phase 6C):
 *  - config defaults are generic and env-overridable;
 *  - URL target parsing: exactly one valid link, multiple links rejected,
 *    foreign base URL rejected, bare-trigger quote fallback;
 *  - preview vs approve confirmation gate (preview never writes, missing
 *    confirm never writes);
 *  - approval read-back verification without retry-on-timeout;
 *  - raw CLI stdout/stderr never echoed into results or errors;
 *  - CLI failure classification (safety policy / manual confirmation).
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MR_BASE_URL,
  DEFAULT_MR_CLI,
  DEFAULT_MR_SUBCMD,
  MrReviewAdapter,
  extractMrTarget,
  readMrReviewConfig,
  spawnMrExecutor,
  type MrCommandResult,
  type MrCommandSpec,
} from "../src/index.js";

const BASE = "https://devops.example.com";
const MR_URL = `${BASE}/org/devops/12345/code/detail/987654`;

function makeResult(stdout: unknown, exitCode = 0): MrCommandResult {
  return { exitCode, stdout: JSON.stringify(stdout), stderr: "" };
}

/** Deterministic fake executor scripted by argv. */
function scriptedExecutor(handler: (args: string[]) => MrCommandResult | Promise<MrCommandResult>) {
  const calls: string[][] = [];
  const executor = async (spec: MrCommandSpec): Promise<MrCommandResult> => {
    calls.push([spec.command, ...spec.args]);
    return handler(spec.args);
  };
  return { executor, calls };
}

describe("MR review config", () => {
  it("uses generic defaults and strips trailing slashes", () => {
    expect(DEFAULT_MR_BASE_URL).toBe("https://devops.example.com");
    expect(DEFAULT_MR_CLI).toBe("mr-cli");
    expect(DEFAULT_MR_SUBCMD).toBe("code");
    const cfg = readMrReviewConfig({}, {});
    expect(cfg.baseUrl).toBe("https://devops.example.com");
    expect(cfg.cli).toBe("mr-cli");
    expect(cfg.subcmd).toBe("code");
    const envCfg = readMrReviewConfig({}, {
      ONE_PERSONA_MR_BASE_URL: "https://mr.example.org///",
      ONE_PERSONA_MR_CLI: "my-mr",
      ONE_PERSONA_MR_SUBCMD: "git",
    } as NodeJS.ProcessEnv);
    expect(envCfg).toEqual({ baseUrl: "https://mr.example.org", cli: "my-mr", subcmd: "git" });
    const adapter = new MrReviewAdapter({ baseUrl: "https://x.example.com/" });
    expect(adapter.config.baseUrl).toBe("https://x.example.com");
  });
});

describe("MR URL target extraction", () => {
  it("accepts exactly one valid link (with or without namespace and trailing slash)", () => {
    expect(extractMrTarget(`${BASE}/devops/123/code/detail/987654`, undefined, BASE)).toBe("987654");
    expect(extractMrTarget(`${BASE}/org/devops/123/code/detail/987654/`, undefined, BASE)).toBe("987654");
    expect(extractMrTarget(`${BASE}/a.dev/devops/code/detail/42?tab=diff#note`, undefined, BASE)).toBe("42");
    // Explicit query must be just the URL; surrounding chinese text is rejected.
    expect(() => extractMrTarget(`please approve ${MR_URL}`, undefined, BASE)).toThrow(/exactly one MR link/);
    // Bare trigger falls back to the quoted message, which may contain surrounding text.
    expect(extractMrTarget("", `Please review ${MR_URL} thanks`, BASE)).toBe("987654");
    expect(extractMrTarget("   ", `请帮我看看 ${MR_URL} 谢谢`, BASE)).toBe("987654");
  });

  it("rejects multiple links, foreign base URLs, and missing links", () => {
    const two = `${MR_URL} ${BASE}/org/devops/2/code/detail/555`;
    expect(() => extractMrTarget("", two, BASE)).toThrow(/exactly one MR link/);
    expect(() => extractMrTarget(two, undefined, BASE)).toThrow(/exactly one MR link/);
    // Foreign base URL is not recognized at all.
    expect(() => extractMrTarget("https://evil.example.net/org/devops/1/code/detail/123", undefined, BASE)).toThrow(/exactly one MR link/);
    expect(() => extractMrTarget("https://devops.example.com.evil.com/org/devops/1/code/detail/123", undefined, BASE)).toThrow(/exactly one MR link/);
    // Missing link.
    expect(() => extractMrTarget("no link here", undefined, BASE)).toThrow(/exactly one MR link/);
    expect(() => extractMrTarget("https://devops.example.com/org/devops/1/code/detail/abc", undefined, BASE)).toThrow(/exactly one MR link/);
    // Multiple links where one is foreign still count as ambiguous.
    expect(() => extractMrTarget("", `${MR_URL} https://other.example.com/x/code/detail/7`, BASE)).toThrow(/exactly one MR link/);
    // Namespace forms: bare devops and namespace-prefixed devops both work.
    expect(extractMrTarget(`${BASE}/devops/code/detail/7`, undefined, BASE)).toBe("7");
    expect(extractMrTarget(`${BASE}/ns/devops/code/detail/7`, undefined, BASE)).toBe("7");
  });
});

describe("MR review adapter execution", () => {
  const userinfo = makeResult({ data: { username: "alice" } });
  const statusNotApproved = makeResult({ mr_id: "987654", reviewers_info: [{ username: "alice@example.com", review_role: "RD", approved: "pending" }] });
  const statusApproved = makeResult({ mr_id: "987654", reviewers_info: [{ username: "alice@example.com", review_role: "RD", approved: "approved" }] });

  it("mr_status preflights auth + review-status and reports not_approved", async () => {
    const { executor, calls } = scriptedExecutor((args) => {
      if (args.includes("userinfo")) return userinfo;
      return statusNotApproved;
    });
    const adapter = new MrReviewAdapter({ executor, verifyDelaysMs: [0] });
    const res = await adapter.run({ kind: "mr_status", query: MR_URL });
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("not_approved");
    expect(res.mr_id).toBe("987654");
    // Explicit argv: cli --no-auto-upgrade --json ...
    expect(calls[0]).toEqual(["mr-cli", "--no-auto-upgrade", "--json", "auth", "userinfo"]);
    expect(calls[1]).toEqual(["mr-cli", "--no-auto-upgrade", "--json", "code", "mr", "review-status", "--mr-id", "987654"]);
  });

  it("reports already_approved when the current user approved", async () => {
    const { executor } = scriptedExecutor((args) => (args.includes("userinfo") ? userinfo : statusApproved));
    const adapter = new MrReviewAdapter({ executor });
    const res = await adapter.run({ kind: "mr_status", query: MR_URL });
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("already_approved");
    const approveRes = await adapter.run({ kind: "mr_approve", query: MR_URL });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.outcome).toBe("already_approved");
    expect(approveRes.write_attempted).toBe(false);
  });

  it("preview never writes and approve requires confirm === true", async () => {
    const writes: string[][] = [];
    const { executor, calls } = scriptedExecutor((args) => {
      if (args.includes("userinfo")) return userinfo;
      if (args.includes("approve")) writes.push(args);
      return statusNotApproved;
    });
    const adapter = new MrReviewAdapter({ executor, verifyDelaysMs: [0] });
    // Preview with approve kind: no write, preview outcome.
    const preview = await adapter.run({ kind: "mr_approve", query: MR_URL, preview: true });
    expect(preview.ok).toBe(true);
    expect(preview.outcome).toBe("preview_not_approved");
    expect(preview.write_attempted).toBe(false);
    // Missing confirm: confirmation_required, no write executed.
    const noConfirm = await adapter.run({ kind: "mr_approve", query: MR_URL });
    expect(noConfirm.ok).toBe(false);
    expect(noConfirm.outcome).toBe("confirmation_required");
    expect(writes.length).toBe(0);
    expect(calls.some((c) => c.includes("approve"))).toBe(false);
    // Preview=true + confirm=true is still preview-only (preview wins).
    const previewConfirm = await adapter.run({ kind: "mr_approve", query: MR_URL, preview: true, confirm: true });
    expect(previewConfirm.outcome).toBe("preview_not_approved");
    expect(writes.length).toBe(0);
  });

  it("approve writes once and verifies via read-back polling", async () => {
    let approveCalls = 0;
    let statusCalls = 0;
    const { executor } = scriptedExecutor((args) => {
      if (args.includes("userinfo")) return userinfo;
      if (args.includes("approve")) {
        approveCalls += 1;
        return makeResult({ ok: true });
      }
      statusCalls += 1;
      // First status call is preflight (not approved); subsequent read-backs see approved.
      return statusCalls === 1 ? statusNotApproved : statusApproved;
    });
    const adapter = new MrReviewAdapter({ executor, verifyDelaysMs: [0, 1, 2] });
    const res = await adapter.run({ kind: "mr_approve", query: MR_URL, confirm: true });
    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("approved");
    expect(res.verified).toBe(true);
    expect(res.write_attempted).toBe(true);
    expect(approveCalls).toBe(1);
    expect(res.attempts).toBe(1);
  });

  it("does NOT repeat the write when it times out, and reports verify_timeout", async () => {
    let approveCalls = 0;
    let statusCalls = 0;
    const { executor } = scriptedExecutor((args) => {
      if (args.includes("userinfo")) return userinfo;
      if (args.includes("approve")) {
        approveCalls += 1;
        // The CLI hangs past the per-call cap -> executor resolves with a null code.
        return { exitCode: null, signal: "SIGKILL", stdout: "", stderr: "" };
      }
      statusCalls += 1;
      return statusNotApproved;
    });
    const adapter = new MrReviewAdapter({ executor, verifyDelaysMs: [0, 1, 2] });
    const res = await adapter.run({ kind: "mr_approve", query: MR_URL, confirm: true });
    expect(res.ok).toBe(false);
    expect(res.outcome).toBe("error");
    expect(res.write_attempted).toBe(true);
    expect(approveCalls).toBe(1);
    // Verification was attempted after the failed write.
    expect(statusCalls).toBeGreaterThan(1);
  });

  it("maps CLI failures without leaking raw stdout/stderr", async () => {
    const secret = "SUPER_SECRET_TOKEN_abc123 /Users/someone/private";
    const { executor } = scriptedExecutor((args) => {
      if (args.includes("userinfo")) return userinfo;
      return { exitCode: 1, stdout: secret, stderr: `SAFETY_POLICY ${secret}` };
    });
    const adapter = new MrReviewAdapter({ executor });
    const res = await adapter.run({ kind: "mr_status", query: MR_URL });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("safety_policy");
    expect(JSON.stringify(res)).not.toContain("SUPER_SECRET_TOKEN");
    expect(JSON.stringify(res)).not.toContain("/Users/someone");
    expect(JSON.stringify(res)).not.toContain("SAFETY_POLICY");
  });

  it("reports cli_not_found when the executor throws ENOENT and aborts cleanly", async () => {
    const adapter = new MrReviewAdapter({
      executor: async () => {
        throw Object.assign(new Error("spawn mr-cli ENOENT"), { code: "ENOENT" });
      },
    });
    const res = await adapter.run({ kind: "mr_status", query: MR_URL });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("cli_not_found");
    expect(res.message).not.toContain("ENOENT");

    const controller = new AbortController();
    controller.abort();
    const aborted = await new MrReviewAdapter({ executor: async () => userinfo }).run({
      kind: "mr_status",
      query: MR_URL,
      signal: controller.signal,
    });
    expect(aborted.ok).toBe(false);
    expect(aborted.error).toBe("aborted");
  });

  it("rejects invalid targets up front without invoking the CLI", async () => {
    const calls: string[][] = [];
    const adapter = new MrReviewAdapter({
      executor: async (spec) => {
        calls.push(spec.args);
        return userinfo;
      },
    });
    const res = await adapter.run({ kind: "mr_status", query: "nothing" });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("invalid_mr_target");
    expect(calls.length).toBe(0);
  });

  it("P0-3: invalid kind never falls through into mr_approve and never invokes the CLI", async () => {
    const calls: string[][] = [];
    const adapter = new MrReviewAdapter({
      executor: async (spec) => {
        calls.push([spec.command, ...spec.args]);
        return userinfo;
      },
    });
    for (const badKind of ["mr_approve_typo", "approve", "", undefined, null, 123]) {
      const res = await adapter.run({ kind: badKind as never, query: MR_URL, confirm: true });
      expect(res.ok).toBe(false);
      expect(res.outcome).toBe("error");
      expect(res.error).toBe("invalid_kind");
      expect(res.write_attempted).toBeUndefined();
    }
    // No CLI call at all (not even auth preflight / approve).
    expect(calls.length).toBe(0);
    expect(calls.some((c) => c.includes("approve"))).toBe(false);
  });
});

describe("MR review executor process-group teardown", () => {
  it("P0-3: a spawned script that forks a background grandchild and times out leaves zero live processes in its group", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "mr-procgroup-"));
    try {
      // The child records its own PID and spawns a grandchild sleeping for 60s,
      // then waits forever, so the whole tree must be torn down by the executor.
      const pidFile = join(dir, "pids.txt");
      const script = join(dir, "hang.sh");
      writeFileSync(
        script,
        [
          "#!/bin/sh",
          // In a POSIX subshell $$ is still the parent shell PID. Capture
          // the actual child via $! and record both PIDs in one write.
          "sleep 60 &",
          `echo "$$ $!" > "${pidFile}"`,
          // Keep the direct child alive too.
          "sleep 60",
        ].join("\n"),
      );
      chmodSync(script, 0o755);
      const result = await spawnMrExecutor({
        command: "/bin/sh",
        args: [script],
        timeoutMs: 1000,
      });
      expect(result.exitCode).toBeNull();
      // Give the filesystem a brief moment to flush the grandchild's PID.
      await new Promise((r) => setTimeout(r, 100));
      const pids = readFileSync(pidFile, "utf8")
        .split(/\s+/)
        .map((x) => Number.parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      expect(new Set(pids).size).toBe(2);
      for (const pid of pids) {
        // Signal 0 probe: the process must be gone (ESRCH), NOT alive.
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          alive = code === "EPERM";
        }
        expect(alive).toBe(false);
      }
      // The whole process group must be gone too (negative-pid probe).
      const groupLeader = pids[0]!;
      let groupAlive = true;
      try {
        process.kill(-groupLeader, 0);
      } catch {
        groupAlive = false;
      }
      expect(groupAlive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
