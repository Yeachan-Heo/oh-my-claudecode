/**
 * OMC HUD - Jev Element
 *
 * Renders how many Jev judgment points run and whether the breaker is open. Renders nothing when no point runs.
 */
import type { JevLiveState } from '../../hooks/jev/live-state.js';
/**
 * Render the Jev state. An open breaker that holds back only low-priority points is yellow, any other one red.
 *
 * Format: jev:2 active 3 shadow breaker open until 10:31
 * When the breaker runs past midnight: breaker open until 00:05 on 2026-12-08
 */
export declare function renderJev(state: JevLiveState | null | undefined, now?: number): string | null;
