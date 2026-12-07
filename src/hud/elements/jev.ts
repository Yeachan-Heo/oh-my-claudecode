/**
 * OMC HUD - Jev Element
 *
 * Renders how many Jev judgment points run and whether the breaker is open. Renders nothing when no point runs.
 */

import type { JevLiveState } from '../../hooks/jev/live-state.js';
import { red, yellow } from '../colors.js';

function clock(time: number): string {
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Render the Jev state. An open breaker that holds back only low-priority points is yellow, any other one red.
 *
 * Format: jev:2 active 3 shadow breaker open until 10:31
 */
export function renderJev(state: JevLiveState | null | undefined): string | null {
  if (!state) return null;
  const active = state.points.filter((point) => point.state === 'active').length;
  const shadow = state.points.filter((point) => point.state === 'shadow').length;
  if (active === 0 && shadow === 0) return null;
  const counts = `jev:${active} active ${shadow} shadow`;
  if (!state.open) return counts;
  const breaker = `breaker open until ${clock(state.open.until)}`;
  return `${counts} ${state.open.scope === 'low' ? yellow(breaker) : red(breaker)}`;
}
