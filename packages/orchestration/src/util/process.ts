/**
 * Hardened process-group utility used to spawn and reliably tear down CLI
 * agent subprocesses.
 *
 * Guarantees:
 *  - Explicit argv array only (callers NEVER use `shell: true`).
 *  - `detached: true` on POSIX so the child leads its own process group; we
 *    tear down the WHOLE group via `process.kill(-pid, signal)`.
 *  - `SIGTERM` -> grace period -> `SIGKILL` teardown, with zero leaked
 *    grandchildren when the parent exits.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** Optional stdin payload; the stream is closed after writing. */
  stdin?: string;
  /** Grace period between SIGTERM and SIGKILL (ms). */
  killGraceMs: number;
}

export interface RunningProcess {
  child: ChildProcess;
  /** Resolves once the child process has exited. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Send SIGTERM to the whole process group, then SIGKILL after grace. */
  terminate: () => Promise<void>;
  /** Synchronously check whether the process is still alive. */
  isAlive: () => boolean;
}

function groupAlive(pid: number): boolean {
  try {
    // Signal 0 probes existence of the whole process group.
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function spawnProcessGroup(spec: SpawnSpec): RunningProcess {
  const isPosix = process.platform !== "win32";
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    // POSIX: new session/process-group leader so a negative-pid kill hits the
    // whole tree. Windows uses taskkill on the pid.
    detached: isPosix,
    windowsHide: true,
    shell: false,
  });

  let exited = false;
  let exitResolve!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    exitResolve = resolve;
  });

  child.once("exit", (code, signal) => {
    exited = true;
    exitResolve({ code, signal });
  });
  child.once("error", () => {
    exited = true;
    exitResolve({ code: null, signal: null });
  });

  if (spec.stdin !== undefined && child.stdin) {
    child.stdin.on("error", () => {
      /* EPIPE when child exits early; ignored */
    });
    child.stdin.end(spec.stdin);
  } else {
    child.stdin?.end();
  }

  const pid = child.pid;

  const signalGroup = (sig: NodeJS.Signals): void => {
    if (pid === undefined) return;
    if (isPosix) {
      try {
        process.kill(-pid, sig);
      } catch {
        /* ESRCH: already gone */
      }
      // Fallback if the group call failed for any reason.
      try {
        process.kill(pid, sig);
      } catch {
        /* already gone */
      }
    } else {
      if (sig === "SIGKILL") {
        try {
          spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          /* ignore */
        }
      }
      try {
        child.kill(sig);
      } catch {
        /* ignore */
      }
    }
  };

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const groupEmpty = (): boolean => pid === undefined || !isPosix || !groupAlive(pid);

  const terminate = async (): Promise<void> => {
    // Only skip teardown when the DIRECT child has exited AND (on POSIX) the
    // whole process group is already gone. A direct child that exited can
    // still leave surviving grandchildren in its process group (`groupAlive`
    // true) — those MUST be signalled too.
    if (exited && groupEmpty()) return;
    signalGroup("SIGTERM");
    // Wait up to grace for the child to exit AND the group to empty out.
    const deadline = Date.now() + spec.killGraceMs;
    while (Date.now() < deadline) {
      if (exited && groupEmpty()) break;
      await sleep(10);
    }
    if (pid !== undefined) {
      // Kill stragglers in the group even if the direct child exited.
      if (isPosix) {
        if (groupAlive(pid) || !exited) signalGroup("SIGKILL");
      } else if (!exited) {
        signalGroup("SIGKILL");
      }
    }
    if (!exited) {
      const hardDeadline = Date.now() + 2000;
      while (!exited && Date.now() < hardDeadline) await sleep(10);
    }
    // Wait for surviving group members to actually disappear after SIGKILL
    // (bounded), so callers observe a fully torn-down tree.
    const groupDeadline = Date.now() + 2000;
    while (!groupEmpty() && Date.now() < groupDeadline) await sleep(10);
  };

  return {
    child,
    exited: exitedPromise,
    terminate,
    isAlive: () => {
      if (!exited) return true;
      if (pid === undefined) return false;
      return pidAlive(pid) || (isPosix && groupAlive(pid));
    },
  };
}
