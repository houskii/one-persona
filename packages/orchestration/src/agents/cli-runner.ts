/**
 * Hardened CLI agent runner shared by every CLI adapter (`codex`, `claude`,
 * `orca`, `agy`, `dsh`, generic `cli`).
 *
 * Security / hygiene invariants:
 *  - Explicit argv array passed to `spawn` with `shell: false` (never a shell
 *    string, so no command injection through prompt text).
 *  - Sanitized environment allowlist (secrets from the parent env are not
 *    propagated unless explicitly opted in).
 *  - Hard timeout, `AbortSignal`, and stdout/stderr byte cap.
 *  - Process-group spawn + reliable `SIGTERM` -> grace -> `SIGKILL` teardown
 *    so zero orphan child processes survive timeout, cancel, or shutdown.
 */
import { existsSync } from "node:fs";
import { isAbsolute, delimiter } from "node:path";

import { AgentRunError, type AgentRunOptions, type AgentRunResult, type AgentTask } from "./types.js";
import { spawnProcessGroup } from "../util/process.js";

/** Default output cap per stream (2 MiB). */
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
/** Default hard timeout for CLI runs. */
export const DEFAULT_TIMEOUT_MS = 60_000;
/** Grace period between SIGTERM and SIGKILL for process-group teardown. */
export const DEFAULT_KILL_GRACE_MS = 500;

/** Environment variables that are explicitly NOT passed down to agents. */
const ENV_DENYLIST = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "ONE_PERSONA_API_KEY",
  "ONEPERSONA_API_KEY",
]);

/** Variables always allowed through when present in the parent env. */
const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

/**
 * Build a sanitized env from the parent env: `allowlist` entries that exist,
 * minus denylisted secrets, plus explicit `extra` values.
 */
export function buildSanitizedEnv(
  parent: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    if (ENV_DENYLIST.has(key)) continue;
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new TypeError(`invalid extra env key: ${JSON.stringify(key)}`);
    }
    env[key] = value;
  }
  return env;
}

export interface CliTemplateContext {
  prompt: string;
  system?: string;
  cwd?: string;
  taskId: string;
}

export interface CliAgentConfig {
  id: string;
  /** Executable name (looked up on PATH) or absolute path. */
  command: string;
  /** Fixed argv args (no shell). */
  args?: string[];
  /**
   * Args template. Tokens: `{{prompt}}`, `{{system}}`, `{{cwd}}`, `{{taskId}}`.
   * Each token is replaced inside an element, never concatenated into a
   * shell command.
   */
  argsTemplate?: string[];
  /** Deliver the prompt on stdin (default true when no `{{prompt}}` in args). */
  stdinPrompt?: boolean;
  /** Extra env merged over the sanitized allowlist. */
  env?: Record<string, string>;
  /** Default working directory. */
  cwd?: string;
  /** Default timeout (ms). */
  timeoutMs?: number;
  /** Default output cap (bytes). */
  maxOutputBytes?: number;
  /** Grace before SIGKILL (ms). */
  killGraceMs?: number;
  /** Optional availability probe (overrides PATH lookup). */
  available?: () => Promise<boolean> | boolean;
}

export function renderArgTemplate(template: string, ctx: CliTemplateContext): string {
  return template
    .replaceAll("{{prompt}}", ctx.prompt)
    .replaceAll("{{system}}", ctx.system ?? "")
    .replaceAll("{{cwd}}", ctx.cwd ?? "")
    .replaceAll("{{taskId}}", ctx.taskId);
}

/** Build argv from a config + task. Never uses a shell. */
export function buildArgv(config: CliAgentConfig, task: AgentTask, taskId: string, cwd?: string): {
  argv: string[];
  usesStdinPrompt: boolean;
} {
  const hasPromptToken = (config.argsTemplate ?? []).some((a) => a.includes("{{prompt}}"));
  const argv: string[] = [...(config.args ?? [])];
  if (task.model) {
    if (!["codex", "claude"].includes(config.id) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(task.model)) {
      throw new Error("unsupported model override");
    }
    argv.push("--model", task.model);
  }
  if (config.argsTemplate && config.argsTemplate.length > 0) {
    const ctx: CliTemplateContext = { prompt: task.prompt, system: task.system, cwd, taskId };
    for (const token of config.argsTemplate) argv.push(renderArgTemplate(token, ctx));
  }
  const usesStdinPrompt = config.stdinPrompt ?? (config.argsTemplate ? !hasPromptToken : true);
  return { argv, usesStdinPrompt };
}

/** Check whether an executable exists on PATH or is an existing absolute/relative path. */
export function isExecutableAvailable(command: string, envPath?: string): boolean {
  if (command.trim() === "") return false;
  if (command.includes("/") || command.includes("\\")) {
    return existsSync(command);
  }
  const pathValue = envPath ?? process.env.PATH ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = `${dir}${isAbsolute(dir) ? "/" : "/"}${command}`;
    if (existsSync(candidate)) return true;
  }
  return false;
}

export interface CliAgentRunnerOptions {
  config: CliAgentConfig;
  /** Injectable availability probe (tests). */
  availableProbe?: (command: string) => Promise<boolean> | boolean;
}

/**
 * A single CLI adapter implementation backed by `CliAgentConfig`. Shared by all
 * built-in CLI agents and by custom `cli` registrations.
 */
export class CliAgentRunner {
  readonly config: CliAgentConfig;
  private readonly availableProbe?: (command: string) => Promise<boolean> | boolean;

  constructor(options: CliAgentRunnerOptions) {
    this.config = options.config;
    this.availableProbe = options.availableProbe;
  }

  get id(): string {
    return this.config.id;
  }

  async isAvailable(): Promise<boolean> {
    if (this.config.available) return await this.config.available();
    if (this.availableProbe) return await this.availableProbe(this.config.command);
    return isExecutableAvailable(this.config.command);
  }

  /**
   * Run one task with full timeout / abort / byte-cap / process-group teardown.
   */
  async run(task: AgentTask, opts: AgentRunOptions, runId: string): Promise<AgentRunResult> {
    const startMs = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = opts.maxOutputBytes ?? this.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const killGraceMs = this.config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const cwd = opts.cwd ?? task.cwd ?? this.config.cwd;
    const { argv, usesStdinPrompt } = buildArgv(this.config, task, task.id ?? runId, cwd);
    const env = buildSanitizedEnv(process.env, this.config.env ?? {});

    if (opts.signal?.aborted) {
      throw new AgentRunError("agent run cancelled before start", "cancelled");
    }

    const proc = spawnProcessGroup({
      command: this.config.command,
      args: argv,
      cwd,
      env,
      stdin: usesStdinPrompt ? (task.system && !this.config.argsTemplate?.some(t => t.includes("{{system}}"))
        ? task.system + "\n\n" + task.prompt : task.prompt) : undefined,
      killGraceMs,
    });

    const child = proc.child;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let killedReason: "timed_out" | "cancelled" | "output_limit" | null = null;
    let spawnError: Error | null = null;

    const terminateNow = async (reason: "timed_out" | "cancelled" | "output_limit"): Promise<void> => {
      if (killedReason === null) killedReason = reason;
      await proc.terminate();
    };

    const timer = setTimeout(() => {
      void terminateNow("timed_out");
    }, timeoutMs);
    timer.unref?.();

    const onAbort = (): void => {
      void terminateNow("cancelled");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    // A stream that overflows `maxOutputBytes` is treated as runaway: capture
    // stops being the answer, and the WHOLE process group is terminated
    // immediately so the child cannot keep spamming stdout/stderr forever.
    const onOverflow = (): void => {
      truncated = true;
      void terminateNow("output_limit");
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (killedReason !== null) return;
      const remaining = maxOutputBytes - stdoutBytes;
      if (remaining <= 0) {
        onOverflow();
        return;
      }
      if (chunk.length > remaining) {
        const slice = chunk.subarray(0, remaining);
        stdoutBytes += slice.length;
        stdout += slice.toString("utf8");
        onOverflow();
        return;
      }
      stdoutBytes += chunk.length;
      stdout += chunk.toString("utf8");
      opts.onOutput?.(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (killedReason !== null) return;
      const remaining = maxOutputBytes - stderrBytes;
      if (remaining <= 0) {
        onOverflow();
        return;
      }
      if (chunk.length > remaining) {
        stderr += chunk.subarray(0, remaining).toString("utf8");
        stderrBytes = maxOutputBytes;
        onOverflow();
        return;
      }
      stderrBytes += chunk.length;
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      spawnError = err;
    });

    try {
      const { code, signal } = await proc.exited;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const elapsedMs = Date.now() - startMs;

      if (killedReason !== null) {
        // Verify the process group is actually dead before resolving.
        await proc.terminate();
        const status = killedReason;
        const msg =
          status === "timed_out"
            ? `agent ${this.config.id} timed out after ${timeoutMs}ms`
            : status === "output_limit"
              ? `agent ${this.config.id} output exceeded maxOutputBytes (${maxOutputBytes} bytes)`
              : `agent ${this.config.id} was cancelled`;
        throw new AgentRunError(msg, status === "output_limit" ? "failed" : status, { exitCode: code, stderr });
      }
      if (spawnError) {
        throw new AgentRunError(
          `failed to spawn agent ${this.config.id}: ${(spawnError as Error).message}`,
          "failed",
          { exitCode: code, stderr },
        );
      }
      if (code !== 0) {
        throw new AgentRunError(
          `agent ${this.config.id} exited with code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}`,
          "failed",
          { exitCode: code, stderr },
        );
      }
      return {
        runId,
        agentId: this.config.id,
        status: "completed",
        output: stdout,
        stderr,
        exitCode: code,
        elapsedMs,
        outputBytes: Buffer.byteLength(stdout, "utf8"),
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      // Ensure no stragglers survive even on the happy path.
      if (proc.isAlive()) await proc.terminate();
    }
  }
}
