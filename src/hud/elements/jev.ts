/**
 * OMC HUD - Jev Element
 *
 * Renders how many Jev judgment points run and whether the breaker is open. Renders nothing when no point runs.
 */

import type { JevLiveState } from '../../hooks/jev/live-state.js';
import { red, yellow } from '../colors.js';

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The local time of `time` as HH:MM, with the local date (YYYY-MM-DD) added when it is not the day of `now`. */
function clock(time: number, now: number): string {
  const date = new Date(time);
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  if (sameDay) return hhmm;
  return `${hhmm} on ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Render the Jev state. An open breaker that holds back only low-priority points is yellow, any other one red.
 *
 * Format: jev:2 active 3 shadow breaker open until 10:31
 * When the breaker runs past midnight: breaker open until 00:05 on 2026-12-08
 */
export function renderJev(state: JevLiveState | null | undefined, now: number = Date.now()): string | null {
  if (!state) return null;
  const active = state.points.filter((point) => point.state === 'active').length;
  const shadow = state.points.filter((point) => point.state === 'shadow').length;
  if (active === 0 && shadow === 0) return null;
  const counts = `jev:${active} active ${shadow} shadow`;
  if (!state.open) return counts;
  const breaker = `breaker open until ${clock(state.open.until, now)}`;
  return `${counts} ${state.open.scope === 'low' ? yellow(breaker) : red(breaker)}`;
}
