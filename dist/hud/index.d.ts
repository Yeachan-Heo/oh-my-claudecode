#!/usr/bin/env node
/**
 * OMC HUD - Main Entry Point
 *
 * Statusline command that visualizes oh-my-claudecode state.
 * Receives stdin JSON from Claude Code and outputs formatted statusline.
 */
import type { SessionSummaryState } from "./types.js";
/**
 * Claims the session-summary spawn under the file lock, so two HUD processes cannot both spawn it.
 * Refused while the last spawn of this session is inside the window, or while its child is still alive and the stamp
 * is younger than SESSION_SUMMARY_PID_MAX_MS. Each session has its own stamp, so two sessions in one repo do not block each other.
 * @internal Exported for tests.
 */
export declare function claimSessionSummarySpawn(stateDir: string, sessionId: string): boolean;
/**
 * Whether the HUD spawns the session summary now. Debounced: the cache must be absent or older than 60 seconds, so the
 * HUD does not spawn a child on every poll (every ~1s); the child script still checks turn-count freshness itself.
 * An off-record session sends nothing, so its summary is not generated (OMC_OFF_RECORD=1 and the session is switched off).
 * @internal Exported for tests.
 */
export declare function sessionSummarySpawnDue(sessionId: string, sessionSummary: SessionSummaryState | null, now: number): boolean;
declare function main(watchMode?: boolean, skipInit?: boolean): Promise<void>;
export { main };
