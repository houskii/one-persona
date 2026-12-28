/**
 * Built-in CLI agent adapter specs: `codex`, `claude`, `orca`, `agy`, `dsh`.
 *
 * Each adapter is driven by the shared hardened `CliAgentRunner`. Prompts are
 * delivered on stdin by default (no argument quoting issues, no shell), with
 * the command only taking explicit fixed argv flags.
 */
import { CliAgentRunner, isExecutableAvailable, type CliAgentConfig } from "./cli-runner.js";
import type { AgentAdapter, AgentDescriptor, AgentRunOptions, AgentRunResult, AgentTask } from "./types.js";

/** Base class: wraps a `CliAgentRunner` as an `AgentAdapter`. */
export class CliAgentAdapter implements AgentAdapter {
  readonly id: string;
  readonly kind = "cli" as const;
  readonly descriptor: AgentDescriptor;
  protected readonly runner: CliAgentRunner;

  constructor(config: CliAgentConfig, label: string, runnerOptions?: { availableProbe?: (command: string) => boolean | Promise<boolean> }) {
    this.id = config.id;
    this.descriptor = { id: config.id, kind: "cli", label, implemented: true };
    this.runner = new CliAgentRunner({ config, availableProbe: runnerOptions?.availableProbe });
  }

  isAvailable(): Promise<boolean> {
    return this.runner.isAvailable();
  }

  run(task: AgentTask, opts: AgentRunOptions): Promise<AgentRunResult> {
    const runId = opts.metadata?.runId;
    const rid = typeof runId === "string" ? runId : `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return this.runner.run(task, opts, rid);
  }
}

/** Built-in CLI agent command tables. Fixed flags only; prompts go via stdin. */
export const BUILTIN_CLI_SPECS: Record<"codex" | "claude" | "orca" | "agy" | "dsh", { label: string; config: CliAgentConfig }> = {
  codex: {
    label: "Codex CLI",
    config: {
      id: "codex",
      command: "codex",
      args: ["exec", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check"],
      argsTemplate: ["-"],
      stdinPrompt: true,
    },
  },
  claude: {
    label: "Claude Code CLI",
    config: {
      id: "claude",
      command: "claude",
      args: ["-p"],
      stdinPrompt: true,
    },
  },
  orca: {
    label: "Orca CLI",
    config: {
      id: "orca",
      command: "orca",
      args: ["agent", "run"],
      stdinPrompt: true,
    },
  },
  agy: {
    label: "Agy CLI",
    config: {
      id: "agy",
      command: "agy",
      args: [],
      stdinPrompt: true,
    },
  },
  dsh: {
    label: "DSH CLI",
    config: {
      id: "dsh",
      command: "dsh",
      args: [],
      stdinPrompt: true,
    },
  },
};

export function createBuiltinCliAdapter(
  id: "codex" | "claude" | "orca" | "agy" | "dsh",
  overrides: Partial<CliAgentConfig> = {},
  options?: { availableProbe?: (command: string) => boolean | Promise<boolean> },
): CliAgentAdapter {
  const spec = BUILTIN_CLI_SPECS[id];
  return new CliAgentAdapter({ ...spec.config, ...overrides, id }, spec.label, options);
}

/**
 * Register a custom generic `cli` adapter, or override any built-in.
 * `config.id` defaults to `"cli"`.
 */
export function createCustomCliAdapter(
  config: Partial<CliAgentConfig> & { command: string },
  options?: { label?: string; availableProbe?: (command: string) => boolean | Promise<boolean> },
): CliAgentAdapter {
  const full: CliAgentConfig = {
    id: "cli",
    args: [],
    stdinPrompt: true,
    ...config,
  };
  return new CliAgentAdapter(full, options?.label ?? `Custom CLI (${full.command})`, options);
}

/** Convenience: default PATH availability probe re-exported so tests can reuse it. */
export { isExecutableAvailable };
