/**
 * Wall-clock windows for the manager portfolio and the periodic report.
 *
 * The window rules (previous local midnight as the default start, both ends stated, half-open
 * windows) are adapted from loopx (Apache-2.0): loopx/capabilities/manager_context/templates/REPORTING.md.
 *
 * A wall-clock value is 'YYYY-MM-DDTHH:mm' in the named IANA zone. An instant is an ISO string
 * with an offset or 'Z'. Calendar arithmetic runs on UTC milliseconds of the wall-clock fields,
 * and the zone offset is applied separately, so daily windows stay exact across DST changes.
 */

import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const WALL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /(Z|[+-]\d{2}:?\d{2})$/;
const CADENCE_PATTERN = /^([1-9]\d*)([hdw])$/;
const CADENCE_UNIT_MS = {
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};
/** At most this many missed windows are listed (the most recent ones, oldest first); missedCount counts all. */
const MAX_LISTED_MISSED = 60;

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      throw new Error(`Unknown time zone: ${timeZone}`);
    }
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Wall-clock value 'YYYY-MM-DDTHH:mm' to UTC milliseconds of its fields. Throws on an impossible date. */
export function parseWall(text) {
  const match = WALL_PATTERN.exec(text);
  if (!match) throw new Error(`Invalid wall-clock time: ${text}. Expected YYYY-MM-DDTHH:mm.`);
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute);
  // Date.UTC rolls impossible dates over (2026-02-30), so the round trip must give the input back.
  if (formatWall(ms) !== text) throw new Error(`Invalid wall-clock time: ${text}`);
  return ms;
}

/** UTC milliseconds to 'YYYY-MM-DDTHH:mm', minute precision. */
export function formatWall(ms) {
  return new Date(ms).toISOString().slice(0, 16);
}

/** Offset of the zone from UTC at an instant, in milliseconds. */
function zoneOffsetMs(instantMs, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const field = (type) => Number(parts.find((part) => part.type === type).value);
  const wallAsUtc = Date.UTC(
    field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'),
  );
  return wallAsUtc - Math.floor(instantMs / 1000) * 1000;
}

/** Wall-clock value in a zone to the instant it denotes (two passes settle a DST boundary). */
export function wallToInstant(wall, timeZone) {
  const asUtc = parseWall(wall);
  const first = asUtc - zoneOffsetMs(asUtc, timeZone);
  return asUtc - zoneOffsetMs(first, timeZone);
}

/** Instant (ms) to the wall-clock value it shows in a zone. */
export function instantToWall(instantMs, timeZone) {
  return formatWall(instantMs + zoneOffsetMs(instantMs, timeZone));
}

/**
 * Wall clock of a value given as an instant (ISO with offset or 'Z') or as a wall-clock value,
 * which is already local to the zone and is returned unchanged.
 */
export function toWall(value, timeZone) {
  formatterFor(timeZone);
  if (!INSTANT_PATTERN.test(value)) return formatWall(parseWall(value));
  const instantMs = Date.parse(value);
  if (Number.isNaN(instantMs)) throw new Error(`Invalid instant: ${value}`);
  return instantToWall(instantMs, timeZone);
}

/** Previous local midnight to the reading time, both ends explicit. */
export function defaultWindow(now, timeZone) {
  const end = toWall(now, timeZone);
  const endDate = new Date(parseWall(end));
  const startMs = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() - 1);
  return { start: formatWall(startMs), end, tz: timeZone };
}

/** `since` accepts a date (2026-12-15, local midnight) or a wall-clock value or instant. */
export function sinceWall(since, timeZone) {
  return DATE_PATTERN.test(since) ? `${since}T00:00` : toWall(since, timeZone);
}

/** Cadence '<count><h|d|w>', for example 1d. */
export function parseCadence(cadence) {
  const match = CADENCE_PATTERN.exec(cadence);
  if (!match) throw new Error(`Invalid cadence: ${cadence}. Use a count and h, d or w, for example 1d.`);
  return Number(match[1]) * CADENCE_UNIT_MS[match[2]];
}

/**
 * Newest full half-open window after `lastEnd` that ends at or before `now`, plus the complete windows
 * before it that were missed. All values are wall-clock values of one zone, so no zone is needed.
 * `window` is null while the first full window is still open.
 */
export function nextWindow({ lastEnd, cadence, now }) {
  const stepMs = parseCadence(cadence);
  const startMs = parseWall(lastEnd);
  const nowMs = parseWall(now);
  const complete = nowMs >= startMs ? Math.floor((nowMs - startMs) / stepMs) : 0;
  if (complete === 0) return { window: null, missedWindows: [], missedCount: 0 };
  const windowAt = (index) => {
    const from = startMs + index * stepMs;
    return { start: formatWall(from), end: formatWall(from + stepMs) };
  };
  const missedCount = complete - 1;
  const firstListed = Math.max(0, missedCount - MAX_LISTED_MISSED);
  const missedWindows = [];
  for (let index = firstListed; index < missedCount; index += 1) missedWindows.push(windowAt(index));
  return { window: windowAt(missedCount), missedWindows, missedCount };
}
