// Repository change window: a local schedule of blocked periods for commits and pushes.
// The design follows loopx capabilities/repository_change_window/README.md (Apache-2.0): blocked periods per weekday
// set and IANA timezone, git hooks that run the hook they replace first, and a ledger of pending changes.
// This module is hook-safe: it has no top-level await and imports only Node built-ins.

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
// 1970-01-01 was a Thursday; weekday indexes are Monday-based (mon = 0).
const EPOCH_WEEKDAY_OFFSET = 3;
const MAX_NEXT_ELIGIBLE_DAYS = 370;

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const MODES = ['hooks', 'strict'];

export class ChangeWindowError extends Error {}

const SPEC = /^(\S+)\s+(\d{2}:\d{2})-(\d{2}:\d{2})$/;
const RANGE = /^([a-z]{3})-([a-z]{3})$/;

function weekdayIndex(name) {
  const index = WEEKDAYS.indexOf(name);
  if (index === -1) throw new ChangeWindowError(`unknown weekday "${name}"; use mon, tue, wed, thu, fri, sat or sun`);
  return index;
}

// "HH:MM" in 00:00..24:00 as minutes since midnight. 24:00 is the end of the day and takes no minutes.
function clockMinutes(text) {
  const match = /^(\d{2}):(\d{2})$/.exec(text);
  if (!match) throw new ChangeWindowError(`time "${text}" must be HH:MM`);
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) {
    throw new ChangeWindowError(`time "${text}" is outside 00:00..24:00`);
  }
  return hours * 60 + minutes;
}

// Weekday names from "mon-fri", "sat,sun", "*" or "fri-mon" (a range that wraps the week), as indexes in weekday order.
function parseDays(text) {
  const picked = new Set();
  for (const token of text.toLowerCase().split(',')) {
    if (token === '*') {
      WEEKDAYS.forEach((_, index) => picked.add(index));
      continue;
    }
    const range = RANGE.exec(token);
    if (range) {
      const first = weekdayIndex(range[1]);
      const last = weekdayIndex(range[2]);
      for (let day = first; ; day = (day + 1) % 7) {
        picked.add(day);
        if (day === last) break;
      }
      continue;
    }
    picked.add(weekdayIndex(token));
  }
  return [...picked].sort((a, b) => a - b);
}

/** Parses one window such as "mon-fri 10:00-21:00" into { days, from, to } with weekday names and HH:MM times. */
export function parseWindowSpec(spec) {
  const match = SPEC.exec(String(spec).trim());
  if (!match) throw new ChangeWindowError(`window "${spec}" must look like "mon-fri 10:00-21:00"`);
  const from = clockMinutes(match[2]);
  const to = clockMinutes(match[3]);
  if (from === to) throw new ChangeWindowError(`window "${spec}" has the same start and end`);
  return {
    days: parseDays(match[1]).map((index) => WEEKDAYS[index]),
    from: match[2],
    to: match[3],
  };
}

function validZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ChangeWindowError(`timezone "${tz}" is not an IANA zone`);
  }
}

/** Validates a config { tz, windows: [{ days, from, to }], mode } and returns it in normalized form. */
export function normalizeConfig(input) {
  if (typeof input !== 'object' || input === null) throw new ChangeWindowError('the change window config must be an object');
  const { tz, windows, mode = 'hooks' } = input;
  if (typeof tz !== 'string' || tz === '') throw new ChangeWindowError('the change window needs a timezone');
  validZone(tz);
  if (!MODES.includes(mode)) throw new ChangeWindowError(`mode must be one of ${MODES.join(', ')}`);
  if (!Array.isArray(windows) || windows.length === 0) throw new ChangeWindowError('the change window needs at least one window');
  return {
    tz,
    windows: windows.map((window) => {
      if (!Array.isArray(window?.days) || window.days.length === 0) throw new ChangeWindowError('a window needs days');
      const days = parseDays(window.days.join(','));
      const from = clockMinutes(window.from);
      const to = clockMinutes(window.to);
      if (from === to) throw new ChangeWindowError('a window has the same start and end');
      return { days: days.map((index) => WEEKDAYS[index]), from: window.from, to: window.to };
    }),
    mode,
  };
}

// The wall clock of an instant in a zone, as the milliseconds that the same wall clock reads in UTC.
const formatters = new Map();
function wallClock(ms, tz) {
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
}

// The instant at which a zone's wall clock reads `wall`. Two steps settle a daylight-saving transition.
function instantOfWall(wall, tz) {
  const first = wall - (wallClock(wall, tz) - wall);
  return wall - (wallClock(first, tz) - first);
}

/** The instant the blocked period containing `ms` ends, or null when `ms` is outside every window. */
export function blockedUntil(ms, config) {
  const wall = wallClock(ms, config.tz);
  const today = Math.floor(wall / DAY_MS) * DAY_MS;
  let end = null;
  for (const window of config.windows) {
    const from = clockMinutes(window.from) * MINUTE_MS;
    const to = clockMinutes(window.to) * MINUTE_MS;
    const overnight = from > to;
    // A window is counted from the day it starts on: today's, or yesterday's when it runs past midnight.
    for (const shift of [0, -1]) {
      const startDay = today + shift * DAY_MS;
      const weekday = WEEKDAYS[(((Math.floor(startDay / DAY_MS) + EPOCH_WEEKDAY_OFFSET) % 7) + 7) % 7];
      if (!window.days.includes(weekday)) continue;
      const start = instantOfWall(startDay + from, config.tz);
      const finish = instantOfWall(startDay + to + (overnight ? DAY_MS : 0), config.tz);
      if (start <= ms && ms < finish && (end === null || finish > end)) end = finish;
    }
  }
  return end;
}

export function isBlocked(ms, config) {
  return blockedUntil(ms, config) !== null;
}

/** The first instant at or after `ms` outside every window, or null when none exists within MAX_NEXT_ELIGIBLE_DAYS. */
export function nextEligibleAt(ms, config) {
  let instant = ms;
  while (instant - ms <= MAX_NEXT_ELIGIBLE_DAYS * DAY_MS) {
    const end = blockedUntil(instant, config);
    if (end === null) return instant;
    instant = end;
  }
  return null;
}

/** An instant as UTC without milliseconds: 2026-12-16T13:00:00Z. */
export function formatInstant(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Current time for the window. OMC_CHANGE_WINDOW_NOW replaces the clock only under NODE_ENV=test. */
export function changeWindowNow(env = process.env) {
  const fixed = env.OMC_CHANGE_WINDOW_NOW;
  if (env.NODE_ENV === 'test' && fixed) {
    const ms = Date.parse(fixed);
    if (Number.isNaN(ms)) throw new ChangeWindowError(`OMC_CHANGE_WINDOW_NOW "${fixed}" is not a date`);
    return ms;
  }
  return Date.now();
}
