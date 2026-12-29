/**
 * `omc advisor status|dump` - the session advisor of this project (OMC_ADVISOR=1, scripts/lib/advisor.mjs).
 *
 * status prints the switch, the stop mode, the session cost limit, the review counters, their cost, the last error and the last
 * notes; `--json` prints the state and the notes as JSON. dump prints every note of the inbox, one JSON object per line. Both only read <omc root>/state/advisor and
 * start no review.
 */
import { Command } from 'commander';
export interface AdvisorNote {
    id?: string;
    at: string;
    sessionId: string;
    severity: string;
    note: string;
    read: boolean;
    stopBlocked?: boolean;
}
export interface AdvisorState {
    toolsSinceRun?: number;
    lastRunAt?: number | null;
    offset?: number;
    runs?: number;
    costUsd?: number;
    reservedUsd?: number;
    lastError?: {
        at: string;
        message: string;
    } | null;
    lastErrorAt?: number | null;
}
export interface AdvisorView {
    enabled: boolean;
    /** `note` when OMC_ADVISOR_STOP=note, else `block` (a blocker note holds one Stop). */
    stopMode: 'block' | 'note';
    /** The session cost limit (OMC_ADVISOR_SESSION_MAX_USD); null when there is none. */
    sessionMaxUsd: number | null;
    /** The counters of state.json; null before the first counted tool call. */
    state: AdvisorState | null;
    /** Every note of inbox.jsonl, oldest first. */
    notes: AdvisorNote[];
}
export declare function readAdvisorView(cwd: string, env?: NodeJS.ProcessEnv): AdvisorView;
/** The dump of the view: one JSON object per note, oldest first. */
export declare function renderAdvisorDump(view: AdvisorView): string[];
export declare function renderAdvisorStatus(view: AdvisorView): string;
export declare function advisorCommand(): Command;
