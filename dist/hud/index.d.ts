#!/usr/bin/env node
/**
 * OMC HUD - Main Entry Point
 *
 * Statusline command that visualizes oh-my-claudecode state.
 * Receives stdin JSON from Claude Code and outputs formatted statusline.
 */
import type { SessionSummaryState } from "./types.js";
/** @internal Reset spawn guard — used by tests only. */
export declare function _resetSummarySpawnTimestamp(): void;
/** @internal Get the tracked summary process PID — used by tests only. */
export declare function _getSummaryProcessPid(): number | null;
/**
 * Whether the HUD spawns the session summary now. Debounced: the cache must be absent or older than 60 seconds, so the
 * HUD does not spawn a child on every poll (every ~1s); the child script still checks turn-count freshness itself.
 * An off-record session sends nothing, so its summary is not generated (OMC_OFF_RECORD=1 and the session is switched off).
 * @internal Exported for tests.
 */
export declare function sessionSummarySpawnDue(sessionId: string, sessionSummary: SessionSummaryState | null, now: number): boolean;
declare function main(watchMode?: boolean, skipInit?: boolean): Promise<void>;
export { main };
