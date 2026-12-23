/**
 * Scheduler unit tests:
 *  - 5-field cron parser edge cases (ranges, lists, steps, names, OR semantics,
 *    invalid input, impossible dates).
 *  - Interval scheduling.
 *  - Restart persistence: create -> run -> stop -> recreate from the same
 *    stateDir -> definitions, lastRunAtMs, nextRunAtMs and history preserved.
 *  - No concurrent double-fire (inFlight lock) for slow jobs and triggers.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SchedulerScenario, cronMatches, isValidCron, nextCronRun, parseCron } from "../src/index.js";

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

function localDate(y: number, m: number, d: number, hh: number, mm: number): Date {
  return new Date(y, m - 1, d, hh, mm, 0, 0);
}

describe("5-field cron parser", () => {
  it("parses wildcards, single values, ranges, lists and steps", () => {
    const fields = parseCron("*/15 9-17 1,15 * 1-5");
    expect([...fields.minutes].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...fields.hours].sort((a, b) => a - b)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...fields.daysOfMonth].sort((a, b) => a - b)).toEqual([1, 15]);
    expect([...fields.months].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect([...fields.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(fields.domRestricted).toBe(true);
    expect(fields.dowRestricted).toBe(true);
  });

  it("supports month and weekday names, and normalizes 7 -> Sunday 0", () => {
    const fields = parseCron("0 0 1 JAN,MAR SUN-SAT");
    expect([...fields.months].sort((a, b) => a - b)).toEqual([1, 3]);
    expect([...fields.daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // Numeric range 1-7 includes Sunday (7 normalizes to 0).
    expect([...parseCron("0 0 * * 1-7").daysOfWeek].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    const sunday7 = parseCron("0 12 * * 7");
    expect([...sunday7.daysOfWeek]).toEqual([0]);
  });

  it("supports step over a range and stepped single start", () => {
    expect([...parseCron("10/20 * * * *").minutes].sort((a, b) => a - b)).toEqual([10, 30, 50]);
    expect([...parseCron("1-10/3 * * * *").minutes].sort((a, b) => a - b)).toEqual([1, 4, 7, 10]);
  });

  it("rejects malformed expressions", () => {
    for (const bad of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "1-5/0 * * * *", "a * * * *", "5-1 * * * *"]) {
      expect(isValidCron(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isValidCron("0 9 * * 1-5")).toBe(true);
  });

  it("matches dates with Vixie OR semantics for day-of-month + day-of-week", () => {
    const fields = parseCron("30 8 15 * 1"); // 08:30 on the 15th OR any Monday
    // 2025-09-15 is a Monday (both). 2025-09-01 is a Monday (dow).
    expect(cronMatches(fields, localDate(2025, 9, 1, 8, 30))).toBe(true);
    expect(cronMatches(fields, localDate(2025, 9, 15, 8, 30))).toBe(true);
    // 2025-09-16 Tuesday -> neither 15th nor Monday.
    expect(cronMatches(fields, localDate(2025, 9, 16, 8, 30))).toBe(false);
    // DOM restricted only: 30 8 15 * * -> only the 15th.
    const domOnly = parseCron("30 8 15 * *");
    expect(cronMatches(domOnly, localDate(2025, 9, 1, 8, 30))).toBe(false);
    expect(cronMatches(domOnly, localDate(2025, 9, 15, 8, 30))).toBe(true);
    // DOW restricted only: 30 8 * * 1 -> only Mondays.
    const dowOnly = parseCron("30 8 * * 1");
    expect(cronMatches(dowOnly, localDate(2025, 9, 1, 8, 30))).toBe(true);
    expect(cronMatches(dowOnly, localDate(2025, 9, 15, 8, 30))).toBe(true);
    expect(cronMatches(dowOnly, localDate(2025, 9, 16, 8, 30))).toBe(false);
  });

  it("nextCronRun finds the next matching minute strictly after the reference", () => {
    const after = localDate(2025, 9, 15, 8, 30).getTime();
    // Strictly after: the same minute is NOT returned.
    const next = nextCronRun("30 8 * * *", after);
    expect(next).toBe(localDate(2025, 9, 16, 8, 30).getTime());
    // Every 15 minutes starting from 08:31 -> 08:45.
    expect(nextCronRun("*/15 * * * *", after)).toBe(localDate(2025, 9, 15, 8, 45).getTime());
    // Sunday-only at midnight -> next Sunday 00:00 (2025-09-21).
    expect(nextCronRun("0 0 * * 0", after)).toBe(localDate(2025, 9, 21, 0, 0).getTime());
    // Month jump: 1st of January 00:00 -> 2026-01-01.
    expect(nextCronRun("0 0 1 1 *", after)).toBe(localDate(2026, 1, 1, 0, 0).getTime());
  });

  it("returns null for impossible schedules (Feb 31)", () => {
    expect(nextCronRun("0 0 31 2 *", Date.now())).toBeNull();
  });

  it("nextCronRun is strictly monotonic across a DST fall-back transition (repeated local hour)", () => {
    // 2025-11-02 01:00-02:00 local time is repeated in America/Los_Angeles
    // (and most US zones). Probe a sweep of epochs inside/around the repeated
    // hour from BOTH the first and the second occurrence: every result must be
    // strictly > afterMs and stable (never jumping backwards / returning the
    // reference minute).
    const dstZones = new Set(["America/Los_Angeles", "America/Denver", "America/New_York", "Europe/Berlin", "Australia/Sydney"]);
    // Pick a local fall-back date: use Nov 2 2025 for US zones, Oct 26 2025 for
    // Europe, Apr 6 2025 for Australia. Probe generically around each by
    // scanning a broad range of 10-minute steps across the candidate window.
    const windows: Array<[number, number]> = [
      // US fall-back 2025-11-02 01:00 local repeated (PDT->PST); UTC instant range:
      // 08:00Z (01:00 PDT) through 10:00Z (02:00 PST) is repeated local 01:00-01:59.
      [Date.UTC(2025, 10, 2, 7, 30), Date.UTC(2025, 10, 2, 11, 0)],
      // Europe fall-back 2025-10-26: 00:00Z through 02:00Z repeats 02:00-02:59 CEST->CET.
      [Date.UTC(2025, 9, 25, 23, 30), Date.UTC(2025, 9, 26, 3, 0)],
      // Australia (Sydney) fall-back 2025-04-06: 15:00Z through 17:00Z.
      [Date.UTC(2025, 3, 5, 14, 30), Date.UTC(2025, 3, 5, 17, 30)],
    ];
    const exprs = ["* * * * *", "30 1 * * *", "0 1 * * *", "*/15 * * * *", "15 1 * * *", "0 2 * * *"];
    const originalTz = process.env.TZ;
    try {
      for (const tz of dstZones) {
        // Node honors TZ changes at runtime (Date local-time methods re-read it).
        process.env.TZ = tz;
        for (const [startMs, endMs] of windows) {
          for (const expr of exprs) {
            let after = startMs;
            // Sweep forward across the repeated window in 7-minute increments.
            while (after < endMs) {
              const next = nextCronRun(expr, after);
              expect(next, `${tz} ${expr} after ${new Date(after).toISOString()}`).not.toBeNull();
              expect(next!, `${tz} ${expr} after ${new Date(after).toISOString()} (${new Date(after).toString()})`).toBeGreaterThan(after);
              after += 7 * 60_000;
            }
          }
        }
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("SchedulerScenario", () => {
  it("persists jobs + history and survives restart from the same stateDir", async () => {
    const dir = tempDir("orch-sched-");
    let clock = 1_000_000;
    const now = () => clock;
    const fired: string[] = [];
    const scheduler = new SchedulerScenario({
      stateDir: dir,
      now,
      customHandlers: {
        hit: (ctx) => {
          fired.push(ctx.job.id);
          return `ran ${ctx.job.id}`;
        },
      },
    });
    const job = scheduler.addJob({
      id: "job-1",
      name: "every second",
      schedule: { intervalMs: 1000 },
      action: "custom",
      params: { handler: "hit" },
    });
    expect(job.nextRunAtMs).toBe(clock + 1000);
    expect(job.enabled).toBe(true);

    // Not yet due.
    const tick0 = await scheduler.tick();
    expect(tick0).toEqual([]);
    expect(fired).toEqual([]);

    // Advance past due -> fires exactly once, advances nextRunAtMs.
    clock += 1000;
    const tick1 = await scheduler.tick();
    expect(tick1.length).toBe(1);
    expect(tick1[0]!.status).toBe("ok");
    expect(tick1[0]!.summary).toBe("ran job-1");
    expect(fired).toEqual(["job-1"]);
    const afterRun = scheduler.getJob("job-1")!;
    expect(afterRun.lastRunAtMs).toBe(1_001_000);
    expect(afterRun.nextRunAtMs).toBe(1_002_000);
    expect(afterRun.lastStatus).toBe("ok");
    expect(afterRun.runCount).toBe(1);

    // Second tick at the same clock -> nothing due.
    expect(await scheduler.tick()).toEqual([]);

    // State file exists with 0600 permissions and expected content.
    const stateFile = join(dir, "scheduler.json");
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(persisted.jobs[0].id).toBe("job-1");
    expect(persisted.history.length).toBe(1);

    await scheduler.stop();

    // Restart from the same stateDir: definitions + history preserved, no replay.
    const restarted = new SchedulerScenario({
      stateDir: dir,
      now,
      customHandlers: {
        hit: () => {
          throw new Error("should not re-run immediately");
        },
      },
    });
    const restored = restarted.getJob("job-1")!;
    expect(restored.nextRunAtMs).toBe(1_002_000);
    expect(restored.lastRunAtMs).toBe(1_001_000);
    expect(restored.runCount).toBe(1);
    expect(restored.lastStatus).toBe("ok");
    expect(restarted.getHistory("job-1").length).toBe(1);
    expect(await restarted.tick()).toEqual([]);
    expect(restarted.listJobs().length).toBe(1);
    await restarted.stop();
  });

  it("never double-fires an overdue job when triggers race (inFlight lock)", async () => {
    const dir = tempDir("orch-sched-");
    const scheduler = new SchedulerScenario({ stateDir: dir, now: () => 5_000_000 });
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    scheduler.addJob({ id: "slow", schedule: { intervalMs: 1000 }, action: "custom", params: { handler: "slow" } });
    // Register the handler after construction via customHandlers is not
    // possible; rebuild with handler.
    await scheduler.stop();
    const s2 = new SchedulerScenario({
      stateDir: dir,
      now: () => 5_000_000,
      customHandlers: {
        slow: async () => {
          runs += 1;
          await gate;
          return "done";
        },
      },
    });
    // Force overdue by clock advance.
    const s3 = new SchedulerScenario({ stateDir: dir, now: () => 6_000_000, customHandlers: {
      slow: async () => {
        runs += 1;
        await gate;
        return "done";
      },
    } });
    const p1 = s3.triggerNow("slow");
    const p2 = s3.triggerNow("slow");
    const tickPromise = s3.tick();
    // Give the first run a moment to acquire the inFlight lock.
    await new Promise((r) => setTimeout(r, 10));
    const second = await p2;
    expect(second.status).toBe("skipped");
    expect(runs).toBe(1);
    release();
    const [first, tickResults] = await Promise.all([p1, tickPromise]);
    expect(first.status).toBe("ok");
    expect(tickResults.filter((r) => r.status === "ok").length).toBe(0); // already fired this tick
    expect(runs).toBe(1);
    expect(s3.getHistory("slow").filter((r) => r.status === "ok").length).toBe(1);
    // The skipped trigger is returned to the caller directly (not recorded in history).
    expect(second.status).toBe("skipped");
    expect(second.error).toContain("already running");
    await s3.stop();
  });

  it("supports cron jobs, CRUD and bounded history (50 per job)", async () => {
    const dir = tempDir("orch-sched-");
    let clock = localDate(2025, 9, 15, 8, 0).getTime();
    const scheduler = new SchedulerScenario({
      stateDir: dir,
      now: () => clock,
      maxHistoryPerJob: 50,
      customHandlers: { noop: () => "ok" },
    });
    const job = scheduler.addJob({
      id: "cron-job",
      schedule: { cron: "30 8 * * *" },
      action: "custom",
      params: { handler: "noop" },
    });
    expect(job.nextRunAtMs).toBe(localDate(2025, 9, 15, 8, 30).getTime());
    clock = localDate(2025, 9, 15, 8, 30).getTime();
    const fired = await scheduler.tick();
    expect(fired.length).toBe(1);
    expect(fired[0]!.trigger).toBe("schedule");
    expect(scheduler.getJob("cron-job")!.nextRunAtMs).toBe(localDate(2025, 9, 16, 8, 30).getTime());

    // Update: disable -> no next run; re-enable -> recompute.
    const disabled = scheduler.updateJob("cron-job", { enabled: false });
    expect(disabled.enabled).toBe(false);
    expect(disabled.nextRunAtMs).toBeUndefined();
    expect(await scheduler.tick()).toEqual([]);
    const enabled = scheduler.updateJob("cron-job", { enabled: true });
    expect(enabled.nextRunAtMs).toBe(localDate(2025, 9, 16, 8, 30).getTime());

    // Reject invalid schedules and duplicates.
    expect(() => scheduler.addJob({ id: "bad", schedule: { cron: "nope" }, action: "curator_flush" })).toThrow(/invalid cron/);
    expect(() => scheduler.addJob({ id: "cron-job", schedule: { intervalMs: 10 }, action: "curator_flush" })).toThrow(/already exists/);
    expect(() => scheduler.addJob({ id: "both", schedule: { intervalMs: 10, cron: "* * * * *" }, action: "curator_flush" })).toThrow(/not both/);

    // triggerNow bypasses enabled and the schedule.
    const manual = await scheduler.triggerNow("cron-job");
    expect(manual.status).toBe("ok");
    expect(manual.trigger).toBe("manual");

    // Bounded history: 50 newest kept.
    for (let i = 0; i < 60; i += 1) await scheduler.triggerNow("cron-job");
    const history = scheduler.getHistory("cron-job");
    expect(history.length).toBe(50);
    expect(history[0]!.trigger).toBe("manual"); // newest first

    // Remove.
    expect(scheduler.removeJob("cron-job")).toBe(true);
    expect(scheduler.removeJob("cron-job")).toBe(false);
    expect(scheduler.listJobs()).toEqual([]);
    expect(scheduler.getHistory("cron-job")).toEqual([]);
    await scheduler.stop();
  });

  it("built-in action handlers: curator_flush, agent_prompt, webhook_ping", async () => {
    const dir = tempDir("orch-sched-");
    const calls: string[] = [];
    const scheduler = new SchedulerScenario({
      stateDir: dir,
      onCuratorFlush: () => {
        calls.push("curator_flush");
        return "flushed";
      },
      onAgentPrompt: (ctx) => {
        calls.push(`agent_prompt:${String(ctx.job.params?.prompt)}`);
        return "prompted";
      },
      onWebhookPing: () => {
        calls.push("webhook_ping");
        return "pinged";
      },
    });
    scheduler.addJob({ id: "c", schedule: { intervalMs: 1 }, action: "curator_flush" });
    scheduler.addJob({ id: "a", schedule: { intervalMs: 1 }, action: "agent_prompt", params: { prompt: "summarize" } });
    scheduler.addJob({ id: "w", schedule: { intervalMs: 1 }, action: "webhook_ping" });
    for (const id of ["c", "a", "w"]) await scheduler.triggerNow(id);
    expect(calls.sort()).toEqual(["agent_prompt:summarize", "curator_flush", "webhook_ping"].sort());
    await scheduler.stop();
  });

  it("records errors without crashing the scheduler and keeps running future ticks", async () => {
    const dir = tempDir("orch-sched-");
    const scheduler = new SchedulerScenario({
      stateDir: dir,
      customHandlers: {
        boom: () => {
          throw new Error("handler exploded");
        },
      },
    });
    scheduler.addJob({ id: "e", schedule: { intervalMs: 1000 }, action: "custom", params: { handler: "boom" } });
    const rec = await scheduler.triggerNow("e");
    expect(rec.status).toBe("error");
    expect(rec.error).toContain("handler exploded");
    expect(scheduler.getJob("e")!.lastStatus).toBe("error");
    expect(scheduler.getJob("e")!.lastError).toContain("handler exploded");
    await scheduler.stop();
  });
});
