/**
 * Pure-TypeScript 5-field cron expression parser/evaluator.
 *
 * Fields: `minute hour day-of-month month day-of-week` (in that order).
 * Supported syntax per field:
 *   - `*` wildcard
 *   - single values: `5`
 *   - ranges: `1-5`
 *   - lists: `1,3,5`
 *   - steps: `*\/5`, `1-30/2`, `10/3`
 *   - month names `JAN..DEC`; day-of-week names `SUN..SAT` (0/7 = Sunday)
 * Standard Vixie-cron semantics: day-of-month and day-of-week are OR-ed when
 * both are restricted (both must match when either is `*`).
 */
export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const FIELD_BOUNDS: Array<{ name: string; min: number; max: number; names?: Record<string, number> }> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES },
  { name: "day-of-week", min: 0, max: 7, names: DOW_NAMES },
];

function parseValue(raw: string, names: Record<string, number> | undefined, fieldName: string): number {
  const upper = raw.toUpperCase();
  if (names && upper in names) return names[upper]!;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`invalid cron ${fieldName} value: ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(raw, 10);
}

function parseField(
  field: string,
  bounds: { name: string; min: number; max: number; names?: Record<string, number> },
): { values: Set<number>; wildcard: boolean } {
  const values = new Set<number>();
  if (field === "") throw new Error(`cron ${bounds.name} field is empty`);
  const wildcard = field === "*";
  for (const part of field.split(",")) {
    if (part === "") throw new Error(`invalid cron ${bounds.name} list: ${JSON.stringify(field)}`);
    const [rangePart, stepPart] = part.split("/");
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number.parseInt(stepPart, 10) <= 0) {
        throw new Error(`invalid cron ${bounds.name} step: ${JSON.stringify(part)}`);
      }
      step = Number.parseInt(stepPart, 10);
    }
    let start: number;
    let end: number;
    const maxAllowed = bounds.name === "day-of-week" ? 7 : bounds.max;
    if (rangePart === "*") {
      start = bounds.min;
      end = maxAllowed;
    } else if (rangePart!.includes("-")) {
      const [s, e] = rangePart!.split("-");
      if (s === undefined || e === undefined || s === "" || e === "") {
        throw new Error(`invalid cron ${bounds.name} range: ${JSON.stringify(part)}`);
      }
      start = parseValue(s, bounds.names, bounds.name);
      end = parseValue(e, bounds.names, bounds.name);
    } else {
      start = parseValue(rangePart!, bounds.names, bounds.name);
      end = stepPart !== undefined ? maxAllowed : start;
    }
    if (start < bounds.min || end > maxAllowed || start > end) {
      throw new Error(`cron ${bounds.name} out of range [${bounds.min}, ${bounds.max}]: ${JSON.stringify(part)}`);
    }
    for (let v = start; v <= end; v += step) {
      // Day-of-week 7 is normalized to 0 (Sunday).
      values.add(bounds.name === "day-of-week" && v === 7 ? 0 : v);
    }
  }
  return { values, wildcard };
}

/** Parse a standard 5-field cron expression. Throws on invalid input. */
export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields (min hour dom mon dow), got ${fields.length}`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseField(minF, FIELD_BOUNDS[0]!);
  const hours = parseField(hourF, FIELD_BOUNDS[1]!);
  const dom = parseField(domF, FIELD_BOUNDS[2]!);
  const months = parseField(monF, FIELD_BOUNDS[3]!);
  const dow = parseField(dowF, FIELD_BOUNDS[4]!);
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domRestricted: !dom.wildcard,
    dowRestricted: !dow.wildcard,
  };
}

/** True when `date` (local time) satisfies all fields. */
export function cronMatches(fields: CronFields, date: Date): boolean {
  if (!fields.months.has(date.getMonth() + 1)) return false;
  if (!fields.hours.has(date.getHours())) return false;
  if (!fields.minutes.has(date.getMinutes())) return false;
  const domOk = fields.daysOfMonth.has(date.getDate());
  const dowOk = fields.daysOfWeek.has(date.getDay());
  if (fields.domRestricted && fields.dowRestricted) return domOk || dowOk;
  if (fields.domRestricted) return domOk;
  if (fields.dowRestricted) return dowOk;
  return true;
}

/**
 * Find the next local-time minute strictly after `afterMs` that matches the
 * cron expression. Returns `null` when no match exists within `horizonDays`
 * (e.g. `0 0 31 2 *`).
 *
 * DST fall-back safety: during a repeated local hour (`01:00` happening twice
 * when clocks go back) `Date.setMinutes()` / `setHours()` can jump BACKWARDS in
 * UTC epoch time, which would make the next run `<= afterMs` (or stall the
 * loop). Every step is therefore clamped to move the cursor strictly forward
 * in epoch milliseconds, and the returned timestamp is guaranteed `> afterMs`.
 */
export function nextCronRun(expression: string | CronFields, afterMs: number, horizonDays = 366 * 4): number | null {
  const fields = typeof expression === "string" ? parseCron(expression) : expression;
  // Start at the next whole minute strictly after afterMs. Pure epoch math so
  // this holds regardless of any DST transition.
  const nextMinuteEpoch = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = nextMinuteEpoch + horizonDays * 24 * 60 * 60 * 1000;
  // Walk minutes, skipping whole hours/days that cannot match to stay fast.
  const cursor = new Date(nextMinuteEpoch);
  const step = (advance: () => void, fallbackDeltaMs: number): void => {
    const prev = cursor.getTime();
    advance();
    // If the local-time mutation moved the cursor backwards or stalled (DST
    // fall-back repeated hour), advance by epoch milliseconds instead.
    if (cursor.getTime() <= prev) {
      cursor.setTime(prev + fallbackDeltaMs);
    }
  };
  while (cursor.getTime() <= limit) {
    if (!fields.months.has(cursor.getMonth() + 1)) {
      // Jump to the first minute of the next month.
      step(() => {
        cursor.setMonth(cursor.getMonth() + 1, 1);
        cursor.setHours(0, 0, 0, 0);
      }, 60_000);
      continue;
    }
    const domOk = fields.daysOfMonth.has(cursor.getDate());
    const dowOk = fields.daysOfWeek.has(cursor.getDay());
    const dayOk =
      fields.domRestricted && fields.dowRestricted
        ? domOk || dowOk
        : fields.domRestricted
          ? domOk
          : fields.dowRestricted
            ? dowOk
            : true;
    if (!dayOk) {
      step(() => {
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
      }, 60_000);
      continue;
    }
    if (!fields.hours.has(cursor.getHours())) {
      step(() => {
        cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      }, 3_600_000);
      continue;
    }
    if (!fields.minutes.has(cursor.getMinutes())) {
      step(() => {
        cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      }, 60_000);
      continue;
    }
    // Never return a time at or before the reference (DST fall-back could have
    // produced one), and never stall: advance one minute and keep looking.
    if (cursor.getTime() <= afterMs) {
      cursor.setTime(cursor.getTime() + 60_000);
      continue;
    }
    return cursor.getTime();
  }
  return null;
}

/** Validate without evaluating: returns true when the expression parses. */
export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}
