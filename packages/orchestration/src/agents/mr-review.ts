/**
 * MR review adapter (Phase 6C) — the ONLY place L3 is allowed to run the
 * MR review CLI for the AMA `mr_status` / `mr_approve` actions.
 *
 * Ported from the v1 `ama_mr.py` primitives with the same safety contract:
 *  - Defaults are generic (`ONE_PERSONA_MR_BASE_URL` -> `https://devops.example.com`,
 *    `ONE_PERSONA_MR_CLI` -> `mr-cli`, `ONE_PERSONA_MR_SUBCMD` -> `code`); the
 *    env vars override them and a trailing slash is always stripped.
 *  - `extractMrTarget(query, quote, baseUrl)` accepts exactly ONE valid
 *    `<baseUrl>/(<ns>/)?devops(/<id>)?/code/detail/<numeric-id>` link. An
 *    explicit `query` must be JUST that URL; a bare trigger uses the quoted
 *    message and must contain exactly one link.
 *  - The CLI is executed strictly via `spawn` with `shell: false` and an
 *    explicit argv `[cli, "--no-auto-upgrade", "--json", ...]`, detached in
 *    its own process group with a deadline-driven SIGTERM -> SIGKILL teardown.
 *  - Preflight verifies the current user (`auth userinfo`) and the existing
 *    review status (`<subcmd> mr review-status --mr-id <id>`).
 *  - `mr_approve` requires `preview !== true` AND `confirm === true`. The
 *    write is attempted at most ONCE (a timeout never repeats it) and the
 *    approval is verified via bounded read-back polling of `review-status`.
 *  - Raw CLI stdout/stderr is NEVER echoed into results or errors.
 *  - An injectable `executor` makes all calls deterministic in tests; the
 *    default executor is never invoked unless the adapter actually runs.
 */
import { isAbsolute, join } from "node:path";
import { accessSync, constants as fsConstants } from "node:fs";
import { spawnProcessGroup } from "../util/process.js";

export const DEFAULT_MR_BASE_URL = "https://devops.example.com";
export const DEFAULT_MR_CLI = "mr-cli";
export const DEFAULT_MR_SUBCMD = "code";

export type MrActionKind = "mr_status" | "mr_approve";

export interface MrReviewConfig {
  /** Base URL of the MR platform (default `ONE_PERSONA_MR_BASE_URL` or generic default). */
  baseUrl: string;
  /** MR CLI binary name or absolute path (default `ONE_PERSONA_MR_CLI` or `mr-cli`). */
  cli: string;
  /** CLI subcommand prefixed before `mr` (default `ONE_PERSONA_MR_SUBCMD` or `code`). */
  subcmd: string;
}

/** One completed CLI invocation. `stdout`/`stderr` are for the adapter only, never surfaced. */
export interface MrCommandResult {
  /** Exit code, or `null` when the process was terminated by a signal. */
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface MrCommandSpec {
  command: string;
  args: string[];
  /** Wall-clock timeout for this single invocation (ms). */
  timeoutMs: number;
  signal?: AbortSignal;
}

export type MrCommandExecutor = (spec: MrCommandSpec) => Promise<MrCommandResult>;

export interface MrReviewAdapterOptions extends Partial<MrReviewConfig> {
  /** Total deadline for the whole operation (ms, default 60_000). */
  timeoutMs?: number;
  /** Per-CLI-call cap (ms, default 20_000). */
  callTimeoutMs?: number;
  /** Read-back poll delays for approval verification (ms, default `[0, 1000, 2000]`). */
  verifyDelaysMs?: number[];
  /** Injectable executor (tests). Defaults to a real `spawn` (shell: false) executor. */
  executor?: MrCommandExecutor;
  /** Env source override (tests). Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export interface MrReviewRunParams {
  kind: MrActionKind;
  query: string;
  quote?: string;
  /** `true` = dry-run: preflight only, never writes. */
  preview?: boolean;
  /** Explicit human confirmation required for `mr_approve`. */
  confirm?: boolean;
  /** Optional abort signal (e.g. AMA `stopRun`). */
  signal?: AbortSignal;
}

export interface MrReviewResult {
  ok: boolean;
  kind: MrActionKind;
  /** Extracted numeric MR id (when parsing succeeded). */
  mr_id?: string;
  /** Machine-readable outcome category; never contains raw CLI output. */
  outcome:
    | "approved"
    | "already_approved"
    | "not_approved"
    | "preview_not_approved"
    | "preview_already_approved"
    | "confirmation_required"
    | "error";
  /** Safe, user-presentable message (never raw CLI stdout/stderr). */
  message: string;
  /** Safe, bounded error code when `ok === false`. */
  error?: string;
  /** Whether the approval was verified via read-back (approved only). */
  verified?: boolean;
  /** Number of poll attempts performed during verification. */
  attempts?: number;
  /** Whether the write was actually attempted (never true on preview/confirmation failure). */
  write_attempted?: boolean;
}

export class MrReviewError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MrReviewError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Read MR review config from options/env, with generic defaults and trailing slash stripped. */
export function readMrReviewConfig(
  options: Partial<MrReviewConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): MrReviewConfig {
  const baseUrlRaw = options.baseUrl ?? env.ONE_PERSONA_MR_BASE_URL ?? DEFAULT_MR_BASE_URL;
  const baseUrl = String(baseUrlRaw || DEFAULT_MR_BASE_URL).replace(/\/+$/, "");
  const cli = String(options.cli ?? env.ONE_PERSONA_MR_CLI ?? DEFAULT_MR_CLI).trim() || DEFAULT_MR_CLI;
  const subcmd = String(options.subcmd ?? env.ONE_PERSONA_MR_SUBCMD ?? DEFAULT_MR_SUBCMD).trim() || DEFAULT_MR_SUBCMD;
  return { baseUrl, cli, subcmd };
}

// ---------------------------------------------------------------------------
// URL target extraction
// ---------------------------------------------------------------------------

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build the strict MR link matcher for a given base URL (v1 `link_pattern`). */
export function mrLinkPattern(baseUrl: string): RegExp {
  const base = baseUrl.replace(/\/+$/, "");
  return new RegExp(
    `(?<![A-Za-z0-9_?&=/])${escapeRegExp(base)}/(?:[A-Za-z0-9._-]+/)?devops(?:/[1-9][0-9]{0,18})?/code/detail/([1-9][0-9]{0,18})/?(?:[?#][^\\s<>\\[\\]()，。；、]*)?(?=$|[\\s<>\\[\\]()，。；、])`,
  );
}

/**
 * Extract the numeric MR id from a query/quote.
 *
 * Mirrors v1 `ama_mr.target`: an explicit query must be JUST the URL; a bare
 * trigger falls back to the quoted message. Exactly one link is accepted;
 * multiple links, foreign base URLs, or a missing link are rejected with a
 * `MrReviewError("invalid_mr_target", ...)`.
 */
export function extractMrTarget(query: string, quote: string | undefined, baseUrl: string): string {
  const trimmedQuery = (query ?? "").trim();
  const source = trimmedQuery || (quote ?? "");
  const pattern = mrLinkPattern(baseUrl);
  const global = new RegExp(pattern.source, "g");
  const matches = [...source.matchAll(global)];
  const linkCount = source.split("/code/detail/").length - 1;
  const exact = trimmedQuery
    ? new RegExp(`^(?:${pattern.source})$`).test(source)
    : true;
  if (matches.length !== 1 || linkCount !== 1 || !exact) {
    throw new MrReviewError(
      "invalid_mr_target",
      "Reference a message containing exactly one MR link, or paste the link directly after the command.",
    );
  }
  const id = matches[0]![1];
  if (!id) {
    throw new MrReviewError("invalid_mr_target", "MR link is missing a numeric id.");
  }
  return id;
}

// ---------------------------------------------------------------------------
// Default executor (spawn, shell: false, process-group teardown)
// ---------------------------------------------------------------------------

/** Resolve the CLI to an executable path via PATH (no shell). Returns null when missing. */
function resolveExecutable(cli: string, env: NodeJS.ProcessEnv): string | null {
  if (cli.includes("/") || isAbsolute(cli)) {
    try {
      accessSync(cli, fsConstants.X_OK);
      return cli;
    } catch {
      return null;
    }
  }
  const pathEnv = (env.PATH ?? "").split(":");
  for (const dir of pathEnv) {
    if (!dir) continue;
    const candidate = join(dir, cli);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      /* keep searching */
    }
  }
  return null;
}

/**
 * Default executor: spawn the CLI with an explicit argv and `shell: false`,
 * detached in its own process group (via the shared `spawnProcessGroup`
 * helper), and tear the WHOLE group down on timeout/abort
 * (SIGTERM -> grace -> SIGKILL until `groupAlive(-pid)` is false).
 *
 * Critically, the promise does NOT resolve when the direct child exits after a
 * timeout/abort: it awaits `proc.terminate()` first, so no grandchild left in
 * the process group survives past resolution.
 */
export const spawnMrExecutor: MrCommandExecutor = (spec) => {
  return new Promise<MrCommandResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let terminatePromise: Promise<void> | null = null;

    const proc = spawnProcessGroup({
      command: spec.command,
      args: spec.args,
      env: process.env,
      killGraceMs: 500,
    });
    proc.child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 512 * 1024) stdout += chunk.toString("utf8");
    });
    proc.child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString("utf8");
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, signal, stdout, stderr });
    };

    // Start whole-group teardown and resolve ONLY once it completes, so the
    // caller never observes surviving grandchildren past this promise.
    const beginTerminate = (): Promise<void> => {
      if (terminatePromise) return terminatePromise;
      terminating = true;
      terminatePromise = proc
        .terminate()
        .catch(() => undefined)
        .then(() => undefined);
      return terminatePromise;
    };

    const onAbort = (): void => {
      aborted = true;
      void beginTerminate().then(() => finish(null, "SIGKILL"));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void beginTerminate().then(() => finish(null, "SIGKILL"));
    }, Math.max(1, spec.timeoutMs));
    timer.unref?.();

    proc.child.once("error", () => {
      clearTimeout(timer);
      finish(null, null);
    });
    proc.child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (aborted || terminating) {
        // Never resolve before the whole process group is fully torn down,
        // even though the direct child has already exited.
        void beginTerminate().then(() => finish(null, signal ?? "SIGKILL"));
        return;
      }
      // Normal completion: the process group may still hold stragglers that
      // inherited the group; make sure none survive before resolving.
      if (proc.isAlive()) {
        void beginTerminate().then(() => finish(code, signal));
        return;
      }
      finish(code, signal);
    });

    if (spec.signal) {
      if (spec.signal.aborted) onAbort();
      else spec.signal.addEventListener("abort", onAbort, { once: true });
    }
    // `timedOut` is intentionally only used by the teardown resolution paths above.
    void timedOut;
  });
};

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 20_000;
const DEFAULT_VERIFY_DELAYS_MS = [0, 1000, 2000];

/** Safe messages keyed by bounded error code (mirrors v1 `ReviewError` copy). */
const SAFE_MESSAGE: Record<string, string> = {
  invalid_kind: "Invalid MR review action.",
  invalid_mr_target: "Reference a message containing exactly one MR link, or paste the link directly after the command.",
  cli_not_found: "The MR review CLI is not available on this host.",
  safety_policy_confirmation: "The MR review CLI requires manual confirmation.",
  safety_policy: "The MR review CLI policy forbids this operation.",
  cli_failed: "The MR review CLI command failed; check login and review permissions.",
  cli_timeout: "The MR review CLI did not return a result in time.",
  user_unknown: "Unable to confirm the current MR review CLI account.",
  account_changed: "The MR review CLI account changed while the operation was running.",
  status_unavailable: "Unable to verify the MR review status.",
  verify_timeout: "The approval result could not be confirmed; check the review platform.",
  aborted: "The MR review operation was cancelled.",
  timeout: "The MR review operation timed out.",
  preview_required: "Approval requires explicit confirmation.",
};

class ReviewFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(SAFE_MESSAGE[code] ?? "MR review failed.");
    this.name = "ReviewFailure";
    this.code = code;
  }
}

export class MrReviewAdapter {
  readonly config: MrReviewConfig;
  private readonly timeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly verifyDelaysMs: number[];
  private readonly executor: MrCommandExecutor;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: MrReviewAdapterOptions = {}) {
    this.env = options.env ?? process.env;
    this.config = readMrReviewConfig(options, this.env);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.callTimeoutMs = Math.max(1, options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
    this.verifyDelaysMs = options.verifyDelaysMs ?? DEFAULT_VERIFY_DELAYS_MS;
    this.executor = options.executor ?? spawnMrExecutor;
  }

  /** Read-only preflight: resolves the MR target and reports the current review status. Never writes. */
  async preview(params: { query: string; quote?: string; signal?: AbortSignal }): Promise<MrReviewResult> {
    return this.run({ kind: "mr_status", query: params.query, ...(params.quote !== undefined ? { quote: params.quote } : {}), preview: true, ...(params.signal ? { signal: params.signal } : {}) });
  }

  /**
   * Run an MR status check or an approval.
   *
   * `mr_approve` requires `preview !== true` AND `confirm === true`; otherwise
   * it returns the `confirmation_required` outcome WITHOUT invoking any write.
   * On timeout the write is never repeated; verification reads back
   * `review-status` with bounded polling.
   */
  async run(params: MrReviewRunParams): Promise<MrReviewResult> {
    const rawKind = (params as { kind?: unknown }).kind;
    // Strict kind validation BEFORE any CLI call: an invalid kind must NEVER
    // fall through into the `mr_approve` write path.
    if (rawKind !== "mr_status" && rawKind !== "mr_approve") {
      return {
        ok: false,
        kind: rawKind as MrActionKind,
        outcome: "error",
        message: SAFE_MESSAGE.invalid_kind ?? "Invalid MR review action.",
        error: "invalid_kind",
      };
    }
    const kind: MrActionKind = rawKind;
    const preview = params.preview === true;
    const signal = params.signal;
    const started = Date.now();
    const deadline = started + this.timeoutMs;

    let mrId: string;
    try {
      mrId = extractMrTarget(params.query ?? "", params.quote, this.config.baseUrl);
    } catch (err) {
      const code = err instanceof MrReviewError ? err.code : "invalid_mr_target";
      return {
        ok: false,
        kind,
        outcome: "error",
        message: SAFE_MESSAGE[code] ?? SAFE_MESSAGE.invalid_mr_target!,
        error: code,
      };
    }

    if (signal?.aborted) {
      return { ok: false, kind, mr_id: mrId, outcome: "error", message: SAFE_MESSAGE.aborted!, error: "aborted" };
    }

    let user: string | undefined;
    let approved = false;
    let accountChecked = false;
    const call = async (...args: string[]): Promise<Record<string, unknown>> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ReviewFailure("timeout");
      if (signal?.aborted) throw new ReviewFailure("aborted");
      const callTimeout = Math.min(remaining, this.callTimeoutMs);
      let result: MrCommandResult;
      try {
        result = await this.executor({
          command: this.config.cli,
          args: ["--no-auto-upgrade", "--json", ...args],
          timeoutMs: callTimeout,
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if ((err as { code?: string })?.code === "ENOENT") throw new ReviewFailure("cli_not_found");
        if ((err as { code?: string })?.code === "ABORT_ERR" || (err as { name?: string })?.name === "AbortError" || signal?.aborted) {
          throw new ReviewFailure("aborted");
        }
        if ((err as { code?: string })?.code === "ETIMEDOUT" || (err as { name?: string })?.name === "TimeoutError") {
          throw new ReviewFailure("cli_timeout");
        }
        throw new ReviewFailure("cli_failed");
      }
      if (signal?.aborted) throw new ReviewFailure("aborted");
      if (result.exitCode !== 0) {
        const raw = `${result.stdout}\n${result.stderr}`;
        if (raw.includes("SAFETY_POLICY_CONFIRMATION_REQUIRED")) throw new ReviewFailure("safety_policy_confirmation");
        if (raw.includes("SAFETY_POLICY")) throw new ReviewFailure("safety_policy");
        // A timed-out/aborted call surfaces as a null exit code.
        if (result.exitCode === null) throw new ReviewFailure("cli_timeout");
        throw new ReviewFailure("cli_failed");
      }
      try {
        const parsed = JSON.parse(result.stdout);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      } catch {
        // Approval is verified by a separate read; malformed JSON is treated as empty.
        return {};
      }
    };

    try {
      // Preflight: confirm the current account.
      const who = await call("auth", "userinfo");
      const data = who.data;
      const username = data && typeof data === "object" ? (data as Record<string, unknown>).username : undefined;
      if (typeof username !== "string" || username.trim() === "") {
        throw new ReviewFailure("user_unknown");
      }
      user = username.trim();
      accountChecked = true;

      const currentApproved = await (async (): Promise<boolean> => {
        const info = await call(this.config.subcmd, "mr", "review-status", "--mr-id", mrId);
        const reviewers = info.reviewers_info;
        if (String(info.mr_id ?? "") !== mrId || !Array.isArray(reviewers)) {
          throw new ReviewFailure("status_unavailable");
        }
        return reviewers.some((r) => {
          if (!r || typeof r !== "object") return false;
          const rec = r as Record<string, unknown>;
          const login = String(rec.username ?? "").split("@")[0]?.toLowerCase() ?? "";
          return login === user!.toLowerCase() && rec.review_role === "RD" && rec.approved === "approved";
        });
      })();
      approved = currentApproved;

      if (approved) {
        return {
          ok: true,
          kind,
          mr_id: mrId,
          outcome: preview && kind === "mr_approve" ? "preview_already_approved" : "already_approved",
          message: `MR ${mrId}: you have already approved this MR; no action needed.`,
          verified: true,
          ...(kind === "mr_approve" ? { write_attempted: false } : {}),
        };
      }

      if (kind === "mr_status") {
        return {
          ok: true,
          kind,
          mr_id: mrId,
          outcome: "not_approved",
          message: `MR ${mrId}: your approval was not found yet.`,
        };
      }

      // Explicit confirmation gate: checked AFTER preflight so an already
      // approved MR is reported (without a write) even without `confirm`.
      if (kind === "mr_approve" && !preview && params.confirm !== true) {
        return {
          ok: false,
          kind,
          mr_id: mrId,
          outcome: "confirmation_required",
          message: `MR ${mrId}: approval requires explicit confirmation (confirm=true, preview=false).`,
          error: "confirmation_required",
          write_attempted: false,
        };
      }

      if (preview) {
        return {
          ok: true,
          kind,
          mr_id: mrId,
          outcome: "preview_not_approved",
          message: `MR ${mrId}: your approval was not found yet. Preview only — nothing was submitted.`,
          write_attempted: false,
        };
      }

      // Explicit approval path: write is attempted AT MOST ONCE.
      let writeFailure: ReviewFailure | null = null;
      try {
        await call(this.config.subcmd, "mr", "approve", "--mr-id", mrId);
      } catch (err) {
        if (err instanceof ReviewFailure) writeFailure = err;
        else writeFailure = new ReviewFailure("cli_failed");
      }

      let pollAttempts = 0;
      for (const delay of this.verifyDelaysMs) {
        if (Date.now() + delay >= deadline) break;
        if (delay > 0) await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
        if (signal?.aborted) throw new ReviewFailure("aborted");
        pollAttempts += 1;
        try {
          // Re-verify the account has not changed before trusting the read-back.
          if (accountChecked) {
            const info = await call(this.config.subcmd, "mr", "review-status", "--mr-id", mrId);
            const reviewers = info.reviewers_info;
            if (String(info.mr_id ?? "") !== mrId || !Array.isArray(reviewers)) {
              throw new ReviewFailure("status_unavailable");
            }
            const nowApproved = reviewers.some((r) => {
              if (!r || typeof r !== "object") return false;
              const rec = r as Record<string, unknown>;
              const login = String(rec.username ?? "").split("@")[0]?.toLowerCase() ?? "";
              return login === user!.toLowerCase() && rec.review_role === "RD" && rec.approved === "approved";
            });
            if (nowApproved) {
              return {
                ok: true,
                kind,
                mr_id: mrId,
                outcome: "approved",
                message: `MR ${mrId}: approved and verified.`,
                verified: true,
                attempts: pollAttempts,
                write_attempted: true,
              };
            }
          }
        } catch (err) {
          // A transient read-back failure does not mean the write failed; stop polling.
          if (err instanceof ReviewFailure && (err.code === "aborted" || err.code === "timeout")) {
            if (err.code === "aborted") throw err;
          }
          break;
        }
      }

      if (writeFailure) {
        if (writeFailure.code === "aborted" || writeFailure.code === "timeout") {
          return {
            ok: false,
            kind,
            mr_id: mrId,
            outcome: "error",
            message: `MR ${mrId}: ${writeFailure.message}`,
            error: writeFailure.code,
            attempts: pollAttempts,
            write_attempted: true,
          };
        }
        return {
          ok: false,
          kind,
          mr_id: mrId,
          outcome: "error",
          message: `MR ${mrId}: ${writeFailure.message}`,
          error: writeFailure.code,
          attempts: pollAttempts,
          write_attempted: true,
        };
      }
      return {
        ok: false,
        kind,
        mr_id: mrId,
        outcome: "error",
        message: `MR ${mrId}: the approval result could not be confirmed; check the review platform.`,
        error: "verify_timeout",
        attempts: pollAttempts,
        write_attempted: true,
      };
    } catch (err) {
      const failure = err instanceof ReviewFailure ? err : new ReviewFailure("cli_failed");
      return {
        ok: false,
        kind,
        mr_id: mrId,
        outcome: "error",
        message: `MR ${mrId}: ${failure.message}`,
        error: failure.code,
      };
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
