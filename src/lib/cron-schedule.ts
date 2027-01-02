/**
 * Cron expressions and the next whole minute they match, in local time. Fields in order: minute hour day-of-month month
 * day-of-week. Each field takes `*`, numbers, ranges `a-b`, lists `a,b` and steps `*\/n` or `a-b/n`. Day-of-week 7 means
 * Sunday, as 0 does.
 */

/** Longest search for the next run: five years covers a February 29 schedule. */
const MAX_SEARCH_MINUTES = 5 * 366 * 24 * 60;
const MINUTE_MS = 60_000;
/** Inclusive bounds of minute, hour, day-of-month, month and day-of-week. */
const FIELD_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** The day-of-month field starts with `*`: it does not restrict the day */
  daysAny: boolean;
  /** The day-of-week field starts with `*`: it does not restrict the day */
  weekdaysAny: boolean;
}

/** Parses a five-field cron expression. Throws with the field that is wrong. */
export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("a cron expression has five fields: minute hour day-of-month month day-of-week");
  const minutes = parseField(parts[0], FIELD_BOUNDS[0]);
  const hours = parseField(parts[1], FIELD_BOUNDS[1]);
  const days = parseField(parts[2], FIELD_BOUNDS[2]);
  const months = parseField(parts[3], FIELD_BOUNDS[3]);
  const weekdays = new Set([...parseField(parts[4], FIELD_BOUNDS[4])].map((value) => value % 7));
  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    daysAny: parts[2].startsWith("*"),
    weekdaysAny: parts[4].startsWith("*"),
  };
}

function parseField(part: string, [min, max]: readonly [number, number]): Set<number> {
  const values = new Set<number>();
  for (const item of part.split(",")) {
    const slash = item.indexOf("/");
    const range = slash === -1 ? item : item.slice(0, slash);
    const step = slash === -1 ? 1 : parseStep(item.slice(slash + 1), part);
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else if (/^\d+-\d+$/.test(range)) {
      const bounds = range.split("-").map(Number);
      from = bounds[0];
      to = bounds[1];
    } else if (/^\d+$/.test(range)) {
      from = Number(range);
      to = slash === -1 ? from : max;
    } else {
      throw new Error(`cron field ${JSON.stringify(part)} is not valid`);
    }
    if (from < min || to > max || from > to) {
      throw new Error(`cron field ${JSON.stringify(part)} is out of the range ${min}-${max}`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

function parseStep(text: string, part: string): number {
  if (!/^\d+$/.test(text) || Number(text) < 1) throw new Error(`cron field ${JSON.stringify(part)} has a step that is not a whole number`);
  return Number(text);
}

function matches(spec: CronSpec, at: Date): boolean {
  if (!spec.minutes.has(at.getMinutes()) || !spec.hours.has(at.getHours()) || !spec.months.has(at.getMonth() + 1)) {
    return false;
  }
  const day = spec.days.has(at.getDate());
  const weekday = spec.weekdays.has(at.getDay());
  // As in cron: when both day fields restrict the day, either of them matches.
  if (!spec.daysAny && !spec.weekdaysAny) return day || weekday;
  return (spec.daysAny || day) && (spec.weekdaysAny || weekday);
}

/**
 * True when the local wall-clock minute of `at` is repeated by a clock turn back, and `at` is its second occurrence.
 * The Date constructor resolves a repeated wall-clock time to its earlier instant.
 */
function isSecondOccurrence(at: Date): boolean {
  const first = new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes());
  return first.getTime() !== at.getTime();
}

/**
 * The first whole minute after `after` that the spec matches and is not after `until` (epoch ms); null when there is none.
 * The search steps in epoch minutes: a wall-clock step through the hour a clock goes back would land before `after`.
 * A spec that names one minute of one hour runs once when a clock turn back repeats that time; other specs run in both.
 */
function searchFire(spec: CronSpec, after: Date, until: number): Date | null {
  const once = spec.minutes.size === 1 && spec.hours.size === 1;
  const at = new Date(Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS);
  for (let i = 0; i < MAX_SEARCH_MINUTES; i++) {
    at.setTime(at.getTime() + MINUTE_MS);
    if (at.getTime() > until) return null;
    if (matches(spec, at) && !(once && isSecondOccurrence(at))) return at;
  }
  return null;
}

/** The first whole minute after `after` that the spec matches, in local time. */
export function nextFire(spec: CronSpec, after: Date): Date {
  const at = searchFire(spec, after, Number.POSITIVE_INFINITY);
  if (at === null) throw new Error("a cron expression with no run in the next five years");
  return at;
}

/** The first whole minute after `after` that the spec matches, in local time, when it is not after `until`; otherwise null. */
export function nextFireUntil(spec: CronSpec, after: Date, until: Date): Date | null {
  return searchFire(spec, after, until.getTime());
}
