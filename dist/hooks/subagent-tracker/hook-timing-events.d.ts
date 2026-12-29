/**
 * Hook timing rows as replay events
 *
 * scripts/run.cjs appends one row per hook run to hook-timing.jsonl in the Jev log
 * directory. Rows are written with OMC_HOOK_TIMING=1 or OMC_TRACE_EVENTS=1; only the second
 * adds session, owner and exit code. A row without a session of its own is attributed to a
 * session through its owner, so a row with neither is never read here.
 */
import type { ReplayEvent } from './session-replay.js';
/**
 * Hook runs of one session as `hook_result` replay events.
 *
 * `t` counts seconds from `epochMs` (the session's epoch) or, without it, from the session's first run.
 * `success` is true for exit codes 0 and 2 (2 is a legal block) and false for any other code; it is
 * absent for rows without a code.
 */
export declare function readHookTimingEvents(sessionId: string, epochMs?: number): ReplayEvent[];
